import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { projectNotificationInbox } from "../src/notification-inbox";
import { MockNotificationProvider } from "../src/notification-provider";
import { NotificationStore } from "../src/notification-store";
import { processNotification } from "../src/notification-worker";
import { createCoreHarness } from "./helpers/core-integration";
import { ensureGpsSchema, seedDeliveryGps } from "./helpers/delivery-gps-fixture";

test("customer inbox migration, ownership, read state and provider-independent projection", async t => {
  const h = await createCoreHarness(t);
  await ensureGpsSchema(h.db);
  const { notificationInboxRouter } = require("../src/notification-inbox-routes") as typeof import("../src/notification-inbox-routes");
  h.app.use(notificationInboxRouter);
  const owner = await h.actor("CUSTOMER"), outsider = await h.actor("CUSTOMER");
  const dispatcher = await h.actor("DISPATCHER"), driver = await h.driver();
  const shipment = await h.inTransit(owner, driver, dispatcher);
  const preserved = await h.state(shipment.id);
  for (const name of ["003_notification_delivery.sql", "004_notification_handoff.sql",
    "005_notification_triggers.sql", "006_customer_notification_inbox.sql"]) {
    await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations", name), "utf8"));
  }
  assert.deepEqual(await h.state(shipment.id), preserved);

  const path = "/api/v1/notifications";
  const get = (actor = owner) => h.request<{ data: { id: string; kind: string; readAt: string | null }[]; unreadCount: number }>("GET", path, actor);
  const write = (method: "POST" | "PATCH", suffix: string, actor = owner) => fetch(h.base + path + suffix, {
    method, headers: { Authorization: `Bearer ${actor.token}` },
  });
  assert.deepEqual((await get()).body, { data: [], unreadCount: 0 });

  const provider = new MockNotificationProvider(["PERMANENT_FAILURE"]);
  const deps = { db: h.db, provider, store: new NotificationStore(h.db, Buffer.alloc(32, 5)),
    projectInbox: (event: Parameters<typeof projectNotificationInbox>[1]) => projectNotificationInbox(h.db, event) };
  const { rows } = await h.db.query(
    "SELECT payload FROM outbox_messages WHERE shipment_id=$1 AND event_type='SHIPMENT_STATUS_CHANGED' ORDER BY (payload->>'shipmentVersion')::int",
    [shipment.id]);
  const [pickup, transit] = rows.map(row => row.payload);
  assert.equal((await processNotification(pickup, deps)).reason, "PERMANENT_FAILURE");
  assert.equal((await get()).body.unreadCount, 1);
  await processNotification(pickup, deps);
  assert.equal((await processNotification(transit, deps)).reason, "SKIP");

  const near = { eventId: randomUUID(), shipmentId: shipment.id, shipmentVersion: shipment.version,
    eventType: "NOTIFICATION_NEAR_DESTINATION", schemaVersion: 1, occurredAt: new Date().toISOString(), data: {} } as const;
  await h.db.query(
    "INSERT INTO outbox_messages(shipment_id,event_type,routing_key,payload) VALUES ($1,$2,$3,$4)",
    [shipment.id, near.eventType, "notification.trigger.near_destination", near]);
  await seedDeliveryGps(h.db, shipment.id, driver.driverId);
  const status = await h.request("PATCH", `/api/v1/shipments/${shipment.id}/status`, driver,
    { newStatus: "DELIVERED", expectedVersion: shipment.version });
  assert.equal(status.status, 200);
  await projectNotificationInbox(h.db, { ...near, eventId: randomUUID() });
  assert.equal((await get()).body.data.some(row => row.kind === "NEAR_DESTINATION"), false);
  assert.deepEqual(await processNotification(near, deps), { action: "ACK", reason: "SUPPRESSED" });
  const { rows: [delivered] } = await h.db.query(
    "SELECT payload FROM outbox_messages WHERE shipment_id=$1 AND payload->'data'->>'toStatus'='DELIVERED'", [shipment.id]);
  await processNotification(delivered.payload, deps);
  const page = (await get()).body;
  assert.equal(page.unreadCount, 4);
  assert.deepEqual(page.data.map(row => row.kind).sort(), ["DELIVERED", "IN_TRANSIT", "NEAR_DESTINATION", "PICKED_UP"]);
  assert.equal(provider.calls.length, 2);
  assert.deepEqual((await get(outsider)).body, { data: [], unreadCount: 0 });
  assert.equal((await get(dispatcher)).status, 403);
  const readPath = `/${pickup.eventId}/read`;
  assert.equal((await write("PATCH", readPath, outsider)).status, 404);
  assert.equal((await write("POST", "/read-all", outsider)).status, 204);
  assert.equal((await get()).body.unreadCount, 4);
  assert.equal((await write("PATCH", readPath)).status, 204);
  const readAt = (await get()).body.data.find(row => row.id === pickup.eventId)?.readAt;
  assert.ok(readAt);
  assert.equal((await write("PATCH", `/${near.eventId}/read`)).status, 204);
  const nearReadAt = (await get()).body.data.find(row => row.id === near.eventId)?.readAt;
  assert.ok(nearReadAt);
  assert.deepEqual(await processNotification(near, deps), { action: "ACK", reason: "SUPPRESSED" });
  assert.equal(provider.calls.length, 2);
  assert.equal((await write("PATCH", readPath)).status, 204);
  await processNotification(pickup, deps);
  const reread = (await get()).body;
  assert.equal(reread.unreadCount, 2);
  assert.deepEqual(reread.data.filter(row => row.kind === "NEAR_DESTINATION"), [
    { ...page.data.find(row => row.id === near.eventId), readAt: nearReadAt },
  ]);
  assert.equal(reread.data.find(row => row.id === pickup.eventId)?.readAt, readAt);

  for (let i = 0; i < 20; i++) {
    const extra = await h.createShipment(owner);
    await projectNotificationInbox(h.db, { ...transit, eventId: randomUUID(), shipmentId: extra.id });
  }
  const recent = (await get()).body;
  assert.equal(recent.unreadCount, 22);
  assert.equal(recent.data.length, 20);
  assert.equal((await write("POST", "/read-all")).status, 204);
  assert.equal((await get()).body.unreadCount, 0);
  assert.equal((await get()).body.data.every(row => Boolean(row.readAt)), true);

  const duplicateShipment = await h.inTransit(owner, await h.driver(), dispatcher);
  const canonical = { ...near, eventId: randomUUID(), shipmentId: duplicateShipment.id,
    shipmentVersion: duplicateShipment.version };
  const priorEventId = randomUUID();
  await deps.store.createOrFind({ ...canonical, eventId: priorEventId });
  await h.db.query(
    "INSERT INTO outbox_messages(shipment_id,event_type,routing_key,payload) VALUES ($1,$2,$3,$4)",
    [canonical.shipmentId, canonical.eventType, "notification.trigger.near_destination", canonical]);

  const inboxRows = async () => (await h.db.query(
    "SELECT event_id, customer_id, read_at FROM customer_notification_inbox WHERE shipment_id=$1",
    [canonical.shipmentId])).rows;
  const providerCalls = provider.calls.length;
  assert.deepEqual(await inboxRows(), []);
  assert.deepEqual(await processNotification(canonical, deps), { action: "ACK", reason: "DUPLICATE_TRIGGER" });
  assert.deepEqual(await inboxRows(), [{ event_id: canonical.eventId, customer_id: owner.id, read_at: null }]);
  assert.equal((await write("PATCH", `/${canonical.eventId}/read`)).status, 204);
  const readRows = await inboxRows();
  assert.ok(readRows[0]?.read_at);
  assert.deepEqual(await processNotification(canonical, deps), { action: "ACK", reason: "DUPLICATE_TRIGGER" });
  assert.deepEqual(await inboxRows(), readRows);
  assert.equal(provider.calls.length, providerCalls);
  const journal = await h.db.query(
    "SELECT event_id, attempt_count FROM notification_deliveries WHERE shipment_id=$1 AND milestone=$2",
    [canonical.shipmentId, canonical.eventType]);
  assert.deepEqual(journal.rows, [{ event_id: priorEventId, attempt_count: 0 }]);
});
