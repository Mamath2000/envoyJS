import test from "node:test";
import assert from "node:assert/strict";

import { EnvoyMqttService } from "../src/mqttService.js";

function createSilentLog() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return this;
    },
  };
}

function createService({
  api = {},
  generalMeterTopic = "zigbee2mqtt/general",
  generalMeterImportBaselineWh,
  generalMeterExportBaselineWh,
  prodBaselineWh,
} = {}) {
  const service = new EnvoyMqttService({
    config: {
      mqttBaseTopic: "envoy",
      serialNumber: "123456789",
      generalMeterTopic,
      generalMeterPowerField: "power",
      generalMeterImportBaselineWh,
      generalMeterExportBaselineWh,
      prodBaselineWh,
      highFrequencyIntervalMs: 250,
      timeZoneName: "Europe/Paris",
      logLevel: "silent",
    },
    api,
    log: createSilentLog(),
  });

  const publishedTopics = [];
  service.publish = async (topic, payload) => {
    publishedTopics.push({ topic, payload });
  };

  return { service, publishedTopics };
}

const SAMPLE_PAYLOAD = JSON.stringify({
  current: 14.47,
  elapsed: 3110,
  energy: 4769.55,
  energy_flow: "consuming",
  linkquality: 112,
  power: 3260,
  produced_energy: 7.42,
  voltage: 226.8,
});

// Simule un message recent du capteur general (sinon il est jugé perimé, voir
// isGeneralMeterStale) quand un test positionne son etat directement.
function markFresh(service) {
  service.generalMeter.state.lastMessageAt = Date.now();
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("parseGeneralMeterPayload extrait la puissance depuis le payload reel du capteur", () => {
  const { service } = createService();
  const { powerW } = service.parseGeneralMeterPayload(SAMPLE_PAYLOAD);
  assert.equal(powerW, 3260);
});

test("parseGeneralMeterPayload signe power negativement quand energy_flow vaut producing", () => {
  const { service } = createService();
  const payload = JSON.stringify({ power: 3260, energy_flow: "producing" });

  const { powerW, energyFlow } = service.parseGeneralMeterPayload(payload);

  assert.equal(powerW, -3260);
  assert.equal(energyFlow, "producing");
});

test("parseGeneralMeterPayload garde power positif quand energy_flow vaut consuming", () => {
  const { powerW, energyFlow } = new EnvoyMqttService({
    config: {
      mqttBaseTopic: "envoy",
      serialNumber: "123456789",
      generalMeterTopic: "zigbee2mqtt/general",
      logLevel: "silent",
    },
    log: createSilentLog(),
  }).parseGeneralMeterPayload(SAMPLE_PAYLOAD);

  assert.equal(powerW, 3260);
  assert.equal(energyFlow, "consuming");
});

test("parseGeneralMeterPayload force la magnitude meme si power arrive deja negatif du capteur", () => {
  const { service } = createService();
  const payload = JSON.stringify({ power: -3260, energy_flow: "producing" });

  const { powerW } = service.parseGeneralMeterPayload(payload);

  assert.equal(powerW, -3260);
});

test("un message MQTT du capteur general applique le signe de energy_flow sur currentPowerW", () => {
  const { service } = createService();

  let messageHandler;
  service.installMqttListeners({
    subscribe() {},
    on(event, handler) {
      if (event === "message") messageHandler = handler;
    },
  });

  const producingPayload = JSON.stringify({ power: 500, energy_flow: "producing" });
  messageHandler(Buffer.from("zigbee2mqtt/general"), Buffer.from(producingPayload));

  assert.equal(service.generalMeter.state.currentPowerW, -500);
  assert.equal(service.generalMeter.state.energyFlow, "producing");
});

test("getExternalInputs expose generalMeterEnergyFlow depuis le dernier message recu", () => {
  const { service } = createService();
  service.generalMeter.state.energyFlow = "producing";

  assert.equal(service.getExternalInputs().generalMeterEnergyFlow, "producing");
});

test("parseGeneralMeterPayload renvoie NaN sur un payload illisible", () => {
  const { service } = createService();
  const { powerW } = service.parseGeneralMeterPayload("pas du json");
  assert.equal(Number.isFinite(powerW), false);
});

test("parseGeneralMeterPayload extrait voltage/current/import/export (kWh -> Wh) depuis le payload reel", () => {
  const { service } = createService();
  const { voltageV, currentA, importWh, exportWh } = service.parseGeneralMeterPayload(SAMPLE_PAYLOAD);

  assert.equal(voltageV, 226.8);
  assert.equal(currentA, 14.47);
  assert.equal(importWh, 4_769_550); // energy: 4769.55 kWh
  assert.equal(exportWh, 7_420); // produced_energy: 7.42 kWh
});

test("parseGeneralMeterPayload traite un champ export/import explicitement null comme invalide, pas comme 0", () => {
  // Number(null) === 0: piège JS qui, sans garde-fou, ferait lire un payload
  // MQTT transitoire (device indisponible, champ null) comme "0 Wh" — voir
  // incident 2026-09-21/22 (to_grid/conso_net figés à 0 pendant ~26h).
  const { service } = createService();
  const payload = JSON.stringify({
    current: 14.47,
    energy: null,
    energy_flow: "consuming",
    power: 3260,
    produced_energy: null,
    voltage: 226.8,
  });

  const { importWh, exportWh } = service.parseGeneralMeterPayload(payload);

  assert.equal(Number.isFinite(importWh), false);
  assert.equal(Number.isFinite(exportWh), false);
});

test("applyGeneralMeterReading: sans baseline configurée, la lecture est ignorée", () => {
  const { service } = createService(); // pas de baseline
  service.applyGeneralMeterReading(service.generalMeter.state.import, 4_769_550, "import");

  assert.equal(service.generalMeter.state.import.energyWh, undefined);
});

test("applyGeneralMeterReading: la baseline est une constante de config, jamais capturée/modifiée par le code", () => {
  const { service } = createService({ generalMeterImportBaselineWh: 4_769_550 });
  const register = service.generalMeter.state.import;

  assert.equal(register.baselineWh, 4_769_550); // deja fixée à la construction

  service.applyGeneralMeterReading(register, 4_769_700, "import"); // +150 Wh
  assert.equal(register.energyWh, 150);
  assert.equal(register.baselineWh, 4_769_550); // inchangée

  service.applyGeneralMeterReading(register, 4_770_000, "import"); // +450 depuis la baseline
  assert.equal(register.energyWh, 450);
  assert.equal(register.baselineWh, 4_769_550); // toujours inchangée
});

test("applyGeneralMeterReading: une lecture qui ferait baisser energyWh est ignorée (glitch), jamais publiée", () => {
  const { service } = createService({ generalMeterImportBaselineWh: 4_769_550 });
  const register = service.generalMeter.state.import;

  service.applyGeneralMeterReading(register, 4_769_700, "import"); // +150
  assert.equal(register.energyWh, 150);

  // Glitch isole (ex: capteur qui redemarre et publie 0 un instant): tant que
  // la baseline ne change pas, energyWh ne peut physiquement pas baisser —
  // la lecture est rejetée, la valeur precedente reste en place.
  service.applyGeneralMeterReading(register, 0, "import");
  assert.equal(register.energyWh, 150);
  assert.equal(register.baselineWh, 4_769_550);

  // Le capteur revient sur sa trajectoire normale: reprend depuis la derniere
  // valeur acceptée, comme si le glitch n'avait jamais eu lieu.
  service.applyGeneralMeterReading(register, 4_769_750, "import"); // +200 depuis la baseline
  assert.equal(register.energyWh, 200);
});

test("les registres import et export sont completement independants", () => {
  const { service } = createService({
    generalMeterImportBaselineWh: 4_769_550,
    generalMeterExportBaselineWh: 7_420,
  });

  service.applyGeneralMeterReading(service.generalMeter.state.import, 4_769_700, "import"); // +150
  service.applyGeneralMeterReading(service.generalMeter.state.export, 7_500, "export"); // +80

  assert.equal(service.generalMeter.state.import.energyWh, 150);
  assert.equal(service.generalMeter.state.export.energyWh, 80);
  assert.equal(service.generalMeter.state.import.baselineWh, 4_769_550);
  assert.equal(service.generalMeter.state.export.baselineWh, 7_420);
});

test("publishGeneralMeterRawPower calcule conso_net/conso_all a partir de la puissance et de prod en cache", async () => {
  const { service, publishedTopics } = createService();
  service.generalMeter.state.lastProdWNow = 500;

  await service.publishGeneralMeterRawPower(3260);

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/conso_net_wNow"], "3260");
  assert.equal(byTopic["envoy/123456789/raw/conso_all_wNow"], "3760");
});

test("publishGeneralMeterRawPower republie aussi conso_net_energy_flow si connu", async () => {
  const { service, publishedTopics } = createService();
  service.generalMeter.state.lastProdWNow = 500;
  service.generalMeter.state.energyFlow = "producing";

  await service.publishGeneralMeterRawPower(-3260);

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/conso_net_energy_flow"], "producing");
});

test("publishGeneralMeterRawPower n'ecrit pas conso_net_energy_flow tant qu'aucun message n'a ete recu", async () => {
  const { service, publishedTopics } = createService();
  service.generalMeter.state.lastProdWNow = 500;

  await service.publishGeneralMeterRawPower(3260);

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/conso_net_energy_flow"], undefined);
});

test("un message MQTT du capteur general met a jour l'etat et publie immediatement, sans attendre le tick Envoy", async () => {
  const { service, publishedTopics } = createService();
  service.generalMeter.state.lastProdWNow = 500;

  let messageHandler;
  const fakeClient = {
    subscribe() {},
    on(event, handler) {
      if (event === "message") messageHandler = handler;
    },
  };

  service.installMqttListeners(fakeClient);
  assert.equal(typeof messageHandler, "function");

  messageHandler(Buffer.from("zigbee2mqtt/general"), Buffer.from(SAMPLE_PAYLOAD));

  assert.equal(service.generalMeter.state.currentPowerW, 3260);

  // publishGeneralMeterRawPower est declenche en fire-and-forget depuis le
  // handler: laisser les microtasks se resoudre avant de verifier les publish.
  await flushMicrotasks();
  await flushMicrotasks();

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/conso_net_wNow"], "3260");
  assert.equal(byTopic["envoy/123456789/raw/conso_all_wNow"], "3760");
});

test("un message MQTT du capteur general met a jour voltage/current et calcule import/export depuis la baseline configurée", () => {
  const { service } = createService({
    generalMeterImportBaselineWh: 4_769_550,
    generalMeterExportBaselineWh: 7_420,
  });

  let messageHandler;
  service.installMqttListeners({
    subscribe() {},
    on(event, handler) {
      if (event === "message") messageHandler = handler;
    },
  });

  messageHandler(Buffer.from("zigbee2mqtt/general"), Buffer.from(SAMPLE_PAYLOAD));

  assert.equal(service.generalMeter.state.voltageV, 226.8);
  assert.equal(service.generalMeter.state.currentA, 14.47);
  // energy: 4769.55 kWh == baseline exactement -> 0 pour ce premier message.
  assert.equal(service.generalMeter.state.import.energyWh, 0);
  assert.equal(service.generalMeter.state.export.energyWh, 0);

  const nextPayload = JSON.stringify({
    power: 3300,
    voltage: 227.1,
    current: 14.5,
    energy: 4769.65, // +100 Wh depuis la baseline
    produced_energy: 7.43, // +10 Wh depuis la baseline
  });
  messageHandler(Buffer.from("zigbee2mqtt/general"), Buffer.from(nextPayload));

  assert.equal(service.generalMeter.state.import.energyWh, 100);
  assert.equal(service.generalMeter.state.export.energyWh, 10);
});

test("un message sur un autre topic n'affecte pas l'etat du capteur general", () => {
  const { service } = createService();
  service.generalMeter.state.currentPowerW = 42;

  let messageHandler;
  service.installMqttListeners({
    subscribe() {},
    on(event, handler) {
      if (event === "message") messageHandler = handler;
    },
  });

  messageHandler(Buffer.from("some/other/topic"), Buffer.from(SAMPLE_PAYLOAD));

  assert.equal(service.generalMeter.state.currentPowerW, 42);
});

test("publishRawLoop republie prod/conso_net/conso_all et met a jour lastProdWNow", async () => {
  const { service, publishedTopics } = createService({
    api: {
      getRawData: async () => {
        service.running = false; // une seule iteration de la boucle
        return {
          prod_wNow: 1200,
          prod_whLifetime: 5432100,
          conso_net_wNow: -999, // valeur TOR, doit etre ecrasee
          conso_all_wNow: -999, // idem
          timestamp: 1720000000,
        };
      },
    },
  });
  service.generalMeter.state.currentPowerW = 300; // dernier connu du capteur general
  markFresh(service);
  service.running = true;

  await service.publishRawLoop();

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/prod_wNow"], "1200");
  assert.equal(byTopic["envoy/123456789/raw/conso_net_wNow"], "300");
  assert.equal(byTopic["envoy/123456789/raw/conso_all_wNow"], "1500");
  assert.equal(byTopic["envoy/123456789/raw/timestamp"], "1720000000");
  assert.equal(byTopic["envoy/123456789/raw/prod_whLifetime"], "5432100");
  assert.equal(service.generalMeter.state.lastProdWNow, 1200);
});

test("publishRawLoop republie conso_net_energy_flow en heartbeat depuis le dernier etat connu", async () => {
  const { service, publishedTopics } = createService({
    api: {
      getRawData: async () => {
        service.running = false;
        return { prod_wNow: 1200 };
      },
    },
  });
  service.generalMeter.state.currentPowerW = -300;
  service.generalMeter.state.energyFlow = "producing";
  markFresh(service);
  service.running = true;

  await service.publishRawLoop();

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/conso_net_energy_flow"], "producing");
});

test("publishRawLoop n'ecrit pas conso_net_energy_flow tant qu'aucun message du capteur n'a ete recu", async () => {
  const { service, publishedTopics } = createService({
    api: {
      getRawData: async () => {
        service.running = false;
        return { prod_wNow: 1200 };
      },
    },
  });
  service.running = true;

  await service.publishRawLoop();

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/conso_net_energy_flow"], undefined);
});

test("publishRawLoop clampe prod_wNow sous 5W a 0, repercute sur conso_all", async () => {
  const { service, publishedTopics } = createService({
    api: {
      getRawData: async () => {
        service.running = false;
        return { prod_wNow: 3, conso_net_wNow: 0, conso_all_wNow: 0 };
      },
    },
  });
  service.generalMeter.state.currentPowerW = 100;
  markFresh(service);
  service.running = true;

  await service.publishRawLoop();

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/prod_wNow"], "0");
  assert.equal(byTopic["envoy/123456789/raw/conso_all_wNow"], "100");
  assert.equal(service.generalMeter.state.lastProdWNow, 0);
});

test("deriveFullData integre conso_net/current/grid/eco/conso_all depuis l'etat du capteur général — voltage et import ne sont plus publiés", () => {
  const { service } = createService({
    generalMeterImportBaselineWh: 1_000_000,
    generalMeterExportBaselineWh: 200_000,
  });

  service.generalMeter.state.currentPowerW = 320;
  service.generalMeter.state.voltageV = 231.5; // toujours suivi en interne, plus publié
  service.generalMeter.state.currentA = 1.38;
  service.generalMeter.state.import.energyWh = 5_000;
  service.generalMeter.state.export.energyWh = 1_200;
  markFresh(service);

  const out = service.deriveFullData({ "prod/wNow": 1000, "prod/whLifetime": 50_000 });

  assert.equal(out["conso_net/wNow"], 320);
  assert.equal(out["conso_net/voltage"], undefined); // rationalisé sur prod/voltage
  assert.equal(out["conso_net/current"], 1.38);

  assert.equal(out["import/whLifetime"], undefined); // plus de topic/sensor dedié
  assert.equal(out["to_grid/whLifetime"], 1_200);
  assert.equal(out["eco/whLifetime"], 48_800); // prod(50000) - to_grid(1200)
  assert.equal(out["conso_all/whLifetime"], 53_800); // import(5000, interne) + eco(48800)
  assert.equal(out["conso_net/whLifetime"], 3_800); // import(5000, interne) - to_grid(1200)
});

test("deriveFullData applique prodBaselineWh a eco/conso_all sans toucher au prod/whLifetime publié", () => {
  const { service } = createService({
    generalMeterImportBaselineWh: 1_000_000,
    generalMeterExportBaselineWh: 200_000,
    prodBaselineWh: 12_726_270,
  });

  service.generalMeter.state.currentPowerW = 0;
  service.generalMeter.state.import.energyWh = 1_080;
  service.generalMeter.state.export.energyWh = 0;
  markFresh(service);

  const out = service.deriveFullData({ "prod/whLifetime": 12_726_270 });

  assert.equal(out["prod/whLifetime"], 12_726_270); // inchangé, valeur absolue Envoy
  assert.equal(out["eco/whLifetime"], 0); // (12_726_270 - 12_726_270) - export(0)
  assert.equal(out["conso_all/whLifetime"], 1_080); // import(1080) + eco(0)
});

test("deriveFullData ne produit aucun champ derive du capteur général tant qu'aucune baseline n'est configurée", () => {
  const { service } = createService();

  const out = service.deriveFullData({ "prod/wNow": 1000 });

  assert.equal(out["conso_net/wNow"], undefined);
  assert.equal(out["import/whLifetime"], undefined);
  assert.equal(out["to_grid/whLifetime"], undefined);
  assert.equal(out["eco/whLifetime"], undefined);
  assert.equal(out["conso_all/whLifetime"], undefined);
});

test("getExternalInputs: aucun index import/export tant qu'aucune lecture n'a ete recue (jamais 0 au demarrage)", () => {
  const { service } = createService({ generalMeterImportBaselineWh: 1_000, generalMeterExportBaselineWh: 10 });

  const inputs = service.getExternalInputs();

  assert.equal(inputs.generalMeterImportWhLifetime, undefined);
  assert.equal(inputs.generalMeterExportWhLifetime, undefined);
  const out = service.deriveFullData({ "prod/whLifetime": 50_000 });
  assert.equal(out["to_grid/whLifetime"], undefined);
  assert.equal(out["conso_net/whLifetime"], undefined);
});

test("applyGeneralMeterReading: une baseline de continuité negative est acceptée", () => {
  const { service } = createService({ generalMeterExportBaselineWh: -114_000 });
  const register = service.generalMeter.state.export;

  service.applyGeneralMeterReading(register, 10, "export");

  assert.equal(register.energyWh, 114_010);
});

test("isGeneralMeterStale: perimé sans message, frais apres un message, perimé au-dela de max_age", () => {
  const { service } = createService();
  service.generalMeter.maxAgeMs = 30_000;
  const now = 1_000_000;

  assert.equal(service.isGeneralMeterStale(now), true); // jamais rien recu
  service.generalMeter.state.lastMessageAt = now - 10_000;
  assert.equal(service.isGeneralMeterStale(now), false);
  service.generalMeter.state.lastMessageAt = now - 31_000;
  assert.equal(service.isGeneralMeterStale(now), true);
});

test("isGeneralMeterStale: toujours false sans capteur général configuré (mode Envoy seul)", () => {
  const { service } = createService({ generalMeterTopic: "" });
  assert.equal(service.isGeneralMeterStale(), false);
});

test("topic de disponibilité: offline rend le capteur perimé, un message de données le rétablit", async () => {
  const { service } = createService();
  service.generalMeter.availabilityTopic = "esphome/general/LWT";

  let messageHandler;
  service.installMqttListeners({
    subscribe() {},
    on(event, handler) {
      if (event === "message") messageHandler = handler;
    },
  });

  messageHandler(Buffer.from("zigbee2mqtt/general"), Buffer.from(SAMPLE_PAYLOAD));
  assert.equal(service.isGeneralMeterStale(), false);

  messageHandler(Buffer.from("esphome/general/LWT"), Buffer.from("offline"));
  assert.equal(service.isGeneralMeterStale(), true);

  messageHandler(Buffer.from("zigbee2mqtt/general"), Buffer.from(SAMPLE_PAYLOAD));
  assert.equal(service.isGeneralMeterStale(), false);
  await flushMicrotasks();
});

test("topic de disponibilité: accepte aussi le format JSON Zigbee2MQTT {\"state\": ...}", () => {
  const { service } = createService();
  service.generalMeter.state.lastMessageAt = Date.now();

  service.handleGeneralMeterAvailability('{"state":"offline"}');
  assert.equal(service.generalMeter.state.available, false);
  service.handleGeneralMeterAvailability('{"state":"online"}');
  assert.equal(service.generalMeter.state.available, true);
  service.handleGeneralMeterAvailability("n'importe quoi");
  assert.equal(service.generalMeter.state.available, true);
});

test("publishRawLoop: capteur général perimé => ni conso_net_wNow ni conso_all_wNow (pas de valeur figée)", async () => {
  const { service, publishedTopics } = createService({
    api: {
      getRawData: async () => {
        service.running = false;
        return { prod_wNow: 1200, conso_net_wNow: -999, conso_all_wNow: -999 };
      },
    },
  });
  service.generalMeter.state.currentPowerW = 300;
  service.generalMeter.state.energyFlow = "consuming";
  service.generalMeter.state.lastMessageAt = Date.now() - 10 * 60_000; // silence de 10 min
  service.running = true;

  await service.publishRawLoop();

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/prod_wNow"], "1200");
  assert.equal(byTopic["envoy/123456789/raw/conso_net_wNow"], undefined);
  assert.equal(byTopic["envoy/123456789/raw/conso_all_wNow"], undefined);
  assert.equal(byTopic["envoy/123456789/raw/conso_net_energy_flow"], undefined);
});

test("publishRawLoop sans capteur général: conso_net/conso_all/energy_flow depuis le CT net-consumption Envoy", async () => {
  const { service, publishedTopics } = createService({
    generalMeterTopic: "",
    api: {
      getRawData: async () => {
        service.running = false;
        return { prod_wNow: 1200, conso_net_wNow: -400, conso_all_wNow: 777 };
      },
    },
  });
  service.running = true;

  await service.publishRawLoop();

  const byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/raw/conso_net_wNow"], "-400");
  assert.equal(byTopic["envoy/123456789/raw/conso_all_wNow"], "800"); // prod + net
  assert.equal(byTopic["envoy/123456789/raw/conso_net_energy_flow"], "producing");
});

test("deriveFullData: capteur général perimé => aucun champ du point réseau, même avec un état connu", () => {
  const { service } = createService({ generalMeterImportBaselineWh: 0, generalMeterExportBaselineWh: 0 });
  service.generalMeter.state.currentPowerW = 320;
  service.generalMeter.state.import.energyWh = 5_000;
  service.generalMeter.state.export.energyWh = 1_200;
  service.generalMeter.state.available = false; // LWT offline

  const out = service.deriveFullData({ "prod/wNow": 1000, "prod/whLifetime": 50_000, "conso_net/wNow": 7 });

  assert.equal(out["conso_net/wNow"], undefined);
  assert.equal(out["to_grid/whLifetime"], undefined);
  assert.equal(out["eco/whLifetime"], undefined);
  assert.equal(out["prod/whLifetime"], 50_000);
});

test("publishHealth publie health/general_meter_problem (ON si perimé) et last_seen", async () => {
  const { service, publishedTopics } = createService();

  await service.publishHealth();
  let byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/data/health/general_meter_problem"], "ON");
  assert.equal(byTopic["envoy/123456789/data/health/general_meter_last_seen_ts"], undefined);

  publishedTopics.length = 0;
  service.generalMeter.state.lastMessageAt = 1_700_000_000_000;
  service.generalMeter.maxAgeMs = Infinity;
  await service.publishHealth();
  byTopic = Object.fromEntries(publishedTopics.map((p) => [p.topic, p.payload]));
  assert.equal(byTopic["envoy/123456789/data/health/general_meter_problem"], "OFF");
  assert.equal(byTopic["envoy/123456789/data/health/general_meter_last_seen_ts"], "1700000000");
});

test("publishHealth ne publie aucun champ general_meter sans capteur général", async () => {
  const { service, publishedTopics } = createService({ generalMeterTopic: "" });

  await service.publishHealth();

  assert.equal(publishedTopics.some((p) => p.topic.includes("general_meter")), false);
});

test("publishConsumptionSensors ne publie rien si le point réseau est indisponible (pas d'energy 0 retained)", async () => {
  const { publishConsumptionSensors } = await import("../src/ha/energySensors.js");
  const published = [];
  const mqtt = { publish: (topic, payload, _opts, cb) => { published.push({ topic, payload }); cb(); } };

  await publishConsumptionSensors({ mqtt, topic: "envoy/conso_net", data: { "prod/voltage": 230 }, log: createSilentLog() });
  assert.equal(published.length, 0);

  await publishConsumptionSensors({
    mqtt,
    topic: "envoy/conso_net",
    data: { "conso_net/wNow": 300, "conso_net/whLifetime": 2_500 },
    log: createSilentLog(),
  });
  assert.equal(published.length, 1);
  assert.equal(JSON.parse(published[0].payload).energy, 2.5);
});
