import { z } from "zod";

const shipmentStatus = z.enum([
  "CREATED", "ASSIGNED", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY",
]);

const envelope = {
  eventId: z.uuid(),
  schemaVersion: z.literal(1),
  shipmentId: z.uuid(),
  shipmentVersion: z.number().int().nonnegative(),
  occurredAt: z.iso.datetime({ offset: true }).refine(
    value => value.endsWith("Z") || value.endsWith("+00:00"),
    { message: "Expected UTC timestamp" },
  ),
};

// Objects intentionally allow additive fields (Event Contract section 7).
// Parsed results contain only fields understood by this consumer.
const businessEvent = z.discriminatedUnion("eventType", [
  z.object({
    ...envelope,
    eventType: z.literal("SHIPMENT_CREATED"),
    data: z.object({ trackingCode: z.string(), customerId: z.uuid(), status: z.literal("CREATED") }),
  }),
  z.object({
    ...envelope,
    eventType: z.literal("DRIVER_ASSIGNED"),
    data: z.object({ driverId: z.uuid(), previousStatus: z.literal("CREATED"), newStatus: z.literal("ASSIGNED") }),
  }),
  z.object({
    ...envelope,
    eventType: z.literal("SHIPMENT_STATUS_CHANGED"),
    data: z.object({
      fromStatus: shipmentStatus,
      toStatus: shipmentStatus,
      actorId: z.uuid(),
      reason: z.string().nullable(),
    }),
  }),
]);

export type NotificationEvent = z.infer<typeof businessEvent>;
export type NotificationDecision =
  | { action: "SEND"; event: NotificationEvent }
  | { action: "SKIP"; event: NotificationEvent; reason: "NOT_NOTIFICATION_MILESTONE" }
  | { action: "INVALID"; reason: "INVALID_JSON" | "INVALID_EVENT"; issues: Array<{ field: string; code: string }> };

/** Accept a decoded JSON value or JSON text. No I/O, recipient lookup or sending.
 * SEND selects a milestone only; it does not authorize a recipient or prove delivery.
 */
export function evaluateNotificationPolicy(input: unknown): NotificationDecision {
  let value: unknown = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      // Never expose parser errors, which can include raw message content.
      return { action: "INVALID", reason: "INVALID_JSON", issues: [] };
    }
  }

  const parsed = businessEvent.safeParse(value);
  if (!parsed.success) {
    return {
      action: "INVALID",
      reason: "INVALID_EVENT",
      // Schema-owned paths and codes only: no input values or Zod messages.
      issues: parsed.error.issues.map(issue => ({ field: issue.path.join("."), code: issue.code })),
    };
  }

  const event = parsed.data;
  if (event.eventType === "DRIVER_ASSIGNED" ||
      (event.eventType === "SHIPMENT_STATUS_CHANGED" &&
       ["PICKED_UP", "DELIVERED", "FAILED_DELIVERY"].includes(event.data.toStatus))) {
    return { action: "SEND", event };
  }
  return { action: "SKIP", event, reason: "NOT_NOTIFICATION_MILESTONE" };
}
