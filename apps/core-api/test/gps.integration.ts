import { testPostgresPort } from "./helpers/test-postgres-port";
import { createCoreHarness } from "./helpers/core-integration";
import { etaBroker, monitorInference } from "./helpers/eta-shadow-probe";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prepareGpsSchema } from "./helpers/prepare-gps-schema";
import { resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import jwt from "jsonwebtoken";
import { readTrackingStream, type TrackingSnapshot } from "../../frontend/src/tracking-stream";
import type { GpsEvent, LiveLocation } from "../src/gps-contract";

// These tests only use the isolated test/compose.yaml services. Never inherit a
// developer's production/local .env database or broker for integration fixtures.
Object.assign(process.env, {
  DB_HOST: "127.0.0.1", DB_PORT: String(testPostgresPort(process.env.CORE_TEST_POSTGRES_PORT)), POSTGRES_USER: "gps_test",
  POSTGRES_PASSWORD: "gps_test_local", POSTGRES_DB: "logistics_gps_test",
  REDIS_URL: "redis://127.0.0.1:56379",
  RABBITMQ_URL: "amqp://gps_test:gps_test_local@127.0.0.1:55672",
  JWT_SECRET: "gps-integration-test-secret-local-only",
});
test("GPS pipeline with real PostGIS, RabbitMQ and Redis", { timeout: 90_000 }, async t => {
  if (!etaBroker) return runGps(t);
  process.env.RABBITMQ_URL = etaBroker;
  const probe = await monitorInference(t);
  const h = await createCoreHarness(t);
  assert.equal(h.applicationPool.options.database, h.db.options.database);
  // Finish worker and Redis cleanup before the harness drops its database.
  await t.test("isolated shadow regression", child => runGps(child, probe));
});

async function runGps(t: import("node:test").TestContext, probe?: Awaited<ReturnType<typeof monitorInference>>) {
  const { pool } = require("../src/db") as typeof import("../src/db");
  const { app } = require("../src/server") as typeof import("../src/server");
  const { redis, connectRedis, closeTrackingCache } = require("../src/tracking-cache") as typeof import("../src/tracking-cache");
  const { connectGpsBroker, closeGpsPublisher, GPS_QUEUE, GPS_EXCHANGE, GPS_ROUTING_KEY } = require("../src/gps-broker") as typeof import("../src/gps-broker");
  const { processGpsBatch } = require("../src/gps-processor") as typeof import("../src/gps-processor");
  const { publishGpsConfirmed } = require("../src/gps-publish") as typeof import("../src/gps-publish");
  const trackingUpdates = require("../src/tracking-updates") as typeof import("../src/tracking-updates");

  async function eventually(check: () => Promise<boolean> | boolean, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await check()) return; await delay(100); }
    throw new Error("Condition did not become true before timeout");
  }

  await prepareGpsSchema(pool);
  await connectRedis();
  const broker = await connectGpsBroker();
  const customerId = randomUUID(), driverUserId = randomUUID(), dispatcherId = randomUUID(), otherId = randomUUID();
  const driverId = randomUUID(), shipmentId = randomUUID();
  const userIds = [customerId, driverUserId, dispatcherId, otherId];
  for (const [i, id] of userIds.entries()) await pool.query(
    "INSERT INTO users (id, full_name, email, role) VALUES ($1, 'GPS Test', $2, $3)",
    [id, `${id}@test.invalid`, ["CUSTOMER", "DRIVER", "DISPATCHER", "CUSTOMER"][i]]);
  await pool.query("INSERT INTO drivers (id, user_id, availability_status) VALUES ($1, $2, 'BUSY')", [driverId, driverUserId]);
  await pool.query(
    `INSERT INTO shipments (id, tracking_code, customer_id, driver_id, recipient_name, recipient_phone,
      pickup_address, dropoff_address, pickup_geom, dropoff_geom, weight_kg, current_status, version, created_at)
     VALUES ($1, $2, $3, $4, 'Test', '0900000000', 'A', 'B',
       ST_SetSRID(ST_MakePoint(105,21),4326)::geography,
       ST_SetSRID(ST_MakePoint(105.01,21.01),4326)::geography, 1, 'IN_TRANSIT', 3, NOW() - INTERVAL '1 day')`,
    [shipmentId, `TEST-${shipmentId.slice(0, 8)}`, customerId, driverId]);
  const token = (sub: string, expiresIn = 600) => jwt.sign({}, process.env.JWT_SECRET!, { subject: sub, expiresIn });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const path = `/api/v1/shipments/${shipmentId}/tracking`;
  const submitPath = "/api/v1/drivers/me/locations";
  const request = (url: string, sub?: string, body?: unknown) => fetch(base + url, {
    method: body ? "POST" : "GET", headers: { ...(sub ? { Authorization: `Bearer ${token(sub)}` } : {}), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
  });
  let worker: ChildProcess | undefined;
  let workerOutput = "";
  const startWorker = (overrides: NodeJS.ProcessEnv = {}) => {
    worker = spawn(process.execPath, ["--import", "tsx", "src/gps-worker.ts"], {
      cwd: resolve(__dirname, ".."), env: { ...process.env, ...overrides }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    worker.stdout?.on("data", value => { workerOutput = (workerOutput + value).slice(-5000); });
    worker.stderr?.on("data", value => { workerOutput = (workerOutput + value).slice(-5000); });
  };
  const stopWorker = async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, "exit"); worker.kill(); await exited;
    }
    worker = undefined;
  };
  const controllers: AbortController[] = [];
  t.after(async () => {
    controllers.forEach(c => c.abort());
    await stopWorker();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await closeGpsPublisher();
    await trackingUpdates.closeTrackingUpdates();
    await broker.connection.close();
    await redis.del(`tracking:driver:${driverId}`);
    await redis.zRem("drivers:active_locations", driverId);
    await redis.zRem("drivers:location_times", driverId);
    await closeTrackingCache();
    await pool.query("DELETE FROM driver_latest_locations WHERE driver_id = $1", [driverId]);
    await pool.query("DELETE FROM driver_location_history WHERE driver_id = $1", [driverId]);
    await pool.query("DELETE FROM gps_processed_events WHERE driver_id = $1", [driverId]);
    await pool.query("DELETE FROM outbox_messages WHERE shipment_id = $1", [shipmentId]);
    await pool.query("DELETE FROM shipments WHERE id = $1", [shipmentId]);
    await pool.query("DELETE FROM drivers WHERE id = $1", [driverId]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
    if (!probe) await pool.end();
  });
  const point = (sequenceNumber: number, ago = 0) => ({ eventId: randomUUID(), shipmentId,
    latitude: 21 + sequenceNumber / 10000, longitude: 105, speedKmh: 25, heading: 90,
    sequenceNumber, recordedAt: new Date(Date.now() - ago).toISOString() });
  let latest = point(2, 1000);
  const old = point(1, 10_000);

  await t.test("backend health is reachable through the shared reverse proxy API prefix", async () => {
    const response = await request("/api/v1/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok", service: "core-api" });
  });

  await t.test("JWT/RBAC, ownership, validation and immutable driver identity", async () => {
    assert.equal((await request(path)).status, 401);
    assert.equal((await request(path, otherId)).status, 403);
    assert.equal((await request(path, customerId)).status, 200);
    assert.equal((await request(submitPath, customerId, { events: [latest] })).status, 403);
    assert.equal((await request(submitPath, driverUserId, { events: [{ ...latest, driverId: randomUUID() }] })).status, 400);
    assert.equal((await request(submitPath, driverUserId, { events: [{ ...latest, latitude: 95 }] })).status, 400);
    assert.equal((await request(submitPath, driverUserId, { events: [{ ...latest, shipmentId: randomUUID() }] })).status, 403);
    assert.equal((await request(submitPath, driverUserId, { events: [{ ...latest, recordedAt: new Date(Date.now() + 120_000).toISOString() }] })).status, 400);
  });
  await t.test("invalid GPS batches return a fixed error without logging client data or publishing", async t => {
    const errorLog = t.mock.method(console, "error", () => {});
    const warningLog = t.mock.method(console, "warn", () => {});
    const queuedBefore = (await broker.channel.checkQueue(GPS_QUEUE)).messageCount;
    const invalidBatches = [
      { events: [latest], "client-controlled-root-key": "private fixture value" },
      { events: [{ ...latest, "client-controlled-point-key": "private fixture value" }] },
      { events: [latest, { ...point(3), latitude: "private fixture value" }] },
    ];
    for (const body of invalidBatches) {
      const response = await request(submitPath, driverUserId, body);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        code: "INVALID_REQUEST", message: "Expected 1–100 valid GPS events",
      });
    }
    assert.equal(errorLog.mock.callCount(), 0, "Invalid client data must not be logged as an error");
    assert.equal(warningLog.mock.callCount(), 0, "Invalid client data must not be logged as a warning");
    assert.equal((await broker.channel.checkQueue(GPS_QUEUE)).messageCount, queuedBefore);
  });
  await t.test("cloud access checks reject forged, expired, query-string and inactive credentials", async () => {
    const withToken = (url: string, value: string) => fetch(base + url, {
      headers: { Authorization: `Bearer ${value}` }, signal: AbortSignal.timeout(10_000),
    });
    for (const value of [
      jwt.sign({}, "wrong-signing-secret", { subject: customerId, expiresIn: 60 }),
      jwt.sign({}, process.env.JWT_SECRET!, { subject: customerId, expiresIn: -1 }),
      jwt.sign({}, process.env.JWT_SECRET!, { subject: customerId, algorithm: "HS384" }),
      jwt.sign({}, process.env.JWT_SECRET!, { subject: "invalid-user-id" }),
    ]) {
      assert.equal((await withToken(path, value)).status, 401);
      const stream = await withToken(path + "/stream", value);
      assert.equal(stream.status, 401);
      assert.doesNotMatch(stream.headers.get("content-type") ?? "", /text\/event-stream/);
    }
    assert.equal((await request(path + "/stream?token=" + token(customerId))).status, 401);
    assert.equal((await withToken(path, jwt.sign({ role: "ADMIN" }, process.env.JWT_SECRET!, { subject: otherId }))).status, 403);
    assert.equal((await request(path + "/stream", otherId)).status, 403);
    for (const id of [driverUserId, dispatcherId]) assert.equal((await request(path, id)).status, 200);
    await pool.query("UPDATE users SET is_active=FALSE WHERE id=$1", [customerId]);
    try {
      assert.equal((await request(path, customerId)).status, 401);
      assert.equal((await request(path + "/stream", customerId)).status, 401);
    } finally { await pool.query("UPDATE users SET is_active=TRUE WHERE id=$1", [customerId]); }
    assert.match((await request(path, customerId)).headers.get("cache-control")!, /private, no-store/);
  });
  await t.test("GPS worker startup database errors do not log synthetic connection details", async () => {
    const invalidUser = "d4_synthetic_private_database_user";
    startWorker({ POSTGRES_USER: invalidUser });
    try {
      await eventually(() => workerOutput.split(/\r?\n/).includes("GPS worker unavailable"));
      assert.ok(!workerOutput.includes(invalidUser), "Unsafe GPS startup diagnostic");
    } finally {
      await stopWorker();
      workerOutput = "";
    }
  });
  await t.test("202 persists through broker with consumer offline; duplicate/out-of-order micro-batch stores history once", async () => {
    assert.equal((await request(submitPath, driverUserId, { events: [latest, old, latest] })).status, 202);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM driver_location_history WHERE driver_id=$1", [driverId])).rows[0].n, 0);
    startWorker();
    await eventually(async () => (await redis.hGet(`tracking:driver:${driverId}`, "payload")) !== null);
    const saved = await (await request(path, customerId)).json();
    assert.equal(saved.location.eventId, latest.eventId);
    assert.equal(saved.location.latitude, latest.latitude);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM driver_location_history WHERE driver_id=$1", [driverId])).rows[0].n, 2);
    assert.equal((await request(submitPath, driverUserId, { events: [old, latest] })).status, 202);
    await delay(600);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM driver_location_history WHERE driver_id=$1", [driverId])).rows[0].n, 2);
    assert.equal((await (await request(path, customerId)).json()).location.eventId, latest.eventId);
    const journeyResponse = await request(`/api/v1/shipments/${shipmentId}/journey?limit=100`, customerId);
    assert.equal(journeyResponse.status, 200);
    const journey = await journeyResponse.json() as {
      shipmentId: string; points: LiveLocation[]; limit: number; nextCursor: string | null;
    };
    assert.equal(journey.shipmentId, shipmentId);
    assert.equal(journey.limit, 100);
    assert.deepEqual(journey.points.map(point => point.eventId), [old.eventId, latest.eventId]);
    assert.deepEqual(journey.points.map(point => point.driverId), [driverId, driverId]);
    assert.deepEqual(journey.points.map(point => point.shipmentId), [shipmentId, shipmentId]);
    assert.ok(journey.points.every(point => Number.isFinite(Date.parse(point.recordedAt)) &&
      Number.isFinite(Date.parse(point.receivedAt)) && Number.isFinite(point.latitude) &&
      Number.isFinite(point.longitude) && Number.isFinite(point.speedKmh) &&
      Number.isInteger(point.heading) && Number.isInteger(point.sequenceNumber)));
    assert.equal(journey.nextCursor, null);

  });
  if (probe) await eventually(() => probe.calls === 2, 2000); // two eligible Tracking REST reads above
  const beforeStream = probe?.calls;
  await t.test("uppercase shipmentId SSE pushes immediately and reconnect starts from the current durable snapshot", async () => {
    const controller = new AbortController(); controllers.push(controller);
    const seen: TrackingSnapshot[] = [];
    const response = await fetch(base + `/api/v1/shipments/${shipmentId.toUpperCase()}/tracking/stream`, { headers: { Authorization: `Bearer ${token(customerId)}` }, signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /text\/event-stream/);
    assert.match(response.headers.get("cache-control")!, /private, no-store, no-transform/);
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    const reading = readTrackingStream(response, (_, value) => { seen.push(value); }).catch(() => false);
    await eventually(() => seen.length > 0);
    assert.equal(seen[0].shipmentId, shipmentId);
    assert.ok(seen[0].estimatedDeliveryAt);
    latest = point(3);
    await request(submitPath, driverUserId, { events: [latest] });
    // Must arrive over the broker, before the five-second snapshot repair poll.
    await eventually(() => seen.some(s => s.location?.eventId === latest.eventId), 3000);
    controller.abort(); await reading;
    const reconnect = new AbortController(); controllers.push(reconnect);
    const restored: TrackingSnapshot[] = [];
    const again = await fetch(base + path + "/stream", { headers: { Authorization: `Bearer ${token(customerId)}`, "Last-Event-ID": "old" }, signal: reconnect.signal });
    const readingAgain = readTrackingStream(again, (_, value) => { restored.push(value); }).catch(() => false);
    await eventually(() => restored.length > 0);
    assert.equal(restored[0].location?.eventId, latest.eventId);
    reconnect.abort(); await readingAgain;
  });
  await t.test("SSE poll clears the previous ETA when GPS becomes stale", async () => {
    const controller = new AbortController(); controllers.push(controller);
    const seen: TrackingSnapshot[] = [];
    let reading: Promise<boolean> | undefined;
    let historyAged = false, latestAged = false;
    const cacheKey = `tracking:driver:${driverId}`;
    const cached = await redis.hGet(cacheKey, "payload");
    assert.ok(cached);
    // Start just inside the freshness window so the real five-second poll
    // observes expiry without replacing the point already held by the stream.
    const ageByMs = Date.now() - 27_000 - Date.parse(JSON.parse(cached).recordedAt);
    try {
      await pool.query("UPDATE driver_location_history SET recorded_at=recorded_at+$2::double precision*interval '1 millisecond' WHERE shipment_id=$1", [shipmentId, ageByMs]);
      historyAged = true;
      await pool.query("UPDATE driver_latest_locations SET recorded_at=recorded_at+$2::double precision*interval '1 millisecond' WHERE driver_id=$1", [driverId, ageByMs]);
      latestAged = true;
      const stalePoint = JSON.parse(cached);
      stalePoint.recordedAt = new Date(Date.parse(stalePoint.recordedAt) + ageByMs).toISOString();
      await redis.hSet(cacheKey, "payload", JSON.stringify(stalePoint));
      const response = await fetch(base + path + "/stream", {
        headers: { Authorization: `Bearer ${token(customerId)}` }, signal: controller.signal,
      });
      assert.equal(response.status, 200);
      reading = readTrackingStream(response, (_, value) => { seen.push(value); }).catch(() => false);
      await eventually(() => seen.length > 0);
      assert.ok(seen[0].estimatedDeliveryAt);
      assert.equal(seen[0].stale, false);
      await eventually(() => seen.some(s => s.stale && s.estimatedDeliveryAt === null), 7000);
      assert.equal(seen.at(-1)!.complete, false);
    } finally {
      controller.abort(); await reading;
      if (historyAged) await pool.query("UPDATE driver_location_history SET recorded_at=recorded_at-$2::double precision*interval '1 millisecond' WHERE shipment_id=$1", [shipmentId, ageByMs]);
      if (latestAged) await pool.query("UPDATE driver_latest_locations SET recorded_at=recorded_at-$2::double precision*interval '1 millisecond' WHERE driver_id=$1", [driverId, ageByMs]);
      await redis.hSet(cacheKey, "payload", cached);
    }
  });
  if (probe) {
    assert.equal(probe.calls, beforeStream);
    t.diagnostic("Tracking REST positive controls = 2, SSE push/reconnect/poll inference requests = 0");
  }
  await t.test("cache eviction falls back to PostGIS; replay repairs cache without duplicating history", async () => {
    await redis.del(`tracking:driver:${driverId}`);
    assert.equal((await (await request(path, customerId)).json()).location.eventId, latest.eventId);
    const { eventId, shipmentId: sid, ...data } = latest;
    await processGpsBatch([{ eventId, shipmentId: sid, driverId, data, eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1, receivedAt: new Date().toISOString() }]);
    assert.equal(JSON.parse((await redis.hGet(`tracking:driver:${driverId}`, "payload"))!).eventId, latest.eventId);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM driver_location_history WHERE driver_id=$1", [driverId])).rows[0].n, 3);
  });
  await t.test("nearby geo search enforces dispatcher access and driver availability", async () => {
    const nearby = "/api/v1/drivers/nearby?latitude=21&longitude=105&radiusKm=5";
    assert.equal((await request(nearby, customerId)).status, 403);
    assert.equal((await (await request(nearby, dispatcherId)).json()).data.length, 0);
    await pool.query("UPDATE drivers SET availability_status='AVAILABLE' WHERE id=$1", [driverId]);
    assert.equal((await (await request(nearby, dispatcherId)).json()).data[0].id, driverId);
    await pool.query("UPDATE drivers SET availability_status='BUSY' WHERE id=$1", [driverId]);
  });
  await t.test("consumer restart resumes queued data and poison messages go to DLQ", async () => {
    await stopWorker();
    latest = point(4);
    const deadBefore = (await broker.channel.checkQueue(`${GPS_QUEUE}.dead`)).messageCount;
    assert.equal((await request(submitPath, driverUserId, { events: [latest] })).status, 202);
    broker.channel.sendToQueue(GPS_QUEUE, Buffer.from('{"schemaVersion":999}'), { persistent: true });
    await broker.channel.waitForConfirms();
    startWorker();
    await eventually(async () => (await (await request(path, customerId)).json()).location?.eventId === latest.eventId);
    await eventually(async () => (await broker.channel.checkQueue(`${GPS_QUEUE}.dead`)).messageCount > deadBefore);
  });
  await t.test("publisher rejects unroutable messages instead of treating a broker ACK as delivery", async () => {
    await assert.rejects(publishGpsConfirmed(broker.channel, "", `missing.gps.${randomUUID()}`, Buffer.from("{}")), /not routable/);
    const unbound = point(39);
    await broker.channel.unbindQueue(GPS_QUEUE, GPS_EXCHANGE, GPS_ROUTING_KEY);
    try { assert.equal((await request(submitPath, driverUserId, { events: [unbound] })).status, 503); }
    finally { await broker.channel.bindQueue(GPS_QUEUE, GPS_EXCHANGE, GPS_ROUTING_KEY); }
    // Same event identity remains retryable after the ambiguous/failed publication.
    assert.equal((await request(submitPath, driverUserId, { events: [unbound] })).status, 202);
    await eventually(async () => (await (await request(path, customerId)).json()).location?.eventId === unbound.eventId);
    latest = unbound;
  });
  await t.test("mixed GPS batch isolates bad data, retries 2s/4s/8s across restart, and logs no sensitive details", async st => {
    await stopWorker();
    const poison: GpsEvent = { eventId: randomUUID(), eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1,
      driverId: randomUUID(), shipmentId, receivedAt: new Date().toISOString(),
      data: { latitude: 21, longitude: 105, sequenceNumber: 1, recordedAt: new Date().toISOString() } };
    // Inject a data-class SQLSTATE with sensitive message and detail on this
    // fixture only, so the existing splitting/retry/DLQ assertions still run.
    await pool.query(`CREATE FUNCTION d4_gps_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'd4_synthetic_private_gps_message' USING ERRCODE = '23503',
        DETAIL = 'd4_synthetic_private_gps_detail'; END $$`);
    st.after(async () => {
      await pool.query("DROP TRIGGER IF EXISTS d4_gps_test_failure ON gps_processed_events; DROP FUNCTION d4_gps_test_failure()");
    });
    await pool.query(`CREATE TRIGGER d4_gps_test_failure BEFORE INSERT ON gps_processed_events
      FOR EACH ROW WHEN (NEW.event_id = '${poison.eventId}'::uuid) EXECUTE FUNCTION d4_gps_test_failure()`);
    broker.channel.sendToQueue(GPS_QUEUE, Buffer.from(JSON.stringify(poison)), { persistent: true, messageId: poison.eventId });
    await broker.channel.waitForConfirms();
    // Queue healthy data beside the poison point before starting the consumer.
    latest = point(40);
    assert.equal((await request(submitPath, driverUserId, { events: [latest] })).status, 202);
    startWorker();
    await eventually(async () => (await broker.channel.checkQueue(`${GPS_QUEUE}.retry.1`)).messageCount > 0);
    await eventually(() => workerOutput.split(/\r?\n/).includes("GPS processing failed; scheduling retry/DLQ"), 3000);
    assert.ok(!workerOutput.includes("d4_synthetic_private_gps_"), "Unsafe GPS retry diagnostic");
    // Retry delays are broker-side; the worker remains free to process other points.
    await eventually(async () => (await (await request(path, customerId)).json()).location?.eventId === latest.eventId);
    await eventually(async () => (await broker.channel.checkQueue(`${GPS_QUEUE}.retry.2`)).messageCount > 0);
    // The next retry must survive a consumer process restart.
    await stopWorker(); startWorker();
    await eventually(async () => (await broker.channel.checkQueue(`${GPS_QUEUE}.retry.3`)).messageCount > 0);
    let found = false;
    // A retry from an interrupted earlier run can reach DLQ first. Wait for this
    // fixture's event identity rather than any increase in the shared queue count.
    await eventually(async () => {
      for (;;) {
        const message = await broker.channel.get(`${GPS_QUEUE}.dead`, { noAck: true });
        if (!message) return false;
        if (JSON.parse(message.content.toString()).eventId === poison.eventId) {
          found = true;
          assert.equal(message.properties.headers?.["x-gps-retry"], 3);
          assert.equal(message.properties.headers?.["x-gps-attempts"], 4);
          assert.equal(message.properties.messageId, poison.eventId);
          return true;
        }
      }
    }, 20_000);
    assert.ok(found);
    assert.ok(!workerOutput.includes("d4_synthetic_private_gps_"), "Unsafe GPS dead-letter diagnostic");
    assert.equal((await pool.query("SELECT count(*)::int n FROM gps_processed_events WHERE event_id=$1", [poison.eventId])).rows[0].n, 0);
  });
  await t.test("DB commit followed by Redis failure is safely reprojected on redelivery", async () => {
    await stopWorker();
    // Inject the same failure boundary as a Redis outage after PostgreSQL commit.
    const newer = point(5);
    const { eventId, shipmentId: sid, ...data } = newer;
    const event: GpsEvent = { eventId, driverId, shipmentId: sid, data, eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1, receivedAt: new Date().toISOString() };
    const failure = t.mock.method(redis, "eval", async () => { throw new Error("Simulated Redis failure"); });
    try { await assert.rejects(processGpsBatch([event]), /Simulated Redis failure/); }
    finally { failure.mock.restore(); }
    await processGpsBatch([event]);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM driver_location_history WHERE gps_event_id=$1", [eventId])).rows[0].n, 1);
    assert.equal(JSON.parse((await redis.hGet(`tracking:driver:${driverId}`, "payload"))!).eventId, eventId);
    latest = newer;
    startWorker();
  });
  await t.test("RabbitMQ publish failure after cache commit is republished on redelivery without duplicate history", async () => {
    await stopWorker();
    const newer = point(41);
    const { eventId, shipmentId: sid, ...data } = newer;
    const event: GpsEvent = { eventId, driverId, shipmentId: sid, data,
      eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1, receivedAt: new Date().toISOString() };
    try {
      await trackingUpdates.closeTrackingUpdates();
      const brokerUrl = process.env.RABBITMQ_URL;
      process.env.RABBITMQ_URL = "amqp://127.0.0.1:1";
      try { await assert.rejects(processGpsBatch([event]), { code: "ECONNREFUSED" }); }
      finally { process.env.RABBITMQ_URL = brokerUrl; }
      assert.equal(JSON.parse((await redis.hGet(`tracking:driver:${driverId}`, "payload"))!).eventId, eventId);
      await trackingUpdates.subscribeUpdates();
      const received: string[] = [];
      const listener = (location: import("../src/gps-contract").LiveLocation) => received.push(location.eventId);
      trackingUpdates.updates.on(shipmentId, listener);
      try {
        await processGpsBatch([event]);
        await eventually(() => received.includes(eventId), 3000);
        assert.equal((await pool.query("SELECT count(*)::int AS n FROM driver_location_history WHERE gps_event_id=$1", [eventId])).rows[0].n, 1);
      } finally { trackingUpdates.updates.off(shipmentId, listener); }
      latest = newer;
    } finally { startWorker(); }
  });
  await t.test("SSE closes when JWT expires", async () => {
    const controller = new AbortController(); controllers.push(controller);
    const response = await fetch(base + path + "/stream", { headers: { Authorization: `Bearer ${token(customerId, 2)}` }, signal: controller.signal });
    assert.equal(response.status, 200);
    await Promise.race([readTrackingStream(response, () => undefined), delay(5000).then(() => { throw new Error("Expired stream remained open"); })]);
  });
  await t.test("an open SSE session closes after account access is revoked", async () => {
    const controller = new AbortController(); controllers.push(controller);
    const response = await fetch(base + path + "/stream", {
      headers: { Authorization: `Bearer ${token(customerId)}` }, signal: controller.signal,
    });
    assert.equal(response.status, 200);
    await pool.query("UPDATE users SET is_active=FALSE WHERE id=$1", [customerId]);
    const timeout = setTimeout(() => controller.abort(), 8000);
    try { assert.equal(await readTrackingStream(response, () => undefined), false); }
    finally {
      clearTimeout(timeout);
      await pool.query("UPDATE users SET is_active=TRUE WHERE id=$1", [customerId]);
    }
  });
  await t.test("full 50-point batches flush and later small batches still schedule", async () => {
    const batch = Array.from({ length: 100 }, (_, i) => point(100 + i));
    assert.equal((await request(submitPath, driverUserId, { events: batch })).status, 202);
    await eventually(async () => (await pool.query("SELECT count(*)::int AS n FROM driver_location_history WHERE gps_event_id=ANY($1::uuid[])", [batch.map(p => p.eventId)])).rows[0].n === 100);
    await delay(10);
    latest = point(250);
    assert.equal((await request(submitPath, driverUserId, { events: [latest] })).status, 202);
    await eventually(async () => (await (await request(path, customerId)).json()).location?.eventId === latest.eventId);
  });
  await t.test("GPS pushes overlap ETA and terminal polls without rollback, lost completion or post-delivery leaks", async () => {
    const response = await fetch(base + path + "/stream", {
      headers: { Authorization: "Bearer " + token(customerId) }, signal: AbortSignal.timeout(24_000),
    });
    const frames: { event: string; data: TrackingSnapshot }[] = [];
    const reading = readTrackingStream(response, (event, data) => frames.push({ event, data }));
    void reading.catch(() => undefined);
    await eventually(() => frames.length === 1);
    const initial = frames[0].data;
    const etaTuple = ({ estimatedDeliveryAt, etaSource, etaObservedAt }: TrackingSnapshot) =>
      ({ estimatedDeliveryAt, etaSource, etaObservedAt });
    assert.equal(initial.location?.eventId, latest.eventId);
    assert.ok(initial.estimatedDeliveryAt && Number.isFinite(Date.parse(initial.estimatedDeliveryAt)));
    assert.ok(initial.etaSource === "rule" || initial.etaSource === "ai");
    assert.equal(initial.etaObservedAt, latest.recordedAt);
    const initialEta = etaTuple(initial);
    const lock = await pool.connect();
    // Hold the poll after it has read the shipment. RabbitMQ pushes must still arrive.
    async function waitForBlockedPoll() {
      const { rows } = await lock.query("SELECT pg_backend_pid() AS pid");
      await eventually(async () => (await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [rows[0].pid]
      )).rows.length > 0, 8500);
    }
    async function pushBurst(seq: number) {
      const offset = frames.length;
      const expectedEta = etaTuple(frames[offset - 1].data);
      for (let i = 0; i < 3; i++) {
        const pushed = { ...point(seq + i, seq === 400 ? -35000 : 0), driverId, receivedAt: new Date().toISOString() };
        await trackingUpdates.publishTrackingUpdate(pushed);
        await eventually(() => frames.length > offset + i, 1500);
        assert.equal(frames[offset + i].data.location?.eventId, pushed.eventId);
        assert.deepEqual(etaTuple(frames[offset + i].data), expectedEta);
      }
    }
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE driver_latest_locations IN ACCESS EXCLUSIVE MODE");
      await waitForBlockedPoll();
      await pushBurst(300);
      await lock.query("ROLLBACK");
      await eventually(() => frames.length >= 5, 2000);
      assert.equal(frames[4].data.location?.eventId, frames[3].data.location?.eventId);
      assert.deepEqual(etaTuple(frames[4].data), initialEta);

      // The ingestion contract tolerates device clocks up to 60s ahead. A queued
      // point beyond the final completion time must not become the frozen position.
      const clockAhead = point(999); clockAhead.recordedAt = new Date(Date.now() + 30_000).toISOString();
      assert.equal((await request(submitPath, driverUserId, { events: [clockAhead] })).status, 202);
      await eventually(() => frames.at(-1)?.data.location?.eventId === clockAhead.eventId);

      // Commit completion while holding the history read used for the frozen location.
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE driver_location_history IN ACCESS EXCLUSIVE MODE");
      await pool.query("UPDATE shipments SET current_status='DELIVERED', delivered_at=now(), version=version+1 WHERE id=$1", [shipmentId]);
      await waitForBlockedPoll();
      await pushBurst(400);
      await lock.query("ROLLBACK");
      assert.equal(await reading, true);
      assert.deepEqual(frames.slice(-2).map(f => f.event), ["snapshot", "complete"]);
      for (const { data } of frames.slice(-2)) {
        assert.equal(data.complete, true);
        assert.equal(data.location?.eventId, latest.eventId);
        assert.deepEqual(etaTuple(data), { estimatedDeliveryAt: null, etaSource: "unavailable", etaObservedAt: null });
      }
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    const controller = new AbortController(); controllers.push(controller);
    const reopened = await fetch(base + path + "/stream", { headers: { Authorization: `Bearer ${token(customerId)}` }, signal: controller.signal });
    const received: string[] = [];
    assert.equal(await readTrackingStream(reopened, event => { received.push(event); }), true);
    assert.deepEqual(received, ["snapshot", "complete"]);
    const after = point(6); after.recordedAt = new Date(Date.now() + 1000).toISOString();
    assert.equal((await request(submitPath, driverUserId, { events: [after] })).status, 409);
    // A driver moving for their next task must never leak into this shipment.
    const standalone = { ...point(7), shipmentId: null };
    standalone.recordedAt = new Date(Date.now() + 31_000).toISOString();
    await request(submitPath, driverUserId, { events: [standalone] });
    await eventually(async () => JSON.parse((await redis.hGet(`tracking:driver:${driverId}`, "payload"))!).eventId === standalone.eventId);
    const completed = await (await request(path, customerId)).json();
    assert.equal(completed.location.eventId, latest.eventId);
    assert.equal(completed.complete, true);
  });
  assert.doesNotMatch(workerOutput, /GPS batch failed|unavailable/i);
}
