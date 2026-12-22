import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createCoreHarness, type Shipment } from "./helpers/core-integration";
import { waitForLifecycle } from "./helpers/lifecycle-wait";

// Deferred to C4.9.5/C4.9.6: real disposable PostgreSQL/PostGIS, real production app,
// deterministic inference transport. No training, real-model inference or external application DB.
test("AI-first production entrypoint uses canonical PostGIS snapshots and preserves read-only business state", { timeout: 60_000 }, async t => {
  let calls = 0, duration = 30;
  let held: { received: boolean; response: Promise<void> } | undefined;
  const inference = new EventEmitter();
  const settings = { AI_ETA_MODE: "ai-first", AI_ETA_ENABLED: "false", AI_ETA_URL: "http://eta.example",
    AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh", AI_ETA_TIMEOUT_MS: "1000", AI_ETA_MAX_IN_FLIGHT: "1" };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(settings)) { previous.set(key, process.env[key]); process.env[key] = value; }
  t.after(() => { for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const address = url instanceof Request ? url.url : String(url);
    if (!address.startsWith("http://eta.example/")) return nativeFetch(url, init);
    calls++;
    const body = JSON.parse(String(init?.body)) as { observations: Record<string, number>[] };
    for (const observation of body.observations) assert.deepEqual(Object.keys(observation).sort(),
      ["day_of_week", "distance_metres", "hour_of_day", "speed_kmh"]);
    if (held) {
      held.received = true;
      inference.emit("change");
      await held.response;
    }
    return Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: body.observations.map(() => ({ remaining_seconds: duration })) });
  });
  const h = await createCoreHarness(t, { productionApp: true });
  const { readAiEtaShadowDiagnostics } = require("../src/server") as typeof import("../src/server");
  assert.equal(readAiEtaShadowDiagnostics().mode, "ai-first");
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));
  const owner = await h.actor("CUSTOMER"), outsider = await h.actor("CUSTOMER"), dispatcher = await h.actor("DISPATCHER"), driver = await h.driver();
  const shipment = await h.inTransit(owner, driver, dispatcher), path = `/api/v1/shipments/${shipment.id}`;
  await h.db.query("UPDATE shipments SET promised_delivery_at=NOW()+interval '60 seconds' WHERE id=$1", [shipment.id]);
  const recordedAt = new Date(), eventId = randomUUID();
  const payload = { eventId, driverId: driver.driverId, shipmentId: shipment.id, latitude: 21.05, longitude: 105.8142,
    speedKmh: 36, sequenceNumber: 1, recordedAt: recordedAt.toISOString(), receivedAt: recordedAt.toISOString() };
  await h.db.query("INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,$3)", [eventId, driver.driverId, JSON.stringify(payload)]);
  await h.db.query(`INSERT INTO driver_location_history(gps_event_id,driver_id,shipment_id,location,speed_kmh,sequence_number,recorded_at)
    VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint(105.8142,21.05),4326)::geography,36,1,$4)`, [eventId, driver.driverId, shipment.id, recordedAt]);
  await h.db.query(`INSERT INTO driver_latest_locations(driver_id,event_id,shipment_id,recorded_at,sequence_number,payload)
    VALUES($1,$2,$3,$4,1,$5::jsonb)`, [driver.driverId, eventId, shipment.id, recordedAt, JSON.stringify(payload)]);
  type Read = Shipment & { etaSource: string; etaObservedAt: string | null; isOverdue: boolean };
  const before = await h.state(shipment.id);
  const detail = await h.request<Read>("GET", path, owner);
  assert.equal(detail.status, 200); assert.equal(detail.body.etaSource, "ai");
  assert.equal(detail.body.etaObservedAt, recordedAt.toISOString());
  assert.equal(Date.parse(detail.body.estimatedDeliveryAt!), recordedAt.getTime() + 30_000);
  assert.equal(detail.body.lateRisk, false); assert.equal(detail.body.isOverdue, false);
  const list = await h.request<{ data: Read[] }>("GET", "/api/v1/shipments", owner);
  const tracking = await h.request<Read>("GET", path + "/tracking", owner);
  assert.equal(list.body.data[0].etaSource, "ai"); assert.equal(tracking.body.etaSource, "ai");
  assert.equal(calls, 1, "cache is shared by real production routes");
  const found = await h.request<{ data: Read[]; total: number }>("GET", `/api/v1/shipments?q=${encodeURIComponent(shipment.trackingCode)}`, owner);
  assert.equal(found.body.total, 1); assert.equal(found.body.data[0]?.etaSource, "ai");
  const absent = await h.request<{ data: Read[]; total: number }>("GET", "/api/v1/shipments?q=not-a-matching-code", owner);
  assert.equal(absent.body.total, 0); assert.deepEqual(absent.body.data, []);
  const unauthorizedSearch = await h.request<{ total: number }>("GET", `/api/v1/shipments?q=${encodeURIComponent(shipment.trackingCode)}`, outsider);
  assert.equal(unauthorizedSearch.body.total, 0);

  assert.equal((await h.request("GET", path, outsider)).status, 403);
  assert.equal((await h.request("GET", path + "/tracking", null)).status, 401); assert.equal(calls, 1);
  assert.deepEqual(await h.state(shipment.id), before, "reads do not mutate business state or Outbox");

  duration = 7201;
  // New canonical measured time invalidates the cached prediction without a schema/model change.
  await h.db.query("UPDATE driver_latest_locations SET recorded_at=$2 WHERE driver_id=$1", [driver.driverId, new Date(recordedAt.getTime() + 1)]);
  const fallback = await h.request<Read>("GET", path, owner);
  assert.equal(fallback.body.etaSource, "rule"); assert.equal(fallback.body.lateRisk, true);
  assert.equal(fallback.body.isOverdue, false);
  await h.db.query("UPDATE driver_latest_locations SET recorded_at=NOW()-interval '31 seconds' WHERE driver_id=$1", [driver.driverId]);
  const stale = await h.request<Read>("GET", path, owner);
  assert.equal(stale.body.estimatedDeliveryAt, null); assert.equal(stale.body.etaSource, "unavailable"); assert.equal(stale.body.etaObservedAt, null);

  // Exercise the real SQL count/page when the only matching row leaves the filter.
  await h.db.query("UPDATE driver_latest_locations SET recorded_at=NOW() WHERE driver_id=$1", [driver.driverId]);
  duration = 30;
  let release!: () => void;
  const gate = held = { received: false, response: new Promise<void>(resolve => { release = resolve; }) };
  const beforeFiltered = calls;
  const pending = h.request<{ data: Read[]; total: number; limit: number; offset: number }>(
    "GET", "/api/v1/shipments?status=IN_TRANSIT&limit=1&offset=0", owner,
  );
  void pending.catch(() => undefined);
  try {
    await waitForLifecycle(inference, () => gate.received, "filtered List inference");
    await h.db.query("UPDATE shipments SET current_status='DELIVERED',delivered_at=NOW(),version=version+1 WHERE id=$1", [shipment.id]);
  } finally {
    held = undefined;
    release();
  }
  const filtered = await pending;
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body, { data: [], total: 0, limit: 1, offset: 0, role: "CUSTOMER" });
  assert.equal(calls, beforeFiltered + 1);
  const terminal = await h.request<Read>("GET", path, owner);
  assert.equal(terminal.body.etaSource, "unavailable"); assert.equal(terminal.body.lateRisk, false); assert.equal(terminal.body.isOverdue, false);
  const count = calls;
  const complete = await fetch(h.base + path + "/tracking/stream", { headers: { Authorization: `Bearer ${owner.token}` } });
  assert.match(await complete.text(), /event: complete/); assert.equal(calls, count);

  const newer = await h.createShipment(outsider);
  await h.db.query("UPDATE shipments SET created_at=now()-interval '1 day' WHERE id=$1", [shipment.id]);
  await h.db.query(
    "UPDATE shipment_events SET occurred_at=now()+interval '1 second' WHERE shipment_id=$1 AND event_type='SHIPMENT_STATUS_CHANGED'",
    [shipment.id]);
  const ordered = "/api/v1/shipments?limit=1&sort=latest-status-event";
  const first = await h.request<{ data: Read[]; total: number }>("GET", ordered, dispatcher);
  const second = await h.request<{ data: Read[]; total: number }>("GET", ordered + "&offset=1", dispatcher);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body.total, 2);
  assert.equal(second.body.total, 2);
  assert.deepEqual([first.body.data[0].id, second.body.data[0].id], [shipment.id, newer.id]);
});
