import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { prepareNotification } from "../src/notification-composer";
import { MockNotificationProvider, type MockOutcome } from "../src/notification-provider";
import { createCoreHarness } from "./helpers/core-integration";
import { ensureGpsSchema, seedDeliveryGps } from "./helpers/delivery-gps-fixture";

// PostgreSQL/PostGIS + real Core HTTP and committed Outbox; no broker/consumer.
test("UC08 recipient/composer/provider PostgreSQL integration", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  await ensureGpsSchema(h.db);
  const customer = await h.actor("CUSTOMER");
  const other = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const driver = await h.driver();
  let shipment = await h.assign(await h.createShipment(customer), driver, dispatcher);
  async function latestEvent(shipmentId: string) {
    const result = await h.db.query(
      `SELECT payload FROM outbox_messages WHERE shipment_id=$1
       ORDER BY (payload->>'shipmentVersion')::int DESC LIMIT 1`, [shipmentId],
    );
    assert.equal(result.rowCount, 1);
    return result.rows[0].payload;
  }
  const assigned = await latestEvent(shipment.id);

  await t.test("actual Customer is selected despite actor/driver/extra recipient claims", async () => {
    const event = { ...assigned, customerId: other.id, email: "other@example.invalid",
      data: { ...assigned.data, customerId: other.id, recipientPhone: "0000000000" } };
    const result = await prepareNotification(event, h.db);
    assert.ok("status" in result && result.status === "READY");
    assert.equal(result.notification.recipient.customerId, customer.id);
    assert.equal(result.notification.recipient.email, `${customer.id}@core.test.invalid`);
    assert.notEqual(result.notification.recipient.customerId, dispatcher.id);
    assert.notEqual(result.notification.recipient.customerId, driver.id);
    const provider = new MockNotificationProvider();
    assert.equal((await provider.send(result.notification)).status, "SUCCESS");
    assert.equal(provider.calls.length, 1);
  });

  await t.test("missing shipment and inactive/wrong-role/malformed-contact Customer do not prepare a send", async () => {
    assert.deepEqual(await prepareNotification({ ...assigned, shipmentId: randomUUID() }, h.db),
      { status: "RECIPIENT_ERROR", code: "SHIPMENT_NOT_FOUND" });
    for (const [column, value, code] of [
      ["is_active", false, "CUSTOMER_INACTIVE"],
      ["role", "DRIVER", "INVALID_CUSTOMER"],
      ["email", "not-an-email", "INVALID_CONTACT"],
    ] as const) {
      // Column names are hard-coded test cases, never message data.
      await h.db.query(`UPDATE users SET ${column}=$1 WHERE id=$2`, [value, customer.id]);
      try {
        assert.deepEqual(await prepareNotification(assigned, h.db), { status: "RECIPIENT_ERROR", code });
      } finally {
        await h.db.query("UPDATE users SET is_active=TRUE, role='CUSTOMER', email=$1 WHERE id=$2",
          [`${customer.id}@core.test.invalid`, customer.id]);
      }
    }
  });

  await t.test("provider failures/timeouts never change committed shipment, history or Outbox", async () => {
    const before = await h.state(shipment.id);
    for (const outcome of ["TRANSIENT_FAILURE", "PERMANENT_FAILURE", "TIMEOUT"] satisfies MockOutcome[]) {
      const result = await prepareNotification(assigned, h.db);
      assert.ok("status" in result && result.status === "READY");
      const provider = new MockNotificationProvider([outcome]);
      const sent = await provider.send(result.notification);
      assert.equal(sent.status, outcome === "TIMEOUT" ? "UNKNOWN" : outcome);
      assert.equal(provider.calls.length, 1);
      assert.deepEqual(await h.state(shipment.id), before);
    }
  });

  await t.test("status templates use actual committed status events and preserve Customer association", async () => {
    for (const newStatus of ["PICKED_UP", "IN_TRANSIT", "DELIVERED"]) {
      if (newStatus === "DELIVERED") await seedDeliveryGps(h.db, shipment.id, driver.driverId);
      const response = await h.request("PATCH", `/api/v1/shipments/${shipment.id}/status`, driver,
        { newStatus, expectedVersion: shipment.version });
      assert.equal(response.status, 200);
      shipment = response.body;
      const result = await prepareNotification(await latestEvent(shipment.id), h.db);
      if (newStatus === "IN_TRANSIT") {
        assert.ok("action" in result && result.action === "SKIP");
      } else {
        assert.ok("status" in result && result.status === "READY");
        assert.equal(result.notification.milestone, newStatus);
        assert.equal(result.notification.recipient.customerId, customer.id);
      }
    }
  });

  await t.test("failed-delivery event uses generic failure content without forwarding private free text", async () => {
    const failedDriver = await h.driver();
    const inTransit = await h.inTransit(customer, failedDriver, dispatcher);
    const response = await h.request("PATCH", `/api/v1/shipments/${inTransit.id}/status`, failedDriver,
      { newStatus: "FAILED_DELIVERY", expectedVersion: inTransit.version, reason: "synthetic-private-reason" });
    assert.equal(response.status, 200);
    const result = await prepareNotification(await latestEvent(inTransit.id), h.db);
    assert.ok("status" in result && result.status === "READY");
    assert.equal(result.notification.milestone, "FAILED_DELIVERY");
    assert.ok(!result.notification.text.includes("synthetic-private-reason"));
    assert.equal(result.notification.recipient.customerId, customer.id);
  });
});
