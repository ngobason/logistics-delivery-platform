import assert from "node:assert/strict";
import test from "node:test";
import { mapGeocodingHttp } from "../src/geocoding-errors";
import { GeocodingProviderError } from "../src/geocoding-provider";
import { GeocodingServiceError } from "../src/geocoding-service";

const options = { now: 1000, writable: true };
const mapError = (error: unknown, config = options) => mapGeocodingHttp({ kind: "error", error }, config);

function assertFailure(response: ReturnType<typeof mapGeocodingHttp>, status: number, code: string, retry?: string) {
  assert.ok(response);
  assert.equal(response.status, status);
  assert.ok("code" in response.body);
  assert.equal(response.body.code, code);
  assert.deepEqual(Object.keys(response.body).sort(), ["code", "message"]);
  assert.ok(response.body.message);
  assert.deepEqual("headers" in response ? response.headers : undefined,
    retry === undefined ? undefined : { "Retry-After": retry });
}

test("maps found, not-found and the fixed request error envelope", () => {
  assert.deepEqual(mapGeocodingHttp({ kind: "result", result: { kind: "found", address: "Mock address" } }, options),
    { status: 200, body: { address: "Mock address" } });
  assertFailure(mapGeocodingHttp({ kind: "result", result: { kind: "not-found" } }, options), 404, "GEOCODE_NOT_FOUND");
  for (const [code, status] of [
    ["INVALID_REQUEST", 400], ["UNAUTHORIZED", 401], ["FORBIDDEN", 403],
    ["SERVER_CONFIG_ERROR", 500], ["DATABASE_UNAVAILABLE", 503],
  ] as const) {
    assertFailure(mapGeocodingHttp({ kind: "request-error", code }, options), status, code);
  }
});

test("maps rate limits, provider failures, invalid configuration and coordinate invariant errors", () => {
  assertFailure(mapError(new GeocodingServiceError("RATE_LIMITED", { retryAfterSeconds: 3 })), 429, "RATE_LIMITED", "3");
  for (const code of ["NETWORK_ERROR", "INVALID_RESPONSE", "UNEXPECTED_STATUS", "REDIRECT", "ABORTED"] as const) {
    assertFailure(mapError(new GeocodingProviderError(code)), 502, "GEOCODE_PROVIDER_ERROR");
    assertFailure(mapError(new GeocodingServiceError("GEOCODE_PROVIDER_ERROR", { providerCode: code })),
      502, "GEOCODE_PROVIDER_ERROR");
  }
  for (const [code, httpCode] of [
    ["INVALID_CONFIGURATION", "SERVER_CONFIG_ERROR"], ["INVALID_COORDINATES", "INTERNAL_ERROR"],
  ] as const) {
    assertFailure(mapError(new GeocodingProviderError(code)), 500, httpCode);
    assertFailure(mapError(new GeocodingServiceError("GEOCODE_PROVIDER_ERROR", { providerCode: code })), 500, httpCode);
  }
});

test("maps disabled, capacity and throttle with only a valid remaining Retry-After", () => {
  assertFailure(mapGeocodingHttp({ kind: "provider-disabled" }, options), 503, "GEOCODE_UNAVAILABLE");
  for (const reason of ["queue-full", "bucket-directory-full"] as const) {
    assertFailure(mapError(new GeocodingServiceError("GEOCODE_UNAVAILABLE", { reason, retryAfterSeconds: 5 })),
      503, "GEOCODE_UNAVAILABLE");
  }

  const throttle = { kind: "result", result: { kind: "throttled", retryAfterMs: 2501 } } as const;
  const cooldown = new GeocodingServiceError("GEOCODE_UNAVAILABLE", { reason: "provider-cooldown", cooldownUntil: 3501 });
  for (const [now, retry] of [[1000, "3"], [2500, "2"], [2501, "1"], [3500, "1"], [3501, undefined]] as const) {
    assertFailure(mapGeocodingHttp(throttle, { ...options, now, cooldownUntil: 3501 }), 503, "GEOCODE_UNAVAILABLE", retry);
    assertFailure(mapError(cooldown, { ...options, now }), 503, "GEOCODE_UNAVAILABLE", retry);
  }
  for (const invalid of [-1, NaN, Infinity, Number.MAX_VALUE]) {
    assertFailure(mapGeocodingHttp(throttle, { ...options, cooldownUntil: invalid }), 503, "GEOCODE_UNAVAILABLE");
    assertFailure(mapError(new GeocodingServiceError("RATE_LIMITED", { retryAfterSeconds: invalid })), 429, "RATE_LIMITED");
  }
  assertFailure(mapError(new GeocodingServiceError("RATE_LIMITED", { retryAfterSeconds: 0.5 })), 429, "RATE_LIMITED");
});

test("handles timeout, disconnect and shutdown without writing or exposing internal errors", () => {
  for (const code of ["DEADLINE_EXCEEDED", "UPSTREAM_TIMEOUT"] as const) {
    assertFailure(mapError(new GeocodingServiceError(code)), 504, "GEOCODE_TIMEOUT");
  }
  assert.equal(mapError(new GeocodingServiceError("CANCELLED")), undefined);
  assertFailure(mapError(new GeocodingServiceError("SHUTDOWN")), 503, "GEOCODE_UNAVAILABLE");
  assert.equal(mapError(new GeocodingServiceError("SHUTDOWN"), { ...options, writable: false }), undefined);
  assert.equal(mapGeocodingHttp({ kind: "result", result: { kind: "found", address: "Mock address" } },
    { ...options, writable: false }), undefined);
  const upstreamError = new Error("Synthetic sensitive provider URL, JWT, coordinates and address");
  const internal = mapError(upstreamError);
  assertFailure(internal, 500, "INTERNAL_ERROR");
  assert.doesNotMatch(JSON.stringify(internal), /Synthetic sensitive/);
});
