import { z } from "zod";

export const NOTIFICATION_TRIGGER_ROUTES = {
  NOTIFICATION_NEAR_DESTINATION: "notification.trigger.near_destination",
  NOTIFICATION_LATE_RISK: "notification.trigger.late_risk",
} as const;

export type NotificationTrigger = keyof typeof NOTIFICATION_TRIGGER_ROUTES;
export function isNotificationTrigger(value: string): value is NotificationTrigger {
  return Object.hasOwn(NOTIFICATION_TRIGGER_ROUTES, value);
}

const statusMilestone = z.enum(["PICKED_UP", "DELIVERED", "FAILED_DELIVERY"]);
export type NotificationMilestone = "DRIVER_ASSIGNED" | z.infer<typeof statusMilestone> | NotificationTrigger;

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

// Business events allow additive fields under section 7. Internal trigger envelopes are strict.
const notificationEvent = z.discriminatedUnion("eventType", [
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
  z.strictObject({
    ...envelope,
    eventType: z.literal("NOTIFICATION_NEAR_DESTINATION"),
    data: z.strictObject({}),
  }),
  z.strictObject({
    ...envelope,
    eventType: z.literal("NOTIFICATION_LATE_RISK"),
    data: z.strictObject({}),
  }),
]);

export type NotificationEvent = z.infer<typeof notificationEvent>;
export type NotificationDecision =
  | { action: "SEND"; event: NotificationEvent; milestone: NotificationMilestone }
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

  const parsed = notificationEvent.safeParse(value);
  if (!parsed.success) {
    return {
      action: "INVALID",
      reason: "INVALID_EVENT",
      // Schema-owned paths and codes only: no input values or Zod messages.
      issues: parsed.error.issues.map(issue => ({ field: issue.path.join("."), code: issue.code })),
    };
  }

  const event = parsed.data;
  if (event.eventType === "DRIVER_ASSIGNED" || isNotificationTrigger(event.eventType)) {
    return { action: "SEND", event, milestone: event.eventType };
  }
  if (event.eventType === "SHIPMENT_STATUS_CHANGED") {
    const milestone = statusMilestone.safeParse(event.data.toStatus);
    if (milestone.success) return { action: "SEND", event, milestone: milestone.data };
  }
  return { action: "SKIP", event, reason: "NOT_NOTIFICATION_MILESTONE" };
}
