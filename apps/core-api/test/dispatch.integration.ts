import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createCoreHarness, expectError } from "./helpers/core-integration";

type AvailableDriversPage = {
  data: {
    driverId: string;
    fullName: string;
    vehicleType: string | null;
    licensePlate: string | null;
    availabilityStatus: "AVAILABLE";
  }[];
  total: number;
  limit: number;
  offset: number;
};

// DP-TASK-08 / DP-AC-03..10. Nearby GPS (DP-AC-02) is deliberately excluded.
test("UC02 HTTP/DB integration", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  const customer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const path = (id: string) => `/api/v1/shipments/${id}/assignment`;

  await t.test("Available drivers: authorization, eligibility and paginated results", async t => {
    const availablePath = "/api/v1/drivers/available";
    const admin = await h.actor("ADMIN");
    const inactiveActor = await h.actor("DISPATCHER", false);
    const offline = await h.driver("OFFLINE");

    await t.test("requires valid JWTs and uses active database users and roles", async () => {
      for (const actor of [null, "invalid-jwt", h.sign(dispatcher.id, {}, -1), inactiveActor]) {
        expectError(await h.request("GET", availablePath, actor), 401, "UNAUTHORIZED");
      }
      for (const actor of [customer, offline, h.sign(customer.id, { role: "DISPATCHER" }),
        h.sign(offline.id, { role: "ADMIN" })]) {
        expectError(await h.request("GET", availablePath, actor), 403, "FORBIDDEN");
      }
      for (const actor of [dispatcher, admin, h.sign(dispatcher.id, { role: "CUSTOMER" })]) {
        const empty = await h.request<AvailableDriversPage>("GET", availablePath, actor);
        assert.equal(empty.status, 200);
        assert.deepEqual(empty.body, { data: [], total: 0, limit: 20, offset: 0 });
      }
    });

    const candidates = [await h.driver(), await h.driver(), await h.driver()]
      .sort((a, b) => a.driverId.localeCompare(b.driverId));
    const [firstTie, secondTie, firstByName] = candidates;
    await h.db.query("UPDATE users SET full_name='Bao' WHERE id IN ($1, $2)", [firstTie.id, secondTie.id]);
    await h.db.query("UPDATE users SET full_name='An', phone=$2 WHERE id=$1", [firstByName.id, "0900000001"]);
    await h.db.query("UPDATE drivers SET vehicle_type='MOTORBIKE', license_plate='TEST-01' WHERE id=$1", [firstByName.driverId]);
    await h.driver("BUSY");
    const inactiveDriver = await h.driver();
    await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [inactiveDriver.id]);
    const wrongRole = await h.driver();
    await h.db.query("UPDATE users SET role='CUSTOMER' WHERE id=$1", [wrongRole.id]);

    const expected: AvailableDriversPage["data"] = [
      { driverId: firstByName.driverId, fullName: "An", vehicleType: "MOTORBIKE", licensePlate: "TEST-01", availabilityStatus: "AVAILABLE" },
      { driverId: firstTie.driverId, fullName: "Bao", vehicleType: null, licensePlate: null, availabilityStatus: "AVAILABLE" },
      { driverId: secondTie.driverId, fullName: "Bao", vehicleType: null, licensePlate: null, availabilityStatus: "AVAILABLE" },
    ];

    await t.test("returns only eligible drivers and the public fields in stable page order", async () => {
      const all = await h.request<AvailableDriversPage>("GET", availablePath, dispatcher);
      assert.equal(all.status, 200);
      assert.deepEqual(all.body, { data: expected, total: 3, limit: 20, offset: 0 });

      for (const [offset, driver] of expected.entries()) {
        const page = await h.request<AvailableDriversPage>("GET", `${availablePath}?limit=1&offset=${offset}`, admin);
        assert.equal(page.status, 200);
        assert.deepEqual(page.body, { data: [driver], total: 3, limit: 1, offset });
      }

      const offset = 2147483647;
      const pastEnd = await h.request<AvailableDriversPage>("GET", `${availablePath}?limit=100&offset=${offset}`, dispatcher);
      assert.equal(pastEnd.status, 200);
      assert.deepEqual(pastEnd.body, { data: [], total: 3, limit: 100, offset });
    });

    await t.test("rejects repeated, empty, invalid, out-of-range and unknown query parameters", async () => {
      for (const query of [
        "limit=1&limit=2", "offset=0&offset=1", "limit=", "offset=", "limit=01", "offset=1e0", "limit=1.5", "offset=abc",
        "limit=0", "limit=101", "offset=-1", "offset=2147483648", "status=AVAILABLE", "limit[]=1",
      ]) {
        expectError(await h.request("GET", `${availablePath}?${query}`, dispatcher), 400, "INVALID_REQUEST");
      }
    });

    await t.test("page and total show committed availability while a concurrent update is open", async () => {
      const requestPage = () => h.request<AvailableDriversPage>("GET", `${availablePath}?limit=1&offset=1`, dispatcher);
      const writer = await h.db.connect();
      try {
        await writer.query("BEGIN");
        await writer.query("UPDATE drivers SET availability_status='OFFLINE' WHERE id=$1", [firstTie.driverId]);
        const beforeCommit = await requestPage();
        assert.equal(beforeCommit.status, 200);
        assert.deepEqual(beforeCommit.body, { data: [expected[1]], total: 3, limit: 1, offset: 1 });
        await writer.query("COMMIT");
      } catch (error) {
        await writer.query("ROLLBACK");
        throw error;
      } finally {
        writer.release();
      }

      const afterCommit = await requestPage();
      assert.equal(afterCommit.status, 200);
      assert.deepEqual(afterCommit.body, { data: [expected[2]], total: 2, limit: 1, offset: 1 });
    });

    await t.test("returns the profile ID accepted by the assignment endpoint", async () => {
      const page = await h.request<AvailableDriversPage>("GET", `${availablePath}?limit=1`, dispatcher);
      assert.equal(page.status, 200);
      const driverId = page.body.data[0].driverId;
      assert.equal(driverId, firstByName.driverId);

      const shipment = await h.createShipment(customer);
      const assigned = await h.request("PATCH", path(shipment.id), dispatcher, { driverId, expectedVersion: 0 });
      assert.equal(assigned.status, 200);
      assert.equal(assigned.body.driverId, driverId);
    });
  });

  await t.test("DP-AC-03/08: assignment atomically commits shipment, driver, history and Outbox", async () => {
    const shipment = await h.createShipment(customer);
    const candidate = await h.driver();
    const key = randomUUID();
    const result = await h.request("PATCH", path(shipment.id), dispatcher,
      { driverId: candidate.driverId, expectedVersion: 0 }, key);
    assert.equal(result.status, 200);
    assert.equal(result.body.currentStatus, "ASSIGNED");
    assert.equal(result.body.driverId, candidate.driverId);
    assert.equal(result.body.version, 1);
    const state = await h.state(shipment.id);
    assert.equal(state.shipment.current_status, "ASSIGNED");
    assert.equal(state.driver.availability_status, "BUSY");
    assert.equal(state.events.length, 2);
    assert.equal(state.outbox.length, 2);
    await h.assertEvent(key, result.body, "DRIVER_ASSIGNED", "shipment.assigned", "CREATED", "ASSIGNED", {
      driverId: candidate.driverId, previousStatus: "CREATED", newStatus: "ASSIGNED",
    });
  });

  await t.test("DP-AC-04/10: only active Dispatchers may assign, irrespective of JWT role claims", async () => {
    const shipment = await h.createShipment(customer);
    const candidate = await h.driver();
    const body = { driverId: candidate.driverId, expectedVersion: 0 };
    const before = await h.state(shipment.id);
    for (const user of [customer, candidate, await h.actor("ADMIN"), h.sign(customer.id, { role: "DISPATCHER" })]) {
      expectError(await h.request("PATCH", path(shipment.id), user, body), 403, "FORBIDDEN");
    }
    for (const token of [null, h.sign(dispatcher.id, {}, -1), h.sign(dispatcher.id, {}, 600, "wrong-test-secret"),
      h.sign(randomUUID()), await h.actor("DISPATCHER", false)]) {
      expectError(await h.request("PATCH", path(shipment.id), token, body), 401, "UNAUTHORIZED");
    }
    assert.deepEqual(await h.state(shipment.id), before);
    assert.equal((await h.db.query("SELECT availability_status FROM drivers WHERE id=$1", [candidate.driverId])).rows[0].availability_status, "AVAILABLE");
  });

  await t.test("DP-AC-10: validate UUID, strict body, integer version and Idempotency-Key", async () => {
    const shipment = await h.createShipment(customer);
    const candidate = await h.driver();
    const body = { driverId: candidate.driverId, expectedVersion: 0 };
    const before = await h.state(shipment.id);
    for (const invalid of [{ ...body, driverId: "invalid" }, { driverId: candidate.driverId },
      { ...body, expectedVersion: -1 }, { ...body, expectedVersion: 0.5 },
      { ...body, expectedVersion: "0" }, { ...body, extra: true }]) {
      expectError(await h.request("PATCH", path(shipment.id), dispatcher, invalid), 400, "INVALID_REQUEST");
    }
    for (const key of [null, " ", "x".repeat(129)]) {
      expectError(await h.request("PATCH", path(shipment.id), dispatcher, body, key), 400, "INVALID_REQUEST");
    }
    expectError(await h.request("PATCH", path("invalid"), dispatcher, body), 400, "INVALID_REQUEST");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("DP-AC-05/06: missing objects, unavailable drivers, stale version and non-CREATED state do not write", async () => {
    const shipment = await h.createShipment(customer);
    const candidate = await h.driver();
    const before = await h.state(shipment.id);
    expectError(await h.request("PATCH", path(randomUUID()), dispatcher,
      { driverId: candidate.driverId, expectedVersion: 0 }), 404, "NOT_FOUND");
    expectError(await h.request("PATCH", path(shipment.id), dispatcher,
      { driverId: randomUUID(), expectedVersion: 0 }), 404, "NOT_FOUND");
    for (const availability of ["BUSY", "OFFLINE"]) {
      const unavailable = await h.driver(availability);
      expectError(await h.request("PATCH", path(shipment.id), dispatcher,
        { driverId: unavailable.driverId, expectedVersion: 0 }), 409, "DRIVER_UNAVAILABLE");
    }
    expectError(await h.request("PATCH", path(shipment.id), dispatcher,
      { driverId: candidate.driverId, expectedVersion: 1 }), 409, "VERSION_CONFLICT");
    assert.deepEqual(await h.state(shipment.id), before);
    const assigned = await h.assign(shipment, candidate, dispatcher);
    const after = await h.state(shipment.id);
    expectError(await h.request("PATCH", path(shipment.id), dispatcher,
      { driverId: candidate.driverId, expectedVersion: assigned.version }), 409, "INVALID_TRANSITION");
    assert.deepEqual(await h.state(shipment.id), after);
  });

  const ineligibleAccounts = [
    { reason: "inactive account", active: false, role: "DRIVER" },
    { reason: "account role changed to CUSTOMER", active: true, role: "CUSTOMER" },
  ];
  for (const { reason, active, role } of ineligibleAccounts) {
    await t.test(`C2.4: AVAILABLE profile with ${reason} cannot be assigned and leaves state unchanged`, async () => {
      const shipment = await h.createShipment(customer);
      const candidate = await h.driver();
      await h.db.query("UPDATE users SET is_active=$2, role=$3 WHERE id=$1", [candidate.id, active, role]);

      const before = await h.state(shipment.id);
      const driverBefore = (await h.db.query("SELECT * FROM drivers WHERE id=$1", [candidate.driverId])).rows[0];
      assert.equal(driverBefore.availability_status, "AVAILABLE");

      expectError(await h.request("PATCH", path(shipment.id), dispatcher,
        { driverId: candidate.driverId, expectedVersion: shipment.version }), 409, "DRIVER_UNAVAILABLE");

      assert.deepEqual(await h.state(shipment.id), before);
      assert.deepEqual((await h.db.query("SELECT * FROM drivers WHERE id=$1", [candidate.driverId])).rows[0], driverBefore);
    });
  }

  await t.test("C2.4: assignment waits for a concurrent account deactivation and rejects after it commits", async () => {
    const shipment = await h.createShipment(customer);
    const candidate = await h.driver();
    const [result] = await h.concurrent("UPDATE users SET is_active=FALSE WHERE id=$1", [candidate.id], [
      () => h.request("PATCH", path(shipment.id), dispatcher,
        { driverId: candidate.driverId, expectedVersion: shipment.version }),
    ]);
    expectError(result, 409, "DRIVER_UNAVAILABLE");
  });

  await t.test("DP-AC-09: exact replay returns current Shipment after driver deactivation; changed command or shared key conflicts", async () => {
    const createKey = randomUUID();
    const shipment = await h.createShipment(customer, {}, createKey);
    const candidate = await h.driver();
    const key = randomUUID();
    const body = { driverId: candidate.driverId, expectedVersion: 0 };
    expectError(await h.request("PATCH", path(shipment.id), dispatcher, body, createKey), 409, "IDEMPOTENCY_CONFLICT");
    assert.equal((await h.request("PATCH", path(shipment.id), dispatcher, body, key)).status, 200);
    const progressed = await h.request("PATCH", `/api/v1/shipments/${shipment.id}/status`, candidate,
      { newStatus: "PICKED_UP", expectedVersion: 1 });
    assert.equal(progressed.status, 200);
    await h.db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [candidate.id]);
    const before = await h.state(shipment.id);
    const replay = await h.request("PATCH", path(shipment.id), dispatcher, body, key);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, progressed.body);
    for (const changed of [{ ...body, driverId: randomUUID() }, { ...body, expectedVersion: 1 }]) {
      expectError(await h.request("PATCH", path(shipment.id), dispatcher, changed, key), 409, "IDEMPOTENCY_CONFLICT");
    }
    expectError(await h.request("PATCH", path(shipment.id), await h.actor("DISPATCHER"), body, key), 409, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("DP-AC-07: two shipments competing for one Driver cannot both commit", async () => {
    const shipments = [await h.createShipment(customer), await h.createShipment(customer)];
    const candidate = await h.driver();
    const before = await h.counts();
    const results = await h.concurrent("SELECT id FROM drivers WHERE id=$1 FOR UPDATE", [candidate.driverId],
      shipments.map(s => () => h.request("PATCH", path(s.id), dispatcher,
        { driverId: candidate.driverId, expectedVersion: 0 })));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    expectError(results.find(r => r.status === 409)!, 409, "DRIVER_UNAVAILABLE");
    assert.equal((await h.db.query("SELECT count(*)::int n FROM shipments WHERE driver_id=$1", [candidate.driverId])).rows[0].n, 1);
    const loser = shipments[results.findIndex(r => r.status === 409)];
    const state = await h.state(loser.id);
    assert.equal(state.shipment.current_status, "CREATED");
    assert.equal(state.shipment.driver_id, null);
    assert.equal(state.events.length, 1);
    assert.equal(state.outbox.length, 1);
    assert.deepEqual(await h.counts(), { ...before, events: before.events + 1, outbox: before.outbox + 1 });
  });

  await t.test("DP-AC-06/07: different commands racing on one shipment/version commit only one assignment", async () => {
    const shipment = await h.createShipment(customer);
    const candidates = [await h.driver(), await h.driver()];
    const results = await h.concurrent("SELECT id FROM shipments WHERE id=$1 FOR UPDATE", [shipment.id],
      candidates.map(d => () => h.request("PATCH", path(shipment.id), dispatcher,
        { driverId: d.driverId, expectedVersion: 0 })));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    expectError(results.find(r => r.status === 409)!, 409, "VERSION_CONFLICT");
    const loser = candidates[results.findIndex(r => r.status === 409)];
    assert.equal((await h.db.query("SELECT availability_status FROM drivers WHERE id=$1", [loser.driverId])).rows[0].availability_status, "AVAILABLE");
    const state = await h.state(shipment.id);
    assert.equal(state.shipment.version, 1);
    assert.equal(state.events.length, 2);
    assert.equal(state.outbox.length, 2);
  });

  await t.test("DP-AC-09: overlapping retries of the same assignment do not duplicate events", async () => {
    const shipment = await h.createShipment(customer);
    const candidate = await h.driver();
    const key = randomUUID();
    const results = await h.concurrent("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [key], [
      () => h.request("PATCH", path(shipment.id), dispatcher, { driverId: candidate.driverId, expectedVersion: 0 }, key),
      () => h.request("PATCH", path(shipment.id), dispatcher, { driverId: candidate.driverId, expectedVersion: 0 }, key),
    ]);
    assert.deepEqual(results.map(r => r.status), [200, 200]);
    assert.deepEqual(results[0].body, results[1].body);
    assert.equal((await h.state(shipment.id)).events.length, 2);
    assert.equal((await h.state(shipment.id)).outbox.length, 2);
  });

  await t.test("DP-AC-08: Outbox failure rolls back shipment, Driver BUSY and history together", async () => {
    const shipment = await h.createShipment(customer);
    const candidate = await h.driver();
    const key = randomUUID();
    const body = { driverId: candidate.driverId, expectedVersion: 0 };
    const before = await h.state(shipment.id);
    const driverBefore = (await h.db.query("SELECT * FROM drivers WHERE id=$1", [candidate.driverId])).rows;
    expectError(await h.failOutbox("DRIVER_ASSIGNED", () =>
      h.request("PATCH", path(shipment.id), dispatcher, body, key)), 500, "INTERNAL_ERROR");
    assert.deepEqual(await h.state(shipment.id), before);
    assert.deepEqual((await h.db.query("SELECT * FROM drivers WHERE id=$1", [candidate.driverId])).rows, driverBefore);
    assert.equal((await h.request("PATCH", path(shipment.id), dispatcher, body, key)).status, 200);
  });
});
