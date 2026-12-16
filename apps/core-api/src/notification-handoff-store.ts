import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { NotificationStoreError, lockRetryLineage, type RetryIdentity } from "./notification-store";
import { z } from "zod";

export type Handoff = {
  id: string; delivery_id: string | null; attempt_id: string | null; generation: number;
  destination: "RETRY" | "DEAD" | "REVIEW"; status: "PENDING" | "CONFIRMED";
  claim_token: string | null; publish_attempts: number; rejection_code: string | null;
};
export type RejectionCode = "INVALID_EVENT" | "EVENT_ID_CONFLICT" | "RECIPIENT_ERROR" | "RECIPIENT_CHANGED";
export class NotificationHandoffStore {
  private readonly key: Buffer;
  constructor(private readonly db: Pick<Pool, "connect">, key: Buffer) {
    if (key.length < 32) throw new NotificationStoreError("INVALID_ARGUMENT");
    this.key = Buffer.from(key);
  }
  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    let c: PoolClient | undefined;
    try { c = await this.db.connect(); await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
    catch (e) { await c?.query("ROLLBACK").catch(() => undefined); if (e instanceof NotificationStoreError) throw e; throw new NotificationStoreError("STORE_UNAVAILABLE"); }
    finally { c?.release(); }
  }
  async claim(id?: string): Promise<Handoff | null> {
    return this.tx(async c => {
      const r = await c.query<Handoff>(`WITH candidate AS (
        SELECT id FROM notification_handoffs WHERE status='PENDING' AND next_publish_at<=clock_timestamp()
        AND (claim_token IS NULL OR lease_until<=clock_timestamp()) AND ($1::uuid IS NULL OR id=$1)
        ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
        UPDATE notification_handoffs h SET claim_token=$2, lease_until=clock_timestamp()+interval '60 seconds',
        publish_attempts=publish_attempts+1,
        generation=COALESCE((SELECT attempt_no FROM notification_attempts WHERE id=h.attempt_id),h.generation)
        FROM candidate WHERE h.id=candidate.id RETURNING h.*`, [id ?? null, randomUUID()]);
      return r.rows[0] ?? null;
    });
  }
  private async own(c: PoolClient, id: string, token: string) {
    await c.query("SELECT id FROM notification_handoffs WHERE id=$1 FOR UPDATE", [id]);
    const r = await c.query(`SELECT id FROM notification_handoffs WHERE id=$1 AND claim_token=$2
      AND status='PENDING' AND lease_until>clock_timestamp()`, [id, token]);
    if (!r.rowCount) throw new NotificationStoreError("STALE_CLAIM");
  }
  async confirm(id: string, token: string): Promise<void> {
    await this.tx(async c => { await this.own(c, id, token); await c.query(`UPDATE notification_handoffs
      SET status='CONFIRMED',confirmed_at=clock_timestamp(),claim_token=NULL,lease_until=NULL WHERE id=$1`, [id]); });
  }
  async release(id: string, token: string, backoffMs = 1000): Promise<void> {
    if (!Number.isSafeInteger(backoffMs) || backoffMs < 1) throw new NotificationStoreError("INVALID_ARGUMENT");
    await this.tx(async c => { await this.own(c, id, token); await c.query(`UPDATE notification_handoffs
      SET claim_token=NULL,lease_until=NULL,next_publish_at=clock_timestamp()+($2::double precision*interval '1 millisecond') WHERE id=$1`, [id, backoffMs]); });
  }
  async find(id: string): Promise<Handoff | null> {
    return this.tx(async c => (await c.query<Handoff>("SELECT * FROM notification_handoffs WHERE id=$1", [id])).rows[0] ?? null);
  }
  async forDelivery(id: string): Promise<Handoff | null> {
    return this.tx(async c => (await c.query<Handoff>(`SELECT h.* FROM notification_handoffs h JOIN notification_attempts a ON a.id=h.attempt_id
      WHERE h.delivery_id=$1 ORDER BY a.attempt_no DESC, (h.destination IN ('DEAD','REVIEW')) DESC,
      h.created_at DESC, h.id LIMIT 1`, [id])).rows[0] ?? null);
  }
  async retrySlot(h: Handoff): Promise<number> {
    return this.tx(async c => {
      const r = await c.query(`SELECT count(*)::int AS n FROM notification_attempts a
        WHERE a.delivery_id=$1 AND a.call_started_at IS NOT NULL AND a.attempt_no<=
        (SELECT attempt_no FROM notification_attempts WHERE id=$2)`, [h.delivery_id, h.attempt_id]);
      const n = r.rows[0].n as number;
      if (n < 1 || n > 3) throw new NotificationStoreError("INVALID_ARGUMENT");
      return n;
    });
  }
  async reject(raw: unknown, code: RejectionCode, sourceId: string, queue = "logistics.notifications"): Promise<Handoff> {
    if (!["INVALID_EVENT","EVENT_ID_CONFLICT","RECIPIENT_ERROR","RECIPIENT_CHANGED"].includes(code)) throw new NotificationStoreError("INVALID_ARGUMENT");
    // Scope includes queue + source message identity + body. Different bodies or
    // independent source IDs never collapse into one rejection. No raw data stored.
    const digest = createHmac("sha256", this.key).update(JSON.stringify([queue, sourceId, raw])).digest("hex");
    let value: unknown = raw;
    try { if (typeof raw === "string") value = JSON.parse(raw); } catch { value = null; }
    const candidate = value && typeof value === "object" ? (value as Record<string, unknown>).eventId : undefined;
    const eventId = z.uuid().safeParse(candidate).success ? candidate : null;
    return this.tx(async c => {
      await c.query(`INSERT INTO notification_handoffs(destination,rejection_digest,rejection_code,event_id) VALUES('DEAD',$1,$2,$3)
        ON CONFLICT(rejection_digest,rejection_code) WHERE rejection_digest IS NOT NULL DO NOTHING`, [digest, code, eventId]);
      return (await c.query<Handoff>("SELECT * FROM notification_handoffs WHERE rejection_digest=$1 AND rejection_code=$2", [digest, code])).rows[0];
    });
  }

  /** Terminalize an eligible retry and its audit intent atomically, without a
   * provider attempt. UNKNOWN is used for identity change, DEAD for bad contact.
   */
  async rejectRetry(id: string, retry: RetryIdentity, raw: unknown,
    code: "RECIPIENT_ERROR" | "RECIPIENT_CHANGED", sourceId: string, queue: string): Promise<Handoff | null> {
    if (!["RECIPIENT_ERROR","RECIPIENT_CHANGED"].includes(code)) throw new NotificationStoreError("INVALID_ARGUMENT");
    const digest = createHmac("sha256", this.key).update(JSON.stringify([queue, sourceId, raw])).digest("hex");
    return this.tx(async c => {
      const attemptId = await lockRetryLineage(c, id, retry);
      if (!attemptId) return null; // no terminal transition for active/stale retries
      const destination = code === "RECIPIENT_CHANGED" ? "REVIEW" : "DEAD";
      await c.query(`UPDATE notification_deliveries SET status=$2, next_attempt_at=NULL,
        claim_token=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1`,
        [id, destination === "REVIEW" ? "UNKNOWN" : "DEAD"]);
      return (await c.query<Handoff>(`INSERT INTO notification_handoffs
        (delivery_id,attempt_id,event_id,generation,destination,rejection_digest,rejection_code)
        SELECT d.id,a.id,d.event_id,a.attempt_no,$3,$4,$5 FROM notification_deliveries d
        JOIN notification_attempts a ON a.delivery_id=d.id WHERE d.id=$1 AND a.id=$2 RETURNING *`,
        [id, attemptId, destination, digest, code])).rows[0];
    });
  }
}
