import type { LocationPoint } from "./tracking-stream.js";
import type { ProtectedFetch } from "./protected-fetch.js";

export type GpsJourneyPoint = LocationPoint & { heading?: number | null };
export type GpsJourneyPage = {
  shipmentId: string;
  points: GpsJourneyPoint[];
  limit: number;
  nextCursor: string | null;
  receivedCount: number;
};
export type GpsJourneyTraversal = {
  points: GpsJourneyPoint[];
  loadedCount: number;
  tailCursor: string | null;
  tailStartIndex: number;
};

export const JOURNEY_PAGE_SIZE = 100;

export function gpsJourneyPositions(points: GpsJourneyPoint[]): [number, number][] {
  return points.map(point => [point.latitude, point.longitude]);
}

export function isGpsJourneyPoint(value: unknown, shipmentId: string): value is GpsJourneyPoint {
  if (!value || typeof value !== "object") return false;
  const point = value as Partial<GpsJourneyPoint>;
  const validTime = (time: unknown) => typeof time === "string" && Number.isFinite(Date.parse(time));
  return typeof point.eventId === "string" && typeof point.driverId === "string" &&
    point.shipmentId === shipmentId && Number.isFinite(point.latitude) &&
    point.latitude! >= -90 && point.latitude! <= 90 && Number.isFinite(point.longitude) &&
    point.longitude! >= -180 && point.longitude! <= 180 &&
    (point.speedKmh === undefined || point.speedKmh === null ||
      (Number.isFinite(point.speedKmh) && point.speedKmh >= 0)) &&
    (point.heading === undefined || point.heading === null ||
      (Number.isInteger(point.heading) && point.heading >= 0 && point.heading <= 359)) &&
    Number.isSafeInteger(point.sequenceNumber) && point.sequenceNumber! >= 0 &&
    validTime(point.recordedAt) && validTime(point.receivedAt);
}

export async function fetchGpsJourneyPage(
  shipmentId: string,
  token: string,
  cursor: string | null,
  signal: AbortSignal,
  apiFetch: ProtectedFetch = fetch,
): Promise<GpsJourneyPage> {
  const query = new URLSearchParams({ limit: String(JOURNEY_PAGE_SIZE) });
  if (cursor !== null) query.set("cursor", cursor);
  const response = await apiFetch(`/api/v1/shipments/${encodeURIComponent(shipmentId)}/journey?${query}`, {
    headers: { Authorization: `Bearer ${token.trim()}`, Accept: "application/json" },
    signal,
  });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    throw new Error(typeof body?.message === "string" ? body.message : "Không tải được hành trình GPS.");
  }
  if (!body || body.shipmentId !== shipmentId || !Array.isArray(body.points) ||
      body.limit !== JOURNEY_PAGE_SIZE ||
      !(body.nextCursor === null || typeof body.nextCursor === "string")) {
    throw new Error("Dữ liệu hành trình GPS không hợp lệ.");
  }
  const points = body.points.filter((point): point is GpsJourneyPoint => isGpsJourneyPoint(point, shipmentId));
  return {
    shipmentId,
    points,
    limit: JOURNEY_PAGE_SIZE,
    nextCursor: body.nextCursor as string | null,
    receivedCount: body.points.length,
  };
}

export async function fetchGpsJourney(
  shipmentId: string,
  token: string,
  signal: AbortSignal,
  startCursor: string | null = null,
  apiFetch: ProtectedFetch = fetch,
): Promise<GpsJourneyTraversal> {
  const points: GpsJourneyPoint[] = [];
  const seenCursors = new Set<string>();
  let cursor = startCursor;
  let loadedCount = 0;

  while (true) {
    if (cursor !== null && seenCursors.has(cursor)) {
      throw new Error("Không tải tiếp được hành trình GPS. Vui lòng làm mới.");
    }
    if (cursor !== null) seenCursors.add(cursor);
    const pageCursor = cursor;
    const pageStartIndex = points.length;
    const page = await fetchGpsJourneyPage(shipmentId, token, cursor, signal, apiFetch);
    points.push(...page.points);
    loadedCount += page.receivedCount;
    if (page.nextCursor === null) return { points, loadedCount, tailCursor: pageCursor, tailStartIndex: pageStartIndex };
    cursor = page.nextCursor;
  }
}

export function isEarlierJourneyPoint(point: GpsJourneyPoint, last: GpsJourneyPoint): boolean {
  const pointTime = Date.parse(point.recordedAt);
  const lastTime = Date.parse(last.recordedAt);
  if (pointTime !== lastTime) return pointTime < lastTime;
  if (point.sequenceNumber !== last.sequenceNumber) return point.sequenceNumber < last.sequenceNumber;
  return point.eventId.localeCompare(last.eventId) < 0;
}
