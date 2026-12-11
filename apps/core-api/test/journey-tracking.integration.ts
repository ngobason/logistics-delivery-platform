import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createCoreHarness } from "./helpers/core-integration";

test("Journey cursor and shared Tracking ETA through production routes", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t, { productionApp: true });
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));
  const owner = await h.actor("CUSTOMER"), stranger = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER"), admin = await h.actor("ADMIN");
  const driver = await h.driver(), previousDriver = await h.driver();
  const shipment = await h.inTransit(owner, driver, dispatcher);
  const path = `/api/v1/shipments/${shipment.id}`;
  const start = Date.now() - 10_000;
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
  async function point(eventId: string, time: string, seq: number, driverId = driver.driverId) {
    await h.db.query(`INSERT INTO driver_location_history
      (gps_event_id,driver_id,shipment_id,location,sequence_number,recorded_at,speed_kmh)
      VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint(105.8142,21.05),4326)::geography,$4,$5,36)`,
      [eventId, driverId, shipment.id, seq, time]);
  }
  const stamp = new Date(start).toISOString();
  await point(ids[2], stamp, 2);
  await point(ids[0], stamp, 1, previousDriver.driverId);
  await point(ids[1], stamp, 1);
  type Page = { shipmentId: string; points: { eventId: string; driverId: string }[]; limit: number; nextCursor: string | null };
  const emptyShipment = await h.createShipment(owner);
  const empty = await h.request<Page>("GET", `/api/v1/shipments/${emptyShipment.id}/journey`, owner);
  assert.deepEqual(empty.body.points, []);
  assert.equal(empty.body.nextCursor, null);
  assert.equal((await h.request("GET", "/api/v1/shipments/not-a-uuid/journey", owner)).status, 400);
  assert.equal((await h.request("GET", `/api/v1/shipments/${randomUUID()}/journey`, owner)).status, 404);
  const before = await h.state(shipment.id);
  for (const actor of [owner, driver, dispatcher, admin]) {
    const page = await h.request<Page>("GET", path + "/journey?limit=1", actor);
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.points.map(p => p.eventId), [ids[0]]);
  }
  for (const actor of [stranger, previousDriver]) assert.equal((await h.request("GET", path + "/journey", actor)).status, 403);
  assert.equal((await h.request("GET", path + "/journey", null)).status, 401);
  for (const query of ["limit=0", "limit=101", "limit=1&limit=2", "cursor=bad", "limit=1.5"]) {
    assert.equal((await h.request("GET", path + "/journey?" + query, owner)).status, 400);
  }
  const first = await h.request<Page>("GET", path + "/journey?limit=1", owner);
  await point(randomUUID(), new Date(start - 1000).toISOString(), 0);
  assert.equal((await h.request("GET", `/api/v1/shipments/${emptyShipment.id}/journey?cursor=${first.body.nextCursor}`, owner)).status, 400);
  const second = await h.request<Page>("GET", path + "/journey?limit=1&cursor=" + first.body.nextCursor, owner);
  assert.deepEqual(second.body.points.map(p => p.eventId), [ids[1]]);
  const third = await h.request<Page>("GET", path + "/journey?limit=1&cursor=" + second.body.nextCursor, owner);
  assert.deepEqual(third.body.points.map(p => p.eventId), [ids[2]]);
  assert.equal(third.body.nextCursor, null);
  assert.equal((await h.request<Page>("GET", path + "/journey", owner)).body.points.length, 4);
  assert.deepEqual(await h.state(shipment.id), before);
  await h.db.query(`INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,'{}')`, [ids[2], driver.driverId]);
  await h.db.query(`INSERT INTO driver_latest_locations(driver_id,event_id,shipment_id,recorded_at,sequence_number,payload)
    VALUES($1,$2,$3,$4,2,$5::jsonb)`, [driver.driverId, ids[2], shipment.id, stamp,
    JSON.stringify({ latitude:21.05,longitude:105.8142,speedKmh:36 })]);
  await h.db.query("UPDATE shipments SET estimated_delivery_at='2000-01-01' WHERE id=$1", [shipment.id]);
  const detail = await h.request<{ estimatedDeliveryAt: string }>("GET", path, owner);
  const tracking = await h.request<{ estimatedDeliveryAt: string }>("GET", path + "/tracking", owner);
  assert.equal(tracking.status, 200);
  assert.ok(detail.body.estimatedDeliveryAt && tracking.body.estimatedDeliveryAt);
  assert.ok(Math.abs(Date.parse(detail.body.estimatedDeliveryAt) - Date.parse(tracking.body.estimatedDeliveryAt)) < 2000);
  // Preserve sub-millisecond continuation even when event-ID order is reversed.
  const microBase = new Date(start + 1000).toISOString().slice(0, -1);
  const microIds = [randomUUID(), randomUUID()].sort().reverse();
  await point(microIds[0], microBase + "001Z", 0);
  await point(microIds[1], microBase + "002Z", 0);
  const preceding = await h.request<Page>("GET", path + "/journey?limit=4", owner);
  const microFirst = await h.request<Page>("GET", path + "/journey?limit=1&cursor=" + preceding.body.nextCursor, owner);
  const microSecond = await h.request<Page>("GET", path + "/journey?limit=1&cursor=" + microFirst.body.nextCursor, owner);
  assert.deepEqual([microFirst.body.points[0].eventId, microSecond.body.points[0].eventId], microIds);
  process.env.RABBITMQ_URL = "amqp://gps_test:gps_test_local@127.0.0.1:55672";
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(h.base + path + "/tracking/stream", {
    headers: { Authorization: "Bearer " + owner.token }, signal: controller.signal,
  });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  let buffer = "";
  async function frame() {
    while (true) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const raw = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const data = raw.split("\n").find(line => line.startsWith("data: "));
        if (data) return JSON.parse(data.slice(6));
      } else {
        const value = await Promise.race([reader.read(), new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("SSE frame timeout")), 10_000); timer.unref();
        })]);
        assert.equal(value.done, false); buffer += new TextDecoder().decode(value.value);
      }
    }
  }
  assert.ok((await frame()).estimatedDeliveryAt);
  const nextId = randomUUID(), nextTime = new Date().toISOString();
  await point(nextId, nextTime, 3);
  await h.db.query("UPDATE driver_latest_locations SET event_id=$1,recorded_at=$2,sequence_number=3 WHERE driver_id=$3", [ids[2], nextTime, driver.driverId]);
  const update = require("../src/tracking-updates") as typeof import("../src/tracking-updates");
  await update.publishTrackingUpdate({ eventId:nextId,driverId:driver.driverId,shipmentId:shipment.id,
    latitude:21.05,longitude:105.8142,speedKmh:36,sequenceNumber:3,recordedAt:nextTime,receivedAt:nextTime });
  const pushed = await frame();
  assert.equal(pushed.location.eventId, nextId);
  assert.ok(pushed.estimatedDeliveryAt);
  await h.db.query("UPDATE shipments SET current_status='DELIVERED',delivered_at=now() WHERE id=$1", [shipment.id]);
  const completed = await frame();
  assert.equal(completed.complete, true);
  assert.equal(completed.estimatedDeliveryAt, null);
  controller.abort(); await reader.cancel().catch(() => undefined);
  await h.db.query("UPDATE driver_latest_locations SET recorded_at=now()-interval '1 minute' WHERE driver_id=$1", [driver.driverId]);
  assert.equal((await h.request<{estimatedDeliveryAt: null}>("GET", path + "/tracking", owner)).body.estimatedDeliveryAt, null);
});
