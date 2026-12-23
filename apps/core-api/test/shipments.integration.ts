import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createCoreHarness, expectError, shipmentBody, type ApiResponse, type Shipment, type ShipmentPage } from "./helpers/core-integration";
import { seedDeliveryGps } from "./helpers/delivery-gps-fixture";

type ShipmentRead = Shipment & {
  isOverdue: boolean;
  etaSource: "ai" | "rule" | "unavailable";
  etaObservedAt: string | null;
};
type ShipmentReadPage = Omit<ShipmentPage, "data"> & { data: ShipmentRead[] };
const unavailableEta = { etaSource: "unavailable", etaObservedAt: null } as const;

// SM-T07 / SM-AC-01..10. All assertions use real HTTP and PostgreSQL/PostGIS.
test("UC01 HTTP/DB integration", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));
  const customer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const admin = await h.actor("ADMIN");

  await t.test("SM-AC-01/04/10: create commits Shipment, PostGIS coordinates, history and Outbox", async () => {
    const key = randomUUID();
    const shipment = await h.createShipment(customer, {
      recipientName: "  Core Recipient  ", promisedDeliveryAt: "2030-12-01T10:00:00+07:00",
    }, key);
    assert.equal(shipment.customerId, customer.id);
    assert.equal(shipment.recipientName, "Core Recipient");
    assert.equal(shipment.currentStatus, "CREATED");
    assert.equal(shipment.driverId, null);
    assert.equal(shipment.version, 0);
    assert.equal(shipment.lateRisk, false);
    assert.equal(shipment.deliveredAt, null);
    assert.equal(shipment.estimatedDeliveryAt, null);
    assert.equal(shipment.promisedDeliveryAt, "2030-12-01T03:00:00.000Z");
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
      shipmentBody({ recipientPhone: " " }), shipmentBody({ recipientPhone: 0 }),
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
    const pickupAddress = "x".repeat(256);
    const dropoffAddress = "y".repeat(256);
    const recipientPhone = "0".repeat(20);
    const shipment = await h.createShipment(customer, {
      recipientName: "x".repeat(150), recipientPhone, promisedDeliveryAt: null,
      pickup: { ...shipmentBody().pickup, address: pickupAddress },
      dropoff: { ...shipmentBody().dropoff, address: dropoffAddress },
    }, "x".repeat(128));
    assert.equal(shipment.pickup.address, pickupAddress);
    assert.equal(shipment.dropoff.address, dropoffAddress);
    assert.equal(shipment.recipientPhone, recipientPhone);
  });

  await t.test("SM-AC-06: retrying a shipment with a now-past promise replays the original result", async () => {
    const key = randomUUID();
    const body = shipmentBody({ promisedDeliveryAt: new Date(Date.now() + 60_000).toISOString() });
    const original = await h.request("POST", "/api/v1/shipments", customer, body, key);
    assert.equal(original.status, 201);

    // Model a delayed retry without waiting; the idempotency replay must be
    // resolved before fresh-request deadline validation.
    await h.db.query("UPDATE shipments SET promised_delivery_at = $1 WHERE id = $2",
      [new Date(Date.now() - 60_000), original.body.id]);
    const replay = await h.request("POST", "/api/v1/shipments", customer, body, key);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id, original.body.id);
  });

  await t.test("SM-AC-03: accept a valid timezone-qualified promise in the past", async () => {
    const pastPromise = "2020-01-02T03:04:05+07:00";
    const created = await h.createShipment(customer, { promisedDeliveryAt: pastPromise }, randomUUID());
    assert.equal(created.promisedDeliveryAt, "2020-01-01T20:04:05.000Z");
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

  await t.test("SM-AC-06: replay accepts legacy input; changed payload or actor conflicts", async () => {
    const key = randomUUID();
    const body = shipmentBody({
      recipientName: " A ",
      pickup: { ...shipmentBody().pickup, address: " B " },
      dropoff: { ...shipmentBody().dropoff, address: " C " },
    });
    const created = await h.request("POST", "/api/v1/shipments", customer, body, key);
    assert.equal(created.status, 201);
    const shipment = created.body;
    assert.equal(shipment.recipientName, "A");
    assert.equal(shipment.recipientPhone, "0000000000");
    assert.equal(shipment.pickup.address, "B");
    assert.equal(shipment.dropoff.address, "C");
    const before = await h.state(shipment.id);
    const countsAfterCreate = await h.counts();
    const replay = await h.request("POST", "/api/v1/shipments", customer, body, key);
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.body, shipment);
    expectError(await h.request("POST", "/api/v1/shipments", customer, { ...body, weightKg: 2 }, key),
      409, "IDEMPOTENCY_CONFLICT");
    expectError(await h.request("POST", "/api/v1/shipments", await h.actor("CUSTOMER"), body, key),
      409, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await h.state(shipment.id), before);
    assert.deepEqual(await h.counts(), countsAfterCreate);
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

  await t.test("SM-AC-05/10: PostgreSQL rejects rounded-zero weight without logging the rejected row", async st => {
    const key = randomUUID();
    const before = await h.counts();
    const diagnostic = st.mock.method(console, "error", () => {});
    const failed = await h.request("POST", "/api/v1/shipments", customer, shipmentBody({
      weightKg: 0.004, recipientName: "Synthetic rejected recipient", recipientPhone: "0000001234",
      pickup: { address: "Synthetic rejected pickup", coordinates: { latitude: 21.1234, longitude: 105.5678 } },
    }), key);
    expectError(failed, 500, "INTERNAL_ERROR");
    assert.deepEqual(await h.counts(), before);
    assert.equal(diagnostic.mock.callCount(), 1);
    const args = diagnostic.mock.calls[0].arguments as unknown[];
    assert.ok(args.length === 1 && args[0] === "Create shipment failed", "Unsafe rejected-row diagnostic");

    const shipment = await h.createShipment(customer, { weightKg: 1.234 }, key);
    assert.equal(shipment.weightKg, 1.23);
    const stored = await h.db.query("SELECT weight_kg::text AS weight FROM shipments WHERE id=$1", [shipment.id]);
    assert.equal(stored.rows[0].weight, "1.23");
  });

  await t.test("SM-AC-07/08: shipment listing enforces role scope, filters and pagination", async t => {
    const path = "/api/v1/shipments";
    const owner = await h.actor("CUSTOMER");
    const otherOwner = await h.actor("CUSTOMER");
    const firstDriver = await h.driver();
    const secondDriver = await h.driver();
    const idleDriver = await h.driver();
    const noProfile = await h.actor("DRIVER");
    const inactive = await h.actor("CUSTOMER", false);

    const createdIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      createdIds.push((await h.createShipment(owner)).id);
    }
    // Give the highest UUID the oldest timestamp so either sort key alone is insufficient.
    const [lowerId, higherId, oldestId] = createdIds.sort();
    await h.db.query("UPDATE shipments SET created_at='2026-01-02T00:00:00Z' WHERE id IN ($1, $2)", [lowerId, higherId]);
    await h.db.query("UPDATE shipments SET created_at='2026-01-01T00:00:00Z' WHERE id=$1", [oldestId]);
    const otherCreated = await h.createShipment(otherOwner);

    const inTransit = await h.inTransit(owner, firstDriver, dispatcher);
    await seedDeliveryGps(h.db, inTransit.id, firstDriver.driverId);
    const delivered = await h.request("PATCH", `${path}/${inTransit.id}/status`, firstDriver,
      { newStatus: "DELIVERED", expectedVersion: inTransit.version });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.currentStatus, "DELIVERED");
    assert.equal(delivered.body.driverId, firstDriver.driverId);
    const firstAssigned = await h.assign(await h.createShipment(otherOwner), firstDriver, dispatcher);
    const secondAssigned = await h.assign(await h.createShipment(otherOwner), secondDriver, dispatcher);
    const before = await h.counts();

    await t.test("Customer ownership, stable ordering and filtered page totals", async () => {
      const all = await h.request<ShipmentPage>("GET", path, h.sign(owner.id, { role: "ADMIN" }));
      assert.equal(all.status, 200);
      assert.equal(all.body.role, "CUSTOMER");
      assert.equal(all.body.total, 4);
      assert.deepEqual(all.body.data.map(s => s.id).sort(), [...createdIds, delivered.body.id].sort());

      const createdPath = `${path}?status=CREATED`;
      for (const [offset, id] of [higherId, lowerId, oldestId].entries()) {
        const page = await h.request<ShipmentPage>("GET", `${createdPath}&limit=1&offset=${offset}`, owner);
        assert.equal(page.status, 200);
        const { data, ...metadata } = page.body;
        assert.deepEqual(metadata, { total: 3, limit: 1, offset, role: "CUSTOMER" });
        assert.deepEqual(data.map(s => s.id), [id]);
      }

      const pastEnd = await h.request<ShipmentPage>("GET", `${createdPath}&offset=4`, owner);
      assert.equal(pastEnd.status, 200);
      assert.deepEqual(pastEnd.body, { data: [], total: 3, limit: 20, offset: 4, role: "CUSTOMER" });
    });

    await t.test("Driver assignment scope, terminal shipments, profile and role from the database", async () => {
      const first = await h.request<ShipmentPage>("GET", path, h.sign(firstDriver.id, { role: "ADMIN" }));
      assert.equal(first.status, 200);
      assert.equal(first.body.role, "DRIVER");
      assert.equal(first.body.total, 2);
      assert.deepEqual(first.body.data.map(s => s.id).sort(), [delivered.body.id, firstAssigned.id].sort());

      const second = await h.request<ShipmentReadPage>("GET", path, secondDriver);
      assert.equal(second.status, 200);
      assert.deepEqual(second.body, { data: [{ ...secondAssigned, isOverdue: false, ...unavailableEta }], total: 1, limit: 20, offset: 0, role: "DRIVER" });

      const assigned = await h.request<ShipmentReadPage>("GET", `${path}?status=ASSIGNED`, firstDriver);
      assert.equal(assigned.status, 200);
      assert.deepEqual(assigned.body, { data: [{ ...firstAssigned, isOverdue: false, ...unavailableEta }], total: 1, limit: 20, offset: 0, role: "DRIVER" });

      const pastEnd = await h.request<ShipmentPage>("GET", `${path}?status=ASSIGNED&limit=1&offset=1`, firstDriver);
      assert.equal(pastEnd.status, 200);
      assert.deepEqual(pastEnd.body, { data: [], total: 1, limit: 1, offset: 1, role: "DRIVER" });

      const terminal = await h.request<ShipmentReadPage>("GET", `${path}?status=DELIVERED`, firstDriver);
      assert.equal(terminal.status, 200);
      assert.deepEqual(terminal.body, { data: [{ ...delivered.body, isOverdue: false, ...unavailableEta }], total: 1, limit: 20, offset: 0, role: "DRIVER" });

      const empty = await h.request<ShipmentPage>("GET", path, idleDriver);
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body, { data: [], total: 0, limit: 20, offset: 0, role: "DRIVER" });
      expectError(await h.request("GET", path, noProfile), 403, "FORBIDDEN");
    });

    await t.test("Dispatcher and Admin list across owners and retain their roles on empty pages", async () => {
      for (const user of [dispatcher, admin]) {
        const all = await h.request<ShipmentPage>("GET", `${path}?limit=100`, user);
        assert.equal(all.status, 200);
        assert.equal(all.body.role, user.role);
        assert.equal(all.body.total, before.shipments);
        assert.equal(all.body.data.length, before.shipments);
        assert.ok(all.body.data.some(s => s.id === higherId));
        assert.ok(all.body.data.some(s => s.id === otherCreated.id));

        const assigned = await h.request<ShipmentPage>("GET", `${path}?status=ASSIGNED`, user);
        assert.equal(assigned.status, 200);
        assert.equal(assigned.body.total, 2);
        assert.deepEqual(assigned.body.data.map(s => s.id).sort(), [firstAssigned.id, secondAssigned.id].sort());

        const pastEnd = await h.request<ShipmentPage>("GET", `${path}?offset=2147483647`, user);
        assert.equal(pastEnd.status, 200);
        assert.deepEqual(pastEnd.body, { data: [], total: before.shipments, limit: 20, offset: 2147483647, role: user.role });
      }
    });

    await t.test("Listing rejects unauthenticated and inactive actors, and invalid query parameters", async () => {
      expectError(await h.request("GET", path, null), 401, "UNAUTHORIZED");
      expectError(await h.request("GET", path, h.sign(inactive.id, { role: "ADMIN" })), 401, "UNAUTHORIZED");
      for (const query of [
        "limit=0", "limit=101", "offset=-1", "offset=2147483648", "limit=1.5", "offset=1e0", "status=UNKNOWN",
        "limit=", "offset=", "status=", "limit=1&limit=2", "offset=0&offset=1", "status=CREATED&status=ASSIGNED",
      ]) {
        expectError(await h.request("GET", `${path}?${query}`, owner), 400, "INVALID_REQUEST");
      }
    });
    assert.deepEqual(await h.counts(), before);
  });

  await t.test("SM-AC-09/10: detail ownership, assigned Driver and privileged readers; invalid/not-found IDs", async () => {
    const candidate = await h.driver();
    const shipment = await h.assign(await h.createShipment(customer), candidate, dispatcher);
    const path = `/api/v1/shipments/${shipment.id}`;
    const before = await h.state(shipment.id);
    for (const user of [customer, candidate, dispatcher, admin]) {
      const detail = await h.request<ShipmentRead>("GET", path, user);
      assert.equal(detail.status, 200);
      assert.deepEqual(detail.body, { ...shipment, isOverdue: false, ...unavailableEta });
    }
    for (const user of [await h.actor("CUSTOMER"), await h.driver()]) {
      expectError(await h.request("GET", path, user), 403, "FORBIDDEN");
    }
    expectError(await h.request("GET", path, null), 401, "UNAUTHORIZED");
    expectError(await h.request("GET", "/api/v1/shipments/invalid", customer), 400, "INVALID_REQUEST");
    expectError(await h.request("GET", `/api/v1/shipments/${randomUUID()}`, customer), 404, "NOT_FOUND");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("ETA-AC-01/02/04/08/10 and DE-AC-11/12/14/15/17: live ETA and warnings on authorized reads", async st => {
    const path = "/api/v1/shipments";
    const owner = await h.actor("CUSTOMER");
    const past = "2000-01-01T00:00:00Z";
    const storedEta = "1999-01-01T00:00:00.000Z";
    const scenarios = [
      { name: "late", promise: "future", gps: "fresh", eta: true, lateRisk: true, isOverdue: false },
      { name: "overdue", promise: "past", gps: "missing", eta: false, lateRisk: false, isOverdue: true },
      { name: "both", promise: "past", gps: "fresh", eta: true, lateRisk: true, isOverdue: true },
      { name: "no promise", promise: null, gps: "fresh", eta: true, lateRisk: false, isOverdue: false },
      { name: "stale", promise: "past", gps: "stale", eta: false, lateRisk: false, isOverdue: true },
      { name: "future", promise: "past", gps: "future", eta: false, lateRisk: false, isOverdue: true },
      { name: "other shipment", promise: "past", gps: "other-shipment", eta: false, lateRisk: false, isOverdue: true },
      { name: "driver only", promise: "past", gps: "driver-only", eta: false, lateRisk: false, isOverdue: true },
      { name: "previous driver", promise: "past", gps: "wrong-driver", eta: false, lateRisk: false, isOverdue: true },
      { name: "unusable speed", promise: "future", gps: "zero-speed", eta: false, lateRisk: false, isOverdue: false },
      { name: "invalid coordinates", promise: "future", gps: "bad-coordinates", eta: false, lateRisk: false, isOverdue: false },
      { name: "before pickup", promise: "future", gps: "fresh", status: "ASSIGNED", eta: false, lateRisk: false, isOverdue: false },
      { name: "delivered", promise: "past", gps: "fresh", status: "DELIVERED", eta: false, lateRisk: false, isOverdue: false },
      { name: "failed", promise: "past", gps: "fresh", status: "FAILED_DELIVERY", eta: false, lateRisk: false, isOverdue: false },
    ] as const;
    const cases: (typeof scenarios[number] & { shipment: Shipment })[] = [];

    for (const scenario of scenarios) {
      const driver = await h.driver();
      const status = "status" in scenario ? scenario.status : "IN_TRANSIT";
      let shipment = status === "ASSIGNED"
        ? await h.assign(await h.createShipment(owner), driver, dispatcher)
        : await h.inTransit(owner, driver, dispatcher);
      await h.db.query("UPDATE shipments SET estimated_delivery_at = $1, late_risk = $2 WHERE id = $3",
        [storedEta, !scenario.lateRisk, shipment.id]);
      if (status === "DELIVERED" || status === "FAILED_DELIVERY") {
        if (status === "DELIVERED") await seedDeliveryGps(h.db, shipment.id, driver.driverId);
        const terminal = await h.request("PATCH", `${path}/${shipment.id}/status`, driver, {
          newStatus: status, expectedVersion: shipment.version,
          ...(status === "FAILED_DELIVERY" ? { reason: "Test reason" } : {}),
        });
        assert.equal(terminal.status, 200);
        assert.equal(terminal.body.currentStatus, status);
        assert.equal(terminal.body.lateRisk, true);
        assert.equal(terminal.body.estimatedDeliveryAt, storedEta);
        assert.equal(Object.hasOwn(terminal.body, "isOverdue"), false);
        shipment = terminal.body;
      }
      cases.push({ ...scenario, shipment });
    }

    const otherDriver = await h.driver();
    const now = Date.now() + 1000;
    const futurePromise = new Date(now + 90_000);
    const lateId = cases[0].shipment.id;
    for (const { gps, promise, shipment } of cases) {
      await h.db.query("UPDATE shipments SET promised_delivery_at = $1 WHERE id = $2",
        [promise === "future" ? futurePromise : promise === "past" ? past : null, shipment.id]);
      if (gps === "missing") continue;
      if (gps === "stale") {
        await h.db.query("UPDATE shipments SET created_at = $1 WHERE id = $2", [new Date(now - 120_000), shipment.id]);
      }

      // Supply the committed GPS ledger and projection that the production worker writes.
      const eventId = randomUUID();
      const driverId = gps === "wrong-driver" ? otherDriver.driverId : shipment.driverId;
      const shipmentId = gps === "other-shipment" ? lateId : gps === "driver-only" ? null : shipment.id;
      const terminalAt = shipment.currentStatus === "FAILED_DELIVERY" ? shipment.updatedAt : shipment.deliveredAt;
      const measuredAt = gps === "stale" ? now - 60_000 : gps === "future" ? now + 10_000 : now - 500;
      const recordedAt = terminalAt ?? new Date(measuredAt).toISOString();
      const receivedAt = new Date(now).toISOString();
      const data = {
        latitude: 21.05, longitude: gps === "bad-coordinates" ? "invalid-longitude" : 105.8142,
        speedKmh: gps === "zero-speed" ? 0 : 36, recordedAt, sequenceNumber: 1,
      };
      await h.db.query(
        `WITH committed AS (
           INSERT INTO gps_processed_events (event_id, driver_id, payload)
           VALUES ($1, $2, $5::jsonb) RETURNING event_id, driver_id
         )
         INSERT INTO driver_latest_locations (driver_id, event_id, shipment_id, recorded_at, sequence_number, payload)
          SELECT driver_id, event_id, $3, $4, 1, $6::jsonb FROM committed
          ON CONFLICT (driver_id) DO UPDATE SET
            event_id = EXCLUDED.event_id,
            shipment_id = EXCLUDED.shipment_id,
            recorded_at = EXCLUDED.recorded_at,
            sequence_number = EXCLUDED.sequence_number,
            payload = EXCLUDED.payload`,
        [eventId, driverId, shipmentId, recordedAt,
          JSON.stringify({ eventId, eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1, driverId, shipmentId, receivedAt, data }),
          JSON.stringify({ ...data, eventId, driverId, shipmentId, receivedAt })],
      );
    }

    // Freeze only Date so network timeouts and database I/O keep their real timing.
    st.mock.timers.enable({ apis: ["Date"], now });
    const snapshot = () => Promise.all(cases.map(({ shipment }) => h.state(shipment.id)));
    const gpsSnapshot = async () => ({
      latest: (await h.db.query("SELECT * FROM driver_latest_locations ORDER BY driver_id")).rows,
      ledger: (await h.db.query("SELECT * FROM gps_processed_events ORDER BY event_id")).rows,
      history: (await h.db.query("SELECT * FROM driver_location_history ORDER BY recorded_at, id")).rows,
    });
    const before = await snapshot();
    const counts = await h.counts();
    const beforeGps = await gpsSnapshot();

    const client = await h.applicationPool.connect();
    const connect = st.mock.method(h.applicationPool, "connect", async () => client);
    const query = st.mock.method(client, "query");
    const release = st.mock.method(client, "release");
    let list: ApiResponse<ShipmentReadPage>;
    try {
      list = await h.request<ShipmentReadPage>("GET", `${path}?limit=100`, dispatcher);
    } finally {
      connect.mock.restore();
      query.mock.restore();
      release.mock.restore();
      if (release.mock.callCount() === 0) client.release();
    }
    assert.equal(list.status, 200);
    assert.equal(list.body.role, "DISPATCHER");
    assert.equal(list.body.total, counts.shipments);
    const etaQueries = query.mock.calls.filter(({ arguments: [sql] }) =>
      typeof sql === "string" && sql.includes("driver_latest_locations"));
    assert.equal(etaQueries.length, 1);
    for (const { name, shipment: { id }, eta, lateRisk, isOverdue } of cases) {
      const row = list.body.data.find(s => s.id === id);
      assert.ok(row, name);
      const detail = await h.request<ShipmentRead>("GET", `${path}/${id}`, dispatcher);
      assert.equal(detail.status, 200);
      const { estimatedDeliveryAt: detailEta, ...detailFields } = detail.body;
      const { estimatedDeliveryAt: listEta, ...listFields } = row;
      assert.deepEqual(detailFields, listFields, name);
      assert.deepEqual({ lateRisk: row.lateRisk, isOverdue: row.isOverdue }, { lateRisk, isOverdue }, name);
      for (const timestamp of [listEta, detailEta]) {
        if (eta) {
          assert.ok(timestamp && timestamp.endsWith("Z"), name);
          const duration = Date.parse(timestamp) - now;
          // About 1.8 km at 36 km/h, with room for geographic distance differences.
          assert.ok(duration >= 170_000 && duration <= 190_000, `${name}: ${timestamp}`);
        } else {
          assert.equal(timestamp, null, name);
        }
      }
    }

    const page = await h.request<ShipmentReadPage>("GET", `${path}?limit=2&offset=1`, dispatcher);
    assert.equal(page.status, 200);
    assert.equal(page.body.total, counts.shipments);
    assert.deepEqual(page.body.data.map(s => s.id), list.body.data.slice(1, 3).map(s => s.id));

    const forgedRole = h.sign(customer.id, { role: "DISPATCHER" });
    const outsideList = await h.request<ShipmentReadPage>("GET", `${path}?limit=100`, forgedRole);
    assert.equal(outsideList.status, 200);
    assert.equal(outsideList.body.role, "CUSTOMER");
    const assessmentIds = new Set(cases.map(({ shipment }) => shipment.id));
    assert.ok(outsideList.body.data.every(s => !assessmentIds.has(s.id)));
    const outsideDetail = await h.request<unknown>("GET", `${path}/${lateId}`, forgedRole);
    assert.equal(outsideDetail.status, 403);
    assert.deepEqual(outsideDetail.body, { code: "FORBIDDEN", message: "Insufficient permissions" });

    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await h.counts(), counts);
    assert.deepEqual(await gpsSnapshot(), beforeGps);
  });
});
