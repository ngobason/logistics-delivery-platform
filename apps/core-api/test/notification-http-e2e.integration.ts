import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createCoreHarness } from "./helpers/core-integration";
import { etaBroker, monitorInference } from "./helpers/eta-shadow-probe";
import { NotificationStore } from "../src/notification-store";
import { NotificationHandoffStore } from "../src/notification-handoff-store";
import { NotificationHandoffPublisher } from "../src/notification-handoff-publisher";
import { NotificationConsumer } from "../src/notification-worker";
import { MockNotificationProvider } from "../src/notification-provider";
import { assertNotificationTopology, READY_QUEUE, DEAD_QUEUE } from "../src/notification-topology";

const rabbitUrl = etaBroker ??
  "amqp://notification_test:notification_test_local@127.0.0.1:55673/notification_http_e2e_test";

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 15000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, "HTTP Notification E2E timeout");
    await delay(25);
  }
}

test("C2.1g HTTP -> Outbox -> RabbitMQ -> Notification -> Provider", {
  timeout: 60000,
}, async (t) => {
  const probe = etaBroker && await monitorInference(t);
  const h = await createCoreHarness(t);

  // Apply Notification migrations to the isolated E2E database.
for (const name of [
  "003_notification_delivery.sql",
  "004_notification_handoff.sql",
]) {
  const sql = await readFile(
    resolve(__dirname, "../../../database/migrations", name),
    "utf8"
  );

  await h.db.query(sql);
}

  // Import after harness configures the isolated PostgreSQL.
  const { Broker, publishBatch, NOTIFICATION_QUEUE } =
    require("../src/outbox-publisher") as
      typeof import("../src/outbox-publisher");

  const broker = new Broker(undefined, () => rabbitUrl);

  try {
    const channel = await broker.connect();
    const delays = [100, 150, 200];

    await assertNotificationTopology(channel, delays);

    // Only purge queues in our dedicated E2E virtual host.
    for (const queue of [
      NOTIFICATION_QUEUE,
      READY_QUEUE,
      DEAD_QUEUE,
      ...[1, 2, 3].map(i => `logistics.notifications.retry.${i}`),
    ]) {
      if (etaBroker) {
        const state = await channel.checkQueue(queue);
        assert.equal(state.consumerCount + state.messageCount, 0, "ETA fixture requires idle queues");
      } else await channel.purgeQueue(queue);
    }

    const store = new NotificationStore(h.db, Buffer.alloc(32, 11));
    const handoffStore = new NotificationHandoffStore(
      h.db, Buffer.alloc(32, 12)
    );
    const handoff = new NotificationHandoffPublisher(
      handoffStore, async () => channel, 1000, 50
    );

    const provider = new MockNotificationProvider();

    const worker = new NotificationConsumer(
      {
        store,
        db: h.db,
        provider,
        handoff,
        retryDelays: delays,
        findDelivery: id => store.findDelivery(id),
      },
      {
        enabled: true,
        environment: "test",
        prefetch: 1,
        reconnectMs: 100,
      },
      () => new Broker(undefined, () => rabbitUrl)
    );

    try {
      // Execute real Core HTTP business operations.
      const customer = await h.actor("CUSTOMER");
      const dispatcher = await h.actor("DISPATCHER");
      const driver = await h.driver();

      const created = await h.createShipment(customer);
      const shipment = await h.assign(created, driver, dispatcher);

      const eventResult = await h.db.query(
        `SELECT payload->>'eventId' AS event_id
         FROM outbox_messages
         WHERE shipment_id = $1
           AND event_type = 'DRIVER_ASSIGNED'`,
        [shipment.id]
      );

      assert.equal(eventResult.rowCount, 1);
      const eventId: string = eventResult.rows[0].event_id;

      // Start the real consumer.
      await worker.start();

      // Publish committed business events through the real Outbox.
      const processed = await publishBatch(h.db, channel, {
        batchSize: 10,
        maxRetries: 5,
        baseBackoffMs: 100,
        maxBackoffMs: 1000,
        pollIntervalMs: 100,
        publishTimeoutMs: 3000,
      });

      assert.ok(processed >= 1);

      // Verify the notification was durably recorded as SENT.
      await until(async () => {
        const result = await h.db.query(
          `SELECT status FROM notification_deliveries
           WHERE event_id = $1`,
          [eventId]
        );
        return result.rows[0]?.status === "SENT";
      });

      const outbox = await h.db.query(
        `SELECT status FROM outbox_messages
         WHERE payload->>'eventId' = $1`,
        [eventId]
      );

      assert.equal(outbox.rows[0]?.status, "PUBLISHED");
      assert.equal(provider.calls.length, 1);

      await until(async () =>
        (await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount === 0
      );


      // Simulate RabbitMQ redelivery of the same business event.
      // Stop the consumer so that the duplicate can be observed.
      await worker.stop();

      const original = await h.db.query(
        `SELECT routing_key, payload
         FROM outbox_messages
         WHERE payload->>'eventId' = $1`,
        [eventId]
      );

      assert.equal(original.rowCount, 1);

      await new Promise<void>((resolve, reject) => {
        channel.publish(
          "logistics.events",
          original.rows[0].routing_key,
          Buffer.from(JSON.stringify(original.rows[0].payload)),
          { persistent: true, messageId: eventId },
          error => error ? reject(error) : resolve()
        );
      });

      assert.equal(
        (await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount,
        1
      );

      // The same event must not produce another Provider call.
      await worker.start();

      await until(async () =>
        (await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount === 0
      );

      assert.equal(provider.calls.length, 1);

      console.log("Duplicate redelivery PASS: Provider still called once");


      // Simulate Notification Consumer downtime.
      await worker.stop();

      const callsBeforeRecovery = provider.calls.length;

      // Use another driver because the previous driver is BUSY.
      const recoveryDriver = await h.driver();
      const recoveryCreated = await h.createShipment(customer);
      const recoveryShipment = await h.assign(
        recoveryCreated, recoveryDriver, dispatcher
      );

      const recoveryEvent = await h.db.query(
        `SELECT payload->>'eventId' AS event_id
         FROM outbox_messages
         WHERE shipment_id = $1
           AND event_type = 'DRIVER_ASSIGNED'`,
        [recoveryShipment.id]
      );

      assert.equal(recoveryEvent.rowCount, 1);
      const recoveryEventId = recoveryEvent.rows[0].event_id;

      // Publisher continues while the Consumer is stopped.
      const publishedDuringDowntime = await publishBatch(
        h.db,
        channel,
        {
          batchSize: 10,
          maxRetries: 5,
          baseBackoffMs: 100,
          maxBackoffMs: 1000,
          pollIntervalMs: 100,
          publishTimeoutMs: 3000,
        }
      );

      assert.ok(publishedDuringDowntime >= 2);
      assert.equal(provider.calls.length, callsBeforeRecovery);

      // Messages remain in RabbitMQ.
      const queued = await channel.checkQueue(NOTIFICATION_QUEUE);
      assert.ok(queued.messageCount >= 1);

      // Restart the Consumer and verify recovery.
      await worker.start();

      await until(async () => {
        const result = await h.db.query(
          `SELECT status
           FROM notification_deliveries
           WHERE event_id = $1`,
          [recoveryEventId]
        );
        return result.rows[0]?.status === "SENT";
      });

      await until(async () =>
        (await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount === 0
      );

      assert.equal(provider.calls.length, callsBeforeRecovery + 1);

      const recoveryOutbox = await h.db.query(
        `SELECT status
         FROM outbox_messages
         WHERE payload->>'eventId' = $1`,
        [recoveryEventId]
      );

      assert.equal(recoveryOutbox.rows[0]?.status, "PUBLISHED");

      console.log("Consumer recovery PASS: queued event delivered after restart");
      console.log("Total Mock Provider calls:", provider.calls.length);


      // C2.1g.3b.2 - Outbox Publisher failure/recovery.
      const callsBeforeFailure = provider.calls.length;

      const publisherConfig = {
        batchSize: 10,
        maxRetries: 5,
        baseBackoffMs: 100,
        maxBackoffMs: 1000,
        pollIntervalMs: 100,
        publishTimeoutMs: 3000,
      };

      // Publish SHIPMENT_CREATED first (Notification policy skips it).
      const failureCreated = await h.createShipment(customer);
      await publishBatch(h.db, channel, publisherConfig);

      await until(async () =>
        (await channel.checkQueue(NOTIFICATION_QUEUE)).messageCount === 0
      );

      assert.equal(provider.calls.length, callsBeforeFailure);

      // Produce a new DRIVER_ASSIGNED event via real HTTP.
      const failureDriver = await h.driver();
      const failureShipment = await h.assign(
        failureCreated, failureDriver, dispatcher
      );

      const failureEvent = await h.db.query(
        `SELECT payload->>'eventId' AS event_id
         FROM outbox_messages
         WHERE shipment_id = $1 AND event_type = 'DRIVER_ASSIGNED'`,
        [failureShipment.id]
      );

      assert.equal(failureEvent.rowCount, 1);
      const failureEventId = failureEvent.rows[0].event_id;

      // Simulate a publisher losing its RabbitMQ channel.
      // Keep the existing Consumer and its connection running.
      const failingBroker = new Broker(undefined, () => rabbitUrl);

      try {
        const closedChannel = await failingBroker.connect();
        await failingBroker.disconnect();

        await assert.rejects(
          publishBatch(h.db, closedChannel, publisherConfig),
          /RabbitMQ publish failed|channel closed/i
        );

        // Failed publish must retain the business event.
        const pending = await h.db.query(
          `SELECT status, retry_count, next_attempt_at
           FROM outbox_messages
           WHERE payload->>'eventId' = $1`,
          [failureEventId]
        );

        assert.equal(pending.rows[0]?.status, "PENDING");
        assert.equal(Number(pending.rows[0]?.retry_count), 1);
        assert.ok(pending.rows[0]?.next_attempt_at);
        assert.equal(provider.calls.length, callsBeforeFailure);

        // Wait for the configured 100 ms backoff.
        await delay(200);

        // Reconnect Publisher and process the pending event.
        const recoveredChannel = await failingBroker.connect();
        const recovered = await publishBatch(
          h.db, recoveredChannel, publisherConfig
        );

        assert.ok(recovered >= 1);

        await until(async () => {
          const result = await h.db.query(
            `SELECT status FROM notification_deliveries
             WHERE event_id = $1`,
            [failureEventId]
          );
          return result.rows[0]?.status === "SENT";
        });

        const published = await h.db.query(
          `SELECT status FROM outbox_messages
           WHERE payload->>'eventId' = $1`,
          [failureEventId]
        );

        assert.equal(published.rows[0]?.status, "PUBLISHED");
        assert.equal(provider.calls.length, callsBeforeFailure + 1);

        console.log(
          "Publisher recovery PASS: PENDING -> retry -> PUBLISHED -> SENT"
        );
        console.log(
          "Total Mock Provider calls:", provider.calls.length
        );
      } finally {
        await failingBroker.close();
      }

      console.log("E2E PASS: HTTP -> Outbox -> RabbitMQ -> SENT");
      console.log("Mock Provider calls:", provider.calls.length);
    } finally {
      await worker.stop();
      await handoff.stop();
    }
  } finally {
    await broker.close();
  }
  if (probe) {
    assert.equal(probe.calls, 0);
    t.diagnostic("Outbox and notification inference requests = 0");
  }
});
