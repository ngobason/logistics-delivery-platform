import assert from "node:assert/strict";
import { EventEmitter, getEventListeners, once } from "node:events";
import test, { before, mock, type TestContext } from "node:test";
import express, { type Router } from "express";
import jwt from "jsonwebtoken";
import { Pool } from "pg";
import type { GeocodingClock } from "../src/geocoding-lifecycle";

let createRuntime: typeof import("../src/geocoding-runtime").createGeocodingRuntime;
let observeCleanup: typeof import("../src/geocoding-runtime").observeGeocodingCleanup;
let createAuth: typeof import("../src/geocoding-auth").createGeocodingAuthResources;
let corePool: typeof import("../src/db").pool;
let makeService: typeof import("../src/geocoding-service").createGeocodingService;

before(() => {
  const dotenv = require("dotenv") as typeof import("dotenv");
  const loader = mock.method(dotenv, "config", () => ({ parsed: {} }));
  try {
    const runtime = require("../src/geocoding-runtime") as typeof import("../src/geocoding-runtime");
    createRuntime = runtime.createGeocodingRuntime;
    observeCleanup = runtime.observeGeocodingCleanup;
    createAuth = (require("../src/geocoding-auth") as typeof import("../src/geocoding-auth")).createGeocodingAuthResources;
    makeService = (require("../src/geocoding-service") as typeof import("../src/geocoding-service")).createGeocodingService;
    corePool = (require("../src/db") as typeof import("../src/db")).pool;
  } finally { loader.mock.restore(); }
});

const secret = "runtime-unit-synthetic-signing-key";
const token = jwt.sign({}, secret, { subject: "5dac8a78-a8e4-4ef6-ac39-978a8f0d7b9d" });
const env = {
  GEOCODING_PROVIDER: "nominatim",
  GEOCODING_PROVIDER_URL: "https://runtime.test.invalid/reverse",
  GEOCODING_ALLOWED_ORIGINS: "https://runtime.test.invalid",
  GEOCODING_LANGUAGE: "vi-VN",
  GEOCODING_USER_AGENT: "Runtime unit tests",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function reached<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Runtime test barrier did not complete")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

class ManualClock implements GeocodingClock {
  time = 0;
  readonly timers = new Map<object, { deadline: number; run(): void }>();
  now() { return this.time; }
  schedule(delay: number, run: () => void) {
    const key = {};
    this.timers.set(key, { deadline: this.time + delay, run });
    return () => { this.timers.delete(key); };
  }
  advance(ms: number) {
    this.time += ms;
    for (const [key, timer] of this.timers) {
      if (timer.deadline <= this.time) {
        this.timers.delete(key);
        timer.run();
      }
    }
  }
}

async function mount(t: TestContext, router: Router) {
  const app = express().use(router);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  await once(server, "listening");
  const listenAddress = server.address();
  assert.ok(listenAddress && typeof listenAddress === "object");
  const base = "http://127.0.0.1:" + listenAddress.port + "/api/v1/geocode/reverse";
  return (lat = 0) => {
    const request = fetch(base + "?lat=" + lat + "&lon=0", {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(5000),
    }).then(async response => {
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      return { status: response.status, body: await response.json() as unknown };
    });
    void request.catch(() => undefined); // retain an observer if a barrier fails first
    return request;
  };
}

function authFixture() {
  let lookups = 0;
  let closed = 0;
  return {
    async lookupActor() { lookups++; return { role: "CUSTOMER" }; },
    async close() { closed++; },
    counts: () => ({ lookups, closed }),
  };
}

test("disabled or invalid runtime authenticates without constructing, calling or charging a service", async t => {
  for (const [config, status, code] of [
    [{}, 503, "GEOCODE_UNAVAILABLE"],
    [{ ...env, GEOCODING_PROVIDER_URL: "https://PRIVATE_FIXTURE.test.invalid/reverse" }, 500, "SERVER_CONFIG_ERROR"],
  ] as const) {
    const clock = new ManualClock();
    const auth = authFixture();
    let created = 0;
    let upstream = 0;
    const runtime = createRuntime({
      env: config, auth, clock, readSecret: () => secret,
      makeService(...args) { created++; return makeService(...args); },
      async fetchRequest() { upstream++; return Response.json({}); },
    });
    assert.equal(upstream, 0);
    const get = await mount(t, runtime.router);
    try {
      for (let i = 0; i < 5; i++) {
        const result = await get();
        assert.equal(result.status, status);
        assert.equal((result.body as { code: string }).code, code);
        assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE_FIXTURE|test\.invalid/);
      }
      assert.deepEqual(auth.counts(), { lookups: 5, closed: 0 });
      assert.equal(created, 0);
      assert.equal(upstream, 0);
    } finally { await runtime.close(); }
    assert.equal(clock.timers.size, 0);
  }
});

test("enabled startup is lazy and shares one service, cache and quota with the configured provider and language", async t => {
  const clock = new ManualClock();
  const auth = authFixture();
  let services = 0;
  let calls = 0;
  const runtime = createRuntime({
    env, clock, auth, readSecret: () => secret,
    makeService(provider, currentClock, language) {
      services++;
      assert.equal(provider.id, "nominatim");
      assert.equal(currentClock, clock);
      assert.equal(language, "vi-VN");
      return makeService(provider, currentClock, language);
    },
    async fetchRequest(input, init) {
      calls++;
      assert.ok(input instanceof URL);
      assert.equal(input.origin, "https://runtime.test.invalid");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("accept-language"), "vi-VN");
      assert.equal(headers.has("authorization"), false);
      return Response.json({ display_name: "Synthetic address" });
    },
  });
  assert.equal(services, 1);
  assert.equal(calls, 0);
  const get = await mount(t, runtime.router);
  try {
    for (let i = 0; i < 4; i++) assert.deepEqual(await get(), { status: 200, body: { address: "Synthetic address" } });
    const limited = await get();
    assert.equal(limited.status, 429);
    assert.equal((limited.body as { code: string }).code, "RATE_LIMITED");
    assert.equal(calls, 1);
    assert.equal(services, 1);
  } finally { await runtime.close(); }
  assert.deepEqual(auth.counts(), { lookups: 5, closed: 1 });
  assert.equal(clock.timers.size, 0);
});

test("shutdown rejects queued and new work, aborts upstream and waits for actual adapter settlement", async t => {
  const clock = new ManualClock();
  const auth = authFixture();
  const started = deferred<AbortSignal>();
  const response = deferred<Response>();
  const queued = deferred<void>();
  let calls = 0;
  let submitted = 0;
  const requestSignals: AbortSignal[] = [];
  const coreEnd = t.mock.method(corePool, "end", async () => {
    assert.fail("Geocoding must not close the Core pool");
  });
  const runtime = createRuntime({
    env, clock, auth, readSecret: () => secret,
    async fetchRequest(_input, init) {
      calls++;
      assert.ok(init?.signal);
      started.resolve(init.signal);
      return response.promise;
    },
    makeService(...args) {
      const service = makeService(...args);
      return { ...service, lookup(...lookupArgs) {
        requestSignals.push(lookupArgs[2].signal);
        const result = service.lookup(...lookupArgs);
        if (++submitted === 2) queued.resolve();
        return result;
      } };
    },
  });
  const get = await mount(t, runtime.router);
  const first = get();
  try {
    const signal = await reached(started.promise);
    const waiting = get(1);
    await reached(queued.promise);
    const closing = runtime.close();
    assert.equal(runtime.close(), closing);
    assert.equal(signal.reason, "SHUTDOWN");
    for (const result of await Promise.all([first, waiting, get(2)])) assert.equal(result.status, 503);
    assert.equal(submitted, 2);
    assert.deepEqual(auth.counts(), { lookups: 2, closed: 1 });
    assert.equal(calls, 1);
    assert.equal(clock.timers.size, 0);

    const bounded = observeCleanup(closing, clock);
    clock.advance(10_000);
    assert.equal(await bounded, "incomplete");
    assert.equal(calls, 1);
    response.reject(new Error("Synthetic late fetch rejection"));
    await closing;
    assert.equal(await observeCleanup(closing, clock), "complete");
    assert.equal(coreEnd.mock.callCount(), 0);
    assert.equal(clock.timers.size, 0);
    for (const requestSignal of requestSignals) assert.equal(getEventListeners(requestSignal, "abort").length, 0);
  } finally {
    response.resolve(Response.json({ display_name: "Synthetic late result" }));
    await runtime.close();
  }
});

test("shutdown aborts active auth, discards its client and waits for disposal and pool end", async t => {
  const clock = new ManualClock();
  const running = deferred<void>();
  const query = deferred<{ rows: { role: string }[] }>();
  const disposed = deferred<void>();
  const releaseStarted = deferred<void>();
  let releases = 0;
  let ends = 0;
  const auth = createAuth(() => ({
    async connect() {
      return {
        query() { running.resolve(); return query.promise; },
        release(discard) { assert.equal(discard, true); releases++; releaseStarted.resolve(); return disposed.promise; },
      };
    },
    async end() { ends++; },
  }));
  const runtime = createRuntime({ env: {}, auth, clock, readSecret: () => secret });
  const get = await mount(t, runtime.router);
  const pending = get();
  try {
    await reached(running.promise);
    const closing = runtime.close();
    await reached(releaseStarted.promise);
    assert.equal((await pending).status, 503);
    assert.equal((await get()).status, 503);
    assert.equal(ends, 0);
    query.reject(new Error("Synthetic closed connection"));
    disposed.resolve();
    await closing;
    assert.equal(releases, 1);
    assert.equal(ends, 1);
    assert.equal(runtime.close(), closing);
    assert.equal(clock.timers.size, 0);
  } finally {
    query.resolve({ rows: [] });
    disposed.resolve();
    await runtime.close();
  }
});

test("dedicated pool cleanup waits for idle client removal after pg end resolves", async t => {
  const clock = new ManualClock();
  const ended = deferred<Pool>();
  const client = Object.assign(new EventEmitter(), {
    async query() { return { rows: [{ role: "CUSTOMER" }] }; },
    release() {},
  });
  const connect = t.mock.method(Pool.prototype, "connect", async function (this: Pool) {
    assert.notEqual(this, corePool);
    this.emit("connect", client);
    return client;
  });
  const end = t.mock.method(Pool.prototype, "end", async function (this: Pool) {
    assert.notEqual(this, corePool);
    ended.resolve(this);
  });
  const runtime = createRuntime({ env: {}, clock, readSecret: () => secret });
  const get = await mount(t, runtime.router);
  let removed = false;
  try {
    assert.equal(connect.mock.callCount(), 0);
    assert.equal((await get()).status, 503);
    const closing = runtime.close();
    const pool = await reached(ended.promise);
    const observed = observeCleanup(closing, clock);
    // Let pg end and its Promise continuations finish before advancing the fake deadline.
    await new Promise<void>(resolve => setImmediate(resolve));
    clock.advance(10_000);
    assert.equal(await observed, "incomplete");
    pool.emit("remove", client);
    removed = true;
    await closing;
    assert.equal(connect.mock.callCount(), 1);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(clock.timers.size, 0);
  } finally {
    // Emit removal even if an assertion above failed.
    if (!removed) void ended.promise.then(pool => { pool.emit("remove", client); });
    await runtime.close();
  }
});

test("cleanup observation distinguishes failed from complete and observes rejection after timeout", async () => {
  const clock = new ManualClock();
  assert.equal(await observeCleanup(Promise.reject(new Error("Synthetic cleanup failure")), clock), "failed");
  const cleanup = deferred<void>();
  const result = observeCleanup(cleanup.promise, clock);
  clock.advance(10_000);
  assert.equal(await result, "incomplete");
  cleanup.reject(new Error("Synthetic late cleanup failure"));
  await Promise.resolve();
  assert.equal(clock.timers.size, 0);

  const delayed = deferred<void>();
  const observed = observeCleanup(delayed.promise, clock);
  clock.time += 10_000; // deadline elapsed before the event loop could dispatch the timer
  delayed.resolve();
  assert.equal(await observed, "incomplete");
  assert.equal(clock.timers.size, 0);
});
