import assert from "node:assert/strict";
import test from "node:test";
import { evaluateNotificationPolicy } from "../src/notification-policy";

const id = "550e8400-e29b-41d4-a716-446655440001";
const base = {
  eventId: id, schemaVersion: 1, shipmentId: id, shipmentVersion: 0,
  occurredAt: "2026-10-22T10:00:00Z",
};
const created = { ...base, eventType: "SHIPMENT_CREATED", data: { trackingCode: "SHP-TEST", customerId: id, status: "CREATED" } };
const assigned = { ...base, shipmentVersion: 1, eventType: "DRIVER_ASSIGNED", data: { driverId: id, previousStatus: "CREATED", newStatus: "ASSIGNED" } };
function status(toStatus = "PICKED_UP", reason: unknown = null) {
  const fromStatus = toStatus === "PICKED_UP" ? "ASSIGNED" : toStatus === "IN_TRANSIT" ? "PICKED_UP" : "IN_TRANSIT";
  return { ...base, shipmentVersion: 2, eventType: "SHIPMENT_STATUS_CHANGED", data: { fromStatus, toStatus, actorId: id, reason } };
}

test("internal trigger envelopes select their milestones and reject extra payload data", () => {
  for (const eventType of ["NOTIFICATION_NEAR_DESTINATION", "NOTIFICATION_LATE_RISK"] as const) {
    const event = { ...base, eventType, data: {} };
    const decision = evaluateNotificationPolicy(event);
    assert.equal(decision.action, "SEND");
    if (decision.action === "SEND") assert.equal(decision.milestone, eventType);
    assert.equal(evaluateNotificationPolicy({ ...event, data: { latitude: 20 } }).action, "INVALID");
    assert.equal(evaluateNotificationPolicy({ ...event, email: "fixture@example.invalid" }).action, "INVALID");
  }
});

test("valid creation skips; valid assignment selects SEND, including JSON text", () => {
  assert.equal(evaluateNotificationPolicy(created).action, "SKIP");
  assert.equal(evaluateNotificationPolicy(assigned).action, "SEND");
  assert.deepEqual(evaluateNotificationPolicy(JSON.stringify(assigned)), evaluateNotificationPolicy(assigned));
});

for (const [toStatus, action] of [
  ["PICKED_UP", "SEND"], ["DELIVERED", "SEND"], ["FAILED_DELIVERY", "SEND"],
  ["CREATED", "SKIP"], ["ASSIGNED", "SKIP"], ["IN_TRANSIT", "SKIP"],
]) {
  test(`status ${toStatus} selects ${action} (schema policy does not revalidate transitions)`, () => {
    assert.equal(evaluateNotificationPolicy(status(toStatus)).action, action);
  });
}

for (const reason of [null, "Synthetic delivery failure", ""]) {
  test(`failure reason ${JSON.stringify(reason)} follows null/string contract`, () => {
    const result = evaluateNotificationPolicy(status("FAILED_DELIVERY", reason));
    assert.equal(result.action, "SEND");
    if (result.action === "SEND" && result.event.eventType === "SHIPMENT_STATUS_CHANGED") {
      assert.equal(result.event.data.reason, reason);
    }
  });
}

for (const input of [undefined, null, false, 1, [], "null", "[]", '"text"', "{", ""]) {
  test(`rejects invalid JSON/root ${JSON.stringify(input)}`, () => {
    assert.equal(evaluateNotificationPolicy(input).action, "INVALID");
  });
}

for (const field of Object.keys(created)) {
  test(`requires envelope field ${field}`, () => {
    const input: Record<string, unknown> = { ...created };
    delete input[field];
    const result = evaluateNotificationPolicy(input);
    assert.equal(result.action, "INVALID");
    if (result.action === "INVALID") assert.ok(result.issues.some(issue => issue.field === field));
  });
}

for (const [field, values] of Object.entries({
  eventId: ["not-uuid", "", 12, null],
  shipmentId: ["not-uuid", "", 12, null],
  schemaVersion: [0, 2, 1.5, "1", null],
  shipmentVersion: [-1, 1.5, "0", null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1],
  eventType: ["LATE_RISK", "TRACKING_LOCATION_UPDATED", "shipment.created", "", null, 1],
  occurredAt: ["", "today", "2026-02-30T10:00:00Z", "2026-10-22", "2026-10-22T10:00:00", "2026-10-22T10:00:00+07:00", "2026-10-22T25:00:00Z", 0, null],
  data: [null, [], "data", 1],
})) {
  for (const [index, value] of values.entries()) {
    test(`rejects invalid ${field} case ${index}`, () => {
      assert.equal(evaluateNotificationPolicy({ ...created, [field]: value }).action, "INVALID");
    });
  }
}

for (const event of [created, assigned, status()]) {
  for (const field of Object.keys(event.data)) {
    test(`${event.eventType} requires data.${field}`, () => {
      const data: Record<string, unknown> = { ...event.data };
      delete data[field];
      assert.equal(evaluateNotificationPolicy({ ...event, data }).action, "INVALID");
    });
    test(`${event.eventType} rejects wrong type data.${field}`, () => {
      assert.equal(evaluateNotificationPolicy({ ...event, data: { ...event.data, [field]: 42 } }).action, "INVALID");
    });
  }
}

for (const [event, field, value] of [
  [created, "customerId", "not-uuid"], [created, "status", "ASSIGNED"],
  [assigned, "driverId", "not-uuid"], [assigned, "previousStatus", "PICKED_UP"],
  [assigned, "newStatus", "DELIVERED"], [status(), "actorId", "not-uuid"],
  [status(), "fromStatus", "UNKNOWN"], [status(), "toStatus", "LATE_RISK"],
  [status(), "reason", {}], [status(), "reason", []],
] as const) {
  test(`rejects ${event.eventType} invalid data.${field} value ${JSON.stringify(value)}`, () => {
    assert.equal(evaluateNotificationPolicy({ ...event, data: { ...event.data, [field]: value } }).action, "INVALID");
  });
}

test("accepts UTC timestamps with fractional seconds and zero UTC offset", () => {
  for (const occurredAt of ["2026-10-22T10:00:00.123Z", "2026-10-22T10:00:00+00:00", "2024-02-29T23:59:59Z"]) {
    assert.equal(evaluateNotificationPolicy({ ...assigned, occurredAt }).action, "SEND");
  }
});

test("additive fields remain compatible but are not propagated", () => {
  const result = evaluateNotificationPolicy({ ...assigned, futureField: "extension", data: { ...assigned.data, futureField: true } });
  assert.deepEqual(result, evaluateNotificationPolicy(assigned));
});

test("policy is deterministic and does not mutate input", () => {
  const input = Object.freeze({ ...assigned, data: Object.freeze({ ...assigned.data }) });
  const before = JSON.stringify(input);
  assert.deepEqual(evaluateNotificationPolicy(input), evaluateNotificationPolicy(input));
  assert.equal(JSON.stringify(input), before);
});

test("INVALID diagnostics never expose raw input, contact data, reason or extra keys", () => {
  const marker = "synthetic-sensitive-marker";
  const input = {
    ...status("FAILED_DELIVERY", marker), eventId: marker, occurredAt: marker,
    eventType: marker, [marker]: marker, email: `${marker}@example.invalid`, token: marker,
  };
  for (const candidate of [input, { ...input, eventType: "SHIPMENT_STATUS_CHANGED", data: { ...input.data, actorId: marker } }, `{"token":"${marker}"`]) {
    const result = evaluateNotificationPolicy(candidate);
    assert.equal(result.action, "INVALID");
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.ok(!("event" in result));
  }
});
