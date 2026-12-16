import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { Broker as BrokerType } from "../src/outbox-publisher";
import { NotificationStore, NotificationStoreError } from "../src/notification-store";
import { NotificationConsumer, type ConsumerDependencies } from "../src/notification-worker";
import { MockNotificationProvider } from "../src/notification-provider";
import { createCoreHarness } from "./helpers/core-integration";

// Dedicated disposable RabbitMQ only; never read application RABBITMQ_URL/.env.
const url = "amqp://notification_test:notification_test_local@127.0.0.1:55673/notification_test";
async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 8000;
  while (!(await predicate())) { assert.ok(Date.now() < deadline, "notification integration deadline"); await delay(10); }
}
test("Notification Consumer: real PostgreSQL and RabbitMQ, no retry/DLQ topology", { timeout: 90_000 }, async t => {
  const h = await createCoreHarness(t);
  const { Broker, EXCHANGE_NAME, NOTIFICATION_QUEUE } = require("../src/outbox-publisher") as typeof import("../src/outbox-publisher");
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/003_notification_delivery.sql"), "utf8"));
  const customer = await h.actor("CUSTOMER");
  const shipment = await h.createShipment(customer);
  const store = new NotificationStore(h.db, Buffer.alloc(32, 9));
  const broker = new Broker(undefined, () => url);
  t.after(() => broker.close());
  const channel = await broker.connect();
  async function publish(input: unknown) {
    await new Promise<void>((resolve, reject) => channel.publish(EXCHANGE_NAME, "shipment.assigned",
      Buffer.from(typeof input === "string" ? input : JSON.stringify(input)), { persistent: true }, err => err ? reject(err) : resolve()));
  }
  function event() {
    return { eventId: randomUUID(), eventType: "DRIVER_ASSIGNED", schemaVersion: 1, shipmentId: shipment.id,
      shipmentVersion: 1, occurredAt: "2026-10-22T10:00:00Z", data: { driverId: randomUUID(), previousStatus: "CREATED", newStatus: "ASSIGNED" } };
  }
  function worker(provider: MockNotificationProvider, override: Partial<ConsumerDependencies["store"]> = {}) {
    const adapter: ConsumerDependencies["store"] = {
      createOrFind: input => store.createOrFind(input), claim: id => store.claim(id),
      markCallStarted: (id, token) => store.markCallStarted(id, token), heartbeat: (id, token) => store.heartbeat(id, token),
      recoverExpired: () => store.recoverExpired(), saveOutcome: (id, token, outcome, wait) => store.saveOutcome(id, token, outcome, wait), ...override,
    };
    const brokers: BrokerType[] = [];
    const consumer = new NotificationConsumer({ store: adapter, db: h.db, provider },
      { enabled: true, environment: "test", prefetch: 1, reconnectMs: 100 }, () => {
        const b = new Broker(undefined, () => url); brokers.push(b); return b;
      });
    t.after(() => consumer.stop());
    return { consumer, brokers };
  }
  async function deliveryStatus(eventId: string) {
    return (await h.db.query("SELECT status FROM notification_deliveries WHERE event_id=$1", [eventId])).rows[0]?.status;
  }

  await t.test("SKIP and committed SENT ACK; duplicate and restart do not send again", async () => {
    await channel.purgeQueue(NOTIFICATION_QUEUE);
    const provider = new MockNotificationProvider(); const w = worker(provider);
    await w.consumer.start();
    const input = event();
    await publish({ ...input, eventType: "SHIPMENT_CREATED", data: { trackingCode: "TEST", customerId: customer.id, status: "CREATED" } });
    await publish(input); await until(async () => await deliveryStatus(input.eventId) === "SENT");
    await w.consumer.stop(); assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount, 0);
    await publish(input); await w.consumer.start();
    await until(async () => (await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount === 0);
    await w.consumer.stop(); assert.equal(provider.calls.length, 1);
    assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount, 0);
  });

  await t.test("concurrent consumers share durable claim and only one calls provider", async () => {
    await channel.purgeQueue(NOTIFICATION_QUEUE);
    const provider = new MockNotificationProvider(); const a = worker(provider), b = worker(provider);
    await Promise.all([a.consumer.start(), b.consumer.start()]);
    const input = event(); await publish(input); await publish(input);
    await until(async () => await deliveryStatus(input.eventId) === "SENT");
    await Promise.all([a.consumer.stop(), b.consumer.stop()]);
    assert.equal(provider.calls.length, 1);
    const drain = worker(provider); await drain.consumer.start();
    await until(async () => (await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount === 0);
    await drain.consumer.stop(); assert.equal(provider.calls.length, 1);
  });

  for (const kind of ["INVALID", "RECIPIENT_ERROR", "TRANSIENT_FAILURE", "PERMANENT_FAILURE", "TIMEOUT"] as const) {
    await t.test(`${kind} pauses without ACK; stop exposes the retained message for redelivery`, async () => {
      await channel.purgeQueue(NOTIFICATION_QUEUE);
      const provider = new MockNotificationProvider([kind === "INVALID" || kind === "RECIPIENT_ERROR" ? "SUCCESS" : kind]);
      const w = worker(provider); const input = event();
      if (kind === "RECIPIENT_ERROR") await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [customer.id]);
      try {
        await w.consumer.start(); await publish(kind === "INVALID" ? "{" : input);
        await until(() => w.consumer.state === "PAUSED");
        await w.consumer.stop();
        assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount, 1);
        assert.equal(provider.calls.length, kind === "INVALID" || kind === "RECIPIENT_ERROR" ? 0 : 1);
        if (kind === "TIMEOUT") assert.equal(await deliveryStatus(input.eventId), "UNKNOWN");
      } finally { await w.consumer.stop(); await h.db.query("UPDATE users SET is_active=TRUE WHERE id=$1", [customer.id]); }
    });
  }

  await t.test("DB failure after provider call retains message; lease recovery prevents another send", async () => {
    await channel.purgeQueue(NOTIFICATION_QUEUE);
    const provider = new MockNotificationProvider();
    const w = worker(provider, { saveOutcome: async () => { throw new NotificationStoreError("STORE_UNAVAILABLE"); } });
    const input = event(); await w.consumer.start(); await publish(input);
    await until(() => w.consumer.state === "PAUSED"); await w.consumer.stop();
    assert.equal(provider.calls.length, 1); assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount, 1);
    await h.db.query("UPDATE notification_deliveries SET lease_until=clock_timestamp()-interval '1 second' WHERE event_id=$1", [input.eventId]);
    const restarted = worker(provider); await restarted.consumer.start();
    await until(() => restarted.consumer.state === "PAUSED"); await restarted.consumer.stop();
    assert.equal(await deliveryStatus(input.eventId), "UNKNOWN"); assert.equal(provider.calls.length, 1);
    assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount, 1);
  });

  await t.test("real connection close reconnects and graceful shutdown cancels consumption", async () => {
    await channel.purgeQueue(NOTIFICATION_QUEUE);
    const provider = new MockNotificationProvider(); const w = worker(provider);
    await w.consumer.start(); await w.brokers[0].disconnect();
    await until(() => w.brokers.length >= 2 && w.consumer.state === "RUNNING");
    const input = event(); await publish(input); await until(async () => await deliveryStatus(input.eventId) === "SENT");
    await w.consumer.stop(); assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).consumerCount, 0);
    assert.equal((await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount, 0);
  });
});
