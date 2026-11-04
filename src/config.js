import fs from "node:fs";
import path from "node:path";

let yaml;
try {
  yaml = await import("yaml");
} catch {
  yaml = null;
}

// Plafonds physiques "today" (Wh/jour) par capteur journalier (nom court, sans
// "/whLifetime"). Surchargeables via limits.max_daily_wh dans config.yaml.
export const DEFAULT_MAX_DAILY_WH = {
  prod: 20_000,
  to_grid: 20_000,
  eco: 20_000,
  conso_all: 120_000,
  conso_net: 120_000,
};

function parseMaxDailyWh(raw) {
  const result = { ...DEFAULT_MAX_DAILY_WH };
  if (raw == null || typeof raw !== "object") return result;
  for (const [sensor, value] of Object.entries(raw)) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) result[sensor] = numeric;
  }
  return result;
}

function findConfigFile() {
  const candidates = [
    path.join(process.cwd(), "config.yaml"),
    path.join(process.cwd(), "config.yml"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const st = fs.statSync(filePath);
      if (st.isFile()) return filePath;
    } catch {
      // ignore
    }
  }
  return null;
}

function applyTemplateVars(value, vars) {
  if (typeof value !== "string") return value;
  return value.replace(/\$\{([^}]+)\}/g, (_m, key) => {
    const trimmed = String(key).trim();
    return vars[trimmed] != null ? String(vars[trimmed]) : "";
  });
}

function deepApplyTemplates(obj, vars) {
  if (Array.isArray(obj)) return obj.map((v) => deepApplyTemplates(v, vars));
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = deepApplyTemplates(v, vars);
    }
    return out;
  }
  return applyTemplateVars(obj, vars);
}

function loadFromYamlIfPresent() {
  const filePath = findConfigFile();
  if (!filePath) return null;
  if (!yaml) {
    throw new Error(
      `Le fichier ${path.basename(filePath)} existe mais la dépendance 'yaml' n'est pas installée. Lance: npm install yaml`,
    );
  }
  const content = fs.readFileSync(filePath, "utf-8");
  const parsed = yaml.parse(content);

  const serial = parsed?.envoy?.serial;
  const vars = {
    "envoy.serial": serial,
  };

  return deepApplyTemplates(parsed, vars);
}

// Charge ./.env (s'il existe) dans process.env, sans écraser les variables déjà
// définies (l'environnement réel — docker, systemd — reste prioritaire).
function loadDotEnv() {
  const envPath = path.join(process.cwd(), ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    throw new Error(`Lecture de .env impossible: ${err.message}`);
  }
}

// Secrets : la variable d'environnement (ou .env) prime sur config.yaml.
function envOr(name, fallback) {
  const v = process.env[name];
  return v != null && v !== "" ? v : fallback;
}

export function loadConfig() {
  loadDotEnv();
  const fileCfg = loadFromYamlIfPresent();
  if (!fileCfg) {
    throw new Error(
      "Aucun config.yaml trouvé. Crée config.yaml à la racine du projet (ou config/config.yaml).",
    );
  }
  const cfg = fileCfg;

  const haDiscoveryEnabled = Boolean(
    cfg?.discovery?.enabled ?? cfg?.discovery?.aggregated ?? false,
  );

  const serial = String(cfg?.envoy?.serial ?? "").trim();
  const baseUrl = String(cfg?.envoy?.base_url ?? "").trim().replace(/\/$/, "");
  const username = String(envOr("ENVOY_OWNER_EMAIL", cfg?.auth?.owner_email) ?? "").trim();
  const password = String(envOr("ENVOY_OWNER_PASSWORD", cfg?.auth?.owner_password) ?? "");

  if (!serial) throw new Error("config: envoy.serial est requis");
  if (!baseUrl) throw new Error("config: envoy.base_url est requis");
  if (!username) throw new Error("config: auth.owner_email (ou ENVOY_OWNER_EMAIL) est requis");
  if (!password) throw new Error("config: auth.owner_password (ou ENVOY_OWNER_PASSWORD) est requis");

  const mqttUser = String(envOr("MQTT_USERNAME", cfg?.mqtt?.username) ?? "");
  const mqttPass = String(envOr("MQTT_PASSWORD", cfg?.mqtt?.password) ?? "");

  return {
    // ancien mapping interne, gardé pour minimiser les changements
    username,
    password,
    serialNumber: serial,
    localEnvoyUrl: baseUrl,
    envoyInsecureTls: cfg?.envoy?.insecure_tls ?? true,

    httpTimeoutMs: Number(cfg?.http?.timeout_ms ?? 1500),

    mqttHost: String(cfg?.mqtt?.host ?? "localhost"),
    mqttPort: Number(cfg?.mqtt?.port ?? 1883),
    mqttUsername: mqttUser.trim() ? mqttUser : undefined,
    mqttPassword: mqttPass.trim() ? mqttPass : undefined,
    mqttBaseTopic: String(cfg?.mqtt?.base_topic ?? "envoy"),

    pollingIntervalMs: Number(cfg?.polling?.interval_ms ?? 60_000),
    highFrequencyEnabled: Boolean(cfg?.high_frequency?.enabled ?? false),
    highFrequencyIntervalMs: Number(cfg?.high_frequency?.interval_ms ?? 1000),

    haAutodiscovery: haDiscoveryEnabled,
    haDiscoveryTopic: String(cfg?.discovery?.topic ?? "").trim() || undefined,
    haDiscoveryQos: Number(cfg?.discovery?.qos_config ?? 1),

    pvProdSensorEnabled: Boolean(cfg?.sensors?.pv_production?.enabled ?? false),
    pvProdTopic: String(cfg?.sensors?.pv_production?.topic ?? "envoy/pv_production_energy"),
    pvProdSensorName: String(cfg?.sensors?.pv_production?.name ?? "PV Production Energy"),

    consoNetSensorEnabled: Boolean(cfg?.sensors?.conso_net?.enabled ?? false),
    consoNetTopic: String(cfg?.sensors?.conso_net?.topic ?? "envoy/conso_net_energy"),
    consoNetSensorName: String(cfg?.sensors?.conso_net?.name ?? "Conso Nette Energy"),

    generalMeterTopic: String(cfg?.sensors?.general_meter?.topic ?? "").trim(),
    generalMeterPowerField: String(cfg?.sensors?.general_meter?.power_field ?? "power").trim() || "power",
    generalMeterVoltageField: String(cfg?.sensors?.general_meter?.voltage_field ?? "voltage").trim() || "voltage",
    generalMeterCurrentField: String(cfg?.sensors?.general_meter?.current_field ?? "current").trim() || "current",
    generalMeterEnergyFlowField:
      String(cfg?.sensors?.general_meter?.energy_flow_field ?? "energy_flow").trim() || "energy_flow",
    generalMeterImportIndexField:
      String(cfg?.sensors?.general_meter?.import_index_field ?? "energy").trim() || "energy",
    generalMeterExportIndexField:
      String(cfg?.sensors?.general_meter?.export_index_field ?? "produced_energy").trim() || "produced_energy",
    generalMeterIndexUnit: String(cfg?.sensors?.general_meter?.index_unit ?? "kwh").trim().toLowerCase(),
    // Garde de fraicheur (voir mqttService.isGeneralMeterStale): topic de
    // disponibilité optionnel (LWT ESPHome, availability Zigbee2MQTT) et âge
    // maximal du dernier message avant de considérer le capteur perimé.
    generalMeterAvailabilityTopic: String(cfg?.sensors?.general_meter?.availability_topic ?? "").trim() || undefined,
    generalMeterPayloadAvailable: String(cfg?.sensors?.general_meter?.payload_available ?? "online").trim(),
    generalMeterPayloadNotAvailable: String(cfg?.sensors?.general_meter?.payload_not_available ?? "offline").trim(),
    generalMeterMaxAgeMs: (() => {
      const n = Number(cfg?.sensors?.general_meter?.max_age_s);
      return (Number.isFinite(n) && n > 0 ? n : 30) * 1000;
    })(),
    // Baseline fixe, relevée une fois pour toutes à l'installation physique du
    // capteur (index brut du compteur au moment de la pose) — jamais recapturée
    // ni mise à jour par le code ensuite.
    generalMeterImportBaselineWh: Number.isFinite(Number(cfg?.sensors?.general_meter?.import_baseline_wh))
      ? Number(cfg?.sensors?.general_meter?.import_baseline_wh)
      : undefined,
    generalMeterExportBaselineWh: Number.isFinite(Number(cfg?.sensors?.general_meter?.export_baseline_wh))
      ? Number(cfg?.sensors?.general_meter?.export_baseline_wh)
      : undefined,
    // Baseline fixe de prod/whLifetime (Wh), relevée au meme instant que les
    // deux baselines ci-dessus — utilisée uniquement en interne pour que eco/
    // conso_all (whLifetime) restent coherents avec des index tout juste
    // rebaselinés. Le champ publié prod/whLifetime n'est jamais affecté (reste
    // la vraie valeur absolue depuis l'installation des panneaux).
    prodBaselineWh: Number.isFinite(Number(cfg?.sensors?.general_meter?.prod_baseline_wh))
      ? Number(cfg?.sensors?.general_meter?.prod_baseline_wh)
      : undefined,

    maxDailyWh: parseMaxDailyWh(cfg?.limits?.max_daily_wh),

    midnightReferencesStateFile: String(cfg?.state?.midnight_references_file ?? "").trim() || undefined,

    // Nombre de cycles de polling "full" consécutifs en échec avant de lever
    // health/problem (voir mqttService.publishHealth) — évite de déclencher
    // une alerte HA sur un simple accroc réseau isolé.
    healthFailureThreshold: (() => {
      const n = Number(cfg?.health?.failure_threshold);
      return Number.isFinite(n) && n > 0 ? n : 3;
    })(),

    timeZoneName: String(cfg?.timezone?.name ?? "Europe/Paris"),
    logLevel: String(cfg?.logging?.level ?? "info"),
  };
}
