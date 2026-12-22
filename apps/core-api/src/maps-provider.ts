import { z } from "zod";
import type { MapsLimits } from "./maps-limits";

export const mapsCoordinates = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});
export const routeRequest = z.strictObject({ origin: mapsCoordinates, destination: mapsCoordinates });
type RouteRequest = z.infer<typeof routeRequest>;
export type MapsRequest =
  | { kind: "tile"; z: number; x: number; y: number }
  | { kind: "attribution"; zoom: number; bounds: [number, number, number, number] }
  | { kind: "route"; coordinates: RouteRequest };

export class MapsProviderError extends Error {
  constructor(public readonly kind: "unavailable" | "provider-error" | "not-found") {
    super(kind);
  }
}

export function readMapsConfig(env: Readonly<Record<string, string | undefined>>) {
  const limit = (name: string, fallback: number) => {
    const raw = env[name] ?? String(fallback);
    const value = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value) || value > 1_000_000) {
      throw new MapsProviderError("unavailable");
    }
    return value;
  };
  const limits: MapsLimits = {
    tileMonthly: limit("AZURE_MAPS_TILE_MONTHLY_LIMIT", 60_000),
    routeMonthly: limit("AZURE_MAPS_ROUTE_MONTHLY_LIMIT", 800),
    tilePerMinute: limit("AZURE_MAPS_TILE_PER_MINUTE", 120),
  };
  const mode = env.MAPS_PROVIDER ?? "disabled";
  const key = env.AZURE_MAPS_SUBSCRIPTION_KEY;
  if (mode === "disabled") return null;
  if (mode !== "azure" || !key || key.length > 256 || !/^[!-~]+$/.test(key)) {
    throw new MapsProviderError("unavailable");
  }
  return { key, limits };
}

const ORIGIN = "https://atlas.microsoft.com";
const TILESET = "microsoft.base.road";
const RENDER_VERSION = "2024-04-01";
const ROUTE_VERSION = "2025-01-01";
const providerError = () => new MapsProviderError("provider-error");

function upstreamRequest(input: MapsRequest, key: string) {
  const headers: Record<string, string> = { "subscription-key": key };
  if (input.kind === "route") {
    const { origin, destination } = input.coordinates;
    const url = new URL("/route/directions", ORIGIN);
    url.searchParams.set("api-version", ROUTE_VERSION);
    const body = {
      type: "FeatureCollection",
      features: [origin, destination].map(({ longitude, latitude }, pointIndex) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [longitude, latitude] },
        properties: { pointIndex, pointType: "waypoint" },
      })),
      maxRouteCount: 1,
      optimizeRoute: "fastestWithoutTraffic",
      routeOutputOptions: ["routePath"],
      travelMode: "driving",
    };
    return { url, init: { method: "POST", headers: { ...headers, Accept: "application/geo+json, application/json",
      "Content-Type": "application/geo+json" }, body: JSON.stringify(body) } };
  }

  const url = new URL(input.kind === "tile" ? "/map/tile" : "/map/attribution", ORIGIN);
  url.searchParams.set("api-version", RENDER_VERSION);
  url.searchParams.set("tilesetId", TILESET);
  if (input.kind === "tile") {
    url.searchParams.set("zoom", String(input.z));
    url.searchParams.set("x", String(input.x));
    url.searchParams.set("y", String(input.y));
    url.searchParams.set("tileSize", "256");
    url.searchParams.set("view", "Unified");
    headers.Accept = "image/png";
  } else {
    url.searchParams.set("zoom", String(input.zoom));
    url.searchParams.set("bounds", input.bounds.join(","));
    headers.Accept = "application/json";
  }
  return { url, init: { method: "GET", headers } };
}

async function readBody(response: Response, limit: number, signal: AbortSignal): Promise<Buffer> {
  if (!response.body || response.body.locked) throw providerError();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  let complete = false;
  const cancel = () => reader.cancel().catch(() => undefined);
  const abort = () => { void cancel(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw providerError();
      parts.push(value);
    }
    complete = true;
    return Buffer.concat(parts, bytes);
  } finally {
    signal.removeEventListener("abort", abort);
    if (!complete) await cancel();
    reader.releaseLock();
  }
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_END = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
function validatePng(body: Buffer) {
  if (body.length < 45 || !body.subarray(0, 8).equals(PNG_SIGNATURE) ||
      body.readUInt32BE(8) !== 13 || body.toString("ascii", 12, 16) !== "IHDR" ||
      body.readUInt32BE(16) !== 256 || body.readUInt32BE(20) !== 256 ||
      !body.subarray(-12).equals(PNG_END)) throw providerError();
  return body;
}

const attribution = z.object({ copyrights: z.array(z.string().trim().min(1).max(1024)).min(1).max(32) });
const geoPosition = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90), z.number().optional()]);
const routePath = z.object({
  type: z.literal("Feature"),
  geometry: z.object({
    type: z.literal("MultiLineString"),
    coordinates: z.array(z.array(geoPosition).min(2).max(20_000)).min(1).max(100),
  }),
  properties: z.object({
    type: z.literal("RoutePath"),
    distanceInMeters: z.number().nonnegative(),
    durationInSeconds: z.number().nonnegative(),
  }),
});
const collection = z.object({ type: z.literal("FeatureCollection"), features: z.array(z.unknown()).max(100) });

function validateRoute(value: unknown) {
  const result = collection.safeParse(value);
  if (!result.success) throw providerError();
  // Empty successful collections are a local no-route fallback. Azure does not document a dedicated error shape.
  if (!result.data.features.length) throw new MapsProviderError("not-found");
  const paths = result.data.features.map(feature => routePath.safeParse(feature)).filter(path => path.success);
  if (paths.length !== 1) throw providerError();
  const path = paths[0].data;
  const positions: [number, number][] = [];
  for (const line of path.geometry.coordinates) {
    const last = positions.at(-1);
    // A flat Leaflet path can represent only parts that share a horizontal endpoint in response order.
    if (last && (last[0] !== line[0][1] || last[1] !== line[0][0])) throw providerError();
    for (const [longitude, latitude] of last ? line.slice(1) : line) {
      positions.push([latitude, longitude]);
      if (positions.length > 20_000) throw providerError();
    }
  }
  return { positions, distanceMeters: path.properties.distanceInMeters, durationSeconds: path.properties.durationInSeconds };
}

export async function requestAzureMaps(input: MapsRequest, key: string, signal: AbortSignal, fetchRequest: typeof fetch) {
  const { url, init } = upstreamRequest(input, key);
  let response: Response | undefined;
  try {
    signal.throwIfAborted();
    response = await fetchRequest(url, { ...init, signal, redirect: "error", credentials: "omit" });
    signal.throwIfAborted();
    if (response.redirected) throw providerError();
    if ([429, 503].includes(response.status)) throw new MapsProviderError("unavailable");
    if (response.status !== 200) throw providerError();
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (input.kind === "tile") {
      if (type !== "image/png") throw providerError();
      return validatePng(await readBody(response, 512 * 1024, signal));
    }
    if (type !== "application/json" && type !== "application/geo+json") throw providerError();
    const body = await readBody(response, input.kind === "route" ? 1024 * 1024 : 64 * 1024, signal);
    const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (input.kind === "route") return validateRoute(json);
    const result = attribution.safeParse(json);
    if (!result.success || result.data.copyrights.some(entry => entry.includes(key))) throw providerError();
    return result.data;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof MapsProviderError) throw error;
    throw providerError();
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => undefined);
  }
}
