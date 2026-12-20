import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readAiEtaConfig } from "../src/ai-eta-config";
import { createAiEtaShadow } from "../src/ai-eta-shadow";
import type { AiEtaClient, AiEtaClock, AiEtaResult } from "../src/ai-eta-client";
import { createShipmentEtaResolver, type ShipmentEtaResolutionInput } from "../src/shipment-eta-resolver";

const at = Date.parse("2026-01-04T17:00:00Z");
const config = readAiEtaConfig({ AI_ETA_MODE: "ai-first", AI_ETA_URL: "http://eta.example", AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh" });
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
function input(n = 0): ShipmentEtaResolutionInput {
  return { identity: { shipmentId: uuid(n), driverId: uuid(2000), version: 1, destinationKey: "destination" }, currentStatus: "IN_TRANSIT",
    observation: { shipmentId: uuid(n), driverId: uuid(2000), eventId: uuid(3000 + n), recordedAt: new Date(at), distanceMetres: 1000, speedKmh: 36 } };
}
class Clock implements AiEtaClock {
  time = 0; timers = new Map<() => void, number>();
  now() { return this.time; }
  schedule(ms: number, callback: () => void) { this.timers.set(callback, this.time + ms); return () => { this.timers.delete(callback); }; }
  advance(ms: number) { this.time += ms; for (const [callback, due] of [...this.timers]) if (due <= this.time && this.timers.delete(callback)) callback(); }
}
function deferred<T>() { let resolve!: (value: T) => void, reject!: (value: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function setup(predict?: AiEtaClient["predict"]) {
  const clock = new Clock(); let calls = 0;
  const batches: number[] = [];
  const resolver = createShipmentEtaResolver({ config, clock, now: () => new Date(at + clock.time), client: {
    predict(rows, signal) { calls++; batches.push(rows.length); return predict ? predict(rows, signal) : Promise.resolve({ kind: "ok", durationsSeconds: rows.map(() => 300), elapsedMs: 0 }); }, close() {},
  } });
  return { resolver, clock, batches, calls: () => calls };
}

test("process cache hits, absolute TTL, eligibility, identity invalidation and LRU stay bounded", async () => {
  const h = setup(), row = input();
  assert.equal((await h.resolver.resolve(row)).etaSource, "ai");
  h.clock.advance(4999);
  assert.equal((await h.resolver.resolve(row)).estimatedDeliveryAt?.getTime(), at + 300_000);
  assert.equal(h.calls(), 1);
  h.clock.advance(1); await h.resolver.resolve(row); assert.equal(h.calls(), 2);
  for (const changed of [ { ...row, identity: { ...row.identity, version: 2 } },
    { ...row, identity: { ...row.identity, destinationKey: "changed" } },
    { ...row, observation: { ...row.observation!, speedKmh: 40 } },
    { ...row, observation: { ...row.observation!, eventId: uuid(9999) } },
    { ...row, observation: { ...row.observation!, recordedAt: new Date(at + 1) } } ]) {
    await h.resolver.resolve(changed);
  }
  assert.equal(h.calls(), 7);
  assert.equal((await h.resolver.resolve({ ...row, currentStatus: "DELIVERED" })).etaSource, "unavailable");
  h.clock.advance(30_001);
  assert.equal((await h.resolver.resolve(row)).etaSource, "unavailable"); assert.equal(h.calls(), 7); h.resolver.close();

  const lru = setup();
  for (let start = 0; start < 1000; start += 100) await lru.resolver.resolveMany(Array.from({ length: 100 }, (_, n) => input(start + n)));
  assert.equal(lru.resolver.diagnostics().cacheEntries, 1000);
  await lru.resolver.resolve(input(0)); // Promote first entry, so second is oldest.
  await lru.resolver.resolve(input(1000));
  assert.equal(lru.resolver.diagnostics().cacheEntries, 1000); assert.equal(lru.resolver.diagnostics().evictions, 1);
  const before = lru.calls(); await lru.resolver.resolve(input(0)); assert.equal(lru.calls(), before);
  await lru.resolver.resolve(input(1)); assert.equal(lru.calls(), before + 1); lru.resolver.close();
});

test("batch order and shared flights deduplicate duplicate observations across List and individual consumers", async () => {
  const pending = deferred<AiEtaResult>(); const h = setup(() => pending.promise);
  const list = h.resolver.resolveMany([input(0), input(1), input(0)]);
  const single = h.resolver.resolve(input(1)); await nextTurn();
  assert.deepEqual(h.batches, [2]); assert.equal(h.resolver.diagnostics().pending, 2);
  pending.resolve({ kind: "ok", durationsSeconds: [30, 60], elapsedMs: 0 });
  const [items, one] = await Promise.all([list, single]);
  assert.deepEqual(items.map(r => r.estimatedDeliveryAt?.getTime()), [at + 30_000, at + 60_000, at + 30_000]);
  assert.equal(one.estimatedDeliveryAt?.getTime(), at + 60_000);
  assert.equal(h.resolver.diagnostics().pending, 0); assert.equal(h.resolver.diagnostics().waiters, 0);
  assert.equal(h.clock.timers.size, 0); h.resolver.close();
});

test("pending observations and waiter registrations reject overflow immediately without an admission queue", async () => {
  const pending = deferred<AiEtaResult>(); const h = setup(() => pending.promise);
  const list = h.resolver.resolveMany(Array.from({ length: 100 }, (_, n) => input(n)));
  await nextTurn();
  assert.equal((await h.resolver.resolve(input(101))).reason, "saturated");
  const joined = Array.from({ length: 900 }, () => h.resolver.resolve(input(0)));
  assert.equal(h.resolver.diagnostics().waiters, 1000);
  assert.equal((await h.resolver.resolve(input(0))).reason, "saturated");
  assert.deepEqual(h.batches, [100]); assert.equal(h.resolver.diagnostics().pending, 100);
  h.resolver.close();
  const results = await Promise.all([list, ...joined]);
  assert.equal(results.flat().every(r => r.etaSource === "unavailable"), true);
  assert.equal(h.resolver.diagnostics().pending, 0); assert.equal(h.resolver.diagnostics().waiters, 0);
  assert.equal(h.clock.timers.size, 0);
  pending.reject(new Error("synthetic late transport failure")); await nextTurn();
});

test("one cancelled waiter does not abort a shared flight, but the final cancellation does", async () => {
  const pending = deferred<AiEtaResult>(); let signal: AbortSignal | undefined;
  const h = setup((_rows, value) => { signal = value; return pending.promise; });
  const a = new AbortController(), b = new AbortController();
  const first = h.resolver.resolve(input(), a.signal), second = h.resolver.resolve(input(), b.signal); await nextTurn();
  a.abort(); assert.equal((await first).reason, "cancelled"); assert.equal(signal?.aborted, false);
  pending.resolve({ kind: "ok", durationsSeconds: [300], elapsedMs: 0 });
  assert.equal((await second).etaSource, "ai"); assert.equal(h.calls(), 1); h.resolver.close();
  const late = deferred<AiEtaResult>(); const other = setup((_rows, value) => { signal = value; return late.promise; });
  const c = new AbortController(), request = other.resolver.resolve(input(), c.signal); await nextTurn(); c.abort();
  assert.equal((await request).reason, "cancelled"); assert.equal(signal?.aborted, true);
  assert.equal(other.resolver.diagnostics().pending, 0); assert.equal(other.clock.timers.size, 0);
  late.resolve({ kind: "ok", durationsSeconds: [300], elapsedMs: 0 }); await nextTurn();
  assert.equal(other.resolver.diagnostics().cacheEntries, 0); other.resolver.close();
});

test("prediction arrival and GPS freshness bound success reuse; failures never poison recovery", async () => {
  const short = setup(async rows => ({ kind: "ok", durationsSeconds: rows.map(() => 1), elapsedMs: 0 }));
  await short.resolver.resolve(input()); short.clock.advance(1001);
  assert.equal((await short.resolver.resolve(input())).etaSource, "rule"); assert.equal(short.calls(), 2); short.resolver.close();
  const h = setup(); const old = { ...input(), observation: { ...input().observation!, recordedAt: new Date(at - 29_999) } };
  await h.resolver.resolve(old); h.clock.advance(2);
  assert.equal((await h.resolver.resolve(old)).etaSource, "unavailable"); assert.equal(h.calls(), 1); h.resolver.close();
  let fail = true;
  const recovered = setup(async rows => fail ? { kind: "unavailable", reason: "service_unavailable", elapsedMs: 0 } :
    { kind: "ok", durationsSeconds: rows.map(() => 300), elapsedMs: 0 });
  assert.equal((await recovered.resolver.resolve(input())).etaSource, "rule"); fail = false;
  assert.equal((await recovered.resolver.resolve(input())).etaSource, "ai"); assert.equal(recovered.calls(), 2); recovered.resolver.close();
});

test("a joined waiter cannot extend the original batch deadline; shutdown clears cache and rejects new work", async () => {
  const pending = deferred<AiEtaResult>(); const h = setup(() => pending.promise);
  const first = h.resolver.resolve(input()); await nextTurn(); h.clock.advance(40);
  const joined = h.resolver.resolve(input()); h.clock.advance(10);
  for (const result of await Promise.all([first, joined])) assert.equal(result.reason, "timeout");
  assert.equal(h.resolver.diagnostics().pending, 0); assert.equal(h.clock.timers.size, 0);
  h.resolver.close(); h.resolver.close();
  assert.equal((await h.resolver.resolve(input())).reason, "closed");
  pending.resolve({ kind: "ok", durationsSeconds: [300], elapsedMs: 0 }); await nextTurn();
  assert.equal(h.resolver.diagnostics().cacheEntries, 0);
});

test("runtime shutdown is idempotent, aborts its shared transport once and accepts no late/new AI work", async t => {
  let calls = 0, aborts = 0;
  const entered = deferred<void>();
  const runtime = createAiEtaShadow({ env: { AI_ETA_MODE: "ai-first", AI_ETA_URL: "http://eta.example",
    AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh", AI_ETA_TIMEOUT_MS: "1000" }, fetchRequest: async (_url, init) => {
    calls++; entered.resolve();
    return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => {
      aborts++; reject(new Error("synthetic shutdown"));
    }, { once: true }));
  } });
  t.after(() => runtime.close());
  const row = { ...input(), observation: { ...input().observation!, recordedAt: new Date() } };
  const first = runtime.resolver.resolve(row), second = runtime.resolver.resolve(row);
  await entered.promise; runtime.close(); runtime.close();
  for (const result of await Promise.all([first, second])) {
    assert.equal(result.reason, "closed"); assert.equal(result.estimatedDeliveryAt, null);
  }
  assert.equal((await runtime.resolver.resolve(row)).reason, "closed");
  assert.equal(calls, 1); assert.equal(aborts, 1);
  const state = runtime.resolver.diagnostics(); assert.equal(state.pending, 0); assert.equal(state.waiters, 0); assert.equal(state.cacheEntries, 0);
});
