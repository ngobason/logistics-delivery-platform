import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGpsJourney, fetchGpsJourneyPage, gpsJourneyPositions, isEarlierJourneyPoint, JOURNEY_PAGE_SIZE } from "./gps-journey";

const shipmentId = "shipment-1";
function point(sequenceNumber: number, overrides: Record<string, unknown> = {}) {
  return {
    eventId: `event-${sequenceNumber}`,
    driverId: `driver-${sequenceNumber < 3 ? "previous" : "current"}`,
    shipmentId,
    latitude: 10,
    longitude: 106,
    speedKmh: 25,
    heading: 90,
    sequenceNumber,
    recordedAt: "2026-12-16T04:00:00.000Z",
    receivedAt: "2026-12-16T04:01:00.000Z",
    ...overrides,
  };
}
function page(points: unknown[], nextCursor: string | null, id = shipmentId) {
  return new Response(JSON.stringify({ shipmentId: id, points, limit: JOURNEY_PAGE_SIZE, nextCursor }), { status: 200 });
}

afterEach(() => vi.unstubAllGlobals());

describe("GPS journey cursor API", () => {
  it("calls the PR16 endpoint with limit 100, bearer token and an opaque cursor", async () => {
    const opaqueCursor = "cursor+/=";
    const fetch = vi.fn().mockResolvedValue(page([point(1, { shipmentId: "sh/1" })], opaqueCursor, "sh/1"));
    vi.stubGlobal("fetch", fetch);

    const result = await fetchGpsJourneyPage("sh/1", " token ", null, new AbortController().signal);
    const [requestUrl, options] = fetch.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(requestUrl, "http://local.test");
    expect(parsed.pathname).toBe("/api/v1/shipments/sh%2F1/journey");
    expect(parsed.searchParams.get("limit")).toBe("100");
    expect(parsed.searchParams.has("offset")).toBe(false);
    expect(options.headers).toEqual({ Authorization: "Bearer token", Accept: "application/json" });
    expect(result.nextCursor).toBe(opaqueCursor);
  });

  it("URL-encodes and passes the exact nextCursor value without interpreting it", async () => {
    const opaqueCursor = "a+/b==opaque";
    const fetch = vi.fn().mockResolvedValue(page([point(1)], null));
    vi.stubGlobal("fetch", fetch);

    await fetchGpsJourneyPage(shipmentId, "t", opaqueCursor, new AbortController().signal);
    const parsed = new URL(fetch.mock.calls[0][0] as string, "http://local.test");
    expect(parsed.searchParams.get("cursor")).toBe(opaqueCursor);
    expect(parsed.searchParams.get("limit")).toBe("100");
  });

  it("validates LiveLocation fields, skips invalid GPS points and does not reorder server points", async () => {
    const first = point(1, { driverId: "previous-driver" });
    const second = point(2, { driverId: "current-driver", latitude: 91 });
    const third = point(3, { driverId: "current-driver", longitude: 107 });
    const fetch = vi.fn().mockResolvedValue(page([first, second, third], null));
    vi.stubGlobal("fetch", fetch);

    const result = await fetchGpsJourneyPage(shipmentId, "t", null, new AbortController().signal);
    expect(result.points).toEqual([first, third]);
    expect(result.receivedCount).toBe(3);
    expect(result.points.map(item => item.driverId)).toEqual(["previous-driver", "current-driver"]);
    expect(gpsJourneyPositions(result.points)).toEqual([[10, 106], [10, 107]]);
  });

  it("follows every cursor past the old 5000-point cap and preserves page order", async () => {
    const totalPoints = 5101;
    const fetch = vi.fn();
    for (let start = 0; start < totalPoints; start += JOURNEY_PAGE_SIZE) {
      const points = Array.from({ length: Math.min(JOURNEY_PAGE_SIZE, totalPoints - start) }, (_, index) => point(start + index + 1));
      const nextCursor = start + points.length < totalPoints ? `cursor-${start + points.length}` : null;
      fetch.mockResolvedValueOnce(page(points, nextCursor));
    }
    vi.stubGlobal("fetch", fetch);

    const result = await fetchGpsJourney(shipmentId, "t", new AbortController().signal);
    expect(fetch).toHaveBeenCalledTimes(52);
    expect(result.points.map(item => item.sequenceNumber)).toEqual(Array.from({ length: totalPoints }, (_, index) => index + 1));
    expect(result.loadedCount).toBe(totalPoints);
    expect(result.tailCursor).toBe("cursor-5100");
    expect(result.tailStartIndex).toBe(5100);
    const passedCursors = fetch.mock.calls.map(([url]) => new URL(url as string, "http://local.test").searchParams.get("cursor"));
    expect(passedCursors[0]).toBe(null);
    expect(passedCursors[1]).toBe("cursor-100");
    expect(passedCursors.at(-1)).toBe("cursor-5100");
  });

  it("stops after an empty page with nextCursor null", async () => {
    const fetch = vi.fn().mockResolvedValue(page([], null));
    vi.stubGlobal("fetch", fetch);
    const result = await fetchGpsJourney(shipmentId, "t", new AbortController().signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.points).toEqual([]);
    expect(result.loadedCount).toBe(0);
  });

  it("detects out-of-order live GPS so a caller can restart traversal for backfills", () => {
    expect(isEarlierJourneyPoint(point(1), point(2))).toBe(true);
    expect(isEarlierJourneyPoint(point(3), point(2))).toBe(false);
  });

  it("surfaces API failures and aborts", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 })));
    await expect(fetchGpsJourneyPage(shipmentId, "t", null, new AbortController().signal)).rejects.toThrow("Forbidden");
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError")));
    await expect(fetchGpsJourneyPage(shipmentId, "t", null, controller.signal)).rejects.toThrow();
  });
});
