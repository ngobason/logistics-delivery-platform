import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { map as makeMap, type Map as LeafletMap } from "leaflet";
import { mountAzureMapLayer } from "./azure-map-layer";
import type { ProtectedFetch } from "./auth-session";

let map: LeafletMap;
let container: HTMLDivElement;
let unmount: (() => void) | undefined;
const createUrl = vi.fn(() => "blob:fixture-map-tile");
const revokeUrl = vi.fn();
const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");

beforeEach(() => {
  vi.useFakeTimers();
  createUrl.mockClear();
  revokeUrl.mockClear();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createUrl });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeUrl });
  container = document.createElement("div");
  Object.defineProperties(container, { clientWidth: { value: 400 }, clientHeight: { value: 300 } });
  document.body.appendChild(container);
  map = makeMap(container, { zoomControl: false, zoomAnimation: false, fadeAnimation: false })
    .setView([21, 105.8], 15, { animate: false });
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  map.remove();
  container.remove();
  vi.useRealTimers();
  if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate);
  else Reflect.deleteProperty(URL, "createObjectURL");
  if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke);
  else Reflect.deleteProperty(URL, "revokeObjectURL");
});

it("displays viewport attribution as safe text before authenticated tiles, updates on pan and revokes image URLs", async () => {
  let attrCount = 0;
  const unavailable = vi.fn();
  const apiFetch = vi.fn<ProtectedFetch>(async path => {
    if (path.includes("/attribution?")) {
      attrCount++;
      return Response.json({ copyrights: [`<a href="https://example.invalid">&copy; Fixture ${attrCount}</a>`,
        ...["GrabTaxi", "OSM", "TomTom"].map(provider =>
          `<a data-azure-maps-attribution-dynamic="true" data-azure-maps-attribution-tileset="microsoft.core.raster.road">&copy;2026 ${provider}</a>`),
        '<img src="https://example.invalid/pixel" onerror="alert(1)">Additional data'] });
    }
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png" } });
  });
  unmount = mountAzureMapLayer(map, apiFetch, "fixture-token", unavailable);
  expect(apiFetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(101);
  expect(apiFetch.mock.calls[0][0]).toMatch(/^\/api\/v1\/maps\/attribution\?zoom=15&west=/);
  const attribution = container.querySelector(".leaflet-control-attribution")!;
  expect(attribution.textContent).toContain("© Fixture 1");
  expect(attribution.textContent).toContain("Additional data");
  for (const provider of ["GrabTaxi", "OSM", "TomTom"]) {
    expect(attribution.textContent).toContain(`©2026 ${provider}`);
  }
  expect(attribution.querySelector("[data-azure-maps-attribution-dynamic]")).toBeNull();
  expect(attribution.querySelector("img")).toBeNull();
  expect(apiFetch.mock.calls.filter(([path]) => path.includes("/tiles/"))).toHaveLength(3);
  for (const [path, init] of apiFetch.mock.calls) {
    expect(path).toMatch(/^\/api\/v1\/maps\//);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-token");
    expect(init?.cache).toBe("no-store");
  }
  await vi.advanceTimersByTimeAsync(1);
  expect(createUrl).toHaveBeenCalledTimes(3);
  const first = container.querySelector<HTMLImageElement>("img.leaflet-tile[src^='blob:']")!;
  first.dispatchEvent(new Event("load"));
  await vi.advanceTimersByTimeAsync(1);
  expect(revokeUrl).toHaveBeenCalledWith("blob:fixture-map-tile");
  map.fire("moveend");
  await vi.advanceTimersByTimeAsync(101);
  expect(attrCount).toBe(1);

  map.panTo([21.05, 105.85], { animate: false });
  await vi.advanceTimersByTimeAsync(110);
  expect(attrCount).toBe(2);
  expect(attribution.textContent).toContain("© Fixture 2");
  expect(attribution.textContent).not.toContain("© Fixture 1");
  unmount();
  unmount = undefined;
  await vi.advanceTimersByTimeAsync(1);
  expect(revokeUrl.mock.calls.length).toBe(createUrl.mock.calls.length);
  expect(attribution.textContent).not.toContain("Fixture");
});

it("does not display tiles without valid attribution and reports provider failure", async () => {
  const apiFetch = vi.fn<ProtectedFetch>(async () => new Response(null, { status: 503 }));
  const unavailable = vi.fn();
  unmount = mountAzureMapLayer(map, apiFetch, "fixture-token", unavailable);
  await vi.advanceTimersByTimeAsync(101);
  expect(unavailable).toHaveBeenLastCalledWith(true);
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(container.querySelectorAll("img.leaflet-tile")).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(apiFetch).toHaveBeenCalledTimes(1);
});

it("stops queued tile requests and respects Retry-After on later viewports", async () => {
  const unavailable = vi.fn();
  const apiFetch = vi.fn<ProtectedFetch>(async path => {
    if (path.includes("/attribution?")) return Response.json({ copyrights: ["Fixture attribution"] });
    return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
  });
  const tileCount = () => apiFetch.mock.calls.filter(([path]) => path.includes("/tiles/")).length;
  unmount = mountAzureMapLayer(map, apiFetch, "fixture-token", unavailable);
  await vi.advanceTimersByTimeAsync(120);
  const initial = tileCount();
  expect(initial).toBeGreaterThan(0);
  expect(initial).toBeLessThanOrEqual(3);
  expect(unavailable).toHaveBeenLastCalledWith(true);
  map.panTo([21.05, 105.85], { animate: false });
  await vi.advanceTimersByTimeAsync(120);
  expect(tileCount()).toBe(initial);
  expect(unavailable).toHaveBeenLastCalledWith(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(tileCount()).toBe(initial);
  map.panTo([21.1, 105.9], { animate: false });
  await vi.advanceTimersByTimeAsync(120);
  expect(tileCount()).toBeGreaterThan(initial);
});

it("aborts in-flight tile and attribution requests on unmount and does not publish late data", async () => {
  const signals: AbortSignal[] = [];
  const resolveTiles: ((value: Response) => void)[] = [];
  const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes("/attribution?")) return Response.json({ copyrights: ["Fixture attribution"] });
    signals.push(init!.signal!);
    return new Promise<Response>(resolve => resolveTiles.push(resolve));
  });
  unmount = mountAzureMapLayer(map, apiFetch, "fixture-token", vi.fn());
  await vi.advanceTimersByTimeAsync(101);
  expect(signals).toHaveLength(3);
  unmount();
  unmount = undefined;
  expect(signals.every(signal => signal.aborted)).toBe(true);
  for (const resolve of resolveTiles) resolve(new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/png" } }));
  await vi.advanceTimersByTimeAsync(1);
  expect(createUrl).not.toHaveBeenCalled();

  let resolveAttribution!: (value: Response) => void;
  let attrSignal!: AbortSignal;
  unmount = mountAzureMapLayer(map, (_path, init) => {
    attrSignal = init!.signal!;
    return new Promise(resolve => { resolveAttribution = resolve; });
  }, "fixture-token", vi.fn());
  await vi.advanceTimersByTimeAsync(101);
  unmount();
  unmount = undefined;
  expect(attrSignal.aborted).toBe(true);
  resolveAttribution(Response.json({ copyrights: ["Late attribution"] }));
  await vi.advanceTimersByTimeAsync(1);
  expect(container.textContent).not.toContain("Late attribution");
});
