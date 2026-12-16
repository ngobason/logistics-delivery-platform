import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { NotificationStore } from "../src/notification-store";
import { createCoreHarness } from "./helpers/core-integration";

test("C2.1d PostgreSQL store, migration 001 + 003 only", { timeout: 120_000 }, async t => {
  const h = await createCoreHarness(t);
  assert.equal((await h.db.query("SELECT to_regclass('driver_latest_locations') AS gps")).rows[0].gps, null);
  await h.db.query(await readFile(resolve(__dirname, "../../../database/migrations/003_notification_delivery.sql"), "utf8"));
  const customer = await h.actor("CUSTOMER");
  const shipment = await h.createShipment(customer);
  const key = Buffer.alloc(32, 7); // synthetic fixture, not a production secret
  const store = new NotificationStore(h.db, key);
  const second = new NotificationStore(h.db, key);
  function event() {
    return { eventId: randomUUID(), eventType: "SHIPMENT_STATUS_CHANGED", shipmentId: shipment.id,
      schemaVersion: 1, shipmentVersion: 4, occurredAt: "2026-10-22T10:00:00Z",
      data: { fromStatus: "IN_TRANSIT", toStatus: "FAILED_DELIVERY", actorId: customer.id, reason: "synthetic-private-reason" } };
  }
  async function delivery() { return store.createOrFind(event()); }
  async function expire(id: string) {
    await h.db.query("UPDATE notification_deliveries SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
  }
  async function state(id: string) {
    return (await h.db.query("SELECT * FROM notification_deliveries WHERE id=$1", [id])).rows[0];
  }

  await t.test("concurrent duplicate creation, replay and changed event identity", async () => {
    const input = event();
    const duplicates = await Promise.all(Array.from({ length: 8 }, () => store.createOrFind(input)));
    assert.equal(new Set(duplicates.map(row => row.id)).size, 1);
    assert.equal((await store.createOrFind(JSON.stringify(input))).id, duplicates[0].id);
    for (const changed of [
      { ...input, shipmentVersion: 5 },
      { ...input, data: { ...input.data, reason: "changed" } },
      { ...input, data: { ...input.data, toStatus: "DELIVERED" } },
    ]) await assert.rejects(store.createOrFind(changed), { message: "EVENT_ID_CONFLICT" });
    const reordered = { ...input, data: { reason: input.data.reason, actorId: customer.id, toStatus: "FAILED_DELIVERY", fromStatus: "IN_TRANSIT" } };
    assert.equal((await store.createOrFind(reordered)).id, duplicates[0].id);
  });

  await t.test("two Workers overlap at a PostgreSQL lock barrier: exactly one claim", async () => {
    const d = await delivery();
    const holder = await h.db.connect();
    let pending: Array<ReturnType<typeof store.claim>> = [];
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM notification_deliveries WHERE id=$1 FOR UPDATE", [d.id]);
      pending = [store.claim(d.id), second.claim(d.id)];
      const deadline = Date.now() + 5000;
      while (true) {
        const locks = await h.db.query(`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'`);
        if (locks.rows[0].n >= 2) break;
        assert.ok(Date.now() < deadline, "both claims must overlap at DB barrier");
        await delay(10);
      }
      await holder.query("COMMIT");
      const claims = await Promise.all(pending);
      assert.equal(claims.filter(Boolean).length, 1);
      assert.equal((await h.db.query("SELECT count(*)::int AS n FROM notification_attempts WHERE delivery_id=$1", [d.id])).rows[0].n, 1);
    } finally {
      await holder.query("ROLLBACK"); holder.release(); await Promise.allSettled(pending);
    }
  });

  await t.test("heartbeat and expired token cannot be reused; pre-call crash is recoverable", async () => {
    const d = await delivery(); const c = await store.claim(d.id); assert.ok(c);
    await store.heartbeat(d.id, c.token);
    assert.ok((await state(d.id)).lease_until.getTime() > Date.now() + 55_000);
    await expire(d.id);
    await assert.rejects(store.heartbeat(d.id, c.token), { message: "STALE_CLAIM" });
    await assert.rejects(store.markCallStarted(d.id, c.token), { message: "STALE_CLAIM" });
    await assert.rejects(store.saveOutcome(d.id, c.token, "SUCCESS"), { message: "STALE_CLAIM" });
    await store.recoverExpired();
    assert.equal((await state(d.id)).status, "PENDING");
    const next = await second.claim(d.id); assert.ok(next); assert.notEqual(next.token, c.token);
    await assert.rejects(store.markCallStarted(d.id, c.token), { message: "STALE_CLAIM" });
    assert.equal((await state(d.id)).attempt_count, 0);
  });

  await t.test("post-CALL_STARTED crash becomes UNKNOWN with atomic REVIEW intent and never reclaims", async () => {
    const d = await delivery(); const c = await store.claim(d.id); assert.ok(c);
    await store.markCallStarted(d.id, c.token);
    await assert.rejects(store.markCallStarted(d.id, c.token), { message: "STALE_CLAIM" });
    await expire(d.id); await Promise.all([store.recoverExpired(), second.recoverExpired()]);
    assert.equal((await state(d.id)).status, "UNKNOWN");
    assert.equal((await state(d.id)).attempt_count, 1);
    assert.equal(await store.claim(d.id), null);
    const attempts = await h.db.query("SELECT phase,outcome FROM notification_attempts WHERE delivery_id=$1", [d.id]);
    assert.deepEqual(attempts.rows, [{ phase: "FINISHED", outcome: "UNKNOWN" }]);
    assert.equal((await h.db.query("SELECT count(*)::int AS n FROM notification_handoffs WHERE delivery_id=$1 AND destination='REVIEW'", [d.id])).rows[0].n, 1);
  });

  await t.test("all outcomes, future retry gating, success dedupe and no provider transaction", async () => {
    for (const [outcome, expected, destination] of [
      ["SUCCESS", "SENT", null], ["TRANSIENT_FAILURE", "RETRY_WAIT", "RETRY"],
      ["PERMANENT_FAILURE", "DEAD", "DEAD"], ["UNKNOWN", "UNKNOWN", "REVIEW"],
    ] as const) {
      const input = event(); const d = await store.createOrFind(input); const c = await store.claim(d.id); assert.ok(c);
      await assert.rejects(store.saveOutcome(d.id, c.token, outcome, 5000), { message: "STALE_CLAIM" });
      await store.markCallStarted(d.id, c.token);
      await store.saveOutcome(d.id, c.token, outcome, 5000);
      assert.equal((await state(d.id)).status, expected);
      assert.equal((await store.createOrFind(input)).status, expected);
      assert.equal(await store.claim(d.id), null);
      const intents = await h.db.query("SELECT destination FROM notification_handoffs WHERE delivery_id=$1", [d.id]);
      assert.deepEqual(intents.rows, destination ? [{ destination }] : []);
      await assert.rejects(store.saveOutcome(d.id, c.token, outcome, 5000), { message: "STALE_CLAIM" });
    }
  });

  await t.test("handoff insert failure rolls outcome and attempt back; exception is sanitized", async () => {
    const d = await delivery(); const c = await store.claim(d.id); assert.ok(c);
    await store.markCallStarted(d.id, c.token);
    await h.db.query(`CREATE FUNCTION notification_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic-private-db-exception'; END $$;
      CREATE TRIGGER notification_test_fail BEFORE INSERT ON notification_handoffs FOR EACH ROW EXECUTE FUNCTION notification_test_fail()`);
    try {
      await assert.rejects(store.saveOutcome(d.id, c.token, "UNKNOWN"), error => {
        assert.equal((error as Error).message, "STORE_UNAVAILABLE");
        assert.ok(!String(error).includes("synthetic-private")); return true;
      });
      assert.equal((await state(d.id)).status, "PROCESSING");
      assert.equal((await h.db.query("SELECT phase FROM notification_attempts WHERE id=$1", [c.attemptId])).rows[0].phase, "CALL_STARTED");
      assert.equal((await h.db.query("SELECT count(*)::int AS n FROM notification_handoffs WHERE delivery_id=$1", [d.id])).rows[0].n, 0);
    } finally {
      await h.db.query("DROP TRIGGER notification_test_fail ON notification_handoffs; DROP FUNCTION notification_test_fail()");
    }
    await store.saveOutcome(d.id, c.token, "UNKNOWN");
  });

  await t.test("journal and handoff have only safe identifiers, digests and fixed codes", async () => {
    const journals = await h.db.query(`SELECT row_to_json(d) AS data FROM notification_deliveries d
      UNION ALL SELECT row_to_json(a) FROM notification_attempts a UNION ALL SELECT row_to_json(h) FROM notification_handoffs h`);
    const serialized = JSON.stringify(journals.rows);
    for (const secret of ["synthetic-private-reason", "synthetic-private-db-exception", "@core.test.invalid"]) assert.ok(!serialized.includes(secret));
    assert.equal((await h.db.query("SELECT to_regclass('driver_latest_locations') AS gps")).rows[0].gps, null);
  });

  async function exhaustThreeAttempts(id: string) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const claim = await store.claim(id); assert.ok(claim);
      await store.markCallStarted(id, claim.token);
      assert.equal((await state(id)).attempt_count, attempt);
      await store.saveOutcome(id, claim.token, "TRANSIENT_FAILURE", 5000);
      assert.equal((await state(id)).status, "RETRY_WAIT");
      // Advance only this test fixture's due time instead of sleeping or
      // implementing any retry scheduler/publisher.
      await h.db.query("UPDATE notification_deliveries SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
    }
  }

  await t.test("four transient failures exhaust provider budget: DEAD, three RETRY intents, no fifth claim", async () => {
    const input = event(); const d = await store.createOrFind(input);
    await exhaustThreeAttempts(d.id);
    const fourth = await second.claim(d.id); assert.ok(fourth);
    await second.markCallStarted(d.id, fourth.token);
    await second.saveOutcome(d.id, fourth.token, "TRANSIENT_FAILURE", 5000);
    const final = await state(d.id);
    assert.equal(final.status, "DEAD");
    assert.equal(final.attempt_count, 4);
    assert.equal(final.next_attempt_at, null);
    assert.equal((await store.createOrFind(input)).status, "DEAD");
    assert.deepEqual(await Promise.all([store.claim(d.id), second.claim(d.id)]), [null, null]);
    const journals = await h.db.query("SELECT outcome FROM notification_attempts WHERE delivery_id=$1 ORDER BY attempt_no", [d.id]);
    assert.deepEqual(journals.rows, Array.from({ length: 4 }, () => ({ outcome: "TRANSIENT_FAILURE" })));
    const intents = await h.db.query(`SELECT a.attempt_no,h.destination FROM notification_handoffs h
      JOIN notification_attempts a ON a.id=h.attempt_id WHERE h.delivery_id=$1 ORDER BY a.attempt_no`, [d.id]);
    assert.deepEqual(intents.rows, [
      { attempt_no: 1, destination: "RETRY" }, { attempt_no: 2, destination: "RETRY" },
      { attempt_no: 3, destination: "RETRY" }, { attempt_no: 4, destination: "DEAD" },
    ]);
    // Defensive claim guard must enforce the count even with an otherwise
    // eligible row. These SQL updates are test-only, not manual replay support.
    await h.db.query("UPDATE notification_deliveries SET status='PENDING' WHERE id=$1", [d.id]);
    assert.equal(await store.claim(d.id), null);
    await h.db.query(`UPDATE notification_deliveries SET status='RETRY_WAIT',
      next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [d.id]);
    assert.equal(await second.claim(d.id), null);
    assert.equal((await h.db.query("SELECT count(*)::int AS n FROM notification_attempts WHERE delivery_id=$1", [d.id])).rows[0].n, 4);
  });

  await t.test("fourth transient outcome and DEAD intent roll back together on handoff failure", async () => {
    const d = await delivery(); await exhaustThreeAttempts(d.id);
    const fourth = await store.claim(d.id); assert.ok(fourth);
    await store.markCallStarted(d.id, fourth.token);
    await h.db.query(`CREATE FUNCTION notification_test_dead_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic-private-dead-handoff-error'; END $$;
      CREATE TRIGGER notification_test_dead_fail BEFORE INSERT ON notification_handoffs
      FOR EACH ROW WHEN (NEW.destination='DEAD') EXECUTE FUNCTION notification_test_dead_fail()`);
    try {
      await assert.rejects(store.saveOutcome(d.id, fourth.token, "TRANSIENT_FAILURE", 5000), { message: "STORE_UNAVAILABLE" });
      const row = await state(d.id);
      assert.equal(row.status, "PROCESSING"); assert.equal(row.attempt_count, 4);
      assert.equal(row.claim_token, fourth.token); assert.equal(row.next_attempt_at, null);
      assert.deepEqual((await h.db.query("SELECT phase,outcome FROM notification_attempts WHERE id=$1", [fourth.attemptId])).rows,
        [{ phase: "CALL_STARTED", outcome: null }]);
      assert.equal((await h.db.query("SELECT count(*)::int AS n FROM notification_handoffs WHERE delivery_id=$1", [d.id])).rows[0].n, 3);
    } finally {
      await h.db.query("DROP TRIGGER notification_test_dead_fail ON notification_handoffs; DROP FUNCTION notification_test_dead_fail()");
    }
    // Persist the already-known outcome again; do not start another provider call.
    await store.saveOutcome(d.id, fourth.token, "TRANSIENT_FAILURE", 5000);
    assert.equal((await state(d.id)).status, "DEAD");
    assert.equal(await store.claim(d.id), null);
    assert.deepEqual((await h.db.query("SELECT destination FROM notification_handoffs WHERE attempt_id=$1", [fourth.attemptId])).rows,
      [{ destination: "DEAD" }]);
    assert.equal((await h.db.query("SELECT outcome FROM notification_attempts WHERE id=$1", [fourth.attemptId])).rows[0].outcome, "TRANSIENT_FAILURE");
  });

  await t.test("migration enforces CHECK, unique and foreign keys on clean 001 + 003 database", async () => {
    const d = await delivery();
    for (const [sql, values, code] of [
      ["UPDATE notification_deliveries SET status='PROCESSING' WHERE id=$1", [d.id], "23514"],
      ["UPDATE notification_deliveries SET attempt_count=-1 WHERE id=$1", [d.id], "23514"],
      ["UPDATE notification_deliveries SET customer_id=$2 WHERE id=$1", [d.id, randomUUID()], "23503"],
      ["UPDATE notification_deliveries SET event_digest='raw-private-text' WHERE id=$1", [d.id], "23514"],
      ["INSERT INTO notification_handoffs(delivery_id,attempt_id,destination) VALUES($1,$2,'REVIEW')", [d.id, randomUUID()], "23503"],
    ] as const) {
      await assert.rejects(h.db.query(sql, [...values]), error => (error as { code: string }).code === code);
    }
    const c = await store.claim(d.id); assert.ok(c);
    await assert.rejects(h.db.query(`INSERT INTO notification_attempts(delivery_id,attempt_no,claim_token,phase)
      VALUES($1,1,$2,'CLAIMED')`, [d.id, randomUUID()]), error => (error as { code: string }).code === "23505");
    const other = await delivery();
    await assert.rejects(h.db.query(`INSERT INTO notification_handoffs(delivery_id,attempt_id,destination)
      VALUES($1,$2,'REVIEW')`, [other.id, c.attemptId]), error => (error as { code: string }).code === "23503");
  });

  await t.test("a lease expiring behind a row lock cannot mark CALL_STARTED", async () => {
    const d = await delivery(); const c = await store.claim(d.id); assert.ok(c);
    const holder = await h.db.connect();
    let pending: ReturnType<typeof store.markCallStarted> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM notification_deliveries WHERE id=$1 FOR UPDATE", [d.id]);
      pending = store.markCallStarted(d.id, c.token);
      // Attach rejection handling before releasing the barrier.
      const rejected = assert.rejects(pending, { message: "STALE_CLAIM" });
      const deadline = Date.now() + 5000;
      while (true) {
        const locks = await h.db.query(`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'`);
        if (locks.rows[0].n >= 1) break;
        assert.ok(Date.now() < deadline); await delay(10);
      }
      await holder.query("UPDATE notification_deliveries SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [d.id]);
      await holder.query("COMMIT"); await rejected;
      assert.equal((await state(d.id)).attempt_count, 0);
    } finally {
      await holder.query("ROLLBACK"); holder.release(); await pending?.catch(() => undefined);
    }
  });
});
