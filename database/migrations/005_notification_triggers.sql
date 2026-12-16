BEGIN;

ALTER TABLE notification_deliveries
    DROP CONSTRAINT notification_deliveries_milestone_check,
    DROP CONSTRAINT notification_deliveries_status_check,
    ADD CONSTRAINT notification_deliveries_milestone_check CHECK (milestone IN (
        'DRIVER_ASSIGNED', 'PICKED_UP', 'DELIVERED', 'FAILED_DELIVERY',
        'NOTIFICATION_NEAR_DESTINATION', 'NOTIFICATION_LATE_RISK'
    )),
    ADD CONSTRAINT notification_deliveries_status_check CHECK (
        status IN ('PENDING', 'PROCESSING', 'SENT', 'RETRY_WAIT', 'DEAD', 'UNKNOWN')
        OR (status = 'SUPPRESSED' AND milestone IN ('NOTIFICATION_NEAR_DESTINATION', 'NOTIFICATION_LATE_RISK'))
    );

-- Keep trigger Outbox rows for the shipment's deduplication lifetime.
CREATE UNIQUE INDEX uq_outbox_notification_trigger
    ON outbox_messages (shipment_id, event_type)
    WHERE event_type IN ('NOTIFICATION_NEAR_DESTINATION', 'NOTIFICATION_LATE_RISK');

-- Guard the provider even if the queue receives a second event ID for a milestone.
CREATE UNIQUE INDEX uq_notification_delivery_trigger
    ON notification_deliveries (shipment_id, milestone)
    WHERE milestone IN ('NOTIFICATION_NEAR_DESTINATION', 'NOTIFICATION_LATE_RISK');

COMMIT;
