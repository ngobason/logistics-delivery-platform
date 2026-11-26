-- Independent of GPS migration 002. Notification-owned state only.
BEGIN;
CREATE TABLE notification_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL UNIQUE,
    shipment_id UUID NOT NULL REFERENCES shipments(id) ON DELETE RESTRICT,
    customer_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    shipment_version INTEGER NOT NULL CHECK (shipment_version >= 0),
    milestone VARCHAR(30) NOT NULL CHECK (milestone IN ('DRIVER_ASSIGNED','PICKED_UP','DELIVERED','FAILED_DELIVERY')),
    channel VARCHAR(10) NOT NULL DEFAULT 'EMAIL' CHECK (channel = 'EMAIL'),
    template_version INTEGER NOT NULL DEFAULT 1 CHECK (template_version > 0),
    event_digest VARCHAR(64) NOT NULL CHECK (event_digest ~ '^[0-9a-f]{64}$'),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PROCESSING','SENT','RETRY_WAIT','DEAD','UNKNOWN')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at TIMESTAMPTZ,
    claim_token UUID,
    lease_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(event_id, milestone, customer_id, channel),
    CHECK ((status = 'PROCESSING') = (claim_token IS NOT NULL AND lease_until IS NOT NULL)),
    CHECK ((claim_token IS NULL) = (lease_until IS NULL)),
    CHECK ((status = 'RETRY_WAIT') = (next_attempt_at IS NOT NULL))
);
CREATE INDEX idx_notification_due ON notification_deliveries(next_attempt_at, created_at) WHERE status IN ('PENDING','RETRY_WAIT');
CREATE INDEX idx_notification_leases ON notification_deliveries(lease_until) WHERE status = 'PROCESSING';

CREATE TABLE notification_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delivery_id UUID NOT NULL REFERENCES notification_deliveries(id) ON DELETE RESTRICT,
    attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
    claim_token UUID NOT NULL UNIQUE,
    phase VARCHAR(20) NOT NULL CHECK (phase IN ('CLAIMED','CALL_STARTED','FINISHED','ABANDONED')),
    outcome VARCHAR(30) CHECK (outcome IN ('SUCCESS','TRANSIENT_FAILURE','PERMANENT_FAILURE','UNKNOWN')),
    error_code VARCHAR(30) CHECK (error_code IN ('PROVIDER_TRANSIENT','PROVIDER_PERMANENT','PROVIDER_UNKNOWN','LEASE_EXPIRED')),
    claimed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    call_started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    UNIQUE(delivery_id, attempt_no),
    CHECK ((phase = 'FINISHED') = (outcome IS NOT NULL)),
    CHECK ((phase IN ('FINISHED','ABANDONED')) = (finished_at IS NOT NULL)),
    CHECK ((phase IN ('CALL_STARTED','FINISHED')) = (call_started_at IS NOT NULL)),
    CHECK ((outcome IS NULL OR outcome = 'SUCCESS') OR error_code IS NOT NULL),
    CHECK (outcome IS DISTINCT FROM 'SUCCESS' OR error_code IS NULL)
);
CREATE INDEX idx_notification_attempt_delivery ON notification_attempts(delivery_id, claimed_at);

CREATE TABLE notification_handoffs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Nullable pair reserves the approved rejection-intent path for C2.1f:
    -- malformed messages may not have a delivery/attempt yet.
    delivery_id UUID REFERENCES notification_deliveries(id) ON DELETE RESTRICT,
    attempt_id UUID REFERENCES notification_attempts(id) ON DELETE RESTRICT,
    event_id UUID,
    generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
    destination VARCHAR(10) NOT NULL CHECK (destination IN ('RETRY','DEAD','REVIEW')),
    status VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    confirmed_at TIMESTAMPTZ,
    UNIQUE(attempt_id, destination),
    CHECK ((delivery_id IS NULL) = (attempt_id IS NULL)),
    CHECK ((status = 'CONFIRMED') = (confirmed_at IS NOT NULL)),
    UNIQUE(id, delivery_id)
);
-- Prevent a handoff from referencing another delivery's attempt.
ALTER TABLE notification_attempts ADD CONSTRAINT uq_notification_attempt_identity UNIQUE(id, delivery_id);
ALTER TABLE notification_handoffs ADD CONSTRAINT fk_notification_handoff_attempt
    FOREIGN KEY(attempt_id, delivery_id) REFERENCES notification_attempts(id, delivery_id);
CREATE INDEX idx_notification_handoff_pending ON notification_handoffs(created_at) WHERE status = 'PENDING';
COMMIT;
