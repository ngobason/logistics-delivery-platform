import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { locationBatchSchema, locationSchema, isNewer, type LiveLocation } from "../src/gps-contract";
import { readTrackingStream } from "../../frontend/src/tracking-stream";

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
test("SSE parser handles fragmented UTF-8, multiple messages, comments and completion", async () => {
  const data = { shipmentId: randomUUID(), trackingCode: "Việt Nam", version: 1 };
  const bytes = new TextEncoder().encode(`: heartbeat\n\nevent: snapshot\ndata: ${JSON.stringify(data)}\n\nevent: complete\ndata: ${JSON.stringify(data)}\n\n`);
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
    controller.close();
  } });
  const events: string[] = [];
  const complete = await readTrackingStream(new Response(stream), (event, value) => {
    events.push(event); assert.equal(value.trackingCode, "Việt Nam");
  });
  assert.deepEqual(events, ["snapshot", "complete"]);
  assert.equal(complete, true);
});

test("SSE parser cancels a broken response before the UI reconnects", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("event: snapshot\ndata: invalid-json\n\n")); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readTrackingStream(new Response(stream), () => undefined), SyntaxError);
  assert.equal(cancelled, true);
});
