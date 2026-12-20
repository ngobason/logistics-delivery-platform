import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCoreHarness, type Shipment } from "./helpers/core-integration";

test("authorized Core REST shadow reads reach the frozen model without changing rule ETA", { timeout: 60_000 }, async t => {
  const previous = new Map<string, string | undefined>();
  const settings = { AI_ETA_ENABLED: "true", AI_ETA_URL: "http://127.0.0.1:8000",
    AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh", AI_ETA_TIMEOUT_MS: "50", AI_ETA_MAX_IN_FLIGHT: "1" };
  for (const [key, value] of Object.entries(settings)) { previous.set(key, process.env[key]); process.env[key] = value; }
  t.after(() => { for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const ready = await fetch("http://127.0.0.1:8000/readyz", { signal: AbortSignal.timeout(3000) });
  assert.equal(ready.status, 200, "user-owned frozen model must already be ready");
  const h = await createCoreHarness(t, { productionApp: true });
  const { readAiEtaShadowDiagnostics } = require("../src/server") as typeof import("../src/server");
  const { closeTrackingCache } = require("../src/tracking-cache") as typeof import("../src/tracking-cache");
  const { pool } = require("../src/db") as typeof import("../src/db");
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));
  const customer = await h.actor("CUSTOMER");
  const outsider = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const driver = await h.driver();
  const shipment = await h.inTransit(customer, driver, dispatcher);
  const path = `/api/v1/shipments/${shipment.id}`;
  const list = "/api/v1/shipments";
  const check = async (actor = customer) => {
    const detail = await h.request<Shipment & { isOverdue: boolean }>("GET", path, actor);
    assert.equal(detail.status, 200);
    return detail.body;
  };
  const initial = await check();
  assert.equal(initial.estimatedDeliveryAt, null);
  assert.equal(readAiEtaShadowDiagnostics().outcomes.ok, undefined);
  const eventId = randomUUID();
  const recordedAt = new Date();
  const payload = { eventId, driverId: driver.driverId, shipmentId: shipment.id,
    longitude: 105.8142, latitude: 21.05, speedKmh: 36, sequenceNumber: 1,
    recordedAt: recordedAt.toISOString(), receivedAt: recordedAt.toISOString() };
  await h.db.query("INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,$3)",
    [eventId, driver.driverId, JSON.stringify(payload)]);
  await h.db.query(`INSERT INTO driver_location_history
    (gps_event_id,driver_id,shipment_id,location,speed_kmh,sequence_number,recorded_at,received_at)
    VALUES ($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,36,1,$6,$6)`,
  [eventId, driver.driverId, shipment.id, payload.longitude, payload.latitude, recordedAt]);
  await h.db.query(`INSERT INTO driver_latest_locations
    (driver_id,event_id,shipment_id,recorded_at,sequence_number,payload) VALUES ($1,$2,$3,$4,1,$5)`,
  [driver.driverId, eventId, shipment.id, recordedAt, JSON.stringify(payload)]);
  const successes = () => readAiEtaShadowDiagnostics().outcomes.ok?.count ?? 0;
  const outcomes = () => JSON.stringify(readAiEtaShadowDiagnostics().outcomes);
  async function expectModelSuccess(before: number) {
    for (let attempt = 0; attempt < 20 && successes() <= before; attempt++) await delay(25);
    assert.ok(successes() > before, "Core must record a successful actual frozen-model response");
  }
  let before = successes();
  const detail = await check();
  assert.ok(detail.estimatedDeliveryAt);
  assert.equal(detail.lateRisk, false);
  assert.equal(detail.isOverdue, false);
  await expectModelSuccess(before);
  before = successes();
  const page = await h.request<{ data: Shipment[] }>("GET", list, customer);
  assert.equal(page.status, 200);
  const listedShipment = page.body.data.find(row => row.id === shipment.id);
  assert.ok(listedShipment, "Authorized list must contain the expected shipment");
  assert.ok(listedShipment.estimatedDeliveryAt);
  assert.equal(listedShipment.lateRisk, detail.lateRisk);
  await expectModelSuccess(before);
  before = successes();
  const tracking = await h.request<{ estimatedDeliveryAt: string | null }>("GET", path + "/tracking", customer);
  assert.equal(tracking.status, 200);
  assert.ok(tracking.body.estimatedDeliveryAt);
  await expectModelSuccess(before);
  const prior = outcomes();
  assert.equal((await h.request("GET", path, outsider)).status, 403);
  assert.equal((await h.request("GET", path, null)).status, 401);
  assert.equal(outcomes(), prior);
  for (const offset of [-60_000, 1000]) {
    await h.db.query("UPDATE driver_latest_locations SET recorded_at=$2 WHERE driver_id=$1",
      [driver.driverId, new Date(Date.now() + offset)]);
    assert.equal((await check()).estimatedDeliveryAt, null);
    assert.equal(outcomes(), prior);
  }
  await h.db.query("UPDATE driver_latest_locations SET recorded_at=$2, payload=jsonb_set(payload,'{speedKmh}','0') WHERE driver_id=$1",
    [driver.driverId, new Date()]);
  assert.equal((await check()).estimatedDeliveryAt, null);
  assert.equal(outcomes(), prior);
  await h.db.query("UPDATE shipments SET current_status='DELIVERED', delivered_at=NOW() WHERE id=$1", [shipment.id]);
  assert.equal((await check()).estimatedDeliveryAt, null);
  assert.equal(outcomes(), prior);
  await h.db.query("DELETE FROM driver_latest_locations WHERE driver_id=$1", [driver.driverId]);
  assert.equal((await check()).estimatedDeliveryAt, null);
  assert.equal(outcomes(), prior);
  await closeTrackingCache();
  assert.equal(pool.options.database, h.db.options.database);
});
