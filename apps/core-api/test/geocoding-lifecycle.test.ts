import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import jwt from "jsonwebtoken";
import { GeocodingAuthError } from "../src/geocoding-auth";
import { createGeocodingHandler } from "../src/geocoding";
import type { GeocodingClock, GeocodingRequestContext } from "../src/geocoding-lifecycle";

const secret = "geocoding-http-test-signing-key";
const token = jwt.sign({ role: "ADMIN" }, secret, { subject: "5dac8a78-a8e4-4ef6-ac39-978a8f0d7b9d" });
const url = "/api/v1/geocode/reverse?lat=0&lon=0";

function request(originalUrl = url, authorization: string | null = "Bearer " + token) {
  return {
    originalUrl,
    header: (name: string) => name === "Authorization" ? authorization ?? undefined : undefined,
  };
}

class FakeClock implements GeocodingClock {
  time = 100;
  readonly timers = new Map<object, { at: number; callback: () => void }>();

  now() { return this.time; }

  schedule(delayMs: number, callback: () => void) {
    const key = {};
    this.timers.set(key, { at: this.time + delayMs, callback });
    return () => { this.timers.delete(key); };
  }

  advance(ms: number) {
    this.time += ms;
    for (const [key, timer] of this.timers) {
      if (timer.at <= this.time) {
        this.timers.delete(key);
        timer.callback();
      }
    }
  }
}

class FakeResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  headersSent = false;
  readonly headers = new Map<string, string>();
  readonly replies: { status: number; code: string; message: string }[] = [];

  set(name: string, value: string) { this.headers.set(name, value); }

  status(status: number) {
    return {
      json: (body: { code: string; message: string }) => {
        this.replies.push({ status, ...body });
        this.writableEnded = true;
        this.headersSent = true;
        this.emit("close");
      },
    };
  }

  disconnect() {
    this.destroyed = true;
    this.emit("close");
  }
}

function pendingActor() {
  let resolve!: (actor: { role: string }) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<{ role: string }>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function assertCleanup(res: FakeResponse, clock: FakeClock) {
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(clock.timers.size, 0);
  assert.equal(res.listenerCount("close"), 0);
}

test("starts the deadline before actor lookup and completion cleans up without canceling normally", async () => {
  const clock = new FakeClock();
  const res = new FakeResponse();
  let context!: GeocodingRequestContext;
  const handler = createGeocodingHandler(async (_id, current) => {
    context = current;
    assert.equal(context.deadlineAt, 5100);
    assert.equal(clock.timers.size, 1);
    assert.equal(res.listenerCount("close"), 1);
    clock.advance(4999);
    return { role: "CUSTOMER" };
  }, clock, () => secret);

  await handler(request(), res);
  assert.equal(context.deadlineAt, 5100);
  assert.equal(context.signal.aborted, false);
  assert.deepEqual(res.replies, [{ status: 503, code: "GEOCODE_UNAVAILABLE", message: "Geocoding is unavailable" }]);
  assertCleanup(res, clock);
  clock.advance(100);
  assert.equal(res.replies.length, 1);
});

test("deadline replies during auth, late results do not proceed, and HTTP finishes exactly once", async () => {
  const clock = new FakeClock();
  const res = new FakeResponse();
  const actor = pendingActor();
  let context!: GeocodingRequestContext;
  const handler = createGeocodingHandler((_id, current) => {
    context = current;
    return actor.promise;
  }, clock, () => secret);
  let queryReads = 0;
  const auth = request();
  const pending = handler({
    header: auth.header,
    get originalUrl() { queryReads++; return url; },
  }, res);
  clock.advance(5000);
  assert.equal(context.signal.reason, "timeout");
  assert.deepEqual(res.replies, [{ status: 504, code: "GEOCODE_TIMEOUT", message: "Geocoding request timed out" }]);
  assertCleanup(res, clock);
  actor.resolve({ role: "DISPATCHER" });
  await pending;
  assert.equal(queryReads, 0);
  assert.equal(res.replies.length, 1);
});

test("checks the original deadline after authentication even if the timer has not run", async () => {
  const clock = new FakeClock();
  const res = new FakeResponse();
  const handler = createGeocodingHandler(async () => {
    clock.time += 5001; // time elapsed without dispatching the timer callback
    return { role: "CUSTOMER" };
  }, clock, () => secret);
  await handler(request(), res);
  assert.equal(res.replies.length, 1);
  assert.equal(res.replies[0].code, "GEOCODE_TIMEOUT");
  assertCleanup(res, clock);
});

test("disconnect during auth cancels without a response and safely observes a late rejection", async () => {
  const clock = new FakeClock();
  const res = new FakeResponse();
  const actor = pendingActor();
  let context!: GeocodingRequestContext;
  const handler = createGeocodingHandler((_id, current) => {
    context = current;
    return actor.promise;
  }, clock, () => secret);
  const pending = handler(request(), res);
  res.disconnect();
  assert.equal(context.signal.reason, "disconnect");
  assertCleanup(res, clock);
  actor.reject(new Error("synthetic late database failure"));
  await pending;
  clock.advance(10000);
  assert.deepEqual(res.replies, []);
});

test("a late rejection after timeout preserves the original, sanitized 504", async () => {
  const clock = new FakeClock();
  const res = new FakeResponse();
  const actor = pendingActor();
  const handler = createGeocodingHandler(() => actor.promise, clock, () => secret);
  const pending = handler(request(), res);
  clock.advance(5000);
  actor.reject(new Error("synthetic late database failure"));
  await pending;
  assert.deepEqual(res.replies, [{ status: 504, code: "GEOCODE_TIMEOUT", message: "Geocoding request timed out" }]);
  assertCleanup(res, clock);
});

test("keeps RBAC, query validation, and the sanitized error envelope", async () => {
  for (const item of [
    { role: "DRIVER", status: 403, code: "FORBIDDEN" },
    { role: "ADMIN", status: 403, code: "FORBIDDEN" },
    { role: "CUSTOMER", query: "/api/v1/geocode/reverse?lat=0&lat=1", status: 400, code: "INVALID_REQUEST" },
    { role: "DISPATCHER", status: 503, code: "GEOCODE_UNAVAILABLE" },
    { role: null, status: 401, code: "UNAUTHORIZED" },
    { role: null, noToken: true, status: 401, code: "UNAUTHORIZED" },
    { role: null, failure: new GeocodingAuthError(503, "DATABASE_UNAVAILABLE", "Database unavailable"),
      status: 503, code: "DATABASE_UNAVAILABLE" },
    { role: null, failure: new Error("sensitive synthetic database failure"), status: 500, code: "INTERNAL_ERROR" },
  ]) {
    const clock = new FakeClock();
    const res = new FakeResponse();
    const handler = createGeocodingHandler(async () => {
      if (item.failure) throw item.failure;
      return item.role ? { role: item.role } : null;
    }, clock, () => secret);

    await handler(request(item.query, item.noToken ? null : undefined), res);
    assert.equal(res.replies.length, 1);
    assert.equal(res.replies[0].status, item.status);
    assert.equal(res.replies[0].code, item.code);
    assert.doesNotMatch(res.replies[0].message, /sensitive synthetic/);
    assertCleanup(res, clock);
  }
});
