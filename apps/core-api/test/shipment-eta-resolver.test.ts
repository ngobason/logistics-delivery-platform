import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAiEtaClient, type AiEtaClient, type AiEtaClock, type AiEtaResult } from "../src/ai-eta-client";
import { readAiEtaConfig } from "../src/ai-eta-config";
import { createAiEtaShadow } from "../src/ai-eta-shadow";
import { estimateDeliveryAt } from "../src/eta-estimation";
import type { ShipmentEtaObservation } from "../src/shipment-eta";
import { AI_ETA_MODEL_VERSION, createShipmentEtaResolver, type ShipmentEtaPrediction,
  type ShipmentEtaIdentity } from "../src/shipment-eta-resolver";

const at = Date.parse("2026-01-04T17:00:00Z");
const env = { AI_ETA_MODE: "ai-first", AI_ETA_URL: "http://eta.example", AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh" };
const config = readAiEtaConfig(env);
const ids = Array.from({ length: 4 }, (_, n) => `00000000-0000-4000-8000-00000000000${n}`);

type Fixture = { identity: { -readonly [K in keyof ShipmentEtaIdentity]: ShipmentEtaIdentity[K] };
  currentStatus: string; observation: (ShipmentEtaObservation & { driverId: string }) | null };

function input(age = 1000): Fixture {
  return { identity: { shipmentId: ids[0], driverId: ids[1], version: 2, destinationKey: "synthetic-destination" },
    currentStatus: "IN_TRANSIT", observation: { shipmentId: ids[0], driverId: ids[1], eventId: ids[2],
      recordedAt: new Date(at - age), distanceMetres: 1000, speedKmh: 36 } };
}

class Clock implements AiEtaClock {
  time = 0;
  timers = new Map<() => void, number>();
  now() { return this.time; }
  schedule(ms: number, callback: () => void) {
    this.timers.set(callback, this.time + ms);
    return () => { this.timers.delete(callback); };
  }
  advance(ms: number, runTimers = true) {
    this.time += ms;
    if (runTimers) for (const [callback, due] of [...this.timers]) {
      if (due <= this.time && this.timers.delete(callback)) callback();
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(outcome: AiEtaResult = { kind: "ok", durationsSeconds: [300], elapsedMs: 0 }, mode = "ai-first") {
  const clock = new Clock();
  let calls = 0;
  const client: AiEtaClient = { async predict(rows) {
    calls++;
    assert.deepEqual(rows, [{ distance_metres: 1000, speed_kmh: 36, hour_of_day: 23, day_of_week: 6 }]);
    return outcome;
  }, close() {} };
  const resolver = createShipmentEtaResolver({ config: readAiEtaConfig({ ...env, AI_ETA_MODE: mode }), client,
    now: () => new Date(at + clock.time), clock });
  return { resolver, clock, calls: () => calls };
}

test("rule and shadow never await/call AI and preserve rule ETA and observation provenance", async () => {
  for (const mode of ["rule", "shadow", "invalid"]) {
    const h = setup(undefined, mode), row = input();
    const result = await h.resolver.resolve(row);
    assert.equal(result.etaSource, "rule");
    assert.deepEqual(result.estimatedDeliveryAt, estimateDeliveryAt(1000, 36, new Date(at)));
    assert.deepEqual(result.etaObservedAt, row.observation!.recordedAt);
    assert.equal(h.calls(), 0);
    assert.equal(h.clock.timers.size, 0);
  }
});

test("AI-first anchors arrival and Vietnam time features at measured GPS, not consumption time", async () => {
  const h = setup(), row = input();
  const result = await h.resolver.resolve(row);
  assert.equal(h.calls(), 1);
  assert.equal(result.etaSource, "ai");
  assert.equal(result.estimatedDeliveryAt?.getTime(), at - 1000 + 300_000);
  assert.equal(result.etaObservedAt?.getTime(), at - 1000);
  assert.equal(result.eventId, ids[2]);
  assert.deepEqual(result.identity, row.identity);
  h.clock.advance(1);
  assert.equal(h.resolver.select(row, result.prediction).estimatedDeliveryAt?.getTime(), at - 1000 + 300_000);
  assert.equal(h.clock.timers.size, 0);
});

test("invalid final AI arrival is rejected even while the uncapped rule timestamp remains representable", async () => {
  const row = input(0), wall = 8_640_000_000_000_000 - 1000;
  row.observation!.recordedAt = new Date(wall); row.observation!.distanceMetres = 1;
  const resolver = createShipmentEtaResolver({ config, now: () => new Date(wall),
    client: { async predict() { return { kind: "ok", durationsSeconds: [300], elapsedMs: 0 }; }, close() {} } });
  const result = await resolver.resolve(row);
  assert.equal(result.reason, "unusable_prediction"); assert.equal(result.etaSource, "rule");
  assert.equal(result.estimatedDeliveryAt?.getTime(), wall + 100);
  resolver.close();
});

test("unexpected client rejection is sanitized and prediction count mismatch uses rule", async () => {
  for (const predict of [async () => { throw new Error("synthetic-private-details"); },
    async (): Promise<AiEtaResult> => ({ kind: "ok", durationsSeconds: [], elapsedMs: 0 })]) {
    const resolver = createShipmentEtaResolver({ config, now: () => new Date(at), client: { predict, close() {} } });
    const result = await resolver.resolve(input());
    assert.equal(result.etaSource, "rule"); assert.doesNotMatch(JSON.stringify(result), /synthetic-private-details/);
    resolver.close();
  }
});

test("duration range, millisecond rounding, zero and past guards do not cap rule fallback", () => {
  const h = setup(), row = input(0);
  const prediction = (durationSeconds: number): ShipmentEtaPrediction => ({ input: row, modelVersion: AI_ETA_MODEL_VERSION,
    timezone: env.AI_ETA_TIMEZONE, durationSeconds });
  for (const seconds of [0.001, 1.2345, 7200]) {
    const result = h.resolver.select(row, prediction(seconds));
    assert.equal(result.etaSource, "ai");
    assert.equal(result.estimatedDeliveryAt?.getTime(), at + Math.round(seconds * 1000));
  }
  for (const seconds of [0, -1, NaN, Infinity, -Infinity, 7200.0001, Number.MAX_VALUE, 0.0001]) {
    const result = h.resolver.select(row, prediction(seconds));
    assert.equal(result.etaSource, "rule");
    assert.equal(result.reason, "unusable_prediction");
  }
  const zero = input(0); zero.observation!.distanceMetres = 0;
  assert.equal(h.resolver.select(zero, { ...prediction(0), input: zero }).etaSource, "ai");
  h.clock.advance(1);
  assert.equal(h.resolver.select(zero, { ...prediction(0), input: zero }).etaSource, "rule");
  const far = input(0); far.observation!.distanceMetres = 100_000; far.observation!.speedKmh = 5;
  const fallback = h.resolver.select(far, { ...prediction(7201), input: far });
  assert.equal(fallback.etaSource, "rule");
  assert.equal(fallback.estimatedDeliveryAt!.getTime() - fallback.evaluatedAt.getTime(), 72_000_000);
});

test("semantic rejection falls back without retry; null shared inputs never reach inference", async () => {
  const h = setup({ kind: "ok", durationsSeconds: [7201], elapsedMs: 0 });
  assert.equal((await h.resolver.resolve(input())).reason, "unusable_prediction");
  assert.equal(h.calls(), 1);
  const bad = [input(-1), input(30_001), input()]; bad[2].observation = null;
  for (const status of ["CREATED", "ASSIGNED", "DELIVERED", "FAILED_DELIVERY"]) bad.push({ ...input(), currentStatus: status });
  for (const speed of [0, 4.999, 120.001, NaN, Infinity]) {
    const row = input(); row.observation!.speedKmh = speed; bad.push(row);
  }
  for (const distance of [-1, NaN, Infinity]) { const row = input(); row.observation!.distanceMetres = distance; bad.push(row); }
  const invalidDate = input(); invalidDate.observation!.recordedAt = new Date(NaN); bad.push(invalidDate);
  for (const row of bad) {
    const result = await h.resolver.resolve(row);
    assert.equal(result.etaSource, "unavailable");
    assert.equal(result.estimatedDeliveryAt, null);
    assert.equal(result.etaObservedAt, null);
  }
  assert.equal(h.calls(), 1);
});

test("freshness boundaries are inclusive and selection can revalidate after a later identity query", () => {
  const h = setup();
  for (const age of [0, 30_000]) assert.equal(h.resolver.select(input(age)).etaSource, "rule");
  const row = input(30_000), p = { input: row, modelVersion: AI_ETA_MODEL_VERSION, timezone: env.AI_ETA_TIMEZONE, durationSeconds: 300 };
  assert.equal(h.resolver.select(row, p).etaSource, "ai");
  h.clock.advance(1);
  assert.equal(h.resolver.select(row, p).etaSource, "unavailable");
});

test("invalid observation and prediction identities cannot publish AI", async () => {
  const h = setup();
  const bad = input(); bad.observation!.driverId = ids[3];
  assert.equal((await h.resolver.resolve(bad)).reason, "invalid_identity");
  bad.observation!.driverId = ids[1]; bad.observation!.eventId = "invalid";
  assert.equal((await h.resolver.resolve(bad)).reason, "invalid_identity");
  assert.equal(h.calls(), 0);
  const row = input();
  const p: ShipmentEtaPrediction = { input: row, modelVersion: AI_ETA_MODEL_VERSION, timezone: env.AI_ETA_TIMEZONE, durationSeconds: 300 };
  for (const changed of [ { ...row, identity: { ...row.identity, version: 3 } },
    { ...row, identity: { ...row.identity, destinationKey: "other-destination" } },
    { ...row, observation: { ...row.observation!, eventId: ids[3] } } ]) {
    assert.equal(h.resolver.select(row, { ...p, input: changed }).reason, "invalid_identity");
  }
  assert.equal(h.resolver.select(row, { ...p, modelVersion: "wrong" }).reason, "invalid_identity");
  assert.equal(h.resolver.select(row, { ...p, timezone: "Europe/Lisbon" }).reason, "invalid_identity");
});

test("AI transport failures all use one rule fallback; a later success recovers", async () => {
  const reasons = ["timeout", "saturated", "network_error", "http_error", "service_unavailable", "invalid_response", "response_too_large", "redirect"] as const;
  for (const reason of reasons) {
    const h = setup({ kind: "unavailable", reason, elapsedMs: 0 });
    const result = await h.resolver.resolve(input());
    assert.equal(result.etaSource, "rule"); assert.equal(result.reason, reason); assert.equal(h.calls(), 1);
  }
  const clock = new Clock(); let calls = 0;
  const client: AiEtaClient = { async predict() { return ++calls === 1 ? { kind: "unavailable", reason: "network_error", elapsedMs: 0 } :
    { kind: "ok", durationsSeconds: [300], elapsedMs: 0 }; }, close() {} };
  const resolver = createShipmentEtaResolver({ config, client, clock, now: () => new Date(at) });
  assert.equal((await resolver.resolve(input())).etaSource, "rule");
  assert.equal((await resolver.resolve(input())).etaSource, "ai");
  assert.equal(calls, 2);
});

test("bounded deadline works even with a client that ignores cancellation and rejects late", async () => {
  const clock = new Clock(), pending = deferred<AiEtaResult>();
  let signal: AbortSignal | undefined;
  const client: AiEtaClient = { predict(_rows, value) { signal = value; return pending.promise; }, close() {} };
  const resolver = createShipmentEtaResolver({ config, client, clock, now: () => new Date(at + clock.time) });
  const request = resolver.resolve(input()); await nextTurn();
  clock.advance(50);
  const result = await request;
  assert.equal(result.etaSource, "rule"); assert.equal(result.reason, "timeout");
  assert.equal(result.estimatedDeliveryAt?.getTime(), at + 50 + 100_000);
  assert.equal(signal?.aborted, true);
  assert.equal(clock.timers.size, 0);
  pending.reject(new Error("synthetic late failure")); await nextTurn();
});

test("freshness, deadline and caller mutation are rechecked at consumption", async () => {
  for (const stale of [false, true]) {
    const clock = new Clock(), pending = deferred<AiEtaResult>();
    const resolver = createShipmentEtaResolver({ config, clock, now: () => new Date(at + clock.time),
      client: { predict: () => pending.promise, close() {} } });
    const row = input(stale ? 30_000 : 1000), request = resolver.resolve(row); await nextTurn();
    row.observation!.recordedAt.setTime(0); row.identity.version = 99;
    clock.advance(stale ? 1 : 50, false);
    pending.resolve({ kind: "ok", durationsSeconds: [300], elapsedMs: 0 });
    const result = await request;
    assert.equal(result.etaSource, stale ? "unavailable" : "rule");
    assert.equal(result.reason, stale ? "ineligible" : "timeout");
    assert.equal(result.identity.version, 2);
    assert.equal(clock.timers.size, 0);
  }
});

test("caller cancel and shutdown never publish late AI, clean timers and do not close an injected shared client", async () => {
  for (const shutdown of [false, true]) {
    const clock = new Clock(), pending = deferred<AiEtaResult>(), controller = new AbortController();
    let closes = 0, signal: AbortSignal | undefined;
    const resolver = createShipmentEtaResolver({ config, clock, now: () => new Date(at),
      client: { predict(_rows, value) { signal = value; return pending.promise; }, close() { closes++; } } });
    const request = resolver.resolve(input(), controller.signal); await nextTurn();
    if (shutdown) { resolver.close(); resolver.close(); } else controller.abort();
    const result = await request;
    assert.equal(result.etaSource, "unavailable"); assert.equal(result.reason, shutdown ? "closed" : "cancelled");
    assert.equal(signal?.aborted, true); assert.equal(clock.timers.size, 0); assert.equal(closes, 0);
    pending.resolve({ kind: "ok", durationsSeconds: [300], elapsedMs: 0 }); await nextTurn();
    assert.equal(result.estimatedDeliveryAt, null);
    if (shutdown) assert.equal((await resolver.resolve(input())).reason, "closed");
  }
  const h = setup(), controller = new AbortController(); controller.abort();
  assert.equal((await h.resolver.resolve(input(), controller.signal)).reason, "cancelled"); assert.equal(h.calls(), 0);
});

test("existing bounded client enforces exact model version and response validation for resolver", async () => {
  for (const body of [ { model_version: "wrong", predictions: [{ remaining_seconds: 300 }] },
    { model_version: AI_ETA_MODEL_VERSION, predictions: [] },
    { model_version: AI_ETA_MODEL_VERSION, predictions: [{ remaining_seconds: 7201 }] } ]) {
    const clock = new Clock(); let calls = 0;
    const client = createAiEtaClient(config, { clock, fetchRequest: async () => { calls++; return Response.json(body); } });
    const resolver = createShipmentEtaResolver({ config, client, clock, now: () => new Date(at) });
    const result = await resolver.resolve(input());
    assert.equal(result.etaSource, "rule");
    assert.equal(result.reason, body.model_version === "wrong" || !body.predictions.length ? "invalid_response" : "unusable_prediction");
    assert.equal(calls, 1); resolver.close(); client.close(); assert.equal(clock.timers.size, 0);
  }
});

test("AI-first runtime uses one client budget and disables duplicate shadow submission", async () => {
  let calls = 0;
  const response = deferred<Response>();
  const runtime = createAiEtaShadow({ env: { ...env, AI_ETA_TIMEOUT_MS: "1000" },
    fetchRequest: async () => { calls++; return response.promise; } });
  const row = input(); row.observation!.recordedAt = new Date(Date.now() - 1000);
  const request = runtime.resolver.resolve(row); await nextTurn();
  const other = input(); other.identity.shipmentId = ids[3]; other.observation!.shipmentId = ids[3];
  other.observation!.recordedAt = row.observation!.recordedAt;
  assert.equal((await runtime.resolver.resolve(other)).reason, "saturated");
  response.resolve(Response.json({ model_version: AI_ETA_MODEL_VERSION, predictions: [{ remaining_seconds: 300 }] }));
  assert.equal((await request).etaSource, "ai");
  assert.equal(calls, 1); assert.equal(runtime.shadow.enabled, false);
  runtime.close(); assert.equal((await runtime.resolver.resolve(row)).reason, "closed");
});
