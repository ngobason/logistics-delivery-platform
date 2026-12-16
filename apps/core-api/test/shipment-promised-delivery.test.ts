import assert from "node:assert/strict";
import test from "node:test";
import { isPromisedDeliveryAfterCreation } from "../src/shipment-promised-delivery";

const createdAt = new Date("2026-12-16T04:00:00.000Z");

test("allows an omitted or null promised delivery time", () => {
  assert.equal(isPromisedDeliveryAfterCreation(undefined, createdAt), true);
  assert.equal(isPromisedDeliveryAfterCreation(null, createdAt), true);
});

test("accepts a timezone-qualified promise after creation", () => {
  assert.equal(isPromisedDeliveryAfterCreation("2026-12-16T11:00:01+07:00", createdAt), true);
});

test("rejects a promise before or exactly at creation time", () => {
  assert.equal(isPromisedDeliveryAfterCreation("2026-12-16T03:59:59.999Z", createdAt), false);
  assert.equal(isPromisedDeliveryAfterCreation("2026-12-16T04:00:00.000Z", createdAt), false);
});

test("rejects invalid date-time and invalid creation timestamps", () => {
  assert.equal(isPromisedDeliveryAfterCreation("not-a-date", createdAt), false);
  assert.equal(isPromisedDeliveryAfterCreation("2026-12-16T05:00:00.000Z", new Date(Number.NaN)), false);
});
