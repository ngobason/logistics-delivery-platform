import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAiEtaShadow } from "../src/ai-eta-shadow";
import { createEtaObservability } from "../src/ai-eta-observability";
import type { ShipmentEtaResolutionInput } from "../src/shipment-eta-resolver";

const env = { AI_ETA_MODE: "ai-first", AI_ETA_URL: "http://eta.example", AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh", AI_ETA_TIMEOUT_MS: "1000" };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function input(n = 1): ShipmentEtaResolutionInput {
  return { identity: { shipmentId: uuid(n), driverId: uuid(99), version: 2, destinationKey: "sensitive-synthetic-destination" },
    currentStatus: "IN_TRANSIT", observation: { shipmentId: uuid(n), driverId: uuid(99), eventId: uuid(100 + n),
      recordedAt: new Date(), speedKmh: 36, distanceMetres: 1000 } };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }

test("batch/shared/cache accounting counts transport and paired values once; public usage counts only explicit publications", async t => {
  const gate = deferred<Response>(); let calls = 0;
  const runtime = createAiEtaShadow({ env, fetchRequest: async () => { calls++; return gate.promise; } }); t.after(runtime.close);
  const rows = [input(1), input(2)];
  const list = runtime.resolver.resolveMany(rows), detail = runtime.resolver.resolve(rows[0]); await nextTurn();
  assert.equal(runtime.diagnostics().operational.inference.attempts, 1);
  assert.equal(runtime.diagnostics().operational.inference.pending, 1);
  gate.resolve(Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: [{ remaining_seconds: 30 }, { remaining_seconds: 40 }] }));
  const results = await list, one = await detail;
  for (let i = 0; i < rows.length; i++) {
    for (let repeat = 0; repeat < 5; repeat++) runtime.resolver.select(rows[i], results[i].prediction);
    runtime.resolver.recordPublication("list", runtime.resolver.select(rows[i], results[i].prediction), results[i]);
  }
  runtime.resolver.recordPublication("detail", runtime.resolver.select(rows[0], one.prediction), one);
  const cached = await runtime.resolver.resolve(rows[0]); runtime.resolver.recordPublication("detail", cached, cached);
  const stats = runtime.diagnostics(); assert.equal(calls, 1); assert.equal(stats.resolver.hits, 1); assert.equal(stats.resolver.joins, 1);
  assert.equal(stats.operational.inference.attempts, 1); assert.equal(stats.operational.inference.completed, 1);
  assert.equal(stats.operational.inference.observations, 2); assert.equal(stats.operational.inference.successRate, 1);
  assert.equal(stats.operational.paired.count, 2); assert.equal(stats.operational.public.eligibleAiFirst, 4);
  assert.equal(stats.operational.public.aiUsed, 4); assert.equal(stats.operational.public.aiUsageRate, 1);
  assert.equal(stats.operational.public.sources.list.ai, 2); assert.equal(stats.operational.public.sources.detail.ai, 2);
  assert.equal(stats.operational.resolver.waitingMs.count, 3);
  const serialized = JSON.stringify(stats); assert.doesNotMatch(serialized, /sensitive-synthetic|00000000-0000|eta\.example|recordedAt|distance_metres/);
});

test("fallback categories and denominators separate HTTP failures, invalid predictions and ineligible/cancelled consumers", async t => {
  let mode: "bad-prediction" | "http" | "ok" = "bad-prediction";
  const runtime = createAiEtaShadow({ env, fetchRequest: async () => mode === "http" ? new Response("synthetic private payload", { status: 503 }) :
    Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: [{ remaining_seconds: mode === "ok" ? 30 : 7201 }] }) }); t.after(runtime.close);
  for (const kind of ["bad-prediction", "http", "ok"] as const) {
    mode = kind; const row = input(kind === "bad-prediction" ? 1 : kind === "http" ? 2 : 3);
    const result = await runtime.resolver.resolve(row);
    runtime.resolver.recordPublication("detail", runtime.resolver.select(row, result.prediction), result);
  }
  const stale = { ...input(4), observation: { ...input(4).observation!, recordedAt: new Date(Date.now() - 31_000) } };
  const missing = await runtime.resolver.resolve(stale); runtime.resolver.recordPublication("detail", missing, missing);
  const controller = new AbortController(); controller.abort(); await runtime.resolver.resolve(input(5), controller.signal);
  const stats = runtime.diagnostics().operational;
  assert.equal(stats.inference.attempts, 3); assert.equal(stats.inference.successes, 2); assert.equal(stats.inference.successRate, 2 / 3);
  assert.equal(stats.public.eligibleAiFirst, 3); assert.equal(stats.public.aiUsed, 1); assert.equal(stats.public.fallback, 2);
  assert.equal(stats.public.aiUsageRate, 1 / 3); assert.equal(stats.public.fallbackRate, 2 / 3);
  assert.equal(stats.public.fallbackReasons.unusable_prediction, 1); assert.equal(stats.public.fallbackReasons.service_unavailable, 1);
  assert.equal(stats.resolver.cancelledOperations, 1); assert.equal(stats.public.sources.detail.unavailable, 1);
  assert.doesNotMatch(JSON.stringify(stats), /private payload/);
});

test("saturation before fetch is not an inference attempt; a cancelled shared waiter is not public AI use", async t => {
  const gate = deferred<Response>();
  const runtime = createAiEtaShadow({ env, fetchRequest: async () => gate.promise }); t.after(runtime.close);
  const row = input(), controller = new AbortController();
  const first = runtime.resolver.resolve(row, controller.signal), shared = runtime.resolver.resolve(row); await nextTurn();
  const saturated = await runtime.resolver.resolve(input(2)); runtime.resolver.recordPublication("detail", saturated, saturated);
  controller.abort(); assert.equal((await first).reason, "cancelled");
  gate.resolve(Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: [{ remaining_seconds: 30 }] }));
  const selected = await shared; runtime.resolver.recordPublication("detail", selected, selected);
  const stats = runtime.diagnostics().operational;
  assert.equal(stats.inference.attempts, 1); assert.equal(stats.inference.preflightRejections.saturated, 1);
  assert.equal(stats.public.eligibleAiFirst, 2); assert.equal(stats.public.aiUsed, 1); assert.equal(stats.public.fallbackReasons.saturated, 1);
});

test("legacy shadow success never becomes public AI usage, and retained SSE emissions do not inflate resolution rates", async t => {
  const runtime = createAiEtaShadow({ env: { ...env, AI_ETA_MODE: "shadow" }, fetchRequest: async () =>
    Response.json({ model_version: "v2-mae/hgb-b-mae", predictions: [{ remaining_seconds: 30 }] }) }); t.after(runtime.close);
  const events = new EventEmitter();
  const response = { destroyed: false, writableFinished: true, once: events.once.bind(events), off: events.off.bind(events) } as unknown as Parameters<typeof runtime.shadow.submit>[1];
  runtime.shadow.submit([input().observation!], response);
  await nextTurn(); await nextTurn();
  const result = await runtime.resolver.resolve(input()); runtime.resolver.recordPublication("detail", result, result);
  const stats = runtime.diagnostics().operational;
  assert.equal(stats.inference.successes, 1); assert.equal(stats.public.aiUsed, 0); assert.equal(stats.public.eligibleAiFirst, 0);
  assert.equal(stats.public.aiUsageRate, null); assert.equal(stats.public.sources.detail.rule, 1);
  const metrics = createEtaObservability("ai-first");
  metrics.publication("sse-initial", "ai", true);
  for (let n = 0; n < 100; n++) metrics.publication("sse-push", "ai", true);
  metrics.publication("sse-complete", "unavailable", false);
  assert.equal(metrics.snapshot().public.aiUsed, 1); assert.equal(metrics.snapshot().public.sources["sse-push"].ai, 100);
});

test("histograms, labels and exported snapshots remain bounded and detached from mutable diagnostics consumers", () => {
  const metrics = createEtaObservability("ai-first");
  for (let n = 0; n < 5000; n++) {
    metrics.attempt(); metrics.inference({ kind: "ok", durationsSeconds: [30], elapsedMs: n % 50 }, 1, true);
    metrics.wait(n % 100, false); metrics.pair(30, 100);
    metrics.publication("detail", "rule", true, "synthetic private unknown reason");
  }
  const first = metrics.snapshot(); assert.equal(first.inference.latencyMs.buckets.length, 10);
  assert.equal(first.inference.latencyMs.count, 5000); assert.equal(first.inference.latencyMs.p95, 50);
  assert.equal(first.paired.count, 5000); assert.equal(first.public.fallbackReasons.other, 5000);
  assert.ok(JSON.stringify(first).length < 7000); assert.doesNotMatch(JSON.stringify(first), /synthetic private/);
  first.inference.outcomes.ok = 0; first.inference.latencyMs.buckets[0] = 0;
  assert.equal(metrics.snapshot().inference.outcomes.ok, 5000);
});
