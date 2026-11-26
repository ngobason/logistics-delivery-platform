import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createCoreHarness } from "./helpers/core-integration";
import { NotificationStore } from "../src/notification-store";
import { NotificationHandoffStore } from "../src/notification-handoff-store";

test("004 upgrades populated 003; publisher leases, constraints and rejection scope", async t => {
  const h = await createCoreHarness(t);
  const migration = (name: string) => readFile(resolve(__dirname, "../../../database/migrations", name), "utf8");
  await h.db.query(await migration("003_notification_delivery.sql"));
  const customer = await h.actor("CUSTOMER"); const shipment = await h.createShipment(customer);
  const store = new NotificationStore(h.db, Buffer.alloc(32, 3));
  const d = await store.createOrFind({ eventId: randomUUID(), eventType: "DRIVER_ASSIGNED", schemaVersion: 1, shipmentId: shipment.id,
    shipmentVersion: 1, occurredAt: "2026-10-22T10:00:00Z", data: { driverId: randomUUID(), previousStatus: "CREATED", newStatus: "ASSIGNED" } });
  const claim = await store.claim(d.id); assert.ok(claim); await store.markCallStarted(d.id, claim.token);
  await store.saveOutcome(d.id, claim.token, "UNKNOWN");
  await h.db.query(await migration("004_notification_handoff.sql"));
  const hs = new NotificationHandoffStore(h.db, Buffer.alloc(32, 5));
  const old = await hs.forDelivery(d.id); assert.ok(old); assert.equal(old.publish_attempts, 0); assert.equal(old.status, "PENDING");
  const claims = await Promise.all([hs.claim(old.id), hs.claim(old.id)]);
  assert.equal(claims.filter(Boolean).length, 1); const owner = claims.find(Boolean)!;
  await assert.rejects(hs.confirm(old.id, randomUUID()), { message: "STALE_CLAIM" });
  await h.db.query("UPDATE notification_handoffs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [old.id]);
  await assert.rejects(hs.release(old.id, owner.claim_token!), { message: "STALE_CLAIM" });
  const recovered = await hs.claim(old.id); assert.ok(recovered); assert.notEqual(recovered.claim_token, owner.claim_token);
  await hs.confirm(old.id, recovered.claim_token!);
  assert.equal((await hs.find(old.id))!.publish_attempts, 2);
  assert.equal((await h.db.query("SELECT attempt_count FROM notification_deliveries WHERE id=$1", [d.id])).rows[0].attempt_count, 1);
  const a = await hs.reject("private-fixture", "INVALID_EVENT", "message-a");
  assert.equal((await hs.reject("private-fixture", "INVALID_EVENT", "message-a")).id, a.id);
  assert.notEqual((await hs.reject("private-fixture", "INVALID_EVENT", "message-b")).id, a.id);
  assert.notEqual((await hs.reject("private-fixture", "INVALID_EVENT", "message-a", "other-queue")).id, a.id);
  assert.notEqual((await hs.reject("different-fixture", "INVALID_EVENT", "message-a")).id, a.id);
  for (const sql of ["UPDATE notification_handoffs SET publish_attempts=-1 WHERE id=$1",
    "UPDATE notification_handoffs SET claim_token=gen_random_uuid() WHERE id=$1",
    "UPDATE notification_handoffs SET rejection_code='raw-secret' WHERE id=$1"]) {
    await assert.rejects(h.db.query(sql, [a.id]), e => (e as {code:string}).code === "23514");
  }
  await h.db.query(`CREATE FUNCTION handoff_fail_confirm() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture-only'; END $$;
    CREATE TRIGGER handoff_fail_confirm BEFORE UPDATE ON notification_handoffs FOR EACH ROW WHEN (NEW.status='CONFIRMED') EXECUTE FUNCTION handoff_fail_confirm()`);
  const locked = await hs.claim(a.id); assert.ok(locked);
  await assert.rejects(hs.confirm(a.id, locked.claim_token!), { message: "STORE_UNAVAILABLE" });
  assert.equal((await hs.find(a.id))!.status, "PENDING");
  await h.db.query("DROP TRIGGER handoff_fail_confirm ON notification_handoffs; DROP FUNCTION handoff_fail_confirm()");
  await hs.confirm(a.id, locked.claim_token!);
  const indexes = await h.db.query("SELECT indexname FROM pg_indexes WHERE tablename='notification_handoffs'");
  for (const name of ["idx_handoff_publish_due","idx_handoff_publish_lease","uq_handoff_rejection"]) assert.ok(indexes.rows.some(r => r.indexname === name));
  assert.ok(!JSON.stringify((await h.db.query("SELECT * FROM notification_handoffs")).rows).includes("private-fixture"));
});
