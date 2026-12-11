import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import type { GeocodingClock, GeocodingRequestContext } from "../src/geocoding-lifecycle";
import { GeocodingProviderError, type Coordinates, type ProviderResult } from "../src/geocoding-provider";
import { createGeocodingService, GeocodingServiceError } from "../src/geocoding-service";

class FakeTime implements GeocodingClock {
  time = 0;
  peakTimers = 0;
  readonly timers = new Map<object, { at: number; run(): void }>();

  now() { return this.time; }

  schedule(delayMs: number, run: () => void) {
    assert.ok(Number.isFinite(delayMs) && delayMs > 0);
    const id = {};
    this.timers.set(id, { at: this.time + delayMs, run });
    this.peakTimers = Math.max(this.peakTimers, this.timers.size);
    return () => { this.timers.delete(id); };
  }

  async advance(ms: number) {
    const target = this.time + ms;
    for (;;) {
      const next = [...this.timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > target) break;
      const [id, timer] = next;
      this.timers.delete(id);
      this.time = Math.max(this.time, timer.at);
      timer.run();
      await flush();
    }
    this.time = target;
    await flush();
  }
}

async function flush() {
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function request(time: FakeTime, budget = 5000) {
  const controller = new AbortController();
  const context: GeocodingRequestContext = {
    deadlineAt: time.now() + budget,
    signal: controller.signal,
    checkpoint() {
      if (time.now() >= context.deadlineAt) controller.abort("timeout");
      controller.signal.throwIfAborted();
    },
  };
  return { context, controller };
}

const point = { lat: "0", lon: "0" };
const found: ProviderResult = { kind: "found", address: "Mock address" };
const cacheHit = () => "Cached mock address";

function fixture() {
  const time = new FakeTime();
  type Call = ReturnType<typeof deferred<ProviderResult>> & { point: Coordinates; signal: AbortSignal; at: number };
  const calls: Call[] = [];
  let coordinateIndex = 0;
  const service = createGeocodingService({
    id: "mock",
    reverse(coordinates, signal) {
      const response = deferred<ProviderResult>();
      calls.push({ ...response, point: coordinates, signal, at: time.now() });
      return response.promise;
    },
  }, time);

  function lookup(id: string, budget = 5000, coordinates = { lat: String(coordinateIndex++), lon: "0" }) {
    const current = request(time, budget);
    const result = service.lookup(id, coordinates, current.context);
    return { ...current, coordinates, result };
  }

  function cached(actor: string, read = cacheHit) {
    return service.lookup(actor, point, request(time).context, read);
  }

  return { time, calls, service, lookup, cached };
}

function rejected(promise: Promise<unknown>, code: string, details?: object) {
  return assert.rejects(promise, details ? { code, details } : { code });
}

function assertClean(time: FakeTime, ...contexts: GeocodingRequestContext[]) {
  assert.equal(time.timers.size, 0);
  for (const context of contexts) assert.equal(getEventListeners(context.signal, "abort").length, 0);
}

test("consumes four tokens before reading cache, refills discretely and keeps actors independent", async () => {
  const { time, calls, cached, service } = fixture();
  let cacheReads = 0;
  const read = () => { cacheReads++; return "Cached mock address"; };
  for (let i = 0; i < 4; i++) assert.equal((await cached("actor", read)).kind, "found");
  await rejected(cached("actor", read), "RATE_LIMITED", { retryAfterSeconds: 10 });
  assert.equal(cacheReads, 4);
  await cached("other-actor");
  assert.equal(calls.length, 0);

  await time.advance(9999);
  await rejected(cached("actor", read), "RATE_LIMITED", { retryAfterSeconds: 1 });
  await time.advance(1);
  await cached("actor", read);
  await rejected(cached("actor", read), "RATE_LIMITED", { retryAfterSeconds: 10 });
  await time.advance(10_000);
  await cached("actor");
  await rejected(cached("actor"), "RATE_LIMITED");

  await time.advance(100_000);
  for (let i = 0; i < 4; i++) await cached("actor");
  await rejected(cached("actor"), "RATE_LIMITED");
  assert.equal(time.peakTimers, 0);
  await service.close();
});

test("bounds the bucket directory and reclaims expired entries without evicting active actors", async () => {
  const { time, cached, service } = fixture();
  for (let i = 0; i < 4096; i++) await cached("actor-" + i);
  await rejected(cached("new-actor"), "GEOCODE_UNAVAILABLE", { reason: "bucket-directory-full" });
  for (let i = 0; i < 3; i++) await cached("actor-0");
  await rejected(cached("actor-0"), "RATE_LIMITED");

  await time.advance(899_999);
  await rejected(cached("new-actor"), "GEOCODE_UNAVAILABLE", { reason: "bucket-directory-full" });
  await cached("actor-0"); // renew only this existing bucket
  await time.advance(1);
  await cached("new-actor");
  for (let i = 0; i < 3; i++) await cached("actor-0");
  await rejected(cached("actor-0"), "RATE_LIMITED");
  assert.equal(time.peakTimers, 0);
  await service.close();
});

test("rejects unusable deadline values before taking quota or scheduling work", async () => {
  const { time, calls, service, cached } = fixture();
  for (const deadlineAt of [NaN, Infinity, Number.MAX_VALUE]) {
    await rejected(service.lookup("actor", point, { ...request(time).context, deadlineAt }), "GEOCODE_UNAVAILABLE");
  }
  for (let i = 0; i < 4; i++) await cached("actor");
  await rejected(cached("actor"), "RATE_LIMITED");
  assert.equal(calls.length, 0);
  assertClean(time);
  await service.close();
});

test("queues at most four behind one active call, keeps FIFO and spaces starts by 1100ms", async () => {
  const { time, calls, lookup, service } = fixture();
  const jobs = Array.from({ length: 5 }, (_, i) => lookup(String(i)));
  await rejected(lookup("overflow").result, "GEOCODE_UNAVAILABLE", { reason: "queue-full" });
  assert.equal(calls.length, 1);
  assert.equal(time.timers.size, 5);

  for (let i = 0; i < jobs.length; i++) {
    assert.equal(calls.length, i + 1);
    assert.equal(calls[i].point.lat, String(i));
    assert.equal(calls[i].at, i * 1100);
    calls[i].resolve(found);
    assert.deepEqual(await jobs[i].result, found);
    if (i < jobs.length - 1) {
      await time.advance(1099);
      assert.equal(calls.length, i + 1);
      await time.advance(1);
    }
  }
  assert.ok(time.peakTimers <= 6);
  assertClean(time, ...jobs.map(job => job.context));
  await service.close();
});

test("keeps spacing after failure and cancellation and never refunds charged tokens", async () => {
  const { time, calls, lookup, cached, service } = fixture();
  const failed = lookup("failed");
  const canceled = lookup("canceled");
  const next = lookup("next");
  const tail = [lookup("tail-1"), lookup("tail-2")];
  const failedCheck = rejected(failed.result, "GEOCODE_PROVIDER_ERROR", { providerCode: "NETWORK_ERROR" });
  const canceledCheck = rejected(canceled.result, "CANCELLED");
  const tails = tail.map(job => rejected(job.result, "SHUTDOWN"));
  await rejected(lookup("overflow").result, "GEOCODE_UNAVAILABLE", { reason: "queue-full" });

  calls[0].reject(new GeocodingProviderError("NETWORK_ERROR"));
  await failedCheck;
  await time.advance(1099);
  assert.equal(calls.length, 1);
  await time.advance(1);
  assert.deepEqual(calls[1].point, canceled.coordinates);

  canceled.controller.abort("disconnect");
  await canceledCheck;
  assert.equal(calls[1].signal.aborted, true);
  calls[1].resolve(found);
  await flush();
  await time.advance(1099);
  assert.equal(calls.length, 2);
  await time.advance(1);
  assert.deepEqual(calls[2].point, next.coordinates);
  calls[2].resolve(found);
  await next.result;

  for (const actor of ["failed", "canceled", "overflow"]) {
    for (let i = 0; i < 3; i++) await cached(actor);
    await rejected(cached(actor), "RATE_LIMITED");
  }
  await service.close();
  await Promise.all(tails);
  assertClean(time, failed.context, canceled.context, next.context, ...tail.map(job => job.context));
});

test("removes aborted and timed-out waiting jobs immediately and admits replacements", async () => {
  const { time, calls, lookup, service } = fixture();
  const active = lookup("active");
  const canceled = lookup("canceled");
  const expired = lookup("expired", 500);
  const queued = [lookup("queued-1"), lookup("queued-2")];
  const checks = [
    rejected(active.result, "SHUTDOWN"),
    rejected(canceled.result, "CANCELLED"),
    rejected(expired.result, "DEADLINE_EXCEEDED"),
    ...queued.map(job => rejected(job.result, "SHUTDOWN")),
  ];
  await rejected(lookup("full-before").result, "GEOCODE_UNAVAILABLE");
  canceled.controller.abort("disconnect");
  assert.equal(getEventListeners(canceled.context.signal, "abort").length, 0);
  const replacement = lookup("replacement");
  checks.push(rejected(replacement.result, "SHUTDOWN"));
  await rejected(lookup("full-after").result, "GEOCODE_UNAVAILABLE");

  await time.advance(500);
  assert.equal(getEventListeners(expired.context.signal, "abort").length, 0);
  const secondReplacement = lookup("replacement-2");
  checks.push(rejected(secondReplacement.result, "SHUTDOWN"));
  assert.equal(calls.length, 1);
  assert.equal(time.timers.size, 5);

  const closing = service.close();
  calls[0].resolve(found);
  await closing;
  await Promise.all(checks);
  assertClean(time, active.context, canceled.context, expired.context, replacement.context, secondReplacement.context);
});

test("rechecks a queued deadline before starting even when deadline callbacks have not run", async () => {
  const { time, calls, lookup, service } = fixture();
  const active = lookup("active");
  const waiting = lookup("waiting", 1500);
  const expired = rejected(waiting.result, "DEADLINE_EXCEEDED");
  await flush();
  time.time = 1600;
  calls[0].resolve(found);
  await active.result;
  await expired;
  assert.equal(calls.length, 1);
  assertClean(time, active.context, waiting.context);
  await service.close();
});

test("upstream times out at 3000ms but holds the slot until late success has settled", async () => {
  const { time, calls, lookup, service } = fixture();
  const first = lookup("first");
  const deadline = rejected(first.result, "UPSTREAM_TIMEOUT");
  // Let the provider start at time zero before advancing its timeout clock.
  await flush();
  assert.equal(calls[0].at, 0);
  await time.advance(2999);
  assert.equal(calls[0].signal.aborted, false);
  await time.advance(1);
  assert.equal(calls[0].signal.reason, "UPSTREAM_TIMEOUT");
  await deadline;
  assertClean(time, first.context);

  const second = lookup("second");
  await time.advance(100);
  assert.equal(calls.length, 1);
  calls[0].resolve({ kind: "found", address: "Late synthetic result" });
  await flush();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].point, second.coordinates);
  assert.equal(calls[1].at, 3100);
  calls[1].resolve(found);
  assert.deepEqual(await second.result, found);
  assertClean(time, first.context, second.context);
  await service.close();
});

test("retains the original deadline through upstream admission and safely observes a late rejection", async () => {
  const { time, calls, lookup, service } = fixture();
  const first = lookup("first");
  const second = lookup("second", 2500);
  const deadline = rejected(second.result, "DEADLINE_EXCEEDED");
  await flush();
  calls[0].resolve(found);
  await first.result;
  await time.advance(1100);
  assert.equal(calls[1].at, 1100);
  await time.advance(1399);
  assert.equal(calls[1].signal.aborted, false);
  await time.advance(1);
  await deadline;
  assert.equal(calls[1].signal.reason, "DEADLINE_EXCEEDED");
  second.controller.abort("disconnect");
  calls[1].reject(new Error("Sensitive synthetic late provider error"));
  await flush();
  assert.equal(calls.length, 2);
  assertClean(time, first.context, second.context);
  await service.close();
});

test("a provider completion at the timeout boundary cannot win before the timer runs", async () => {
  const { time, calls, lookup, service } = fixture();
  const first = lookup("first");
  const deadline = rejected(first.result, "UPSTREAM_TIMEOUT");
  await flush();
  time.time = 3000;
  calls[0].resolve(found);
  await deadline;
  first.controller.abort("disconnect");
  await time.advance(10_000);
  assert.equal(calls.length, 1);
  assertClean(time, first.context);
  await service.close();
});

test("cancellation before provider dispatch does not consume an upstream start", async () => {
  const { time, calls, lookup, service } = fixture();
  const aborted = lookup("aborted");
  const canceled = rejected(aborted.result, "CANCELLED");
  aborted.controller.abort("disconnect");
  const next = lookup("next");
  await canceled;
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].point, next.coordinates);
  assert.equal(calls[0].at, 0);
  calls[0].resolve(found);
  await next.result;
  assertClean(time, aborted.context, next.context);
  await service.close();
});

test("preserves provider outcomes and Retry-After, sanitizes errors, and never retries", async () => {
  const { time, calls, lookup, service } = fixture();
  const results: ProviderResult[] = [found, { kind: "not-found" }, { kind: "throttled", retryAfterMs: 12_000 }];
  for (const [index, result] of results.entries()) {
    const job = lookup(String(index));
    await flush();
    calls[index].resolve(result);
    assert.deepEqual(await job.result, result);
    await time.advance(result.kind === "throttled" ? result.retryAfterMs : 1100);
  }
  const failed = lookup("failed");
  const check = assert.rejects(failed.result, (error: unknown) => {
    assert.ok(error instanceof GeocodingServiceError);
    assert.equal(error.code, "GEOCODE_PROVIDER_ERROR");
    assert.equal(error.message, "GEOCODE_PROVIDER_ERROR");
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack ?? "", /Sensitive synthetic/);
    return true;
  });
  await flush();
  calls[3].reject(new Error("Sensitive synthetic upstream URL, query and address"));
  await check;
  await time.advance(1100);
  const invalidThrottle = lookup("invalid-throttle");
  const throttleCheck = rejected(invalidThrottle.result, "GEOCODE_PROVIDER_ERROR");
  await flush();
  calls[4].resolve({ kind: "throttled", retryAfterMs: Infinity });
  await throttleCheck;
  assert.equal(calls.length, 5);
  assertClean(time, failed.context, invalidThrottle.context);
  await service.close();
});

test("shutdown rejects new work, cancels active and queued jobs, and waits for adapter cleanup once", async () => {
  const { time, calls, lookup, service } = fixture();
  const active = lookup("active");
  const waiting = lookup("waiting");
  const checks = [rejected(active.result, "SHUTDOWN"), rejected(waiting.result, "SHUTDOWN")];
  await flush();
  const closing = service.close();
  assert.equal(service.close(), closing);
  let closed = false;
  void closing.then(() => { closed = true; });
  await Promise.all(checks);
  await rejected(lookup("after-close").result, "SHUTDOWN");
  assert.equal(calls[0].signal.reason, "SHUTDOWN");
  assertClean(time, active.context, waiting.context);
  await time.advance(10_000);
  assert.equal(closed, false);
  assert.equal(calls.length, 1);

  calls[0].reject(new GeocodingProviderError("ABORTED"));
  await closing;
  assert.equal(closed, true);
  assert.equal(service.close(), closing);
  assert.equal(calls.length, 1);
  assertClean(time, active.context, waiting.context);
});

test("caches a validated found, charges every hit and serves it while another lookup is active", async () => {
  const { time, calls, lookup, service } = fixture();
  const original = lookup("writer", 5000, point);
  await flush();
  assert.equal(calls.length, 1);
  calls[0].resolve(found);
  assert.deepEqual(await original.result, found);
  await time.advance(1100);

  const blocker = lookup("blocker", 5000, { lat: "1", lon: "0" });
  await flush();
  assert.equal(calls.length, 2);
  const expired = lookup("expired", 0, point);
  await rejected(expired.result, "DEADLINE_EXCEEDED");
  for (let i = 0; i < 4; i++) assert.deepEqual(await lookup("reader", 5000, point).result, found);
  await rejected(lookup("reader", 5000, point).result, "RATE_LIMITED");
  assert.equal(calls.length, 2);
  assert.equal(time.timers.size, 1);
  calls[1].resolve(found);
  await blocker.result;
  assertClean(time, original.context, blocker.context, expired.context);
  await service.close();
});

test("rechecks the cache before dequeue starts upstream and preserves FIFO for the remaining misses", async () => {
  const { time, calls, lookup, service } = fixture();
  const fill = lookup("fill", 5000, point);
  const firstMiss = lookup("first-miss", 5000, { lat: "1", lon: "0" });
  const same = lookup("same", 5000, point);
  const secondMiss = lookup("second-miss", 5000, { lat: "2", lon: "0" });
  await flush();
  calls[0].resolve(found);
  await fill.result;
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(getEventListeners(same.context.signal, "abort").length, 0);
  assert.deepEqual(await same.result, found);
  assert.equal(time.timers.size, 3); // two deadlines and one scheduler wake-up

  await time.advance(1100);
  assert.deepEqual(calls[1].point, firstMiss.coordinates);
  calls[1].resolve(found);
  await firstMiss.result;
  await time.advance(1100);
  assert.deepEqual(calls[2].point, secondMiss.coordinates);
  calls[2].resolve(found);
  await secondMiss.result;
  assert.deepEqual(calls.map(call => call.at), [0, 1100, 2200]);
  assertClean(time, fill.context, firstMiss.context, same.context, secondMiss.context);
  await service.close();
});

test("does not cache not-found, throttle, provider errors or malformed found results", async () => {
  const { time, calls, lookup, service } = fixture();
  const outcomes: (ProviderResult | Error)[] = [
    { kind: "not-found" },
    { kind: "throttled", retryAfterMs: 1100 },
    new GeocodingProviderError("NETWORK_ERROR"),
    { kind: "found", address: "   " },
    found,
  ];
  for (const [index, outcome] of outcomes.entries()) {
    const job = lookup("lookup-" + index, 5000, point);
    const failure = index === 2 || index === 3 ? rejected(job.result, "GEOCODE_PROVIDER_ERROR") : undefined;
    await flush();
    assert.equal(calls.length, index + 1);
    if (outcome instanceof Error) calls[index].reject(outcome);
    else calls[index].resolve(outcome);
    if (failure) await failure;
    else assert.deepEqual(await job.result, outcome);
    await time.advance(1100);
  }
  assert.deepEqual(await lookup("reader", 5000, point).result, found);
  assert.equal(calls.length, 5);
  assertClean(time);
  await service.close();
});

test("late successes after timeout and cancellation cannot populate cache", async () => {
  const { time, calls, lookup, service } = fixture();
  const timedOut = lookup("timed-out", 5000, point);
  const timeout = rejected(timedOut.result, "UPSTREAM_TIMEOUT");
  await flush();
  assert.equal(calls[0].at, 0);
  await time.advance(3000);
  assert.equal(calls[0].signal.reason, "UPSTREAM_TIMEOUT");
  await timeout;
  calls[0].resolve(found);
  await flush();

  const canceled = lookup("canceled", 5000, point);
  const cancellation = rejected(canceled.result, "CANCELLED");
  await flush();
  assert.equal(calls.length, 2);
  canceled.controller.abort("disconnect");
  await cancellation;
  calls[1].resolve(found);
  await flush();

  await time.advance(1100);
  const next = lookup("next", 5000, point);
  await flush();
  assert.equal(calls.length, 3);
  calls[2].resolve(found);
  await next.result;
  assertClean(time, timedOut.context, canceled.context, next.context);
  await service.close();
});

test("throttle clears waiting misses, preserves cancellation/expiry and allows cached lookups", async () => {
  const { time, calls, lookup, service } = fixture();
  const fill = lookup("fill", 5000, point);
  await flush();
  calls[0].resolve(found);
  await fill.result;
  await time.advance(1100);

  const throttlePoint = { lat: "1", lon: "0" };
  const throttled = lookup("throttled", 5000, throttlePoint);
  const waiting = lookup("waiting", 5000, { lat: "2", lon: "0" });
  const expired = lookup("expired", 50, { lat: "3", lon: "0" });
  const canceled = lookup("canceled", 5000, { lat: "4", lon: "0" });
  const checks = [
    rejected(waiting.result, "GEOCODE_UNAVAILABLE", { reason: "provider-cooldown", cooldownUntil: 3701 }),
    rejected(expired.result, "DEADLINE_EXCEEDED"),
    rejected(canceled.result, "CANCELLED"),
  ];
  await flush();
  assert.equal(calls[1].at, 1100);
  canceled.controller.abort("disconnect");
  time.time = 1200; // The expired job's callback has not run yet.
  const result: ProviderResult = { kind: "throttled", retryAfterMs: 2501 };
  calls[1].resolve(result);
  assert.deepEqual(await throttled.result, result);
  assert.equal(service.getCooldownUntil(), 3701);
  assertClean(time, throttled.context, waiting.context, expired.context, canceled.context);
  await Promise.all(checks);

  await rejected(lookup("limited", 5000, throttlePoint).result, "GEOCODE_UNAVAILABLE",
    { reason: "provider-cooldown", cooldownUntil: 3701 });
  for (let i = 0; i < 3; i++) assert.deepEqual(await lookup("limited", 5000, point).result, found);
  await rejected(lookup("limited", 5000, point).result, "RATE_LIMITED");
  await time.advance(2500);
  await rejected(lookup("before-end", 5000, throttlePoint).result, "GEOCODE_UNAVAILABLE");
  await time.advance(1);
  assert.equal(calls.length, 2); // No automatic retry at the boundary.
  assertClean(time);
  const after = lookup("after-cooldown", 5000, throttlePoint);
  await flush();
  assert.equal(calls[2].at, 3701);
  calls[2].resolve(found);
  await after.result;
  assertClean(time, after.context);
  await service.close();
});

test("a short cooldown does not shorten minimum upstream spacing", async () => {
  const { time, calls, lookup, service } = fixture();
  const first = lookup("first");
  await flush();
  calls[0].resolve({ kind: "throttled", retryAfterMs: 200 });
  await first.result;
  await time.advance(200);
  const queued = lookup("queued");
  await time.advance(899);
  assert.equal(calls.length, 1);
  await time.advance(1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].at, 1100);
  calls[1].resolve(found);
  await queued.result;
  assertClean(time, first.context, queued.context);
  await service.close();
});

test("late throttle keeps the caller timeout, drains the queue and does not wake after shutdown", async () => {
  const { time, calls, lookup, service } = fixture();
  const first = lookup("first");
  const timeout = rejected(first.result, "UPSTREAM_TIMEOUT");
  await flush();
  assert.equal(calls[0].at, 0);
  await time.advance(3000);
  assert.equal(calls[0].signal.reason, "UPSTREAM_TIMEOUT");
  await timeout;
  const waiting = lookup("waiting");
  const denied = rejected(waiting.result, "GEOCODE_UNAVAILABLE", { reason: "provider-cooldown", cooldownUntil: 8000 });
  assert.equal(calls.length, 1);
  calls[0].resolve({ kind: "throttled", retryAfterMs: 5000 });
  await flush();
  assert.equal(service.getCooldownUntil(), 8000);
  assertClean(time, first.context, waiting.context);
  await denied;
  await timeout;

  await service.close();
  await rejected(lookup("after-close").result, "SHUTDOWN");
  await time.advance(5001);
  assert.equal(calls.length, 1);
  assertClean(time);
});
