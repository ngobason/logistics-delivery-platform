import { geocodingClock, type GeocodingClock, type GeocodingRequestContext } from "./geocoding-lifecycle";
import { GeocodingProviderError, type Coordinates, type GeocodingProvider, type ProviderResult } from "./geocoding-provider";
import { createGeocodingCache, isGeocodingAddress } from "./geocoding-cache";

type ServiceErrorCode =
  | "RATE_LIMITED"
  | "GEOCODE_UNAVAILABLE"
  | "DEADLINE_EXCEEDED"
  | "UPSTREAM_TIMEOUT"
  | "CANCELLED"
  | "SHUTDOWN"
  | "GEOCODE_PROVIDER_ERROR";

type ErrorDetails = {
  reason?: "bucket-directory-full" | "queue-full" | "provider-cooldown";
  retryAfterSeconds?: number;
  cooldownUntil?: number;
  providerCode?: GeocodingProviderError["code"];
};

export class GeocodingServiceError extends Error {
  constructor(public readonly code: ServiceErrorCode, public readonly details: Readonly<ErrorDetails> = {}) {
    super(code);
  }
}

const BURST = 4;
const REFILL_MS = 10_000;
const BUCKET_TTL_MS = 15 * 60_000;
const BUCKET_LIMIT = 4096;
const QUEUE_LIMIT = 4;
const START_INTERVAL_MS = 1100;
const UPSTREAM_TIMEOUT_MS = 3000;
const MAX_TIMER_MS = 2_147_483_647;

type Bucket = { tokens: number; refillAt: number; lastConsumedAt: number };
type LookupOutcome = { result: ProviderResult } | { error: GeocodingServiceError };

type Job = {
  coordinates: Coordinates;
  context: GeocodingRequestContext;
  finish(outcome: LookupOutcome): void;
  onAbort(): void;
  stopTimer?: () => void;
  settled: boolean;
};

type Operation = {
  job: Job;
  controller: AbortController;
  completion: Promise<void>;
};

const providerErrorCodes = new Set<GeocodingProviderError["code"]>([
  "INVALID_CONFIGURATION", "INVALID_COORDINATES", "NETWORK_ERROR", "INVALID_RESPONSE",
  "UNEXPECTED_STATUS", "REDIRECT", "ABORTED",
]);

function providerFailure(error: unknown): GeocodingServiceError {
  if (error instanceof GeocodingProviderError && providerErrorCodes.has(error.code)) {
    return new GeocodingServiceError("GEOCODE_PROVIDER_ERROR", { providerCode: error.code });
  }
  return new GeocodingServiceError("GEOCODE_PROVIDER_ERROR");
}

function requestFailure(context: GeocodingRequestContext, now: number): GeocodingServiceError | undefined {
  if (context.signal.aborted) {
    if (context.signal.reason === "timeout") return new GeocodingServiceError("DEADLINE_EXCEEDED");
    if (context.signal.reason === "shutdown") return new GeocodingServiceError("SHUTDOWN");
    return new GeocodingServiceError("CANCELLED");
  }
  if (!Number.isFinite(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - BUCKET_TTL_MS ||
      !Number.isFinite(context.deadlineAt) || context.deadlineAt > Number.MAX_SAFE_INTEGER) {
    return new GeocodingServiceError("GEOCODE_UNAVAILABLE");
  }
  if (now >= context.deadlineAt) return new GeocodingServiceError("DEADLINE_EXCEEDED");
}

export function createGeocodingService(
  provider: GeocodingProvider,
  clock: GeocodingClock = geocodingClock,
  language = "vi",
) {
  const cache = createGeocodingCache(provider.id, language);
  // Insertion order tracks last successful consumption, so expiration starts at the oldest bucket.
  const buckets = new Map<string, Bucket>();
  const waiting: Job[] = [];
  let active: Operation | undefined;
  let nextStartAt: number | undefined;
  let cooldownUntil = 0;
  let stopWake: (() => void) | undefined;
  let closing: Promise<void> | undefined;

  function checkCacheAndCooldown(coordinates: Coordinates, context: GeocodingRequestContext, injectedHit?: string): LookupOutcome | undefined {
    const invalid = requestFailure(context, clock.now());
    if (invalid) return { error: invalid };

    const address = injectedHit ?? cache.read(coordinates, clock.now());
    const now = clock.now();
    const expired = requestFailure(context, now);
    if (expired) return { error: expired };
    if (address !== undefined) return { result: { kind: "found", address } };
    if (now < cooldownUntil) {
      return { error: new GeocodingServiceError("GEOCODE_UNAVAILABLE", { reason: "provider-cooldown", cooldownUntil }) };
    }
  }

  function consume(actorId: string, now: number) {
    for (const [id, bucket] of buckets) {
      if (now - bucket.lastConsumedAt < BUCKET_TTL_MS) break;
      buckets.delete(id);
    }

    let bucket = buckets.get(actorId);
    if (!bucket) {
      if (buckets.size === BUCKET_LIMIT) {
        throw new GeocodingServiceError("GEOCODE_UNAVAILABLE", { reason: "bucket-directory-full" });
      }
      bucket = { tokens: BURST, refillAt: now, lastConsumedAt: now };
    }

    const refill = Math.floor((now - bucket.refillAt) / REFILL_MS);
    if (refill > 0) {
      bucket.tokens = Math.min(BURST, bucket.tokens + refill);
      bucket.refillAt = bucket.tokens === BURST ? now : bucket.refillAt + refill * REFILL_MS;
    }
    if (bucket.tokens === 0) {
      const retryAfterSeconds = Math.ceil((REFILL_MS - (now - bucket.refillAt)) / 1000);
      throw new GeocodingServiceError("RATE_LIMITED", { retryAfterSeconds });
    }

    bucket.tokens--;
    bucket.lastConsumedAt = now;
    buckets.delete(actorId);
    buckets.set(actorId, bucket);
  }

  function armAt(at: number, callback: () => void): () => void {
    let stop: () => void;
    function arm() {
      const delay = Math.max(1, Math.min(MAX_TIMER_MS, Math.ceil(at - clock.now())));
      stop = clock.schedule(delay, () => {
        if (clock.now() < at) arm();
        else callback();
      });
    }
    arm();
    return () => stop();
  }

  function settle(job: Job, outcome: LookupOutcome) {
    if (job.settled) return;
    job.settled = true;
    job.stopTimer?.();
    job.stopTimer = undefined;
    job.context.signal.removeEventListener("abort", job.onAbort);
    job.finish(outcome);
  }

  function cancel(job: Job, error: GeocodingServiceError) {
    if (job.settled) return;
    if (active?.job === job) {
      settle(job, { error });
      active.controller.abort(error.code);
      return;
    }

    const index = waiting.indexOf(job);
    if (index !== -1) waiting.splice(index, 1);
    settle(job, { error });
    pump();
  }

  function start(job: Job) {
    job.stopTimer?.();
    job.stopTimer = undefined;
    const controller = new AbortController();
    // Reserve the slot before calling the provider, including when it throws synchronously.
    const completion = Promise.resolve().then(async () => {
      try {
        if (job.settled) return;
        const ready = checkCacheAndCooldown(job.coordinates, job.context);
        if (ready) {
          settle(job, ready);
          return;
        }
        const startedAt = clock.now();
        const invalid = requestFailure(job.context, startedAt);
        if (invalid || job.context.deadlineAt - startedAt < 1) {
          settle(job, { error: invalid ?? new GeocodingServiceError("DEADLINE_EXCEEDED") });
          return;
        }

        const upstreamDeadline = startedAt + UPSTREAM_TIMEOUT_MS;
        const expiresAt = Math.min(job.context.deadlineAt, upstreamDeadline);
        const timeout = () => new GeocodingServiceError(
          expiresAt === job.context.deadlineAt ? "DEADLINE_EXCEEDED" : "UPSTREAM_TIMEOUT"
        );
        job.stopTimer = armAt(expiresAt, () => cancel(job, timeout()));
        nextStartAt = startedAt + START_INTERVAL_MS;

        let outcome: LookupOutcome;
        try {
          const result = await provider.reverse(job.coordinates, controller.signal);
          if (result.kind === "throttled" &&
              (!Number.isSafeInteger(result.retryAfterMs) || result.retryAfterMs < 0 || result.retryAfterMs > MAX_TIMER_MS)) {
            outcome = { error: new GeocodingServiceError("GEOCODE_PROVIDER_ERROR") };
          } else {
            outcome = { result };
          }
        } catch (error) {
          outcome = { error: providerFailure(error) };
        }

        const finishedAt = clock.now();
        if (!closing && "result" in outcome && outcome.result.kind === "throttled" &&
            Number.isFinite(finishedAt) && finishedAt <= Number.MAX_SAFE_INTEGER - MAX_TIMER_MS) {
          // A late throttle still protects the provider. Never replace the caller's earlier result.
          cooldownUntil = Math.max(cooldownUntil, finishedAt + outcome.result.retryAfterMs);
        }
        if (job.settled) return;

        const expired = requestFailure(job.context, finishedAt) ?? (finishedAt >= expiresAt ? timeout() : undefined);
        if (expired) {
          settle(job, { error: expired });
          return;
        }
        if ("result" in outcome && outcome.result.kind === "found" &&
            !cache.write(job.coordinates, outcome.result.address, finishedAt)) {
          outcome = { error: new GeocodingServiceError("GEOCODE_PROVIDER_ERROR", { providerCode: "INVALID_RESPONSE" }) };
        }
        // Publish the entry before finally releases the slot and pumps the FIFO.
        settle(job, outcome);
      } finally {
        // An HTTP cancellation can settle the caller early. Only adapter settlement frees this slot.
        active = undefined;
        pump();
      }
    });
    active = { job, controller, completion };
  }

  function pump() {
    stopWake?.();
    stopWake = undefined;
    if (closing || active || !waiting.length) return;

    for (const job of waiting.splice(0, waiting.length)) {
      const ready = checkCacheAndCooldown(job.coordinates, job.context);
      if (ready) settle(job, ready);
      else waiting.push(job);
    }
    if (!waiting.length) return;
    if (nextStartAt !== undefined && clock.now() < nextStartAt) {
      stopWake = armAt(nextStartAt, pump);
    } else {
      start(waiting.shift()!);
    }
  }

  async function lookup(
    authenticatedActorId: string,
    coordinates: Coordinates,
    context: GeocodingRequestContext,
    readCachedAddress?: (coordinates: Coordinates) => string | undefined,
  ): Promise<ProviderResult> {
    if (closing) throw new GeocodingServiceError("SHUTDOWN");
    const now = clock.now();
    const invalid = requestFailure(context, now);
    if (invalid) throw invalid;
    consume(authenticatedActorId, now);

    // Preserve the trusted lookup-only seam from d.2. The instance LRU is the default.
    let cached: string | undefined;
    try {
      cached = readCachedAddress?.(coordinates);
    } catch {
      throw new GeocodingServiceError("GEOCODE_UNAVAILABLE");
    }
    if (cached !== undefined && !isGeocodingAddress(cached)) throw new GeocodingServiceError("GEOCODE_UNAVAILABLE");
    if (closing) throw new GeocodingServiceError("SHUTDOWN");
    const ready = checkCacheAndCooldown(coordinates, context, cached);
    if (ready) {
      if ("error" in ready) throw ready.error;
      return ready.result;
    }

    pump();
    if (waiting.length >= QUEUE_LIMIT) {
      throw new GeocodingServiceError("GEOCODE_UNAVAILABLE", { reason: "queue-full" });
    }

    return new Promise<ProviderResult>((resolve, reject) => {
      const job: Job = {
        coordinates,
        context,
        settled: false,
        finish(outcome) {
          if ("error" in outcome) reject(outcome.error);
          else resolve(outcome.result);
        },
        onAbort() {
          cancel(job, requestFailure(context, clock.now()) ?? new GeocodingServiceError("CANCELLED"));
        },
      };
      context.signal.addEventListener("abort", job.onAbort, { once: true });
      if (!active && !waiting.length && (nextStartAt === undefined || clock.now() >= nextStartAt)) {
        start(job);
      } else {
        waiting.push(job);
        job.stopTimer = armAt(context.deadlineAt, () => cancel(job, new GeocodingServiceError("DEADLINE_EXCEEDED")));
        pump();
      }
    });
  }

  function close(): Promise<void> {
    if (closing) return closing;
    closing = active?.completion ?? Promise.resolve();
    stopWake?.();
    stopWake = undefined;
    const error = new GeocodingServiceError("SHUTDOWN");
    for (const job of waiting.splice(0)) settle(job, { error });
    if (active) cancel(active.job, error);
    buckets.clear();
    cache.clear();
    return closing;
  }

  return { lookup, close, getCooldownUntil: () => cooldownUntil };
}
