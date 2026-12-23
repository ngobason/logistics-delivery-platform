import { isCoordinates } from "./delivery-route";

type Position = [number, number];
export type SimulationRoute = {
  positions: Position[];
  cumulative: number[];
  distance: number;
  durationMs: number;
  speedKmh: number;
};
export type SimulationSample = { latitude: number; longitude: number; heading: number; distance: number };
export type SimulationEvent = {
  eventId: string; shipmentId: string; latitude: number; longitude: number;
  heading: number; speedKmh: number; sequenceNumber: number; recordedAt: string;
};
const radians = (degrees: number) => degrees * Math.PI / 180;

function segmentDistance(a: Position, b: Position) {
  const h = Math.sin(radians(b[0] - a[0]) / 2) ** 2 + Math.cos(radians(a[0])) *
    Math.cos(radians(b[0])) * Math.sin(radians(b[1] - a[1]) / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function movementHeading(a: Position, b: Position) {
  const delta = radians(b[1] - a[1]);
  const bearing = Math.atan2(Math.sin(delta) * Math.cos(radians(b[0])),
    Math.cos(radians(a[0])) * Math.sin(radians(b[0])) -
    Math.sin(radians(a[0])) * Math.cos(radians(b[0])) * Math.cos(delta));
  return (Math.round(bearing * 180 / Math.PI) + 360) % 360;
}

export function prepareSimulationRoute(input: Position[]): SimulationRoute {
  if (!Array.isArray(input) || input.length < 2 || input.length > 20_000 || input.some(p =>
    !Array.isArray(p) || p.length !== 2 || !isCoordinates({ latitude: p[0], longitude: p[1] }))) {
    throw new Error("Tuyến đường mô phỏng không hợp lệ.");
  }
  const positions = input.filter((p, i) => i === 0 || p[0] !== input[i - 1][0] || p[1] !== input[i - 1][1]);
  const cumulative = [0];
  for (let i = 1; i < positions.length; i++) cumulative.push(cumulative[i - 1] + segmentDistance(positions[i - 1], positions[i]));
  const distance = cumulative.at(-1)!;
  if (!Number.isFinite(distance) || distance < 1) throw new Error("Tuyến đường quá ngắn hoặc không có chuyển động để mô phỏng.");
  // Aim for three minutes, extending long trips at a reasonable driving speed.
  const speedKmh = Math.max(5, Math.min(80, distance / 180 * 3.6));
  return { positions, cumulative, distance, speedKmh, durationMs: distance / (speedKmh / 3.6) * 1000 };
}

export function sampleAt(route: SimulationRoute, distance: number): SimulationSample {
  const d = Math.max(0, Math.min(route.distance, distance));
  let segment = 1, high = route.cumulative.length - 1;
  while (segment < high) {
    const middle = Math.floor((segment + high) / 2);
    if (route.cumulative[middle] < d) segment = middle + 1;
    else high = middle;
  }
  const a = route.positions[segment - 1], b = route.positions[segment];
  const fraction = (d - route.cumulative[segment - 1]) / (route.cumulative[segment] - route.cumulative[segment - 1]);
  return { latitude: fraction === 1 ? b[0] : a[0] + (b[0] - a[0]) * fraction,
    longitude: fraction === 1 ? b[1] : ((a[1] + ((b[1] - a[1] + 540) % 360 - 180) * fraction + 540) % 360 - 180),
    heading: movementHeading(a, b), distance: d };
}

// Include every crossed vertex: the persisted journey must not shortcut a turn.
export function samplesBetween(route: SimulationRoute, previous: number, next: number) {
  const end = Math.min(route.distance, Math.max(0, next));
  const distances = route.cumulative.filter(d => d > previous && d < end);
  if (end > previous) distances.push(end);
  return distances.map(d => sampleAt(route, d));
}

export async function acceptGpsBatch(response: Response, events: SimulationEvent[]) {
  const body = await response.json().catch(() => null) as { accepted?: unknown; eventIds?: unknown } | null;
  if (response.status !== 202 || body?.accepted !== events.length || !Array.isArray(body.eventIds) ||
    body.eventIds.length !== events.length || body.eventIds.some((id, i) => id !== events[i].eventId)) {
    throw new Error("Máy chủ chưa xác nhận đầy đủ dữ liệu GPS mô phỏng.");
  }
}
