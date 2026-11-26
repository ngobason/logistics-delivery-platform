import { z } from "zod";

// Inject a Pool/PoolClient-compatible query interface; never open a connection here.
export interface RecipientDatabase {
  query(sql: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export type NotificationRecipient = { customerId: string; email: string };
export type RecipientLookup =
  | { status: "FOUND"; recipient: NotificationRecipient }
  | { status: "RECIPIENT_ERROR"; code: "INVALID_SHIPMENT_ID" | "SHIPMENT_NOT_FOUND" | "CUSTOMER_NOT_FOUND" | "INVALID_CUSTOMER" | "CUSTOMER_INACTIVE" | "INVALID_CONTACT" }
  | { status: "LOOKUP_ERROR"; code: "RECIPIENT_LOOKUP_FAILED" };

const email = z.email().max(255);

/** Resolve the shipment's current Customer. No fallback to actor/driver/recipient_phone. */
export async function lookupNotificationRecipient(db: RecipientDatabase, shipmentId: string): Promise<RecipientLookup> {
  if (!z.uuid().safeParse(shipmentId).success) {
    return { status: "RECIPIENT_ERROR", code: "INVALID_SHIPMENT_ID" };
  }
  let rows: Record<string, unknown>[];
  try {
    ({ rows } = await db.query(
      `SELECT s.customer_id, u.id AS user_id, u.role, u.is_active, u.email
       FROM shipments s LEFT JOIN users u ON u.id = s.customer_id
       WHERE s.id = $1`,
      [shipmentId],
    ));
  } catch {
    // Database exceptions can include SQL, credentials or contact values.
    return { status: "LOOKUP_ERROR", code: "RECIPIENT_LOOKUP_FAILED" };
  }
  const row = rows[0];
  if (!row) return { status: "RECIPIENT_ERROR", code: "SHIPMENT_NOT_FOUND" };
  if (row.user_id == null) return { status: "RECIPIENT_ERROR", code: "CUSTOMER_NOT_FOUND" };
  if (!z.uuid().safeParse(row.customer_id).success || row.user_id !== row.customer_id || row.role !== "CUSTOMER") {
    return { status: "RECIPIENT_ERROR", code: "INVALID_CUSTOMER" };
  }
  if (row.is_active !== true) return { status: "RECIPIENT_ERROR", code: "CUSTOMER_INACTIVE" };
  if (!email.safeParse(row.email).success) return { status: "RECIPIENT_ERROR", code: "INVALID_CONTACT" };
  return { status: "FOUND", recipient: { customerId: row.customer_id as string, email: row.email as string } };
}
