import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createCoreHarness, expectError } from "./helpers/core-integration";

// SS-TASK-08 / SS-AC-01..13. Failed delivery is the existing UC03 terminal edge;
// this does not implement automatic late assessment or the UC06 history API.
test("UC03 HTTP/DB integration", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  const customer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const admin = await h.actor("ADMIN");
  const path = (id: string) => `/api/v1/shipments/${id}/status`;

  await t.test("SS-AC-01/02/03/13: pickup -> transit -> delivery commits each version, history and Outbox", async () => {
    const candidate = await h.driver();
    let shipment = await h.assign(await h.createShipment(customer), candidate, dispatcher);
    for (const newStatus of ["PICKED_UP", "IN_TRANSIT", "DELIVERED"]) {
      const from = shipment.currentStatus;
      const version = shipment.version;
      const key = randomUUID();
      const result = await h.request("PATCH", path(shipment.id), candidate,
        { newStatus, expectedVersion: version }, key);
      assert.equal(result.status, 200);
      shipment = result.body;
      assert.equal(shipment.currentStatus, newStatus);
      assert.equal(shipment.version, version + 1);
      assert.equal(shipment.deliveredAt !== null, newStatus === "DELIVERED");
      const state = await h.state(shipment.id);
      assert.equal(state.shipment.current_status, newStatus);
      assert.equal(state.events.length, shipment.version + 1);
      assert.equal(state.outbox.length, shipment.version + 1);
      assert.equal(state.driver.availability_status, newStatus === "DELIVERED" ? "AVAILABLE" : "BUSY");
      await h.assertEvent(key, shipment, "SHIPMENT_STATUS_CHANGED", "shipment.status.changed", from, newStatus, {
        fromStatus: from, toStatus: newStatus, actorId: candidate.id, reason: null,
      });
    }
    assert.ok(Number.isFinite(Date.parse(shipment.deliveredAt!)));
  });

  await t.test("SS-AC-04/13: failed delivery stores trimmed reason, null deliveredAt and releases BUSY Driver", async () => {
    const candidate = await h.driver();
    const shipment = await h.inTransit(customer, candidate, dispatcher);
    const key = randomUUID();
    const result = await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "FAILED_DELIVERY", expectedVersion: 3, reason: "  Test recipient unavailable  " }, key);
    assert.equal(result.status, 200);
    assert.equal(result.body.currentStatus, "FAILED_DELIVERY");
    assert.equal(result.body.version, 4);
    assert.equal(result.body.deliveredAt, null);
    assert.equal((await h.state(shipment.id)).driver.availability_status, "AVAILABLE");
    await h.assertEvent(key, result.body, "SHIPMENT_STATUS_CHANGED", "shipment.status.changed", "IN_TRANSIT", "FAILED_DELIVERY", {
      fromStatus: "IN_TRANSIT", toStatus: "FAILED_DELIVERY", actorId: candidate.id, reason: "Test recipient unavailable",
    });
    const before = await h.state(shipment.id);
    expectError(await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "DELIVERED", expectedVersion: 4 }), 409, "INVALID_TRANSITION");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("SS-AC-06: deny wrong role/Driver, inactive and invalid identities without any writes", async () => {
    const candidate = await h.driver();
    const shipment = await h.assign(await h.createShipment(customer), candidate, dispatcher);
    const before = await h.state(shipment.id);
    const body = { newStatus: "PICKED_UP", expectedVersion: 1 };
    for (const user of [customer, dispatcher, await h.driver(), h.sign(customer.id, { role: "ADMIN" })]) {
      expectError(await h.request("PATCH", path(shipment.id), user, body), 403, "FORBIDDEN");
    }
    for (const token of [null, h.sign(candidate.id, {}, -1), h.sign(candidate.id, {}, 600, "wrong-test-secret"),
      h.sign(randomUUID()), await h.actor("DRIVER", false)]) {
      expectError(await h.request("PATCH", path(shipment.id), token, body), 401, "UNAUTHORIZED");
    }
    assert.deepEqual(await h.state(shipment.id), before);
    const allowed = await h.request("PATCH", path(shipment.id), admin, body);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.currentStatus, "PICKED_UP");
  });

  await t.test("SS-AC-07: strict payload, keys, UUID, version and failure-reason validation", async () => {
    const candidate = await h.driver();
    const shipment = await h.inTransit(customer, candidate, dispatcher);
    const before = await h.state(shipment.id);
    const valid = { newStatus: "FAILED_DELIVERY", expectedVersion: 3, reason: "Test reason" };
    for (const body of [
      { newStatus: "FAILED_DELIVERY", expectedVersion: 3 }, { ...valid, reason: " " },
      { ...valid, reason: "x".repeat(1001) }, { ...valid, reason: 1 },
      { ...valid, expectedVersion: -1 }, { ...valid, expectedVersion: 1.5 },
      { ...valid, expectedVersion: "3" }, { ...valid, extra: true },
      { newStatus: "DELIVERED" }, ...["CREATED", "ASSIGNED", "LATE_RISK"].map(newStatus => ({ ...valid, newStatus })),
    ]) {
      expectError(await h.request("PATCH", path(shipment.id), candidate, body), 400, "INVALID_REQUEST");
    }
    for (const key of [null, " ", "x".repeat(129)]) {
      expectError(await h.request("PATCH", path(shipment.id), candidate, valid, key), 400, "INVALID_REQUEST");
    }
    expectError(await h.request("PATCH", path("invalid"), candidate, valid), 400, "INVALID_REQUEST");
    expectError(await h.request("PATCH", path(randomUUID()), admin, valid), 404, "NOT_FOUND");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("SS-AC-05/08: reject skipped edges, terminal updates and stale versions without history/Outbox writes", async () => {
    const candidate = await h.driver();
    let shipment = await h.createShipment(customer);
    expectError(await h.request("PATCH", path(shipment.id), admin,
      { newStatus: "PICKED_UP", expectedVersion: 0 }), 409, "INVALID_TRANSITION");
    shipment = await h.assign(shipment, candidate, dispatcher);
    let before = await h.state(shipment.id);
    for (const newStatus of ["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"]) {
      expectError(await h.request("PATCH", path(shipment.id), candidate,
        { newStatus, expectedVersion: 1, reason: "Test reason" }), 409, "INVALID_TRANSITION");
    }
    expectError(await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "PICKED_UP", expectedVersion: 0 }), 409, "VERSION_CONFLICT");
    assert.deepEqual(await h.state(shipment.id), before);
    const pickedUp = await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "PICKED_UP", expectedVersion: 1 });
    assert.equal(pickedUp.status, 200);
    before = await h.state(shipment.id);
    for (const newStatus of ["DELIVERED", "FAILED_DELIVERY"]) {
      expectError(await h.request("PATCH", path(shipment.id), candidate,
        { newStatus, expectedVersion: 2, reason: "Test reason" }), 409, "INVALID_TRANSITION");
    }
    assert.deepEqual(await h.state(shipment.id), before);
    assert.equal((await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "IN_TRANSIT", expectedVersion: 2 })).status, 200);
    assert.equal((await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "DELIVERED", expectedVersion: 3 })).status, 200);
    before = await h.state(shipment.id);
    expectError(await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "FAILED_DELIVERY", expectedVersion: 4, reason: "Test reason" }), 409, "INVALID_TRANSITION");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("SS-AC-09/10: replay returns current state; actor/payload/cross-operation key reuse conflicts", async () => {
    const createKey = randomUUID();
    const candidate = await h.driver();
    const shipment = await h.assign(await h.createShipment(customer, {}, createKey), candidate, dispatcher);
    const key = randomUUID();
    const body = { newStatus: "PICKED_UP", expectedVersion: 1 };
    expectError(await h.request("PATCH", path(shipment.id), candidate, body, createKey), 409, "IDEMPOTENCY_CONFLICT");
    assert.equal((await h.request("PATCH", path(shipment.id), candidate, body, key)).status, 200);
    const progressed = await h.request("PATCH", path(shipment.id), candidate,
      { newStatus: "IN_TRANSIT", expectedVersion: 2 });
    assert.equal(progressed.status, 200);
    const before = await h.state(shipment.id);
    const replay = await h.request("PATCH", path(shipment.id), candidate, body, key);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, progressed.body);
    for (const changed of [{ ...body, newStatus: "IN_TRANSIT" }, { ...body, expectedVersion: 2 }, { ...body, reason: "different" }]) {
      expectError(await h.request("PATCH", path(shipment.id), candidate, changed, key), 409, "IDEMPOTENCY_CONFLICT");
    }
    expectError(await h.request("PATCH", path(shipment.id), admin, body, key), 409, "IDEMPOTENCY_CONFLICT");
    assert.deepEqual(await h.state(shipment.id), before);
  });

  await t.test("DE-F01 / DE-AC-04: exact failure replay requires current shipment authorization", async () => {
    const formerAdmin = await h.actor("ADMIN");
    const candidate = await h.driver();
    const shipment = await h.inTransit(customer, candidate, dispatcher);
    const key = randomUUID();
    const body = { newStatus: "FAILED_DELIVERY", expectedVersion: shipment.version, reason: "Test reason" };
    const first = await h.request("PATCH", path(shipment.id), formerAdmin, body, key);
    assert.equal(first.status, 200);
    assert.equal(first.body.currentStatus, "FAILED_DELIVERY");
    assert.equal(first.body.version, shipment.version + 1);
    await h.db.query("UPDATE users SET role = 'DRIVER' WHERE id = $1", [formerAdmin.id]);

    const before = await h.state(shipment.id);
    const counts = await h.counts();
    const replay = await h.request<unknown>("PATCH", path(shipment.id), formerAdmin, body, key);
    assert.equal(replay.status, 403);
    assert.deepEqual(replay.body, { code: "FORBIDDEN", message: "Driver is not assigned to this shipment" });
    assert.deepEqual(await h.state(shipment.id), before);
    assert.deepEqual(await h.counts(), counts);
  });

  await t.test("DE-F02 / DE-AC-06: uppercase failure replay preserves the stored fingerprint and writes once", async () => {
    let candidate = await h.driver();
    let shipment = await h.inTransit(customer, candidate, dispatcher);
    // An all-digit UUID would make the two spellings identical.
    while (shipment.id === shipment.id.toUpperCase()) {
      candidate = await h.driver();
      shipment = await h.inTransit(customer, candidate, dispatcher);
    }
    const uppercaseId = shipment.id.toUpperCase();
    const key = randomUUID();
    const reason = "Test reason";
    const body = { newStatus: "FAILED_DELIVERY", expectedVersion: shipment.version, reason };
    const counts = await h.counts();
    const first = await h.request("PATCH", path(uppercaseId), candidate, body, key);
    assert.equal(first.status, 200);
    assert.equal(first.body.currentStatus, "FAILED_DELIVERY");
    assert.equal(first.body.version, shipment.version + 1);
    const committed = await h.state(shipment.id);
    const event = committed.events.find((row: { idempotency_key: string }) => row.idempotency_key === key);
    assert.ok(event);
    assert.equal(event.payload.reason, reason);
    const historicalHash = createHash("sha256")
      .update(JSON.stringify({ actorId: candidate.id, shipmentId: uppercaseId, ...body }))
      .digest("hex");
    assert.equal(event.payload.requestHash, historicalHash);

    const replay = await h.request("PATCH", path(uppercaseId), candidate, body, key);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, first.body);
    assert.deepEqual(await h.state(shipment.id), committed);
    assert.deepEqual(await h.counts(), { ...counts, events: counts.events + 1, outbox: counts.outbox + 1 });
  });

  await t.test("SS-AC-08: competing terminal commands on one version cannot both commit", async () => {
    const candidate = await h.driver();
    const shipment = await h.inTransit(customer, candidate, dispatcher);
    const before = await h.counts();
    const results = await h.concurrent("SELECT id FROM shipments WHERE id=$1 FOR UPDATE", [shipment.id], [
      () => h.request("PATCH", path(shipment.id), candidate, { newStatus: "DELIVERED", expectedVersion: 3 }),
      () => h.request("PATCH", path(shipment.id), candidate,
        { newStatus: "FAILED_DELIVERY", expectedVersion: 3, reason: "Test reason" }),
    ]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    expectError(results.find(r => r.status === 409)!, 409, "VERSION_CONFLICT");
    const winner = results.find(r => r.status === 200)!.body;
    const state = await h.state(shipment.id);
    assert.equal(state.shipment.current_status, winner.currentStatus);
    assert.equal(state.shipment.version, 4);
    assert.equal(state.shipment.delivered_at !== null, winner.currentStatus === "DELIVERED");
    assert.equal(state.driver.availability_status, "AVAILABLE");
    assert.deepEqual(await h.counts(), { ...before, events: before.events + 1, outbox: before.outbox + 1 });
  });

  await t.test("SS-AC-09: overlapping identical status retries commit once", async () => {
    const candidate = await h.driver();
    const shipment = await h.assign(await h.createShipment(customer), candidate, dispatcher);
    const key = randomUUID();
    const results = await h.concurrent("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [key], [
      () => h.request("PATCH", path(shipment.id), candidate, { newStatus: "PICKED_UP", expectedVersion: 1 }, key),
      () => h.request("PATCH", path(shipment.id), candidate, { newStatus: "PICKED_UP", expectedVersion: 1 }, key),
    ]);
    assert.deepEqual(results.map(r => r.status), [200, 200]);
    assert.deepEqual(results[0].body, results[1].body);
    const state = await h.state(shipment.id);
    assert.equal(state.shipment.version, 2);
    assert.equal(state.events.length, 3);
    assert.equal(state.outbox.length, 3);
  });

  await t.test("SS-AC-11 / DE-F03: terminal Outbox failure rolls back all writes and logs a fixed diagnostic", async st => {
    const candidate = await h.driver();
    const shipment = await h.inTransit(customer, candidate, dispatcher);
    const key = randomUUID();
    const body = { newStatus: "DELIVERED", expectedVersion: 3 };
    const before = await h.state(shipment.id);
    // The existing Outbox fault trigger supplies a synthetic marker in the PostgreSQL error.
    const diagnostic = st.mock.method(console, "error", () => {});
    try {
      expectError(await h.failOutbox("SHIPMENT_STATUS_CHANGED", () =>
        h.request("PATCH", path(shipment.id), candidate, body, key)), 500, "INTERNAL_ERROR");
    } finally {
      diagnostic.mock.restore();
    }
    assert.deepEqual(await h.state(shipment.id), before);
    const retry = await h.request("PATCH", path(shipment.id), candidate, body, key);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.version, 4);
    assert.equal((await h.state(shipment.id)).events.length, 5);
    assert.deepEqual(diagnostic.mock.calls.map(call => call.arguments), [["Update shipment status failed"]]);
  });

  await t.test("SS-AC-12: finishing a shipment never makes an OFFLINE Driver AVAILABLE", async () => {
    for (const newStatus of ["DELIVERED", "FAILED_DELIVERY"]) {
      const candidate = await h.driver();
      const shipment = await h.inTransit(customer, candidate, dispatcher);
      await h.db.query("UPDATE drivers SET availability_status='OFFLINE' WHERE id=$1", [candidate.driverId]);
      const result = await h.request("PATCH", path(shipment.id), candidate,
        { newStatus, expectedVersion: 3, ...(newStatus === "FAILED_DELIVERY" ? { reason: "Test reason" } : {}) });
      assert.equal(result.status, 200);
      assert.equal((await h.state(shipment.id)).driver.availability_status, "OFFLINE");
    }
  });
});
