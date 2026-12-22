import type { NotificationEvent } from "./notification-policy";
import type { RecipientDatabase } from "./notification-recipient";

export async function projectNotificationInbox(db: RecipientDatabase, event: NotificationEvent) {
  const kind = event.eventType === "NOTIFICATION_NEAR_DESTINATION" ? "NEAR_DESTINATION"
    : event.eventType === "SHIPMENT_STATUS_CHANGED" ? event.data.toStatus : null;
  if (kind !== "PICKED_UP" && kind !== "IN_TRANSIT" && kind !== "NEAR_DESTINATION" && kind !== "DELIVERED") return;
  await db.query(`
    INSERT INTO customer_notification_inbox (event_id, shipment_id, customer_id, kind, occurred_at)
    SELECT $1, s.id, s.customer_id, $3::varchar, $4
    FROM shipments s JOIN users u ON u.id = s.customer_id
    WHERE s.id = $2 AND u.is_active AND u.role = 'CUSTOMER'
      AND ($3::varchar <> 'NEAR_DESTINATION' OR EXISTS (
        SELECT 1 FROM outbox_messages o
        WHERE o.shipment_id = s.id AND o.event_type = 'NOTIFICATION_NEAR_DESTINATION'
          AND o.routing_key = 'notification.trigger.near_destination' AND o.payload = $5::jsonb
      ))
    ON CONFLICT DO NOTHING
  `, [event.eventId, event.shipmentId, kind, event.occurredAt, JSON.stringify(event)]);
}
