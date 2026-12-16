import { isCoordinates, type Coordinates } from "./delivery-route";

export type GpsJourneyPoint = Coordinates & { recordedAt: string; sequenceNumber: number };
export type GpsJourneyPage = { shipmentId: string; points: GpsJourneyPoint[]; total: number; limit: number; offset: number; receivedCount: number };
export const JOURNEY_PAGE_SIZE = 1000;
export const JOURNEY_INITIAL_CAP = 5000;
export const JOURNEY_REFRESH_INTERVAL_MS = 3_000;

export function gpsJourneyPositions(points: GpsJourneyPoint[]): [number, number][] {
  return points.map(point => [point.latitude, point.longitude]);
}

export async function fetchGpsJourneyPage(shipmentId: string, token: string, offset: number,
  signal: AbortSignal): Promise<GpsJourneyPage> {
  const response = await fetch(`/api/v1/shipments/${encodeURIComponent(shipmentId)}/tracking/journey?limit=${JOURNEY_PAGE_SIZE}&offset=${offset}`, {
    headers: { Authorization: `Bearer ${token.trim()}`, Accept: "application/json" }, signal,
  });
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) throw new Error(typeof body?.message === "string" ? body.message : "Không tải được hành trình GPS.");
  if (!body || body.shipmentId !== shipmentId || !Array.isArray(body.points) ||
    !Number.isSafeInteger(body.total) || (body.total as number) < 0 || body.limit !== JOURNEY_PAGE_SIZE || body.offset !== offset) {
    throw new Error("Dữ liệu hành trình GPS không hợp lệ.");
  }
  const points = body.points.filter((point): point is GpsJourneyPoint => {
    if (!point || typeof point !== "object") return false;
    const candidate = point as GpsJourneyPoint;
    return isCoordinates(candidate) && typeof candidate.recordedAt === "string" && Number.isFinite(Date.parse(candidate.recordedAt)) &&
      Number.isSafeInteger(candidate.sequenceNumber) && candidate.sequenceNumber >= 0;
  });
  return { shipmentId, points, total: body.total as number, limit: JOURNEY_PAGE_SIZE, offset, receivedCount: body.points.length };
}

export async function fetchGpsJourney(shipmentId: string, token: string, requestedCount: number,
  signal: AbortSignal): Promise<{ points: GpsJourneyPoint[]; total: number; loadedCount: number; unstable: boolean }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const collected: GpsJourneyPoint[] = [];
    let loadedCount = 0;
    let expectedTotal: number | undefined;
    let changed = false;
    const target = Math.min(Math.max(requestedCount, JOURNEY_PAGE_SIZE), JOURNEY_INITIAL_CAP + JOURNEY_PAGE_SIZE * 5);
    for (let offset = 0; offset < target; offset += JOURNEY_PAGE_SIZE) {
      const page = await fetchGpsJourneyPage(shipmentId, token, offset, signal);
      if (expectedTotal !== undefined && expectedTotal !== page.total) { changed = true; break; }
      expectedTotal = page.total;
      collected.push(...page.points);
      loadedCount += page.receivedCount;
      if (page.receivedCount < JOURNEY_PAGE_SIZE || offset + page.receivedCount >= page.total) break;
    }
    if (!changed || attempt === 1) return { points: collected, total: expectedTotal ?? 0, loadedCount, unstable: changed };
  }
  return { points: [], total: 0, loadedCount: 0, unstable: false };
}
