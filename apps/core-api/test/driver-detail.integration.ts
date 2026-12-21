import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createCoreHarness, expectError } from "./helpers/core-integration";

test("read-only driver operational detail", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  const dispatcher = await h.actor("DISPATCHER"), admin = await h.actor("ADMIN"), customer = await h.actor("CUSTOMER");
  const driver = await h.driver(), otherDriver = await h.driver("OFFLINE");
  const active = await h.createShipment(customer), delivered = await h.createShipment(customer), failed = await h.createShipment(customer);
  await h.db.query("UPDATE shipments SET driver_id=$1, current_status='IN_TRANSIT' WHERE id=$2", [driver.driverId, active.id]);
  await h.db.query("UPDATE shipments SET driver_id=$1, current_status='DELIVERED', delivered_at=now() WHERE id=$2", [driver.driverId, delivered.id]);
  await h.db.query("UPDATE shipments SET driver_id=$1, current_status='FAILED_DELIVERY' WHERE id=$2", [driver.driverId, failed.id]);
  await h.db.query("UPDATE drivers SET availability_status='BUSY' WHERE id=$1", [driver.driverId]);
  const before = await h.counts();
  const path = `/api/v1/drivers/${driver.driverId}`;
  await t.test("dispatcher and admin see a snapshot of real work, without private account fields or writes", async () => {
    for (const actor of [dispatcher, admin]) {
      const response = await h.request<Record<string, any>>("GET", path, actor);
      assert.equal(response.status, 200);
      assert.equal(response.body.driverId, driver.driverId);
      assert.equal(response.body.availabilityStatus, "BUSY");
      assert.deepEqual(response.body.shipmentCounts, { total: 3, active: 1, delivered: 1, failedDelivery: 1 });
      assert.equal(response.body.activeShipments.length, 1);
      assert.equal(response.body.activeShipments[0].id, active.id);
      assert.deepEqual(Object.keys(response.body).sort(), ["driverId", "fullName", "vehicleType", "licensePlate", "availabilityStatus", "updatedAt", "shipmentCounts", "activeShipments"].sort());
      assert.deepEqual(Object.keys(response.body.activeShipments[0]).sort(), ["id", "trackingCode", "currentStatus", "pickupAddress", "dropoffAddress", "createdAt"].sort());
    }
    const empty = await h.request<Record<string, any>>("GET", `/api/v1/drivers/${otherDriver.driverId}`, dispatcher);
    assert.equal(empty.body.availabilityStatus, "OFFLINE");
    assert.deepEqual(empty.body.activeShipments, []);
    assert.deepEqual(empty.body.shipmentCounts, { total: 0, active: 0, delivered: 0, failedDelivery: 0 });
    assert.deepEqual(await h.counts(), before);
  });
  await t.test("auth, role, target activity and role are checked on each request", async () => {
    expectError(await h.request("GET", path, null), 401, "UNAUTHORIZED");
    for (const actor of [customer, driver]) expectError(await h.request("GET", path, actor), 403, "FORBIDDEN");
    expectError(await h.request("GET", "/api/v1/drivers/invalid", dispatcher), 400, "INVALID_REQUEST");
    expectError(await h.request("GET", `/api/v1/drivers/${randomUUID()}`, dispatcher), 404, "NOT_FOUND");
    await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [driver.id]);
    expectError(await h.request("GET", path, dispatcher), 404, "NOT_FOUND");
    await h.db.query("UPDATE users SET is_active=TRUE, role='CUSTOMER' WHERE id=$1", [driver.id]);
    expectError(await h.request("GET", path, dispatcher), 404, "NOT_FOUND");
    await h.db.query("UPDATE users SET role='DRIVER' WHERE id=$1", [driver.id]);
    await h.db.query("UPDATE users SET role='CUSTOMER' WHERE id=$1", [dispatcher.id]);
    expectError(await h.request("GET", path, dispatcher), 403, "FORBIDDEN");
    await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [admin.id]);
    expectError(await h.request("GET", path, admin), 401, "UNAUTHORIZED");
    assert.deepEqual(await h.counts(), before);
  });
});
