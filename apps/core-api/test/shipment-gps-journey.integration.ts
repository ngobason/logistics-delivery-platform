import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createCoreHarness, expectError, type Actor, type Driver } from "./helpers/core-integration";

type Journey = {
  shipmentId: string;
  points: { latitude: number; longitude: number; recordedAt: string; sequenceNumber: number }[];
  total: number;
  limit: number;
  offset: number;
};

test("GPS Journey read API", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t, { productionApp: true });
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));

  const customer = await h.actor("CUSTOMER");
  const otherCustomer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const admin = await h.actor("ADMIN");
  const driver = await h.driver();
  const otherDriver = await h.driver();
  const shipment = await h.inTransit(customer, driver, dispatcher);
  const otherShipment = await h.assign(await h.createShipment(otherCustomer), otherDriver, dispatcher);
  const path = `/api/v1/shipments/${shipment.id}/tracking/journey`;

  async function insertPoint(input: {
    eventId: string; shipmentId: string; driverId: string; latitude: number; longitude: number;
    sequenceNumber: number; recordedAt: Date;
  }) {
    const receivedAt = new Date().toISOString();
    const payload = {
      eventId: input.eventId, eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1,
      driverId: input.driverId, shipmentId: input.shipmentId, receivedAt,
      data: { latitude: input.latitude, longitude: input.longitude, speedKmh: 25, heading: 90,
        sequenceNumber: input.sequenceNumber, recordedAt: input.recordedAt.toISOString() },
    };
    await h.db.query(
      "INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,$3::jsonb)",
      [input.eventId, input.driverId, JSON.stringify(payload)],
    );
    await h.db.query(
      `INSERT INTO driver_location_history
         (gps_event_id,driver_id,shipment_id,location,speed_kmh,heading,sequence_number,recorded_at,received_at)
       VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,25,90,$6,$7,$8)`,
      [input.eventId, input.driverId, input.shipmentId, input.longitude, input.latitude,
        input.sequenceNumber, input.recordedAt, receivedAt],
    );
  }

  const start = Date.parse(shipment.createdAt);
  const firstTime = new Date(start + 1_000);
  const secondTime = new Date(start + 2_000);
  const tieA = "00000000-0000-4000-8000-000000000001";
  const tieB = "00000000-0000-4000-8000-000000000002";
  await insertPoint({ eventId: tieB, shipmentId: shipment.id, driverId: driver.driverId,
    latitude: 21.002, longitude: 105.002, sequenceNumber: 4, recordedAt: firstTime });
  await insertPoint({ eventId: randomUUID(), shipmentId: shipment.id, driverId: driver.driverId,
    latitude: 21.003, longitude: 105.003, sequenceNumber: 8, recordedAt: secondTime });
  await insertPoint({ eventId: tieA, shipmentId: shipment.id, driverId: driver.driverId,
    latitude: 21.001, longitude: 105.001, sequenceNumber: 4, recordedAt: firstTime });
  await insertPoint({ eventId: randomUUID(), shipmentId: otherShipment.id, driverId: otherDriver.driverId,
    latitude: 22.001, longitude: 106.001, sequenceNumber: 1, recordedAt: firstTime });
  // A malformed cross-assignment row must not leak through the read endpoint.
  await insertPoint({ eventId: randomUUID(), shipmentId: shipment.id, driverId: otherDriver.driverId,
    latitude: 23.001, longitude: 107.001, sequenceNumber: 1, recordedAt: firstTime });

  await t.test("returns only assigned-driver points in stable chronological order with default paging", async () => {
    const response = await h.request<Journey>("GET", path, customer);
    assert.equal(response.status, 200);
    assert.equal(response.body.shipmentId, shipment.id);
    assert.equal(response.body.total, 3);
    assert.equal(response.body.limit, 500);
    assert.equal(response.body.offset, 0);
    assert.deepEqual(response.body.points.map(point => [point.latitude, point.longitude, point.sequenceNumber]), [
      [21.001, 105.001, 4], [21.002, 105.002, 4], [21.003, 105.003, 8],
    ]);
    assert.deepEqual(response.body.points.map(point => point.recordedAt), [
      firstTime.toISOString(), firstTime.toISOString(), secondTime.toISOString(),
    ]);
  });

  await t.test("supports bounded limit/offset and keeps total independent of the page", async () => {
    const page = await h.request<Journey>("GET", `${path}?limit=2&offset=1`, customer);
    assert.equal(page.status, 200);
    assert.equal(page.body.total, 3);
    assert.equal(page.body.limit, 2);
    assert.equal(page.body.offset, 1);
    assert.deepEqual(page.body.points.map(point => point.latitude), [21.002, 21.003]);

    const beyond = await h.request<Journey>("GET", `${path}?limit=1&offset=99`, customer);
    assert.equal(beyond.status, 200);
    assert.deepEqual(beyond.body.points, []);
    assert.equal(beyond.body.total, 3);
  });

  await t.test("rejects invalid shipment IDs and pagination values", async () => {
    for (const query of [
      "?limit=0", "?limit=1001", "?limit=-1", "?limit=1.5", "?limit=abc",
      "?limit=1&limit=2", "?offset=-1", "?offset=2147483648", "?offset=1x",
      "?offset=1&offset=2",
    ]) {
      expectError(await h.request("GET", path + query, customer), 400, "INVALID_REQUEST");
    }
    expectError(await h.request("GET", "/api/v1/shipments/not-a-uuid/tracking/journey", customer), 400, "INVALID_REQUEST");
    expectError(await h.request("GET", `/api/v1/shipments/${randomUUID()}/tracking/journey`, customer), 404, "NOT_FOUND");
  });

  await t.test("applies existing authentication and shipment authorization", async () => {
    const inactive = await h.actor("CUSTOMER", false);
    const wrongDriver: Driver = await h.driver();
    const request = (actor: Actor | string | null) => h.request<Journey>("GET", path, actor);
    expectError(await request(null), 401, "UNAUTHORIZED");
    expectError(await request(h.sign(customer.id, {}, 600, "wrong-secret")), 401, "UNAUTHORIZED");
    expectError(await request(inactive), 401, "UNAUTHORIZED");
    expectError(await request(otherCustomer), 403, "FORBIDDEN");
    expectError(await request(wrongDriver), 403, "FORBIDDEN");
    for (const actor of [customer, driver, dispatcher, admin]) {
      assert.equal((await request(actor)).status, 200);
    }
  });

  await t.test("returns an empty journey for an accessible shipment without assigned GPS", async () => {
    const unassigned = await h.createShipment(customer);
    const response = await h.request<Journey>("GET",
      `/api/v1/shipments/${unassigned.id}/tracking/journey`, customer);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, {
      shipmentId: unassigned.id, points: [], total: 0, limit: 500, offset: 0,
    });
  });

  await t.test("retains valid history after delivery and excludes points outside shipment lifetime", async () => {
    for (const status of ["DELIVERED", "FAILED_DELIVERY"] as const) {
      const terminalDriver = await h.driver();
      const terminalShipment = await h.inTransit(customer, terminalDriver, dispatcher);
      const validAt = new Date(Date.parse(terminalShipment.createdAt) + 1);
      await insertPoint({ eventId: randomUUID(), shipmentId: terminalShipment.id,
        driverId: terminalDriver.driverId, latitude: 21.25, longitude: 105.25,
        sequenceNumber: 1, recordedAt: validAt });
      const terminalResponse = await h.request("PATCH", `/api/v1/shipments/${terminalShipment.id}/status`,
        terminalDriver, { newStatus: status, expectedVersion: terminalShipment.version,
          ...(status === "FAILED_DELIVERY" ? { reason: "Recipient unavailable" } : {}) });
      assert.equal(terminalResponse.status, 200);

      const terminalTimestamp = status === "DELIVERED"
  ? terminalResponse.body.deliveredAt
  : terminalResponse.body.updatedAt;

assert.ok(terminalTimestamp, "Terminal timestamp must be present");

const terminalAt = Date.parse(terminalTimestamp);
assert.ok(Number.isFinite(terminalAt), "Terminal timestamp must be valid");
      await insertPoint({ eventId: randomUUID(), shipmentId: terminalShipment.id,
        driverId: terminalDriver.driverId, latitude: 22.25, longitude: 106.25,
        sequenceNumber: 2, recordedAt: new Date(terminalAt + 1000) });

      const response = await h.request<Journey>("GET",
        `/api/v1/shipments/${terminalShipment.id}/tracking/journey`, customer);
      assert.equal(response.status, 200);
      assert.equal(response.body.total, 1);
      assert.deepEqual(response.body.points.map(point => [point.latitude, point.longitude]), [[21.25, 105.25]]);
    }
  });

  await t.test("reading journey does not mutate shipment, business history, outbox or GPS rows", async () => {
    const shipmentBefore = await h.state(shipment.id);
    const gpsBefore = await h.db.query(`SELECT
      (SELECT count(*)::int FROM driver_location_history WHERE shipment_id=$1) AS history,
      (SELECT count(*)::int FROM gps_processed_events) AS ledger,
      (SELECT count(*)::int FROM driver_latest_locations) AS latest`, [shipment.id]);
    const eventCount = await h.db.query("SELECT count(*)::int AS count FROM shipment_events");
    assert.equal((await h.request("GET", path, dispatcher)).status, 200);
    assert.deepEqual(await h.state(shipment.id), shipmentBefore);
    assert.deepEqual((await h.db.query(`SELECT
      (SELECT count(*)::int FROM driver_location_history WHERE shipment_id=$1) AS history,
      (SELECT count(*)::int FROM gps_processed_events) AS ledger,
      (SELECT count(*)::int FROM driver_latest_locations) AS latest`, [shipment.id])).rows,
      gpsBefore.rows);
    assert.deepEqual((await h.db.query("SELECT count(*)::int AS count FROM shipment_events")).rows, eventCount.rows);
  });
});
