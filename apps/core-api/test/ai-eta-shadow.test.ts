import assert from "node:assert/strict";
import { once } from "node:events";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import express, { type Response as ExpressResponse } from "express";
import jwt from "jsonwebtoken";
import type { PoolClient } from "pg";
import { createAiEtaShadow, createAiEtaTimeFeatures } from "../src/ai-eta-shadow";
import { pool } from "../src/db";
import { redis } from "../src/tracking-cache";
import { updates } from "../src/tracking-updates";
import { readLiveShipmentEtas, readShipmentEtaSnapshot } from "../src/shipment-eta";
import { createShipmentsListRouter } from "../src/shipments-list";
import { createShipmentsReadRouter } from "../src/shipments-read";
import { createTrackingRouter } from "../src/tracking-routes";
import { persistGpsBatch } from "../src/gps-processor";
import type { GpsEvent } from "../src/gps-contract";

const ids = Array.from({ length: 6 }, (_, n) => `00000000-0000-4000-8000-00000000000${n}`);
const [shipmentId, secondId, customerId, driverId, eventId, strangerId] = ids;
const env = { AI_ETA_ENABLED: "true", AI_ETA_URL: "http://eta.example", AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh" };

test("GPS measurement time uses h23, Monday-zero weekdays, and Lisbon DST", () => {
  const vietnam = createAiEtaTimeFeatures("Asia/Ho_Chi_Minh");
  const lisbon = createAiEtaTimeFeatures("Europe/Lisbon");
  assert.deepEqual(vietnam(new Date("2026-01-04T17:00:00Z")), { hour_of_day: 0, day_of_week: 0 });
  assert.deepEqual(lisbon(new Date("2026-03-29T00:59:59Z")), { hour_of_day: 0, day_of_week: 6 });
  assert.deepEqual(lisbon(new Date("2026-03-29T01:00:00Z")), { hour_of_day: 2, day_of_week: 6 });
  assert.deepEqual(lisbon(new Date("2026-10-25T00:30:00Z")), { hour_of_day: 1, day_of_week: 6 });
  assert.deepEqual(lisbon(new Date("2026-10-25T01:30:00Z")), { hour_of_day: 1, day_of_week: 6 });
});

test("the existing SQL eligibility window supplies ordered observations and unchanged rule results", async () => {
  const now = new Date("2026-01-04T17:00:00Z");
  const candidates = ids.map(id => ({ id, driverId, currentStatus: "IN_TRANSIT" }));
  candidates[5].currentStatus = "ASSIGNED";
  const gps = [
    { id: secondId, speed_kmh: 36, distance_metres: 200, age: 0 },
    { id: shipmentId, speed_kmh: 36, distance_metres: 100, age: 30_000 },
    { id: ids[2], speed_kmh: 36, distance_metres: 100, age: 30_001 },
    { id: ids[3], speed_kmh: 36, distance_metres: 100, age: -1 },
    { id: ids[4], speed_kmh: 0, distance_metres: 100, age: 0 },
  ];
  let queries = 0;
  const db = { query: (async (sql: string, params: [string[], string[], Date, number]) => {
    queries++;
    assert.match(sql, /gps\.driver_id = s\.driver_id AND gps\.shipment_id = s\.id/);
    assert.match(sql, /gps\.recorded_at BETWEEN \$3::timestamptz - \$4::int \* interval '1 millisecond'\s+AND \$3::timestamptz/);
    assert.deepEqual(params, [ids.slice(0, 5), ids.slice(0, 5).map(() => driverId), now, 30_000]);
    return { rows: gps.filter(row => row.age >= 0 && row.age <= params[3]).map(row => ({ ...row,
      event_id: eventId, recorded_at: new Date(now.getTime() - row.age) })) };
  }) as typeof pool.query };
  const { etas, observations } = await readShipmentEtaSnapshot(db, candidates, now, true);
  assert.equal(queries, 1);
  assert.deepEqual(observations.map(row => row.shipmentId), [shipmentId, secondId]);
  assert.equal(observations[0].eventId, eventId);
  assert.equal(etas.get(shipmentId)?.getTime(), now.getTime() + 10_000);
  assert.equal(etas.size, 2);
  assert.deepEqual(await readLiveShipmentEtas(db, candidates, now), etas);
});

test("GPS notification calculation uses the rule inside its transaction without HTTP", async t => {
  const fetchRequest = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected GPS HTTP"); });
  const at = new Date();
  const event: GpsEvent = { eventId, eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1,
    driverId, shipmentId, receivedAt: at.toISOString(), data: {
      longitude: 106, latitude: 10, sequenceNumber: 1, speedKmh: 36, recordedAt: at.toISOString(),
    } };
  const executed: string[] = [];
  const outbox: unknown[][] = [];
  const query = async (sql: string, params?: unknown[]) => {
    executed.push(sql.trim());
    if (sql.includes("INSERT INTO outbox_messages")) outbox.push(params ?? []);
    let rows: unknown[] = [];
    if (sql.includes("INSERT INTO gps_processed_events")) rows = [{ payload: event }];
    else if (sql.includes("INSERT INTO driver_latest_locations")) rows = [{ driver_id: driverId, shipment_id: shipmentId, event_id: eventId }];
    else if (sql.includes("ORDER BY s.id FOR NO KEY UPDATE")) rows = [{ id: shipmentId, driverId, currentStatus: "IN_TRANSIT", version: 2, gpsEventId: eventId }];
    else if (sql.includes("AS speed_kmh")) rows = [{ id: shipmentId, speed_kmh: 36, distance_metres: 100 }];
    else if (sql.includes("SELECT current_status, promised_delivery_at")) rows = [{ current_status: "IN_TRANSIT", promised_delivery_at: at }];
    return { rows, rowCount: rows.length };
  };
  const connect = (async () => ({ query, release() { executed.push("release"); } })) as typeof pool.connect;
  await persistGpsBatch([event], { connect });
  assert.equal(fetchRequest.mock.callCount(), 0);
  assert.equal(executed[0], "BEGIN");
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0][1], "NOTIFICATION_LATE_RISK");
  assert.match(executed.find(sql => sql.startsWith("INSERT INTO outbox_messages"))!, /ON CONFLICT \(shipment_id, event_type\)/);
  assert.deepEqual(executed.slice(-2), ["COMMIT", "release"]);
});

test("authorized REST reads dispatch after release; disabled, denied and SSE reads stay rule-only", { timeout: 10_000 }, async t => {
  const secret = "synthetic-shadow-test-secret";
  t.mock.method(jwt, "verify", (token: string) => {
    assert.equal(process.env.JWT_SECRET, secret);
    return { sub: token === "owner" ? customerId : strangerId };
  });
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  t.after(() => { if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous; });
  const measured = new Date(Date.now() - 500);
  const shipment = { id: shipmentId, driver_id: driverId, customer_id: customerId, current_status: "IN_TRANSIT",
    version: 2, weight_kg: "2", created_at: measured, updated_at: measured, promised_delivery_at: new Date(Date.now() + 60_000) };
  let held = 0;
  let terminal = false;
  let gpsMode: "fresh" | "missing" | "stale" | "future" = "fresh";
  const query = async (sql: string, params: unknown[]) => {
    let rows: unknown[];
    if (sql.includes("FROM users")) rows = [{ role: "CUSTOMER" }];
    else if (sql.includes("COUNT(*)")) rows = [{ total: params[0] === customerId ? 2 : 0 }];
    else if (sql.includes("ST_Distance")) rows = gpsMode === "fresh" ? [{ id: shipmentId, speed_kmh: 36,
      distance_metres: 1000, event_id: eventId, recorded_at: measured }] : [];
    else if (sql.includes("driver_location_history")) rows = [];
    else if (sql.includes("OFFSET")) rows = params[0] === customerId ? [shipment, { ...shipment, id: secondId }] : [];
    else rows = [{ ...shipment, current_status: terminal ? "DELIVERED" : shipment.current_status }];
    return { rows, rowCount: rows.length };
  };
  t.mock.method(pool, "query", query);
  t.mock.method(pool, "connect", async () => {
    held++;
    return { query, release() { held--; } } as unknown as PoolClient;
  });
  t.mock.method(redis, "connect", async () => { throw new Error("fixture cache miss"); });
  const sent: unknown[] = [];
  // Advance the inference clock only for the timeout cases.
  let inferenceTime = performance.now();
  t.mock.method(performance, "now", () => inferenceTime);
  let releaseUnavailableBody!: () => void;
  const unavailableBodyCleanup = new Promise<void>(resolve => { releaseUnavailableBody = resolve; });
  t.after(releaseUnavailableBody);
  let failure: "none" | "refused" | "headers" | "body" | "http" | "malformed" | "version" | "saturated" = "none";
  const fetchRequest: typeof fetch = async (_url, init) => {
    sent.push({ held, body: JSON.parse(String(init?.body)) });
    if (failure === "refused") throw Object.assign(new Error("private upstream address"), { code: "ECONNREFUSED" });
    if (failure === "headers" || failure === "saturated") return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    });
    if (failure === "body") return new Response(new ReadableStream(), { headers: { "Content-Type": "application/json" } });
    if (failure === "http") return new Response("private body", { status: 500 });
    if (failure === "malformed") return Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: [] });
    if (failure === "version") return Response.json({ model_version: "wrong", predictions: [{ remaining_seconds: 0 }] });
    if (sent.length === 3) return new Response(new ReadableStream({
      cancel: () => unavailableBodyCleanup,
    }), { status: 503 });
    return Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: [{ remaining_seconds: 0 }] });
  };
  const runtime = createAiEtaShadow({ env, fetchRequest });
  const completions: Promise<void>[] = [];
  const shadow: typeof runtime.shadow = {
    enabled: runtime.shadow.enabled,
    submit(observations, response) {
      let complete!: () => void;
      completions.push(new Promise<void>(resolve => { complete = resolve; }));
      runtime.shadow.submit(observations, {
        get destroyed() { return response.destroyed; },
        get writableFinished() { return response.writableFinished; },
        once: (...args: Parameters<typeof response.once>) => response.once(...args),
        off: (...args: Parameters<typeof response.off>) => {
          const result = response.off(...args);
          complete();
          return result;
        },
      });
    },
  };
  async function waitForCompletion(index: number) {
    const completion = completions.at(index);
    assert.ok(completion, "expected a Shadow submission");
    await completion;
  }
  const disabled = createAiEtaShadow({ env: {}, fetchRequest });
  const invalid = createAiEtaShadow({ env: { ...env, AI_ETA_TIMEZONE: "invalid" }, fetchRequest });
  const app = express();
  app.use("/disabled", createShipmentsListRouter(disabled.shadow));
  app.use("/invalid", createShipmentsListRouter(invalid.shadow));
  app.use(createShipmentsListRouter(shadow), createShipmentsReadRouter(shadow),
    createTrackingRouter(shadow, { subscribe: async () => undefined, refreshMs: 20 }));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { runtime.close(); disabled.close(); invalid.close(); server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const root = "/api/v1/shipments";
  const get = (path: string, actor?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    headers: actor ? { Authorization: `Bearer ${actor}` } : {},
  });
  for (const path of [root, `${root}/${shipmentId}`, `${root}/${shipmentId}/tracking`]) {
    assert.equal((await get(path)).status, 401);
    const unauthorized = await get(path, "stranger");
    assert.equal(unauthorized.status, path === root ? 200 : 403);
  }
  for (const prefix of ["/disabled", "/invalid"]) assert.equal((await get(prefix + root, "owner")).status, 200);
  assert.deepEqual(sent, []);

  for (const path of [root, `${root}/${shipmentId}`, `${root}/${shipmentId}/tracking`]) {
    const response = await get(path, "owner");
    assert.equal(response.status, 200);
    const body = await response.json();
    const first = path === root ? body.data[0] : body;
    assert.ok(Date.parse(first.estimatedDeliveryAt) >= measured.getTime() + 100_000);
    if (path === root) assert.equal(body.data[1].estimatedDeliveryAt, null);
    if (!path.endsWith("/tracking")) { assert.equal(first.lateRisk, true); assert.equal(first.isOverdue, false); }
    if (path.endsWith("/tracking")) {
      assert.equal(runtime.diagnostics().outcomes.service_unavailable, undefined);
      releaseUnavailableBody();
    }
    await waitForCompletion(-1);
  }
  const modelObservation = { distance_metres: 1000, speed_kmh: 36, ...createAiEtaTimeFeatures(env.AI_ETA_TIMEZONE)(measured) };
  assert.deepEqual(sent, Array(3).fill({ held: 0, body: { observations: [modelObservation] } }));
  assert.equal(runtime.diagnostics().outcomes.ok.count, 2);
  assert.equal(runtime.diagnostics().outcomes.service_unavailable.count, 1);

  for (const scenario of ["refused", "headers", "body", "http", "malformed", "version"] as const) {
    failure = scenario;
    const response = await get(`${root}/${shipmentId}`, "owner");
    const publicBody = await response.json();
    assert.equal(response.status, 200);
    assert.ok(Date.parse(publicBody.estimatedDeliveryAt) >= measured.getTime() + 100_000);
    assert.equal(publicBody.lateRisk, true);
    assert.equal(publicBody.isOverdue, false);
    if (scenario === "headers" || scenario === "body") inferenceTime += 50;
    await waitForCompletion(-1);
    assert.equal((sent.at(-1)! as { held: number }).held, 0);
  }
  assert.equal(runtime.diagnostics().outcomes.network_error.count, 1);
  assert.equal(runtime.diagnostics().outcomes.timeout.count, 2);
  assert.equal(runtime.diagnostics().outcomes.http_error.count, 1);
  assert.equal(runtime.diagnostics().outcomes.invalid_response.count, 2);

  failure = "saturated";
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await get(`${root}/${shipmentId}`, "owner");
    const publicBody = await response.json();
    assert.equal(response.status, 200);
    assert.ok(Date.parse(publicBody.estimatedDeliveryAt) >= measured.getTime() + 100_000);
    assert.equal(publicBody.lateRisk, true);
    assert.equal(publicBody.isOverdue, false);
  }
  await waitForCompletion(-1);
  assert.equal(runtime.diagnostics().outcomes.saturated.count, 1);
  inferenceTime += 50;
  await waitForCompletion(-2);

  failure = "none";
  for (const mode of ["missing", "stale", "future"] as const) {
    gpsMode = mode;
    const callCountBefore: number = sent.length;
    const response = await get(`${root}/${shipmentId}`, "owner");
    const publicBody = await response.json();
    assert.equal(publicBody.estimatedDeliveryAt, null);
    assert.equal(publicBody.lateRisk, false);
    assert.equal(publicBody.isOverdue, false);
    assert.equal(sent.length, callCountBefore);
  }
  gpsMode = "fresh";
  terminal = true;
  const beforeTerminal = sent.length;
  const stream = await get(`${root}/${shipmentId}/tracking/stream`, "owner");
  assert.match(await stream.text(), /event: complete/);
  const terminalDetail = await get(`${root}/${shipmentId}`, "owner");
  assert.equal(terminalDetail.status, 200);
  const terminalBody = await terminalDetail.json();
  assert.deepEqual({ estimatedDeliveryAt: terminalBody.estimatedDeliveryAt, lateRisk: terminalBody.lateRisk,
    isOverdue: terminalBody.isOverdue }, { estimatedDeliveryAt: null, lateRisk: false, isOverdue: false });
  assert.equal(sent.length, beforeTerminal);
  const beforeStream = sent.length;
  terminal = false;
  const streamAbort = new AbortController();
  const liveStream = await fetch(`http://127.0.0.1:${address.port}${root}/${shipmentId}/tracking/stream`, {
    headers: { Authorization: "Bearer owner" }, signal: streamAbort.signal,
  });
  const reader = liveStream.body!.getReader();
  const deadline = setTimeout(() => streamAbort.abort(), 1000);
  let snapshots = 0;
  let streamText = "";
  try {
    while (snapshots < 4) {
      const next = await reader.read();
      assert.equal(next.done, false);
      const chunk = new TextDecoder().decode(next.value);
      streamText += chunk;
      snapshots += (chunk.match(/event: snapshot/g) ?? []).length;
      if (snapshots === 1) updates.emit(shipmentId, { eventId, driverId, shipmentId,
        recordedAt: new Date().toISOString(), sequenceNumber: 2 });
    }
  } finally { clearTimeout(deadline); streamAbort.abort(); }
  assert.ok(snapshots >= 4); // initial, GPS push, and at least two scheduled reconciliations
  assert.match(streamText, /"sequenceNumber":2/);
  assert.equal(sent.length, beforeStream);
});

test("shadow saturation, response cancellation and shutdown remain bounded and private", async () => {
  let calls = 0;
  const signals: AbortSignal[] = [];
  const runtime = createAiEtaShadow({ env, fetchRequest: async (_url, init) => {
    calls++;
    signals.push(init!.signal!);
    return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort",
      () => reject(new Error("private upstream response")), { once: true }));
  } });
  const observation = [{ shipmentId, eventId, recordedAt: new Date(), distanceMetres: 1000, speedKmh: 36 }];
  const response = () => {
    return Object.assign(new EventEmitter(), { destroyed: false, writableFinished: false }) as unknown as
      Pick<ExpressResponse, "destroyed" | "writableFinished" | "once" | "off"> & EventEmitter;
  };
  const first = response();
  runtime.shadow.submit(observation, first);
  runtime.shadow.submit(observation, response());
  await nextTurn();
  assert.equal(calls, 1);
  assert.equal(runtime.diagnostics().outcomes.saturated.count, 1);
  first.emit("close");
  await nextTurn();
  assert.equal(signals[0].aborted, true);
  assert.equal(runtime.diagnostics().outcomes.cancelled.count, 1);
  runtime.shadow.submit(observation, response());
  await nextTurn();
  assert.equal(calls, 2);
  runtime.close();
  runtime.close();
  await nextTurn();
  assert.equal(signals[1].aborted, true);
  assert.equal(runtime.diagnostics().outcomes.closed.count, 1);
  runtime.shadow.submit(observation, response());
  assert.equal(calls, 2);
  const diagnostics = JSON.stringify(runtime.diagnostics());
  for (const privateValue of [shipmentId, eventId, "distanceMetres", "speedKmh", "private upstream response"])
    assert.equal(diagnostics.includes(privateValue), false);
});
