import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import test, { type TestContext } from "node:test";
import { Pool, type PoolClient, type QueryResult } from "pg";
import type { GeocodingActorLookup } from "../src/geocoding-auth";
import { geocodingClock, type GeocodingClock } from "../src/geocoding-lifecycle";
import { createCoreHarness, shipmentBody, type Actor } from "./helpers/core-integration";

type Harness = Awaited<ReturnType<typeof createCoreHarness>>;
const endpoint = "/api/v1/geocode/reverse";
const address = "Synthetic suggested address";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

class Trace<T> {
  readonly items: T[] = [];
  private readonly events = new EventEmitter();
  push(item: T) {
    this.items.push(item);
    this.events.emit("entry");
  }
  async at(index: number): Promise<T> {
    const signal = AbortSignal.timeout(5000);
    while (this.items.length <= index) await once(this.events, "entry", { signal });
    return this.items[index];
  }
}

class ManualClock implements GeocodingClock {
  private time = 0;
  private readonly timers = new Map<object, { at: number; callback: () => void }>();
  now() { return this.time; }
  schedule(delayMs: number, callback: () => void) {
    const key = {};
    this.timers.set(key, { at: this.time + delayMs, callback });
    return () => { this.timers.delete(key); };
  }
  advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > end) break;
      this.time = next[1].at;
      this.timers.delete(next[0]);
      next[1].callback();
    }
    this.time = end;
  }
}

type Reply = { status: number; body: unknown; retry: string | null };
function expectError(reply: Reply, status: number, code: string, retry: string | null = null) {
  assert.equal(reply.status, status);
  assert.equal(reply.retry, retry);
  assert.ok(reply.body && typeof reply.body === "object");
  assert.deepEqual(Object.keys(reply.body).sort(), ["code", "message"]);
  assert.equal((reply.body as { code: string }).code, code);
  assert.equal(typeof (reply.body as { message: string }).message, "string");
  assert.doesNotMatch(JSON.stringify(reply.body), /PRIVATE_FIXTURE|statement timeout|57014|test\.invalid/i);
}

// Observe the installed production pool and query, without replacing their behavior.
function observeAuthPool(t: TestContext) {
  const queries = new Trace<Pool>();
  const removals = new Trace<Pool>();
  const sqlStates: (string | undefined)[] = [];
  const wrapped = new WeakSet<PoolClient>();
  const observedPools = new WeakSet<Pool>();
  const connect = Pool.prototype.connect;
  t.mock.method(Pool.prototype, "connect", function (this: Pool, ...args: unknown[]) {
    const result = Reflect.apply(connect, this, args);
    if (args.length || this.options.statement_timeout !== 1000) return result;
    if (!observedPools.has(this)) {
      observedPools.add(this);
      this.on("remove", () => removals.push(this));
    }
    return (result as Promise<PoolClient>).then(client => {
      if (!wrapped.has(client)) {
        wrapped.add(client);
        const query = client.query;
        const pool = this;
        t.mock.method(client, "query", function (this: PoolClient, ...queryArgs: unknown[]) {
          const pending = Reflect.apply(query, this, queryArgs);
          if (queryArgs[0] !== "SELECT role FROM users WHERE id = $1 AND is_active = TRUE") return pending;
          queries.push(pool);
          return (pending as Promise<QueryResult>).catch((error: { code?: string }) => {
            sqlStates.push(error.code);
            throw error;
          });
        });
      }
      return client;
    });
  });
  return { queries, removals, sqlStates };
}

async function withUsersLock(h: Harness, action: () => Promise<void>) {
  const lock = await h.db.connect();
  try {
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE users IN ACCESS EXCLUSIVE MODE");
    await action();
  } finally {
    try { await lock.query("ROLLBACK"); } finally { lock.release(); }
  }
}

test("Reverse geocoding HTTP/PostgreSQL integration", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  // Delay imports that depend on db.ts until the fixture pool is loaded.
  const { createGeocodingAuthResources } = require("../src/geocoding-auth") as typeof import("../src/geocoding-auth");
  const { createGeocodingRouter } = require("../src/geocoding") as typeof import("../src/geocoding");
  const { createGeocodingRuntime } = require("../src/geocoding-runtime") as typeof import("../src/geocoding-runtime");
  const { createGeocodingProvider } = require("../src/geocoding-provider") as typeof import("../src/geocoding-provider");
  const { createGeocodingService } = require("../src/geocoding-service") as typeof import("../src/geocoding-service");
  const auth = createGeocodingAuthResources();
  h.onClose(auth.close);
  const customer = await h.actor("CUSTOMER");
  const otherCustomer = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER");
  const driver = await h.actor("DRIVER");
  const admin = await h.actor("ADMIN");
  const inactive = await h.actor("CUSTOMER", false);
  let scenarioId = 0;

  function scenario(config: { actorLookup?: GeocodingActorLookup; realTime?: boolean } = {}) {
    const clock = new ManualClock();
    const activeClock = config.realTime ? geocodingClock : clock;
    const calls = new Trace<{ lat: string; lon: string; signal: AbortSignal }>();
    const submissions = new Trace<{ deadlineAt: number }>();
    const writes = new Trace<unknown>();
    const plans = new Map<string, () => Response | Promise<Response>>();
    const holds: (() => void)[] = [];
    const provider = createGeocodingProvider({
      GEOCODING_PROVIDER: "nominatim",
      GEOCODING_PROVIDER_URL: "https://geocoding.test.invalid/reverse",
      GEOCODING_ALLOWED_ORIGINS: "https://geocoding.test.invalid",
      GEOCODING_USER_AGENT: "Core test",
    }, async (input, init) => {
      assert.ok(input instanceof URL);
      assert.equal(input.origin, "https://geocoding.test.invalid");
      assert.ok(init?.signal);
      assert.equal(new Headers(init.headers).has("authorization"), false);
      const lat = input.searchParams.get("lat");
      const lon = input.searchParams.get("lon");
      assert.ok(lat !== null && lon !== null);
      calls.push({ lat, lon, signal: init.signal });
      return plans.get(lat)?.() ?? Response.json({ display_name: "  " + address + "  " });
    });
    assert.equal(provider.kind, "enabled");
    const service = createGeocodingService(provider.provider, activeClock);
    let state: "enabled" | "disabled" | "invalid" = "enabled";
    const prefix = "/geocoding-fixture-" + ++scenarioId;
    h.app.use(prefix, (_req, res, next) => {
      const json = res.json.bind(res);
      res.json = body => { writes.push(body); return json(body); };
      next();
    }, createGeocodingRouter(config.actorLookup ?? auth.lookupActor, {
      clock: activeClock,
      readSecret: h.readSecret,
      getState: () => state === "enabled" ? { kind: "enabled", service: {
        lookup(...args) {
          const pending = service.lookup(...args);
          submissions.push({ deadlineAt: args[2].deadlineAt });
          return pending;
        },
        getCooldownUntil: service.getCooldownUntil,
      } } : { kind: state },
    }));
    h.onClose(async () => {
      const closing = service.close();
      for (const release of holds) release();
      await closing;
    });

    function get(query = "lat=0&lon=0", actor: Actor | string | null = customer, signal?: AbortSignal): Promise<Reply> {
      const authorization = typeof actor === "string" ? actor : actor ? "Bearer " + actor.token : undefined;
      const pending = fetch(h.base + prefix + endpoint + "?" + query, {
        headers: authorization ? { Authorization: authorization } : {},
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      }).then(async response => {
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.match(response.headers.get("content-type") ?? "", /application\/json/);
        return { status: response.status, body: await response.json() as unknown, retry: response.headers.get("retry-after") };
      });
      // A barrier can fail before the test reaches its pending HTTP assertions.
      void pending.catch(() => undefined);
      return pending;
    }

    function hold(lat: number) {
      const response = deferred<Response>();
      plans.set(String(lat), () => response.promise);
      holds.push(() => response.resolve(Response.json({ display_name: address })));
      return response;
    }

    return { clock, calls, submissions, writes, plans, get, hold, service,
      setState(value: typeof state) { state = value; } };
  }

  await t.test("JWT and database RBAC reject unauthorized callers without upstream or quota use", async () => {
    const s = scenario();
    const sign = (sub: string, claims = {}, exp = 600) => "Bearer " + h.sign(sub, claims, exp);
    for (const value of [null, "Basic synthetic", "Bearer malformed",
      "Bearer " + h.sign(customer.id, {}, 600, "wrong-synthetic-signing-key"),
      sign(customer.id, {}, -1), sign("not-a-uuid"), sign(randomUUID()), inactive]) {
      expectError(await s.get(undefined, value), 401, "UNAUTHORIZED");
    }
    for (const value of [driver, admin, sign(driver.id, { role: "CUSTOMER" }), sign(admin.id, { role: "DISPATCHER" })]) {
      expectError(await s.get(undefined, value), 403, "FORBIDDEN");
    }
    assert.equal(s.calls.items.length, 0);
    assert.equal(s.submissions.items.length, 0);
    assert.deepEqual((await s.get()).body, { address });
    assert.deepEqual(await s.get(undefined, sign(dispatcher.id, { role: "ADMIN" })), { status: 200, body: { address }, retry: null });
    assert.equal(s.calls.items.length, 1);
    for (let i = 0; i < 3; i++) assert.equal((await s.get()).status, 200);
    expectError(await s.get(), 429, "RATE_LIMITED", "10");
    assert.equal(s.calls.items.length, 1);
  });

  await t.test("strict query validation and canonical coordinates reach the real adapter", async () => {
    const s = scenario();
    for (const invalid of ["lat=1", "lon=1", "lat=&lon=1", "lat=0&lon=", "lat=1&lat=2", "lat=1&lon=2&extra=3",
      "lat%5B%5D=0&lon=0", "lat%5Bx%5D=0&lon=0", "lat=%E0%A4&lon=1", "lat=0&&lon=0", "lat=+1&lon=0",
      "lat=%20&lon=0", "lat=NaN&lon=0", "lat=0&lon=Infinity", "lat=0xff&lon=0", "lat=0&lon=1e2",
      "lat=-90.00000001&lon=0", "lat=0&lon=180.00000001", "lat=0.123456789&lon=0"]) {
      expectError(await s.get(invalid), 400, "INVALID_REQUEST");
    }
    assert.equal(s.calls.items.length, 0);
    assert.equal(s.submissions.items.length, 0);

    for (const [query, lat, lon] of [
      ["lat=-90&lon=180", "-90", "180"],
      ["lat=90&lon=-180", "90", "-180"],
      ["lat=00021.00000001&lon=-0.00000000", "21.00000001", "0"],
      ["lat=21.00000002&lon=0", "21.00000002", "0"],
    ] as const) {
      assert.deepEqual(await s.get(query), { status: 200, body: { address }, retry: null });
      assert.deepEqual({ lat: s.calls.items.at(-1)?.lat, lon: s.calls.items.at(-1)?.lon }, { lat, lon });
      s.clock.advance(1100);
    }
    assert.equal(s.calls.items.length, 4);
    assert.equal((await s.get("lon=0&lat=21.00000001", otherCustomer)).status, 200);
    assert.equal(s.calls.items.length, 4);
    expectError(await s.get(), 429, "RATE_LIMITED", "6");
  });

  await t.test("disabled and invalid config never submit work; provider errors and not-found are not cached", async () => {
    const defaultRuntime = createGeocodingRuntime({ env: {}, readSecret: h.readSecret });
    h.onClose(defaultRuntime.close);
    h.app.use("/geocoding-default-fixture", defaultRuntime.router);
    const defaultReply = await fetch(h.base + "/geocoding-default-fixture" + endpoint + "?lat=0&lon=0", {
      headers: { Authorization: "Bearer " + customer.token },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(defaultReply.headers.get("cache-control"), "private, no-store");
    expectError({ status: defaultReply.status, body: await defaultReply.json(), retry: defaultReply.headers.get("retry-after") },
      503, "GEOCODE_UNAVAILABLE");

    const s = scenario();
    s.setState("disabled");
    for (let i = 0; i < 5; i++) expectError(await s.get(), 503, "GEOCODE_UNAVAILABLE");
    s.setState("invalid");
    expectError(await s.get(), 500, "SERVER_CONFIG_ERROR");
    assert.equal(s.submissions.items.length, 0);
    assert.equal(s.calls.items.length, 0);
    s.setState("enabled");
    s.plans.set("0", () => Response.json({ error: "Unable to geocode" }, { status: 404 }));
    expectError(await s.get(), 404, "GEOCODE_NOT_FOUND");
    s.clock.advance(1100);
    s.plans.set("0", () => { throw new Error("PRIVATE_FIXTURE upstream URL"); });
    expectError(await s.get(), 502, "GEOCODE_PROVIDER_ERROR");
    s.clock.advance(1100);
    s.plans.set("0", () => Response.json({ display_name: "  " }));
    expectError(await s.get(), 502, "GEOCODE_PROVIDER_ERROR");
    s.clock.advance(1100);
    s.plans.delete("0");
    assert.equal((await s.get()).status, 200);
    expectError(await s.get(), 429, "RATE_LIMITED", "7");
    assert.equal(s.calls.items.length, 4);
    const internal = scenario({ actorLookup: async () => { throw new Error("PRIVATE_FIXTURE database error"); } });
    expectError(await internal.get(), 500, "INTERNAL_ERROR");
  });

  await t.test("queue capacity and provider throttle drain waiting requests while cache remains usable", async () => {
    const s = scenario();
    assert.equal((await s.get()).status, 200);
    s.clock.advance(1100);
    const upstream = s.hold(1);
    const jobs: Promise<Reply>[] = [];
    try {
      jobs.push(s.get("lat=1&lon=0", dispatcher));
      await s.calls.at(1);
      for (let i = 2; i <= 5; i++) {
        jobs.push(s.get("lat=" + i + "&lon=0", i === 5 ? otherCustomer : dispatcher));
        await s.submissions.at(i);
      }
      expectError(await s.get("lat=6&lon=0", otherCustomer), 503, "GEOCODE_UNAVAILABLE");
      upstream.resolve(Response.json({}, { status: 429, headers: { "Retry-After": "3" } }));
      for (const reply of await Promise.all(jobs)) expectError(reply, 503, "GEOCODE_UNAVAILABLE", "3");
      assert.equal(s.calls.items.length, 2);
      expectError(await s.get("lat=7&lon=0", otherCustomer), 503, "GEOCODE_UNAVAILABLE", "3");
      assert.equal((await s.get(undefined, otherCustomer)).status, 200);
      expectError(await s.get(undefined, otherCustomer), 429, "RATE_LIMITED", "10");
      s.clock.advance(2999);
      expectError(await s.get("lat=7&lon=0"), 503, "GEOCODE_UNAVAILABLE", "1");
      s.clock.advance(1);
      assert.equal(s.calls.items.length, 2);
      assert.equal((await s.get("lat=7&lon=0")).status, 200);
      assert.equal(s.calls.items.length, 3);
    } finally {
      upstream.resolve(Response.json({ display_name: address }));
      await Promise.allSettled(jobs);
    }
  });

  await t.test("real PostgreSQL statement_timeout returns 57014 before the client timeout and releases admission", async st => {
    const observed = observeAuthPool(st);
    const localAuth = createGeocodingAuthResources();
    h.onClose(localAuth.close);
    const s = scenario({ actorLookup: localAuth.lookupActor, realTime: true });
    assert.equal((await s.get()).status, 200);
    const pool = await observed.queries.at(0);
    for (const [key, value] of Object.entries({ max: 4, connectionTimeoutMillis: 500, statement_timeout: 1000, query_timeout: 1500 })) {
      assert.equal(pool.options[key as keyof typeof pool.options], value);
    }
    const client = await pool.connect();
    let pid: number;
    try {
      const row = (await client.query("SELECT current_setting('statement_timeout') AS timeout, pg_backend_pid() AS pid")).rows[0];
      assert.equal(row.timeout, "1s");
      pid = row.pid;
    } finally { client.release(); }

    // Kill only the checked fixture backend after it is idle; pg must absorb the idle error and remove it.
    const terminated = await h.db.query(
      "SELECT pg_terminate_backend($1) AS terminated FROM pg_stat_activity WHERE pid=$1 AND datname=current_database()", [pid]);
    assert.equal(terminated.rows[0]?.terminated, true);
    assert.equal(await observed.removals.at(0), pool);
    assert.equal(pool.totalCount, 0);

    await withUsersLock(h, async () => {
      const blocked = Array.from({ length: 4 }, () => s.get());
      const replies = Promise.allSettled(blocked);
      try {
        await observed.queries.at(4);
      } finally {
        for (const reply of await replies) {
          if (reply.status === "rejected") throw reply.reason;
          expectError(reply.value, 503, "DATABASE_UNAVAILABLE");
        }
      }
      assert.deepEqual(observed.sqlStates, Array(4).fill("57014"));
      assert.equal(pool.totalCount, 0);
      assert.equal(pool.waitingCount, 0);
    });

    assert.equal(s.calls.items.length, 1);
    assert.equal((await s.get()).status, 200);
    assert.equal(await observed.queries.at(5), pool);
    assert.equal(pool.totalCount, pool.idleCount);
    assert.equal((await h.request("GET", "/api/v1/shipments", customer)).status, 200);
  });

  await t.test("real HTTP disconnect while PostgreSQL auth is blocked removes the client and writes no response", async st => {
    const observed = observeAuthPool(st);
    const localAuth = createGeocodingAuthResources();
    h.onClose(localAuth.close);
    const authFinished = new Trace<void>();
    const s = scenario({ actorLookup: async (...args) => {
      try { return await localAuth.lookupActor(...args); }
      finally { authFinished.push(undefined); }
    } });
    await withUsersLock(h, async () => {
      const controller = new AbortController();
      const disconnected = assert.rejects(s.get(undefined, customer, controller.signal), { name: "AbortError" });
      try {
        const pool = await observed.queries.at(0);
        controller.abort();
        await disconnected;
        assert.equal(await observed.removals.at(0), pool);
        await authFinished.at(0);
        assert.equal(pool.totalCount, 0);
        assert.equal(s.writes.items.length, 0);
        assert.equal(s.calls.items.length, 0);
      } finally { controller.abort(); await disconnected; }
    });
    assert.equal((await s.get()).status, 200);
    assert.equal(s.writes.items.length, 1);
  });

  await t.test("the original HTTP deadline covers auth and upstream, and a late result cannot enter cache", async () => {
    const gates = new Trace<ReturnType<typeof deferred<void>>>();
    const authFinished = new Trace<void>();
    const s = scenario({ actorLookup: async (id, context) => {
      const gate = deferred<void>();
      gates.push(gate);
      try { await gate.promise; return await auth.lookupActor(id, context); }
      finally { authFinished.push(undefined); }
    } });
    h.onClose(async () => { for (const gate of gates.items) gate.resolve(); });

    const authPending = s.get();
    const firstGate = await gates.at(0);
    s.clock.advance(5000);
    expectError(await authPending, 504, "GEOCODE_TIMEOUT");
    firstGate.resolve();
    await authFinished.at(0);
    assert.equal(s.calls.items.length, 0);

    const upstream = s.hold(1);
    const providerPending = s.get("lat=1&lon=0");
    const secondGate = await gates.at(1);
    s.clock.advance(3000);
    secondGate.resolve();
    assert.equal((await s.submissions.at(0)).deadlineAt, 10_000);
    const firstCall = await s.calls.at(0);
    s.clock.advance(2000);
    assert.equal(firstCall.signal.reason, "DEADLINE_EXCEEDED");
    expectError(await providerPending, 504, "GEOCODE_TIMEOUT");
    assert.equal(s.writes.items.length, 2);

    const next = s.get("lat=1&lon=0");
    (await gates.at(2)).resolve();
    await s.submissions.at(1);
    assert.equal(s.calls.items.length, 1);
    s.plans.delete("1");
    upstream.resolve(Response.json({ display_name: "Late synthetic answer" }));
    await s.calls.at(1);
    assert.deepEqual(await next, { status: 200, body: { address }, retry: null });
    assert.equal(s.writes.items.length, 3);
  });

  await t.test("real HTTP disconnect during mock fetch holds upstream until late rejection is observed", async () => {
    const s = scenario();
    const upstream = s.hold(1);
    const controller = new AbortController();
    const disconnected = assert.rejects(s.get("lat=1&lon=0", customer, controller.signal), { name: "AbortError" });
    try {
      const call = await s.calls.at(0);
      const aborted = once(call.signal, "abort", { signal: AbortSignal.timeout(5000) });
      controller.abort();
      await Promise.all([disconnected, aborted]);
      assert.equal(call.signal.reason, "CANCELLED");
      assert.equal(s.writes.items.length, 0);
      s.clock.advance(1100);
      const next = s.get("lat=1&lon=0");
      await s.submissions.at(1);
      assert.equal(s.calls.items.length, 1);
      s.plans.delete("1");
      upstream.reject(new Error("PRIVATE_FIXTURE late rejection"));
      await s.calls.at(1);
      assert.deepEqual(await next, { status: 200, body: { address }, retry: null });
      assert.equal(s.writes.items.length, 1);
    } finally {
      controller.abort();
      upstream.resolve(Response.json({ display_name: address }));
      await disconnected;
    }
  });

  await t.test("shipment creation commits shipment/history/Outbox despite geocoding disabled, error or timeout", async () => {
    for (const mode of ["disabled", "error", "timeout"] as const) {
      const s = scenario();
      if (mode === "disabled") {
        s.setState("disabled");
        expectError(await s.get(), 503, "GEOCODE_UNAVAILABLE");
      } else if (mode === "error") {
        s.plans.set("0", () => { throw new Error("PRIVATE_FIXTURE upstream error"); });
        expectError(await s.get(), 502, "GEOCODE_PROVIDER_ERROR");
      } else {
        const response = s.hold(0);
        const pending = s.get();
        try {
          const call = await s.calls.at(0);
          s.clock.advance(3000);
          assert.equal(call.signal.reason, "UPSTREAM_TIMEOUT");
          expectError(await pending, 504, "GEOCODE_TIMEOUT");
        } finally { response.resolve(Response.json({ display_name: "Late synthetic result" })); }
      }

      const before = await h.counts();
      const upstreamCount = s.calls.items.length;
      const key = randomUUID();
      const body = shipmentBody();
      const created = await h.request("POST", "/api/v1/shipments", customer, body, key);
      assert.equal(created.status, 201);
      assert.deepEqual(created.body.pickup, body.pickup);
      assert.deepEqual(created.body.dropoff, body.dropoff);
      const stored = await h.state(created.body.id);
      assert.equal(stored.shipment.pickup_address, body.pickup.address);
      assert.equal(stored.shipment.dropoff_address, body.dropoff.address);
      await h.assertEvent(key, created.body, "SHIPMENT_CREATED", "shipment.created", null, "CREATED", {
        trackingCode: created.body.trackingCode, customerId: customer.id, status: "CREATED",
      });
      const replay = await h.request("POST", "/api/v1/shipments", customer, body, key);
      assert.deepEqual(replay, created);
      assert.deepEqual(await h.counts(), { shipments: before.shipments + 1, events: before.events + 1, outbox: before.outbox + 1 });
      assert.equal(s.calls.items.length, upstreamCount);
    }
  });

  await t.test("runtime factory shares cache/quota, shuts down its auth pool and leaves Core available", async st => {
    const observed = observeAuthPool(st);
    const clock = new ManualClock();
    const calls = new Trace<AbortSignal>();
    const late = deferred<Response>();
    const mockFetch: typeof fetch = async (input, init) => {
      assert.ok(input instanceof URL && init?.signal);
      assert.equal(input.origin, "https://geocoding.test.invalid");
      assert.equal(new Headers(init.headers).has("authorization"), false);
      calls.push(init.signal);
      return input.searchParams.get("lat") === "1" ? late.promise : Response.json({ display_name: address });
    };

    function mount(name: string, env: Record<string, string>) {
      const runtime = createGeocodingRuntime({ env, fetchRequest: mockFetch, clock, readSecret: h.readSecret });
      h.app.use("/runtime-" + name, runtime.router);
      h.onClose(runtime.close);
      return {
        runtime,
        async get(actor = customer, query = "lat=0&lon=0"): Promise<Reply> {
          const response = await fetch(h.base + "/runtime-" + name + endpoint + "?" + query, {
            headers: { Authorization: "Bearer " + actor.token },
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          return { status: response.status, body: await response.json(), retry: response.headers.get("retry-after") };
        },
      };
    }

    for (const [kind, env, status, code] of [
      ["off", {}, 503, "GEOCODE_UNAVAILABLE"],
      ["bad", { GEOCODING_PROVIDER: "nominatim" }, 500, "SERVER_CONFIG_ERROR"],
    ] as const) {
      const fixture = mount(kind, env);
      expectError(await fixture.get(), status, code);
      const shipment = await h.createShipment(customer);
      assert.equal(shipment.customerId, customer.id);
      await fixture.runtime.close();
    }
    assert.equal(calls.items.length, 0);

    const enabled = mount("on", {
      GEOCODING_PROVIDER: "nominatim",
      GEOCODING_PROVIDER_URL: "https://geocoding.test.invalid/reverse",
      GEOCODING_ALLOWED_ORIGINS: "https://geocoding.test.invalid",
      GEOCODING_USER_AGENT: "Core test",
      GEOCODING_LANGUAGE: "vi-VN",
    });
    h.onClose(async () => { late.resolve(Response.json({ display_name: address })); });
    expectError(await enabled.get(admin), 403, "FORBIDDEN");
    const dedicatedPool = await observed.queries.at(2);
    for (let i = 0; i < 4; i++) assert.deepEqual(await enabled.get(), { status: 200, body: { address }, retry: null });
    expectError(await enabled.get(), 429, "RATE_LIMITED", "10");
    assert.equal(calls.items.length, 1);

    clock.advance(1100);
    const pending = enabled.get(dispatcher, "lat=1&lon=0");
    try {
      const signal = await calls.at(1);
      const closing = enabled.runtime.close();
      assert.equal(enabled.runtime.close(), closing);
      assert.equal(signal.reason, "SHUTDOWN");
      expectError(await pending, 503, "GEOCODE_UNAVAILABLE");
      expectError(await enabled.get(dispatcher), 503, "GEOCODE_UNAVAILABLE");
      late.resolve(Response.json({ display_name: "Late synthetic answer" }));
      await closing;
      assert.equal(dedicatedPool.ended, true);
      assert.equal(dedicatedPool.totalCount, 0);
      assert.ok(observed.removals.items.includes(dedicatedPool));
      assert.equal(calls.items.length, 2);
      assert.equal((await h.request("GET", "/api/v1/shipments", customer)).status, 200);
    } finally {
      late.resolve(Response.json({ display_name: address }));
      await Promise.allSettled([pending, enabled.runtime.close()]);
    }
  });
});
