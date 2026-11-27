export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseBooleanEnv(value, defaultValue) {
  if (value == null || value === "") return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  return defaultValue;
}

export function parseNumberEnv(value, defaultValue) {
  if (value == null || value === "") return defaultValue;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export function sanitizeHaId(value) {
  const v = String(value)
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return v || "id";
}

export function isoNowSeconds() {
  // équivalent de datetime.now().isoformat(sep=' ', timespec='seconds')
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Resume loggable d'une erreur. undici rend "fetch failed" pour toute erreur
// reseau: la vraie raison (ENOTFOUND, ECONNRESET, UND_ERR_CONNECT_TIMEOUT...)
// est dans err.cause. `step` est pose par EnvoyApi.runAuthStep.
export function describeError(err) {
  const out = { message: err?.message ?? String(err) };
  if (err?.step) out.step = err.step;
  const cause = err?.cause;
  if (cause) {
    if (cause.code) out.causeCode = cause.code;
    if (cause.message && cause.message !== out.message) out.cause = cause.message;
  }
  return out;
}
