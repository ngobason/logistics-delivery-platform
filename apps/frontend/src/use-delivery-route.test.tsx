import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDeliveryRoute } from "./use-delivery-route";
import type { ProtectedFetch } from "./auth-session";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const origin = { latitude: 10, longitude: 106 };
const destination = { latitude: 11, longitude: 107 };
const response = () => Response.json({ code: "Ok", routes: [{ distance: 1000, duration: 120,
  geometry: { type: "LineString", coordinates: [[106, 10], [107, 11]] } }] });

it("does not call the route provider or schedule reroutes when disabled", async () => {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "disabled");
  vi.useFakeTimers();
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const view = renderHook(({ point }) => useDeliveryRoute(point, destination, false), { initialProps: { point: origin } });
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  view.rerender({ point: { latitude: 10.1, longitude: 106 } });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(view.result.current).toMatchObject({ route: null, loading: false });
  expect(view.result.current.error).toContain("GPS và ETA vẫn được cập nhật");
});

it("stops repeated routing requests after enforced CSP blocks the route provider", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", fetchMock);
  const { result } = renderHook(() => useDeliveryRoute(origin, destination, false));
  await act(async () => vi.advanceTimersByTimeAsync(1));
  const event = new Event("securitypolicyviolation");
  Object.assign(event, { effectiveDirective: "connect-src", blockedURI: "https://router.project-osrm.org/route/v1/driving", disposition: "enforce" });
  act(() => document.dispatchEvent(event));
  expect(result.current.error).toContain("chính sách truy cập");
  await act(async () => vi.advanceTimersByTimeAsync(45_000));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(result.current.loading).toBe(false);
});

it("ignores late routing responses for a previous destination", async () => {
  vi.useFakeTimers();
  let resolveOld!: (value: Response) => void;
  vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockResolvedValue(response()));
  const view = renderHook(({ target }) => useDeliveryRoute(origin, target, false), { initialProps: { target: destination } });
  await act(async () => vi.advanceTimersByTimeAsync(1));
  view.rerender({ target: { latitude: 12, longitude: 108 } });
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(view.result.current.route?.distanceMeters).toBe(1000);
  await act(async () => resolveOld(Response.json({ code: "NoRoute" })));
  expect(view.result.current.route?.distanceMeters).toBe(1000);
  expect(view.result.current.error).toBe("");
});

it("Azure reference routing uses same-origin coordinates and only refreshes after movement and 60 seconds", async () => {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "azure");
  vi.useFakeTimers();
  const fetchMock = vi.fn<ProtectedFetch>(async () => Response.json({
    positions: [[10, 106], [11, 107]], distanceMeters: 1000, durationSeconds: 120,
  }));
  vi.stubGlobal("fetch", fetchMock);
  const initialPoint = { ...origin, eventId: "gps-event" };
  const view = renderHook(({ point, complete }) => useDeliveryRoute(point, destination, complete, "fixture-token"),
    { initialProps: { point: initialPoint, complete: false } });
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/maps/route");
  expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer fixture-token");
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ origin, destination });
  expect(view.result.current.route).toEqual({ positions: [[10, 106], [11, 107]], distanceMeters: 1000, durationSeconds: 120 });

  view.rerender({ point: { ...initialPoint, eventId: "heartbeat" }, complete: false });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  view.rerender({ point: { ...initialPoint, latitude: 10.00001 }, complete: false });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  view.rerender({ point: { ...initialPoint, latitude: 10.002 }, complete: false });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  view.rerender({ point: initialPoint, complete: true });
  await act(async () => vi.advanceTimersByTimeAsync(120_000));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(view.result.current.route).toBeNull();
});

it("Azure provider failure preserves the fallback and avoids repeat requests for unchanged GPS", async () => {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "azure");
  vi.useFakeTimers();
  const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetchMock);
  const view = renderHook(({ point }) => useDeliveryRoute(point, destination, false), { initialProps: { point: origin } });
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(view.result.current.route).toBeNull();
  expect(view.result.current.error).toContain("GPS và ETA vẫn được cập nhật");
  await act(async () => vi.advanceTimersByTimeAsync(180_000));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  view.rerender({ point: { ...origin, latitude: 10.01 } });
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("shows the no-route fallback for the Core no-route response without retrying stationary GPS", async () => {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "azure");
  vi.useFakeTimers();
  const fetchMock = vi.fn(async () => Response.json({ code: "MAPS_ROUTE_NOT_FOUND" }, { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  const { result } = renderHook(() => useDeliveryRoute(origin, destination, false));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(result.current).toEqual({ route: null, loading: false, error: "Chưa tìm thấy đường đi phù hợp đến điểm giao." });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
