BEGIN;

CREATE TABLE customer_notification_inbox (
    event_id UUID PRIMARY KEY,
    customer_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    shipment_id UUID NOT NULL REFERENCES shipments(id) ON DELETE RESTRICT,
    kind VARCHAR(30) NOT NULL CHECK (kind IN ('PICKED_UP', 'IN_TRANSIT', 'NEAR_DESTINATION', 'DELIVERED')),
    occurred_at TIMESTAMPTZ NOT NULL,
    read_at TIMESTAMPTZ,
    UNIQUE (shipment_id, kind)
);

CREATE INDEX idx_customer_notification_recent
    ON customer_notification_inbox (customer_id, occurred_at DESC, event_id DESC);

CREATE INDEX idx_customer_notification_unread
    ON customer_notification_inbox (customer_id, shipment_id) WHERE read_at IS NULL;

COMMIT;
