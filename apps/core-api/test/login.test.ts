import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import type { Pool } from "pg";
import { createLoginRouter } from "../src/login";
import { createLoginLimiter } from "../src/login-limiter";
import { isSupportedPasswordHash } from "../src/password";
import { serveLogin } from "./helpers/login-http";

const secret = "synthetic-login-signing-fixture-only";
const input = { email: "test@example.invalid", password: " x " };
const db = (async () => ({ rows: [] })) as unknown as Pool["query"];

test("login rejects invalid JSON, fields and oversized bodies with no-store", async (t) => {
  const api = await serveLogin(t, createLoginRouter({ db: { query: db }, readSecret: () => secret,
    admit: async () => { assert.fail("Invalid requests must skip Redis"); } }));
  for (const body of ["{", [], { email: input.email }, { ...input, extra: true }, { ...input, password: 1 },
    { ...input, password: "" }, { ...input, password: "🧪".repeat(129) }, { ...input, email: "invalid" }]) {
    const result = await api.post(body);
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "INVALID_REQUEST");
    assert.equal(result.headers.get("cache-control"), "no-store");
  }
  const large = await api.post({ ...input, password: "x".repeat(8192) });
  assert.equal(large.status, 413);
  assert.equal(large.body.code, "PAYLOAD_TOO_LARGE");
  assert.equal(large.headers.get("cache-control"), "no-store");
});

test("login ignores spoofed forwarding unless its immediate peer is trusted", async (t) => {
  for (const [trustedProxy, expected] of [[undefined, "127.0.0.1"], ["127.0.0.1", "192.0.2.10"]]) {
    let seen: string | undefined;
    const api = await serveLogin(t, createLoginRouter({ db: { query: db }, readSecret: () => secret, trustedProxy,
      admit: async (_email, ip) => { seen = ip; return 42; } }));
    const result = await api.post(input, { "X-Forwarded-For": "198.51.100.2, 192.0.2.10" });
    assert.equal(seen, expected);
    assert.equal(result.status, 429);
    assert.equal(result.headers.get("retry-after"), "42");
  }
});

test("dummy verification uses the concurrency budget and releases it on failure", { timeout: 5000 }, async (t) => {
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let failVerification!: (error: Error) => void;
  const held = new Promise<boolean>((_resolve, reject) => { failVerification = reject; });
  let calls = 0;
  const api = await serveLogin(t, createLoginRouter({ db: { query: db }, readSecret: () => secret,
    admit: async () => 0, concurrency: "1", verify: async (password, hash) => {
      assert.equal(password, input.password);
      assert.ok(isSupportedPasswordHash(hash));
      if (++calls > 1) return false;
      markStarted();
      return held;
    } }));
  const first = api.post(input);
  try {
    await Promise.race([started, first.then(() => assert.fail("Verification did not start"))]);
    assert.equal((await api.post(input)).status, 503);
    assert.equal(calls, 1);
  } finally {
    if (calls > 0) failVerification(new Error("synthetic private error"));
  }
  const failed = await first;
  assert.deepEqual(failed.body, { code: "AUTH_UNAVAILABLE", message: "Authentication temporarily unavailable" });
  assert.equal((await api.post(input)).status, 401);
});

test("an unresponsive Redis peer fails closed within the login deadline", { timeout: 5000 }, async (t) => {
  const peer = createServer(socket => socket.resume());
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const address = peer.address();
  assert.ok(address && typeof address === "object");
  const limiter = createLoginLimiter(`redis://127.0.0.1:${address.port}`);
  t.after(() => {
    limiter.close();
    return new Promise<void>(resolve => peer.close(() => resolve()));
  });
  const api = await serveLogin(t, createLoginRouter({ db: { query: db }, admit: limiter.admit, readSecret: () => secret }));
  const response = await api.post(input);
  assert.equal(response.status, 503);
  assert.equal(response.body.code, "AUTH_UNAVAILABLE");
});

test("configuration and DB/limiter errors use sanitized responses", async (t) => {
  const fail = async () => { throw new Error("synthetic private detail"); };
  for (const [label, status] of [["secret", 500], ["database", 503], ["redis", 503]] as const) {
    const api = await serveLogin(t, createLoginRouter({ db: { query: label === "database" ? fail : db },
      readSecret: () => label === "secret" ? undefined : secret, admit: label === "redis" ? fail : async () => 0 }));
    const result = await api.post(input);
    assert.equal(result.status, status);
    assert.deepEqual(result.body, status === 500
      ? { code: "SERVER_CONFIG_ERROR", message: "Authentication is misconfigured" }
      : { code: "AUTH_UNAVAILABLE", message: "Authentication temporarily unavailable" });
  }
});
