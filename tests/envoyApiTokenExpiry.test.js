import test from "node:test";
import assert from "node:assert/strict";

import { EnvoyApi } from "../src/envoyApi.js";
import { describeError } from "../src/utils.js";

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

function createApi() {
  return new EnvoyApi({
    username: "user@example.com",
    password: "secret",
    serialNumber: "123456789",
    envoyHost: "http://envoy.local",
    log: createSilentLog(),
  });
}

function makeJwt(payload) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "ES256", typ: "JWT" })}.${enc(payload)}.signature`;
}

test("computeTokenExpiresAt utilise exp du JWT moins la marge de renouvellement", () => {
  const now = Date.UTC(2026, 10, 27);
  const expSec = Math.floor((now + 365 * 24 * 3600_000) / 1000);
  const expiresAt = EnvoyApi.computeTokenExpiresAt(makeJwt({ exp: expSec }), now);
  assert.equal(expiresAt, expSec * 1000 - EnvoyApi.TOKEN_REFRESH_MARGIN_MS);
});

test("computeTokenExpiresAt retombe sur la duree fixe si le token n'est pas un JWT", () => {
  const now = Date.UTC(2026, 10, 27);
  assert.equal(EnvoyApi.computeTokenExpiresAt("pas-un-jwt", now), now + EnvoyApi.TOKEN_FALLBACK_TTL_MS);
});

test("computeTokenExpiresAt renouvelle a mi-vie un token plus court que la marge", () => {
  const now = Date.UTC(2026, 10, 27);
  const expSec = Math.floor((now + 20 * 60_000) / 1000);
  assert.equal(EnvoyApi.computeTokenExpiresAt(makeJwt({ exp: expSec }), now), now + 10 * 60_000);
});

test("echec de renouvellement avec un token existant: repli sur l'ancien token, sans erreur", async () => {
  const api = createApi();
  api.authToken = "old-token";
  api.tokenExpiresAt = Date.now() - 1000; // echeance locale depassee
  api.authenticate = async () => {
    throw new TypeError("fetch failed");
  };

  await api.ensureAuthenticated({ debug: false });

  assert.equal(api.authToken, "old-token");
  assert.equal(api.authFailureCount, 1);
  assert.equal(api.authBackoffUntil > Date.now(), true);

  // Pendant le backoff: toujours pas d'erreur, pas de nouvel appel.
  let calls = 0;
  api.authenticate = async () => {
    calls += 1;
  };
  await api.ensureAuthenticated({ debug: false });
  assert.equal(calls, 0);
});

test("echec d'authentification sans token: l'erreur est propagee", async () => {
  const api = createApi();
  api.authenticate = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(() => api.ensureAuthenticated({ debug: false }), /fetch failed/);
  await assert.rejects(() => api.ensureAuthenticated({ debug: false }), /backoff/);
});

test("authenticate n'ecrase pas l'ancien token si la validation Envoy echoue", async () => {
  const api = createApi();
  api.authToken = "old-token";
  api.loginToEnlighten = async () => {};
  api.getAuthToken = async () => "new-token-not-validated-xxxxxxxx";
  api.validateToken = async () => false;

  await assert.rejects(() => api.authenticate({ debug: false }), (err) => err.step === "check_jwt_envoy");
  assert.equal(api.authToken, "old-token");
});

test("authenticate annote l'erreur avec l'etape en cause", async () => {
  const api = createApi();
  api.loginToEnlighten = async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND enlighten.enphaseenergy.com"), { code: "ENOTFOUND" }) });
  };

  await assert.rejects(
    () => api.authenticate({ debug: false }),
    (err) => {
      assert.deepEqual(describeError(err), {
        message: "fetch failed",
        step: "login_enlighten",
        causeCode: "ENOTFOUND",
        cause: "getaddrinfo ENOTFOUND enlighten.enphaseenergy.com",
      });
      return true;
    },
  );
});

test("401 de l'Envoy: le token rejete est oublie et ne sert plus de repli", async () => {
  const api = createApi();
  api.authToken = "dead-token";
  api.tokenExpiresAt = Date.now() + 60_000;
  api.authBackoffUntil = Date.now() + 60_000; // cloud en backoff

  // makeRequest utilise le fetch d'undici: on intercepte via le dispatcher.
  const { MockAgent } = await import("undici");
  const agent = new MockAgent();
  agent.disableNetConnect();
  agent.get("http://envoy.local").intercept({ path: "/ivp/meters/readings", method: "GET" }).reply(401, "unauthorized");
  api.dispatcher = agent;

  try {
    await assert.rejects(() => api.makeRequest("/ivp/meters/readings", { debug: false }), /backoff/);
    assert.equal(api.authToken, undefined);
  } finally {
    await agent.close();
  }
});
