import { evaluateNotificationPolicy, type NotificationDecision, type NotificationMilestone } from "./notification-policy";
import { lookupNotificationRecipient, type RecipientDatabase, type RecipientLookup, type NotificationRecipient } from "./notification-recipient";

export type NotificationMessage = {
  eventId: string;
  shipmentId: string;
  milestone: NotificationMilestone;
  channel: "EMAIL";
  recipient: NotificationRecipient;
  subject: string;
  text: string;
};
export type PreparedNotification =
  | Exclude<NotificationDecision, { action: "SEND" }>
  | Exclude<RecipientLookup, { status: "FOUND" }>
  | { status: "READY"; notification: NotificationMessage };

const templates: Record<NotificationMilestone, { subject: string; text: string }> = {
  DRIVER_ASSIGNED: { subject: "Đã phân công tài xế", text: "Vận đơn đã được phân công tài xế." },
  PICKED_UP: { subject: "Đã lấy hàng", text: "Hàng của vận đơn đã được lấy." },
  DELIVERED: { subject: "Giao hàng thành công", text: "Vận đơn đã được giao thành công." },
  FAILED_DELIVERY: { subject: "Giao hàng không thành công", text: "Vận đơn chưa được giao thành công." },
  NOTIFICATION_NEAR_DESTINATION: { subject: "Tài xế đang đến gần", text: "Tài xế đang ở gần điểm giao hàng." },
  NOTIFICATION_LATE_RISK: { subject: "Vận đơn có nguy cơ giao trễ", text: "Vận đơn có thể được giao sau thời hạn cam kết." },
};

/** Prepare only: no provider call, persistence, ACK or retry. */
export async function prepareNotification(input: unknown, db: RecipientDatabase): Promise<PreparedNotification> {
  const decision = evaluateNotificationPolicy(input);
  if (decision.action !== "SEND") return decision;
  const event = decision.event;
  return composeStoredNotification({ eventId: event.eventId, shipmentId: event.shipmentId, milestone: decision.milestone }, db);
}

/** Retry uses stored identity/milestone, never a reconstructed business event. */
export async function composeStoredNotification(meta: { eventId: string; shipmentId: string; milestone: NotificationMilestone }, db: RecipientDatabase): Promise<PreparedNotification> {
  const lookup = await lookupNotificationRecipient(db, meta.shipmentId);
  if (lookup.status !== "FOUND") return lookup;
  const template = templates[meta.milestone];
  return {
    status: "READY",
    notification: {
      eventId: meta.eventId, shipmentId: meta.shipmentId, milestone: meta.milestone, channel: "EMAIL",
      recipient: lookup.recipient, subject: template.subject,
      // Free-text reason is not classified/redacted by the current contract.
      // Keep it out of the MVP template rather than forwarding potentially private data.
      text: `${template.text} Mã vận đơn: ${meta.shipmentId}.`,
    },
  };
}
