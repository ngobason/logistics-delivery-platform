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
  await t.test("driver roster counts all active drivers and keeps assignment authorization separate", async () => {
    const rosterAdmin = await h.actor("ADMIN");
    const rosterDispatcher = await h.actor("DISPATCHER");
    const available = await h.driver(), inactive = await h.driver();
    await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [inactive.id]);
    await h.db.query("UPDATE drivers SET license_plate='ROSTER-001', vehicle_type='VAN' WHERE id=$1", [otherDriver.driverId]);
    type Roster = { total: number; rosterTotal: number; availabilityCounts: Record<string, number>;
      data: { driverId: string; availabilityStatus: string; activeAssignmentCount: number;
        latestAssignment: { id: string; currentStatus: string } | null }[] };
    for (const actor of [rosterDispatcher, rosterAdmin]) {
      const all = await h.request<Roster>("GET", "/api/v1/drivers", actor);
      assert.equal(all.status, 200);
      assert.equal(all.body.rosterTotal, 3);
      assert.equal(all.body.total, 3);
      assert.deepEqual(all.body.availabilityCounts, { AVAILABLE: 1, BUSY: 1, OFFLINE: 1 });
      const work = all.body.data.find(row => row.driverId === driver.driverId)!;
      assert.equal(work.availabilityStatus, "BUSY");
      assert.equal(work.activeAssignmentCount, 1);
      assert.equal(work.latestAssignment?.id, active.id);
      assert.equal(work.latestAssignment?.currentStatus, "IN_TRANSIT");
    }
    const query = "/api/v1/drivers?q=roster-001&vehicleType=VAN&availability=OFFLINE&limit=1";
    const found = await h.request<Roster>("GET", query, rosterAdmin);
    assert.equal(found.body.rosterTotal, 3);
    assert.equal(found.body.total, 1);
    assert.equal(found.body.data[0].driverId, otherDriver.driverId);
    const empty = await h.request<Roster>("GET", query + "&offset=1", rosterDispatcher);
    assert.equal(empty.body.total, 1);
    assert.deepEqual(empty.body.data, []);
    expectError(await h.request("GET", "/api/v1/drivers", null), 401, "UNAUTHORIZED");
    for (const actor of [customer, driver]) expectError(await h.request("GET", "/api/v1/drivers", actor), 403, "FORBIDDEN");
    const picker = await h.request<Roster>("GET", "/api/v1/drivers/available", rosterAdmin);
    assert.deepEqual(picker.body.data.map(row => row.driverId), [available.driverId]);
    const unassigned = await h.createShipment(customer);
    const path = `/api/v1/shipments/${unassigned.id}/assignment`;
    expectError(await h.request("PATCH", path, rosterAdmin, { driverId: available.driverId, expectedVersion: unassigned.version }), 403, "FORBIDDEN");
    expectError(await h.request("PATCH", path, rosterDispatcher, { driverId: otherDriver.driverId, expectedVersion: unassigned.version }), 409, "DRIVER_UNAVAILABLE");
  });
});
