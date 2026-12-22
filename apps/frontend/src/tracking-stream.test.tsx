import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { EtaDisplay } from "./EtaDisplay";
import { readTrackingStream, reconcileTrackingSnapshot, type TrackingSnapshot } from "./tracking-stream";

afterEach(cleanup);
const at = Date.parse("2026-12-20T10:00:00Z");
const initial: TrackingSnapshot = { shipmentId: "shipment", trackingCode: "SYNTHETIC", currentStatus: "IN_TRANSIT", version: 2,
  driverId: "driver", estimatedDeliveryAt: new Date(at + 60_000).toISOString(), etaSource: "ai", etaObservedAt: new Date(at).toISOString(),
  location: { eventId: "event", driverId: "driver", shipmentId: "shipment", recordedAt: new Date(at).toISOString(),
    receivedAt: new Date(at).toISOString(), latitude: 10, longitude: 106, sequenceNumber: 1 }, stale: false, complete: false };

it("SSE parsing and reconciliation replace source/ETA/observation atomically, including scheduled fallback", async () => {
  let current: TrackingSnapshot | null = null;
  const view = render(<span />);
  for (const frame of [initial, { ...initial, etaSource: "rule" as const },
    { ...initial, estimatedDeliveryAt: null, etaSource: "unavailable" as const, etaObservedAt: null }]) {
    const response = new Response(`event: snapshot\ndata: ${JSON.stringify(frame)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    await readTrackingStream(response, (_event, data) => {
      current = reconcileTrackingSnapshot(current, data);
      view.rerender(<EtaDisplay {...current} now={at} />);
    });
    expect(screen.getByText(frame.etaSource === "ai" ? "ETA do AI dự báo" : frame.etaSource === "rule" ? "ETA theo quy tắc" : "ETA chưa khả dụng")).toBeVisible();
  }
});

it("new GPS pushes retain original ETA provenance; an older reconnect cannot relabel a newer observation", () => {
  const push = { ...initial, location: { ...initial.location!, eventId: "new-event", sequenceNumber: 2, recordedAt: new Date(at + 1000).toISOString() } };
  const next = reconcileTrackingSnapshot(initial, push);
  expect(next.etaObservedAt).toBe(initial.etaObservedAt); expect(next.location?.eventId).toBe("new-event");
  const provenance = render(<EtaDisplay {...next} now={at + 1000} showObservation />);
  expect(screen.getByText(`(GPS lúc ${new Date(at).toLocaleString("vi-VN")})`)).toBeVisible(); provenance.unmount();
  const newerEta = { ...next, etaObservedAt: new Date(at + 1000).toISOString(), estimatedDeliveryAt: new Date(at + 90_000).toISOString() };
  const reconnected = reconcileTrackingSnapshot(newerEta, { ...initial, etaSource: "rule" });
  expect(reconnected.location?.eventId).toBe("new-event"); expect(reconnected.etaSource).toBe("ai");
  expect(reconnected.etaObservedAt).toBe(newerEta.etaObservedAt); expect(reconnected.estimatedDeliveryAt).toBe(newerEta.estimatedDeliveryAt);
  const view = render(<EtaDisplay {...next} now={at + 30_001} />);
  expect(screen.queryByText("ETA do AI dự báo")).toBeNull(); expect(screen.getByText("ETA chưa khả dụng")).toBeVisible(); view.unmount();
});

it("assignment/new-version transitions replace metadata; terminal state cannot be resurrected by late frames", () => {
  const assigned = { ...initial, version: 3, driverId: "new-driver", estimatedDeliveryAt: null, etaSource: "unavailable" as const, etaObservedAt: null };
  expect(reconcileTrackingSnapshot(initial, assigned)).toEqual(assigned);
  expect(reconcileTrackingSnapshot(assigned, initial)).toEqual(assigned);
  const terminal = reconcileTrackingSnapshot(assigned, { ...assigned, currentStatus: "DELIVERED", complete: true,
    estimatedDeliveryAt: initial.estimatedDeliveryAt, etaSource: "ai" });
  expect(terminal.estimatedDeliveryAt).toBeNull(); expect(terminal.etaObservedAt).toBeNull();
  expect(reconcileTrackingSnapshot(terminal, initial)).toEqual(terminal);
});

it.each(["{", JSON.stringify({ ...initial, location: { ...initial.location, latitude: "wrong" } })])(
  "rejects malformed SSE payload and cancels the reader (%s)", async payload => {
    const cancel = vi.fn();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream({
      start(controller) { stream = controller; controller.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${payload}\n\n`)); },
      cancel,
    }), { headers: { "Content-Type": "text/event-stream" } });
    const receive = vi.fn(() => stream.close());
    await expect(readTrackingStream(response, receive)).rejects.toThrow();
    expect(receive).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

it("rejects a successful non-SSE response", async () => {
  const receive = vi.fn();
  await expect(readTrackingStream(Response.json(initial), receive)).rejects.toThrow();
  expect(receive).not.toHaveBeenCalled();
});

it("rejects a complete event for an active shipment", async () => {
  const receive = vi.fn();
  await expect(readTrackingStream(new Response(`event: complete\ndata: ${JSON.stringify(initial)}\n\n`,
    { headers: { "Content-Type": "text/event-stream" } }), receive)).rejects.toThrow();
  expect(receive).not.toHaveBeenCalled();
});
