import { GeocodingProviderError, type ProviderResult } from "./geocoding-provider";
import { GeocodingServiceError } from "./geocoding-service";

type RequestErrorCode = "INVALID_REQUEST" | "UNAUTHORIZED" | "FORBIDDEN" | "SERVER_CONFIG_ERROR" | "DATABASE_UNAVAILABLE";
type Outcome =
  | { kind: "result"; result: ProviderResult }
  | { kind: "request-error"; code: RequestErrorCode }
  | { kind: "provider-disabled" }
  | { kind: "error"; error: unknown };

type HttpOptions = { now: number; writable: boolean; cooldownUntil?: number };

const requestErrors = {
  INVALID_REQUEST: [400, "Invalid lat or lon parameters"],
  UNAUTHORIZED: [401, "Authentication required"],
  FORBIDDEN: [403, "Insufficient permissions"],
  SERVER_CONFIG_ERROR: [500, "Geocoding server configuration is invalid"],
  DATABASE_UNAVAILABLE: [503, "Database unavailable"],
} as const;

function failure(status: number, code: string, message: string, retryAfterSeconds?: number) {
  const body = { code, message };
  if (retryAfterSeconds !== undefined && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return { status, body, headers: { "Retry-After": String(retryAfterSeconds) } };
  }
  return { status, body };
}

function remainingCooldown(now: number, until?: number): number | undefined {
  if (!Number.isFinite(now) || now < 0 || until === undefined ||
      !Number.isFinite(until) || until > Number.MAX_SAFE_INTEGER || until <= now) return undefined;
  return Math.ceil((until - now) / 1000);
}

function unavailable(retryAfterSeconds?: number) {
  return failure(503, "GEOCODE_UNAVAILABLE", "Geocoding is unavailable", retryAfterSeconds);
}

function internalError() {
  return failure(500, "INTERNAL_ERROR", "Could not process geocoding request");
}

function providerError(code?: GeocodingProviderError["code"]) {
  if (code === "INVALID_CONFIGURATION") {
    return failure(500, "SERVER_CONFIG_ERROR", "Geocoding server configuration is invalid");
  }
  if (code === "INVALID_COORDINATES") return internalError();
  return failure(502, "GEOCODE_PROVIDER_ERROR", "Geocoding provider returned an error");
}

// Returns a response description only. The HTTP lifecycle remains the sole writer.
export function mapGeocodingHttp(outcome: Outcome, options: HttpOptions) {
  if (!options.writable) return undefined;

  if (outcome.kind === "provider-disabled") return unavailable();
  if (outcome.kind === "request-error") {
    const [status, message] = requestErrors[outcome.code];
    return failure(status, outcome.code, message);
  }
  if (outcome.kind === "result") {
    const { result } = outcome;
    if (result.kind === "found") return { status: 200, body: { address: result.address } };
    if (result.kind === "not-found") return failure(404, "GEOCODE_NOT_FOUND", "No address found");
    return unavailable(remainingCooldown(options.now, options.cooldownUntil));
  }

  const { error } = outcome;
  if (error instanceof GeocodingProviderError) return providerError(error.code);
  if (!(error instanceof GeocodingServiceError)) return internalError();

  switch (error.code) {
    case "CANCELLED":
      return undefined;
    case "SHUTDOWN":
      return unavailable();
    case "DEADLINE_EXCEEDED":
    case "UPSTREAM_TIMEOUT":
      return failure(504, "GEOCODE_TIMEOUT", "Geocoding request timed out");
    case "RATE_LIMITED":
      return failure(429, "RATE_LIMITED", "Geocoding rate limit exceeded", error.details.retryAfterSeconds);
    case "GEOCODE_UNAVAILABLE":
      return unavailable(error.details.reason === "provider-cooldown"
        ? remainingCooldown(options.now, error.details.cooldownUntil)
        : undefined);
    case "GEOCODE_PROVIDER_ERROR":
      return providerError(error.details.providerCode);
  }
}
