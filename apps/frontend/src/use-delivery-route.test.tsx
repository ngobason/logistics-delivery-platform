import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDeliveryRoute } from "./use-delivery-route";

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
