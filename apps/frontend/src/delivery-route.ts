import type { ProtectedFetch } from "./protected-fetch.js";

export type Coordinates = { latitude: number; longitude: number };
export type DeliveryRoute = {
  positions: [number, number][];
  distanceMeters: number;
  durationSeconds: number;
};
const unavailableMessage = "Không tải được đường đi dự kiến. Hệ thống sẽ thử lại.";

export function isCoordinates(value: Coordinates | null | undefined): value is Coordinates {
  return !!value && Number.isFinite(value.latitude) && Math.abs(value.latitude) <= 90 &&
    Number.isFinite(value.longitude) && Math.abs(value.longitude) <= 180;
}

// OSRM accepts longitude/latitude, while Leaflet expects latitude/longitude.
export async function fetchDeliveryRoute(origin: Coordinates, destination: Coordinates,
  endpoint: string, signal: AbortSignal): Promise<DeliveryRoute> {
  const coordinates = `${origin.longitude},${origin.latitude};${destination.longitude},${destination.latitude}`;
  let response: Response;
  try {
    response = await fetch(`${endpoint.replace(/\/$/, "")}/${coordinates}?overview=full&geometries=geojson&steps=false&alternatives=false`, {
      signal, credentials: "omit", referrerPolicy: "no-referrer",
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(unavailableMessage, { cause: error });
  }
  const data = await response.json().catch(() => null) as {
    code?: string;
    routes?: { distance?: number; duration?: number; geometry?: { type?: string; coordinates?: unknown[] } }[];
  } | null;
  if (!data || typeof data !== "object") throw new Error(unavailableMessage);
  if (data.code === "NoRoute" || data.code === "NoSegment") {
    throw new Error("Chưa tìm thấy đường đi phù hợp đến điểm giao.");
  }
  if (!response.ok) throw new Error(unavailableMessage);
  const route = data.routes?.[0];
  const points = route?.geometry?.coordinates;
  if (data.code !== "Ok" || route?.geometry?.type !== "LineString" || !Array.isArray(points) || points.length < 2 ||
    typeof route.distance !== "number" || !Number.isFinite(route.distance) || route.distance < 0 ||
    typeof route.duration !== "number" || !Number.isFinite(route.duration) || route.duration < 0 ||
    !points.every(point => Array.isArray(point) && point.length >= 2 &&
      isCoordinates({ latitude: point[1], longitude: point[0] }))) {
    throw new Error(unavailableMessage);
  }
  return {
    positions: (points as [number, number][]).map(([longitude, latitude]) => [latitude, longitude]),
    distanceMeters: route.distance,
    durationSeconds: route.duration,
  };
}

export async function fetchAzureDeliveryRoute(origin: Coordinates, destination: Coordinates,
  apiFetch: ProtectedFetch, token: string | undefined, signal: AbortSignal): Promise<DeliveryRoute> {
  const fallback = "Không tải được đường đi dự kiến. GPS và ETA vẫn được cập nhật.";
  const headers = new Headers({ "Content-Type": "application/json" });
  if (token) headers.set("Authorization", `Bearer ${token.trim()}`);
  const coordinates = ({ latitude, longitude }: Coordinates) => ({ latitude, longitude });
  let response: Response;
  try {
    response = await apiFetch("/api/v1/maps/route", {
      method: "POST", headers, signal, cache: "no-store", redirect: "error",
      body: JSON.stringify({ origin: coordinates(origin), destination: coordinates(destination) }),
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(fallback, { cause: error });
  }
  if (response.status === 404) throw new Error("Chưa tìm thấy đường đi phù hợp đến điểm giao.");
  if (!response.ok) throw new Error(fallback);
  const data = await response.json().catch(() => null) as Partial<DeliveryRoute> | null;
  if (!data || !Array.isArray(data.positions) || data.positions.length < 2 || data.positions.length > 20_000 ||
      !data.positions.every(point => Array.isArray(point) && point.length === 2 &&
        isCoordinates({ latitude: point[0], longitude: point[1] })) ||
      typeof data.distanceMeters !== "number" || !Number.isFinite(data.distanceMeters) || data.distanceMeters < 0 ||
      typeof data.durationSeconds !== "number" || !Number.isFinite(data.durationSeconds) || data.durationSeconds < 0) {
    throw new Error(fallback);
  }
  return { positions: data.positions, distanceMeters: data.distanceMeters, durationSeconds: data.durationSeconds };
}
