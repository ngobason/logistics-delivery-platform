import assert from "node:assert/strict";
import test from "node:test";
import { createGeocodingProvider, GeocodingProviderError } from "../src/geocoding-provider";

const origin = "https://geocoding.test.invalid";
const goodConfig = {
  GEOCODING_PROVIDER: "nominatim",
  GEOCODING_PROVIDER_URL: origin + "/reverse",
  GEOCODING_ALLOWED_ORIGINS: origin,
  GEOCODING_USER_AGENT: "Logistics Test/1.0",
};
const coordinates = { lat: "-21.12345678", lon: "0" };

function providerWith(fetchRequest: typeof fetch) {
  const configuration = createGeocodingProvider(goodConfig, fetchRequest);
  assert.ok(configuration.kind === "enabled");
  return configuration.provider;
}

function rejectsResponse(response: Response, code: string) {
  return assert.rejects(
    providerWith(async () => response).reverse(coordinates, new AbortController().signal),
    { code }
  );
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test("configuration defaults to disabled and valid configuration is lazy", () => {
  let calls = 0;
  const mockFetch: typeof fetch = async () => { calls++; return new Response(); };
  assert.deepEqual(createGeocodingProvider({}, mockFetch), { kind: "disabled" });
  assert.deepEqual(createGeocodingProvider({ GEOCODING_PROVIDER: "disabled" }, mockFetch), { kind: "disabled" });
  assert.equal(createGeocodingProvider(goodConfig, mockFetch).kind, "enabled");
  assert.equal(calls, 0);
});

test("rejects unsupported or incomplete configuration and unsafe URLs or header values", () => {
  const invalidConfigurations = [
    { GEOCODING_PROVIDER: "other" }, { GEOCODING_PROVIDER: "" },
    { GEOCODING_PROVIDER_URL: undefined }, { GEOCODING_ALLOWED_ORIGINS: undefined },
    { GEOCODING_USER_AGENT: undefined },
    { GEOCODING_PROVIDER_URL: "http://geocoding.test.invalid/reverse" },
    { GEOCODING_PROVIDER_URL: origin + "/search" }, { GEOCODING_PROVIDER_URL: origin + "/foo/../reverse" },
    { GEOCODING_PROVIDER_URL: "https:///reverse" },
    { GEOCODING_PROVIDER_URL: "https://[unclosed/reverse" },
    { GEOCODING_PROVIDER_URL: "https://demo@geocoding.test.invalid/reverse" },
    { GEOCODING_PROVIDER_URL: "https://@geocoding.test.invalid/reverse" },
    { GEOCODING_PROVIDER_URL: origin + "/reverse?x=1" }, { GEOCODING_PROVIDER_URL: origin + "/reverse?" },
    { GEOCODING_PROVIDER_URL: origin + "/reverse#fragment" }, { GEOCODING_PROVIDER_URL: origin + "/reverse#" },
    { GEOCODING_PROVIDER_URL: "https://geocoding.test.invalid.example/reverse" },
    { GEOCODING_PROVIDER_URL: origin + ":8443/reverse" },
    { GEOCODING_ALLOWED_ORIGINS: "https://*.test.invalid" },
    { GEOCODING_ALLOWED_ORIGINS: origin + "/reverse" },
    { GEOCODING_LANGUAGE: "vi, en" }, { GEOCODING_LANGUAGE: "vi\n" }, { GEOCODING_LANGUAGE: "a".repeat(36) },
    { GEOCODING_USER_AGENT: "Test\r\nAuthorization: synthetic" }, { GEOCODING_USER_AGENT: "x".repeat(257) },
  ];
  const mockFetch: typeof fetch = async () => assert.fail("Configuration must never fetch");
  for (const invalid of invalidConfigurations) {
    assert.throws(() => createGeocodingProvider({ ...goodConfig, ...invalid }, mockFetch), {
      code: "INVALID_CONFIGURATION",
      message: "INVALID_CONFIGURATION",
    });
  }
});

test("sends only approved headers and parameters and extracts a trimmed address", async () => {
  const controller = new AbortController();
  let calls = 0;
  const configuration = createGeocodingProvider({
    ...goodConfig,
    GEOCODING_LANGUAGE: "vi-VN",
    GEOCODING_ALLOWED_ORIGINS: "https://unused.test.invalid, " + origin,
  }, async (input, init) => {
    calls++;
    assert.ok(input instanceof URL);
    assert.equal(input.origin, origin);
    assert.equal(input.pathname, "/reverse");
    assert.deepEqual(Object.fromEntries(input.searchParams), { format: "jsonv2", ...coordinates, addressdetails: "0" });
    assert.equal(init?.signal, controller.signal);
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), {
      accept: "application/json", "accept-language": "vi-VN", "user-agent": "Logistics Test/1.0",
    });
    return Response.json({ display_name: "  Địa chỉ đề xuất  ", extra: "ignored" });
  });
  assert.ok(configuration.kind === "enabled");
  assert.deepEqual(await configuration.provider.reverse(coordinates, controller.signal),
    { kind: "found", address: "Địa chỉ đề xuất" });
  assert.equal(calls, 1);
});

test("validates canonical coordinates at the adapter boundary before fetching", async () => {
  let calls = 0;
  const provider = providerWith(async () => { calls++; return Response.json({ display_name: "Result" }); });
  for (const invalid of [
    { lat: "90.00000001", lon: "0" }, { lat: "0", lon: "-181" },
    { lat: "0.123456789", lon: "0" }, { lat: "-0", lon: "0" }, { lat: "0", lon: "1&other=2" },
  ]) {
    await assert.rejects(provider.reverse(invalid, new AbortController().signal), { code: "INVALID_COORDINATES" });
  }
  assert.equal(calls, 0);
});

test("recognizes only the Nominatim no-result signals", async () => {
  for (const response of [
    Response.json({ error: "Unable to geocode" }),
    Response.json({ error: { code: 404, message: "Unable to geocode" } }, { status: 404 }),
  ]) {
    const provider = providerWith(async () => response);
    assert.deepEqual(await provider.reverse(coordinates, new AbortController().signal), { kind: "not-found" });
  }
  await rejectsResponse(new Response("Missing endpoint", { status: 404 }), "UNEXPECTED_STATUS");
  await rejectsResponse(Response.json({ error: "Not Found" }, { status: 404 }), "UNEXPECTED_STATUS");
  await rejectsResponse(Response.json({ error: "Unable to geocode", display_name: "Conflict" }), "INVALID_RESPONSE");
});

test("validates content type, JSON, schema and address size at runtime", async () => {
  const jsonHeaders = { "content-type": "application/json" };
  for (const response of [
    new Response('{"display_name":"Result"}'), new Response(null, { headers: jsonHeaders }),
    new Response("{]", { headers: jsonHeaders }), new Response(new Uint8Array([0xff]), { headers: jsonHeaders }),
    Response.json(null), Response.json([]), Response.json({ display_name: 123 }),
    Response.json({ display_name: " \t " }), Response.json({ display_name: "x".repeat(1025) }),
  ]) {
    await rejectsResponse(response, "INVALID_RESPONSE");
  }
  const maxAddress = "x".repeat(1024);
  const provider = providerWith(async () => Response.json({ display_name: maxAddress }));
  assert.deepEqual(await provider.reverse(coordinates, new AbortController().signal), { kind: "found", address: maxAddress });
});

test("counts streamed bytes at the boundary and cancels an oversized reader regardless of Content-Length", async () => {
  const validBody = '{"display_name":"Result"}'.padEnd(32 * 1024);
  const encoder = new TextEncoder();
  const maxResponse = new Response(encoder.encode(validBody), { headers: { "content-type": "application/json" } });
  const provider = providerWith(async () => maxResponse);
  assert.deepEqual(await provider.reverse(coordinates, new AbortController().signal), { kind: "found", address: "Result" });

  for (const length of [undefined, "1"]) {
    let canceled = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(validBody));
        controller.enqueue(encoder.encode("é"));
      },
      cancel() { canceled++; },
    });
    const headers = new Headers({ "content-type": "application/json" });
    if (length !== undefined) headers.set("content-length", length);
    await rejectsResponse(new Response(stream, { headers }), "INVALID_RESPONSE");
    assert.equal(canceled, 1);
    assert.equal(stream.locked, false);
  }
});

test("converts HTTP 429 Retry-After seconds and uses a bounded fallback without retrying", async () => {
  for (const [header, retryAfterMs] of [
    ["12", 12000], ["0", 0], [undefined, 10000], ["-1", 10000], ["1.5", 10000],
    ["NaN", 10000], ["Infinity", 10000], ["99999999999999999999999", 10000], ["2147484", 10000],
    ["Wed, 01 Jan 2030 00:00:00 GMT", 10000],
  ] as const) {
    let calls = 0;
    let canceled = 0;
    const provider = providerWith(async () => {
      calls++;
      const body = new ReadableStream({ cancel() { canceled++; } });
      return new Response(body, { status: 429, headers: header === undefined ? {} : { "retry-after": header } });
    });
    assert.deepEqual(await provider.reverse(coordinates, new AbortController().signal), { kind: "throttled", retryAfterMs });
    assert.equal(calls, 1);
    assert.equal(canceled, 1);
  }
});

test("classifies provider HTTP, network and redirect failures without leaking or retrying", async () => {
  await rejectsResponse(new Response("Synthetic upstream failure", { status: 500 }), "UNEXPECTED_STATUS");
  await rejectsResponse(new Response(null, { status: 302, headers: { Location: "https://redirect.test.invalid/" } }), "REDIRECT");

  for (const [failure, code] of [
    [new Error("Synthetic sensitive URL and query"), "NETWORK_ERROR"],
    [new TypeError("Synthetic sensitive URL", { cause: new Error("unexpected redirect") }), "REDIRECT"],
  ] as const) {
    let calls = 0;
    const provider = providerWith(async () => { calls++; throw failure; });
    await assert.rejects(provider.reverse(coordinates, new AbortController().signal), (error: unknown) => {
      assert.ok(error instanceof GeocodingProviderError);
      assert.equal(error.code, code);
      assert.equal(error.message, code);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack ?? "", /Synthetic sensitive|unexpected redirect/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test("aborted signals prevent a fetch, cancel an in-flight fetch and discard a late response", async () => {
  let calls = 0;
  const provider = providerWith((_input, init) => new Promise<Response>((_resolve, reject) => {
    calls++;
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));

  const before = new AbortController();
  before.abort(new Error("Synthetic sensitive abort reason"));
  await assert.rejects(provider.reverse(coordinates, before.signal), { code: "ABORTED", message: "ABORTED" });
  assert.equal(calls, 0);

  const during = new AbortController();
  const pending = provider.reverse(coordinates, during.signal);
  during.abort(new Error("Synthetic sensitive abort reason"));
  await assert.rejects(pending, { code: "ABORTED", message: "ABORTED" });
  assert.equal(calls, 1);

  const late = new AbortController();
  let canceled = 0;
  const lateProvider = providerWith(async () => {
    late.abort();
    return new Response(new ReadableStream({ cancel() { canceled++; } }));
  });
  await assert.rejects(lateProvider.reverse(coordinates, late.signal), { code: "ABORTED" });
  assert.equal(canceled, 1);
});

test("abort cancels an in-flight body read and settles only after the reader cleanup", async () => {
  const controller = new AbortController();
  const readStarted = latch();
  const cancelStarted = latch();
  const cancelDone = latch();
  const stream = new ReadableStream<Uint8Array>({
    pull() { readStarted.release(); },
    cancel() { cancelStarted.release(); return cancelDone.wait; },
  }, { highWaterMark: 0 });
  const provider = providerWith(async () => new Response(stream, { headers: { "content-type": "application/json" } }));

  let settled = false;
  const pending = provider.reverse(coordinates, controller.signal).finally(() => { settled = true; });
  const rejected = assert.rejects(pending, { code: "ABORTED", message: "ABORTED" });
  await readStarted.wait;
  controller.abort(new Error("Synthetic sensitive body reason"));
  await cancelStarted.wait;
  assert.equal(settled, false);
  cancelDone.release();
  await rejected;
  assert.equal(stream.locked, false);
});
