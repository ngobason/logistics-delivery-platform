import { testPostgresPort } from "./helpers/test-postgres-port";
import { etaBroker, monitorInference } from "./helpers/eta-shadow-probe";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
import type { LiveLocation } from "../src/gps-contract";
import { createCoreHarness, type Shipment } from "./helpers/core-integration";

const redisUrl = "redis://127.0.0.1:56379";

type ShipmentRead = Shipment & { isOverdue: boolean };
type LatestLocation = {
  driver_id: string;
  shipment_id: string;
  event_id: string;
  recorded_at: Date;
  sequence_number: string;
  payload: LiveLocation;
};

async function poll<T>(message: string, timeoutMs: number, probe: () => T | undefined | Promise<T | undefined>) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const result = await probe();
    if (result !== undefined && performance.now() <= deadline) return result;
    const remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(100, remaining));
  }
  throw new Error(message);
}

test("a GPS point accepted over HTTP produces live Shipment ETA through the real worker", { timeout: 90_000 }, async t => {
  const vhost = process.env.ETA_TEST_RABBITMQ_VHOST;
  assert.ok(vhost && (etaBroker || /^eta-test-[a-f0-9]{32}$/.test(vhost)),
    "ETA_TEST_RABBITMQ_VHOST must be eta-c45-test or eta-test- followed by 32 lowercase hex digits");
  const probe = await monitorInference(t);
  const rabbitUrl = new URL("amqp://gps_test:gps_test_local@127.0.0.1:55672");
  rabbitUrl.pathname = "/" + vhost;

  const h = await createCoreHarness(t);
  const database = h.db.options.database;
  assert.ok(database && /^logistics_core_test_[a-f0-9]{32}$/.test(database));
  for (const name of ["002_gps_tracking.sql", "003_notification_delivery.sql", "004_notification_handoff.sql", "005_notification_triggers.sql"]) {
    await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations", name), "utf8"));
  }

  const previousRabbitUrl = process.env.RABBITMQ_URL;
  process.env.RABBITMQ_URL = rabbitUrl.href;
  h.onClose(async () => {
    if (previousRabbitUrl === undefined) delete process.env.RABBITMQ_URL;
    else process.env.RABBITMQ_URL = previousRabbitUrl;
  });
  const { closeGpsPublisher } = require("../src/gps-broker") as typeof import("../src/gps-broker");
  h.onClose(closeGpsPublisher);
  const { gpsRouter } = require("../src/gps-routes") as typeof import("../src/gps-routes");
  h.app.use(gpsRouter);

  const customer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const driver = await h.driver();
  const driverKey = "tracking:driver:" + driver.driverId;
  const redis = createClient({
    url: redisUrl,
    disableOfflineQueue: true,
    socket: { connectTimeout: 3000, socketTimeout: 10_000, reconnectStrategy: false },
  });
  redis.on("error", () => undefined);

  let stopWorker: (() => Promise<void>) | undefined;
  h.onClose(async () => {
    try {
      await stopWorker?.();
      if (redis.isReady) {
        const cleanup = redis.withAbortSignal(AbortSignal.timeout(3000));
        await Promise.all([
          cleanup.del(driverKey),
          cleanup.zRem("drivers:active_locations", driver.driverId),
          cleanup.zRem("drivers:location_times", driver.driverId),
        ]);
      }
    } finally {
      if (redis.isOpen) redis.destroy();
    }
  });
  // The worker imports db.ts, whose explicit dotenv call would otherwise read the repository .env.
  const worker = spawn(process.execPath, [
    "--import", "tsx", "--input-type=commonjs", "--eval",
    'require("dotenv").config = () => ({ parsed: {} }); require("./src/gps-worker.ts");',
  ], {
    cwd: resolve(__dirname, ".."),
    env: {
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      NODE_ENV: "test",
      ...probe.env,
      DB_HOST: "127.0.0.1",
      DB_PORT: String(testPostgresPort(process.env.CORE_TEST_POSTGRES_PORT)),
      POSTGRES_USER: "gps_test",
      POSTGRES_PASSWORD: "gps_test_local",
      POSTGRES_DB: database,
      PGSSLMODE: "disable",
      PGCONNECT_TIMEOUT: "3",
      REDIS_URL: redisUrl,
      RABBITMQ_URL: rabbitUrl.href,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let workerReady = false;
  let workerLog = "";
  let workerError: Error | undefined;
  let workerClosed = false;
  worker.once("error", error => { workerError = error; });
  worker.once("close", () => { workerClosed = true; });
  worker.stdout.on("data", chunk => {
    workerLog = (workerLog + String(chunk)).slice(-4000);
    workerReady ||= workerLog.includes("GPS worker consuming tracking.locations");
  });
  worker.stderr.on("data", chunk => {
    workerLog = (workerLog + String(chunk)).slice(-4000);
  });
  const closed = () => workerClosed ? true : undefined;
  stopWorker = async () => {
    if (workerClosed) return;
    if (worker.pid !== undefined) worker.kill("SIGTERM");
    try {
      await poll("GPS worker did not stop", 5000, closed);
    } catch {
      worker.kill("SIGKILL");
      await poll("GPS worker did not exit after SIGKILL", 5000, closed);
    }
  };

  function checkWorker() {
    if (workerError) throw workerError;
    assert.ok(!workerClosed && worker.exitCode === null && worker.signalCode === null,
      "GPS worker exited before the scenario finished: " + workerLog);
  }

  try {
    await poll("GPS worker did not become ready on the dedicated RabbitMQ fixture vhost", 10_000, () => {
      checkWorker();
      return workerReady ? true : undefined;
    });
  } catch (error) {
    throw new Error("Could not start GPS worker for fixture vhost " + vhost + ": " + workerLog, { cause: error });
  }

  const promisedAt = Date.now() + 90_000;
  const promisedDeliveryAt = new Date(promisedAt).toISOString();
  const created = await h.createShipment(customer, {
    promisedDeliveryAt,
    dropoff: { address: "ETA test dropoff", coordinates: { latitude: 21.0338, longitude: 105.8142 } },
  });
  let shipment = await h.assign(created, driver, dispatcher);
  const shipmentsPath = "/api/v1/shipments";
  const detailPath = shipmentsPath + "/" + shipment.id;
  for (const newStatus of ["PICKED_UP", "IN_TRANSIT"]) {
    const response = await h.request("PATCH", detailPath + "/status", driver, {
      newStatus, expectedVersion: shipment.version,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.currentStatus, newStatus);
    shipment = response.body;
  }
  assert.equal(shipment.promisedDeliveryAt, promisedDeliveryAt);

  async function readList() {
    const response = await h.request<{ data: ShipmentRead[] }>("GET", shipmentsPath, customer);
    assert.equal(response.status, 200);
    const row = response.body.data.find(item => item.id === shipment.id);
    assert.ok(row, "Authorized Customer list must include the test shipment");
    return row;
  }

  async function readDetail() {
    const response = await h.request<ShipmentRead>("GET", detailPath, customer);
    assert.equal(response.status, 200);
    assert.equal(response.body.id, shipment.id);
    return response.body;
  }

  for (const row of await Promise.all([readList(), readDetail()])) {
    assert.equal(row.estimatedDeliveryAt, null);
    assert.equal(row.lateRisk, false);
    assert.equal(row.isOverdue, false);
  }

  const coordinates = { latitude: 21.05, longitude: 105.8142 };
  const speedKmh = 36;
  const distance = await h.db.query<{ metres: number }>(
    'SELECT ST_Distance(dropoff_geom, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS metres'
      + ' FROM shipments WHERE id = $3',
    [coordinates.longitude, coordinates.latitude, shipment.id],
  );
  const metres = distance.rows[0]?.metres;
  assert.ok(metres && metres >= 1700 && metres <= 1900, "Fixture should be approximately 1.8 km from the dropoff");
  const travelMs = metres / (speedKmh / 3.6) * 1000;

  await redis.connect();
  const point = {
    ...coordinates, speedKmh, eventId: randomUUID(), shipmentId: shipment.id,
    sequenceNumber: 1, recordedAt: new Date().toISOString(),
  };
  const submitted = await h.request<{ accepted: number; eventIds: string[] }>(
    "POST", "/api/v1/drivers/me/locations", driver, { events: [point] }, null,
  );
  assert.equal(submitted.status, 202);
  assert.deepEqual(submitted.body, { accepted: 1, eventIds: [point.eventId] });

  const { latest, projection } = await poll("GPS worker did not commit and project the submitted event", 15_000, async () => {
    checkWorker();
    const result = await h.db.query<LatestLocation>(
      "SELECT driver_id, shipment_id, event_id, recorded_at, sequence_number, payload"
        + " FROM driver_latest_locations WHERE driver_id = $1",
      [driver.driverId],
    );
    const latest = result.rows[0];
    const projection = await redis.withAbortSignal(AbortSignal.timeout(2000)).hGet(driverKey, "payload");
    if (latest && projection) return { latest, projection };
  });
  assert.equal(latest.event_id, point.eventId);
  assert.equal(latest.driver_id, driver.driverId);
  assert.equal(latest.shipment_id, shipment.id);
  assert.equal(latest.recorded_at.toISOString(), point.recordedAt);
  assert.equal(latest.sequence_number, String(point.sequenceNumber));
  for (const payload of [latest.payload, JSON.parse(projection) as LiveLocation]) {
    const { eventId, driverId, shipmentId, recordedAt, sequenceNumber, latitude, longitude, speedKmh } = payload;
    assert.deepEqual({ eventId, driverId, shipmentId, recordedAt, sequenceNumber, latitude, longitude, speedKmh },
      { ...point, driverId: driver.driverId });
  }

  const beforeReads = await h.state(shipment.id);
  assert.ok(beforeReads);
  const alerts = await h.db.query("SELECT event_type FROM outbox_messages WHERE shipment_id=$1 AND event_type LIKE 'NOTIFICATION_%'", [shipment.id]);
  assert.deepEqual(alerts.rows, [{ event_type: "NOTIFICATION_LATE_RISK" }]);
  async function checkLiveEta(label: string, read: () => Promise<ShipmentRead>) {
    const startedAt = Date.now();
    const row = await read();
    const endedAt = Date.now();
    assert.ok(endedAt < promisedAt, label + " must complete before the promise");
    assert.ok(endedAt - Date.parse(point.recordedAt) <= 30_000, label + " must complete while the GPS point is fresh");
    assert.equal(row.currentStatus, "IN_TRANSIT");
    assert.equal(row.promisedDeliveryAt, promisedDeliveryAt);
    assert.ok(row.estimatedDeliveryAt, label + " must have a live ETA");
    const eta = Date.parse(row.estimatedDeliveryAt);
    // Bracket each response's evaluation time and allow for nearest-millisecond rounding.
    assert.ok(eta >= startedAt + travelMs - 1 && eta <= endedAt + travelMs + 1,
      label + " ETA is outside its request window plus the expected travel duration: " + row.estimatedDeliveryAt);
    assert.ok(eta > promisedAt, label + " ETA must exceed the promise");
    assert.equal(row.lateRisk, true);
    assert.equal(row.isOverdue, false);
  }
  await Promise.all([checkLiveEta("Shipment list", readList), checkLiveEta("Shipment detail", readDetail)]);
  assert.deepEqual(await h.state(shipment.id), beforeReads, "ETA reads must preserve Shipment, Driver, History and Outbox");
  assert.equal(probe.calls, 0, "GPS worker must not request inference");
  t.diagnostic("Committed late-risk outbox rows = 1, GPS inference requests = 0");
});
