-- Apply after 001_initial_schema.sql. The unpartitioned ledger enforces global
-- event identity: a partitioned history index alone cannot deduplicate across months.
BEGIN;
CREATE TABLE gps_processed_events (
    event_id UUID PRIMARY KEY,
    driver_id UUID NOT NULL REFERENCES drivers(id),
    payload JSONB NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE driver_latest_locations (
    driver_id UUID PRIMARY KEY REFERENCES drivers(id),
    event_id UUID NOT NULL REFERENCES gps_processed_events(event_id),
    shipment_id UUID REFERENCES shipments(id),
    recorded_at TIMESTAMPTZ NOT NULL,
    sequence_number BIGINT NOT NULL CHECK (sequence_number >= 0),
    payload JSONB NOT NULL
);
-- Durable projection used to rebuild Redis after eviction/restart.
CREATE INDEX idx_latest_location_shipment ON driver_latest_locations (shipment_id);
COMMIT;
