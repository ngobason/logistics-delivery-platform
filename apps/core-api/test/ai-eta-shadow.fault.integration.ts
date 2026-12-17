import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import express from "express";
import { createCoreHarness, type Shipment } from "./helpers/core-integration";
import { connect } from "node:net";

type Fault = "reset" | "slow_headers" | "slow_body" | "malformed" | "wrong_version" | "http_500" | "http_503" | "proxy";

async function waitFor(check: () => Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await check()) return; await delay(25); }
  throw new Error("timed out waiting for Core child process");
}

function startFaultServer() {
  let fault: Fault = "proxy";
  let proxyRequests = 0;
  let requests = 0;
  let abandoned = 0;
  let active = 0;
  let accepted = 0;
  const receipts: Fault[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/predict") { response.writeHead(404).end(); return; }
    requests++;
    const mode = fault;
    receipts.push(mode);
    active++;
    response.once("close", () => { active--; });
    request.on("aborted", () => { abandoned++; });
    if (mode === "reset") { request.destroy(); return; }
    const delayedEnd = (body: string) => {
      const timer = setTimeout(() => response.end(body), 500);
      response.once("close", () => clearTimeout(timer));
    };
    if (mode === "slow_headers") { delayedEnd("{}"); return; }
    if (mode === "slow_body") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('{"model_version":"v2-mae/hgb-b-mae","predictions":[{"remaining_seconds":');
      delayedEnd("0}]}");
      return;
    }
    if (fault === "malformed") { response.writeHead(200, { "Content-Type": "application/json" }).end("not-json"); return; }
    if (fault === "wrong_version") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ model_version: "wrong", predictions: [{ remaining_seconds: 0 }] }));
      return;
    }
    if (fault === "http_500" || fault === "http_503") { response.writeHead(Number(fault.slice(5)), { "Content-Type": "application/json" }).end("{}"); return; }
    proxyRequests++;
    try {
      const upstream = await fetch("http://127.0.0.1:8000/predict", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: await new Promise<string>((resolveBody, reject) => {
          let body = "";
          request.on("data", chunk => body += chunk);
          request.on("end", () => resolveBody(body));
          request.on("error", reject);
          request.on("aborted", () => reject(new Error("Proxy caller aborted")));
        }), signal: AbortSignal.timeout(3000),
      });
      if (upstream.status === 200) accepted++;
      response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
      response.end(await upstream.text());
    } catch { if (!response.destroyed) response.destroy(); }
  });
  return {
    server, setFault(value: Fault) { fault = value; },
    receipts, get active() { return active; }, get accepted() { return accepted; },
    get proxyRequests() { return proxyRequests; }, get requests() { return requests; }, get abandoned() { return abandoned; },
  };
}

test("Core preserves rule ETA through live fault modes and recovers through the real model", { timeout: 90_000, concurrency: false }, async t => {
  const h = await createCoreHarness(t);
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));
  const customer = await h.actor("CUSTOMER");
  const driver = await h.driver();
  const shipmentId = randomUUID();
  await h.db.query(`INSERT INTO shipments
    (id,tracking_code,customer_id,driver_id,recipient_name,recipient_phone,pickup_address,dropoff_address,
     pickup_geom,dropoff_geom,weight_kg,current_status,version,created_at)
    VALUES($1,$2,$3,$4,'Test','0000000000','A','B',ST_SetSRID(ST_MakePoint(105,21),4326)::geography,
      ST_SetSRID(ST_MakePoint(105.01,21.01),4326)::geography,1,'IN_TRANSIT',3,NOW())`,
  [shipmentId, `TEST-${shipmentId.slice(0, 8)}`, customer.id, driver.driverId]);
  const shipment = { id: shipmentId } as Shipment;
  const eventId = randomUUID();
  const recordedAt = new Date();
  const payload = { eventId, driverId: driver.driverId, shipmentId: shipment.id,
    longitude: 105.8142, latitude: 21.05, speedKmh: 36, sequenceNumber: 1,
    recordedAt: recordedAt.toISOString(), receivedAt: recordedAt.toISOString() };
  await h.db.query("INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,$3)",
    [eventId, driver.driverId, JSON.stringify(payload)]);
  await h.db.query(`INSERT INTO driver_location_history
    (gps_event_id,driver_id,shipment_id,location,speed_kmh,sequence_number,recorded_at,received_at)
    VALUES($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,36,1,$6,$6)`,
  [eventId, driver.driverId, shipment.id, payload.longitude, payload.latitude, recordedAt]);
  await h.db.query(`INSERT INTO driver_latest_locations
    (driver_id,event_id,shipment_id,recorded_at,sequence_number,payload) VALUES($1,$2,$3,$4,1,$5)`,
  [driver.driverId, eventId, shipment.id, recordedAt, JSON.stringify(payload)]);

  const fault = startFaultServer();
  fault.server.listen(0, "127.0.0.1");
  await once(fault.server, "listening");
  const address = fault.server.address();
  assert.ok(address && typeof address !== "string");
  const { createAiEtaShadow } = require("../src/ai-eta-shadow") as typeof import("../src/ai-eta-shadow");
  const { createShipmentsReadRouter } = require("../src/shipments-read") as typeof import("../src/shipments-read");
  // A closed, OS-allocated loopback port, verified by TCP before use.
  const unused = createServer();
  unused.listen(0, "127.0.0.1");
  await once(unused, "listening");
  const unusedAddress = unused.address();
  assert.ok(unusedAddress && typeof unusedAddress !== "string");
  await new Promise<void>(done => unused.close(() => done()));
  await new Promise<void>((done, reject) => {
    const socket = connect({ host: "127.0.0.1", port: unusedAddress.port });
    socket.setTimeout(1000, () => { socket.destroy(); reject(new Error("Refusal probe timed out")); });
    socket.on("connect", () => { socket.destroy(); reject(new Error("Refusal port was reused")); });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      try { assert.equal(error.code, "ECONNREFUSED"); done(); } catch (failure) { reject(failure); }
    });
  });
  let refusalCode: string | undefined;
  const makeShadow = (port: number) => createAiEtaShadow({
    env: { AI_ETA_ENABLED: "true", AI_ETA_URL: `http://127.0.0.1:${port}`,
      AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh", AI_ETA_TIMEOUT_MS: "50", AI_ETA_MAX_IN_FLIGHT: "1" },
    fetchRequest: async (input, init) => {
      try { return await fetch(input, init); }
      catch (error) {
        refusalCode = (error as { cause?: { code?: string } }).cause?.code;
        throw error;
      }
    },
  });
  const shadow = makeShadow(address.port);
  const refused = makeShadow(unusedAddress.port);
  const app = express(); app.use(express.json());
  app.use("/refused", createShipmentsReadRouter(refused.shadow));
  app.use(createShipmentsReadRouter(shadow.shadow));
  const api = app.listen(0, "127.0.0.1"); await once(api, "listening");
  const apiAddress = api.address(); assert.ok(apiAddress && typeof apiAddress !== "string");
  t.after(async () => { shadow.close(); refused.close(); api.closeAllConnections(); await new Promise<void>(resolveClose => api.close(() => resolveClose()));
    fault.server.closeAllConnections(); await new Promise<void>(resolveClose => fault.server.close(() => resolveClose())); });
  const base = `http://127.0.0.1:${apiAddress.port}`;
  const distance = (await h.db.query(`SELECT ST_Distance(dropoff_geom,
    ST_SetSRID(ST_MakePoint($1,$2),4326)::geography) AS metres FROM shipments WHERE id=$3`,
  [payload.longitude, payload.latitude, shipment.id])).rows[0].metres as number;
  const travelMs = Math.round(distance / 36 * 3.6 * 1000);
  assert.ok(travelMs > 60_000);
  // Warm the test proxy's upstream connection explicitly. Core's measured
  // requests retain the configured 50 ms deadline, without retries.
  const warmup = await fetch("http://127.0.0.1:8000/predict", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ observations: [{ distance_metres: distance, speed_kmh: 36, hour_of_day: 12, day_of_week: 1 }] }),
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(warmup.status, 200);
  await warmup.arrayBuffer();
  const request = async (prefix = "", promiseOffset = 0) => {
    const promise = new Date(Date.now() + promiseOffset);
    await h.db.query("UPDATE shipments SET promised_delivery_at=$2 WHERE id=$1", [shipment.id, promise]);
    await h.db.query("UPDATE driver_latest_locations SET recorded_at=NOW()-INTERVAL '1 second' WHERE driver_id=$1", [driver.driverId]);
    const started = Date.now();
    const response = await fetch(`${base}${prefix}/api/v1/shipments/${shipment.id}`, {
      headers: { Authorization: `Bearer ${customer.token}` }, signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const row = await response.json() as Shipment & { isOverdue: boolean };
    const ended = Date.now();
    assert.ok(row.estimatedDeliveryAt);
    const eta = Date.parse(row.estimatedDeliveryAt);
    assert.ok(eta >= started + travelMs - 1 && eta <= ended + travelMs + 1, "Rule duration must match PostGIS distance and speed");
    assert.equal(row.lateRisk, eta > promise.getTime());
    assert.equal(row.isOverdue, promiseOffset < 0);
    return row;
  };
  for (const [mode, reason] of [
    ["refused", "network_error"], ["reset", "network_error"], ["slow_headers", "timeout"],
    ["slow_body", "timeout"], ["malformed", "invalid_response"], ["wrong_version", "invalid_response"],
    ["http_500", "http_error"], ["http_503", "service_unavailable"],
  ] as const) await t.test(mode, async scenario => {
    const runtime = mode === "refused" ? refused : shadow;
    if (mode !== "refused") fault.setFault(mode);
    for (const offset of [-60_000, 30_000, travelMs + 60_000]) {
      const before = runtime.diagnostics().outcomes[reason]?.count ?? 0;
      const receipts = fault.receipts.length;
      const row = await request(mode === "refused" ? "/refused" : "", offset);
      await waitFor(async () => (runtime.diagnostics().outcomes[reason]?.count ?? 0) === before + 1, 3000);
      await waitFor(async () => fault.active === 0, 3000);
      if (mode === "refused") {
        assert.equal(refusalCode, "ECONNREFUSED");
        assert.equal(fault.receipts.length, receipts);
      } else assert.deepEqual(fault.receipts.slice(receipts), [mode]);
      assert.equal(runtime.diagnostics().outcomes.saturated, undefined);
      scenario.diagnostic(JSON.stringify({ mode, outcome: reason, lateRisk: row.lateRisk, isOverdue: row.isOverdue }));
    }
    // An accepted prediction on the same client proves its slot recovered.
    if (mode !== "refused") {
      fault.setFault("proxy");
      const before = shadow.diagnostics().outcomes.ok?.count ?? 0;
      const accepted = fault.accepted;
      await request("", travelMs + 60_000);
      await waitFor(async () => (shadow.diagnostics().outcomes.ok?.count ?? 0) === before + 1, 3000);
      await waitFor(async () => fault.active === 0, 3000);
      assert.equal(fault.accepted, accepted + 1);
      assert.equal(shadow.diagnostics().outcomes.saturated, undefined);
      scenario.diagnostic("Recovery FastAPI HTTP 200 accepted by Core, outcome=ok");
    }
  });
});
