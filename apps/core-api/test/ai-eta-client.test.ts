import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAiEtaClient, type AiEtaClock, type AiEtaObservation, type AiEtaResult } from "../src/ai-eta-client";
import { effectiveAiEtaMode, readAiEtaConfig } from "../src/ai-eta-config";

const env = { AI_ETA_ENABLED: "true", AI_ETA_URL: "http://127.0.0.1:8000/", AI_ETA_TIMEZONE: "Asia/Ho_Chi_Minh" };
const enabled = readAiEtaConfig(env);
const observation: AiEtaObservation = { distance_metres: 2500, speed_kmh: 30, hour_of_day: 14, day_of_week: 3 };
const modelVersion = "v2-mae/hgb-b-mae";

class ManualClock implements AiEtaClock {
  private time = 0;
  private timers = new Map<() => void, number>();

  now() { return this.time; }
  schedule(delayMs: number, callback: () => void) {
    this.timers.set(callback, this.time + delayMs);
    return () => { this.timers.delete(callback); };
  }
  advance(ms: number, runTimers = true) {
    this.time += ms;
    if (runTimers) {
      for (const [callback, when] of [...this.timers]) {
        if (when <= this.time && this.timers.delete(callback)) callback();
      }
    }
  }
  get count() { return this.timers.size; }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((success, failure) => { resolve = success; reject = failure; });
  return { promise, resolve, reject };
}

function predictions(durations: number[]) {
  return { model_version: modelVersion, predictions: durations.map(remaining_seconds => ({ remaining_seconds })) };
}

function jsonResponse(durations = [575.292617939218]) {
  return Response.json(predictions(durations));
}

function expectUnavailable(result: AiEtaResult, reason: string, elapsedMs = 0) {
  assert.deepEqual(result, { kind: "unavailable", reason, elapsedMs });
}

test("configuration defaults to disabled and validates enabled defaults, named zones and trusted origins", () => {
  assert.deepEqual(readAiEtaConfig({}), { kind: "disabled" });
  assert.deepEqual(enabled, { kind: "enabled", mode: "shadow", origin: "http://127.0.0.1:8000", timezone: "Asia/Ho_Chi_Minh",
    timeoutMs: 50, maxInFlight: 1 });
  assert.deepEqual(readAiEtaConfig({ ...env, AI_ETA_URL: "https://[::1]:8443", AI_ETA_TIMEZONE: "Europe/Lisbon",
    AI_ETA_TIMEOUT_MS: "1000", AI_ETA_MAX_IN_FLIGHT: "16" }), {
    kind: "enabled", mode: "shadow", origin: "https://[::1]:8443", timezone: "Europe/Lisbon", timeoutMs: 1000, maxInFlight: 16,
  });
  assert.deepEqual(readAiEtaConfig({ ...env, AI_ETA_ENABLED: "false", AI_ETA_URL: "invalid" }), { kind: "disabled" });
});

test("explicit modes win; legacy enablement remains shadow and invalid active config safely selects rule", () => {
  for (const flag of [undefined, "true", "false", "INVALID"]) {
    assert.deepEqual(readAiEtaConfig({ AI_ETA_MODE: "rule", AI_ETA_ENABLED: flag, AI_ETA_URL: "invalid" }), { kind: "disabled" });
    for (const mode of ["shadow", "ai-first"] as const) {
      const config = readAiEtaConfig({ ...env, AI_ETA_ENABLED: flag, AI_ETA_MODE: mode });
      assert.equal(effectiveAiEtaMode(config), mode);
      assert.equal(config.kind, "enabled");
    }
  }
  assert.equal(effectiveAiEtaMode(enabled), "shadow");
  assert.equal(effectiveAiEtaMode(readAiEtaConfig({})), "rule");
  for (const mode of ["", "AI-FIRST", " ai-first", "true", "invalid-sensitive-value"]) {
    const config = readAiEtaConfig({ ...env, AI_ETA_MODE: mode });
    assert.deepEqual(config, { kind: "invalid", field: "AI_ETA_MODE" });
    assert.equal(effectiveAiEtaMode(config), "rule");
  }
  for (const field of ["AI_ETA_URL", "AI_ETA_TIMEZONE"] as const) {
    const config = readAiEtaConfig({ ...env, AI_ETA_MODE: "ai-first", [field]: undefined });
    assert.deepEqual(config, { kind: "invalid", field });
    assert.equal(effectiveAiEtaMode(config), "rule");
  }
});

test("configuration rejects unexpected values and reports just the field name", () => {
  const invalid = {
    AI_ETA_ENABLED: ["", "1", "TRUE", " true"],
    AI_ETA_URL: [undefined, "javascript:bad", "ftp://example.test", "//example.test", "http://a:99999", "http://a:",
      "http://user:secret@example.test", "http://@example.test", "http://example.test/predict", "http://example.test/.",
      "http://example.test//", "http://example.test?", "http://example.test/#", "http://example.test?q=a", "http://example.test\\",
      "http://example.test\n", "http://%65xample.test", "https:///example.test", "https://"],
    AI_ETA_TIMEZONE: [undefined, "", "+07:00", "Mars/NotAZone", "Asia/Ho_Chi_Minh ", "\nUTC"],
    AI_ETA_TIMEOUT_MS: ["", "0", "-1", "1.5", "1e2", "1001", " 50", "50\n"],
    AI_ETA_MAX_IN_FLIGHT: ["0", "-1", "17", "01", "1.0", "Infinity"],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) assert.deepEqual(readAiEtaConfig({ ...env, [field]: value }), { kind: "invalid", field });
  }
});

test("disabled and invalid config cause zero HTTP calls", async t => {
  const clock = new ManualClock();
  const fetchRequest = t.mock.fn<typeof fetch>(async () => jsonResponse());
  const disabled = createAiEtaClient(readAiEtaConfig({}), { fetchRequest, clock });
  const invalid = createAiEtaClient(readAiEtaConfig({ AI_ETA_ENABLED: "true" }), { fetchRequest, clock });
  expectUnavailable(await disabled.predict([observation]), "disabled");
  expectUnavailable(await invalid.predict([observation]), "invalid_configuration");
  assert.equal(fetchRequest.mock.callCount(), 0);
  assert.equal(clock.count, 0);
});

test("single prediction uses the fixed endpoint, order, and only the permitted fields", async t => {
  const clock = new ManualClock();
  const fetchRequest = t.mock.fn<typeof fetch>(async (url, options) => {
    assert.equal(String(url), "http://127.0.0.1:8000/predict");
    assert.deepEqual(options?.headers, { "Content-Type": "application/json", Accept: "application/json" });
    assert.equal(options?.method, "POST");
    assert.equal(options?.credentials, "omit");
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.body, JSON.stringify({ observations: [observation] }));
    clock.advance(9);
    return jsonResponse();
  });
  const client = createAiEtaClient(enabled, { fetchRequest, clock });
  const enriched = { ...observation, shipmentId: "private", driverId: "private", latitude: 1, account: "private" };
  assert.deepEqual(await client.predict([enriched]), { kind: "ok", durationsSeconds: [575.292617939218], elapsedMs: 9 });
  assert.equal(fetchRequest.mock.callCount(), 1);
  assert.equal(clock.count, 0);
});

test("100 observations are sent in one request and results retain batch order", async t => {
  const input = Array.from({ length: 100 }, (_, index) => ({ distance_metres: index === 99 ? 20_015_114.442035925 : index,
    speed_kmh: index === 99 ? 120 : 5, hour_of_day: index % 24, day_of_week: index % 7 }));
  const durations = input.map(({ hour_of_day, day_of_week }) => hour_of_day * 1000 + day_of_week + 0.125);
  const fetchRequest = t.mock.fn<typeof fetch>(async (_url, init) => {
    assert.equal(init?.body, JSON.stringify({ observations: input }));
    return jsonResponse(durations);
  });
  const client = createAiEtaClient(enabled, { fetchRequest, clock: new ManualClock() });
  assert.deepEqual(await client.predict(input), { kind: "ok", durationsSeconds: durations, elapsedMs: 0 });
  assert.equal(fetchRequest.mock.callCount(), 1);
});

test("invalid sizes and invalid features reject the entire request before HTTP", async t => {
  const fetchRequest = t.mock.fn<typeof fetch>(async () => jsonResponse());
  const client = createAiEtaClient(enabled, { fetchRequest, clock: new ManualClock() });
  for (const rows of [[], Array(101).fill(observation)]) expectUnavailable(await client.predict(rows), "invalid_input");
  const invalid = [{ distance_metres: -1 }, { distance_metres: 20_015_115 }, { distance_metres: NaN },
    { distance_metres: true }, { distance_metres: "1" }, { speed_kmh: Infinity }, { speed_kmh: 4.999 },
    { speed_kmh: 120.001 }, { hour_of_day: 24 }, { hour_of_day: 2.5 }, { day_of_week: -1 }, { day_of_week: 7 },
    { day_of_week: undefined }];
  for (const values of invalid) {
    const candidate = { ...observation, ...values } as AiEtaObservation;
    expectUnavailable(await client.predict([observation, candidate]), "invalid_input");
  }
  assert.equal(fetchRequest.mock.callCount(), 0);
});

test("JSON content type, schema, exact version and exact prediction count are required", async () => {
  const invalid = [new Response(JSON.stringify(predictions([1]))),
    new Response('{"predictions":', { headers: { "Content-Type": "application/json" } }),
    Response.json({ ...predictions([1]), model_version: "unknown" }), Response.json(predictions([])),
    Response.json(predictions([1, 2])), Response.json({ model_version: modelVersion, predictions: {} }),
    Response.json({ model_version: modelVersion, predictions: [{ remaining_seconds: 1, extra: true }] }),
    Response.json({ ...predictions([1]), extra: true }), Response.json({ model_version: modelVersion, predictions: ["10"] }),
    Response.json({ model_version: modelVersion, predictions: [{ remaining_seconds: "1" }] })];
  for (const response of invalid) {
    const client = createAiEtaClient(enabled, { fetchRequest: async () => response, clock: new ManualClock() });
    expectUnavailable(await client.predict([observation]), "invalid_response");
  }
});

test("negative, non-finite and unsafe durations invalidate the entire response", async () => {
  for (const invalid of ["-1", "1e400", "null", "9007199254741", "8640000000001"]) {
    const body = `{"model_version":"${modelVersion}","predictions":[{"remaining_seconds":1},{"remaining_seconds":${invalid}}]}`;
    const client = createAiEtaClient(enabled, { clock: new ManualClock(),
      fetchRequest: async () => new Response(body, { headers: { "Content-Type": "application/json; charset=utf-8" } }) });
    expectUnavailable(await client.predict([observation, observation]), "invalid_response");
  }
});

test("non-200 and busy responses cancel their bodies without reading details or retrying", async t => {
  const clock = new ManualClock();
  let cancelled = 0;
  const response = (status: number) => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"code":"INFERENCE_BUSY","private":"do not expose"}')); },
    cancel() { cancelled++; },
  }), { status, headers: { "Content-Type": "application/json" } });
  const replies = [response(503), response(500), response(201)];
  const fetchRequest = t.mock.fn<typeof fetch>(async () => replies.shift()!);
  const client = createAiEtaClient(enabled, { fetchRequest, clock });
  for (const reason of ["service_unavailable", "http_error", "http_error"]) {
    expectUnavailable(await client.predict([observation]), reason);
  }
  assert.equal(fetchRequest.mock.callCount(), 3);
  assert.equal(cancelled, 3);
});

test("redirect responses are rejected rather than followed", async t => {
  const fetchRequest = t.mock.fn<typeof fetch>(async (_url, init) => {
    assert.equal(init?.redirect, "manual");
    return Response.redirect("http://elsewhere.example/predict", 307);
  });
  const client = createAiEtaClient(enabled, { fetchRequest, clock: new ManualClock() });
  expectUnavailable(await client.predict([observation]), "redirect");
  assert.equal(fetchRequest.mock.callCount(), 1);
});

test("network failures are sanitized, never retried, and free the slot", async t => {
  let calls = 0;
  const fetchRequest = t.mock.fn<typeof fetch>(async () => {
    if (++calls === 1) throw new Error("private URL or credentials");
    return jsonResponse([0]);
  });
  const clock = new ManualClock();
  const client = createAiEtaClient(enabled, { fetchRequest, clock });
  expectUnavailable(await client.predict([observation]), "network_error");
  assert.equal(fetchRequest.mock.callCount(), 1);
  assert.deepEqual(await client.predict([observation]), { kind: "ok", durationsSeconds: [0], elapsedMs: 0 });
  assert.equal(clock.count, 0);
});

test("deadline before headers returns promptly and retains the slot until a late response is cancelled", async t => {
  const clock = new ManualClock();
  const headers = deferred<Response>();
  const cleanup = deferred<void>();
  let cancels = 0;
  let requestSignal: AbortSignal | null | undefined;
  const fetchRequest = t.mock.fn<typeof fetch>((_url, init) => {
    requestSignal = init?.signal;
    return headers.promise;
  });
  const client = createAiEtaClient(enabled, { fetchRequest, clock });
  const pending = client.predict([observation]);
  clock.advance(50);
  expectUnavailable(await pending, "timeout", 50);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(clock.count, 0);
  expectUnavailable(await client.predict([observation]), "saturated");
  headers.resolve(new Response(new ReadableStream({ cancel() { cancels++; return cleanup.promise; } })));
  await nextTurn();
  expectUnavailable(await client.predict([observation]), "saturated");
  assert.equal(cancels, 1);
  assert.equal(fetchRequest.mock.callCount(), 1);
  cleanup.resolve();
  await nextTurn();
  fetchRequest.mock.mockImplementation(async () => jsonResponse([5]));
  assert.equal((await client.predict([observation])).kind, "ok");
});

test("deadline during body consumption cancels the reader once and retains the slot through cleanup", async t => {
  const clock = new ManualClock();
  const cleanup = deferred<void>();
  const cancel = t.mock.fn(() => cleanup.promise);
  const streamed = new ReadableStream<Uint8Array>({ cancel });
  const fetchRequest = t.mock.fn<typeof fetch>(async () => new Response(streamed, { headers: { "Content-Type": "application/json" } }));
  const client = createAiEtaClient(enabled, { fetchRequest, clock });
  const pending = client.predict([observation]);
  await nextTurn();
  assert.equal(streamed.locked, true);
  clock.advance(50);
  expectUnavailable(await pending, "timeout", 50);
  await nextTurn();
  expectUnavailable(await client.predict([observation]), "saturated");
  assert.equal(cancel.mock.callCount(), 1);
  cleanup.resolve();
  await nextTurn();
  assert.equal(streamed.locked, false);
  client.close();
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(clock.count, 0);
});

test("monotonic deadline is checked even if the response beats a delayed timer callback", async () => {
  const clock = new ManualClock();
  const client = createAiEtaClient(enabled, { clock, fetchRequest: async () => {
    clock.advance(51, false);
    return jsonResponse();
  } });
  expectUnavailable(await client.predict([observation]), "timeout", 51);
  assert.equal(clock.count, 0);
});

test("decoded body limit does not trust misleading or missing Content-Length", async t => {
  const clock = new ManualClock();
  for (const contentLength of [undefined, "1"]) {
    const cancel = t.mock.fn();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10 * 1024));
        controller.enqueue(new Uint8Array(7 * 1024));
      },
      cancel,
    });
    const headers = new Headers({ "Content-Type": "application/json" });
    if (contentLength) headers.set("Content-Length", contentLength);
    const client = createAiEtaClient(enabled, { fetchRequest: async () => new Response(stream, { headers }), clock });
    expectUnavailable(await client.predict([observation]), "response_too_large");
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(stream.locked, false);
  }
  const client = createAiEtaClient(enabled, { clock, fetchRequest: async () => new Response(JSON.stringify(predictions([1])), {
    headers: { "Content-Type": "application/json", "Content-Length": "20000" },
  }) });
  assert.equal((await client.predict([observation])).kind, "ok");
});

test("caller cancellation is prompt, removes the deadline, and observes a late transport rejection", async t => {
  const clock = new ManualClock();
  const headers = deferred<Response>();
  const caller = new AbortController();
  const remove = t.mock.method(caller.signal, "removeEventListener");
  const client = createAiEtaClient(enabled, { fetchRequest: () => headers.promise, clock });
  const pending = client.predict([observation], caller.signal);
  clock.advance(3);
  caller.abort({ secret: "private" });
  expectUnavailable(await pending, "cancelled", 3);
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(clock.count, 0);
  expectUnavailable(await client.predict([observation], caller.signal), "cancelled");
  expectUnavailable(await client.predict([observation]), "saturated");
  headers.reject(new Error("late transport rejection with private data"));
  await nextTurn();
});

test("concurrent requests saturate immediately and the slot recovers after success", async t => {
  const clock = new ManualClock();
  const headers = deferred<Response>();
  const fetchRequest = t.mock.fn<typeof fetch>(() => headers.promise);
  const client = createAiEtaClient(enabled, { fetchRequest, clock });
  const first = client.predict([observation]);
  expectUnavailable(await client.predict([observation]), "saturated");
  assert.equal(fetchRequest.mock.callCount(), 1);
  headers.resolve(jsonResponse([10]));
  assert.equal((await first).kind, "ok");
  fetchRequest.mock.mockImplementation(async () => jsonResponse([20]));
  assert.deepEqual(await client.predict([observation]), { kind: "ok", durationsSeconds: [20], elapsedMs: 0 });
  assert.equal(clock.count, 0);
});

test("close aborts every active operation, accepts no new work, and is idempotent", async t => {
  const clock = new ManualClock();
  const signals: AbortSignal[] = [];
  const aborted = t.mock.fn();
  const fetchRequest = t.mock.fn<typeof fetch>((_url, init) => {
    const signal = init!.signal!;
    signals.push(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => {
      aborted();
      reject(new Error("transport stopped"));
    }, { once: true }));
  });
  const client = createAiEtaClient(readAiEtaConfig({ ...env, AI_ETA_MAX_IN_FLIGHT: "2" }), { fetchRequest, clock });
  const first = client.predict([observation]);
  const second = client.predict([observation]);
  expectUnavailable(await client.predict([observation]), "saturated");
  client.close();
  client.close();
  for (const result of await Promise.all([first, second])) expectUnavailable(result, "closed");
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(aborted.mock.callCount(), 2);
  assert.equal(clock.count, 0);
  expectUnavailable(await client.predict([observation]), "closed");
  assert.equal(fetchRequest.mock.callCount(), 2);
});
