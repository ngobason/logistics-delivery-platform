import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createClient } from "redis";
import { createAiEtaClient } from "../src/ai-eta-client";
import { readAiEtaConfig } from "../src/ai-eta-config";
import { createEtaObservability } from "../src/ai-eta-observability";
import { createShipmentEtaResolver, type ShipmentEtaResolutionInput } from "../src/shipment-eta-resolver";
import { createCoreHarness, type Actor, type CoreHarnessOptions, type Driver } from "./helpers/core-integration";
import { BoundedSamples, createIsolatedGenerator, isolatedWorkload, runLoadWindow } from "./helpers/eta-performance-load";
import { observeIsolatedCore } from "./helpers/eta-performance-diagnostics";

type EtaSource = "ai" | "rule" | "unavailable";
type ReadBody = { etaSource?: EtaSource; estimatedDeliveryAt?: string | null; etaObservedAt?: string | null };
type ObservationSeed = {
  shipmentId: string;
  driverId: string;
  sequenceNumber: number;
  eventId: string;
  recordedAt: string;
  latitude: number;
  longitude: number;
  speedKmh: number;
};
type Snapshot = ReturnType<typeof import("../src/server").readAiEtaShadowDiagnostics>;
type Histogram = Snapshot["operational"]["inference"]["latencyMs"];

const enabled = process.env.ETA_PERF_RUN === "1";
const MAX_SAMPLE_CAP = 100_000;
const MAX_DURATION_MS = 120_000;
const MAX_WARMUP_MS = 30_000;
const MAX_FIXTURES = 500;
const MAX_SSE_CLIENTS = 500;
const MAX_LOAD_CONCURRENCY = 1_000;
const TEST_TIMEOUT_MS = 15 * 60_000;
const SINGLE_FLIGHT_PROBE_TIMEOUT_MS = 1_000;
const SINGLE_FLIGHT_PROBE_CONSUMERS = 50;

function positiveInteger(name: string, raw: string | undefined, fallback: number, maximum: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new Error(`${name} must be between 1 and ${maximum}`);
  return value;
}

function loadLevels(raw: string | undefined): number[] {
  if (!raw) return [10];
  const allowed = new Set([10, 50, 100, 300, 800]);
  const levels = raw.split(",").map(value => Number(value.trim()));
  if (!levels.length || levels.some(value => !allowed.has(value)) || new Set(levels).size !== levels.length) {
    throw new Error("ETA_PERF_LEVELS must be a comma-separated subset of 10,50,100,300,800");
  }
  return levels;
}

function counterDelta(before: number, after: number) {
  const delta = after - before;
  assert.ok(Number.isFinite(delta) && delta >= 0, "invalid cumulative counter delta");
  return delta;
}

function counterMapDelta(before: Record<string, number>, after: Record<string, number>) {
  return Object.fromEntries(Object.entries(after).map(([key, value]) => [key, counterDelta(before[key] ?? 0, value)]));
}

function histogramDelta(before: Histogram, after: Histogram): Histogram {
  assert.deepEqual(after.bounds, before.bounds);
  assert.equal(after.buckets.length, after.bounds.length);
  assert.equal(before.buckets.length, after.buckets.length);
  const bounds = [...after.bounds];
  const buckets = after.buckets.map((value, i) => counterDelta(before.buckets[i], value));
  const count = counterDelta(before.count, after.count);
  assert.equal(buckets.reduce((sum, value) => sum + value, 0), count);
  function estimate(q: number) {
    if (!count) return null;
    const rank = Math.ceil(count * q);
    let seen = 0;
    for (const [i, value] of buckets.entries()) {
      seen += value;
      if (seen >= rank) return bounds[i]; // null is the overflow bucket.
    }
    throw new Error("histogram rank exceeds sample count");
  }
  return { count, sum: counterDelta(before.sum, after.sum), bounds, buckets,
    p50: estimate(.5), p95: estimate(.95), p99: estimate(.99) };
}

const rateOrNull = (numerator: number, denominator: number) => denominator ? numerator / denominator : null;
const endpoints = <T>(start: T, end: T) => ({ start, end });

function diagnosticDelta(before: Snapshot, after: Snapshot) {
  const a = before.operational, b = after.operational;
  const completed = counterDelta(a.inference.completed, b.inference.completed);
  const successes = counterDelta(a.inference.successes, b.inference.successes);
  const eligible = counterDelta(a.public.eligibleAiFirst, b.public.eligibleAiFirst);
  const aiUsed = counterDelta(a.public.aiUsed, b.public.aiUsed);
  const fallback = counterDelta(a.public.fallback, b.public.fallback);
  const x = before.resolver, y = after.resolver;
  return {
    mode: after.mode, configuration: after.configuration,
    outcomes: Object.fromEntries(Object.entries(after.outcomes).map(([key, value]) => {
      const previous = before.outcomes[key];
      return [key, { count: counterDelta(previous?.count ?? 0, value.count),
        totalElapsedMs: counterDelta(previous?.totalElapsedMs ?? 0, value.totalElapsedMs) }];
    })),
    resolver: {
      ...counterMapDelta({ hits: x.hits, misses: x.misses, joins: x.joins, evictions: x.evictions, rejected: x.rejected },
        { hits: y.hits, misses: y.misses, joins: y.joins, evictions: y.evictions, rejected: y.rejected }),
      cacheEntries: endpoints(x.cacheEntries, y.cacheEntries), pending: endpoints(x.pending, y.pending),
      waiters: endpoints(x.waiters, y.waiters), closed: endpoints(x.closed, y.closed),
    },
    operational: {
      mode: b.mode, modelVersion: b.modelVersion,
      inference: {
        attempts: counterDelta(a.inference.attempts, b.inference.attempts), completed, successes,
        pending: endpoints(a.inference.pending, b.inference.pending),
        observations: counterDelta(a.inference.observations, b.inference.observations),
        successRate: rateOrNull(successes, completed),
        outcomes: counterMapDelta(a.inference.outcomes, b.inference.outcomes),
        preflightRejections: counterMapDelta(a.inference.preflightRejections, b.inference.preflightRejections),
        latencyMs: histogramDelta(a.inference.latencyMs, b.inference.latencyMs),
      },
      public: {
        sources: Object.fromEntries(Object.entries(b.public.sources).map(([key, value]) =>
          [key, counterMapDelta(a.public.sources[key], value)])),
        eligibleAiFirst: eligible, aiUsed, fallback, aiUsageRate: rateOrNull(aiUsed, eligible),
        fallbackRate: rateOrNull(fallback, eligible),
        fallbackReasons: counterMapDelta(a.public.fallbackReasons, b.public.fallbackReasons),
      },
      resolver: { waitingMs: histogramDelta(a.resolver.waitingMs, b.resolver.waitingMs),
        cancelledOperations: counterDelta(a.resolver.cancelledOperations, b.resolver.cancelledOperations) },
      paired: { count: counterDelta(a.paired.count, b.paired.count),
        signedDeltaSeconds: b.paired.signedDeltaSeconds - a.paired.signedDeltaSeconds,
        absoluteDeltaSeconds: histogramDelta(a.paired.absoluteDeltaSeconds, b.paired.absoluteDeltaSeconds),
        interpretation: b.paired.interpretation },
    },
  };
}

function validateDiagnosticDelta() {
  const metrics = createEtaObservability("ai-first");
  const base = { mode: "ai-first", configuration: { kind: "enabled" }, outcomes: {},
    resolver: { cacheEntries: 1, pending: 1, waiters: 1, hits: 1, misses: 1, joins: 0, evictions: 0, rejected: 0, closed: false } } as const;
  metrics.attempt();
  metrics.inference({ kind: "ok", durationsSeconds: [60], elapsedMs: 100 }, 1, true);
  metrics.publication("tracking-rest", "ai", true);
  metrics.attempt();
  const before: Snapshot = { ...base, operational: metrics.snapshot() };
  metrics.inference({ kind: "unavailable", reason: "timeout", elapsedMs: 8 }, 1, true);
  metrics.publication("sse-refresh", "rule", true, "timeout");
  metrics.pair(60, 65);
  const after: Snapshot = { ...base, resolver: { ...base.resolver, pending: 0, waiters: 0 }, operational: metrics.snapshot() };
  const delta = diagnosticDelta(before, after);
  const inference = delta.operational.inference;
  assert.deepEqual(inference.pending, { start: 1, end: 0 });
  assert.equal(inference.attempts, 0);
  assert.equal(inference.completed, 1);
  assert.equal(inference.successRate, 0);
  assert.deepEqual(inference.latencyMs, { count: 1, sum: 8, bounds: after.operational.inference.latencyMs.bounds,
    buckets: [0, 0, 1, 0, 0, 0, 0, 0, 0, 0], p50: 10, p95: 10, p99: 10 });
  assert.equal(delta.operational.public.aiUsageRate, 0);
  assert.equal(delta.operational.public.fallbackRate, 1);
  assert.equal(delta.operational.public.sources["sse-refresh"].rule, 1);
  assert.equal(delta.operational.paired.signedDeltaSeconds, -5);
  assert.deepEqual(delta.resolver.pending, { start: 1, end: 0 });
  const empty = diagnosticDelta(after, after).operational;
  assert.equal(empty.public.aiUsageRate, null);
  assert.equal(empty.public.fallbackRate, null);
  assert.equal(empty.inference.successRate, null);
  assert.equal(empty.inference.latencyMs.p95, null);
  metrics.attempt();
  metrics.inference({ kind: "ok", durationsSeconds: [60], elapsedMs: 1001 }, 1, true);
  const overflow = histogramDelta(after.operational.inference.latencyMs, metrics.snapshot().inference.latencyMs);
  assert.equal(overflow.buckets.at(-1), 1);
  assert.equal(overflow.p95, null);
}

function percentileBuffer(map: Map<string, BoundedSamples>, name: string, capacity: number): BoundedSamples {
  let samples = map.get(name);
  if (!samples) { samples = new BoundedSamples(capacity); map.set(name, samples); }
  return samples;
}

function parseDataFrames(text: string) {
  return text.split("\n\n").flatMap(frame => {
    const data = frame.split("\n").find(line => line.startsWith("data: "));
    if (!data) return [];
    try { return [JSON.parse(data.slice(6)) as Record<string, unknown>]; }
    catch { return []; }
  });
}

function summarizeSources(bodies: readonly ReadBody[]) {
  const counts: Record<EtaSource, number> = { ai: 0, rule: 0, unavailable: 0 };
  for (const body of bodies) {
    const source = body.etaSource;
    if (source === "ai" || source === "rule" || source === "unavailable") counts[source]++;
    else counts.unavailable++;
  }
  return counts;
}

function createSseReader(response: Response, controller: AbortController) {
  assert.equal(response.status, 200, "authorized SSE stream must open");
  const reader = response.body?.getReader();
  assert.ok(reader, "SSE response must have a body");
  const queued: Record<string, unknown>[] = [];
  const waiters: Array<{ predicate: (frame: Record<string, unknown>) => boolean; resolve: (frame: Record<string, unknown>) => void;
    reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  let partial = "";
  let ended: Error | undefined;
  const decoder = new TextDecoder();

  function dispatch(frame: Record<string, unknown>) {
    const index = waiters.findIndex(waiter => waiter.predicate(frame));
    if (index < 0) { queued.push(frame); if (queued.length > 128) queued.shift(); return; }
    const waiter = waiters.splice(index, 1)[0];
    clearTimeout(waiter.timer);
    waiter.resolve(frame);
  }

  const pumping = (async () => {
    try {
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        partial += decoder.decode(value, { stream: true });
        if (partial.length > 64 * 1024) partial = partial.slice(-32 * 1024);
        const boundary = /\r?\n\r?\n/g;
        let match: RegExpExecArray | null;
        let consumed = 0;
        while ((match = boundary.exec(partial))) {
          const end = match.index + match[0].length;
          for (const frame of parseDataFrames(partial.slice(consumed, end).replace(/\r\n/g, "\n"))) dispatch(frame);
          consumed = end;
        }
        if (consumed) partial = partial.slice(consumed);
      }
    } catch (error) {
      if (!controller.signal.aborted) ended = error instanceof Error ? error : new Error("SSE stream failed");
    } finally {
      for (const waiter of waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(ended ?? new Error("SSE stream ended")); }
    }
  })();

  return {
    next(predicate: (frame: Record<string, unknown>) => boolean, timeoutMs = 10_000) {
      const index = queued.findIndex(predicate);
      if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
      if (ended) return Promise.reject(ended);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          const at = waiters.findIndex(waiter => waiter.timer === timer);
          if (at >= 0) waiters.splice(at, 1);
          reject(new Error("Timed out waiting for a bounded SSE frame"));
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => undefined);
      await pumping.catch(() => undefined);
    },
  };
}

test("finite opt-in shipment ETA performance harness", { skip: !enabled, timeout: TEST_TIMEOUT_MS }, async t => {
  validateDiagnosticDelta();
  const isolated = process.env.ETA_PERF_ISOLATED_LOAD === "1";
  const levels = loadLevels(process.env.ETA_PERF_LEVELS);
  const durationMs = positiveInteger("ETA_PERF_DURATION_MS", process.env.ETA_PERF_DURATION_MS, 30_000, MAX_DURATION_MS);
  const warmupMs = positiveInteger("ETA_PERF_WARMUP_MS", process.env.ETA_PERF_WARMUP_MS, 5_000, MAX_WARMUP_MS);
  const sampleCap = positiveInteger("ETA_PERF_SAMPLE_CAP", process.env.ETA_PERF_SAMPLE_CAP, MAX_SAMPLE_CAP, MAX_SAMPLE_CAP);
  const fixtureCount = positiveInteger("ETA_PERF_FIXTURES", process.env.ETA_PERF_FIXTURES, 100, MAX_FIXTURES);
  const sseCount = positiveInteger("ETA_PERF_SSE_CLIENTS", process.env.ETA_PERF_SSE_CLIENTS, 10, MAX_SSE_CLIENTS);
  const gpsCycles = positiveInteger("ETA_PERF_GPS_CYCLES", process.env.ETA_PERF_GPS_CYCLES, 1, 12);
  const maxLoadConcurrency = positiveInteger("ETA_PERF_MAX_CONCURRENCY", process.env.ETA_PERF_MAX_CONCURRENCY, 256, MAX_LOAD_CONCURRENCY);
  assert.ok(fixtureCount >= 100, "at least 100 synthetic fixtures are needed to cover approved List batch size");
  assert.ok(sseCount <= fixtureCount, "SSE consumers cannot exceed synthetic fixture count");
  assert.match(process.env.AI_ETA_MODE ?? "", /^ai-first$/, "performance run requires AI_ETA_MODE=ai-first");
  assert.equal(process.env.AI_ETA_MAX_IN_FLIGHT ?? "1", "1", "do not raise AI inference concurrency in this harness");
  assert.ok([50, 100, 150].includes(Number(process.env.AI_ETA_TIMEOUT_MS ?? "50")),
    "timeout must be one of the approved comparison candidates: 50, 100, 150 ms");
  if (isolated) {
    const w = isolatedWorkload;
    assert.deepEqual({ levels, durationMs, warmupMs, fixtureCount, sseCount, maxLoadConcurrency, gpsCycles,
      aiTimeoutMs: Number(process.env.AI_ETA_TIMEOUT_MS ?? "50") },
    { levels: [w.rate], durationMs: w.measuredMs, warmupMs: w.warmupMs, fixtureCount: w.fixtures,
      sseCount: w.sse, maxLoadConcurrency: w.maxActive, gpsCycles: 1, aiTimeoutMs: 50 },
    "Isolated diagnosis requires the approved 300 RPS baseline workload");
  }
  const aiEtaUrl = process.env.AI_ETA_URL ?? "http://ai-eta:8000";
  const modelOrigin = new URL(aiEtaUrl).origin;

  const sampleSets = new Map<string, BoundedSamples>();
  const transportSets = new Map<string, BoundedSamples>();
  const transportAttempts: Record<string, number> = { model: 0, simulatedOutage: 0 };
  let transportPhase = "fixture-setup";
  let simulateNetworkOutage = false;
  const nativeFetch = globalThis.fetch;

  function recordTransport(phase: string, kind: "model" | "simulatedOutage", elapsed: number) {
    percentileBuffer(transportSets, `${phase}:${kind}`, sampleCap).add(elapsed);
  }

  function measuredResponse(response: Response, started: number, phase: string, kind: "model" | "simulatedOutage") {
    if (!response.body) { recordTransport(phase, kind, performance.now() - started); return response; }
    const bodyReader = response.body.getReader();
    let completed = false;
    const finish = () => { if (completed) return; completed = true; recordTransport(phase, kind, performance.now() - started); };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await bodyReader.read();
          if (chunk.done) { finish(); controller.close(); }
          else controller.enqueue(chunk.value);
        } catch (error) { finish(); controller.error(error); }
      },
      async cancel(reason) { try { await bodyReader.cancel(reason); } finally { finish(); } },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const address = input instanceof Request ? input.url : String(input);
    let parsed: URL;
    try { parsed = new URL(address); }
    catch { return nativeFetch(input, init); }
    if (parsed.origin !== modelOrigin || parsed.pathname !== "/predict") return nativeFetch(input, init);
    const started = performance.now();
    const phase = transportPhase;
    const kind = simulateNetworkOutage ? "simulatedOutage" : "model";
    transportAttempts[kind]++;
    const target = kind === "simulatedOutage" ? "http://127.0.0.1:1/predict" : address;
    try { return measuredResponse(await nativeFetch(target, init), started, phase, kind); }
    catch (error) { recordTransport(phase, kind, performance.now() - started); throw error; }
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = nativeFetch; });

  const testPostgresHost = process.env.CORE_TEST_POSTGRES_HOST ?? "127.0.0.1";
  const testPostgresPort = process.env.CORE_TEST_POSTGRES_PORT ? Number(process.env.CORE_TEST_POSTGRES_PORT) : undefined;
  const harnessOptions: CoreHarnessOptions = {
    productionApp: true,
    testPostgresHost,
    testPostgresPort,
    redisUrl: process.env.CORE_TEST_REDIS_URL ?? "redis://127.0.0.1:1",
    rabbitUrl: process.env.CORE_TEST_RABBITMQ_URL ?? "amqp://127.0.0.1:1",
  };
  const h = await createCoreHarness(t, harnessOptions);
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/002_gps_tracking.sql"), "utf8"));
  for (const migration of ["003_notification_delivery.sql", "004_notification_handoff.sql", "005_notification_triggers.sql"]) {
    await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations", migration), "utf8"));
  }
  const serverModule = require("../src/server") as typeof import("../src/server");
  const metrics = serverModule.readAiEtaShadowDiagnostics;

  const customer = await h.actor("CUSTOMER");
  const drivers: Driver[] = [];
  for (let i = 0; i < fixtureCount; i++) drivers.push(await h.driver());
  const fixtures: ObservationSeed[] = [];
  const fixtureGps = (shipmentId: string, driver: Driver, index: number, sequenceNumber: number): ObservationSeed => {
    const recordedAt = new Date().toISOString();
    return { shipmentId, driverId: driver.driverId, sequenceNumber,
      eventId: randomUUID(), recordedAt, latitude: 21.05 + (index % 15) * 0.0001, longitude: 105.8142,
      speedKmh: 36 };
  };

  for (let i = 0; i < fixtureCount; i++) {
    const shipmentId = randomUUID();
    const seed = fixtureGps(shipmentId, drivers[i], i, 1);
    await h.db.query(`INSERT INTO shipments(
      id,tracking_code,customer_id,driver_id,recipient_name,recipient_phone,pickup_address,dropoff_address,
      pickup_geom,dropoff_geom,weight_kg,current_status,version,promised_delivery_at)
      VALUES($1,$2,$3,$4,'Synthetic ETA Perf','0000000000','Synthetic pickup','Synthetic dropoff',
      ST_SetSRID(ST_MakePoint(105.8542,21.0285),4326)::geography,
      ST_SetSRID(ST_MakePoint(105.8142,21.0338),4326)::geography,1.25,'IN_TRANSIT',3,NOW()+interval '30 minutes')`,
    [shipmentId, `ETA-PERF-${i}-${randomUUID().slice(0, 8)}`, customer.id, drivers[i].driverId]);
    fixtures.push(seed);
  }

  async function persistCanonicalGps(rows: readonly ObservationSeed[]) {
    if (!rows.length) return;
    const records = rows.map(row => ({
      event_id: row.eventId, driver_id: row.driverId, shipment_id: row.shipmentId, recorded_at: row.recordedAt,
      sequence_number: row.sequenceNumber, latitude: row.latitude, longitude: row.longitude, speed_kmh: row.speedKmh,
      payload: { eventId: row.eventId, driverId: row.driverId, shipmentId: row.shipmentId, recordedAt: row.recordedAt,
        sequenceNumber: row.sequenceNumber, latitude: row.latitude, longitude: row.longitude, speedKmh: row.speedKmh },
    }));
    const json = JSON.stringify(records);
    await h.db.query(`INSERT INTO gps_processed_events(event_id,driver_id,payload)
      SELECT event_id,driver_id,payload FROM jsonb_to_recordset($1::jsonb)
      AS x(event_id uuid,driver_id uuid,payload jsonb)`, [json]);
    await h.db.query(`INSERT INTO driver_location_history(gps_event_id,driver_id,shipment_id,location,sequence_number,recorded_at,speed_kmh)
      SELECT event_id,driver_id,shipment_id,ST_SetSRID(ST_MakePoint(longitude,latitude),4326)::geography,
        sequence_number,recorded_at,speed_kmh FROM jsonb_to_recordset($1::jsonb)
      AS x(event_id uuid,driver_id uuid,shipment_id uuid,recorded_at timestamptz,sequence_number bigint,
        latitude double precision,longitude double precision,speed_kmh double precision)`, [json]);
    await h.db.query(`INSERT INTO driver_latest_locations(driver_id,event_id,shipment_id,recorded_at,sequence_number,payload)
      SELECT driver_id,event_id,shipment_id,recorded_at,sequence_number,payload FROM jsonb_to_recordset($1::jsonb)
      AS x(driver_id uuid,event_id uuid,shipment_id uuid,recorded_at timestamptz,sequence_number bigint,payload jsonb)
      ON CONFLICT(driver_id) DO UPDATE SET event_id=EXCLUDED.event_id,shipment_id=EXCLUDED.shipment_id,
        recorded_at=EXCLUDED.recorded_at,sequence_number=EXCLUDED.sequence_number,payload=EXCLUDED.payload`, [json]);
  }

  await persistCanonicalGps(fixtures);
  const latest = new Map(fixtures.map(row => [row.shipmentId, row]));
  let stopFreshness = false;
  let freshnessError: unknown;
  const freshnessTask = (async () => {
    while (!stopFreshness) {
      await delay(5_000);
      if (stopFreshness) break;
      try {
        const fresh = fixtures.map((row, index) => {
          const next = fixtureGps(row.shipmentId, drivers[index], index, row.sequenceNumber + 1);
          return next;
        });
        await persistCanonicalGps(fresh);
        for (const row of fresh) latest.set(row.shipmentId, row);
        for (let i = 0; i < fixtures.length; i++) fixtures[i] = fresh[i];
      } catch (error) { freshnessError = error; break; }
    }
  })();
  t.after(async () => { stopFreshness = true; await freshnessTask.catch(() => undefined); });

  const base = h.base;
  const read = async (group: string, path: string, actor: Actor, sample = true) => {
    const started = performance.now();
    try {
      const response = await nativeFetch(base + path, { headers: { Authorization: `Bearer ${actor.token}` },
        signal: AbortSignal.timeout(15_000) });
      const body = await response.json() as ReadBody;
      if (sample) percentileBuffer(sampleSets, group, sampleCap).add(performance.now() - started);
      return { status: response.status, body };
    } catch {
      if (sample) percentileBuffer(sampleSets, group, sampleCap).add(performance.now() - started);
      return { status: 0, body: { etaSource: "unavailable" } as ReadBody };
    }
  };

  async function measuredRead(group: string, path: string, actor: Actor) {
    return read(group, path, actor);
  }

  function streamPath(row: ObservationSeed) { return `/api/v1/shipments/${row.shipmentId}/tracking/stream`; }
  const streams: Array<{ row: ObservationSeed; actor: Driver; fixtureIndex: number; controller: AbortController;
    next: ReturnType<typeof createSseReader>["next"]; close: ReturnType<typeof createSseReader>["close"] }> = [];
  let worker: ChildProcess | undefined;
  let workerClosed = false;
  const redis = createClient({ url: harnessOptions.redisUrl, disableOfflineQueue: true,
    socket: { connectTimeout: 3000, socketTimeout: 10_000, reconnectStrategy: false } });
  redis.on("error", () => undefined);
  const processCpuStart = process.cpuUsage();
  const processMemoryStart = process.memoryUsage();
  let peakRssBytes = processMemoryStart.rss;
  let peakHeapUsedBytes = processMemoryStart.heapUsed;
  const resourceSampler = setInterval(() => {
    const usage = process.memoryUsage();
    peakRssBytes = Math.max(peakRssBytes, usage.rss);
    peakHeapUsedBytes = Math.max(peakHeapUsedBytes, usage.heapUsed);
  }, 1000);
  resourceSampler.unref();
  t.after(() => clearInterval(resourceSampler));
  const startedAt = new Date().toISOString();
  const phaseReports: Record<string, unknown> = {};
  const apiBefore = metrics();

  async function waitFor(predicate: () => boolean, message: string, timeoutMs = 10_000) {
    const deadline = performance.now() + timeoutMs;
    while (!predicate()) {
      assert.ok(performance.now() < deadline, message);
      await delay(10);
    }
  }

  async function runDeterministicSingleFlightProbe(input: ShipmentEtaResolutionInput) {
    const config = readAiEtaConfig({ AI_ETA_MODE: "ai-first", AI_ETA_ENABLED: "false",
      AI_ETA_URL: "http://eta-single-flight-probe.invalid", AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh",
      AI_ETA_TIMEOUT_MS: String(SINGLE_FLIGHT_PROBE_TIMEOUT_MS), AI_ETA_MAX_IN_FLIGHT: "1" });
    assert.equal(config.kind, "enabled");
    if (config.kind !== "enabled") throw new Error("Deterministic probe configuration is invalid");

    let releaseTransport!: () => void;
    const transportGate = new Promise<void>(resolve => { releaseTransport = resolve; });
    let stubTransportCalls = 0;
    const client = createAiEtaClient(config, { fetchRequest: async () => {
      stubTransportCalls++;
      await transportGate;
      return Response.json({ model_version: "v2-mae/hgb-b-mae",
        predictions: [{ remaining_seconds: 300 }] });
    } });
    const resolver = createShipmentEtaResolver({ config, client });
    try {
      const requests = Array.from({ length: SINGLE_FLIGHT_PROBE_CONSUMERS }, () => resolver.resolve(input));
      await waitFor(() => resolver.diagnostics().pending === 1
        && resolver.diagnostics().waiters === SINGLE_FLIGHT_PROBE_CONSUMERS && stubTransportCalls === 1,
      "deterministic probe did not reach one pending flight with all consumers", 3000);
      const joined = resolver.diagnostics();
      assert.equal(joined.joins, SINGLE_FLIGHT_PROBE_CONSUMERS - 1);
      assert.equal(joined.hits, 0);
      assert.equal(joined.misses, 1);

      releaseTransport();
      const resolved = await Promise.all(requests);
      assert.ok(resolved.every(result => result.etaSource === "ai"));
      const afterFlight = resolver.diagnostics();
      assert.equal(afterFlight.pending, 0);
      assert.equal(afterFlight.waiters, 0);
      assert.equal(stubTransportCalls, 1);

      const cached = await resolver.resolve(input);
      assert.equal(cached.etaSource, "ai");
      const afterCache = resolver.diagnostics();
      assert.equal(afterCache.hits, 1);
      assert.equal(stubTransportCalls, 1);
      return { excludedFromBaseline: true, usesStubTransport: true, timeoutMs: SINGLE_FLIGHT_PROBE_TIMEOUT_MS,
        consumers: SINGLE_FLIGHT_PROBE_CONSUMERS, joins: joined.joins, cacheHitsBeforeRelease: joined.hits,
        cacheHitsAfterFollowup: afterCache.hits, pendingAtRelease: joined.pending,
        stubTransportCalls, actualModelTransportAttempts: 0,
        sourceCounts: summarizeSources(resolved.map(result => ({ etaSource: result.etaSource }))) };
    } finally {
      releaseTransport();
      resolver.close();
      client.close();
    }
  }

  async function startWorker() {
    await redis.connect();
    const dbName = h.db.options.database;
    assert.ok(dbName);
    worker = spawn(process.execPath, ["--import", "tsx", "--input-type=commonjs", "--eval",
      'require("dotenv").config = () => ({ parsed: {} }); require("./src/gps-worker.ts");'], {
      cwd: process.cwd(),
      env: { NODE_ENV: "test", DB_HOST: testPostgresHost, DB_PORT: String(testPostgresPort ?? 55433),
        POSTGRES_USER: "gps_test", POSTGRES_PASSWORD: "gps_test_local", POSTGRES_DB: dbName,
        PGSSLMODE: "disable", PGCONNECT_TIMEOUT: "3", JWT_SECRET: "core-eta-performance-local-fixture-only",
        REDIS_URL: harnessOptions.redisUrl, RABBITMQ_URL: harnessOptions.rabbitUrl,
        AI_ETA_MODE: "rule", AI_ETA_ENABLED: "false" },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    let workerLog = "";
    worker.stdout?.on("data", chunk => { workerLog = (workerLog + String(chunk)).slice(-2000); });
    worker.stderr?.on("data", chunk => { workerLog = (workerLog + String(chunk)).slice(-2000); });
    const exit = once(worker, "exit").then(() => { workerClosed = true; });
    const deadline = performance.now() + 15_000;
    while (!workerLog.includes("GPS worker consuming tracking.locations")) {
      assert.ok(!workerClosed && performance.now() < deadline, "GPS worker did not become ready on isolated RabbitMQ");
      await delay(25);
    }
    t.diagnostic("Synthetic GPS worker ready on isolated RabbitMQ; no user data used");
    void exit.catch(() => undefined);
  }

  async function stopWorker() {
    if (!worker || workerClosed || worker.exitCode !== null || worker.signalCode !== null) return;
    const stopped = once(worker, "exit");
    worker.kill("SIGTERM");
    try { await Promise.race([stopped, delay(5000).then(() => { throw new Error("GPS worker did not stop"); })]); }
    catch { worker.kill("SIGKILL"); await once(worker, "exit"); }
    workerClosed = true;
  }

  async function openStream(index: number) {
    const row = fixtures[index], driver = drivers[index], controller = new AbortController();
    const response = await nativeFetch(base + streamPath(row), { headers: { Authorization: `Bearer ${customer.token}` }, signal: controller.signal });
    const reader = createSseReader(response, controller);
    let initial: Record<string, unknown>;
    try { initial = await reader.next(frame => typeof frame.shipmentId === "string", 15_000); }
    catch (error) { await reader.close(); throw error; }
    streams.push({ row, actor: driver, fixtureIndex: index, controller, next: reader.next, close: reader.close });
    return initial;
  }

  async function submitGps(row: ObservationSeed, index: number) {
    const latestRow = latest.get(row.shipmentId) ?? row;
    const next: ObservationSeed = { ...fixtureGps(row.shipmentId, drivers[index], index, latestRow.sequenceNumber + 1),
      latitude: 21.05 + (index % 15) * 0.0001 };
    const sentAt = performance.now();
    const response = await nativeFetch(base + "/api/v1/drivers/me/locations", { method: "POST",
      headers: { Authorization: `Bearer ${drivers[index].token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ events: [{ eventId: next.eventId, shipmentId: next.shipmentId, latitude: next.latitude,
        longitude: next.longitude, speedKmh: next.speedKmh, sequenceNumber: next.sequenceNumber, recordedAt: next.recordedAt }] }),
      signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 202, "authorized synthetic GPS event must be accepted");
    const acceptedAt = performance.now();
    await response.body?.cancel();
    latest.set(next.shipmentId, next);
    fixtures[index] = next;
    return { next, sentAt, acceptedAt };
  }

  async function runRate(group: string, rate: number, duration: number, warmup: number) {
    const maxActive = Math.min(maxLoadConcurrency, Math.max(32, rate * 2));
    async function phase(ms: number, sample: boolean) {
      transportPhase = `${group}:with-sse:${sample ? "measured" : "warmup"}`;
      const before = metrics();
      const report = await runLoadWindow(rate, ms, maxActive, async index => {
        const fixture = fixtures[index % fixtures.length];
        const { status, body } = await read(group, `/api/v1/shipments/${fixture.shipmentId}/tracking`, customer, sample);
        return { status, etaSource: body.etaSource };
      });
      return { ...report, diagnosticDelta: diagnosticDelta(before, metrics()) };
    }
    const warmupReport = warmup ? await phase(warmup, false) : null;
    const measured = await phase(duration, true);
    return { configuredRps: rate, maxLoadConcurrency: maxActive,
      diagnosticScope: "Process-wide Tracking REST and overlapping SSE activity, including the Tracking request drain",
      warmup: warmupReport, measured };
  }

  async function runIsolatedRate() {
    const { redis: trackingRedis } = require("../src/tracking-cache") as typeof import("../src/tracking-cache");
    assert.ok(h.applicationPool && h.server);
    const observer = observeIsolatedCore(h.server, h.applicationPool, trackingRedis);
    t.after(() => observer.close());
    const generator = createIsolatedGenerator({ base, shipmentIds: fixtures.map(row => row.shipmentId), token: customer.token });
    const cancel = () => { void generator.close().catch(() => undefined); };
    t.signal.addEventListener("abort", cancel, { once: true });
    async function phase(name: "warmup" | "measured") {
      transportPhase = `tracking-load-300:with-sse:${name}`;
      const before = metrics();
      observer.start();
      const report = await generator.run(name).catch(error => {
        observer.stop();
        throw error;
      });
      return { ...report, coreObservations: observer.stop(), diagnosticDelta: diagnosticDelta(before, metrics()) };
    }
    try {
      t.signal.throwIfAborted();
      const warmup = await phase("warmup");
      const measured = await phase("measured");
      return { configuredRps: 300, maxLoadConcurrency: 256, generatorTopology: "separate Node process in runner container",
        diagnosticScope: "Core dependency and ETA metrics include SSE. Server request timing includes only tagged Tracking REST.",
        warmup, measured };
    } finally {
      t.signal.removeEventListener("abort", cancel);
      observer.close();
      await generator.close();
    }
  }

  let isolatedErrors = 0;
  try {
    await startWorker();

    // First authorized read after process construction: cache and first inference transport are cold.
    const coldBefore = metrics();
    transportPhase = "cold-first-detail";
    const cold = await measuredRead("cold-first-detail", `/api/v1/shipments/${fixtures[0].shipmentId}`, customer);
    assert.equal(cold.status, 200);
    const coldAfter = metrics();
    phaseReports.coldFirstRead = { source: cold.body.etaSource ?? "unavailable", latencyMs: sampleSets.get("cold-first-detail")?.summary(),
      diagnosticDelta: diagnosticDelta(coldBefore, coldAfter), transportAttempts: { ...transportAttempts } };

    const warmBefore = metrics();
    transportPhase = "warm-sequential-detail";
    const warmResults: ReadBody[] = [];
    for (let i = 0; i < 20; i++) {
      const result = await measuredRead("warm-sequential-detail", `/api/v1/shipments/${fixtures[0].shipmentId}`, customer);
      assert.equal(result.status, 200); warmResults.push(result.body);
    }
    phaseReports.warmSequential = { requests: warmResults.length, latencyMs: sampleSets.get("warm-sequential-detail")?.summary(),
      sources: summarizeSources(warmResults), diagnosticDelta: diagnosticDelta(warmBefore, metrics()) };

    const sameIndex = 1;
    const freshSame = fixtureGps(fixtures[sameIndex].shipmentId, drivers[sameIndex], sameIndex, fixtures[sameIndex].sequenceNumber + 1);
    await persistCanonicalGps([freshSame]); fixtures[sameIndex] = freshSame; latest.set(freshSame.shipmentId, freshSame);
    const sameBefore = metrics();
    const sameTransportAttemptsBefore = transportAttempts.model;
    transportPhase = "same-observation-concurrent";
    const sameRequests = Array.from({ length: Math.min(50, maxLoadConcurrency) }, () =>
      measuredRead("same-observation-concurrent", `/api/v1/shipments/${freshSame.shipmentId}/tracking`, customer));
    const sameResults = await Promise.all(sameRequests);
    assert.ok(sameResults.every(result => result.status === 200));
    phaseReports.sameObservationConcurrent = { consumers: sameResults.length, sources: summarizeSources(sameResults.map(result => result.body)),
      latencyMs: sampleSets.get("same-observation-concurrent")?.summary(),
      actualModelTransportAttempts: transportAttempts.model - sameTransportAttemptsBefore,
      diagnosticDelta: diagnosticDelta(sameBefore, metrics()) };

    const listReports: Record<string, unknown> = {};
    for (const size of [1, 20, 100]) {
      transportPhase = `list-batch-${size}`;
      const before = metrics();
      const result = await measuredRead(`list-batch-${size}`, `/api/v1/shipments?limit=${size}`, customer);
      assert.equal(result.status, 200);
      const page = result.body as unknown as { data?: ReadBody[] };
      const rows = page.data ?? [];
      assert.equal(rows.length, size);
      listReports[String(size)] = { returned: rows.length, sources: summarizeSources(rows),
        latencyMs: sampleSets.get(`list-batch-${size}`)?.summary(), diagnosticDelta: diagnosticDelta(before, metrics()) };
    }
    phaseReports.representativeListBatches = listReports;

    const distinctCount = Math.min(50, fixtures.length);
    const distinctRows: ObservationSeed[] = [];
    for (let i = 0; i < distinctCount; i++) {
      const fresh = fixtureGps(fixtures[i].shipmentId, drivers[i], i, fixtures[i].sequenceNumber + 1);
      distinctRows.push(fresh); fixtures[i] = fresh; latest.set(fresh.shipmentId, fresh);
    }
    await persistCanonicalGps(distinctRows);
    const distinctBefore = metrics();
    transportPhase = "distinct-observation-concurrent";
    const distinctResults = await Promise.all(distinctRows.map(row =>
      measuredRead("distinct-observation-concurrent", `/api/v1/shipments/${row.shipmentId}/tracking`, customer)));
    phaseReports.distinctObservations = { observations: distinctRows.length,
      sources: summarizeSources(distinctResults.map(result => result.body)),
      latencyMs: sampleSets.get("distinct-observation-concurrent")?.summary(),
      diagnosticDelta: diagnosticDelta(distinctBefore, metrics()) };

    const streamBefore = metrics();
    transportPhase = "active-sse-initial";
    const initialStreams: ReadBody[] = [];
    initialStreams.push(...await Promise.all(Array.from({ length: sseCount }, (_, i) => openStream(i) as Promise<ReadBody>)));
    phaseReports.activeSseInitial = { consumers: streams.length, sources: summarizeSources(initialStreams),
      diagnosticDelta: diagnosticDelta(streamBefore, metrics()) };

    const loadReports: Record<string, unknown> = {};
    for (const rate of levels) {
      assert.ok(!freshnessError, "fresh GPS fixture maintenance failed during load");
      if (isolated) {
        const report = await runIsolatedRate();
        isolatedErrors += report.warmup.errors + report.measured.errors;
        loadReports[String(rate)] = report;
      } else {
        loadReports[String(rate)] = { ...(await runRate(`tracking-load-${rate}`, rate, durationMs, warmupMs)),
          trackingHttpLatencyMs: sampleSets.get(`tracking-load-${rate}`)?.summary() };
      }
    }
    phaseReports.trackingRestLoad = loadReports;

    stopFreshness = true;
    await freshnessTask.catch(() => undefined);
    const gpsStart = metrics();
    transportPhase = "gps-to-sse";
    const pushSamples = new BoundedSamples(sampleCap);
    const gpsIngestionSamples = new BoundedSamples(sampleCap);
    const gpsSources: ReadBody[] = [];
    const pushRows = streams.map(stream => ({ stream, index: stream.fixtureIndex }));
    const gpsCyclesReport: Array<Record<string, unknown>> = [];
    let totalGpsEvents = 0;
    const gpsPhaseStart = performance.now();
    for (let cycle = 1; cycle <= gpsCycles; cycle++) {
      const cycleStart = performance.now();
      const beforeEvents = totalGpsEvents;
      await Promise.all(pushRows.map(async (item, offset) => {
        await delay(Math.floor(offset * 5_000 / Math.max(1, pushRows.length)));
        const sent = await submitGps(item.stream.row, item.index);
        gpsIngestionSamples.add(sent.acceptedAt - sent.sentAt);
        const frame = await item.stream.next(candidate => {
          const location = candidate.location as { eventId?: string } | null;
          return location?.eventId === sent.next.eventId;
        }, 15_000);
        pushSamples.add(performance.now() - sent.sentAt);
        gpsSources.push(frame as ReadBody);
        totalGpsEvents++;
      }));
      const cycleElapsedSeconds = (performance.now() - cycleStart) / 1000;
      gpsCyclesReport.push({ cycle, events: totalGpsEvents - beforeEvents, elapsedMs: Math.round(cycleElapsedSeconds * 1000),
        achievedEventsPerSecond: (totalGpsEvents - beforeEvents) / cycleElapsedSeconds });
    }
    const gpsElapsedSeconds = (performance.now() - gpsPhaseStart) / 1000;
    phaseReports.gpsToSse = { cycles: gpsCyclesReport, events: totalGpsEvents, elapsedMs: Math.round(gpsElapsedSeconds * 1000),
      achievedEventsPerSecond: totalGpsEvents / gpsElapsedSeconds, ingestionHttpLatencyMs: gpsIngestionSamples.summary(),
      gpsToClientLatencyMs: pushSamples.summary(),
      sources: summarizeSources(gpsSources), diagnosticDelta: diagnosticDelta(gpsStart, metrics()) };

    // Prevent background SSE refresh polls from warming the recovery observation before the outage is injected.
    for (const stream of streams) await stream.close().catch(() => undefined);
    const outageFresh = fixtureGps(fixtures[0].shipmentId, drivers[0], 0, fixtures[0].sequenceNumber + 1);
    await persistCanonicalGps([outageFresh]); fixtures[0] = outageFresh; latest.set(outageFresh.shipmentId, outageFresh);
    simulateNetworkOutage = true;
    transportPhase = "simulated-ai-outage";
    const outageBefore = metrics();
    const outage = await measuredRead("simulated-ai-outage", `/api/v1/shipments/${outageFresh.shipmentId}`, customer);
    simulateNetworkOutage = false;
    assert.equal(outage.status, 200);
    const recoveryBefore = metrics();
    transportPhase = "ai-recovery";
    const recovery = await measuredRead("ai-recovery", `/api/v1/shipments/${outageFresh.shipmentId}`, customer);
    phaseReports.outageAndRecovery = { simulatedTransport: "network connection refusal from test fetch wrapper",
      fallbackSource: outage.body.etaSource ?? "unavailable", recoveredSource: recovery.body.etaSource ?? "unavailable",
      fallbackLatencyMs: sampleSets.get("simulated-ai-outage")?.summary(), recoveryLatencyMs: sampleSets.get("ai-recovery")?.summary(),
      outageDiagnosticDelta: diagnosticDelta(outageBefore, recoveryBefore),
      recoveryDiagnosticDelta: diagnosticDelta(recoveryBefore, metrics()), actualModelTransportAttempts: transportAttempts.model,
      simulatedOutageAttempts: transportAttempts.simulatedOutage };

    const activity = await h.db.query<{ active: number }>(
      "SELECT count(*)::int AS active FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()");
    const processCpu = process.cpuUsage(processCpuStart);
    const processMemoryEnd = process.memoryUsage();
    const diagnosticsAfter = metrics();
    clearInterval(resourceSampler);

    const probeRecordedAt = new Date().toISOString();
    const probeShipmentId = fixtures[1].shipmentId;
    const probeDriverId = fixtures[1].driverId;
    const probeInput: ShipmentEtaResolutionInput = { identity: { shipmentId: probeShipmentId,
      driverId: probeDriverId, version: 3, destinationKey: "synthetic-single-flight-probe-destination" },
      currentStatus: "IN_TRANSIT", observation: { shipmentId: probeShipmentId, driverId: probeDriverId,
        eventId: randomUUID(), recordedAt: new Date(probeRecordedAt), distanceMetres: 1000, speedKmh: 36 } };
    phaseReports.deterministicSingleFlightProbe = await runDeterministicSingleFlightProbe(probeInput);
    const summary = {
      run: { startedAt, finishedAt: new Date().toISOString(), mode: process.env.AI_ETA_MODE, timeoutMs: Number(process.env.AI_ETA_TIMEOUT_MS ?? "50"),
        maxInFlight: Number(process.env.AI_ETA_MAX_IN_FLIGHT ?? "1"), requestedLevelsRps: levels, durationMs, warmupMs,
        fixtureCount, sseConsumers: sseCount, gpsCycles, sampleCap, modelVersion: "v2-mae/hgb-b-mae" },
      phases: phaseReports,
      exactHttpLatencyMs: Object.fromEntries([...sampleSets].map(([name, samples]) => [name, samples.summary()])),
      exactInferenceTransportLatencyMs: Object.fromEntries([...transportSets].map(([name, samples]) => [name, samples.summary()])),
      inferenceTransportAttempts: { ...transportAttempts },
      diagnostics: { delta: diagnosticDelta(apiBefore, diagnosticsAfter) },
      resources: { processCpuUserMicros: processCpu.user, processCpuSystemMicros: processCpu.system,
        heapUsedStartBytes: processMemoryStart.heapUsed, heapUsedEndBytes: processMemoryEnd.heapUsed,
        heapUsedPeakBytes: peakHeapUsedBytes, rssStartBytes: processMemoryStart.rss,
        rssEndBytes: processMemoryEnd.rss, rssPeakBytes: peakRssBytes, observedPgSessionsAtEnd: activity.rows[0]?.active ?? null },
      limitations: ["Local test Compose measurements are not Azure production performance.",
        "Only actual wrapped HTTP requests to the AI service have exact inference transport samples.",
        "Exact transport samples use the phase at fetch start. Diagnostic histograms count completions between snapshots and estimate percentiles by bucket upper bound.",
        "SSE operations can cross phase boundaries. Pending start/end gauges show carryover; diagnostic completions and attempts can differ.",
        "Tracking HTTP latency measures the requested REST route. Inference samples during Tracking load include concurrent SSE activity.",
        "The outage phase injects a connection refusal at the test transport boundary; it does not stop the real model container.",
        "NFR03 is not met unless achieved Tracking RPS reaches the selected 300 or 800 RPS workload.",
        "NFR05 is not met unless configured GPS/SSE consumers and achieved event throughput match the declared run."],
    };
    console.log("ETA_PERFORMANCE_SUMMARY " + JSON.stringify(summary));
    assert.equal(isolatedErrors, 0, "Isolated Tracking load recorded HTTP or transport errors");
    assert.ok(!freshnessError, "fresh GPS fixture maintenance failed");
  } finally {
    clearInterval(resourceSampler);
    stopFreshness = true;
    await freshnessTask.catch(() => undefined);
    for (const stream of streams) await stream.close().catch(() => undefined);
    if (worker) await stopWorker().catch(error => t.diagnostic(String(error)));
    if (redis.isOpen && drivers.length) {
      const driverIds = drivers.map(driver => driver.driverId);
      await redis.del(driverIds.map(driverId => `tracking:driver:${driverId}`)).catch(() => undefined);
      await redis.zRem("drivers:active_locations", driverIds).catch(() => undefined);
      await redis.zRem("drivers:location_times", driverIds).catch(() => undefined);
    }
    if (redis.isOpen) await redis.quit().catch(() => redis.destroy());
    globalThis.fetch = nativeFetch;
  }
});
