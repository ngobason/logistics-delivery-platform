import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import express from "express";
import jwt from "jsonwebtoken";
import type { PoolClient } from "pg";
import { pool } from "../src/db";
import { redis } from "../src/tracking-cache";
import { updates } from "../src/tracking-updates";
import { createAiEtaShadow } from "../src/ai-eta-shadow";
import { createShipmentsListRouter } from "../src/shipments-list";
import { createShipmentsReadRouter } from "../src/shipments-read";
import { createTrackingRouter } from "../src/tracking-routes";

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
function deferred<T>() { let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function until(check: () => boolean) { const deadline = performance.now() + 2000;
  while (!check()) { assert.ok(performance.now() < deadline, "fixture condition deadline"); await nextTurn(); } }

async function fixture(t: TestContext, mode = "ai-first", refreshMs = 15) {
  const previous = process.env.JWT_SECRET; process.env.JWT_SECRET = "synthetic-eta-route-secret";
  t.after(() => { if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous; });
  const measured = new Date(Date.now() - 1000);
  const shipments = [0, 1].map(n => ({ id: id(n), driver_id: id(10 + n), customer_id: id(20), tracking_code: `TEST-${n}`,
    current_status: "IN_TRANSIT", version: 2, weight_kg: "1", pickup_address: "Synthetic pickup", dropoff_address: "Synthetic dropoff",
    pickup_lat: 10, pickup_lng: 106, dropoff_lat: 10, dropoff_lng: 106, recipient_name: "Synthetic", recipient_phone: "0000000000",
    estimated_delivery_at: null, late_risk: false, created_at: measured, updated_at: measured, delivered_at: null as Date | null,
    promised_delivery_at: new Date(Date.now() + 60_000), destination_key: "canonical-destination", driver_user_id: id(30 + n) }));
  const gps = shipments.map((s, n) => ({ eventId: id(100 + n), driverId: s.driver_id, shipmentId: s.id,
    latitude: 10, longitude: 106, recordedAt: measured.toISOString(), receivedAt: measured.toISOString(), sequenceNumber: 1, speedKmh: 36 }));
  let active = true, held = 0, calls = 0, duration = 30, blocked = false;
  let gate = deferred<void>();
  let finalReads = 0, finalGate: ReturnType<typeof deferred<void>> | undefined;
  const signals: AbortSignal[] = [], batches: number[] = [];
  const queries: string[] = [];
  const sign = (actor = "owner", exp = Math.floor(Date.now() / 1000) + 3600) =>
    jwt.sign({ sub: actor === "owner" ? id(20) : actor === "driver" ? id(30) : id(21), exp }, process.env.JWT_SECRET!);
  const visible = (actor: unknown) => shipments.filter(s => actor === id(30) ? s.driver_user_id === actor : s.customer_id === actor);
  const page = (rows: typeof shipments, limit: number, offset: number) => [...rows]
    .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || b.id.localeCompare(a.id))
    .slice(offset, offset + limit).map(s => ({ ...s }));
  const query = async (sql: string, params: unknown[] = []) => {
    queries.push(sql); assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|BEGIN|COMMIT)\b/);
    if (sql.includes("actor_role")) { finalReads++; await finalGate?.promise; }
    let rows: unknown[];
    if (sql.includes("WITH actor AS")) {
      const [actor, status, limit, offset, captured] = params as [string, string | null, number, number, string[]];
      const allowed = visible(actor);
      const filtered = allowed.filter(s => status === null || s.current_status === status);
      const meta = { actor_role: actor === id(30) ? "DRIVER" : "CUSTOMER", actor_active: active,
        actor_driver_id: actor === id(30) ? id(10) : null, total: filtered.length,
        captured_allowed: captured.every(key => allowed.some(s => s.id === key)) };
      const paged = page(filtered, limit, offset);
      rows = paged.length ? paged.map(s => ({ ...s, ...meta })) : [{ id: null, ...meta }];
    }
    else if (sql.includes("actor_role")) rows = shipments.filter(s => (params[0] as string[]).includes(s.id))
      .map(s => ({ ...s, actor_role: params[1] === id(30) ? "DRIVER" : "CUSTOMER", actor_active: active }));
    else if (sql.includes("FROM users")) rows = active ? [{ role: params[0] === id(30) ? "DRIVER" : "CUSTOMER" }] : [];
    else if (sql.includes("FROM drivers WHERE user_id")) rows = params[0] === id(30) ? [{ id: id(10) }] : [];
    else if (sql.includes("JOIN driver_location_history history")) {
      const [shipmentId, driverId] = params as [string, string];
      const shipment = shipments.find(s => s.id === shipmentId && s.driver_id === driverId && s.current_status === "IN_TRANSIT");
      const point = gps.find(g => g.shipmentId === shipmentId && g.driverId === driverId);
      rows = shipment && point ? [{ event_id: point.eventId, recorded_at: new Date(point.recordedAt),
        sequence_number: String(point.sequenceNumber), payload: { eventId: point.eventId, driverId: point.driverId,
          shipmentId: point.shipmentId, recordedAt: point.recordedAt, sequenceNumber: point.sequenceNumber,
          latitude: point.latitude, longitude: point.longitude, speedKmh: point.speedKmh, receivedAt: point.receivedAt },
        latitude: point.latitude, longitude: point.longitude, distance_metres: 0 }] : [];
    }
    else if (sql.includes("ST_Distance")) rows = shipments.flatMap((s, n) => s.current_status === "IN_TRANSIT" &&
      (params[0] as string[]).includes(s.id) && (params[1] as string[]).includes(s.driver_id) &&
      (params[2] as Date).getTime() - Date.parse(gps[n].recordedAt) >= 0 &&
      (params[2] as Date).getTime() - Date.parse(gps[n].recordedAt) <= 30_000 ? [{ id: s.id, driver_id: s.driver_id, version: s.version,
        destination_key: s.destination_key, event_id: gps[n].eventId, recorded_at: new Date(gps[n].recordedAt),
        speed_kmh: gps[n].speedKmh, distance_metres: 1000 * (n + 1) }] : []);
    else if (sql.includes("COUNT(*)") || sql.includes("OFFSET")) {
      const actor = params[0] === id(10) ? id(30) : params[0];
      const filtered = visible(actor).filter(s => !sql.includes("s.current_status =") || s.current_status === params[1]);
      rows = sql.includes("OFFSET") ? page(filtered, Number(params.at(-2)), Number(params.at(-1))) : [{ total: filtered.length }];
    }
    else if (sql.includes("driver_location_history")) rows = gps.filter(g => g.shipmentId === params[0]).map(g => ({ ...g,
      recordedAt: new Date(g.recordedAt), receivedAt: new Date(g.receivedAt) }));
    else rows = shipments.filter(s => s.id === params[0]).map(s => ({ ...s }));
    return { rows, rowCount: rows.length };
  };
  t.mock.method(pool, "query", query);
  t.mock.method(pool, "connect", async () => { held++; return { query, release() { held--; } } as unknown as PoolClient; });
  t.mock.method(redis, "connect", async () => { throw new Error("synthetic cache miss"); });
  const runtime = createAiEtaShadow({ env: { AI_ETA_MODE: mode, AI_ETA_URL: "http://eta.example", AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh", AI_ETA_TIMEOUT_MS: "1000" },
    fetchRequest: async (_url, init) => {
      assert.equal(held, 0, "DB connections must be released before inference");
      calls++; const count = JSON.parse(String(init?.body)).observations.length as number; batches.push(count); signals.push(init!.signal!);
      if (blocked) await gate.promise;
      return Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: Array.from({ length: count }, () => ({ remaining_seconds: duration })) });
    } });
  const app = express();
  app.use(createShipmentsListRouter(runtime.shadow, runtime.resolver), createShipmentsReadRouter(runtime.shadow, runtime.resolver),
    createTrackingRouter(runtime.shadow, { subscribe: async () => undefined, refreshMs }, runtime.resolver));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const root = `http://127.0.0.1:${address.port}/api/v1/shipments`;
  t.after(() => { runtime.close(); gate.resolve(); finalGate?.resolve(); server.close(); server.closeAllConnections(); });
  const tokens = { owner: sign(), stranger: sign("stranger"), driver: sign("driver") };
  const get = (path = "", actor: string | null = "owner", signal?: AbortSignal) => fetch(root + path, {
    headers: actor ? { Authorization: `Bearer ${tokens[actor as keyof typeof tokens] ?? actor}` } : {}, signal });
  async function stream(signal?: AbortSignal) {
    const response = await get(`/${id(0)}/tracking/stream`, "owner", signal);
    assert.equal(response.status, 200); const reader = response.body!.getReader(); let buffer = "";
    return { reader, async next() {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) { const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (data) return { event: /event: (\w+)/.exec(frame)?.[1], body: JSON.parse(data.slice(6)) };
          continue;
        }
        const next = await reader.read(); assert.equal(next.done, false, "stream must contain expected frame");
        buffer += new TextDecoder().decode(next.value);
      }
    } };
  }
  return { runtime, shipments, gps, get, stream, queries, signals, batches, calls: () => calls, sign,
    finalReads: () => finalReads, blockFinal() { finalGate = deferred<void>(); },
    releaseFinal() { finalGate?.resolve(); finalGate = undefined; },
    block() { gate = deferred<void>(); blocked = true; }, release() { blocked = false; gate.resolve(); },
    active(value: boolean) { active = value; }, duration(value: number) { duration = value; } };
}

test("production routers authorize before cache and share List batch with Detail, REST and SSE; selected risk follows AI", { timeout: 10_000 }, async t => {
  const h = await fixture(t); h.block();
  const list = h.get(); await until(() => h.calls() === 1);
  const detail = h.get(`/${id(0)}`), tracking = h.get(`/${id(0)}/tracking`);
  const controller = new AbortController(); t.after(() => controller.abort()); const stream = h.stream(controller.signal);
  await until(() => h.runtime.resolver.diagnostics().joins >= 3);
  assert.deepEqual(h.batches, [2]); h.release();
  const page = await (await list).json(); const body = await (await detail).json(); const rest = await (await tracking).json();
  const sse = await stream; const frame = await sse.next();
  for (const selected of [page.data[0], body, rest, frame.body]) {
    assert.equal(selected.etaSource, "ai"); assert.equal(selected.etaObservedAt, h.gps[0].recordedAt);
    assert.equal(Date.parse(selected.estimatedDeliveryAt), Date.parse(h.gps[0].recordedAt) + 30_000);
  }
  const confirmation = { gpsEventId: h.gps[0].eventId, distanceMetres: 0,
    recordedAt: h.gps[0].recordedAt, sequenceNumber: h.gps[0].sequenceNumber };
  assert.deepEqual(rest.deliveryConfirmation, confirmation);
  assert.deepEqual(frame.body.deliveryConfirmation, confirmation);
  assert.equal(page.total, 2); assert.equal(page.limit, 20); assert.equal(page.offset, 0);
  assert.equal(body.lateRisk, false); assert.equal(body.isOverdue, false);
  const accounting = h.runtime.diagnostics().operational;
  assert.equal(accounting.inference.attempts, 1); assert.equal(accounting.inference.observations, 2);
  assert.equal(accounting.public.sources.list.ai, 2); assert.equal(accounting.public.sources.detail.ai, 1);
  assert.equal(accounting.public.sources["tracking-rest"].ai, 1); assert.equal(accounting.public.sources["sse-initial"].ai, 1);
  const before = h.calls();
  assert.equal((await h.get(`/${id(0)}`, "stranger")).status, 403);
  assert.equal((await h.get(`/${id(0)}/tracking`, null)).status, 401);
  assert.equal((await h.get(`/${id(0)}/tracking/stream`, "stranger")).status, 403);
  assert.equal(h.calls(), before);
  controller.abort(); await sse.reader.cancel().catch(() => undefined);
  h.gps[0].eventId = id(500); h.duration(7201);
  const fallback = await (await h.get(`/${id(0)}`)).json();
  assert.equal(fallback.etaSource, "rule"); assert.equal(fallback.lateRisk, true); assert.equal(fallback.isOverdue, false);
  h.shipments[0].promised_delivery_at = new Date(Date.now() - 1);
  const overdue = await (await h.get(`/${id(0)}`)).json(); assert.equal(overdue.isOverdue, true);
  assert.equal(h.shipments[0].estimated_delivery_at, null); assert.equal(h.shipments[0].version, 2);
});

test("tracking returns unavailable delivery confirmation without matching canonical GPS", { timeout: 10_000 }, async t => {
  const h = await fixture(t, "rule");
  h.gps[0].shipmentId = id(999);
  const response = await h.get(`/${id(0)}/tracking`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.location, null);
  assert.equal(body.deliveryConfirmation, null);
});

test("post-inference authorization and version/terminal rechecks invalidate captured predictions", { timeout: 10_000 }, async t => {
  const h = await fixture(t); h.block();
  const request = h.get(`/${id(0)}`); await until(() => h.calls() === 1); h.active(false); h.release();
  assert.equal((await request).status, 401);
  h.active(true); h.shipments[0].current_status = "DELIVERED"; h.shipments[0].version++;
  const terminal = await (await h.get(`/${id(0)}`)).json();
  assert.equal(terminal.etaSource, "unavailable"); assert.equal(terminal.estimatedDeliveryAt, null);
  assert.equal(terminal.lateRisk, false); assert.equal(terminal.isOverdue, false); assert.equal(h.calls(), 1);
  h.shipments[0].current_status = "IN_TRANSIT"; h.gps[0].eventId = id(501); h.block();
  const changed = h.get(`/${id(0)}`); await until(() => h.calls() === 2);
  h.shipments[0].version++; h.shipments[0].destination_key = "changed-destination"; h.release();
  const body = await (await changed).json(); assert.equal(body.etaSource, "unavailable"); assert.equal(body.estimatedDeliveryAt, null);
});

test("a filtered List repages with an exact total when a held shipment becomes terminal", { timeout: 10_000 }, async t => {
  const h = await fixture(t);
  for (const n of [2, 3, 4]) {
    h.shipments.push({ ...h.shipments[0], id: id(n), tracking_code: `TEST-${n}`,
      customer_id: n === 4 ? id(21) : id(20), driver_id: id(10 + n) });
    h.gps.push({ ...h.gps[0], shipmentId: id(n), driverId: id(10 + n), eventId: id(100 + n) });
  }
  h.block();
  const pending = h.get("?status=IN_TRANSIT&limit=2&offset=1");
  void pending.catch(() => undefined);
  await until(() => h.calls() === 1);
  assert.deepEqual(h.batches, [2]); // Initially ships 2 and 1; ship 4 belongs to another customer.
  h.shipments[2].current_status = "DELIVERED";
  h.shipments[2].version++;
  h.release();
  const response = await pending;
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.total, 3);
  assert.equal(result.limit, 2);
  assert.equal(result.offset, 1);
  assert.deepEqual(result.data.map((row: { id: string; etaSource: string; currentStatus: string }) =>
    [row.id, row.currentStatus, row.etaSource]), [[id(1), "IN_TRANSIT", "ai"], [id(0), "IN_TRANSIT", "rule"]]);
  assert.equal(h.calls(), 1, "repage must not start a second inference");
  assert.deepEqual(h.runtime.diagnostics().operational.public.sources.list, { ai: 1, rule: 1, unavailable: 0 });
});

test("final List rejects a captured driver assignment that becomes unauthorized", { timeout: 10_000 }, async t => {
  const h = await fixture(t);
  h.block();
  const pending = h.get("?status=IN_TRANSIT", "driver");
  void pending.catch(() => undefined);
  await until(() => h.calls() === 1);
  h.shipments[0].driver_id = id(50);
  h.shipments[0].driver_user_id = id(51);
  h.shipments[0].version++;
  h.release();
  const response = await pending;
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { code: "FORBIDDEN", message: "Read authorization changed" });
  assert.deepEqual(h.runtime.diagnostics().operational.public.sources.list, { ai: 0, rule: 0, unavailable: 0 });
});

test("final List does not reuse a prediction after the canonical GPS observation changes", { timeout: 10_000 }, async t => {
  const h = await fixture(t);
  h.block();
  const pending = h.get("?status=IN_TRANSIT&limit=1");
  void pending.catch(() => undefined);
  await until(() => h.calls() === 1);
  const recordedAt = new Date(Date.now() - 100).toISOString();
  h.gps[1] = { ...h.gps[1], eventId: id(550), recordedAt, sequenceNumber: 2 };
  h.release();
  const response = await pending;
  assert.equal(response.status, 200);
  const { data: [row] } = await response.json();
  assert.equal(row.id, id(1));
  assert.equal(row.etaSource, "rule");
  assert.equal(row.etaObservedAt, recordedAt);
  assert.equal(h.calls(), 1);
});

for (const [name, path] of [["list", ""], ["detail", `/${id(0)}`]] as const) {
  test(`${name} rejects a JWT that expires during final database authorization`, { timeout: 10_000 }, async t => {
    const h = await fixture(t);
    const expires = Math.floor(Date.now() / 1000) + 60;
    const token = h.sign("owner", expires);
    h.blockFinal();
    const pending = h.get(path, token);
    void pending.catch(() => undefined);
    await until(() => h.finalReads() === 1);
    t.mock.method(Date, "now", () => expires * 1000);
    h.releaseFinal();
    const response = await pending;
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { code: "UNAUTHORIZED", message: "Invalid or expired token" });
    const metrics = h.runtime.diagnostics().operational;
    assert.equal(metrics.inference.successes, 1);
    assert.deepEqual(metrics.public.sources[name], { ai: 0, rule: 0, unavailable: 0 });
    assert.equal(metrics.public.eligibleAiFirst, 0);
  });
}

for (const [name, path] of [
  ["list", "?limit=1"],
  ["detail", `/${id(0)}`],
  ["tracking-rest", `/${id(0)}/tracking`],
  ["sse-initial", `/${id(0)}/tracking/stream`],
] as const) {
  test(`${name} publishes expired GPS as unavailable without counting an eligible fallback`, { timeout: 10_000 }, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const h = await fixture(t, "ai-first", 60_000);
    const controller = new AbortController();
    t.after(() => controller.abort());
    const duringInference = name === "tracking-rest" || name === "sse-initial";
    if (duringInference) h.block(); else h.blockFinal();
    const pending = name === "sse-initial" ? h.stream(controller.signal) : h.get(path, "owner", controller.signal);
    void pending.catch(() => undefined);
    await until(() => duringInference ? h.calls() === 1 : h.finalReads() === 1);
    t.mock.timers.tick(30_000);
    if (duringInference) h.release(); else h.releaseFinal();
    const published = await pending;
    let row;
    if ("reader" in published) {
      row = (await published.next()).body;
    } else {
      assert.equal(published.status, 200);
      const body = await published.json();
      row = name === "list" ? body.data[0] : body;
    }
    assert.equal(row.estimatedDeliveryAt, null);
    assert.equal(row.etaObservedAt, null);
    assert.equal(row.etaSource, "unavailable");
    if (duringInference) assert.deepEqual(row.deliveryConfirmation, { gpsEventId: h.gps[0].eventId,
      distanceMetres: 0, recordedAt: h.gps[0].recordedAt, sequenceNumber: h.gps[0].sequenceNumber });
    const metrics = h.runtime.diagnostics().operational;
    assert.equal(metrics.inference.successes, 1);
    assert.equal(metrics.inference.successRate, 1);
    assert.deepEqual(metrics.public.sources[name], { ai: 0, rule: 0, unavailable: 1 });
    assert.equal(metrics.public.eligibleAiFirst, 0);
    assert.equal(metrics.public.fallback, 0);
    assert.equal(metrics.public.fallbackRate, null);
    if ("reader" in published) await published.reader.cancel();
  });
}

test("SSE expiry frames update location freshness at the inclusive 30-second boundary", { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await fixture(t, "ai-first", 60_000);
  h.duration(60);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await h.stream(controller.signal);
  assert.equal((await stream.next()).body.etaSource, "ai");
  t.mock.timers.tick(29_000);
  const point = { ...h.gps[0], eventId: id(750), sequenceNumber: 2 };
  updates.emit(id(0), point);
  const boundary = (await stream.next()).body;
  assert.equal(boundary.location.eventId, point.eventId);
  assert.equal(boundary.stale, false);
  assert.equal(boundary.etaSource, "ai");
  assert.equal(boundary.etaObservedAt, point.recordedAt);
  t.mock.timers.tick(1);
  let expiry = (await stream.next()).body;
  // An expiry timer that ran while the clock was frozen on the inclusive
  // boundary may already have queued another still-valid snapshot.
  while (expiry.etaSource === "ai") expiry = (await stream.next()).body;
  assert.equal(expiry.location.eventId, point.eventId);
  assert.equal(expiry.stale, true);
  assert.equal(expiry.etaSource, "unavailable");
  assert.equal(expiry.estimatedDeliveryAt, null);
  assert.equal(expiry.etaObservedAt, null);
  assert.equal(h.calls(), 1);
  const metrics = h.runtime.diagnostics().operational.public;
  assert.equal(metrics.sources["sse-push"].ai, 1);
  assert.equal(metrics.sources["sse-expiry"].unavailable, 1);
  assert.equal(metrics.eligibleAiFirst, 1);
  assert.equal(metrics.fallback, 0);
  await stream.reader.cancel();
});

test("SSE refresh excludes GPS that expires during revalidation but counts an eligible rule fallback", { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const h = await fixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await h.stream(controller.signal);
  assert.equal((await stream.next()).body.etaSource, "ai");
  h.blockFinal();
  await until(() => h.finalReads() === 2);
  t.mock.timers.tick(30_000);
  h.releaseFinal();
  const expired = (await stream.next()).body;
  assert.equal(expired.etaSource, "unavailable");
  assert.equal(expired.etaObservedAt, null);
  const before = h.runtime.diagnostics().operational.public;
  assert.equal(before.sources["sse-refresh"].unavailable, 1);
  assert.equal(before.eligibleAiFirst, 1);
  assert.equal(before.fallback, 0);
  h.duration(7201);
  h.gps[0] = { ...h.gps[0], eventId: id(760), recordedAt: new Date().toISOString(), sequenceNumber: 2 };
  let next = (await stream.next()).body;
  while (next.etaSource !== "rule") next = (await stream.next()).body;
  assert.equal(next.etaObservedAt, h.gps[0].recordedAt);
  const after = h.runtime.diagnostics().operational.public;
  assert.equal(after.eligibleAiFirst, 2);
  assert.equal(after.aiUsed, 1);
  assert.equal(after.fallback, 1);
  assert.equal(after.fallbackReasons.unusable_prediction, 1);
  await stream.reader.cancel();
});

test("SSE push never infers, preserves original provenance and rejects overtaken poll ETA; terminal wins", { timeout: 10_000 }, async t => {
  const h = await fixture(t), controller = new AbortController(); t.after(() => controller.abort());
  const stream = await h.stream(controller.signal), initial = await stream.next(); assert.equal(initial.body.etaSource, "ai");
  assert.equal(initial.body.deliveryConfirmation.gpsEventId, h.gps[0].eventId);
  h.gps[0] = { ...h.gps[0], eventId: id(600), sequenceNumber: 2, recordedAt: new Date(Date.now() - 500).toISOString() };
  h.block(); await until(() => h.calls() === 2);
  // Same measured time but a newer sequence/event must still invalidate an overtaken poll prediction.
  const newest = { ...h.gps[0], eventId: id(601), sequenceNumber: 3 };
  h.gps[0] = newest; const before = h.calls(); updates.emit(id(0), newest); assert.equal(h.calls(), before);
  const push = await stream.next(); assert.equal(push.body.location.eventId, newest.eventId);
  assert.equal(push.body.deliveryConfirmation, null);
  assert.equal(push.body.etaObservedAt, initial.body.etaObservedAt);
  h.release(); const poll = await stream.next(); assert.equal(poll.body.location.eventId, newest.eventId);
  assert.equal(poll.body.deliveryConfirmation.gpsEventId, newest.eventId);
  assert.equal(poll.body.etaObservedAt, initial.body.etaObservedAt);
  h.gps[0] = { ...newest, eventId: id(602), sequenceNumber: 4 }; h.block();
  await until(() => h.calls() >= 3);
  h.shipments[0].current_status = "DELIVERED"; h.shipments[0].version++; h.shipments[0].delivered_at = new Date(); h.release();
  let terminal = await stream.next();
  while (terminal.event !== "complete") terminal = await stream.next();
  assert.equal(terminal.body.complete, true); assert.equal(terminal.body.etaSource, "unavailable");
  assert.equal(terminal.body.deliveryConfirmation, null);
  assert.equal(terminal.body.estimatedDeliveryAt, null); assert.equal(terminal.body.etaObservedAt, null);
  await stream.reader.cancel();
});

test("disconnect cancels waiting inference and stale ETA clears even alongside a fresh GPS push", { timeout: 10_000 }, async t => {
  const h = await fixture(t); h.block(); const cancelled = new AbortController();
  const pending = h.get(`/${id(0)}/tracking/stream`, "owner", cancelled.signal).catch(error => error);
  await until(() => h.calls() === 1); cancelled.abort(); await pending;
  await until(() => h.runtime.resolver.diagnostics().waiters === 0);
  assert.equal(h.runtime.diagnostics().operational.public.sources["sse-initial"].ai, 0);
  assert.equal(h.signals[0].aborted, true); h.release();
  const controller = new AbortController(); t.after(() => controller.abort());
  const stream = await h.stream(controller.signal); const initial = await stream.next(); assert.equal(initial.body.etaSource, "ai");
  const logicalNow = Date.now() + 31_000; t.mock.method(Date, "now", () => logicalNow);
  updates.emit(id(0), { ...h.gps[0], eventId: id(700), sequenceNumber: 2, recordedAt: new Date(logicalNow).toISOString() });
  const cleared = await stream.next(); assert.equal(cleared.body.stale, false);
  assert.equal(cleared.body.estimatedDeliveryAt, null); assert.equal(cleared.body.etaSource, "unavailable"); assert.equal(cleared.body.etaObservedAt, null);
  controller.abort(); await stream.reader.cancel().catch(() => undefined);
});

test("shared production router injection preserves rule/shadow public semantics", { timeout: 10_000 }, async t => {
  for (const mode of ["rule", "shadow"]) await t.test(mode, async child => {
    const h = await fixture(child, mode);
    const body = await (await h.get(`/${id(0)}`)).json(); assert.equal(body.etaSource, "rule"); assert.equal(body.lateRisk, true);
    if (mode === "shadow") await until(() => h.calls() === 1); else assert.equal(h.calls(), 0);
    const before = h.calls(), controller = new AbortController(); child.after(() => controller.abort());
    const stream = await h.stream(controller.signal); await stream.next(); await stream.next();
    assert.equal(h.calls(), before); controller.abort(); await stream.reader.cancel().catch(() => undefined);
  });
});
