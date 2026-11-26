import assert from "node:assert/strict";
import test from "node:test";
import { prepareNotification, type NotificationMessage } from "../src/notification-composer";
import { lookupNotificationRecipient, type RecipientDatabase } from "../src/notification-recipient";
import { MockNotificationProvider, type MockOutcome } from "../src/notification-provider";

const id = "550e8400-e29b-41d4-a716-446655440001";
const customerId = "550e8400-e29b-41d4-a716-446655440002";
const row = { customer_id: customerId, user_id: customerId, role: "CUSTOMER", is_active: true, email: "customer@example.invalid" };
const assigned = {
  eventId: id, eventType: "DRIVER_ASSIGNED", schemaVersion: 1, shipmentId: id,
  shipmentVersion: 1, occurredAt: "2026-10-22T10:00:00Z",
  data: { driverId: id, previousStatus: "CREATED", newStatus: "ASSIGNED" },
};
const fakeDb = (rows: Record<string, unknown>[] = [row]): RecipientDatabase => ({ query: async () => ({ rows }) });
function status(toStatus: string, reason: string | null = null) {
  return { ...assigned, eventType: "SHIPMENT_STATUS_CHANGED", data: { fromStatus: "IN_TRANSIT", toStatus, actorId: id, reason } };
}
async function message(): Promise<NotificationMessage> {
  const result = await prepareNotification(assigned, fakeDb());
  assert.ok("status" in result && result.status === "READY");
  return result.notification;
}

test("recipient lookup uses a parameterized shipment relation and the Customer's email", async () => {
  const db: RecipientDatabase = { query: async (sql, values) => {
    assert.match(sql, /JOIN users u ON u.id = s.customer_id/);
    assert.match(sql, /WHERE s.id = \$1/);
    assert.deepEqual(values, [id]);
    assert.ok(!sql.includes(id));
    return { rows: [row] };
  } };
  assert.deepEqual(await lookupNotificationRecipient(db, id), { status: "FOUND", recipient: { customerId, email: row.email } });
});

for (const [name, rows, code] of [
  ["missing shipment", [], "SHIPMENT_NOT_FOUND"],
  ["missing Customer", [{ ...row, user_id: null }], "CUSTOMER_NOT_FOUND"],
  ["wrong role", [{ ...row, role: "DRIVER" }], "INVALID_CUSTOMER"],
  ["inactive", [{ ...row, is_active: false }], "CUSTOMER_INACTIVE"],
  ["mismatched identity", [{ ...row, user_id: id }], "INVALID_CUSTOMER"],
  ["invalid identity", [{ ...row, user_id: "bad", customer_id: "bad" }], "INVALID_CUSTOMER"],
  ["missing email", [{ ...row, email: null }], "INVALID_CONTACT"],
  ["blank email", [{ ...row, email: "" }], "INVALID_CONTACT"],
  ["malformed email", [{ ...row, email: "not-email" }], "INVALID_CONTACT"],
  ["contact header injection", [{ ...row, email: "customer@example.invalid\r\nBcc:other@example.invalid" }], "INVALID_CONTACT"],
] as const) {
  test(`recipient error: ${name}`, async () => {
    assert.deepEqual(await prepareNotification(assigned, fakeDb([...rows])), { status: "RECIPIENT_ERROR", code });
  });
}

test("invalid shipment ID is rejected before querying", async () => {
  const db: RecipientDatabase = { query: async () => { assert.fail("must not query"); } };
  assert.deepEqual(await lookupNotificationRecipient(db, "invalid"), { status: "RECIPIENT_ERROR", code: "INVALID_SHIPMENT_ID" });
});

test("SKIP and INVALID do not query or invoke a provider", async () => {
  const db: RecipientDatabase = { query: async () => { assert.fail("must not query"); } };
  const provider = new MockNotificationProvider();
  const created = { ...assigned, eventType: "SHIPMENT_CREATED", data: { trackingCode: "TEST", customerId, status: "CREATED" } };
  for (const input of [created, status("IN_TRANSIT")]) {
    const result = await prepareNotification(input, db);
    assert.ok("action" in result && result.action === "SKIP");
  }
  const invalid = await prepareNotification("{", db);
  assert.ok("action" in invalid && invalid.action === "INVALID");
  assert.equal(provider.calls.length, 0);
});

for (const [milestone, event, subject] of [
  ["DRIVER_ASSIGNED", assigned, "Đã phân công tài xế"],
  ["PICKED_UP", status("PICKED_UP"), "Đã lấy hàng"],
  ["DELIVERED", status("DELIVERED"), "Giao hàng thành công"],
  ["FAILED_DELIVERY", status("FAILED_DELIVERY"), "Giao hàng không thành công"],
] as const) {
  test(`composes ${milestone} with correct identifiers, Customer and template`, async () => {
    const result = await prepareNotification(event, fakeDb());
    assert.ok("status" in result && result.status === "READY");
    assert.equal(result.notification.milestone, milestone);
    assert.equal(result.notification.subject, subject);
    assert.equal(result.notification.eventId, id);
    assert.equal(result.notification.shipmentId, id);
    assert.equal(result.notification.channel, "EMAIL");
    assert.deepEqual(result.notification.recipient, { customerId, email: row.email });
    assert.ok(result.notification.text.includes(id));
    assert.ok(!result.notification.text.includes(row.email));
  });
}

test("failure reason null/string is accepted but unclassified free text is not forwarded", async () => {
  for (const reason of [null, "", "synthetic-private-reason"]) {
    const result = await prepareNotification(status("FAILED_DELIVERY", reason), fakeDb());
    assert.ok("status" in result && result.status === "READY");
    assert.ok(!JSON.stringify(result.notification).includes("synthetic-private-reason"));
  }
});

test("lookup failures and invalid data expose fixed codes without sensitive values", async () => {
  const marker = "synthetic-private-marker";
  const db: RecipientDatabase = { query: async () => { throw new Error(marker); } };
  const failed = await prepareNotification(assigned, db);
  assert.deepEqual(failed, { status: "LOOKUP_ERROR", code: "RECIPIENT_LOOKUP_FAILED" });
  for (const result of [failed, await prepareNotification(assigned, fakeDb([{ ...row, email: marker }]))]) {
    assert.ok(!JSON.stringify(result).includes(marker));
  }
});

for (const [outcome, expected] of [
  ["SUCCESS", { status: "SUCCESS", providerMessageId: "mock-1" }],
  ["TRANSIENT_FAILURE", { status: "TRANSIENT_FAILURE", code: "MOCK_UNAVAILABLE" }],
  ["PERMANENT_FAILURE", { status: "PERMANENT_FAILURE", code: "MOCK_REJECTED" }],
  ["TIMEOUT", { status: "UNKNOWN", code: "MOCK_TIMEOUT" }],
] as const) {
  test(`Mock Provider ${outcome} records exactly one invocation with a safe result`, async () => {
    const provider = new MockNotificationProvider([outcome]);
    const notification = await message();
    assert.deepEqual(await provider.send(notification), expected);
    assert.deepEqual(provider.calls, [notification]);
    assert.ok(!JSON.stringify(expected).includes(row.email));
  });
}

test("scripted failures then success require explicit calls; provider never retries itself", async () => {
  const provider = new MockNotificationProvider(["TRANSIENT_FAILURE", "TIMEOUT", "SUCCESS"]);
  const notification = await message();
  for (const [index, expected] of ["TRANSIENT_FAILURE", "UNKNOWN", "SUCCESS"].entries()) {
    assert.equal((await provider.send(notification)).status, expected);
    assert.equal(provider.calls.length, index + 1);
  }
});

test("Mock Provider retains final failure and copies script, messages and call snapshots", async () => {
  const script: MockOutcome[] = ["PERMANENT_FAILURE"];
  const provider = new MockNotificationProvider(script);
  script[0] = "SUCCESS";
  const notification = await message();
  await provider.send(notification);
  notification.recipient.email = "changed@example.invalid";
  const snapshot = provider.calls;
  snapshot[0].text = "changed";
  assert.equal(provider.calls[0].recipient.email, row.email);
  assert.notEqual(provider.calls[0].text, "changed");
  assert.equal((await provider.send(notification)).status, "PERMANENT_FAILURE");
});
