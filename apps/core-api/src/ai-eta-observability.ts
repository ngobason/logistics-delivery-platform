import { AsyncLocalStorage } from "node:async_hooks";
import { createAiEtaClient, type AiEtaResult } from "./ai-eta-client";
import type { AiEtaConfig, AiEtaMode } from "./ai-eta-config";

export const ETA_READ_TYPES = ["list", "detail", "tracking-rest", "sse-initial", "sse-refresh", "sse-push", "sse-expiry", "sse-complete"] as const;
export type EtaReadType = typeof ETA_READ_TYPES[number];
const reasons = ["timeout", "saturated", "service_unavailable", "network_error", "http_error", "invalid_response",
  "unusable_prediction", "ineligible", "invalid_identity", "configuration", "cancelled", "closed", "other"] as const;
function category(reason?: string): typeof reasons[number] {
  if (reason === "disabled" || reason === "invalid_configuration") return "configuration";
  if (reason === "response_too_large" || reason === "redirect") return "invalid_response";
  return reasons.includes(reason as typeof reasons[number]) ? reason as typeof reasons[number] : "other";
}

function histogram(bounds: readonly number[]) {
  const buckets = Array(bounds.length + 1).fill(0) as number[];
  let count = 0, sum = 0;
  return {
    add(value: number) {
      if (!Number.isFinite(value) || value < 0) return;
      const index = bounds.findIndex(bound => value <= bound);
      buckets[index < 0 ? bounds.length : index]++; count++; sum += value;
    },
    snapshot() {
      function percentile(q: number) {
        if (!count) return null;
        let seen = 0;
        for (let i = 0; i < buckets.length; i++) { seen += buckets[i]; if (seen >= Math.ceil(count * q)) return bounds[i] ?? null; }
        return null;
      }
      return { count, sum, bounds: [...bounds, null], buckets: [...buckets],
        // Bucket upper bounds, not exact samples; null denotes no samples or overflow.
        p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
    },
  };
}

/** Fixed-size process aggregates only: no identities, raw errors, samples or response retention. */
export function createEtaObservability(mode: AiEtaMode) {
  const outcomes = Object.fromEntries(["ok", ...reasons].map(reason => [reason, 0]));
  const rejected = Object.fromEntries(reasons.map(reason => [reason, 0]));
  const fallbacks = Object.fromEntries(reasons.map(reason => [reason, 0]));
  const sources = Object.fromEntries(ETA_READ_TYPES.map(read => [read, { ai: 0, rule: 0, unavailable: 0 }]));
  const latency = histogram([1, 5, 10, 25, 50, 100, 250, 500, 1000]);
  const waiting = histogram([1, 5, 10, 25, 50, 100, 250, 500, 1000]);
  const differences = histogram([0, 1, 5, 30, 60, 300, 1800, 7200]);
  let attempts = 0, completed = 0, observations = 0, successes = 0, eligible = 0, used = 0, fallback = 0, cancelled = 0, paired = 0, signedDelta = 0;
  return {
    attempt() { attempts++; },
    inference(result: AiEtaResult, count: number, started: boolean) {
      if (!started) { if (result.kind === "unavailable") rejected[category(result.reason)]++; return; }
      completed++; observations += count; outcomes[result.kind === "ok" ? "ok" : category(result.reason)]++;
      if (result.kind === "ok") successes++;
      latency.add(result.elapsedMs);
    },
    wait(ms: number, isCancelled: boolean) { waiting.add(ms); if (isCancelled) cancelled++; },
    pair(ai: number, rule: number) {
      if (!Number.isFinite(ai) || !Number.isFinite(rule)) return;
      paired++; signedDelta += ai - rule; differences.add(Math.abs(ai - rule));
    },
    publication(read: EtaReadType, source: "ai" | "rule" | "unavailable", isEligible: boolean, reason?: string) {
      if (!ETA_READ_TYPES.includes(read)) return;
      const safeSource = source === "ai" || source === "rule" ? source : "unavailable";
      sources[read][safeSource]++;
      // Repeated GPS/expiry/complete frames are emissions, not new public resolutions.
      if (read === "sse-push" || read === "sse-expiry" || read === "sse-complete") return;
      if (mode !== "ai-first" || !isEligible) return;
      eligible++; if (safeSource === "ai") used++; else { fallback++; fallbacks[category(reason)]++; }
    },
    snapshot() {
      return { mode, modelVersion: "v2-mae/hgb-b-mae", inference: { attempts, completed, pending: attempts - completed, observations, successes,
        successRate: completed ? successes / completed : null, outcomes: { ...outcomes }, preflightRejections: { ...rejected }, latencyMs: latency.snapshot() },
        public: { sources: Object.fromEntries(Object.entries(sources).map(([read, value]) => [read, { ...value }])), eligibleAiFirst: eligible,
          aiUsed: used, fallback, aiUsageRate: eligible ? used / eligible : null, fallbackRate: eligible ? fallback / eligible : null,
          fallbackReasons: { ...fallbacks } }, resolver: { waitingMs: waiting.snapshot(), cancelledOperations: cancelled },
        paired: { count: paired, signedDeltaSeconds: signedDelta, absoluteDeltaSeconds: differences.snapshot(),
          interpretation: "AI duration minus rule duration on the same GPS anchor; agreement is not accuracy" } };
    },
  };
}
export type EtaObservability = ReturnType<typeof createEtaObservability>;

/** The bounded client's fetch wrapper marks actual POST attempts; preflight saturation is separate.
 * Async context holds only one boolean per active call, never telemetry history or request identity. */
export function createObservedEtaClient(config: AiEtaConfig, metrics: EtaObservability, fetchRequest: typeof fetch = fetch) {
  const calls = new AsyncLocalStorage<{ started: boolean }>();
  const client = createAiEtaClient(config, { fetchRequest: (url, init) => {
    const call = calls.getStore(); if (call) call.started = true;
    metrics.attempt(); return fetchRequest(url, init);
  } });
  return { close: () => client.close(), predict: (rows: Parameters<typeof client.predict>[0], signal?: AbortSignal) =>
    calls.run({ started: false }, async () => {
      const call = calls.getStore()!;
      const result = await client.predict(rows, signal);
      metrics.inference(result, rows.length, call.started);
      if (call.started && result.kind === "ok") result.durationsSeconds.forEach((value, i) =>
        metrics.pair(value, rows[i].distance_metres * 3.6 / rows[i].speed_kmh));
      return result;
    }) };
}
