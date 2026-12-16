import assert from "node:assert/strict";
import test from "node:test";
import { NotificationStore, NotificationStoreError } from "../src/notification-store";
import type { Pool } from "pg";

const unavailable = { connect: async () => { throw new Error("synthetic-secret@example.invalid"); } } as unknown as Pick<Pool, "connect">;
const store = new NotificationStore(unavailable, Buffer.alloc(32, 1));
test("store rejects short secrets without exposing the secret", () => {
  assert.throws(() => new NotificationStore(unavailable, Buffer.from("private")),
    error => error instanceof NotificationStoreError && error.message === "INVALID_ARGUMENT");
});
test("invalid and skipped events never connect to DB", async () => {
  await assert.rejects(store.createOrFind("{"), { message: "INVALID_EVENT" });
  await assert.rejects(store.createOrFind({
    eventId: "550e8400-e29b-41d4-a716-446655440001", shipmentId: "550e8400-e29b-41d4-a716-446655440002",
    eventType: "SHIPMENT_CREATED", schemaVersion: 1, shipmentVersion: 0, occurredAt: "2026-10-22T10:00:00Z",
    data: { trackingCode: "TEST", customerId: "550e8400-e29b-41d4-a716-446655440003", status: "CREATED" },
  }), { message: "NOT_SEND" });
});
test("invalid IDs and recovery limits do not reach DB", async () => {
  await assert.rejects(store.claim("private"), { message: "INVALID_ARGUMENT" });
  for (const limit of [0, -1, 1.5, 1001, NaN]) {
    await assert.rejects(store.recoverExpired(limit), { message: "INVALID_ARGUMENT" });
  }
});
test("connection failures expose only a fixed code without raw cause", async () => {
  await assert.rejects(store.recoverExpired(), error => {
    assert.ok(error instanceof NotificationStoreError);
    assert.equal(error.code, "STORE_UNAVAILABLE");
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes("synthetic-secret"));
    return true;
  });
});
