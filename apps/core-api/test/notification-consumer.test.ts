import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { ConsumeMessage, ConfirmChannel } from "amqplib";
import { NotificationConsumer, processNotification, type ConsumerDependencies } from "../src/notification-worker";
import { NotificationStoreError, type Delivery } from "../src/notification-store";
import { MockNotificationProvider, type MockOutcome } from "../src/notification-provider";
import { projectNotificationInbox } from "../src/notification-inbox";

const id = "550e8400-e29b-41d4-a716-446655440001";
const event = { eventId: id, eventType: "DRIVER_ASSIGNED", shipmentId: id, schemaVersion: 1,
  shipmentVersion: 1, occurredAt: "2026-10-22T10:00:00Z", data: { driverId: id, previousStatus: "CREATED", newStatus: "ASSIGNED" } };
const created = { ...event, eventType: "SHIPMENT_CREATED", data: { customerId: id, trackingCode: "TEST", status: "CREATED" } };
function statusEvent(fromStatus: string, toStatus: string) {
  return { ...event, eventType: "SHIPMENT_STATUS_CHANGED", data: { fromStatus, toStatus, actorId: id, reason: null } };
}
function fixture(outcome: MockOutcome = "SUCCESS") {
  const row: Delivery = { id, event_id: id, customer_id: id, event_digest: "test", status: "PENDING", attempt_count: 0, claim_token: null, lease_until: null };
  const calls: string[] = [];
  const deps: ConsumerDependencies = {
    db: { query: async () => ({ rows: [{ customer_id: id, user_id: id, role: "CUSTOMER", is_active: true, email: "test@example.invalid" }] }) },
    provider: new MockNotificationProvider([outcome]),
    store: {
      recoverExpired: async () => 0,
      createOrFind: async () => row,
      claim: async () => { calls.push("claim"); return { delivery: row, token: id, attemptId: id }; },
      markCallStarted: async () => { calls.push("CALL_STARTED"); },
      heartbeat: async () => undefined,
      saveOutcome: async (_id, _token, result) => { calls.push(result); },
    },
  };
  return { deps, row, calls };
}
const config = { enabled: true, environment: "test" as const, prefetch: 3, reconnectMs: 100 };
class FakeChannel extends EventEmitter {
  callback?: (msg: ConsumeMessage | null) => void;
  acks = 0; cancels = 0; prefetchValue = 0; noAck?: boolean;
  async prefetch(n: number) { this.prefetchValue = n; }
  async consume(_queue: string, fn: (msg: ConsumeMessage | null) => void, options: { noAck: boolean }) {
    this.callback = fn; this.noAck = options.noAck; return { consumerTag: "test-consumer" };
  }
  async cancel() { this.cancels++; }
  ack() { this.acks++; }
  deliver(input: unknown) { this.callback?.({ content: Buffer.from(typeof input === "string" ? input : JSON.stringify(input)) } as ConsumeMessage); }
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) { assert.ok(Date.now() < deadline, "consumer state deadline"); await delay(5); }
}

test("SKIP and SENT return ACK, duplicate SENT never calls provider or queries recipient", async () => {
  const f = fixture();
  assert.deepEqual(await processNotification(created, f.deps), { action: "ACK", reason: "SKIP" });
  f.row.status = "SENT";
  f.deps.db.query = async () => { assert.fail("duplicate SENT must not query recipient"); };
  assert.deepEqual(await processNotification(event, f.deps), { action: "ACK", reason: "SENT" });
  assert.deepEqual(f.calls, []);
});
test("inbox receives eligible events before provider failure, including transit without a provider call", async () => {
  const f = fixture("PERMANENT_FAILURE");
  f.deps.projectInbox = validated => projectNotificationInbox({
    async query(_sql, values) {
      f.calls.push(String(values[2]));
      return { rows: [] };
    },
  }, validated);
  assert.equal((await processNotification(statusEvent("ASSIGNED", "PICKED_UP"), f.deps)).reason, "PERMANENT_FAILURE");
  assert.deepEqual(f.calls, ["PICKED_UP", "claim", "CALL_STARTED", "PERMANENT_FAILURE"]);
  assert.equal((await processNotification(statusEvent("PICKED_UP", "IN_TRANSIT"), f.deps)).reason, "SKIP");
  assert.equal(f.calls.at(-1), "IN_TRANSIT");
  assert.equal((await processNotification(event, f.deps)).reason, "PERMANENT_FAILURE");
  assert.equal(f.calls.includes("DRIVER_ASSIGNED"), false);
  const beforeNear = f.calls.length;
  assert.equal((await processNotification({
    ...event, eventType: "NOTIFICATION_NEAR_DESTINATION", data: {},
  }, f.deps)).reason, "PERMANENT_FAILURE");
  assert.deepEqual(f.calls.slice(beforeNear), ["NEAR_DESTINATION", "claim", "CALL_STARTED", "PERMANENT_FAILURE"]);
  f.deps.projectInbox = async () => { throw new Error("database unavailable"); };
  assert.equal((await processNotification(statusEvent("IN_TRANSIT", "DELIVERED"), f.deps)).action, "DEFER");
  assert.equal((f.deps.provider as MockNotificationProvider).calls.length, 3);
});
test("near-destination projection completes before a provider journal duplicate can ACK", async () => {
  const f = fixture();
  const near = { ...event, eventType: "NOTIFICATION_NEAR_DESTINATION", data: {} };
  let failProjection = true;
  f.deps.projectInbox = async validated => {
    assert.deepEqual(validated, near);
    f.calls.push("project");
    if (failProjection) throw new Error("inbox unavailable");
  };
  f.deps.store.createOrFind = async () => {
    f.calls.push("journal");
    throw new NotificationStoreError("DUPLICATE_TRIGGER");
  };

  assert.deepEqual(await processNotification(near, f.deps), { action: "DEFER", reason: "PROCESSING_FAILED" });
  assert.deepEqual(f.calls, ["project"]);
  failProjection = false;
  assert.deepEqual(await processNotification(near, f.deps), { action: "ACK", reason: "DUPLICATE_TRIGGER" });
  assert.deepEqual(f.calls, ["project", "project", "journal"]);
  assert.equal((f.deps.provider as MockNotificationProvider).calls.length, 0);
});
for (const outcome of ["SUCCESS", "TRANSIENT_FAILURE", "PERMANENT_FAILURE", "TIMEOUT"] as const) {
  test(`provider ${outcome}: journal first, ACK only after successful commit`, async () => {
    const f = fixture(outcome);
    const result = await processNotification(event, f.deps);
    assert.equal(result.action, outcome === "SUCCESS" ? "ACK" : "DEFER");
    assert.deepEqual(f.calls, ["claim", "CALL_STARTED", outcome === "TIMEOUT" ? "UNKNOWN" : outcome]);
    assert.equal((f.deps.provider as MockNotificationProvider).calls.length, 1);
  });
}
for (const status of ["PROCESSING", "RETRY_WAIT", "DEAD", "UNKNOWN"] as const) {
  test(`${status} never ACKs or starts another provider call`, async () => {
    const f = fixture(); f.row.status = status;
    assert.deepEqual(await processNotification(event, f.deps), { action: "DEFER", reason: status });
    assert.deepEqual(f.calls, []);
  });
}
test("INVALID, recipient and lookup errors defer without provider calls or unsafe diagnostics", async () => {
  const f = fixture();
  assert.deepEqual(await processNotification('{"private":"synthetic-marker"', f.deps), { action: "DEFER", reason: "INVALID" });
  f.deps.db.query = async () => ({ rows: [] });
  assert.equal((await processNotification(event, f.deps)).reason, "RECIPIENT_ERROR");
  f.deps.db.query = async () => { throw new Error("synthetic-marker"); };
  const result = await processNotification(event, f.deps);
  assert.deepEqual(result, { action: "DEFER", reason: "LOOKUP_ERROR" });
  assert.ok(!JSON.stringify(result).includes("synthetic-marker")); assert.deepEqual(f.calls, []);
});
for (const operation of ["createOrFind", "claim", "markCallStarted", "saveOutcome"] as const) {
  test(`DB failure at ${operation} defers; post-call failure never invokes provider again`, async () => {
    const f = fixture();
    f.deps.store[operation] = async () => { throw new NotificationStoreError("STORE_UNAVAILABLE"); };
    assert.equal((await processNotification(event, f.deps)).action, "DEFER");
    assert.equal((f.deps.provider as MockNotificationProvider).calls.length, operation === "saveOutcome" ? 1 : 0);
  });
}
test("event conflict, stale claim, concurrent claim and recipient change all defer", async () => {
  for (const code of ["EVENT_ID_CONFLICT", "STALE_CLAIM"] as const) {
    const f = fixture(); f.deps.store.createOrFind = async () => { throw new NotificationStoreError(code); };
    assert.equal((await processNotification(event, f.deps)).reason, code);
  }
  const f = fixture(); f.deps.store.claim = async () => null;
  assert.equal((await processNotification(event, f.deps)).reason, "CONCURRENT_CLAIM");
  f.row.customer_id = "550e8400-e29b-41d4-a716-446655440002";
  assert.equal((await processNotification(event, f.deps)).reason, "RECIPIENT_CHANGED");
});
test("provider throw is UNKNOWN, and ended sessions cannot start a provider call", async () => {
  const f = fixture(); f.deps.provider.send = async () => { throw new Error("synthetic-private"); };
  assert.deepEqual(await processNotification(event, f.deps), { action: "DEFER", reason: "UNKNOWN" });
  const stopped = fixture();
  assert.equal((await processNotification(event, stopped.deps, () => false)).reason, "SESSION_ENDED");
  assert.deepEqual(stopped.calls, []);
});
test("manual ACK, configured prefetch, PAUSED latch and explicit restart", async () => {
  const f = fixture(); const channels: FakeChannel[] = [];
  const worker = new NotificationConsumer(f.deps, config, () => {
    const ch = new FakeChannel(); channels.push(ch);
    return { connect: async () => ch as unknown as ConfirmChannel, close: async () => { ch.emit("close"); } };
  });
  await worker.start();
  assert.equal(channels[0].prefetchValue, 3); assert.equal(channels[0].noAck, false);
  channels[0].deliver(created); await until(() => channels[0].acks === 1);
  channels[0].deliver("{"); await until(() => worker.state === "PAUSED");
  assert.equal(channels[0].acks, 1); assert.ok(channels[0].cancels > 0);
  channels[0].emit("close"); await delay(150);
  assert.equal(channels.length, 1); // no poison-message reconnect loop
  await worker.stop(); await worker.start(); assert.equal(channels.length, 2); await worker.stop();
});
test("channel close reconnects with fresh channel; shutdown cancels reconnect timer", async () => {
  const f = fixture(); const channels: FakeChannel[] = [];
  const worker = new NotificationConsumer(f.deps, config, () => {
    const ch = new FakeChannel(); channels.push(ch);
    return { connect: async () => ch as unknown as ConfirmChannel, close: async () => { ch.emit("close"); } };
  });
  await worker.start(); channels[0].emit("error", new Error("private"));
  await until(() => channels.length === 2 && worker.state === "RUNNING");
  channels[1].emit("close"); await worker.stop(); await delay(150);
  assert.equal(worker.state, "STOPPED"); assert.equal(channels.length, 2);
});
test("graceful shutdown drains in-flight outcome and ACK before closing channel", async () => {
  const f = fixture(); let release!: () => void; let called = false; let closed = false;
  f.deps.provider.send = async () => { called = true; await new Promise<void>(resolve => { release = resolve; }); return { status: "SUCCESS", providerMessageId: "mock" }; };
  const ch = new FakeChannel();
  const worker = new NotificationConsumer(f.deps, config, () => ({ connect: async () => ch as unknown as ConfirmChannel, close: async () => { closed = true; } }));
  await worker.start(); ch.deliver(event); await until(() => called);
  const stopping = worker.stop(); assert.equal(closed, false);
  release(); await stopping;
  assert.equal(ch.acks, 1); assert.equal(closed, true); assert.equal(worker.state, "STOPPED");
});
test("default/production consumption is blocked before connecting", async () => {
  for (const c of [{ ...config, enabled: false }, { ...config, environment: "production" as const }]) {
    const worker = new NotificationConsumer(fixture().deps, c, () => { assert.fail("must not connect"); });
    await assert.rejects(worker.start(), { message: "CONSUMER_NOT_ENABLED_FOR_THIS_STAGE" });
  }
});

test("late outcome after disconnect never ACKs an old or replacement channel", async () => {
  const f = fixture(); let release!: () => void; let called = false;
  f.deps.provider.send = async () => { called = true; await new Promise<void>(resolve => { release = resolve; }); return { status: "SUCCESS", providerMessageId: "mock" }; };
  const channels: FakeChannel[] = [];
  const worker = new NotificationConsumer(f.deps, config, () => {
    const ch = new FakeChannel(); channels.push(ch);
    return { connect: async () => ch as unknown as ConfirmChannel, close: async () => { ch.emit("close"); } };
  });
  await worker.start(); channels[0].deliver(event); await until(() => called);
  channels[0].emit("close"); await until(() => channels.length === 2 && worker.state === "RUNNING");
  release(); await until(() => f.calls.includes("SUCCESS")); await worker.stop();
  assert.equal(channels[0].acks, 0); assert.equal(channels[1].acks, 0);
});

test("shutdown deadline closes the channel even when an in-flight DB operation stalls", async () => {
  const f = fixture(); let release!: () => void; let saving = false; let closed = false;
  f.deps.store.saveOutcome = async () => { saving = true; await new Promise<void>(resolve => { release = resolve; }); };
  const ch = new FakeChannel();
  const worker = new NotificationConsumer(f.deps, { ...config, shutdownMs: 20 }, () => ({
    connect: async () => ch as unknown as ConfirmChannel, close: async () => { closed = true; ch.emit("close"); },
  }));
  await worker.start(); ch.deliver(event); await until(() => saving);
  await worker.stop(); assert.equal(closed, true); assert.equal(ch.acks, 0);
  release(); await delay(10); assert.equal(ch.acks, 0);
});

test("provider deadline records UNKNOWN for a provider that never settles", { timeout: 15000 }, async () => {
  const f = fixture(); f.deps.provider.send = () => new Promise(() => undefined);
  assert.deepEqual(await processNotification(event, f.deps), { action: "DEFER", reason: "UNKNOWN" });
  assert.deepEqual(f.calls, ["claim", "CALL_STARTED", "UNKNOWN"]);
});

test("broker factory failure schedules a delayed retry and then connects", async () => {
  let attempts = 0;
  const ch = new FakeChannel();
  const worker = new NotificationConsumer(fixture().deps, config, () => {
    if (++attempts === 1) throw new Error("synthetic-private-factory-error");
    return { connect: async () => ch as unknown as ConfirmChannel, close: async () => { ch.emit("close"); } };
  });
  try {
    await worker.start();
    assert.equal(worker.state, "RECONNECTING"); assert.equal(attempts, 1);
    await delay(30); assert.equal(attempts, 1); // no immediate retry/hot loop
    await until(() => worker.state === "RUNNING"); assert.equal(attempts, 2);
    ch.deliver(created); await until(() => ch.acks === 1);
  } finally { await worker.stop(); }
});

test("unexpected receive rejection cleans pending, pauses, and never ACKs", async () => {
  const f = fixture(); const ch = new FakeChannel();
  // Exercise a rejection outside processNotification's normal error handling.
  // Also ensure a synchronous cancel failure cannot reject the task handler.
  ch.cancel = () => { ch.cancels++; throw new Error("synthetic-private-cancel-error"); };
  const worker = new NotificationConsumer(f.deps, config, () => ({
    connect: async () => ch as unknown as ConfirmChannel, close: async () => { ch.emit("close"); },
  }));
  try {
    await worker.start();
    ch.callback?.({ content: { toString: () => { throw new Error("synthetic-private-processing-error"); } } } as unknown as ConsumeMessage);
    await until(() => worker.state === "PAUSED");
    assert.equal(worker.pauseReason, "UNEXPECTED_PROCESSING_FAILURE");
    assert.equal(ch.acks, 0); assert.equal(ch.cancels, 1); assert.deepEqual(f.calls, []);
    assert.equal((worker as unknown as { pending: Set<Promise<void>> }).pending.size, 0);
    await delay(150); assert.equal(worker.state, "PAUSED"); assert.equal(ch.acks, 0);
  } finally {
    ch.cancel = async () => { ch.cancels++; };
    await worker.stop();
  }
});
