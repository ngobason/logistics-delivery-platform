import { StrictMode, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TrackingMap } from "./TrackingMap";

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: ReactNode }) => <div data-testid="map">{children}</div>,
  Marker: () => null, Popup: () => null, Polyline: () => null, CircleMarker: () => null,
  TileLayer: ({ eventHandlers }: { eventHandlers: { tileerror: () => void } }) => <button onClick={eventHandlers.tileerror}>Fail tiles</button>,
  useMap: () => ({ fitBounds() {}, setView() {}, on() {}, off() {}, invalidateSize() {}, getContainer: () => document.createElement("div") }),
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const props = { shipmentId: "s1", token: "fixture", destination: { address: "Điểm giao", coordinates: { latitude: 10, longitude: 106 } }, onVersionChange: vi.fn() };
const location = { eventId: "e1", shipmentId: "s1", driverId: "d1", latitude: 10, longitude: 106,
  recordedAt: new Date().toISOString(), receivedAt: new Date().toISOString(), sequenceNumber: 1 };
const snapshot = { shipmentId: "s1", trackingCode: "FIXTURE", currentStatus: "IN_TRANSIT", version: 2,
  driverId: "d1", location, stale: false, complete: false, estimatedDeliveryAt: null };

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
  await screen.findByText(/Tọa độ tài xế/);
  expect(streams).toBe(1);
  await act(async () => stream.close());
  await waitFor(() => expect(lost).toHaveBeenCalledTimes(1), { timeout: 2500 });
  expect(journeySignal?.aborted).toBe(true);
  expect(screen.queryByText(/Tọa độ tài xế/)).toBeNull();
  expect(screen.queryByTestId("map")).toBeNull();
  expect(screen.queryByRole("region", { name: "Hành trình GPS thực tế" })).toBeNull();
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
  await screen.findByText(/Tọa độ tài xế/);
  await act(async () => rejectJourney(Response.json({}, { status: 403 })));
  expect(streamSignal?.aborted).toBe(true);
  expect(screen.queryByTestId("map")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Bạn không còn quyền");
});
