import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { PoolClient } from "pg";
import type { GpsEvent } from "../src/gps-contract";
import { NotificationHandoffPublisher } from "../src/notification-handoff-publisher";
import { NotificationHandoffStore } from "../src/notification-handoff-store";
import { MockNotificationProvider } from "../src/notification-provider";
import { NotificationStore } from "../src/notification-store";
import { assertNotificationTopology, READY_QUEUE } from "../src/notification-topology";
import { enqueueNearDestination } from "../src/notification-triggers";
import { NotificationConsumer, processNotification } from "../src/notification-worker";
import { createCoreHarness } from "./helpers/core-integration";
import { etaBroker, monitorInference } from "./helpers/eta-shadow-probe";

// This suite runs serially after the HTTP E2E suite in test:integration:notification.
const rabbitUrl = etaBroker ?? "amqp://notification_test:notification_test_local@127.0.0.1:55673/notification_http_e2e_test";

test("C2.2 trigger eligibility, durable deduplication and Notification delivery", { timeout: 60_000 }, async t => {
  const h = await createCoreHarness(t);
  const probe = etaBroker && await monitorInference(t);
  for (const name of [
    "002_gps_tracking.sql", "003_notification_delivery.sql", "004_notification_handoff.sql",
    "005_notification_triggers.sql",
  ]) {
    await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations", name), "utf8"));
  }

  async function transaction<T>(work: (client: PoolClient) => Promise<T>, commit = true): Promise<T> {
    const client = await h.db.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query(commit ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function seedPoint(shipmentId: string, driverId: string, recordedAt: Date, metres: number) {
    const gpsEventId = randomUUID();
    await transaction(async client => {
      await client.query("INSERT INTO gps_processed_events (event_id, driver_id, payload) VALUES ($1, $2, '{}')",
        [gpsEventId, driverId]);
      await client.query(`INSERT INTO driver_location_history
        (gps_event_id, driver_id, shipment_id, recorded_at, location, sequence_number)
        SELECT $1, $2, id, $4, ST_Project(dropoff_geom, $5::double precision, 0), 1
        FROM shipments WHERE id=$3`, [gpsEventId, driverId, shipmentId, recordedAt, metres]);
      await client.query(`INSERT INTO driver_latest_locations (driver_id, event_id, shipment_id, recorded_at, sequence_number, payload)
        VALUES ($1, $2, $3, $4, 1, '{}')
        ON CONFLICT (driver_id) DO UPDATE SET event_id=EXCLUDED.event_id, shipment_id=EXCLUDED.shipment_id,
          recorded_at=EXCLUDED.recorded_at`, [driverId, gpsEventId, shipmentId, recordedAt]);
    });
    return { shipmentId, driverId, gpsEventId };
  }

  const customer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const driver = await h.driver();
  const otherDriver = await h.driver();
  const shipment = await h.inTransit(customer, driver, dispatcher);
  const now = new Date();
  const before = await h.state(shipment.id);

  // Each point here is deliberately canonical, so it isolates the indicated boundary.
  for (const [metres, age] of [[1200, 0], [1000, 0], [800, 30_001], [800, -1]]) {
    const point = await seedPoint(shipment.id, driver.driverId, new Date(now.getTime() - age), metres);
    assert.equal(await transaction(db => enqueueNearDestination(db, { ...point, evaluatedAt: now })), null);
  }
  const wrongDriver = await seedPoint(shipment.id, otherDriver.driverId, now, 800);
  assert.equal(await transaction(db => enqueueNearDestination(db, { ...wrongDriver, evaluatedAt: now })), null);

  const { persistGpsBatch } = require("../src/gps-processor") as typeof import("../src/gps-processor");
  let sequenceNumber = 1;
  async function point(shipmentId: string, driverId: string, distance: number, age = 0,
    speedKmh: number | null = 25): Promise<GpsEvent> {
    const { rows: [position] } = await h.db.query<{ latitude: number; longitude: number }>(`
      SELECT ST_Y(location) AS latitude, ST_X(location) AS longitude FROM (
        SELECT ST_Project(dropoff_geom, $2::double precision, 0)::geometry AS location
        FROM shipments WHERE id=$1
      ) projected`, [shipmentId, distance]);
    return { shipmentId, driverId, eventId: randomUUID(), eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1,
      receivedAt: now.toISOString(),
      data: { ...position, speedKmh, sequenceNumber: ++sequenceNumber,
        recordedAt: new Date(now.getTime() - age).toISOString() } };
  }
  const triggers = (shipmentId: string) => h.db.query<{ event_type: string; event_id: string }>(`
    SELECT event_type, payload->>'eventId' AS event_id FROM outbox_messages
    WHERE shipment_id=$1 AND event_type IN ('NOTIFICATION_NEAR_DESTINATION', 'NOTIFICATION_LATE_RISK')`, [shipmentId]);

  // Begin production-path checks with a clean latest row after the synthetic boundary fixtures.
  await h.db.query("DELETE FROM driver_latest_locations WHERE driver_id=ANY($1::uuid[])", [[driver.driverId, otherDriver.driverId]]);
  const promise = new Date(now.getTime() + 1000);
  await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [shipment.id, promise]);
  await persistGpsBatch([await point(shipment.id, driver.driverId, 800, 31_000)], h.db);
  assert.equal((await triggers(shipment.id)).rowCount, 0, "stale canonical point");
  await h.db.query("UPDATE shipments SET promised_delivery_at=NULL WHERE id=$1", [shipment.id]);
  const boundary = await point(shipment.id, driver.driverId, 1000, 1000);
  await persistGpsBatch([await point(shipment.id, driver.driverId, 700, 2000), boundary], h.db);
  assert.equal((await triggers(shipment.id)).rowCount, 0, "strict threshold and superseded batch point");
  await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [shipment.id, promise]);
  await persistGpsBatch([boundary, await point(shipment.id, driver.driverId, 700, 1500)], h.db);
  assert.equal((await triggers(shipment.id)).rowCount, 0, "retry and older point after adding a promise");

  await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [shipment.id, new Date(now.getTime() - 5000)]);
  await persistGpsBatch([await point(shipment.id, driver.driverId, 1200, 500, null)], h.db);
  assert.equal((await triggers(shipment.id)).rowCount, 0, "overdue without an ETA");
  await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [shipment.id, promise]);
  const promisedShipment = (await h.state(shipment.id)).shipment;

  const eligible = await point(shipment.id, driver.driverId, 800);
  await h.db.query("ALTER TABLE outbox_messages ADD CONSTRAINT test_reject_late_risk CHECK (event_type <> 'NOTIFICATION_LATE_RISK')");
  try {
    await assert.rejects(persistGpsBatch([eligible], h.db), { code: "23514" });
    assert.equal((await triggers(shipment.id)).rowCount, 0, "the earlier near-destination insert was rolled back");
    for (const [table, key] of [
      ["gps_processed_events", "event_id"], ["driver_location_history", "gps_event_id"],
      ["driver_latest_locations", "event_id"],
    ]) {
      assert.equal((await h.db.query(`SELECT 1 FROM ${table} WHERE ${key}=$1`, [eligible.eventId])).rowCount, 0);
    }
  } finally {
    await h.db.query("ALTER TABLE outbox_messages DROP CONSTRAINT test_reject_late_risk");
  }
  await persistGpsBatch([eligible], h.db);
  await persistGpsBatch([eligible, await point(shipment.id, driver.driverId, 700)], h.db);
  const alerts = await triggers(shipment.id);
  assert.equal(alerts.rowCount, 2);
  const nearId = alerts.rows.find(row => row.event_type === "NOTIFICATION_NEAR_DESTINATION")?.event_id;
  const lateId = alerts.rows.find(row => row.event_type === "NOTIFICATION_LATE_RISK")?.event_id;
  assert.ok(nearId && lateId);

  const delayed = await h.inTransit(customer, otherDriver, dispatcher);
  await persistGpsBatch([await point(delayed.id, otherDriver.driverId, 800)], h.db);
  const suppressedId = (await triggers(delayed.id)).rows[0]?.event_id;
  assert.ok(suppressedId);
  const delivered = await h.request("PATCH", `/api/v1/shipments/${delayed.id}/status`, otherDriver,
    { newStatus: "DELIVERED", expectedVersion: delayed.version });
  assert.equal(delivered.status, 200);
  await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [delayed.id, promise]);
  await persistGpsBatch([await point(delayed.id, otherDriver.driverId, 700)], h.db);
  assert.deepEqual((await triggers(delayed.id)).rows, [
    { event_type: "NOTIFICATION_NEAR_DESTINATION", event_id: suppressedId },
  ]);
  const after = await h.state(shipment.id);
  assert.deepEqual(after.shipment, promisedShipment);
  assert.deepEqual(after.events, before.events);

  const messages = await h.db.query(
    "SELECT payload FROM outbox_messages WHERE shipment_id=$1 AND event_type LIKE 'NOTIFICATION_%' ORDER BY event_type",
    [shipment.id],
  );
  assert.equal(messages.rowCount, 2);
  for (const { payload } of messages.rows) {
    assert.deepEqual(Object.keys(payload).sort(), ["data", "eventId", "eventType", "occurredAt", "schemaVersion", "shipmentId", "shipmentVersion"]);
    assert.deepEqual(payload.data, {});
  }

  // Use the normal Outbox publisher and both existing Notification consumption paths.
  const { Broker, publishBatch, NOTIFICATION_QUEUE } = require("../src/outbox-publisher") as typeof import("../src/outbox-publisher");
  const broker = new Broker(undefined, () => rabbitUrl);
  const delays = [100, 150, 200];
  const store = new NotificationStore(h.db, Buffer.alloc(32, 31));
  const handoffStore = new NotificationHandoffStore(h.db, Buffer.alloc(32, 32));
  const provider = new MockNotificationProvider();
  const retryingProvider = new MockNotificationProvider(["TRANSIENT_FAILURE", "SUCCESS"]);
  const handoff = new NotificationHandoffPublisher(handoffStore, () => broker.connect(), 1000, 50);
  const deps = {
    store, db: h.db, handoff, retryDelays: delays, findDelivery: (id: string) => store.findDelivery(id),
    provider: { send: (message: Parameters<MockNotificationProvider["send"]>[0]) =>
      (message.milestone === "NOTIFICATION_LATE_RISK" ? retryingProvider : provider).send(message) },
  };
  const workers = ([undefined, READY_QUEUE] as const).map(queue => new NotificationConsumer(
    deps, { enabled: true, environment: "test", queue, prefetch: 1, reconnectMs: 100 },
    () => new Broker(undefined, () => rabbitUrl),
  ));
  const delivery = async (eventId: string) => (await h.db.query<{ status: string; attempt_count: number; customer_id: string }>(
    "SELECT status, attempt_count, customer_id FROM notification_deliveries WHERE event_id=$1", [eventId],
  )).rows[0];
  try {
    const channel = await broker.connect();
    await assertNotificationTopology(channel, delays);
    for (const queue of [NOTIFICATION_QUEUE, READY_QUEUE, ...[1, 2, 3].map(slot => `logistics.notifications.retry.${slot}`)]) {
      if (etaBroker) {
        const state = await channel.checkQueue(queue);
        assert.equal(state.consumerCount + state.messageCount, 0, "ETA fixture requires idle queues");
      } else await channel.purgeQueue(queue);
    }
    for (const worker of workers) await worker.start();
    assert.equal(await publishBatch(h.db, channel, {
      batchSize: 20, maxRetries: 5, baseBackoffMs: 100, maxBackoffMs: 1000, pollIntervalMs: 100, publishTimeoutMs: 3000,
    }), 12);
    const deadline = Date.now() + 15_000;
    while ((await delivery(nearId))?.status !== "SENT" || (await delivery(lateId))?.status !== "SENT" ||
           (await delivery(suppressedId))?.status !== "SUPPRESSED") {
      assert.ok(Date.now() < deadline, "trigger delivery deadline");
      await delay(25);
    }
    assert.deepEqual(await delivery(nearId), { status: "SENT", attempt_count: 1, customer_id: customer.id });
    assert.deepEqual(await delivery(lateId), { status: "SENT", attempt_count: 2, customer_id: customer.id });
    assert.deepEqual(await delivery(suppressedId), { status: "SUPPRESSED", attempt_count: 0, customer_id: customer.id });
    const nearMessage = messages.rows.find(row => row.payload.eventId === nearId)!.payload;
    assert.deepEqual(await processNotification(nearMessage, deps), { action: "ACK", reason: "SENT" });
    assert.deepEqual(await processNotification({ ...nearMessage, eventId: randomUUID() }, deps),
      { action: "ACK", reason: "DUPLICATE_TRIGGER" });
    assert.deepEqual(provider.calls.filter(call => call.milestone === "NOTIFICATION_NEAR_DESTINATION").map(call => call.eventId), [nearId]);
    assert.deepEqual(retryingProvider.calls.map(call => call.eventId), [lateId, lateId]);
  } finally {
    try { await Promise.all(workers.map(worker => worker.stop())); }
    finally { await broker.close(); }
  }
  if (probe) {
    assert.equal(probe.calls, 0);
    t.diagnostic("GPS triggers and both notification consumers made zero inference requests");
  }
});
