import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createCoreHarness } from "./helpers/core-integration";
import { gpsTestEnv } from "./gps-test-env";
import { waitForLifecycle } from "./helpers/lifecycle-wait";

const core = resolve(__dirname, "..");
const predictionSeconds = 123;

function observe<T>(promise: Promise<T>) {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  return { promise, get settled() { return settled; } };
}

function assertSocketClosed(error: unknown, signal: AbortSignal) {
  assert.equal(signal.aborted, false, "the test must not abort a connection to prove shutdown");
  assert.ok(error instanceof TypeError, "expected a transport failure");
  const code = (error.cause as { code?: string } | undefined)?.code;
  assert.ok(code === "UND_ERR_SOCKET" || code === "ECONNRESET", `unexpected transport failure: ${code}`);
}

function openTrackingStream(url: string, token: string, signal: AbortSignal) {
  let first!: (frame: { id: string; data: unknown }) => void;
  let fail!: (error: unknown) => void;
  const initial = observe(new Promise<{ id: string; data: unknown }>((resolve, reject) => {
    first = resolve;
    fail = reject;
  }));
  const closed = observe((async () => {
    const response = await fetch(url, { headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" }, signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream\b/);
    assert.ok(response.body);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "", ready = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          assert.ok(ready, "SSE ended before its initial snapshot");
          return;
        }
        if (ready) continue; // Keep draining until the server closes this connection.
        buffer += decoder.decode(value, { stream: true });
        assert.ok(buffer.length <= 16 * 1024, "initial SSE frame exceeded the test limit");
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const lines = buffer.slice(0, end).split("\n");
          buffer = buffer.slice(end + 2);
          if (!lines.includes("event: snapshot")) continue;
          const id = lines.find(line => line.startsWith("id: "));
          const data = lines.find(line => line.startsWith("data: "));
          assert.ok(id && data, "initial SSE snapshot must have an ID and a payload");
          ready = true;
          first({ id: id.slice(4), data: JSON.parse(data.slice(6)) });
          break;
        }
      }
    } finally { reader.releaseLock(); }
  })());
  void closed.promise.catch(fail);
  return { initial, closed };
}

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
  let captureHeldRequest = false;
  let calls = 0;
  const events = new EventEmitter();
  const upstream = createServer((req, res) => {
    calls++;
    if (hold && captureHeldRequest) {
      let body = "";
      req.setEncoding("utf8");
      req.on("error", () => { /* A premature close cannot satisfy the receipt gate. */ });
      req.on("data", chunk => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      const socket = req.socket;
      socket.once("close", () => events.emit("cancelled", socket));
      req.once("end", () => events.emit("received", { req, res, socket, body }));
      return;
    }
    req.resume();
    if (hold) {
      res.on("close", () => events.emit("cancelled"));
      events.emit("received");
    } else {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ model_version: "v2-mae/hgb-b-mae", predictions: [{ remaining_seconds: predictionSeconds }] }));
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

  const cases = [
    { mode: "shadow", name: "SIGTERM cancels inference and repeated signals clean up once" },
    { mode: "disabled", name: "disabled startup and shutdown" },
    { mode: "ai-first", name: "AI-first SIGTERM cancels pending REST inference and closes authenticated SSE" },
  ] as const;
  for (const { mode, name } of cases) await t.test(name, async childTest => {
    const enabled = mode !== "disabled", aiFirst = mode === "ai-first";
    hold = false;
    captureHeldRequest = aiFirst;
    const journal: { event: string; detail?: unknown }[] = [];
    const changes = new EventEmitter();
    const waits = new AbortController();
    const child = fork(join(cwd, "dist/server.js"), [], {
      cwd, execArgv: ["--unhandled-rejections=strict", "--require", join(core, "test/helpers/ai-eta-lifecycle-preload.cjs")],
      env: {
        NODE_ENV: "test", PORT: "0", ...gpsTestEnv,
        POSTGRES_DB: String(h.db.options.database), JWT_SECRET: h.readSecret(), PGAPPNAME: "eta_c45_lifecycle_child",
        RABBITMQ_URL: gpsTestEnv.RABBITMQ_URL + "/eta-c45-test",
        GEOCODING_PROVIDER: "disabled", AI_ETA_ENABLED: String(mode === "shadow"),
        ...(aiFirst ? { AI_ETA_MODE: "ai-first" } : {}),
        AI_ETA_URL: "http://127.0.0.1:" + address.port, AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh",
        // Keep the supported test maximum for the receipt-to-SIGTERM handshake.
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
    const connections: Promise<unknown>[] = [];
    const disconnect = () => new Promise<void>((resolve, reject) => {
      child.send("disconnect", error => error ? reject(error) : resolve());
    });
    async function seen(name: string, detail?: unknown) {
      const find = () => journal.find(row => row.event === name && (detail === undefined || row.detail === detail));
      await waitForLifecycle(changes, () => !!find(), name, 5000, waits.signal);
      return find()!;
    }
    childTest.after(async () => {
      waits.abort();
      try {
        if (child.connected) {
          child.kill("SIGTERM");
          const disposal = new AbortController();
          try {
            await Promise.race([exit, waitForLifecycle(changes, () => count("http-connections-close") > 0,
              "shutdown before failure-path IPC disconnect", 1000, disposal.signal)]);
          } catch { /* The exit watchdog below still owns unsuccessful cleanup. */ }
          finally { disposal.abort(); }
          if (child.connected) await bounded(disconnect(), 1000, "failure-path IPC disconnect").catch(() => undefined);
        }
        try { await bounded(exit, 2000, "owned child disposal"); }
        catch {
          child.kill("SIGKILL");
          await bounded(exit, 3000, "owned child watchdog");
          throw new Error("Lifecycle child required watchdog termination");
        }
      } finally {
        await bounded(Promise.allSettled(connections), 3000, "test connection disposal");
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
    let aiShutdown: {
      rest: ReturnType<typeof startRest>;
      stream: ReturnType<typeof openTrackingStream>;
      cancelled: Promise<unknown[]>;
      socket: Socket;
      response: ServerResponse;
    } | undefined;
    const auth = { Authorization: "Bearer " + customer.token };
    function startRest() {
      return observe((async () => {
        const response = await fetch(base + path, { headers: auth, signal: waits.signal });
        return { status: response.status, body: await response.json() };
      })());
    }
    if (aiFirst) {
      // A separate assigned shipment has a real stopped position. Its scheduled
      // SSE refresh remains ETA-ineligible and cannot race this REST flight.
      const stoppedDriver = await h.driver();
      const tracked = await h.inTransit(customer, stoppedDriver, dispatcher);
      const stoppedEvent = crypto.randomUUID(), stoppedAt = new Date();
      await h.db.query("INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,'{}')",
        [stoppedEvent, stoppedDriver.driverId]);
      await h.db.query(`INSERT INTO driver_location_history
        (gps_event_id,driver_id,shipment_id,location,speed_kmh,sequence_number,recorded_at)
        VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint(105.8142,21.05),4326)::geography,0,1,$4)`,
      [stoppedEvent, stoppedDriver.driverId, tracked.id, stoppedAt]);
      await h.db.query(`INSERT INTO driver_latest_locations(driver_id,event_id,shipment_id,recorded_at,sequence_number,payload)
        VALUES($1,$2,$3,$4,1,'{"longitude":105.8142,"latitude":21.05,"speedKmh":0}')`,
      [stoppedDriver.driverId, stoppedEvent, tracked.id, stoppedAt]);
      const stream = openTrackingStream(base + "/api/v1/shipments/" + tracked.id + "/tracking/stream", customer.token, waits.signal);
      connections.push(stream.initial.promise, stream.closed.promise);
      const initial = await bounded(stream.initial.promise, 7000, "authenticated initial SSE snapshot");
      assert.equal(initial.id, `${tracked.version}:${stoppedEvent}`);
      assert.ok(initial.data && typeof initial.data === "object");
      const snapshot = initial.data as {
        shipmentId: string; driverId: string; currentStatus: string; version: number; complete: boolean; stale: boolean;
        etaSource: string; etaObservedAt: string | null; estimatedDeliveryAt: string | null;
        location: { eventId: string; recordedAt: string; sequenceNumber: number; speedKmh: number };
      };
      assert.equal(snapshot.shipmentId, tracked.id);
      assert.equal(snapshot.driverId, stoppedDriver.driverId);
      assert.equal(snapshot.currentStatus, "IN_TRANSIT");
      assert.equal(snapshot.version, tracked.version);
      assert.equal(snapshot.complete, false);
      assert.equal(snapshot.stale, false);
      assert.equal(snapshot.etaSource, "unavailable");
      assert.equal(snapshot.etaObservedAt, null);
      assert.equal(snapshot.estimatedDeliveryAt, null);
      assert.equal(snapshot.location.eventId, stoppedEvent);
      assert.equal(snapshot.location.recordedAt, stoppedAt.toISOString());
      assert.equal(snapshot.location.sequenceNumber, 1);
      assert.equal(snapshot.location.speedKmh, 0);
      assert.equal(calls, before, "the stopped SSE observation must not invoke inference");

      const recordedAt = new Date();
      await h.db.query("UPDATE driver_latest_locations SET recorded_at=$1 WHERE driver_id=$2", [recordedAt, driver.driverId]);
      const ai = await get(path);
      assert.equal(ai.id, shipment.id);
      assert.equal(ai.etaSource, "ai");
      assert.equal(ai.etaObservedAt, recordedAt.toISOString());
      assert.equal(ai.estimatedDeliveryAt, new Date(recordedAt.getTime() + predictionSeconds * 1000).toISOString());
      await seen("result", "ok");
      assert.equal(calls - before, 1);

      const nextEvent = crypto.randomUUID();
      await h.db.query("INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,'{}')",
        [nextEvent, driver.driverId]);
      await h.db.query(`UPDATE driver_latest_locations SET event_id=$1, recorded_at=NOW(), sequence_number=2,
        payload='{"longitude":105.8142,"latitude":21.05,"speedKmh":47}' WHERE driver_id=$2`,
      [nextEvent, driver.driverId]);
      hold = true;
      const received = observe(once(events, "received", { signal: waits.signal }));
      const cancelled = observe(once(events, "cancelled", { signal: waits.signal }));
      const rest = startRest();
      connections.push(rest.promise);
      const [request] = await bounded(received.promise, 3000, "actual upstream receipt for distinct AI-first GPS");
      const { req, res, socket, body }: { req: IncomingMessage; res: ServerResponse; socket: Socket; body: string } = request;
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/predict");
      const { observations } = JSON.parse(body);
      assert.equal(observations.length, 1);
      assert.equal(observations[0].speed_kmh, 47, "upstream must receive the distinct REST observation");
      assert.ok(observations[0].distance_metres > 0);
      assert.equal(calls - before, 2);
      assert.equal(count("result"), 1, "held inference must not have completed");
      assert.equal(cancelled.settled, false);
      aiShutdown = { rest, stream, cancelled: cancelled.promise, socket, response: res };
    } else {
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
        const received = observe(once(events, "received", { signal: waits.signal }));
        await get(path);
        await bounded(received.promise, 3000, "actual upstream receipt");
      } else assert.equal(calls, before);
    }
    const legacyCancelled = observe(mode === "shadow" ? once(events, "cancelled", { signal: waits.signal }) : Promise.resolve([]));
    if (aiShutdown) {
      assert.equal(aiShutdown.rest.settled, false, "authenticated REST must still be waiting");
      assert.equal(aiShutdown.stream.closed.settled, false, "authenticated SSE must still be open");
      assert.equal(aiShutdown.socket.destroyed, false, "upstream socket must still be open");
      assert.equal(aiShutdown.response.destroyed, false, "upstream response must still be pending");
      assert.equal(aiShutdown.response.writableEnded, false, "upstream must not have answered");
    }
    const started = performance.now();
    assert.ok(child.kill("SIGTERM"));
    await seen("sigterm");
    await seen("client-close");
    assert.ok(child.kill("SIGTERM"));
    await waitForLifecycle(changes, () => count("sigterm") >= 2, "repeated OS signal", 3000, waits.signal);
    if (aiShutdown) {
      // Runtime closes the resolver first. Its abort reaches the transport before
      // client.close(), producing cancelled rather than the legacy shadow's closed.
      await seen("result", "cancelled");
      assert.ok(journal.findIndex(row => row.event === "result" && row.detail === "cancelled") >
        journal.findIndex(row => row.event === "sigterm"));
      const [closedSocket] = await bounded(aiShutdown.cancelled, 3000, "held upstream socket close");
      assert.equal(closedSocket, aiShutdown.socket);
      assert.equal(aiShutdown.socket.destroyed, true);
      assert.equal(aiShutdown.response.writableEnded, false);
      const [rest, stream] = await bounded(Promise.allSettled([
        aiShutdown.rest.promise, aiShutdown.stream.closed.promise,
      ] as const), 3000, "REST and SSE termination");
      if (rest.status === "rejected") assertSocketClosed(rest.reason, waits.signal);
      else {
        assert.equal(rest.value.status, 200);
        assert.equal(rest.value.body.id, shipment.id);
        assert.equal(rest.value.body.etaSource, "unavailable");
      }
      if (stream.status === "rejected") assertSocketClosed(stream.reason, waits.signal);
      assert.equal(waits.signal.aborted, false);
    } else if (enabled) {
      await seen("result", "closed");
      await bounded(legacyCancelled.promise, 3000, "upstream socket cancellation");
      assert.equal(journal.some(row => row.detail === "timeout"), false);
    }
    await bounded(disconnect(), 1000, "entrypoint IPC disconnect");
    assert.deepEqual(await bounded(exit, 5000, "natural Linux process exit"), { code: 0, signal: null });
    const elapsed = performance.now() - started;
    if (aiFirst) {
      assert.deepEqual(journal.filter(row => row.event === "result").map(row => row.detail), ["ok", "cancelled"]);
      assert.equal(count("predict"), 2);
      assert.equal(calls - before, 2);
    }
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
    childTest.diagnostic(JSON.stringify({ pid: child.pid, mode, enabled, exitCode: 0, shutdownMs: elapsed,
      initializationCount: count("client-created"), predictionCalls: count("predict"), cleanupCount: count("client-close"),
      cancellation: aiFirst ? "cancelled transport, upstream socket closed, REST and SSE settled"
        : enabled ? "closed result and upstream socket close" : "disabled", remainingChildDbSessions: 0 }));
  });
});
