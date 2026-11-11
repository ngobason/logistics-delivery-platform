import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLateDelivery } from "../src/late-delivery";

const promisedDeliveryAt = new Date("2026-11-11T12:00:00.000Z");
const beforePromise = new Date("2026-11-11T11:00:00.000Z");

test("reports a normal shipment without late risk or overdue status", () => {
  assert.deepEqual(
    evaluateLateDelivery(
      {
        currentStatus: "IN_TRANSIT",
        estimatedDeliveryAt: new Date("2026-11-11T11:30:00.000Z"),
        promisedDeliveryAt,
      },
      beforePromise
    ),
    { lateRisk: false, isOverdue: false }
  );
});

test("reports late risk when ETA is after the promised time", () => {
  assert.deepEqual(
    evaluateLateDelivery(
      {
        currentStatus: "IN_TRANSIT",
        estimatedDeliveryAt: new Date("2026-11-11T12:30:00.000Z"),
        promisedDeliveryAt,
      },
      beforePromise
    ),
    { lateRisk: true, isOverdue: false }
  );
});

test("reports overdue when now is after the promised time", () => {
  assert.deepEqual(
    evaluateLateDelivery(
      {
        currentStatus: "IN_TRANSIT",
        estimatedDeliveryAt: null,
        promisedDeliveryAt,
      },
      new Date("2026-11-11T12:00:01.000Z")
    ),
    { lateRisk: false, isOverdue: true }
  );
});

test("does not report late conditions for terminal shipments", () => {
  for (const currentStatus of ["DELIVERED", "FAILED_DELIVERY"]) {
    assert.deepEqual(
      evaluateLateDelivery(
        {
          currentStatus,
          estimatedDeliveryAt: new Date("2026-11-11T13:00:00.000Z"),
          promisedDeliveryAt,
        },
        new Date("2026-11-11T13:00:00.000Z")
      ),
      { lateRisk: false, isOverdue: false }
    );
  }
});

test("does not infer late risk when timestamps are missing", () => {
  assert.deepEqual(
    evaluateLateDelivery(
      {
        currentStatus: "IN_TRANSIT",
        estimatedDeliveryAt: null,
        promisedDeliveryAt: null,
      },
      new Date("2026-11-11T13:00:00.000Z")
    ),
    { lateRisk: false, isOverdue: false }
  );
});

test("does not mark a shipment overdue when now equals the promised time", () => {
  assert.deepEqual(
    evaluateLateDelivery(
      {
        currentStatus: "IN_TRANSIT",
        estimatedDeliveryAt: promisedDeliveryAt,
        promisedDeliveryAt,
      },
      promisedDeliveryAt
    ),
    { lateRisk: false, isOverdue: false }
  );
});
