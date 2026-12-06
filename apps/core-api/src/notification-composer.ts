import { evaluateNotificationPolicy, type NotificationDecision } from "./notification-policy";
import { lookupNotificationRecipient, type RecipientDatabase, type RecipientLookup, type NotificationRecipient } from "./notification-recipient";

export type NotificationMilestone = "DRIVER_ASSIGNED" | "PICKED_UP" | "DELIVERED" | "FAILED_DELIVERY";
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
};

/** Prepare only: no provider call, persistence, ACK or retry. */
export async function prepareNotification(input: unknown, db: RecipientDatabase): Promise<PreparedNotification> {
  const decision = evaluateNotificationPolicy(input);
  if (decision.action !== "SEND") return decision;
  const event = decision.event;
  const lookup = await lookupNotificationRecipient(db, event.shipmentId);
  if (lookup.status !== "FOUND") return lookup;

  // SEND is determined exclusively by the existing policy, not a second trigger policy.
  const milestone = (event.eventType === "DRIVER_ASSIGNED" ? event.eventType :
    event.eventType === "SHIPMENT_STATUS_CHANGED" ? event.data.toStatus : neverSend()) as NotificationMilestone;
  const template = templates[milestone];
  return {
    status: "READY",
    notification: {
      eventId: event.eventId, shipmentId: event.shipmentId, milestone, channel: "EMAIL",
      recipient: lookup.recipient, subject: template.subject,
      // Free-text reason is not classified/redacted by the current contract.
      // Keep it out of the MVP template rather than forwarding potentially private data.
      text: `${template.text} Mã vận đơn: ${event.shipmentId}.`,
    },
  };
}

function neverSend(): never {
  throw new Error("Unsupported notification milestone");
}
