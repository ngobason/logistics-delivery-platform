import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createCoreHarness, expectError, type ShipmentPage } from "./helpers/core-integration";

test("authorized server-side list search", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));
  const dispatcher = await h.actor("DISPATCHER"), admin = await h.actor("ADMIN");
  const customer = await h.actor("CUSTOMER"), other = await h.actor("CUSTOMER");
  const driver = await h.driver(), offline = await h.driver("OFFLINE");
  await h.db.query("UPDATE users SET full_name='Đặng Thị Ánh' WHERE id=ANY($1::uuid[])", [[driver.id, offline.id]]);
  await h.db.query("UPDATE drivers SET license_plate='DEMO-991', vehicle_type='MOTORBIKE' WHERE id=$1", [driver.driverId]);
  const own = await h.createShipment(customer, { recipientName: "Đặng Thị Ánh", recipientPhone: "0000991" });
  const hidden = await h.createShipment(other, { recipientName: "Đặng Thị Ánh" });
  const before = await h.counts();
  await t.test("driver names and license plates search the full eligible set before pagination", async () => {
    for (const q of ["dang thi anh", "ĐẶNG", "DEMO-991"]) {
      const result = await h.request<{ data: { driverId: string }[]; total: number }>("GET", `/api/v1/drivers/available?q=${encodeURIComponent(q)}&limit=1&offset=0`, dispatcher);
      assert.equal(result.status, 200); assert.equal(result.body.total, 1); assert.equal(result.body.data[0]?.driverId, driver.driverId);
    }
    const page = await h.request<{ data: unknown[]; total: number }>("GET", "/api/v1/drivers/available?q=dang&limit=1&offset=1", admin);
    assert.equal(page.body.total, 1); assert.deepEqual(page.body.data, []);
    const mismatch = await h.request<{ total: number }>("GET", "/api/v1/drivers/available?q=dang&vehicleType=VAN", dispatcher);
    assert.equal(mismatch.body.total, 0);
    for (const actor of [customer, driver]) expectError(await h.request("GET", "/api/v1/drivers/available?q=dang", actor), 403, "FORBIDDEN");
  });
  await t.test("shipment matches and totals remain scoped to the current actor", async () => {
    const request = (actor: typeof customer, q: string) => h.request<ShipmentPage>("GET", `/api/v1/shipments?q=${encodeURIComponent(q)}&limit=1&offset=0`, actor);
    const ownPage = await request(customer, "dang thi anh");
    assert.equal(ownPage.status, 200); assert.equal(ownPage.body.total, 1); assert.equal(ownPage.body.data[0]?.id, own.id);
    assert.equal((await request(customer, hidden.trackingCode)).body.total, 0);
    assert.equal((await request(customer, "0000991")).body.total, 1);
    assert.equal((await request(dispatcher, "DẶNG")).body.total, 2);
    assert.equal((await request(driver, "dang")).body.total, 0);
    const page = await h.request<ShipmentPage>("GET", "/api/v1/shipments?q=dang&status=DELIVERED", admin);
    assert.equal(page.body.total, 0);
  });
  await t.test("wildcards are literal and invalid search parameters fail without writes", async () => {
    for (const path of ["/api/v1/drivers/available", "/api/v1/shipments"]) {
      for (const query of ["q=a&q=b", "q[x]=a", `q=${"x".repeat(101)}`, "q=%00"]) {
        expectError(await h.request("GET", `${path}?${query}`, dispatcher), 400, "INVALID_REQUEST");
      }
      for (const q of ["%", "_", "' OR 1=1 --"]) {
        const result = await h.request<{ total: number }>("GET", `${path}?q=${encodeURIComponent(q)}`, dispatcher);
        assert.equal(result.status, 200); assert.equal(result.body.total, 0);
      }
    }
    for (const query of ["vehicleType=", "vehicleType=VAN&vehicleType=TRUCK", "vehicleType=%00", `vehicleType=${"x".repeat(51)}`])
      expectError(await h.request("GET", `/api/v1/drivers/available?${query}`, dispatcher), 400, "INVALID_REQUEST");
    assert.deepEqual(await h.counts(), before);
  });
  await t.test("a fleet of 2000 is filtered on the server and only the requested page is returned", async () => {
    await h.db.query(`WITH candidates AS (
      SELECT gen_random_uuid() id, n FROM generate_series(1, 2000) n
    ), inserted AS (
      INSERT INTO users(id, full_name, email, role, is_active)
      SELECT id, 'Fleet Driver ' || n, 'fleet-' || n || '@search.test.invalid', 'DRIVER', TRUE FROM candidates
      RETURNING id, email
    ) INSERT INTO drivers(user_id, vehicle_type, license_plate, availability_status)
      SELECT id, 'MOTORBIKE', 'FLEET-' || split_part(split_part(email, '@', 1), '-', 2), 'AVAILABLE' FROM inserted`);
    const all = await h.request<{ total: number; data: unknown[] }>("GET", "/api/v1/drivers/available?limit=10&offset=0", dispatcher);
    assert.equal(all.body.total, 2001); assert.equal(all.body.data.length, 10);
    const filtered = await h.request<{ total: number; data: { licensePlate: string }[] }>("GET", "/api/v1/drivers/available?q=FLEET-2000&limit=10&offset=0", dispatcher);
    assert.equal(filtered.body.total, 1); assert.equal(filtered.body.data[0]?.licensePlate, "FLEET-2000");
    assert.deepEqual(await h.counts(), before);
  });

  await t.test("opt-in business ordering uses status events before taking a page", async () => {
    await h.db.query("UPDATE shipments SET created_at=CASE WHEN id=$1 THEN now()-interval '1 day' ELSE now() END", [own.id]);
    await h.db.query("UPDATE shipment_events SET occurred_at=CASE WHEN shipment_id=$1 THEN now()-interval '1 day' ELSE now() END", [own.id]);
    await h.assign(own, driver, dispatcher);
    await h.db.query(
      `INSERT INTO shipment_events (shipment_id, idempotency_key, event_type, occurred_at)
       VALUES ($1, 'fixture-eta-ordering', 'SHIPMENT_ETA_UPDATED', now()+interval '1 day')`, [hidden.id]);
    await h.db.query("UPDATE shipments SET updated_at=now()+interval '1 day' WHERE id=$1", [hidden.id]);
    const sorted = "/api/v1/shipments?sort=latest-status-event&limit=1";
    const defaultPage = await h.request<ShipmentPage>("GET", "/api/v1/shipments?limit=1", dispatcher);
    assert.equal(defaultPage.body.data[0].id, hidden.id);
    const first = await h.request<ShipmentPage>("GET", sorted, dispatcher);
    const next = await h.request<ShipmentPage>("GET", sorted + "&offset=1", dispatcher);
    assert.equal(first.body.total, 2);
    assert.equal(next.body.total, 2);
    assert.deepEqual([first.body.data[0].id, next.body.data[0].id], [own.id, hidden.id]);
    for (const [actor, filter] of [[customer, ""], [dispatcher, "&status=ASSIGNED&q=0000991"]] as const) {
      const page = await h.request<ShipmentPage>("GET", sorted + filter, actor);
      assert.equal(page.body.total, 1);
      assert.equal(page.body.data[0].id, own.id);
    }
    expectError(await h.request("GET", "/api/v1/shipments?sort=updatedAt", dispatcher), 400, "INVALID_REQUEST");
  });

});
