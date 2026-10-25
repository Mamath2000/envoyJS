import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mqtt from "mqtt";

import { DEFAULT_MAX_DAILY_WH } from "./config.js";
import { sleep } from "./utils.js";
import { publishHaAutodiscoveryDynamic } from "./ha/discovery.js";
import { createLogger } from "./logger.js";
import {
  publishConsumptionSensors,
  publishEnergySensorDiscovery,
  publishPvProductionSensors,
} from "./ha/energySensors.js";
import { GRID_DERIVED_FIELDS, deriveEnvoyFields } from "./envoyDerivedFields.js";

export class EnvoyMqttService {
  constructor({ config, api, log } = {}) {
    this.config = config;
    this.api = api;

    this.log =
      log ??
      createLogger({ level: process.env.LOG_LEVEL ?? this.config?.logLevel, component: "service" });

    this.mqttClient = undefined;
    this.running = false;

    this.haDiscoveryPublished = false;

    // Observabilité du cycle de polling "full" (voir publishFullLoop /
    // recordPollSuccess / recordPollFailure / publishHealth): permet à HA de
    // detecter une panne prolongée (Envoy injoignable, backoff auth Enphase,
    // etc.) via un unique binary_sensor d'alerte plutot que de surveiller
    // indirectement l'expiration de multiples capteurs de donnees.
    this.health = {
      lastSuccessAt: undefined,
      consecutiveFailures: 0,
      lastError: undefined,
    };
    this.healthFailureThreshold = Math.max(1, Number(this.config.healthFailureThreshold ?? 3));

    this.baseTopic = this.config.mqttBaseTopic;
    this.serial = this.config.serialNumber;
    this.topicRaw = `${this.baseTopic}/${this.serial}/raw`;
    this.topicData = `${this.baseTopic}/${this.serial}/data`;
    this.topicDebug = `${this.baseTopic}/${this.serial}/debug`;
    // Requête/réponse ponctuelle pour scripts/diag.js: le token n'est jamais
    // publié en continu (secret sensible), seulement sur demande explicite,
    // et sans retain — voir handleAccessTokenRequest.
    this.topicAccessTokenRequest = `${this.topicDebug}/access_token/request`;
    this.topicAccessToken = `${this.topicDebug}/access_token`;

    this.dailySensors = [
      "conso_all/whLifetime",
      "conso_net/whLifetime",
      "prod/whLifetime",
      "eco/whLifetime",
      "to_grid/whLifetime",
    ];
    // Plafond physique "today" (Wh/jour) par capteur, voir limits.max_daily_wh
    // (config.js). Un capteur absent de la table n'a pas de plafond.
    this.maxDailyWh = {};
    for (const [name, maxWh] of Object.entries(this.config.maxDailyWh ?? DEFAULT_MAX_DAILY_WH)) {
      this.maxDailyWh[`${name}/whLifetime`] = maxWh;
    }

    this.midnightReferences = {};
    this.lastMidnightCheck = undefined;
    // Capteurs journaliers dont le rollover minuit du jour courant n'a pas
    // encore ete valide (voir checkAndUpdateMidnightReferences /
    // assessMidnightSnapshotValidity) — permet de retenter au prochain cycle
    // sans attendre le changement de jour suivant, quand la source amont
    // etait invalide/indisponible exactement au moment du snapshot.
    this.pendingMidnightSensors = new Set();
    this.midnightGapDays = 1;
    // Dernieres valeurs "today" jugees plausibles, republiees telles quelles
    // quand calculateDailyValues detecte un saut aberrant (voir plus bas).
    this.lastGoodDailyValues = {};
    this.midnightReferencesStateFilePath = this.resolveStateFilePath(
      this.config.midnightReferencesStateFile,
      "midnight-references-state.json",
    );

    // Capteur general (OPTIONNEL, sensors.general_meter): capteur externe
    // bidirectionnel place au point de livraison reseau, pour les
    // installations ou le CT net-consumption de l'Envoy ne voit pas tout le
    // flux reseau (ex: tableau deporte hors CT). Il voit alors l'integralite
    // de ce flux, en instantane (power/voltage/current) comme en cumule (deux
    // registres independants, import et export/"to_grid"), et remplace
    // entierement le CT net-consumption (voir envoyDerivedFields.js). Sans
    // lui, tout est calcule depuis les deux CT de l'Envoy.
    //
    // La baseline de chaque registre est une CONSTANTE de configuration
    // (sensors.general_meter.import_baseline_wh/export_baseline_wh), relevée
    // une seule fois par l'utilisateur a l'installation physique du capteur —
    // le code ne la capture jamais tout seul et ne la met jamais a jour
    // ensuite (voir applyGeneralMeterReading: `energyWh = brut - baseline`,
    // garde-fou monotone contre les glitches, mais la baseline elle-meme est
    // figee pour toute la duree de vie du capteur). Aucune persistance disque
    // necessaire: rien d'autre qu'une constante de config n'a besoin de
    // survivre a un redemarrage.
    this.generalMeter = {
      topic: this.config.generalMeterTopic,
      powerField: this.config.generalMeterPowerField || "power",
      voltageField: this.config.generalMeterVoltageField || "voltage",
      currentField: this.config.generalMeterCurrentField || "current",
      energyFlowField: this.config.generalMeterEnergyFlowField || "energy_flow",
      importIndexField: this.config.generalMeterImportIndexField || "energy",
      exportIndexField: this.config.generalMeterExportIndexField || "produced_energy",
      indexUnit: this.config.generalMeterIndexUnit || "kwh",
      // Garde de fraicheur (voir isGeneralMeterStale): un capteur muet ou
      // annonce hors ligne ne doit jamais laisser republier ses dernieres
      // valeurs figees (incident 2026-10-25).
      availabilityTopic: this.config.generalMeterAvailabilityTopic,
      payloadAvailable: String(this.config.generalMeterPayloadAvailable ?? "online").toLowerCase(),
      payloadNotAvailable: String(this.config.generalMeterPayloadNotAvailable ?? "offline").toLowerCase(),
      maxAgeMs: Number(this.config.generalMeterMaxAgeMs ?? 30_000),
      state: {
        // Date (ms) du dernier message exploitable (puissance numerique).
        lastMessageAt: undefined,
        // Dernier etat du topic de disponibilité (true/false), undefined si
        // non configure ou rien recu.
        available: undefined,
        // Dernier verdict de isGeneralMeterStale, pour ne journaliser que les
        // transitions.
        stale: undefined,
        currentPowerW: undefined,
        voltageV: undefined,
        currentA: undefined,
        // Sens du flux tel que remonté par le capteur ("producing"/"consuming"),
        // utilisé pour signer currentPowerW dès la lecture du payload (voir
        // parseGeneralMeterPayload) et republié tel quel jusqu'à HA (voir
        // getExternalInputs / deriveEnvoyFields).
        energyFlow: undefined,
        // Dernier prod_wNow connu (rafraichi par publishRawLoop au rythme
        // du polling Envoy), utilise pour calculer conso_all_wNow des
        // qu'un nouveau message du capteur general arrive.
        lastProdWNow: 0,
        // Dernier payload brut recu (avant parsing), pour publication en mode
        // debug (voir publishDebugPayloads). Non persisté.
        lastRawPayload: undefined,
        // energyWh reste undefined tant qu'aucune lecture valide n'a ete
        // recue: un 0 initial etait publié (retained) des le demarrage, avant
        // le premier message du capteur (incident 2026-10-25).
        import: { baselineWh: this.config.generalMeterImportBaselineWh, energyWh: undefined },
        export: { baselineWh: this.config.generalMeterExportBaselineWh, energyWh: undefined },
      },
    };

    this.haDevice = {
      identifiers: [this.serial],
      manufacturer: "Enphase",
      model: "Envoy S Meter",
      name: "Envoy",
    };

    this.sensorsDef = {};
    // Chemin relatif au module (et non process.cwd()): reste correct quel
    // que soit le repertoire depuis lequel le service est lance (npm start,
    // Docker WORKDIR, ou un autre cwd) — un cwd inattendu ferait sinon
    // echouer ce chargement en silence et desactiverait toute l'autodiscovery
    // HA sans qu'aucun log n'explique pourquoi.
    const sensorsPath = fileURLToPath(new URL("./device-def/sensors-def.json", import.meta.url));
    try {
      if (!fs.existsSync(sensorsPath)) {
        this.log.warn("fichier de définitions HA introuvable: autodiscovery désactivée", { sensorsPath });
      } else {
        const content = fs.readFileSync(sensorsPath, "utf-8");
        this.sensorsDef = JSON.parse(content);
      }
    } catch (err) {
      this.log.warn("fichier de définitions HA invalide: autodiscovery désactivée", {
        sensorsPath,
        message: err?.message ?? String(err),
      });
      this.sensorsDef = {};
    }
  }

  async waitForMqttConnect(client, timeoutMs) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new Error(`Timeout connexion MQTT après ${timeoutMs}ms`));
      }, timeoutMs);

      client.once("connect", () => {
        clearTimeout(t);
        resolve();
      });

      client.once("error", (err) => {
        clearTimeout(t);
        reject(err);
      });
    });
  }

  getNowPartsInTz() {
    const tz = this.config.timeZoneName || "Europe/Paris";
    const dtf = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      // Important: certains environnements retournent "24" à minuit.
      // En forçant h23, on obtient 00..23. (Et on garde un fallback plus bas.)
      hourCycle: "h23",
      hour12: false,
    });
    const parts = dtf.formatToParts(new Date());
    const get = (type) => parts.find((p) => p.type === type)?.value;
    const year = get("year");
    const month = get("month");
    const day = get("day");
    let hour = Number(get("hour") || 0);
    const minute = Number(get("minute") || 0);
    const second = Number(get("second") || 0);

    const date = year && month && day ? `${year}-${month}-${day}` : new Date().toISOString().slice(0, 10);

    // Fallback robuste: si l'heure arrive à 24 (observé sur certains runtimes à minuit),
    // on la ramène à 0. `year`/`month`/`day` sont déjà ceux du nouveau jour dans ce cas
    // (confirmé empiriquement sur ICU 76.1/Node 20 et reproduit en prod le 2026-08-04/05:
    // avancer `date` d'un jour supplémentaire ici sautait carrément le jour suivant,
    // provoquant un rollover fantôme puis un second rollover correctif une heure plus
    // tard qui corrompait `_00h_veille`).
    if (hour === 24) {
      hour = 0;
    }

    return { date, hour, minute, second };
  }

  resolveStateFilePath(configuredPath, defaultFileName) {
    const fallback = path.join(process.cwd(), "data", defaultFileName);
    const p = String(configuredPath ?? "").trim();
    if (!p) return fallback;
    if (path.isAbsolute(p)) return p;
    return path.join(process.cwd(), p);
  }

  loadMidnightReferencesFromDisk() {
    const stateFilePath = this.midnightReferencesStateFilePath;
    if (!stateFilePath || !fs.existsSync(stateFilePath)) return;

    try {
      const raw = fs.readFileSync(stateFilePath, "utf-8");
      const persisted = JSON.parse(raw);

      // Format sur disque: midnightReferences.index_00h/index_00h_veille, cles
      // = nom court du capteur (ex: "conso_all"), plus lisible que le format
      // interne a plat ("conso_all/whLifetime"/"conso_all/whLifetime_veille")
      // utilisé en memoire (voir dailySensors, calculateDailyValues). Les deux
      // buckets sont symetriques: yesterday n'est jamais persisté tel quel,
      // toujours dérivé de _00h - _00h_veille (voir republishMidnightReferencesToMqtt).
      const index00h = persisted?.midnightReferences?.index_00h;
      if (index00h && typeof index00h === "object") {
        for (const [sensor, value] of Object.entries(index00h)) {
          const numeric = Number(value);
          if (Number.isFinite(numeric)) this.midnightReferences[`${sensor}/whLifetime`] = numeric;
        }
      }

      const index00hVeille = persisted?.midnightReferences?.index_00h_veille;
      if (index00hVeille && typeof index00hVeille === "object") {
        for (const [sensor, value] of Object.entries(index00hVeille)) {
          const numeric = Number(value);
          if (Number.isFinite(numeric)) this.midnightReferences[`${sensor}/whLifetime_veille`] = numeric;
        }
      }

      if (/^\d{4}-\d{2}-\d{2}$/.test(String(persisted?.lastMidnightCheck ?? ""))) {
        this.lastMidnightCheck = persisted.lastMidnightCheck;
      }

      this.log.info("references minuit restaurées depuis disque", {
        stateFilePath,
        sensors: Object.keys(this.midnightReferences).length,
        lastMidnightCheck: this.lastMidnightCheck,
      });
    } catch (err) {
      this.log.warn("impossible de lire les references minuit", {
        stateFilePath,
        message: err?.message ?? String(err),
      });
    }
  }

  async republishMidnightReferencesToMqtt() {
    for (const sensor of this.dailySensors) {
      const refValue = this.midnightReferences[sensor];
      if (refValue != null) {
        await this.publish(`${this.topicData}/${sensor}_00h`, String(refValue), { retain: true });
      }

      // yesterday derive de _00h/_00h_veille (jamais son propre etat), meme
      // calcul qu'au rollover — voir checkAndUpdateMidnightReferences.
      const veilleValue = this.midnightReferences[`${sensor}_veille`];
      if (refValue != null && veilleValue != null) {
        const yesterdayField = sensor.replace("whLifetime", "yesterday");
        const yesterdayValue = Math.max(0, Math.round(refValue - veilleValue));
        await this.publish(`${this.topicData}/${yesterdayField}`, String(yesterdayValue), { retain: true });
      }
    }

    if (this.lastMidnightCheck != null) {
      await this.publish(`${this.topicData}/last_midnight_check`, this.lastMidnightCheck, { retain: true });
    }
  }

  saveMidnightReferencesToDisk() {
    const stateFilePath = this.midnightReferencesStateFilePath;
    if (!stateFilePath) return;

    try {
      fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });

      // Re-derive index_00h/index_00h_veille (nom court) depuis le format
      // interne a plat — voir loadMidnightReferencesFromDisk. yesterday n'est
      // jamais persisté (toujours dérivé des deux index).
      const index00h = {};
      const index00hVeille = {};
      for (const [key, value] of Object.entries(this.midnightReferences)) {
        if (key.endsWith("/whLifetime_veille")) {
          index00hVeille[key.slice(0, -"/whLifetime_veille".length)] = value;
        } else if (key.endsWith("/whLifetime")) {
          index00h[key.slice(0, -"/whLifetime".length)] = value;
        }
      }

      const payload = {
        midnightReferences: { index_00h: index00h, index_00h_veille: index00hVeille },
        lastMidnightCheck: this.lastMidnightCheck ?? null,
      };

      // Ecriture atomique (tmp + rename, meme repertoire donc meme systeme
      // de fichiers): un writeFileSync direct sur stateFilePath laisserait
      // un JSON tronque en cas de coupure/kill pendant l'ecriture (ex:
      // redemarrage brutal du container Docker), faisant echouer le parse
      // au prochain demarrage et reinitialisant _00h sur l'instant du
      // redemarrage au lieu du vrai minuit (voir loadMidnightReferencesFromDisk).
      const tmpPath = `${stateFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), "utf-8");
      fs.renameSync(tmpPath, stateFilePath);
    } catch (err) {
      this.log.warn("impossible de sauvegarder les references minuit", {
        stateFilePath,
        message: err?.message ?? String(err),
      });
    }
  }

  async start() {
    this.running = true;

    const url = `mqtt://${this.config.mqttHost}:${this.config.mqttPort}`;
    this.log.info(`connexion MQTT à ${url} ...`);
    const client = mqtt.connect(url, {
      username: this.config.mqttUsername,
      password: this.config.mqttPassword,
      reconnectPeriod: 2000,
      connectTimeout: 60_000,
    });
    this.mqttClient = client;

    client.on("connect", () => this.log.info("MQTT connecté"));
    client.on("reconnect", () => this.log.warn("MQTT reconnect..."));
    client.on("offline", () => this.log.warn("MQTT offline"));
    client.on("close", () => this.log.warn("MQTT close"));
    client.on("error", (err) => this.log.error("MQTT error", { message: err?.message ?? String(err) }));

    await this.waitForMqttConnect(client, 60_000);

    await this.publishStatus("online");

    this.installMqttListeners(client);
    this.loadMidnightReferencesFromDisk();
    // Le fichier disque est la source de verite au demarrage: on republie
    // immediatement en retained pour resynchroniser MQTT/HA, sans attendre un
    // eventuel rollover (qui peut n'arriver que 24h plus tard).
    await this.republishMidnightReferencesToMqtt();

    if (!this.generalMeter.topic) {
      this.log.info("capteur général non configuré: point réseau lu sur le CT net-consumption de l'Envoy");
    } else {
      if (!Number.isFinite(this.generalMeter.state.import.baselineWh)) {
        this.log.warn(
          "sensors.general_meter.import_baseline_wh manquant: import/whLifetime ne sera pas produit",
        );
      }
      if (!Number.isFinite(this.generalMeter.state.export.baselineWh)) {
        this.log.warn(
          "sensors.general_meter.export_baseline_wh manquant: to_grid/eco/conso_all (whLifetime) ne seront pas produits",
        );
      }
    }

    try {
      const currentData = await this.getCorrectedFullData();
      await this.initializeMissingReferences(currentData);

      if (this.config.haAutodiscovery) {
        await this.publishHaDiscovery(currentData);
        this.haDiscoveryPublished = true;
      }
    } catch (err) {
      this.log.warn("lecture initiale Envoy impossible (le service continue)", { message: err?.message ?? String(err) });
    }

    const tasks = [];
    if (this.config.highFrequencyEnabled) tasks.push(this.publishRawLoop());
    tasks.push(this.publishFullLoop());

    await Promise.all(tasks);
  }

  async stop() {
    this.running = false;

    if (this.mqttClient) {
      try {
        await this.publishStatus("offline");
      } catch {
        // ignore
      }

      await new Promise((resolve) => {
        this.mqttClient?.end(true, {}, () => resolve());
      });
    }
  }

  // Publie l'autodiscovery HA (device-based + capteurs dedies PV/conso nette)
  // pour l'ensemble de champs derive de `dataForFields`. Facteur commun aux
  // trois points d'appel (demarrage, boucle full, rollover minuit) qui
  // avaient chacun une copie de cette sequence — les garder synchronisees a
  // la main etait une source d'oubli a chaque evolution de l'autodiscovery.
  async publishHaDiscovery(dataForFields) {
    const dailyKeys = Object.keys(this.calculateDailyValues(dataForFields));
    const yesterdayKeys = dailyKeys.map((k) => k.replace("today", "yesterday"));
    // Champs de sante (voir publishHealth): jamais presents dans dataForFields
    // (topics dedies publies separement), declares ici pour que l'autodiscovery
    // les cree des le premier cycle plutot que d'attendre une valeur reelle.
    const healthKeys = [
      "health/last_success_ts",
      "health/consecutive_failures",
      "health/last_error",
      "health/problem",
    ];
    if (this.generalMeter.topic) healthKeys.push("health/general_meter_problem", "health/general_meter_last_seen_ts");

    // Capteur general configure: ses champs peuvent etre absents de
    // dataForFields (aucun message encore recu, ou capteur perime) au moment
    // de la decouverte — on les declare quand meme, sinon HA ne les
    // decouvrirait qu'au rollover minuit suivant.
    const dataFields = new Set(Object.keys(dataForFields));
    if (this.generalMeter.topic) for (const field of GRID_DERIVED_FIELDS) dataFields.add(field);
    for (const sensor of this.dailySensors) {
      if (!dataFields.has(sensor)) continue;
      const todayKey = sensor.replace("whLifetime", "today");
      if (!dailyKeys.includes(todayKey)) {
        dailyKeys.push(todayKey);
        yesterdayKeys.push(sensor.replace("whLifetime", "yesterday"));
      }
    }
    const allFields = [...dataFields, ...dailyKeys, ...yesterdayKeys, ...healthKeys];

    await publishHaAutodiscoveryDynamic({
      mqtt: this.mustClient(),
      device: this.haDevice,
      topicData: this.topicData,
      fields: allFields,
      sensorsDef: this.sensorsDef,
      configTopicOverride: this.config.haDiscoveryTopic,
      qos: this.config.haDiscoveryQos,
      log: this.log.child("ha"),
    });

    if (this.config.pvProdSensorEnabled) {
      await publishEnergySensorDiscovery({
        mqtt: this.mustClient(),
        baseTopic: this.config.pvProdTopic,
        name: this.config.pvProdSensorName,
        field: "energy",
        log: this.log.child("ha"),
      });
    }

    if (this.config.consoNetSensorEnabled) {
      await publishEnergySensorDiscovery({
        mqtt: this.mustClient(),
        baseTopic: this.config.consoNetTopic,
        name: this.config.consoNetSensorName,
        field: "energy",
        log: this.log.child("ha"),
      });
    }
  }

  installMqttListeners(client) {
    if (this.generalMeter.topic) {
      client.subscribe(this.generalMeter.topic);
      this.log.info("capteur général MQTT activé", {
        topic: this.generalMeter.topic,
        powerField: this.generalMeter.powerField,
        voltageField: this.generalMeter.voltageField,
        currentField: this.generalMeter.currentField,
        importIndexField: this.generalMeter.importIndexField,
        exportIndexField: this.generalMeter.exportIndexField,
        indexUnit: this.generalMeter.indexUnit,
        importBaselineWh: this.generalMeter.state.import.baselineWh,
        exportBaselineWh: this.generalMeter.state.export.baselineWh,
        availabilityTopic: this.generalMeter.availabilityTopic,
        maxAgeMs: this.generalMeter.maxAgeMs,
      });
      if (this.generalMeter.availabilityTopic) client.subscribe(this.generalMeter.availabilityTopic);
    }

    client.subscribe(this.topicAccessTokenRequest);

    client.on("message", (topicBuf, payloadBuf) => {
      const topic = String(topicBuf);
      const payload = payloadBuf.toString();

      if (topic === this.topicAccessTokenRequest) {
        this.handleAccessTokenRequest().catch((err) => {
          this.log.warn("réponse access_token MQTT échouée", { message: err?.message ?? String(err) });
        });
        return;
      }

      if (this.generalMeter.availabilityTopic && topic === this.generalMeter.availabilityTopic) {
        this.handleGeneralMeterAvailability(payload);
        return;
      }

      if (this.generalMeter.topic && topic === this.generalMeter.topic) {
        this.generalMeter.state.lastRawPayload = payload;

        const { powerW, voltageV, currentA, energyFlow, importWh, exportWh } =
          this.parseGeneralMeterPayload(payload);
        if (!Number.isFinite(powerW)) return;

        // Un message exploitable prouve que le capteur est en ligne, meme si
        // son LWT retained dit encore le contraire.
        this.generalMeter.state.lastMessageAt = Date.now();
        if (this.generalMeter.availabilityTopic) this.generalMeter.state.available = true;
        this.refreshGeneralMeterStaleness();

        this.generalMeter.state.currentPowerW = powerW;
        if (Number.isFinite(voltageV)) this.generalMeter.state.voltageV = voltageV;
        if (Number.isFinite(currentA)) this.generalMeter.state.currentA = currentA;
        if (energyFlow != null) this.generalMeter.state.energyFlow = energyFlow;

        // energyWh = brut - baseline, calcule des la lecture du payload (voir
        // applyGeneralMeterReading) — la baseline elle-meme est une constante
        // de config, jamais touchee ici.
        if (Number.isFinite(importWh)) {
          this.applyGeneralMeterReading(this.generalMeter.state.import, importWh, "capteur général (import)");
        }
        if (Number.isFinite(exportWh)) {
          this.applyGeneralMeterReading(this.generalMeter.state.export, exportWh, "capteur général (export)");
        }

        // Publication immediate (pas d'attente du tick de publishRawLoop): le
        // capteur general pousse ses messages bien plus vite (~3/s) que le
        // polling Envoy — decoupler leur publication du timer permet a
        // conso_net_wNow/conso_all_wNow de suivre ce rythme.
        this.publishGeneralMeterRawPower(powerW).catch((err) => {
          this.log.warn("publication raw capteur général échouée", {
            message: err?.message ?? String(err),
          });
        });
      }
    });
  }

  // Topic de disponibilité du capteur general: payload brut ("online"/
  // "offline", LWT ESPHome) ou JSON {"state": "online"} (availability
  // Zigbee2MQTT). Une valeur inconnue est ignorée.
  handleGeneralMeterAvailability(payload) {
    let value = String(payload ?? "").trim();
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && parsed.state != null) value = String(parsed.state);
    } catch {
      // payload brut
    }
    value = value.toLowerCase();

    if (value === this.generalMeter.payloadAvailable) this.generalMeter.state.available = true;
    else if (value === this.generalMeter.payloadNotAvailable) this.generalMeter.state.available = false;
    else return;

    if (this.refreshGeneralMeterStaleness() && this.mqttClient) {
      this.publishHealth().catch((err) => {
        this.log.warn("publication santé échouée", { message: err?.message ?? String(err) });
      });
    }
  }

  // Le capteur general configure est-il inutilisable a l'instant `now` ?
  // Perime si annonce hors ligne, si aucun message n'a encore ete recu, ou si
  // le dernier date de plus de maxAgeMs. Toujours false sans capteur general
  // (le CT Envoy est alors la source, voir envoyDerivedFields.js).
  isGeneralMeterStale(now = Date.now()) {
    if (!this.generalMeter.topic) return false;
    const { available, lastMessageAt } = this.generalMeter.state;
    if (available === false) return true;
    if (lastMessageAt == null) return true;
    return now - lastMessageAt > this.generalMeter.maxAgeMs;
  }

  // Recalcule l'etat perime/frais et journalise les transitions. Renvoie true
  // si l'etat a change.
  refreshGeneralMeterStaleness(now = Date.now()) {
    const stale = this.isGeneralMeterStale(now);
    const previous = this.generalMeter.state.stale;
    if (stale === previous) return false;
    this.generalMeter.state.stale = stale;

    const lastMessageAt = this.generalMeter.state.lastMessageAt;
    if (stale && previous !== undefined) {
      this.log.warn("capteur général périmé: champs du point réseau suspendus", {
        available: this.generalMeter.state.available,
        lastMessageAgeMs: lastMessageAt == null ? undefined : now - lastMessageAt,
        maxAgeMs: this.generalMeter.maxAgeMs,
      });
    } else if (!stale) {
      this.log.info("capteur général disponible: champs du point réseau publiés");
    }
    return true;
  }

  async publishGeneralMeterRawPower(powerW) {
    const netW = Math.round(powerW);
    const allW = Math.round(this.generalMeter.state.lastProdWNow + powerW);

    await this.publish(`${this.topicRaw}/conso_net_wNow`, String(netW), { retain: false, debug: false });
    await this.publish(`${this.topicRaw}/conso_all_wNow`, String(allW), { retain: false, debug: false });

    if (this.generalMeter.state.energyFlow != null) {
      await this.publish(`${this.topicRaw}/conso_net_energy_flow`, this.generalMeter.state.energyFlow, {
        retain: false,
        debug: false,
      });
    }
  }

  async publishRawLoop() {
    const intervalMs = Math.max(250, Number(this.config.highFrequencyIntervalMs ?? 1000));

    this.log.debug("raw loop démarrée", { intervalMs });

    while (this.running) {
      const start = Date.now();
      try {
        const rawData = await this.api.getRawData({ debug: false });

        // prod_wNow reste borné par le rythme de polling Envoy (source
        // unique de la production) — bruit de veille clampé à 0 comme avant.
        const prodRaw = Number(rawData.prod_wNow);
        const prodW = Number.isFinite(prodRaw) && prodRaw < 5 ? 0 : prodRaw;
        if (Number.isFinite(prodW)) {
          this.generalMeter.state.lastProdWNow = prodW;
        }

        const adjustedRawData = { ...rawData, prod_wNow: prodW };
        delete adjustedRawData.conso_net_wNow;
        delete adjustedRawData.conso_all_wNow;

        if (!this.generalMeter.topic) {
          // Mode Envoy seul: solde net lu sur le CT net-consumption, meme
          // identite conso_all = prod + net que cote full (deriveEnvoyFields).
          const netW = Number(rawData.conso_net_wNow);
          if (Number.isFinite(netW)) {
            adjustedRawData.conso_net_wNow = Math.round(netW);
            adjustedRawData.conso_all_wNow = Math.round(this.generalMeter.state.lastProdWNow + netW);
            adjustedRawData.conso_net_energy_flow = netW < 0 ? "producing" : "consuming";
          }
        } else {
          // conso_net_wNow/conso_all_wNow sont republiés ici comme heartbeat
          // (au rythme du tick Envoy) à partir du dernier état connu du
          // capteur général, tant qu'il est frais — leur publication "rapide"
          // a lieu par ailleurs dès reception d'un message MQTT du capteur
          // (voir publishGeneralMeterRawPower, appelé depuis
          // installMqttListeners). Perimé: rien n'est publié (pas de valeur
          // figée).
          this.refreshGeneralMeterStaleness();
          if (!this.generalMeter.state.stale) {
            const netW = this.generalMeter.state.currentPowerW;
            adjustedRawData.conso_net_wNow = Math.round(netW);
            adjustedRawData.conso_all_wNow = Math.round(this.generalMeter.state.lastProdWNow + netW);
            if (this.generalMeter.state.energyFlow != null) {
              adjustedRawData.conso_net_energy_flow = this.generalMeter.state.energyFlow;
            }
          }
        }

        await this.publishFields(this.topicRaw, adjustedRawData, { retain: false, debug: false });
      } catch (err) {
        this.log.warn("erreur lecture raw Envoy", { message: err?.message ?? String(err) });
      }

      const elapsed = Date.now() - start;
      const sleepMs = Math.max(0, intervalMs - elapsed);
      await sleep(sleepMs);
    }
  }

  async publishFullLoop() {
    this.log.debug("full loop démarrée", { intervalMs: this.config.pollingIntervalMs });
    while (this.running) {
      const start = Date.now();
      try {
        const fullData = await this.getCorrectedFullData();
        await this.publishDebugPayloads();
        await this.initializeMissingReferences(fullData);
        await this.checkAndUpdateMidnightReferences(fullData);

        if (this.config.haAutodiscovery && !this.haDiscoveryPublished) {
          await this.publishHaDiscovery(fullData);
          this.haDiscoveryPublished = true;
        }

        const dailyValues = this.calculateDailyValues(fullData);

        await this.publishFields(this.topicData, fullData, { retain: true });
        await this.publishFields(this.topicData, dailyValues, { retain: true });

        if (this.config.pvProdSensorEnabled) {
          await publishPvProductionSensors({ mqtt: this.mustClient(), topic: this.config.pvProdTopic, data: fullData, log: this.log.child("ha") });
        }

        if (this.config.consoNetSensorEnabled) {
          await publishConsumptionSensors({ mqtt: this.mustClient(), topic: this.config.consoNetTopic, data: fullData, log: this.log.child("ha") });
        }

        this.recordPollSuccess();
      } catch (err) {
        this.log.warn("erreur lecture full Envoy", { message: err?.message ?? String(err) });
        this.recordPollFailure(err);
      }

      await this.publishHealth();

      const elapsed = Date.now() - start;
      const intervalMs = Math.max(1000, Number(this.config.pollingIntervalMs ?? 60_000));
      const sleepMs = Math.max(0, intervalMs - elapsed);
      await sleep(sleepMs);
    }
  }

  recordPollSuccess() {
    this.health.lastSuccessAt = Date.now();
    this.health.consecutiveFailures = 0;
    this.health.lastError = undefined;
  }

  recordPollFailure(err) {
    this.health.consecutiveFailures += 1;
    this.health.lastError = err?.message ?? String(err);
  }

  // Publie l'etat de sante du cycle de polling "full", a chaque iteration
  // (succes comme echec) — voir publishFullLoop. health/problem est le
  // binary_sensor d'alerte destine a l'automatisation HA: il ne passe a ON
  // qu'apres healthFailureThreshold echecs consecutifs, pour ne pas alerter
  // sur un accroc reseau isole. health/last_success_ts reste fige (retained)
  // sur la derniere reussite tant que les echecs continuent, ce qui permet
  // de mesurer la duree de la panne cote HA.
  async publishHealth() {
    const problem = this.health.consecutiveFailures >= this.healthFailureThreshold;
    const fields = {
      "health/consecutive_failures": this.health.consecutiveFailures,
      "health/problem": problem ? "ON" : "OFF",
      // "none" plutot que "": un payload retained vide est traité par le
      // broker MQTT comme une demande de SUPPRESSION du message retained
      // (spec MQTT), pas comme une valeur vide stockée — un abonné qui se
      // (re)connecte après coup (ex: redemarrage HA) ne verrait alors plus
      // rien du tout sur ce topic plutot qu'un etat "pas d'erreur" explicite.
      "health/last_error": this.health.lastError ?? "none",
    };
    if (this.health.lastSuccessAt != null) {
      fields["health/last_success_ts"] = Math.floor(this.health.lastSuccessAt / 1000);
    }
    // Capteur general (si configure): ON des qu'il est perimé — les champs
    // du point reseau ne sont alors plus publiés (voir deriveEnvoyFields).
    if (this.generalMeter.topic) {
      this.refreshGeneralMeterStaleness();
      fields["health/general_meter_problem"] = this.isGeneralMeterStale() ? "ON" : "OFF";
      const lastMessageAt = this.generalMeter.state.lastMessageAt;
      if (lastMessageAt != null) fields["health/general_meter_last_seen_ts"] = Math.floor(lastMessageAt / 1000);
    }
    await this.publishFields(this.topicData, fields, { retain: true, debug: false });
  }

  async publishStatus(status) {
    await this.publish(`${this.baseTopic}/${this.serial}/lwt`, status, { retain: true });
  }

  // Répond au topic de requête (voir constructeur) avec le token d'accès
  // Envoy courant, pour que scripts/diag.js puisse tester l'Envoy local sans
  // jamais appeler le cloud Enphase lui-même. Publié SANS retain et
  // uniquement sur demande explicite (jamais en continu): c'est un secret
  // sensible — n'importe qui avec accès au broker pourrait sinon interroger
  // l'Envoy en se faisant passer pour ce service tant que le token n'a pas
  // expiré (12h).
  async handleAccessTokenRequest() {
    const snapshot = this.api.getAuthSnapshot();
    const payload = snapshot
      ? JSON.stringify({ token: snapshot.authToken, expiresAt: snapshot.tokenExpiresAt })
      : JSON.stringify({ error: "aucun token valide actuellement" });
    await this.publish(this.topicAccessToken, payload, { retain: false, debug: false });
  }

  // Republie le dernier payload brut de chaque endpoint Envoy (avant tout
  // renommage/calcul) et du capteur general, un sous-topic par source, pour
  // faciliter le debug sans avoir a activer un sniffer HTTP/MQTT externe.
  // Actif uniquement si logging.level (ou LOG_LEVEL) vaut "debug".
  async publishDebugPayloads() {
    if (this.log.level !== "debug") return;

    const raw = this.api.lastRawPayloads ?? {};
    const entries = [
      ["meters_info", raw.metersInfo],
      ["meters_readings", raw.metersReadings],
      ["consumption_reports", raw.consumptionReports],
      ["production_v1", raw.productionV1],
    ];

    for (const [suffix, value] of entries) {
      if (value === undefined) continue;
      await this.publish(`${this.topicDebug}/${suffix}`, JSON.stringify(value), { retain: true, debug: false });
    }

    const generalMeterPayload = this.generalMeter.state.lastRawPayload;
    if (generalMeterPayload !== undefined) {
      await this.publish(`${this.topicDebug}/general_meter`, generalMeterPayload, { retain: true, debug: false });
    }
  }

  async initializeMissingReferences(currentData) {
    let changed = false;
    for (const sensor of this.dailySensors) {
      const existing = this.midnightReferences[sensor];
      if (existing == null && currentData[sensor] != null) {
        const value = Number(currentData[sensor]);
        if (!Number.isFinite(value)) continue;
        this.midnightReferences[sensor] = value;
        changed = true;
        const topic = `${this.topicData}/${sensor}_00h`;
        await this.publish(topic, String(value), { retain: true });
      }
    }
    if (changed) this.saveMidnightReferencesToDisk();
  }

  // Verifie qu'une valeur lue au moment du snapshot minuit est plausible
  // avant de l'utiliser pour geler whLifetime_00h. Un whLifetime est un
  // compteur cumulatif materiel: il ne peut physiquement que croitre (ou
  // rester egal) d'un jour a l'autre. Toute lecture qui viole cet invariant
  // est presque toujours le signe d'une source amont invalide/indisponible
  // exactement au moment du snapshot (payload MQTT null/glitch d'un device
  // tiers, voir incident 2026-09-21/22: to_grid/conso_net figes a 0 pendant
  // ~26h, puis gelés comme _00h au rollover suivant), jamais un vrai
  // comportement du compteur — on la rejette plutot que de geler une
  // reference fausse.
  assessMidnightSnapshotValidity(value, previousTodayRef, { maxDeltaWh } = {}) {
    if (!Number.isFinite(value)) return { valid: false, reason: "valeur non numerique" };

    if (previousTodayRef != null) {
      // previousTodayRef === 0 est laissé passer: un compteur tout juste
      // rebaseliné (jamais encore vu de valeur non nulle) peut legitimement
      // rester a 0 un moment — seule une VRAIE baisse depuis une reference
      // deja non nulle est un signal fiable de glitch.
      if (previousTodayRef > 0 && value === 0) {
        return { valid: false, reason: "valeur retombee a 0 alors qu'une reference _00h non nulle existe" };
      }
      if (value < previousTodayRef) {
        return { valid: false, reason: "valeur inferieure a l'ancienne reference _00h (compteur qui recule)" };
      }
      // Saut au-dela du plafond physique (maxDeltaWh, deja mis a l'echelle du
      // nombre de jours ecoules): typique d'un index derive (eco = prod -
      // export) gonflé par une source amont figee a 0 au moment du snapshot,
      // que le seul controle de croissance ne detecte pas (incident
      // 2026-09-24: eco_00h gelé a 730246 au lieu de ~655485).
      if (Number.isFinite(maxDeltaWh) && value - previousTodayRef > maxDeltaWh) {
        return {
          valid: false,
          reason: `saut de ${Math.round(value - previousTodayRef)} Wh depuis l'ancienne reference _00h, au-dela du plafond de ${Math.round(maxDeltaWh)} Wh`,
        };
      }
    }

    return { valid: true };
  }

  async checkAndUpdateMidnightReferences(currentData) {
    const now = this.getNowPartsInTz();
    const currentDate = now.date;

    if (this.lastMidnightCheck === undefined) {
      // Premier appel depuis le demarrage du service: on memorise juste le jour
      // courant sans declencher de rollover (sinon un demarrage a 14h serait pris
      // pour un changement de jour et ecraserait les references _00h a tort).
      this.lastMidnightCheck = currentDate;
      this.pendingMidnightSensors = new Set();
      this.saveMidnightReferencesToDisk();
      return;
    }

    if (this.lastMidnightCheck !== currentDate) {
      // Le jour a change depuis la derniere iteration de la boucle complete,
      // quelle que soit l'heure exacte ou la valeur de polling.interval_ms: on
      // ne rate jamais le rollover (contrairement a une fenetre d'horloge fixe
      // autour de minuit) — seule sa precision depend de la frequence de
      // polling. On ouvre une fenetre de rollover pour tous les capteurs
      // journaliers; ceux dont la lecture est jugee invalide (voir
      // assessMidnightSnapshotValidity) restent "en attente" et sont
      // retentes aux cycles suivants (this.pendingMidnightSensors), sans
      // attendre le prochain changement de jour.
      this.pendingMidnightSensors = new Set(this.dailySensors);
      // Nombre de jours depuis le dernier rollover (>1 si le service est reste
      // arrete): met a l'echelle le plafond de saut de assessMidnightSnapshotValidity.
      const elapsedMs = Date.parse(currentDate) - Date.parse(this.lastMidnightCheck);
      this.midnightGapDays = Number.isFinite(elapsedMs) ? Math.max(1, Math.round(elapsedMs / 86_400_000)) : 1;
      this.lastMidnightCheck = currentDate;
    }

    if (this.pendingMidnightSensors.size === 0) return;

    // _00h et _00h_veille sont deux index symetriques, traites exactement de
    // la meme facon: chacun capture en direct sur currentData au moment de son
    // propre rollover, jamais mis en cache entre deux ticks. yesterday est
    // purement DERIVE de ces deux index (jamais son propre etat persistant) —
    // memes principe que today (toujours recalcule depuis currentData - _00h,
    // jamais un probleme depuis le debut). Avant ce design, yesterday etait
    // calcule contre un instantane RAM ("previousFullData") mis a jour
    // uniquement quand le polling Envoy reussissait: en cas d'echecs repetes
    // prolonges, ce cache pouvait geler silencieusement pres de l'ancien _00h,
    // produisant un delta minuscule au rollover suivant (incident constate en
    // prod le 2026-08-02: yesterday tombé a 2 Wh au lieu d'environ 15837 Wh,
    // sans aucun redemarrage). En derivant toujours yesterday de deux index
    // capturés en direct, ce risque de gel silencieux disparait entierement.
    const rolledSensors = [];
    for (const sensor of this.pendingMidnightSensors) {
      if (currentData[sensor] == null) continue;
      const value = Number(currentData[sensor]);
      const previousTodayRef = this.midnightReferences[sensor];

      const validity = this.assessMidnightSnapshotValidity(value, previousTodayRef, {
        maxDeltaWh: this.maxDailyWh[sensor] * (this.midnightGapDays ?? 1),
      });
      if (!validity.valid) {
        this.log.warn("snapshot minuit ignoré: donnée amont jugée invalide, ancien _00h conservé", {
          sensor,
          value,
          previousTodayRef,
          reason: validity.reason,
          date: currentDate,
        });
        continue;
      }

      const veilleKey = `${sensor}_veille`;
      if (previousTodayRef != null) {
        this.midnightReferences[veilleKey] = previousTodayRef;
      }

      this.midnightReferences[sensor] = value;
      const topic = `${this.topicData}/${sensor}_00h`;
      await this.publish(topic, String(value), { retain: true });
      rolledSensors.push(sensor);
    }

    for (const sensor of rolledSensors) this.pendingMidnightSensors.delete(sensor);

    // Rien de nouveau ce cycle (tous les capteurs restants sont invalides ou
    // absents de currentData): on retentera au prochain cycle, sans rien
    // publier/persister de plus.
    if (rolledSensors.length === 0) return;

    for (const sensor of rolledSensors) {
      const todayRef = this.midnightReferences[sensor];
      const veilleRef = this.midnightReferences[`${sensor}_veille`];
      if (todayRef == null || veilleRef == null) continue;
      const yesterdayValue = Math.max(0, Math.round(todayRef - veilleRef));
      const yesterdayField = sensor.replace("whLifetime", "yesterday");
      await this.publish(`${this.topicData}/${yesterdayField}`, String(yesterdayValue), { retain: true });
    }

    this.saveMidnightReferencesToDisk();
    // Publié en retained (comme les topics _00h), pour affichage/debug uniquement:
    // la restauration au demarrage se fait desormais depuis le fichier d'etat
    // (voir doc 5.2), pas depuis ce topic.
    await this.publish(`${this.topicData}/last_midnight_check`, currentDate, { retain: true });

    if (this.config.haAutodiscovery && this.mqttClient) {
      await this.publishHaDiscovery(currentData);
    }
  }

  extractByPath(obj, pathExpr) {
    if (!pathExpr) return obj;
    return String(pathExpr)
      .split(".")
      .filter(Boolean)
      .reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
  }

  normalizeGeneralMeterIndexWh(rawIndex) {
    // Piège JS: Number(null) === 0, une valeur *finite* — un champ JSON
    // explicitement `null` (device MQTT tiers indisponible/payload
    // transitoire, voir incident 2026-09-21/22 sur
    // energy_sensor_0xa4c138e8a839ce00) ne doit jamais être lu comme "0 Wh",
    // sous peine d'être ensuite traité comme une vraie lecture par
    // applyGeneralMeterReading puis figé comme whLifetime_00h au rollover
    // minuit suivant.
    if (rawIndex == null) return NaN;

    const numeric = Number(rawIndex);
    if (!Number.isFinite(numeric)) return NaN;

    const unit = String(this.generalMeter.indexUnit ?? "kwh").toLowerCase();
    if (unit === "kwh") return numeric * 1000;
    if (unit === "wh") return numeric;

    // Heuristique "auto": decimal ou valeur "raisonnable" => kWh, sinon Wh.
    const asString = typeof rawIndex === "string" ? rawIndex.trim() : "";
    const hasDecimal = asString ? /[.,]/.test(asString) : !Number.isInteger(numeric);
    const abs = Math.abs(numeric);
    const looksLikeKwh = hasDecimal || abs <= 10_000;
    return looksLikeKwh ? numeric * 1000 : numeric;
  }

  // Le capteur general remonte "power" comme une magnitude non signée: le sens
  // du flux (import/export) est porte separement par energy_flow
  // ("producing"/"consuming"). On signe donc powerW ici, des la lecture du
  // payload — negatif en production/export, comme attendu partout ailleurs
  // dans le code (voir deriveEnvoyFields: netPowerW < 0 => export).
  signGeneralMeterPower(powerW, energyFlow) {
    if (!Number.isFinite(powerW)) return powerW;
    const flow = String(energyFlow ?? "").trim().toLowerCase();
    if (flow === "producing") return -Math.abs(powerW);
    if (flow === "consuming") return Math.abs(powerW);
    return powerW;
  }

  parseGeneralMeterPayload(payload) {
    const strPayload = String(payload ?? "").trim();
    if (!strPayload) {
      return { powerW: NaN, voltageV: NaN, currentA: NaN, energyFlow: undefined, importWh: NaN, exportWh: NaN };
    }

    let powerW = NaN;
    let voltageV = NaN;
    let currentA = NaN;
    let energyFlow;
    let importWh = NaN;
    let exportWh = NaN;

    try {
      const parsed = JSON.parse(strPayload);
      powerW = Number(this.extractByPath(parsed, this.generalMeter.powerField));
      voltageV = Number(this.extractByPath(parsed, this.generalMeter.voltageField));
      currentA = Number(this.extractByPath(parsed, this.generalMeter.currentField));

      const rawEnergyFlow = this.extractByPath(parsed, this.generalMeter.energyFlowField);
      if (rawEnergyFlow != null) energyFlow = String(rawEnergyFlow).trim().toLowerCase();

      powerW = this.signGeneralMeterPower(powerW, energyFlow);

      const rawImport = this.extractByPath(parsed, this.generalMeter.importIndexField);
      importWh = this.normalizeGeneralMeterIndexWh(rawImport);

      const rawExport = this.extractByPath(parsed, this.generalMeter.exportIndexField);
      exportWh = this.normalizeGeneralMeterIndexWh(rawExport);
    } catch {
      // payload non JSON: tous les champs restent NaN
    }

    if (!Number.isFinite(powerW)) {
      this.log.debug("message capteur general ignoré: puissance non numérique", {
        topic: this.generalMeter.topic,
        preview: strPayload.slice(0, 120),
      });
    }

    return { powerW, voltageV, currentA, energyFlow, importWh, exportWh };
  }

  // Calcule energyWh = brut - baseline pour un registre du capteur general
  // (import ou export), a chaque lecture du payload — voir
  // installMqttListeners. La baseline elle-meme (registerState.baselineWh)
  // est une constante de configuration (sensors.general_meter.*_baseline_wh),
  // relevée une fois pour toutes par l'utilisateur a l'installation physique
  // du capteur: cette fonction ne la capture ni ne la modifie jamais — si
  // elle est absente (mauvaise config), la lecture est simplement ignorée.
  //
  // Garde-fou monotone: tant que la baseline ne change pas, un registre
  // materiel ne peut physiquement pas faire baisser energyWh. Toute lecture
  // qui produirait une baisse est donc forcement un glitch (payload corrompu,
  // capteur qui redemarre) — elle est ignorée, jamais publiée. Un vrai
  // remplacement physique du capteur necessite de reconfigurer manuellement
  // une nouvelle baseline (sensors.general_meter.*_baseline_wh).
  applyGeneralMeterReading(registerState, indexWh, label) {
    if (!Number.isFinite(registerState.baselineWh)) {
      this.log.debug(`lecture ${label} ignorée: aucune baseline configurée`, {
        indexWh: Math.round(indexWh),
      });
      return;
    }

    const candidateEnergyWh = indexWh - registerState.baselineWh;
    if (registerState.energyWh != null && candidateEnergyWh < registerState.energyWh) {
      this.log.debug(`lecture ${label} ignorée: energyWh en baisse (glitch probable)`, {
        previousEnergyWh: Math.round(registerState.energyWh),
        candidateEnergyWh: Math.round(candidateEnergyWh),
      });
      return;
    }

    registerState.energyWh = candidateEnergyWh;
  }

  getExternalInputs() {
    const importState = this.generalMeter.state.import;
    const exportState = this.generalMeter.state.export;

    return {
      generalMeterConfigured: Boolean(this.generalMeter.topic),
      generalMeterStale: this.isGeneralMeterStale(),
      generalMeterPowerW: this.generalMeter.state.currentPowerW,
      generalMeterCurrentA: this.generalMeter.state.currentA,
      generalMeterEnergyFlow: this.generalMeter.state.energyFlow,
      generalMeterImportWhLifetime: Number.isFinite(importState.baselineWh) ? importState.energyWh : undefined,
      generalMeterExportWhLifetime: Number.isFinite(exportState.baselineWh) ? exportState.energyWh : undefined,
      prodBaselineWh: this.config.prodBaselineWh,
    };
  }

  deriveFullData(rawFields) {
    return deriveEnvoyFields(rawFields, this.getExternalInputs());
  }

  async getCorrectedFullData({ debug } = {}) {
    const rawFields = await this.api.getAllEnvoyData({ debug });
    return this.deriveFullData(rawFields);
  }

  calculateDailyValues(currentData) {
    const dailyValues = {};

    for (const sensor of this.dailySensors) {
      const currentValue = currentData[sensor];
      const midnightRef = Number(this.midnightReferences[sensor]);
      if (currentValue == null || !Number.isFinite(midnightRef)) continue;

      const todayField = sensor.replace("whLifetime", "today");
      const diff = Number(currentValue) - midnightRef;
      const rounded = Math.max(0, Math.round(diff));

      // Garde-fou de plausibilite: un "today" au-dela du plafond physique du
      // systeme (this.maxDailyWh) signale presque toujours un whLifetime_00h
      // gelé sur une valeur invalide (voir checkAndUpdateMidnightReferences)
      // suivi d'un rattrapage brutal de la source amont. Voir incident
      // 2026-09-21/22: to_grid aurait sinon affiché 98710 Wh de "today".
      if (rounded > (this.maxDailyWh[sensor] ?? Infinity)) {
        this.log.warn("valeur 'today' jugée aberrante, dernière valeur plausible republiée", {
          sensor,
          midnightRef,
          currentValue,
          maxDailyWh: this.maxDailyWh[sensor],
          rejectedToday: rounded,
        });
        dailyValues[todayField] = this.lastGoodDailyValues[todayField] ?? 0;
        continue;
      }

      this.lastGoodDailyValues[todayField] = rounded;
      dailyValues[todayField] = rounded;
    }

    return dailyValues;
  }

  mustClient() {
    if (!this.mqttClient) throw new Error("MQTT non connecté");
    return this.mqttClient;
  }

  async publish(topic, payload, opts) {
    const client = this.mustClient();
    if (opts?.debug !== false) {
      this.log.debug("mqtt publish", {
        topic,
        retain: Boolean(opts?.retain),
        bytes: Buffer.byteLength(String(payload ?? "")),
      });
    }
    await new Promise((resolve, reject) => {
      client.publish(topic, payload, { retain: opts.retain }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  // Publie chaque champ de `fields` sous `${topicPrefix}/{field}`, en
  // parallele: chaque topic est independant, donc attendre sequentiellement
  // l'ACK MQTT de chacun avant de publier le suivant (comme le faisait un
  // for..await ici) n'apporte aucune garantie supplementaire et ajoute une
  // latence cumulee inutile a chaque cycle (surtout en haute frequence).
  async publishFields(topicPrefix, fields, opts) {
    await Promise.all(
      Object.entries(fields).map(([field, value]) =>
        this.publish(`${topicPrefix}/${field}`, String(value), opts),
      ),
    );
  }
}
