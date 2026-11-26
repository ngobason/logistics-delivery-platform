import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { evaluateNotificationPolicy } from "./notification-policy";
import { lookupNotificationRecipient } from "./notification-recipient";
import type { NotificationMilestone } from "./notification-composer";

export class NotificationStoreError extends Error {
  constructor(public readonly code: "INVALID_EVENT" | "NOT_SEND" | "EVENT_ID_CONFLICT" | "RECIPIENT_ERROR" | "STALE_CLAIM" | "INVALID_ARGUMENT" | "STORE_UNAVAILABLE") {
    super(code); this.name = "NotificationStoreError";
  }
}
export type Delivery = {
  id: string; event_id: string; customer_id: string; event_digest: string;
  status: "PENDING" | "PROCESSING" | "SENT" | "RETRY_WAIT" | "DEAD" | "UNKNOWN";
  attempt_count: number; claim_token: string | null; lease_until: Date | null;
};
export type StoreOutcome = "SUCCESS" | "TRANSIENT_FAILURE" | "PERMANENT_FAILURE" | "UNKNOWN";
export const NOTIFICATION_LEASE_SECONDS = 60;
export const NOTIFICATION_HEARTBEAT_SECONDS = 15;
export const NOTIFICATION_MAX_PROVIDER_ATTEMPTS = 4;

export type RetryIdentity = { handoffId: string; generation: number };
/** Caller owns the transaction. A recovered pre-call retry may have newer
 * ABANDONED attempts, but no later provider call may descend from this signal.
 */
export async function lockRetryLineage(client: PoolClient, id: string, retry: RetryIdentity): Promise<string | null> {
  await client.query("SELECT id FROM notification_deliveries WHERE id=$1 FOR UPDATE", [id]);
  const valid = await client.query<{ attempt_id: string }>(`SELECT
    (SELECT id FROM notification_attempts WHERE delivery_id=d.id ORDER BY attempt_no DESC LIMIT 1) AS attempt_id
    FROM notification_deliveries d JOIN notification_handoffs h ON h.delivery_id=d.id
    JOIN notification_attempts anchor ON anchor.id=h.attempt_id
    WHERE d.id=$1 AND h.id=$2 AND h.generation=$3 AND h.generation=anchor.attempt_no
    AND h.status='CONFIRMED' AND h.destination='RETRY'
    AND anchor.phase='FINISHED' AND anchor.outcome='TRANSIENT_FAILURE'
    AND ((d.status='RETRY_WAIT' AND d.next_attempt_at<=clock_timestamp()) OR
      (d.status='PENDING' AND EXISTS(SELECT 1 FROM notification_attempts later
        WHERE later.delivery_id=d.id AND later.attempt_no>anchor.attempt_no AND later.phase='ABANDONED')))
    AND NOT EXISTS(SELECT 1 FROM notification_attempts later WHERE later.delivery_id=d.id
      AND later.attempt_no>anchor.attempt_no AND (later.phase<>'ABANDONED' OR later.call_started_at IS NOT NULL))`,
    [id, retry.handoffId, retry.generation]);
  return valid.rows[0]?.attempt_id ?? null;
}

/** No default DB, network broker or provider. Caller supplies a stable secret
 * (at least 32 bytes) shared across workers; rotating it requires a migration plan.
 */
export class NotificationStore {
  private readonly key: Buffer;
  constructor(private readonly db: Pick<Pool, "connect">, key: Buffer) {
    if (key.length < 32) throw new NotificationStoreError("INVALID_ARGUMENT");
    this.key = Buffer.from(key);
  }

  private async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    let client: PoolClient | undefined;
    try {
      client = await this.db.connect();
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client?.query("ROLLBACK").catch(() => undefined);
      if (error instanceof NotificationStoreError) throw error;
      // Never attach raw DB exceptions, payloads or secrets as message/cause.
      throw new NotificationStoreError("STORE_UNAVAILABLE");
    } finally { client?.release(); }
  }

  async createOrFind(input: unknown): Promise<Delivery> {
    const decision = evaluateNotificationPolicy(input);
    if (decision.action !== "SEND") throw new NotificationStoreError(decision.action === "SKIP" ? "NOT_SEND" : "INVALID_EVENT");
    const event = decision.event;
    const digest = createHmac("sha256", this.key).update(JSON.stringify(event)).digest("hex");
    return this.transaction(async client => {
      const existing = await client.query<Delivery>("SELECT * FROM notification_deliveries WHERE event_id=$1", [event.eventId]);
      if (existing.rows[0]) return this.match(existing.rows[0], digest);
      const recipient = await lookupNotificationRecipient(client, event.shipmentId);
      if (recipient.status !== "FOUND") throw new NotificationStoreError(recipient.status === "LOOKUP_ERROR" ? "STORE_UNAVAILABLE" : "RECIPIENT_ERROR");
      const milestone = event.eventType === "DRIVER_ASSIGNED" ? "DRIVER_ASSIGNED" :
        event.eventType === "SHIPMENT_STATUS_CHANGED" ? event.data.toStatus : "";
      await client.query(`INSERT INTO notification_deliveries(event_id, shipment_id, customer_id, shipment_version, milestone, event_digest)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(event_id) DO NOTHING`,
      [event.eventId, event.shipmentId, recipient.recipient.customerId, event.shipmentVersion, milestone, digest]);
      const found = await client.query<Delivery>("SELECT * FROM notification_deliveries WHERE event_id=$1", [event.eventId]);
      return this.match(found.rows[0], digest);
    });
  }

  private match(row: Delivery, digest: string): Delivery {
    if (row.event_digest !== digest) throw new NotificationStoreError("EVENT_ID_CONFLICT");
    return row;
  }

  async findDelivery(id: string): Promise<(Delivery & { shipment_id: string; milestone: NotificationMilestone }) | null> {
    this.ids(id);
    return this.transaction(async client => (await client.query<Delivery & { shipment_id: string; milestone: NotificationMilestone }>(
      "SELECT * FROM notification_deliveries WHERE id=$1", [id])).rows[0] ?? null);
  }

  private ids(...values: string[]) {
    if (values.some(value => !z.uuid().safeParse(value).success)) throw new NotificationStoreError("INVALID_ARGUMENT");
  }

  async claim(id: string, retry?: RetryIdentity): Promise<{ delivery: Delivery; token: string; attemptId: string } | null> {
    this.ids(id);
    return this.transaction(async client => {
      if (retry) {
        this.ids(retry.handoffId);
        if (!Number.isSafeInteger(retry.generation) || retry.generation < 1) throw new NotificationStoreError("INVALID_ARGUMENT");
        // Recheck after locking delivery. A duplicate signal must not spend a
        // later retry budget if another worker progressed while it was waiting.
        if (!await lockRetryLineage(client, id, retry)) return null;
      }
      const token = randomUUID();
      const result = await client.query<Delivery>(`UPDATE notification_deliveries SET status='PROCESSING', claim_token=$2,
        lease_until=clock_timestamp()+interval '60 seconds', next_attempt_at=NULL, updated_at=clock_timestamp()
        WHERE id=$1 AND attempt_count<$3
        AND (status='PENDING' OR (status='RETRY_WAIT' AND next_attempt_at<=clock_timestamp())) RETURNING *`,
        [id, token, NOTIFICATION_MAX_PROVIDER_ATTEMPTS]);
      if (!result.rows[0]) return null;
      const attempt = await client.query(`INSERT INTO notification_attempts(delivery_id, attempt_no, claim_token, phase)
        SELECT $1, COALESCE(MAX(attempt_no),0)+1, $2, 'CLAIMED' FROM notification_attempts WHERE delivery_id=$1 RETURNING id`, [id, token]);
      return { delivery: result.rows[0], token, attemptId: attempt.rows[0].id as string };
    });
  }

  private async owned(client: PoolClient, id: string, token: string) {
    // Check the clock AFTER acquiring the lock: waiting for another transaction
    // must not allow a lease that expired during that wait to be used.
    await client.query("SELECT id FROM notification_deliveries WHERE id=$1 FOR UPDATE", [id]);
    const result = await client.query<{ attempt_count: number }>(`SELECT attempt_count FROM notification_deliveries WHERE id=$1 AND claim_token=$2
      AND status='PROCESSING' AND lease_until>clock_timestamp()`, [id, token]);
    if (!result.rowCount) throw new NotificationStoreError("STALE_CLAIM");
    return result.rows[0].attempt_count;
  }

  async heartbeat(id: string, token: string): Promise<void> {
    this.ids(id, token);
    await this.transaction(async client => {
      await this.owned(client, id, token);
      await client.query("UPDATE notification_deliveries SET lease_until=clock_timestamp()+interval '60 seconds', updated_at=clock_timestamp() WHERE id=$1", [id]);
    });
  }

  async markCallStarted(id: string, token: string): Promise<void> {
    this.ids(id, token);
    await this.transaction(async client => {
      const attemptCount = await this.owned(client, id, token);
      if (attemptCount >= NOTIFICATION_MAX_PROVIDER_ATTEMPTS) throw new NotificationStoreError("STALE_CLAIM");
      const result = await client.query(`UPDATE notification_attempts SET phase='CALL_STARTED', call_started_at=clock_timestamp()
        WHERE delivery_id=$1 AND claim_token=$2 AND phase='CLAIMED'`, [id, token]);
      if (!result.rowCount) throw new NotificationStoreError("STALE_CLAIM");
      await client.query("UPDATE notification_deliveries SET attempt_count=attempt_count+1, updated_at=clock_timestamp() WHERE id=$1", [id]);
    });
  }

  async saveOutcome(id: string, token: string, outcome: StoreOutcome, retryDelayMs?: number): Promise<void> {
    this.ids(id, token);
    if (!["SUCCESS", "TRANSIENT_FAILURE", "PERMANENT_FAILURE", "UNKNOWN"].includes(outcome) ||
      (outcome === "TRANSIENT_FAILURE" && (!Number.isSafeInteger(retryDelayMs) || retryDelayMs! <= 0))) {
      throw new NotificationStoreError("INVALID_ARGUMENT");
    }
    await this.transaction(async client => {
      const attemptCount = await this.owned(client, id, token);
      const retryAllowed = outcome === "TRANSIENT_FAILURE" && attemptCount < NOTIFICATION_MAX_PROVIDER_ATTEMPTS;
      const code = outcome === "SUCCESS" ? null : outcome === "TRANSIENT_FAILURE" ? "PROVIDER_TRANSIENT" : outcome === "PERMANENT_FAILURE" ? "PROVIDER_PERMANENT" : "PROVIDER_UNKNOWN";
      const attempt = await client.query(`UPDATE notification_attempts SET phase='FINISHED', outcome=$3, error_code=$4, finished_at=clock_timestamp()
        WHERE delivery_id=$1 AND claim_token=$2 AND phase='CALL_STARTED' RETURNING id`, [id, token, outcome, code]);
      if (!attempt.rowCount) throw new NotificationStoreError("STALE_CLAIM");
      const status = outcome === "SUCCESS" ? "SENT" : retryAllowed ? "RETRY_WAIT" : outcome === "UNKNOWN" ? "UNKNOWN" : "DEAD";
      await client.query(`UPDATE notification_deliveries SET status=$2::varchar, claim_token=NULL, lease_until=NULL,
        next_attempt_at=CASE WHEN $2::varchar='RETRY_WAIT' THEN clock_timestamp()+($3::double precision * interval '1 millisecond') ELSE NULL END,
        updated_at=clock_timestamp() WHERE id=$1`, [id, status, retryDelayMs ?? 0]);
      if (outcome !== "SUCCESS") await this.handoff(client, id, attempt.rows[0].id,
        retryAllowed ? "RETRY" : outcome === "UNKNOWN" ? "REVIEW" : "DEAD");
    });
  }

  private async handoff(client: PoolClient, id: string, attemptId: string, destination: string) {
    await client.query(`INSERT INTO notification_handoffs(delivery_id, attempt_id, destination) VALUES($1,$2,$3)
      ON CONFLICT(attempt_id,destination) DO NOTHING`, [id, attemptId, destination]);
  }

  async recoverExpired(limit = 100): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new NotificationStoreError("INVALID_ARGUMENT");
    return this.transaction(async client => {
      const expired = await client.query(`SELECT id,claim_token FROM notification_deliveries WHERE status='PROCESSING'
        AND lease_until<=clock_timestamp() ORDER BY lease_until LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
      for (const row of expired.rows) {
        const attempts = await client.query("SELECT id,phase FROM notification_attempts WHERE delivery_id=$1 AND claim_token=$2", [row.id, row.claim_token]);
        const attempt = attempts.rows[0];
        if (!attempt || !["CLAIMED", "CALL_STARTED"].includes(attempt.phase)) throw new NotificationStoreError("STORE_UNAVAILABLE");
        const unknown = attempt.phase === "CALL_STARTED";
        await client.query(`UPDATE notification_attempts SET phase=$2, outcome=$3, error_code='LEASE_EXPIRED', finished_at=clock_timestamp() WHERE id=$1`,
          [attempt.id, unknown ? "FINISHED" : "ABANDONED", unknown ? "UNKNOWN" : null]);
        await client.query(`UPDATE notification_deliveries SET status=$2, claim_token=NULL, lease_until=NULL, updated_at=clock_timestamp() WHERE id=$1`,
          [row.id, unknown ? "UNKNOWN" : "PENDING"]);
        if (unknown) await this.handoff(client, row.id, attempt.id, "REVIEW");
      }
      return expired.rowCount ?? 0;
    });
  }
}
