import { performance } from "node:perf_hooks";
import type { AiEtaClient, AiEtaClock, AiEtaUnavailableReason } from "./ai-eta-client";
import { effectiveAiEtaMode, type AiEtaConfig } from "./ai-eta-config";
import { estimateDeliveryAt, ETA_MAX_LOCATION_AGE_MS } from "./eta-estimation";
import { createAiEtaTimeFeatures, shipmentEtaFeatures, type ShipmentEtaObservation } from "./shipment-eta";
import { createEtaObservability, type EtaObservability, type EtaReadType } from "./ai-eta-observability";

export const AI_ETA_MAX_DURATION_SECONDS = 7200;
export const AI_ETA_MODEL_VERSION = "v2-mae/hgb-b-mae";

/** Server-read identity. Caller must authorize it and release DB connections before resolve(). */
export type ShipmentEtaIdentity = {
  readonly shipmentId: string;
  readonly driverId: string;
  readonly version: number;
  readonly destinationKey: string;
};

export type ShipmentEtaResolutionInput = {
  readonly identity: ShipmentEtaIdentity;
  readonly currentStatus: string;
  readonly observation: (ShipmentEtaObservation & { readonly driverId: string }) | null;
};

export type ShipmentEtaReason = AiEtaUnavailableReason | "rule" | "shadow" | "ineligible" |
  "invalid_identity" | "unusable_prediction" | "unexpected_error";

export type ShipmentEtaResolution = {
  readonly estimatedDeliveryAt: Date | null;
  readonly etaSource: "ai" | "rule" | "unavailable";
  readonly etaObservedAt: Date | null;
  readonly evaluatedAt: Date;
  readonly identity: ShipmentEtaIdentity;
  readonly eventId: string | null;
  readonly reason?: ShipmentEtaReason;
  readonly eligibleForAi?: boolean;
  /** Internal validated input for later cache/identity revalidation; never serialize this into public responses. */
  readonly prediction?: ShipmentEtaPrediction;
};

export interface ShipmentEtaResolver {
  readonly mode: ReturnType<typeof effectiveAiEtaMode>;
  resolve(input: ShipmentEtaResolutionInput, signal?: AbortSignal): Promise<ShipmentEtaResolution>;
  resolveMany(inputs: readonly ShipmentEtaResolutionInput[], signal?: AbortSignal): Promise<ShipmentEtaResolution[]>;
  /** Reapply all selection/freshness guards at consumption, e.g. after a later DB identity recheck. */
  select(input: ShipmentEtaResolutionInput, prediction?: ShipmentEtaPrediction, evaluatedAt?: Date): ShipmentEtaResolution;
  diagnostics(): { cacheEntries: number; pending: number; waiters: number; hits: number; misses: number; joins: number; evictions: number; rejected: number; closed: boolean };
  recordPublication(readType: EtaReadType, result: Pick<ShipmentEtaResolution, "etaSource" | "reason">,
    initial?: Pick<ShipmentEtaResolution, "reason">): void;
  /** Cancels this resolver's work; the runtime owns and closes the injected shared client. */
  close(): void;
}

/** Validated transport output tied to the exact captured input; future cache/batch code can reuse select(). */
export type ShipmentEtaPrediction = {
  readonly input: ShipmentEtaResolutionInput;
  readonly modelVersion: string;
  readonly timezone: string;
  readonly durationSeconds: number;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const systemClock: AiEtaClock = {
  now: () => performance.now(),
  schedule(ms, callback) { const timer = setTimeout(callback, ms); return () => clearTimeout(timer); },
};

function validIdentity(input: ShipmentEtaResolutionInput): boolean {
  const id = input.identity;
  const row = input.observation;
  return uuid.test(id.shipmentId) && uuid.test(id.driverId) && Number.isSafeInteger(id.version) && id.version >= 0 &&
    typeof id.destinationKey === "string" && id.destinationKey.length > 0 && id.destinationKey.length <= 512 &&
    (!row || (row.shipmentId === id.shipmentId && row.driverId === id.driverId && uuid.test(row.eventId) &&
      (row.version === undefined || row.version === id.version) && (row.destinationKey === undefined || row.destinationKey === id.destinationKey)));
}

function sameInput(a: ShipmentEtaResolutionInput, b: ShipmentEtaResolutionInput): boolean {
  const x = a.observation, y = b.observation;
  return a.identity.shipmentId === b.identity.shipmentId && a.identity.driverId === b.identity.driverId &&
    a.identity.version === b.identity.version && a.identity.destinationKey === b.identity.destinationKey &&
    a.currentStatus === b.currentStatus && !!x && !!y && x.shipmentId === y.shipmentId && x.driverId === y.driverId &&
    x.eventId === y.eventId && x.recordedAt.getTime() === y.recordedAt.getTime() &&
    x.distanceMetres === y.distanceMetres && x.speedKmh === y.speedKmh;
}

function capture(input: ShipmentEtaResolutionInput): ShipmentEtaResolutionInput {
  return { identity: { ...input.identity }, currentStatus: input.currentStatus,
    observation: input.observation ? { ...input.observation, recordedAt: new Date(input.observation.recordedAt) } : null };
}

/** Process-local cache/deduplication. Never receives unauthorized HTTP responses or performs DB work. */
export function createShipmentEtaResolver(options: {
  config: AiEtaConfig;
  client: AiEtaClient;
  now?: () => Date;
  clock?: AiEtaClock;
  metrics?: EtaObservability;
}): ShipmentEtaResolver {
  const { config, client } = options;
  const mode = effectiveAiEtaMode(config);
  const metrics = options.metrics ?? createEtaObservability(mode);
  const timeFeatures = config.kind === "enabled" ? createAiEtaTimeFeatures(config.timezone) : undefined;
  const now = options.now ?? (() => new Date());
  const clock = options.clock ?? systemClock;
  const active = new Set<() => void>();
  let closed = false;
  type Packet = { prediction?: ShipmentEtaPrediction; reason?: ShipmentEtaReason };
  type Flight = { input: ShipmentEtaResolutionInput; key: string; promise: Promise<Packet>; finish: (packet: Packet) => void;
    waiters: number; batch?: { controller: AbortController; flights: Flight[]; cancelTimer: () => void }; settled: boolean };
  const pending = new Map<string, Flight>();
  const cache = new Map<string, { prediction: ShipmentEtaPrediction; expires: number }>();
  let waiters = 0, hits = 0, misses = 0, joins = 0, evictions = 0, rejected = 0;

  function key(input: ShipmentEtaResolutionInput) {
    const row = input.observation!;
    return JSON.stringify([input.identity.shipmentId, input.identity.driverId, input.identity.version,
      input.identity.destinationKey, input.currentStatus, row.eventId, row.recordedAt.getTime(), row.distanceMetres,
      row.speedKmh, config.kind === "enabled" ? config.timezone : "", AI_ETA_MODEL_VERSION, "gps-v1"]);
  }

  function select(input: ShipmentEtaResolutionInput, prediction?: ShipmentEtaPrediction,
                  reason?: ShipmentEtaReason, at?: Date): ShipmentEtaResolution {
    const evaluatedAt = new Date(at ?? now());
    const result = (eta: Date | null, source: "ai" | "rule" | "unavailable", why?: ShipmentEtaReason): ShipmentEtaResolution => ({
      estimatedDeliveryAt: eta, etaSource: source,
      etaObservedAt: eta && input.observation ? new Date(input.observation.recordedAt) : null,
      evaluatedAt, identity: { ...input.identity }, eventId: input.observation?.eventId ?? null,
      ...(why ? { reason: why } : {}),
    });
    if (closed) return result(null, "unavailable", "closed");
    if (!validIdentity(input)) return result(null, "unavailable", "invalid_identity");
    const row = input.observation;
    const age = row ? evaluatedAt.getTime() - row.recordedAt.getTime() : NaN;
    if (input.currentStatus !== "IN_TRANSIT" || !row || !(age >= 0 && age <= ETA_MAX_LOCATION_AGE_MS)) {
      return result(null, "unavailable", "ineligible");
    }
    const rule = estimateDeliveryAt(row.distanceMetres, row.speedKmh, evaluatedAt);
    if (!rule) return result(null, "unavailable", "ineligible");
    if (prediction && mode === "ai-first") {
      if (prediction.modelVersion !== AI_ETA_MODEL_VERSION || config.kind !== "enabled" ||
          prediction.timezone !== config.timezone || !validIdentity(prediction.input) || !sameInput(input, prediction.input)) {
        return result(rule, "rule", "invalid_identity");
      }
      const seconds = prediction.durationSeconds;
      const ms = Math.round(seconds * 1000);
      const arrival = new Date(row.recordedAt.getTime() + ms);
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= AI_ETA_MAX_DURATION_SECONDS &&
          Number.isSafeInteger(ms) && (row.distanceMetres === 0 || ms > 0) &&
          Number.isFinite(arrival.getTime()) && arrival.getTime() >= evaluatedAt.getTime()) {
        return { ...result(arrival, "ai"), prediction: { ...prediction, input: capture(prediction.input) } };
      }
      return result(rule, "rule", "unusable_prediction");
    }
    return result(rule, "rule", reason ?? (config.kind === "invalid" ? "invalid_configuration" : mode === "shadow" ? "shadow" : "rule"));
  }

  function settle(flight: Flight, packet: Packet) {
    if (flight.settled) return;
    flight.settled = true;
    if (pending.get(flight.key) === flight) pending.delete(flight.key);
    flight.finish(packet);
    if (flight.batch?.flights.every(f => f.settled)) flight.batch.cancelTimer();
  }

  function dispatch(flights: Flight[], deadline: number) {
    if (!flights.length || config.kind !== "enabled" || !timeFeatures) return;
    const batch = { controller: new AbortController(), flights, cancelTimer: () => {} };
    for (const flight of flights) flight.batch = batch;
    const arm = () => { batch.cancelTimer = clock.schedule(Math.max(1, Math.ceil(deadline - clock.now())), () => {
      if (clock.now() < deadline) { arm(); return; }
      for (const f of flights) settle(f, { reason: "timeout" });
      batch.controller.abort();
    }); };
    arm();
    // A finite microtask submits this caller's batch; no queue waiting for transport capacity.
    void Promise.resolve().then(async () => {
      if (closed || batch.controller.signal.aborted) return;
      if (clock.now() >= deadline) { for (const f of flights) settle(f, { reason: "timeout" }); return; }
      const result = await client.predict(flights.map(f => shipmentEtaFeatures(f.input.observation!, timeFeatures)), batch.controller.signal);
      if (clock.now() >= deadline) { for (const f of flights) settle(f, { reason: "timeout" }); return; }
      for (let i = 0; i < flights.length; i++) {
        const flight = flights[i];
        if (flight.settled || closed) continue;
        if (result.kind !== "ok") { settle(flight, { reason: result.reason }); continue; }
        if (result.durationsSeconds.length !== flights.length) { settle(flight, { reason: "invalid_response" }); continue; }
        const prediction: ShipmentEtaPrediction = { input: flight.input, modelVersion: AI_ETA_MODEL_VERSION,
          timezone: config.timezone, durationSeconds: result.durationsSeconds[i] };
        const selected = select(flight.input, prediction);
        if (selected.etaSource === "ai" && flight.waiters > 0) {
          const remaining = Math.min(5000, flight.input.observation!.recordedAt.getTime() + ETA_MAX_LOCATION_AGE_MS - now().getTime(),
            selected.estimatedDeliveryAt!.getTime() - now().getTime());
          if (remaining > 0) {
            cache.delete(flight.key);
            cache.set(flight.key, { prediction, expires: clock.now() + remaining });
            if (cache.size > 1000) { cache.delete(cache.keys().next().value!); evictions++; }
          }
        }
        settle(flight, selected.etaSource === "ai" ? { prediction } : { reason: selected.reason });
      }
    }).catch(() => { for (const flight of flights) settle(flight, { reason: "network_error" }); });
  }

  function wait(flight: Flight, deadline: number, signal?: AbortSignal): Promise<Packet> {
    flight.waiters++; waiters++;
    return new Promise(resolve => {
      let done = false, cancelTimer = () => {};
      const finish = (packet: Packet) => {
        if (done) return;
        done = true; cancelTimer(); signal?.removeEventListener("abort", onCancel); active.delete(onClose);
        flight.waiters--; waiters--;
        if (!flight.waiters && !flight.settled) {
          settle(flight, { reason: packet.reason ?? "cancelled" });
          const batch = flight.batch;
          if (batch && batch.flights.every(f => f.waiters === 0)) batch.controller.abort();
        }
        resolve(packet);
      };
      const onCancel = () => finish({ reason: "cancelled" });
      const onClose = () => finish({ reason: "closed" });
      const arm = () => { cancelTimer = clock.schedule(Math.max(1, Math.ceil(deadline - clock.now())), () => {
        if (clock.now() >= deadline) finish({ reason: "timeout" }); else arm();
      }); };
      active.add(onClose); signal?.addEventListener("abort", onCancel, { once: true }); arm();
      if (signal?.aborted) onCancel();
      void flight.promise.then(packet => finish(clock.now() >= deadline ? { reason: "timeout" } : packet));
    });
  }

  async function resolveMany(inputs: readonly ShipmentEtaResolutionInput[], signal?: AbortSignal): Promise<ShipmentEtaResolution[]> {
    const started = clock.now();
    const snapshots = inputs.map(capture), fresh: Flight[] = [];
    const eligible = snapshots.map(snapshot => mode === "ai-first" && select(snapshot).etaSource === "rule");
    const deadline = clock.now() + (config.kind === "enabled" ? config.timeoutMs : 0);
    const packets = snapshots.map<Promise<Packet>>(snapshot => {
      if (closed || signal?.aborted || mode !== "ai-first" || select(snapshot).etaSource === "unavailable") return Promise.resolve({} as Packet);
      const identity = key(snapshot), cached = cache.get(identity);
      if (cached) {
        if (cached.expires > clock.now() && select(snapshot, cached.prediction).etaSource === "ai") {
          hits++; cache.delete(identity); cache.set(identity, cached); return Promise.resolve({ prediction: cached.prediction });
        }
        cache.delete(identity);
      }
      let flight = pending.get(identity);
      if (waiters >= 1000 || (!flight && pending.size >= 100)) { rejected++; return Promise.resolve({ reason: "saturated" } as Packet); }
      if (!flight) {
        misses++;
        let finish!: (packet: Packet) => void;
        const promise = new Promise<Packet>(resolve => { finish = resolve; });
        flight = { input: snapshot, key: identity, promise, finish, waiters: 0, settled: false };
        pending.set(identity, flight); fresh.push(flight);
      } else joins++;
      return wait(flight, deadline, signal);
    });
    dispatch(fresh, deadline);
    const received = await Promise.all(packets), evaluatedAt = now();
    metrics.wait(clock.now() - started, !!signal?.aborted || received.some(packet => packet.reason === "cancelled"));
    return snapshots.map((snapshot, i) => {
      const result = { ...select(snapshot, received[i].prediction, received[i].reason, evaluatedAt), eligibleForAi: eligible[i] };
      if (signal?.aborted || received[i].reason === "cancelled") return { ...result, estimatedDeliveryAt: null,
        etaSource: "unavailable", etaObservedAt: null, prediction: undefined, reason: "cancelled" };
      return result;
    });
  }

  return {
    mode, resolveMany,
    recordPublication(readType, result, initial) {
      // Both selected sources require a valid shared observation at publication.
      // The pre-wait eligibility on resolveMany describes admission, not this denominator.
      metrics.publication(readType, result.etaSource, result.etaSource !== "unavailable",
        result.reason && result.reason !== "rule" ? result.reason : initial?.reason);
    },
    resolve: async (input, signal) => (await resolveMany([input], signal))[0],
    select: (input, prediction, evaluatedAt) => select(input, prediction, undefined, evaluatedAt),
    diagnostics: () => ({ cacheEntries: cache.size, pending: pending.size, waiters, hits, misses, joins, evictions, rejected, closed }),
    close() {
      if (closed) return;
      closed = true;
      for (const stop of active) stop();
      for (const flight of pending.values()) settle(flight, { reason: "closed" });
      cache.clear(); pending.clear();
    },
  };
}
