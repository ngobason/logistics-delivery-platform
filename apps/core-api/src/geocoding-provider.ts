export type Coordinates = { lat: string; lon: string };

export type ProviderResult =
  | { kind: "found"; address: string }
  | { kind: "not-found" }
  | { kind: "throttled"; retryAfterMs: number };

export interface GeocodingProvider {
  readonly id: string;
  reverse(coordinates: Coordinates, signal: AbortSignal): Promise<ProviderResult>;
}

type ProviderErrorCode =
  | "INVALID_CONFIGURATION"
  | "INVALID_COORDINATES"
  | "NETWORK_ERROR"
  | "INVALID_RESPONSE"
  | "UNEXPECTED_STATUS"
  | "REDIRECT"
  | "ABORTED";

export class GeocodingProviderError extends Error {
  constructor(public readonly code: ProviderErrorCode) {
    super(code);
  }
}

type ProviderConfiguration =
  | { kind: "disabled" }
  | { kind: "enabled"; provider: GeocodingProvider };

const MAX_BODY_BYTES = 32 * 1024;
const MAX_ADDRESS_LENGTH = 1024;
const DEFAULT_RETRY_AFTER_MS = 10_000;

function readHttpsUrl(value: string | undefined, requiredPath: string): URL {
  if (!value || value.length > 2048 || !/^https:\/\//i.test(value) || /[\s\\?#*\x00-\x1f\x7f]/.test(value)) {
    throw new GeocodingProviderError("INVALID_CONFIGURATION");
  }

  const target = value.slice("https://".length);
  const pathIndex = target.indexOf("/");
  const authority = pathIndex === -1 ? target : target.slice(0, pathIndex);
  const rawPath = pathIndex === -1 ? "/" : target.slice(pathIndex);
  if (!authority || /[@%]/.test(authority) || rawPath !== requiredPath) {
    throw new GeocodingProviderError("INVALID_CONFIGURATION");
  }

  try {
    return new URL(value);
  } catch {
    throw new GeocodingProviderError("INVALID_CONFIGURATION");
  }
}

function isCanonicalCoordinate(value: string, limit: number): boolean {
  if (typeof value !== "string") return false;
  const match = /^-?(?:0|[1-9][0-9]{0,2})(?:\.[0-9]{0,7}[1-9])?$/.exec(value);
  return match?.[0] === value && value !== "-0" && Math.abs(Number(value)) <= limit;
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new GeocodingProviderError("ABORTED");
}

function isJson(response: Response): boolean {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  return !!mediaType && (mediaType === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(mediaType));
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body || response.body.locked || !isJson(response)) throw new GeocodingProviderError("INVALID_RESPONSE");

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pendingCancel: Promise<void> | undefined;
  const cancel = () => (pendingCancel ??= reader.cancel().catch(() => undefined));
  const onAbort = () => { void cancel(); };
  let complete = false;
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    checkAborted(signal);
    let totalBytes = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      checkAborted(signal);
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) throw new GeocodingProviderError("INVALID_RESPONSE");
      text += decoder.decode(value, { stream: true });
    }

    complete = true;
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    checkAborted(signal);
    throw new GeocodingProviderError("INVALID_RESPONSE");
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!complete) await cancel();
    reader.releaseLock();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyJson(status: number, payload: unknown): ProviderResult {
  if (isRecord(payload)) {
    const error = payload.error;
    if (payload.display_name === undefined && (error === "Unable to geocode" ||
        (isRecord(error) && error.code === 404 && error.message === "Unable to geocode"))) {
      return { kind: "not-found" };
    }
    if (status === 200 && error === undefined && typeof payload.display_name === "string") {
      const address = payload.display_name.trim();
      if (address && address.length <= MAX_ADDRESS_LENGTH) return { kind: "found", address };
    }
  }

  throw new GeocodingProviderError(status === 404 ? "UNEXPECTED_STATUS" : "INVALID_RESPONSE");
}

function readRetryAfter(value: string | null): number {
  if (value === null || !/^[0-9]+$/.test(value)) return DEFAULT_RETRY_AFTER_MS;
  const delay = Number(value) * 1000;
  // Keep the result within the platform's timer interval range.
  return Number.isSafeInteger(delay) && delay <= 2_147_483_647 ? delay : DEFAULT_RETRY_AFTER_MS;
}

function createNominatimProvider(
  endpoint: URL, language: string, userAgent: string, fetchRequest: typeof fetch,
): GeocodingProvider {
  return {
    id: "nominatim",
    async reverse(coordinates, signal) {
      checkAborted(signal);
      if (!isCanonicalCoordinate(coordinates.lat, 90) || !isCanonicalCoordinate(coordinates.lon, 180)) {
        throw new GeocodingProviderError("INVALID_COORDINATES");
      }

      const url = new URL(endpoint);
      url.searchParams.set("format", "jsonv2");
      url.searchParams.set("lat", coordinates.lat);
      url.searchParams.set("lon", coordinates.lon);
      url.searchParams.set("addressdetails", "0");

      let response: Response;
      try {
        response = await fetchRequest(url, {
          headers: { Accept: "application/json", "Accept-Language": language, "User-Agent": userAgent },
          credentials: "omit",
          redirect: "error",
          signal,
        });
      } catch (error) {
        checkAborted(signal);
        // Node fetch exposes this redirect failure as a TypeError with an internal cause.
        if (error instanceof TypeError && error.cause instanceof Error && error.cause.message === "unexpected redirect") {
          throw new GeocodingProviderError("REDIRECT");
        }
        throw new GeocodingProviderError("NETWORK_ERROR");
      }

      try {
        checkAborted(signal);
        if (response.redirected || (response.status >= 300 && response.status < 400)) {
          throw new GeocodingProviderError("REDIRECT");
        }
        if (response.status === 429) {
          return { kind: "throttled", retryAfterMs: readRetryAfter(response.headers.get("retry-after")) };
        }
        if (response.status !== 200 && (response.status !== 404 || !isJson(response))) {
          throw new GeocodingProviderError("UNEXPECTED_STATUS");
        }
        return classifyJson(response.status, await readJson(response, signal));
      } finally {
        if (response.body && !response.bodyUsed) await response.body.cancel().catch(() => undefined);
        checkAborted(signal);
      }
    },
  };
}

export function createGeocodingProvider(
  env: Readonly<Record<string, string | undefined>>,
  fetchRequest: typeof fetch = fetch,
): ProviderConfiguration {
  const kind = env.GEOCODING_PROVIDER ?? "disabled";
  if (kind === "disabled") return { kind };
  if (kind !== "nominatim") throw new GeocodingProviderError("INVALID_CONFIGURATION");

  const endpoint = readHttpsUrl(env.GEOCODING_PROVIDER_URL, "/reverse");
  const origins = env.GEOCODING_ALLOWED_ORIGINS;
  if (!origins || origins.length > 2048) throw new GeocodingProviderError("INVALID_CONFIGURATION");
  const entries = origins.split(",");
  if (entries.length > 16) throw new GeocodingProviderError("INVALID_CONFIGURATION");
  const allowedOrigins = new Set(entries.map(entry => readHttpsUrl(entry.trim(), "/").origin));
  if (!allowedOrigins.has(endpoint.origin)) throw new GeocodingProviderError("INVALID_CONFIGURATION");

  const language = env.GEOCODING_LANGUAGE ?? "vi";
  const userAgent = env.GEOCODING_USER_AGENT;
  if (language.length > 35 || !/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(language) || language.trim() !== language ||
      !userAgent || userAgent.length > 256 || userAgent.trim() !== userAgent || /[^\x20-\x7e]/.test(userAgent)) {
    throw new GeocodingProviderError("INVALID_CONFIGURATION");
  }

  return { kind: "enabled", provider: createNominatimProvider(endpoint, language, userAgent, fetchRequest) };
}
