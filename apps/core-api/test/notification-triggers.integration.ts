import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { PoolClient } from "pg";
import { NotificationHandoffPublisher } from "../src/notification-handoff-publisher";
import { NotificationHandoffStore } from "../src/notification-handoff-store";
import { MockNotificationProvider } from "../src/notification-provider";
import { NotificationStore } from "../src/notification-store";
import { assertNotificationTopology, READY_QUEUE } from "../src/notification-topology";
import { enqueueLateRisk, enqueueNearDestination } from "../src/notification-triggers";
import { NotificationConsumer, processNotification } from "../src/notification-worker";
import { createCoreHarness } from "./helpers/core-integration";

// This suite runs serially after the HTTP E2E suite in test:integration:notification.
const rabbitUrl = "amqp://notification_test:notification_test_local@127.0.0.1:55673/notification_http_e2e_test";

test("C2.2 trigger eligibility, durable deduplication and Notification delivery", { timeout: 60_000 }, async t => {
  const h = await createCoreHarness(t);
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

  const superseded = await seedPoint(shipment.id, driver.driverId, new Date(now.getTime() - 30_001), 700);
  const near = await seedPoint(shipment.id, driver.driverId, new Date(now.getTime() - 30_000), 800);
  assert.equal(await transaction(db => enqueueNearDestination(db, {
    ...superseded, evaluatedAt: new Date(now.getTime() - 1),
  })), null, "an otherwise fresh historical point is no longer canonical");
  const enqueueNear = (db: PoolClient) => enqueueNearDestination(db, { ...near, evaluatedAt: now });
  assert.ok(await transaction(enqueueNear, false), "a rollback must leave the milestone available");
  const nearResults = await Promise.all([transaction(enqueueNear), transaction(enqueueNear)]);
  const nearId = nearResults.find(value => value !== null);
  assert.ok(nearId);
  assert.equal(nearResults.filter(Boolean).length, 1);
  const next = await seedPoint(shipment.id, driver.driverId, now, 700);
  assert.equal(await transaction(db => enqueueNearDestination(db, { ...next, evaluatedAt: now })), null);

  const promise = new Date(now.getTime() + 60_000);
  const eta = new Date(promise.getTime() + 60_000);
  const risk = { shipmentId: shipment.id, shipmentVersion: shipment.version, evaluatedAt: now, estimatedDeliveryAt: eta };
  assert.equal(await transaction(db => enqueueLateRisk(db, risk)), null, "no customer promise");
  assert.deepEqual((await h.state(shipment.id)).shipment, before.shipment);
  await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [shipment.id, promise]);
  const promisedShipment = (await h.state(shipment.id)).shipment;
  assert.equal(await transaction(db => enqueueLateRisk(db, { ...risk, estimatedDeliveryAt: promise })), null);
  assert.equal(await transaction(db => enqueueLateRisk(db, { ...risk, shipmentVersion: shipment.version + 1 })), null);
  assert.equal(await transaction(db => enqueueLateRisk(db, { ...risk, evaluatedAt: eta, estimatedDeliveryAt: null })), null,
    "an overdue assessment with no ETA is ineligible");
  const lateId = await transaction(db => enqueueLateRisk(db, risk));
  assert.ok(lateId);
  assert.equal(await transaction(db => enqueueLateRisk(db, { ...risk, estimatedDeliveryAt: new Date(eta.getTime() + 1) })), null);

  const delayed = await h.inTransit(customer, otherDriver, dispatcher);
  const delayedPoint = await seedPoint(delayed.id, otherDriver.driverId, now, 800);
  const suppressedId = await transaction(db => enqueueNearDestination(db, { ...delayedPoint, evaluatedAt: now }));
  assert.ok(suppressedId);
  const delivered = await h.request("PATCH", `/api/v1/shipments/${delayed.id}/status`, otherDriver,
    { newStatus: "DELIVERED", expectedVersion: delayed.version });
  assert.equal(delivered.status, 200);
  assert.equal(await transaction(db => enqueueNearDestination(db, { ...delayedPoint, evaluatedAt: now })), null);
  await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [delayed.id, promise]);
  assert.equal(await transaction(db => enqueueLateRisk(db, {
    ...risk, shipmentId: delayed.id, shipmentVersion: delivered.body.version,
  })), null, "a terminal shipment cannot trigger a late-risk notification");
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
      await channel.purgeQueue(queue);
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
});
