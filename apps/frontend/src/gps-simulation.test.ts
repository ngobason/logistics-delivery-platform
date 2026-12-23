import { describe, expect, it } from "vitest";
import { acceptGpsBatch, movementHeading, prepareSimulationRoute, sampleAt, samplesBetween, type SimulationEvent } from "./gps-simulation";

describe("road geometry simulation", () => {
  it("preserves sharp turns, uneven segments and the exact endpoint", () => {
    const route = prepareSimulationRoute([[10, 106], [10, 106.001], [10.003, 106.001], [10.003, 106.005]]);
    const samples = samplesBetween(route, -1, route.distance);
    expect(samples.map(p => [p.latitude, p.longitude])).toEqual(route.positions);
    expect(route.cumulative[2] - route.cumulative[1]).toBeGreaterThan(route.cumulative[1]);
    const midway = sampleAt(route, (route.cumulative[1] + route.cumulative[2]) / 2);
    expect(midway.latitude).toBeCloseTo(10.0015);
    expect(midway.longitude).toBeCloseTo(106.001);
    expect(samplesBetween(route, route.cumulative[1], route.distance)).toHaveLength(2);
    expect(sampleAt(route, Infinity)).toMatchObject({ latitude: 10.003, longitude: 106.005 });
  });

  it("removes duplicate coordinates without losing real vertices", () => {
    const route = prepareSimulationRoute([[10, 106], [10, 106], [10.001, 106], [10.001, 106]]);
    expect(route.positions).toHaveLength(2);
    expect(samplesBetween(route, -1, route.distance)).toHaveLength(2);
    expect(sampleAt(route, 1).heading).toBe(0);
  });

  it.each([[], [[10, 106]], [[10, 106], [10, 106]], [[91, 106], [10, 106]],
    [[10, NaN], [10, 106]], [[10, 106], [10.000000001, 106]]].map(points => ({ points })))("rejects invalid/degenerate routes: $points", ({ points }) => {
    expect(() => prepareSimulationRoute(points as [number, number][])).toThrow(/Tuyến đường/);
  });

  it("normalizes headings to integer compass degrees", () => {
    expect(movementHeading([0, 0], [1, 0])).toBe(0);
    expect(movementHeading([0, 0], [0, 1])).toBe(90);
    expect(movementHeading([0, 0], [-1, 0])).toBe(180);
    expect(movementHeading([0, 0], [0, -1])).toBe(270);
    expect(movementHeading([0, 0], [1, -0.000001])).toBe(0);
  });

  it("targets 180 seconds and adapts short/long routes with consistent ETA-compatible speeds", () => {
    const normal = prepareSimulationRoute([[10, 106], [10.01, 106]]);
    expect(normal.durationMs).toBeCloseTo(180_000);
    const short = prepareSimulationRoute([[10, 106], [10.0001, 106]]);
    const long = prepareSimulationRoute([[10, 106], [11, 106]]);
    expect(short.durationMs).toBeLessThan(180_000);
    expect(long.durationMs).toBeGreaterThan(180_000);
    for (const route of [normal, short, long]) {
      expect(route.speedKmh).toBeGreaterThanOrEqual(5);
      expect(route.speedKmh).toBeLessThanOrEqual(120);
      expect(route.distance / (route.durationMs / 1000) * 3.6).toBeCloseTo(route.speedKmh);
    }
  });
});

it("requires exactly HTTP 202, matching count and matching event IDs in order", async () => {
  const events = [{ eventId: "a" }, { eventId: "b" }] as SimulationEvent[];
  await expect(acceptGpsBatch(Response.json({ accepted: 2, eventIds: ["a", "b"] }, { status: 202 }), events)).resolves.toBeUndefined();
  for (const [status, body] of [[200, { accepted: 2, eventIds: ["a", "b"] }],
    [202, { accepted: 1, eventIds: ["a"] }], [202, { accepted: 2, eventIds: ["b", "a"] }],
    [202, null]] as const) {
    await expect(acceptGpsBatch(Response.json(body, { status }), events)).rejects.toThrow(/chưa xác nhận/);
  }
});
