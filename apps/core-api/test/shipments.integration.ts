import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createCoreHarness, expectError, shipmentBody, type ShipmentPage } from "./helpers/core-integration";

// SM-T07 / SM-AC-01..10. All assertions use real HTTP and PostgreSQL/PostGIS.
test("UC01 HTTP/DB integration", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  const customer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const admin = await h.actor("ADMIN");

  await t.test("SM-AC-01/04/10: create commits Shipment, PostGIS coordinates, history and Outbox", async () => {
    const key = randomUUID();
    const shipment = await h.createShipment(customer, {
      recipientName: "  Core Recipient  ", promisedDeliveryAt: "2026-12-01T10:00:00+07:00",
    }, key);
    assert.equal(shipment.customerId, customer.id);
    assert.equal(shipment.recipientName, "Core Recipient");
    assert.equal(shipment.currentStatus, "CREATED");
    assert.equal(shipment.driverId, null);
    assert.equal(shipment.version, 0);
    assert.equal(shipment.lateRisk, false);
    assert.equal(shipment.deliveredAt, null);
    assert.equal(shipment.estimatedDeliveryAt, null);
    assert.equal(shipment.promisedDeliveryAt, "2026-12-01T03:00:00.000Z");
    assert.equal(shipment.weightKg, 1.25);
    assert.deepEqual(shipment.pickup, shipmentBody().pickup);
    assert.deepEqual(shipment.dropoff, shipmentBody().dropoff);
    assert.ok(Number.isFinite(Date.parse(shipment.createdAt)));
    const stored = await h.db.query(`SELECT current_status, version,
      ST_Y(pickup_geom::geometry) AS lat, ST_X(pickup_geom::geometry) AS lon
      FROM shipments WHERE id=$1`, [shipment.id]);
    assert.deepEqual(stored.rows[0], { current_status: "CREATED", version: 0, lat: 21.0285, lon: 105.8542 });
    await h.assertEvent(key, shipment, "SHIPMENT_CREATED", "shipment.created", null, "CREATED", {
      trackingCode: shipment.trackingCode, customerId: customer.id, status: "CREATED",
    });
    const another = await h.createShipment(customer);
    assert.notEqual(another.id, shipment.id);
    assert.notEqual(another.trackingCode, shipment.trackingCode);
  });

  await t.test("SM-AC-02: Dispatcher creates for the specified active Customer", async () => {
    const created = await h.createShipment(dispatcher, { customerId: customer.id });
    assert.equal(created.customerId, customer.id);
  });

  await t.test("SM-AC-03: reject unauthorized or inactive actors without writes; JWT role is not trusted", async () => {
    const driver = await h.driver();
    const inactive = await h.actor("CUSTOMER", false);
    const before = await h.counts();
    for (const token of [null, h.sign(customer.id, {}, 600, "wrong-test-secret"), h.sign(customer.id, {}, -1),
      h.sign("invalid-subject"), h.sign(randomUUID()), inactive]) {
      expectError(await h.request("POST", "/api/v1/shipments", token, shipmentBody()), 401, "UNAUTHORIZED");
    }
    for (const user of [driver, admin, h.sign(driver.id, { role: "CUSTOMER" })]) {
      expectError(await h.request("POST", "/api/v1/shipments", user, shipmentBody()), 403, "FORBIDDEN");
    }
    expectError(await h.request("POST", "/api/v1/shipments", customer,
      shipmentBody({ customerId: randomUUID() })), 400, "INVALID_REQUEST");
    assert.deepEqual(await h.counts(), before);
  });

  await t.test("SM-AC-03: strict schema, lengths, coordinates, weight, datetime and keys", async () => {
    const before = await h.counts();
    const invalid = [
      shipmentBody({ recipientName: undefined }), shipmentBody({ recipientName: " " }),
      shipmentBody({ recipientName: "x".repeat(151) }), shipmentBody({ recipientPhone: "x".repeat(21) }),
      shipmentBody({ weightKg: 0 }), shipmentBody({ weightKg: -1 }), shipmentBody({ weightKg: "1" }),
      shipmentBody({ promisedDeliveryAt: "2026-12-01T10:00:00" }),
      shipmentBody({ promisedDeliveryAt: "not-a-date" }), shipmentBody({ unexpected: true }),
      shipmentBody({ pickup: { ...shipmentBody().pickup, address: " " } }),
      shipmentBody({ pickup: { ...shipmentBody().pickup, extra: true } }),
      shipmentBody({ pickup: { address: "A", coordinates: { latitude: 91, longitude: 105 } } }),
      shipmentBody({ dropoff: { address: "B", coordinates: { latitude: 21, longitude: -181 } } }),
      shipmentBody({ pickup: { address: "A", coordinates: { latitude: "21", longitude: 105 } } }),
      shipmentBody({ pickup: { address: "A", coordinates: { latitude: 21, longitude: 105, extra: 1 } } }),
    ];
    for (const body of invalid) {
      expectError(await h.request("POST", "/api/v1/shipments", customer, body), 400, "INVALID_REQUEST");
    }
    for (const key of [null, " ", "x".repeat(129)]) {
      expectError(await h.request("POST", "/api/v1/shipments", customer, shipmentBody(), key), 400, "INVALID_REQUEST");
    }
    assert.deepEqual(await h.counts(), before);
    assert.equal((await h.request("POST", "/api/v1/shipments", customer,
      shipmentBody({ recipientName: "x".repeat(150), recipientPhone: "0".repeat(20), promisedDeliveryAt: null }),
      "x".repeat(128))).status, 201);
  });

  await t.test("SM-AC-02/03: Dispatcher must specify an active Customer, not a missing/inactive/wrong-role user", async () => {
    const inactive = await h.actor("CUSTOMER", false);
    const before = await h.counts();
    expectError(await h.request("POST", "/api/v1/shipments", dispatcher, shipmentBody()), 400, "INVALID_REQUEST");
    for (const customerId of [randomUUID(), inactive.id, admin.id]) {
      expectError(await h.request("POST", "/api/v1/shipments", dispatcher, shipmentBody({ customerId })), 400, "INVALID_CUSTOMER");
    }
    assert.deepEqual(await h.counts(), before);
  });

  await t.test("SM-AC-06: replay preserves rows; changed payload or actor conflicts", async () => {
    const key = randomUUID();
    const shipment = await h.createShipment(customer, {}, key);
    const before = await h.state(shipment.id);
    const replay = await h.request("POST", "/api/v1/shipments", customer, shipmentBody(), key);
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.body, shipment);
    expectError(await h.request("POST", "/api/v1/shipments", customer, shipmentBody({ weightKg: 2 }), key),
      409, "IDEMPOTENCY_CONFLICT");
    expectError(await h.request("POST", "/api/v1/shipments", await h.actor("CUSTOMER"), shipmentBody(), key),
      409, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("SM-AC-06: real overlapping same-key creates commit exactly once", async () => {
    const key = randomUUID();
    const before = await h.counts();
    const results = await h.concurrent("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [key], [
      () => h.request("POST", "/api/v1/shipments", customer, shipmentBody(), key),
      () => h.request("POST", "/api/v1/shipments", customer, shipmentBody(), key),
    ]);
    assert.deepEqual(results.map(r => r.status), [201, 201]);
    assert.equal(results[0].body.id, results[1].body.id);
    assert.deepEqual(await h.counts(), { shipments: before.shipments + 1, events: before.events + 1, outbox: before.outbox + 1 });
  });

  await t.test("SM-AC-06: overlapping same-key different payloads produce one create and one conflict", async () => {
    const key = randomUUID();
    const before = await h.counts();
    const results = await h.concurrent("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [key], [
      () => h.request("POST", "/api/v1/shipments", customer, shipmentBody(), key),
      () => h.request("POST", "/api/v1/shipments", customer, shipmentBody({ weightKg: 2 }), key),
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    expectError(results.find(r => r.status === 409)!, 409, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await h.counts(), { shipments: before.shipments + 1, events: before.events + 1, outbox: before.outbox + 1 });
  });

  await t.test("SM-AC-05: real Outbox insert failure rolls back shipment AND history; same key remains retryable", async () => {
    const key = randomUUID();
    const before = await h.counts();
    const failed = await h.failOutbox("SHIPMENT_CREATED", () =>
      h.request("POST", "/api/v1/shipments", customer, shipmentBody(), key));
    expectError(failed, 500, "INTERNAL_ERROR");
    assert.deepEqual(await h.counts(), before);
    await h.createShipment(customer, {}, key);
    assert.deepEqual(await h.counts(), { shipments: before.shipments + 1, events: before.events + 1, outbox: before.outbox + 1 });
  });

  await t.test("SM-AC-07/08: Customer list is scoped, ordered, paginated and filtered; Driver cannot list", async () => {
    const owner = await h.actor("CUSTOMER");
    const first = await h.createShipment(owner);
    const second = await h.createShipment(owner);
    await h.db.query("UPDATE shipments SET created_at='2026-01-01T00:00:00Z' WHERE id=$1", [first.id]);
    await h.db.query("UPDATE shipments SET created_at='2026-01-02T00:00:00Z' WHERE id=$1", [second.id]);
    const before = await h.counts();
    const page = await h.request<ShipmentPage>("GET", "/api/v1/shipments?status=CREATED&limit=1&offset=0", owner);
    assert.equal(page.status, 200);
    assert.deepEqual({ ids: page.body.data.map(s => s.id), total: page.body.total, limit: page.body.limit, offset: page.body.offset },
      { ids: [second.id], total: 2, limit: 1, offset: 0 });
    const next = await h.request<ShipmentPage>("GET", "/api/v1/shipments?limit=1&offset=1", owner);
    assert.deepEqual(next.body.data.map(s => s.id), [first.id]);
    const empty = await h.request<ShipmentPage>("GET", "/api/v1/shipments?offset=2", owner);
    assert.deepEqual(empty.body.data, []);
    const otherStatus = await h.request<ShipmentPage>("GET", "/api/v1/shipments?status=DELIVERED", owner);
    assert.equal(otherStatus.body.total, 0);
    for (const user of [dispatcher, admin]) {
      const all = await h.request<ShipmentPage>("GET", "/api/v1/shipments?limit=100", user);
      assert.equal(all.status, 200);
      assert.equal(all.body.total, before.shipments);
    }
    expectError(await h.request("GET", "/api/v1/shipments", await h.driver()), 403, "FORBIDDEN");
    for (const query of ["limit=0", "limit=101", "offset=-1", "offset=2147483648", "limit=1.5", "status=UNKNOWN", "limit=1&limit=2"]) {
      expectError(await h.request("GET", "/api/v1/shipments?" + query, owner), 400, "INVALID_REQUEST");
    }
    assert.deepEqual(await h.counts(), before);
  });

  await t.test("SM-AC-09/10: detail ownership, assigned Driver and privileged readers; invalid/not-found IDs", async () => {
    const candidate = await h.driver();
    const shipment = await h.assign(await h.createShipment(customer), candidate, dispatcher);
    const path = `/api/v1/shipments/${shipment.id}`;
    const before = await h.state(shipment.id);
    for (const user of [customer, candidate, dispatcher, admin]) {
      const detail = await h.request("GET", path, user);
      assert.equal(detail.status, 200);
      assert.deepEqual(detail.body, shipment);
    }
    for (const user of [await h.actor("CUSTOMER"), await h.driver()]) {
      expectError(await h.request("GET", path, user), 403, "FORBIDDEN");
    }
    expectError(await h.request("GET", path, null), 401, "UNAUTHORIZED");
    expectError(await h.request("GET", "/api/v1/shipments/invalid", customer), 400, "INVALID_REQUEST");
    expectError(await h.request("GET", `/api/v1/shipments/${randomUUID()}`, customer), 404, "NOT_FOUND");
    assert.deepEqual(await h.state(shipment.id), before);
  });
});
