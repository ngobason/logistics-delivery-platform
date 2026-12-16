import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGpsJourney, fetchGpsJourneyPage, gpsJourneyPositions, JOURNEY_PAGE_SIZE, JOURNEY_REFRESH_INTERVAL_MS } from "./gps-journey";

const point = (sequenceNumber: number) => ({ latitude: 10, longitude: 106, recordedAt: "2026-12-16T04:00:00Z", sequenceNumber });
function page(shipmentId: string, points: unknown[], total: number, offset: number) {
  return new Response(JSON.stringify({ shipmentId, points, total, limit: JOURNEY_PAGE_SIZE, offset }), { status: 200 });
}

afterEach(() => vi.unstubAllGlobals());

describe("GPS journey API", () => {
  it("refreshes on the GPS simulator's default three-second cadence", () => {
    expect(JOURNEY_REFRESH_INTERVAL_MS).toBe(3000);
  });

  it("maps history coordinates to Leaflet latitude/longitude order without reordering", () => {
    expect(gpsJourneyPositions([
      { latitude: 10, longitude: 106, recordedAt: "2026-12-16T04:00:00Z", sequenceNumber: 1 },
      { latitude: 11, longitude: 107, recordedAt: "2026-12-16T04:01:00Z", sequenceNumber: 2 },
    ])).toEqual([[10, 106], [11, 107]]);
  });

  it("calls the contracted endpoint with bearer token and validates points", async () => {
    const fetch = vi.fn().mockResolvedValue(page("sh/1", [point(1), { ...point(2), latitude: 91 }], 2, 0));
    vi.stubGlobal("fetch", fetch);
    const result = await fetchGpsJourneyPage("sh/1", " token ", 0, new AbortController().signal);
    expect(fetch).toHaveBeenCalledWith("/api/v1/shipments/sh%2F1/tracking/journey?limit=1000&offset=0", expect.objectContaining({
      headers: { Authorization: "Bearer token", Accept: "application/json" },
    }));
    expect(result.points).toEqual([point(1)]);
    expect(result.receivedCount).toBe(2);
  });

  it("loads sequential pages without deduplicating repeated coordinates", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(page("s1", Array.from({ length: 1000 }, (_, i) => point(i)), 1001, 0))
      .mockResolvedValueOnce(page("s1", [point(1000)], 1001, 1000));
    vi.stubGlobal("fetch", fetch);
    const result = await fetchGpsJourney("s1", "t", 5000, new AbortController().signal);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.points).toHaveLength(1001);
    expect(result.points[0].latitude).toBe(result.points[1000].latitude);
    expect(result.unstable).toBe(false);
  });

  it("restarts once when total changes between pages and then reports instability", async () => {
    const full = Array.from({ length: 1000 }, (_, i) => point(i));
    const fetch = vi.fn()
      .mockResolvedValueOnce(page("s1", full, 1001, 0))
      .mockResolvedValueOnce(page("s1", [point(1000)], 1002, 1000))
      .mockResolvedValueOnce(page("s1", full, 1001, 0))
      .mockResolvedValueOnce(page("s1", [point(1000)], 1002, 1000));
    vi.stubGlobal("fetch", fetch);
    const result = await fetchGpsJourney("s1", "t", 5000, new AbortController().signal);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(result.unstable).toBe(true);
  });

  it("surfaces HTTP errors and aborts", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 })));
    await expect(fetchGpsJourneyPage("s1", "t", 0, new AbortController().signal)).rejects.toThrow("Forbidden");
    const controller = new AbortController(); controller.abort();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError")));
    await expect(fetchGpsJourneyPage("s1", "t", 0, controller.signal)).rejects.toThrow();
  });
});
