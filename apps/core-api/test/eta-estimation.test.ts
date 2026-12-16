import assert from "node:assert/strict";
import test from "node:test";
import { estimateDeliveryAt } from "../src/eta-estimation";

const now = new Date("2026-12-10T00:00:00.000Z");

test("adds travel time and rounds to the nearest millisecond", () => {
  assert.equal(estimateDeliveryAt(1000, 36, now)?.toISOString(), "2026-12-10T00:01:40.000Z");
  assert.equal(estimateDeliveryAt(1, 7, now)?.toISOString(), "2026-12-10T00:00:00.514Z");
  assert.equal(estimateDeliveryAt(1, 13, now)?.toISOString(), "2026-12-10T00:00:00.277Z");
});

test("allows zero distance and both ends of the speed band", () => {
  assert.equal(estimateDeliveryAt(0, 36, now)?.getTime(), now.getTime());
  assert.equal(estimateDeliveryAt(1000, 5, now)?.toISOString(), "2026-12-10T00:12:00.000Z");
  assert.equal(estimateDeliveryAt(1000, 120, now)?.toISOString(), "2026-12-10T00:00:30.000Z");
});

test("returns no ETA for unavailable or unusable speeds", () => {
  for (const speed of [undefined, null, 0, -5, 4.99, 120.01, Number.NaN, Infinity]) {
    assert.equal(estimateDeliveryAt(1000, speed, now), null);
  }
});

test("returns no ETA for unusable distance, evaluation time, or result", () => {
  for (const distance of [null, -1, Number.NaN, Infinity, Number.MAX_VALUE]) {
    assert.equal(estimateDeliveryAt(distance, 36, now), null);
  }
  assert.equal(estimateDeliveryAt(1000, 36, new Date(Number.NaN)), null);
  assert.equal(estimateDeliveryAt(1000, 36, new Date(8_640_000_000_000_000)), null);
});
