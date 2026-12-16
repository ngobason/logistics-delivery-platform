import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { createClient } from "redis";
import { provisionAccount } from "../src/account-provisioning";
import { createLoginLimiter } from "../src/login-limiter";
import { createLoginRouter } from "../src/login";
import { verifyPassword } from "../src/password";
import { createCoreHarness } from "./helpers/core-integration";
import { serveLogin } from "./helpers/login-http";

const redisUrl = "redis://127.0.0.1:56379";

test("PostgreSQL login issues compatible JWTs and protects credentials", async (t) => {
  const h = await createCoreHarness(t);
  // Import after the harness configures the disposable database and loads db.ts.
  const { createLoginAuthPool } = await import("../src/db.js");
  const loginDb = createLoginAuthPool();
  h.onClose(() => loginDb.end());
  const limiter = createLoginLimiter(redisUrl, `auth:test:{${randomUUID()}}`);
  t.after(limiter.close);
  const api = await serveLogin(t, createLoginRouter({ db: loginDb, admit: limiter.admit, readSecret: h.readSecret }), h.app);
  const password = "  Test e\u0301 credential 🧪\n";
  await provisionAccount(h.db, { operation: "create", email: "Customer@accounts.invalid", fullName: "Test Customer", role: "CUSTOMER" }, password);
  const result = await api.post({ email: " CUSTOMER@accounts.invalid ", password });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.body.tokenType, "Bearer");
  assert.equal(result.body.expiresIn, 1800);
  const { rows: [account] } = await h.db.query("SELECT id FROM users WHERE email=$1", ["Customer@accounts.invalid"]);
  assert.deepEqual(result.body.user, { id: account.id, fullName: "Test Customer", role: "CUSTOMER" });
  const decoded = jwt.verify(result.body.accessToken, h.readSecret(), { algorithms: ["HS256"], complete: true });
  assert.equal(decoded.header.alg, "HS256");
  assert.ok(typeof decoded.payload === "object" && decoded.payload.iat && decoded.payload.exp);
  assert.deepEqual(decoded.payload, { sub: account.id, iat: decoded.payload.iat, exp: decoded.payload.iat + 1800 });

  await t.test("checkout and blocked SELECT deadlines recover the verification slot and clean up clients", async (test) => {
    let verifications = 0;
    const timeoutApi = await serveLogin(test, createLoginRouter({
      db: loginDb, admit: async () => 0, readSecret: h.readSecret, concurrency: "1",
      verify: (...args) => { verifications++; return verifyPassword(...args); },
    }));
    const logs = [test.mock.method(console, "error", () => {}), test.mock.method(console, "warn", () => {}),
      test.mock.method(console, "log", () => {})];
    const credentials = { email: "customer@accounts.invalid", password };
    async function expectTimeout() {
      // Keep the lock or checked-out clients held until login fails. The outer deadline
      // is only a test guard so cleanup still runs if the application deadline breaks.
      const response = await fetch(`${timeoutApi.base}/api/v1/auth/login`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(credentials), signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { code: "AUTH_UNAVAILABLE", message: "Authentication temporarily unavailable" });
      assert.equal(verifications, 0);
    }

    const held = [];
    try {
      for (let index = 0; index < 4; index++) held.push(await loginDb.connect());
      await expectTimeout();
      assert.equal(loginDb.waitingCount, 0);
      assert.equal(loginDb.idleCount, 0);
    } finally {
      for (const client of held) client.release();
    }

    const lock = await h.db.connect();
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE users IN ACCESS EXCLUSIVE MODE");
      await Promise.all([once(loginDb, "remove", { signal: AbortSignal.timeout(3000) }), expectTimeout()]);
      assert.equal(loginDb.waitingCount, 0);
      assert.equal(loginDb.totalCount, 3);
      assert.equal(loginDb.idleCount, 3);
    } finally {
      try { await lock.query("ROLLBACK"); } finally { lock.release(); }
    }

    const recovered = await timeoutApi.post(credentials);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.user.id, account.id);
    assert.equal(verifications, 1);
    assert.equal(loginDb.waitingCount, 0);
    assert.equal(loginDb.idleCount, loginDb.totalCount);
    for (const log of logs) assert.equal(log.mock.callCount(), 0);
  });
  const bearer = { Authorization: `Bearer ${result.body.accessToken}` };
  for (const [path, status] of [["/shipments", 200], ["/drivers/available", 403]] as const) {
    const response = await fetch(`${api.base}/api/v1${path}`, { headers: bearer });
    assert.equal(response.status, status);
    await response.body?.cancel();
  }

  const wrongPassword = await api.post({ email: "customer@accounts.invalid", password: password.trim() });
  await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [account.id]);
  const inactive = await api.post({ email: "customer@accounts.invalid", password });
  const disabledAccess = await fetch(`${api.base}/api/v1/shipments`, { headers: bearer });
  assert.equal(disabledAccess.status, 401);
  await disabledAccess.body?.cancel();
  await h.db.query(`INSERT INTO users(email, full_name, role, password_hash) VALUES
    ('passwordless@accounts.invalid', 'Fixture', 'CUSTOMER', NULL),
    ('malformed@accounts.invalid', 'Fixture', 'CUSTOMER', 'invalid')`);
  for (const failure of [wrongPassword, inactive, ...await Promise.all(
    ["unknown", "passwordless", "malformed"].map(name => api.post({ email: `${name}@accounts.invalid`, password }))),
  ]) {
    assert.equal(failure.status, 401);
    assert.deepEqual(failure.body, { code: "INVALID_CREDENTIALS", message: "Invalid email or password" });
  }
  await h.db.query(`UPDATE users SET is_active=TRUE WHERE id=$1`, [account.id]);
  await h.db.query(`INSERT INTO users(email, full_name, role) VALUES ($1, 'Legacy', 'CUSTOMER')`, [" Customer@accounts.invalid "]);
  assert.equal((await api.post({ email: "customer@accounts.invalid", password })).status, 401);

  const failedDb = await serveLogin(t, createLoginRouter({ db: h.db, admit: limiter.admit, readSecret: h.readSecret }));
  // A disposable database only. Denied SELECTs must never expose the SQL or credentials.
  await h.db.query("ALTER TABLE users RENAME TO login_unavailable_users");
  const unavailable = { code: "AUTH_UNAVAILABLE", message: "Authentication temporarily unavailable" };
  try {
    const failed = await failedDb.post({ email: "db-error@accounts.invalid", password });
    assert.equal(failed.status, 503);
    assert.deepEqual(failed.body, unavailable);
  } finally {
    await h.db.query("ALTER TABLE login_unavailable_users RENAME TO users");
  }
  limiter.close();
  const failed = await api.post({ email: "redis-error@accounts.invalid", password });
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, unavailable);
});

test("Redis atomically limits account and IP attempts and expires namespace keys", async (t) => {
  const prefix = `auth:test:{${randomUUID()}}`;
  const limiter = createLoginLimiter(redisUrl, prefix);
  const inspect = createClient({ url: redisUrl, socket: { reconnectStrategy: false, connectTimeout: 1000 } });
  inspect.on("error", () => undefined);
  t.after(async () => {
    limiter.close();
    if (!inspect.isReady) return;
    try {
      const keys = await inspect.keys(`${prefix}:*`);
      if (keys.length) await inspect.del(keys);
    } finally { inspect.destroy(); }
  });
  await inspect.connect();
  const secret = "synthetic-key-for-rate-limit-integration";
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => limiter.admit(
    i % 2 ? "Actor@example.invalid" : "actor@example.invalid", `192.0.2.${i + 1}`, secret)));
  assert.equal(results.filter(result => result === 0).length, 5);
  assert.ok(results.filter(Boolean).every(result => result > 0 && result <= 900 && Number.isInteger(result)));
  const accountKeys = await inspect.keys(`${prefix}:account:*`);
  assert.equal(accountKeys.length, 1);
  assert.match(accountKeys[0].slice(prefix.length), /^:account:[a-f0-9]{64}$/);
  assert.ok(await inspect.pTTL(accountKeys[0]) > 890_000);
  await inspect.pExpire(accountKeys[0], 20);
  await delay(40);
  assert.equal(await limiter.admit("actor@example.invalid", "192.0.2.50", secret), 0);

  const ipResults = await Promise.all(Array.from({ length: 31 }, (_, i) =>
    limiter.admit(`actor-${i}@example.invalid`, "192.0.2.51", secret)));
  assert.equal(ipResults.filter(result => result === 0).length, 30);
  assert.ok(ipResults.some(result => result > 0 && result <= 900));
  await inspect.pExpire(`${prefix}:ip:192.0.2.51`, 20);
  await delay(40);
  assert.equal(await limiter.admit("next@example.invalid", "192.0.2.51", secret), 0);
});
