import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { locationBatchSchema, locationSchema, isNewer, type LiveLocation } from "../src/gps-contract";
import { readTrackingStream, type TrackingSnapshot } from "../../frontend/src/tracking-stream";

const point = { eventId: randomUUID(), latitude: 21, longitude: 105, sequenceNumber: 1, recordedAt: "2026-10-29T10:00:00+07:00" };
test("GPS schema validates coordinates, sequences, batch bounds and normalizes timezone", () => {
  assert.equal(locationSchema.parse(point).recordedAt, "2026-10-29T03:00:00.000Z");
  for (const change of [{ latitude: 91 }, { longitude: -181 }, { sequenceNumber: -1 },
    { sequenceNumber: Number.MAX_SAFE_INTEGER + 1 }, { heading: 360 }, { heading: 1.2 },
    { speedKmh: -1 }, { recordedAt: "yesterday" }, { driverId: randomUUID() }]) {
    assert.equal(locationSchema.safeParse({ ...point, ...change }).success, false);
  }
  assert.equal(locationBatchSchema.safeParse({ events: [] }).success, false);
  assert.equal(locationBatchSchema.safeParse({ events: Array(101).fill(point) }).success, false);
  assert.equal(locationBatchSchema.safeParse({ events: Array(100).fill(point) }).success, true);
});
test("offline points cannot replace current position; device sequence may restart on a newer timestamp", () => {
  const current: LiveLocation = { ...locationSchema.parse(point), driverId: randomUUID(), shipmentId: null, receivedAt: point.recordedAt };
  assert.equal(isNewer({ ...current, recordedAt: "2026-10-29T02:00:00Z", sequenceNumber: 100 }, current), false);
  assert.equal(isNewer({ ...current, recordedAt: "2026-10-29T04:00:00Z", sequenceNumber: 0 }, current), true);
  assert.equal(isNewer({ ...current, sequenceNumber: 2 }, current), true);
  assert.equal(isNewer(current, current), false);
});
const shipmentId = randomUUID();
const driverId = randomUUID();
const active: TrackingSnapshot = {
  shipmentId, trackingCode: "Việt Nam", currentStatus: "IN_TRANSIT", version: 1,
  driverId, estimatedDeliveryAt: "2026-10-29T04:00:00.000Z", etaSource: "rule",
  etaObservedAt: "2026-10-29T03:00:00.000Z",
  location: { ...point, shipmentId, driverId, recordedAt: "2026-10-29T03:00:00.000Z",
    receivedAt: "2026-10-29T03:00:01.000Z", speedKmh: null, heading: null },
  stale: false, complete: false,
};
const sseHeaders = { "Content-Type": "text/event-stream; charset=utf-8" };

test("SSE parser handles fragmented UTF-8, multiple messages, comments and completion", async () => {
  const terminal: TrackingSnapshot = { ...active, currentStatus: "DELIVERED", version: 2,
    estimatedDeliveryAt: null, etaSource: "unavailable", etaObservedAt: null, complete: true, stale: true };
  const noLocation: TrackingSnapshot = { ...active, location: null, stale: true,
    estimatedDeliveryAt: null, etaSource: "unavailable", etaObservedAt: null };
  const frames = [noLocation, active, terminal, terminal];
  const events = ["snapshot", "snapshot", "snapshot", "complete"];
  const bytes = new TextEncoder().encode("retry: 3000\n\n: heartbeat\n\n" + frames.map((frame, index) =>
    `id: ${frame.version}:${frame.location?.eventId ?? "none"}\nevent: ${events[index]}\ndata: ${JSON.stringify(frame)}\n\n`).join(""));
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
    controller.close();
  } });
  const received: { event: string; value: TrackingSnapshot }[] = [];
  let activity = 0;
  const complete = await readTrackingStream(new Response(stream, { headers: sseHeaders }), (event, value) => {
    received.push({ event, value });
  }, { shipmentId, onActivity: () => { activity++; } });
  assert.deepEqual(received, frames.map((value, index) => ({ event: events[index], value })));
  assert.equal(activity, frames.length + 1);
  assert.equal(complete, true);
});

test("SSE parser cancels a broken response before the UI reconnects", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("event: snapshot\ndata: invalid-json\n\n")); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readTrackingStream(new Response(stream, { headers: sseHeaders }), () => undefined), SyntaxError);
  assert.equal(cancelled, true);
});

test("SSE parser rejects missing and mismatched locations before delivering a snapshot", async () => {
  for (const invalid of [
    { ...active, location: undefined },
    { ...active, location: { ...active.location, shipmentId: randomUUID() } },
    { ...active, location: { ...active.location, driverId: randomUUID() } },
  ]) {
    const response = new Response(`event: snapshot\ndata: ${JSON.stringify(invalid)}\n\n`, { headers: sseHeaders });
    let delivered = false;
    await assert.rejects(readTrackingStream(response, () => { delivered = true; }, { shipmentId }),
      /Dữ liệu theo dõi không hợp lệ/);
    assert.equal(delivered, false);
  }
});
