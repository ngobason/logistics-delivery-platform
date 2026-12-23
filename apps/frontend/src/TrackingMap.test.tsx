import { StrictMode, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TrackingMap } from "./TrackingMap";
import { mountAzureMapLayer } from "./azure-map-layer";

vi.mock("./azure-map-layer", () => ({
  mountAzureMapLayer: vi.fn((_map: unknown, _fetch: unknown, _token: string, unavailable: (value: boolean) => void) => {
    unavailable(true);
    return () => {};
  }),
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children, center }: { children: ReactNode; center?: [number, number] }) =>
    <div data-testid="map" data-center={center?.join(",")}>{children}</div>,
  Marker: () => null, Popup: () => null, Polyline: () => null, CircleMarker: () => null,
  TileLayer: ({ eventHandlers }: { eventHandlers: { tileerror: () => void } }) => <button onClick={eventHandlers.tileerror}>Fail tiles</button>,
  useMap: () => ({ fitBounds() {}, setView() {}, on() {}, off() {}, invalidateSize() {}, getContainer: () => document.createElement("div") }),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });
const props = { shipmentId: "s1", token: "fixture", destination: { address: "Điểm giao", coordinates: { latitude: 10, longitude: 106 } }, onVersionChange: vi.fn() };
const location = { eventId: "e1", shipmentId: "s1", driverId: "d1", latitude: 10, longitude: 106,
  recordedAt: new Date().toISOString(), receivedAt: new Date().toISOString(), sequenceNumber: 1 };
const snapshot = { shipmentId: "s1", trackingCode: "FIXTURE", currentStatus: "IN_TRANSIT", version: 2,
  driverId: "d1", location, stale: false, complete: false, estimatedDeliveryAt: null,
  etaSource: "unavailable", etaObservedAt: null };

function trackingFixture(overrides: Partial<Parameters<typeof TrackingMap>[0]> = {}) {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "disabled");
  vi.useFakeTimers();
  const streams: { controller: ReadableStreamDefaultController<Uint8Array>; signal?: AbortSignal; cancel: ReturnType<typeof vi.fn> }[] = [];
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes("/stream")) {
      const cancel = vi.fn();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { streams.push({ controller, signal: init?.signal as AbortSignal, cancel }); },
        cancel,
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    if (path.includes("/journey")) return Response.json({ shipmentId: "s1", points: [location], limit: 100, nextCursor: null });
    throw new Error("Unexpected external provider request");
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<TrackingMap {...props} {...overrides} />);
  const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const send = (frame: string) => act(async () => {
    streams.at(-1)!.controller.enqueue(new TextEncoder().encode(frame));
  });
  const emit = (value: unknown, event = "snapshot") => send(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  return { streams, advance, send, emit, fetchMock };
}

it("keeps heartbeat-fed streams connected and recovers a silent stream with a fresh snapshot", async () => {
  const { streams, advance, send, emit } = trackingFixture();
  await advance(1);
  await emit(snapshot);
  for (let i = 0; i < 3; i++) {
    await advance(15_000);
    await send(": heartbeat\n\n");
    expect(streams).toHaveLength(1);
  }
  await advance(34_999);
  expect(streams).toHaveLength(1);
  await advance(1002);
  expect(streams).toHaveLength(2);
  expect(streams[0].signal?.aborted).toBe(true);
  expect(streams[0].cancel).toHaveBeenCalledTimes(1);
  await emit({ ...snapshot, location: { ...location, eventId: "e2", latitude: 11, sequenceNumber: 2 } });
  expect(screen.getByTestId("map")).toHaveAttribute("data-center", "11,106");
});

it("reports new GPS SSE positions so the dashboard can invalidate an older canonical confirmation", async () => {
  const onGpsUpdate = vi.fn();
  const { advance, emit } = trackingFixture({ onGpsUpdate });
  await advance(1);
  await emit(snapshot);
  expect(onGpsUpdate).toHaveBeenCalledOnce();
  await emit({ ...snapshot, location: { ...location, eventId: "e2", latitude: 11, sequenceNumber: 2 } });
  expect(onGpsUpdate).toHaveBeenCalledTimes(2);
  expect(screen.getByTestId("map")).toHaveAttribute("data-center", "11,106");
});

it("keeps tracking status and actual map positions while hiding raw coordinates", async () => {
  const { advance, emit } = trackingFixture();
  await advance(1);
  await emit(snapshot);
  expect(screen.getByRole("region", { name: "Theo dõi hành trình" })).toBeVisible();
  expect(screen.getByText("Đang cập nhật")).toBeVisible();
  expect(screen.getByTestId("map")).toHaveAttribute("data-center", "10,106");
  expect(screen.getByText("Chưa có dự báo").parentElement).toHaveTextContent("Dự kiến giao: Chưa có dự báo");
  expect(screen.queryByText(/10\.000000|Tọa độ tài xế/)).toBeNull();
});

it("ignores unexpected event names", async () => {
  const { advance, emit } = trackingFixture();
  await advance(1);
  await emit({ ...snapshot, location: { ...location, latitude: 33 } }, "unexpected");
  expect(screen.getByTestId("map")).toBeVisible();
  await emit(snapshot);
  expect(screen.getByTestId("map")).toBeVisible();
});

it("rejects another shipment's initial snapshot and reconnects", async () => {
  const { advance, emit, streams } = trackingFixture();
  await advance(1);
  await emit({ ...snapshot, shipmentId: "other", location: { ...location, shipmentId: "other", latitude: 44 } });
  expect(screen.getByTestId("map")).toBeVisible();
  await advance(1001);
  expect(streams).toHaveLength(2);
  await emit(snapshot);
  expect(screen.getByTestId("map")).toBeVisible();
});

it("retains the live journey point when an older reconnect snapshot repeats persisted history", async () => {
  const { advance, emit, streams } = trackingFixture();
  await advance(1);
  await emit(snapshot);
  expect(screen.getByText(/1 điểm hợp lệ · 1 điểm đã nhận/)).toBeVisible();
  await emit({ ...snapshot, location: { ...location, eventId: "e2", latitude: 11, sequenceNumber: 2 } });
  expect(screen.getByText(/2 điểm hợp lệ · 1 điểm đã nhận/)).toBeVisible();
  await act(async () => streams[0].controller.close());
  await advance(1001);
  expect(streams).toHaveLength(2);
  await emit(snapshot);
  expect(screen.getByTestId("map")).toBeVisible();
  expect(screen.getByText(/2 điểm hợp lệ · 1 điểm đã nhận/)).toBeVisible();
});

it("freezes the terminal status and preserves the GPS journey without duplicating the final point", async () => {
  const { advance, emit, streams } = trackingFixture();
  await advance(1);
  await emit(snapshot);
  const final = { ...snapshot, version: 3, complete: true, currentStatus: "DELIVERED",
    location: { ...location, eventId: "e2", sequenceNumber: 2, latitude: 11 } };
  await emit(final);
  await emit(final, "complete");
  expect(screen.getByText("Đã kết thúc giao hàng")).toBeVisible();
  expect(screen.getByText("Đã giao")).toBeVisible();
  expect(screen.getByText(/2 điểm hợp lệ · 1 điểm đã nhận/)).toBeVisible();
  expect(props.onVersionChange).toHaveBeenLastCalledWith(3, true);
  await advance(60_000);
  expect(streams).toHaveLength(1);
  expect(screen.getByText(/2 điểm hợp lệ · 1 điểm đã nhận/)).toBeVisible();
});

it.each(["enabled", "disabled", "azure"])("retains GPS, journey and Rule ETA with providers %s", async mode => {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", mode);
  const live = { ...location, recordedAt: new Date().toISOString(), receivedAt: new Date().toISOString() };
  const update = { ...snapshot, location: live, etaSource: "rule", etaObservedAt: live.recordedAt,
    estimatedDeliveryAt: new Date(Date.now() + 600_000).toISOString() };
  const fetchMock = vi.fn(async (path: string) => {
    if (path.includes("/journey")) return Response.json({ shipmentId: "s1", points: [live], limit: 100, nextCursor: null });
    if (path.includes("/stream")) return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(update)}\n\n`));
    } }), { headers: { "Content-Type": "text/event-stream" } });
    if (path === "/api/v1/maps/route") return Response.json({
      positions: [[10, 106], [11, 107]], distanceMeters: 1000, durationSeconds: 120,
    });
    return Response.json({ code: "Ok", routes: [{ distance: 1000, duration: 120,
      geometry: { type: "LineString", coordinates: [[106, 10], [107, 11]] } }] });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<TrackingMap {...props} />);
  await screen.findByTestId("map");
  await screen.findByText(/1 điểm hợp lệ · 1 điểm đã nhận/);
  expect(screen.getByText("ETA theo quy tắc")).toBeVisible();
  expect(screen.getByTestId("map")).toBeVisible();
  if (mode === "enabled") {
    expect(screen.getByRole("button", { name: "Fail tiles" })).toBeVisible();
    await screen.findByText(/Tuyến dự kiến:/);
    expect(fetchMock.mock.calls.some(([path]) => path.startsWith("https://router.project-osrm.org/"))).toBe(true);
  } else if (mode === "azure") {
    expect(mountAzureMapLayer).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Fail tiles" })).toBeNull();
    expect(screen.getByText(/Không tải được nền bản đồ/)).toBeVisible();
    await screen.findByText(/Tuyến dự kiến:/);
    expect(fetchMock.mock.calls.some(([path]) => path === "/api/v1/maps/route")).toBe(true);
    expect(fetchMock.mock.calls.every(([path]) => path.startsWith("/api/v1/"))).toBe(true);
  } else {
    expect(screen.queryByRole("button", { name: "Fail tiles" })).toBeNull();
    expect(screen.getByText(/Không tải được nền bản đồ/)).toBeVisible();
    expect(screen.getByText(/GPS và ETA vẫn được cập nhật/)).toBeVisible();
    expect(fetchMock.mock.calls.every(([path]) => path.startsWith("/api/v1/"))).toBe(true);
  }
});

it.each([403, 404])("clears GPS and cancels pending journey when reconnect returns %s", async status => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let journeySignal: AbortSignal | undefined;
  let streams = 0;
  const lost = vi.fn();
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes("/journey")) {
      journeySignal = init?.signal as AbortSignal;
      return new Promise<Response>(() => {});
    }
    if (path.includes("/stream")) {
      if (++streams > 1) return Response.json({}, { status });
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller;
        controller.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`));
      } }), { headers: { "Content-Type": "text/event-stream" } });
    }
    return Response.json({ code: "NoRoute" });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<StrictMode><TrackingMap {...props} onAccessLost={lost} /></StrictMode>);
  await screen.findByTestId("map");
  expect(streams).toBe(1);
  await act(async () => stream.close());
  await waitFor(() => expect(lost).toHaveBeenCalledTimes(1), { timeout: 2500 });
  expect(journeySignal?.aborted).toBe(true);
  expect(screen.queryByTestId("map")).toBeNull();
  expect(screen.queryByRole("region", { name: "Lịch sử hành trình" })).toBeNull();
});

it("stops tracking if journey loses permission, even while SSE is open", async () => {
  let rejectJourney!: (response: Response) => void;
  let streamSignal: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path.includes("/journey")) return new Promise<Response>(resolve => { rejectJourney = resolve; });
    if (path.includes("/stream")) {
      streamSignal = init?.signal as AbortSignal;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`));
      } }), { headers: { "Content-Type": "text/event-stream" } });
    }
    return Response.json({ code: "NoRoute" });
  }));
  render(<TrackingMap {...props} />);
  await screen.findByTestId("map");
  await act(async () => rejectJourney(Response.json({}, { status: 403 })));
  expect(streamSignal?.aborted).toBe(true);
  expect(screen.queryByTestId("map")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Bạn không còn quyền");
});
