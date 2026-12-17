import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createCoreHarness } from "./helpers/core-integration";
import { gpsTestEnv } from "./gps-test-env";
import { waitForLifecycle } from "./helpers/lifecycle-wait";

const core = resolve(__dirname, "..");
async function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Deadline exceeded for " + label)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

test("missing lifecycle event terminates and removes its listener", async () => {
  const events = new EventEmitter();
  await assert.rejects(waitForLifecycle(events, () => false, "intentionally missing event", 20), /Deadline exceeded/);
  assert.equal(events.listenerCount("change"), 0);
  const controller = new AbortController();
  const pending = waitForLifecycle(events, () => false, "cancelled event", 5000, controller.signal);
  controller.abort();
  await assert.rejects(pending, /Cancelled waiting/);
  assert.equal(events.listenerCount("change"), 0);
});

test("Linux production entrypoint AI lifecycle", { timeout: 60_000 }, async t => {
  assert.equal(process.platform, "linux", "Execute this lifecycle suite with Linux-native Node");
  const h = await createCoreHarness(t);
  const customer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const driver = await h.driver();
  const shipment = await h.inTransit(customer, driver, dispatcher);
  // All schema changes are confined to the harness-created disposable database.
  const { readFile } = await import("node:fs/promises");
  await h.db.query(await readFile(join(core, "../../database/migrations/002_gps_tracking.sql"), "utf8"));
  const eventId = crypto.randomUUID();
  await h.db.query("INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,'{}')",
    [eventId, driver.driverId]);
  await h.db.query(`INSERT INTO driver_latest_locations(driver_id,event_id,shipment_id,recorded_at,sequence_number,payload)
    VALUES($1,$2,$3,NOW(),1,'{"longitude":105.8142,"latitude":21.05,"speedKmh":36}')`,
  [driver.driverId, eventId, shipment.id]);

  const root = await mkdtemp(join(tmpdir(), "eta-c45-lifecycle-"));
  const cwd = join(root, "apps/core-api");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(cwd, { recursive: true });
  await cp(join(core, "dist"), join(cwd, "dist"), { recursive: true });
  await symlink(join(core, "node_modules"), join(cwd, "node_modules"), "dir");
  let hold = false;
  let calls = 0;
  const events = new EventEmitter();
  const upstream = createServer((req, res) => {
    calls++;
    req.resume();
    if (hold) {
      res.on("close", () => events.emit("cancelled"));
      events.emit("received");
    } else {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ model_version: "v2-mae/hgb-b-mae", predictions: [{ remaining_seconds: 123 }] }));
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    const closed = once(upstream, "close");
    upstream.close();
    upstream.closeAllConnections();
    await closed;
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");

  for (const enabled of [true, false]) await t.test(enabled ? "SIGTERM cancels inference and repeated signals clean up once" : "disabled startup and shutdown", async childTest => {
    hold = false;
    const journal: { event: string; detail?: unknown }[] = [];
    const changes = new EventEmitter();
    const waits = new AbortController();
    const child = fork(join(cwd, "dist/server.js"), [], {
      cwd, execArgv: ["--unhandled-rejections=strict", "--require", join(core, "test/helpers/ai-eta-lifecycle-preload.cjs")],
      env: {
        NODE_ENV: "test", PORT: "0", ...gpsTestEnv,
        POSTGRES_DB: String(h.db.options.database), JWT_SECRET: h.readSecret(), PGAPPNAME: "eta_c45_lifecycle_child",
        RABBITMQ_URL: gpsTestEnv.RABBITMQ_URL + "/eta-c45-test",
        GEOCODING_PROVIDER: "disabled", AI_ETA_ENABLED: String(enabled),
        AI_ETA_URL: "http://127.0.0.1:" + address.port, AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh",
        // Supported maximum. Actual shutdown is synchronized with receipt and
        // asserted to yield "closed", which excludes ordinary request timeout.
        AI_ETA_TIMEOUT_MS: "1000", AI_ETA_MAX_IN_FLIGHT: "1",
      }, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    // Observe rejection immediately even if an earlier assertion fails.
    void exit.catch(() => undefined);
    let logs = "";
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", data => { logs = (logs + String(data)).slice(-16000); });
    child.on("message", message => {
      journal.push(message as typeof journal[number]);
      changes.emit("change");
    });
    const count = (name: string) => journal.filter(row => row.event === name).length;
    async function seen(name: string, detail?: unknown) {
      const find = () => journal.find(row => row.event === name && (detail === undefined || row.detail === detail));
      await waitForLifecycle(changes, () => !!find(), name, 5000, waits.signal);
      return find()!;
    }
    childTest.after(async () => {
      waits.abort();
      if (child.connected) child.disconnect();
      try { await bounded(exit, 2000, "owned child disposal"); }
      catch {
        child.kill("SIGKILL");
        await bounded(exit, 3000, "owned child watchdog");
        throw new Error("Lifecycle child required watchdog termination");
      }
    });
    const port = (await seen("listening")).detail;
    assert.equal(typeof port, "number");
    assert.equal(count("client-created"), 1);
    assert.equal(count("shadow-created"), 1);
    const base = "http://127.0.0.1:" + port;
    const get = async (path: string) => {
      const response = await fetch(base + path, {
        headers: { Authorization: "Bearer " + customer.token }, signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    await get("/health");
    await get("/health/db");
    const path = "/api/v1/shipments/" + shipment.id;
    const before = calls;
    for (let i = 0; i < 2; i++) {
      await h.db.query("UPDATE driver_latest_locations SET recorded_at=NOW() WHERE driver_id=$1", [driver.driverId]);
      assert.ok((await get(path)).estimatedDeliveryAt);
      if (enabled) await waitForLifecycle(changes,
        () => journal.filter(row => row.event === "result" && row.detail === "ok").length >= i + 1,
        "successful prediction", 3000, waits.signal);
    }
    if (enabled) {
      assert.equal(count("result"), 2);
      assert.equal(calls - before, 2);
      hold = true;
      const received = once(events, "received", { signal: waits.signal });
      void received.catch(() => undefined);
      await get(path);
      await bounded(received, 3000, "actual upstream receipt");
    } else assert.equal(calls, before);
    const cancelled = enabled ? once(events, "cancelled", { signal: waits.signal }) : Promise.resolve([]);
    void cancelled.catch(() => undefined);
    const started = performance.now();
    assert.ok(child.kill("SIGTERM"));
    await seen("sigterm");
    await seen("client-close");
    assert.ok(child.kill("SIGTERM"));
    await waitForLifecycle(changes, () => count("sigterm") >= 2, "repeated OS signal", 3000, waits.signal);
    if (enabled) {
      await seen("result", "closed");
      await bounded(cancelled, 3000, "upstream socket cancellation");
      assert.equal(journal.some(row => row.detail === "timeout"), false);
    }
    child.send("disconnect");
    assert.deepEqual(await bounded(exit, 5000, "natural Linux process exit"), { code: 0, signal: null });
    const elapsed = performance.now() - started;
    assert.equal(count("client-created"), 1);
    for (const name of ["client-close", "shadow-close", "core-pool-end", "login-pool-end", "geocoding-pool-end",
      "gps-close", "cache-close", "updates-close", "limiter-close", "http-close", "http-connections-close"]) {
      assert.equal(count(name), 1, name);
    }
    assert.equal(count("fatal"), 0);
    assert.doesNotMatch(logs, /cleanup failed|still pending|UnhandledPromiseRejection|uncaughtException/);
    await assert.rejects(fetch(base + "/health", { signal: AbortSignal.timeout(1000) }));
    const sessions = await h.db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name='eta_c45_lifecycle_child'");
    assert.equal(sessions.rows[0].n, 0);
    childTest.diagnostic(JSON.stringify({ pid: child.pid, enabled, exitCode: 0, shutdownMs: elapsed,
      initializationCount: count("client-created"), predictionCalls: count("predict"), cleanupCount: count("client-close"),
      cancellation: enabled ? "closed result and upstream socket close" : "disabled", remainingChildDbSessions: 0 }));
  });
});
