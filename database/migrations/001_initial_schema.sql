
-- Logistics & Delivery Platform
-- Migration 001: Initial Database Schema
-- PostgreSQL 16 + PostGIS

BEGIN;

-- ===========================================
-- 1. EXTENSIONS
-- ===========================================

CREATE EXTENSION IF NOT EXISTS postgis;

-- ===========================================
-- 2. USERS
-- ===========================================

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name VARCHAR(150) NOT NULL,
    email VARCHAR(255) NOT NULL,
    phone VARCHAR(20),
    password_hash TEXT,
    role VARCHAR(20) NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT chk_users_role CHECK (
        role IN ('CUSTOMER', 'DRIVER', 'DISPATCHER', 'ADMIN')
    ),
    CONSTRAINT chk_users_name CHECK (
        LENGTH(TRIM(full_name)) > 0
    ),
    CONSTRAINT chk_users_email CHECK (
        LENGTH(TRIM(email)) > 0
    )
);

CREATE UNIQUE INDEX ux_users_email_ci
ON users (LOWER(email));

-- ===========================================
-- 3. DRIVERS
-- ===========================================

CREATE TABLE drivers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE,
    vehicle_type VARCHAR(30),
    license_plate VARCHAR(20),
    availability_status VARCHAR(20) NOT NULL DEFAULT 'OFFLINE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_drivers_user
        FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_drivers_status CHECK (
        availability_status IN ('AVAILABLE', 'BUSY', 'OFFLINE')
    )
);

CREATE INDEX idx_drivers_availability
ON drivers (availability_status);

-- ===========================================
-- 4. SHIPMENTS
-- ===========================================

CREATE TABLE shipments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tracking_code VARCHAR(30) NOT NULL UNIQUE,
    customer_id UUID NOT NULL,
    driver_id UUID,

    recipient_name VARCHAR(150) NOT NULL,
    recipient_phone VARCHAR(20) NOT NULL,

    pickup_address TEXT NOT NULL,
    dropoff_address TEXT NOT NULL,

    pickup_geom GEOGRAPHY(POINT, 4326) NOT NULL,
    dropoff_geom GEOGRAPHY(POINT, 4326) NOT NULL,

    weight_kg NUMERIC(10,2) NOT NULL,

    current_status VARCHAR(30) NOT NULL DEFAULT 'CREATED',

    estimated_delivery_at TIMESTAMPTZ,
    promised_delivery_at TIMESTAMPTZ,
    late_risk BOOLEAN NOT NULL DEFAULT FALSE,

    version INTEGER NOT NULL DEFAULT 0,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    delivered_at TIMESTAMPTZ,

    CONSTRAINT fk_shipments_customer
        FOREIGN KEY (customer_id)
        REFERENCES users(id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_shipments_driver
        FOREIGN KEY (driver_id)
        REFERENCES drivers(id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_shipments_weight CHECK (
        weight_kg > 0
    ),

    CONSTRAINT chk_shipments_version CHECK (
        version >= 0
    ),

    CONSTRAINT chk_shipments_tracking_code CHECK (
        LENGTH(TRIM(tracking_code)) > 0
    ),

    CONSTRAINT chk_shipments_status CHECK (
        current_status IN (
            'CREATED',
            'ASSIGNED',
            'PICKED_UP',
            'IN_TRANSIT',
            'DELIVERED',
            'FAILED_DELIVERY'
        )
    ),

    CONSTRAINT chk_shipments_driver_assignment CHECK (
        (current_status = 'CREATED' AND driver_id IS NULL)
        OR
        (current_status <> 'CREATED' AND driver_id IS NOT NULL)
    ),

    CONSTRAINT chk_shipments_delivered_at CHECK (
        (current_status = 'DELIVERED' AND delivered_at IS NOT NULL)
        OR
        (current_status <> 'DELIVERED' AND delivered_at IS NULL)
    )
);

CREATE INDEX idx_shipments_customer
ON shipments (customer_id, created_at DESC);

CREATE INDEX idx_shipments_driver
ON shipments (driver_id, current_status);

CREATE INDEX idx_shipments_status
ON shipments (current_status, created_at DESC);

CREATE UNIQUE INDEX ux_shipments_active_driver
ON shipments (driver_id)
WHERE current_status IN (
    'ASSIGNED',
    'PICKED_UP',
    'IN_TRANSIT'
);

-- ===========================================
-- 5. SHIPMENT EVENTS
-- ===========================================

CREATE TABLE shipment_events (
    event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    shipment_id UUID NOT NULL,

    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    event_type VARCHAR(60) NOT NULL,

    from_status VARCHAR(30),
    to_status VARCHAR(30),

    payload JSONB NOT NULL DEFAULT '{}'::jsonb,

    occurred_at TIMESTAMPTZ NOT NULL,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT fk_events_shipment
        FOREIGN KEY (shipment_id)
        REFERENCES shipments(id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_events_type CHECK (
        LENGTH(TRIM(event_type)) > 0
    ),

    CONSTRAINT chk_events_idempotency CHECK (
        LENGTH(TRIM(idempotency_key)) > 0
    ),

    CONSTRAINT chk_events_payload CHECK (
        jsonb_typeof(payload) = 'object'
    )
);

CREATE INDEX idx_events_shipment_time
ON shipment_events (shipment_id, occurred_at DESC);

-- ===========================================
-- 6. DRIVER LOCATION HISTORY
-- ===========================================

CREATE TABLE driver_location_history (
    id UUID NOT NULL DEFAULT gen_random_uuid(),
    gps_event_id UUID NOT NULL,

    driver_id UUID NOT NULL,
    shipment_id UUID,

    location GEOGRAPHY(POINT, 4326) NOT NULL,

    speed_kmh NUMERIC(6,2),
    heading SMALLINT,
    sequence_number BIGINT NOT NULL,

    recorded_at TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT pk_gps_history
        PRIMARY KEY (id, recorded_at),

    CONSTRAINT ux_gps_event_time
        UNIQUE (gps_event_id, recorded_at),

    CONSTRAINT fk_gps_driver
        FOREIGN KEY (driver_id)
        REFERENCES drivers(id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_gps_shipment
        FOREIGN KEY (shipment_id)
        REFERENCES shipments(id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_gps_speed CHECK (
        speed_kmh IS NULL OR speed_kmh >= 0
    ),

    CONSTRAINT chk_gps_heading CHECK (
        heading IS NULL OR heading BETWEEN 0 AND 359
    ),

    CONSTRAINT chk_gps_sequence CHECK (
        sequence_number >= 0
    )
)
PARTITION BY RANGE (recorded_at);

-- Monthly partitions (UTC)

CREATE TABLE driver_location_history_2026_10
PARTITION OF driver_location_history
FOR VALUES FROM ('2026-10-01 00:00:00+00')
TO ('2026-11-01 00:00:00+00');

CREATE TABLE driver_location_history_2026_11
PARTITION OF driver_location_history
FOR VALUES FROM ('2026-11-01 00:00:00+00')
TO ('2026-12-01 00:00:00+00');

CREATE TABLE driver_location_history_2026_12
PARTITION OF driver_location_history
FOR VALUES FROM ('2026-12-01 00:00:00+00')
TO ('2027-01-01 00:00:00+00');

-- Records outside the configured monthly ranges

CREATE TABLE driver_location_history_default
PARTITION OF driver_location_history DEFAULT;

CREATE INDEX idx_gps_driver_time
ON driver_location_history (driver_id, recorded_at DESC);

CREATE INDEX idx_gps_shipment_time
ON driver_location_history (shipment_id, recorded_at DESC);

CREATE INDEX idx_gps_location
ON driver_location_history USING GIST (location);

-- ===========================================
-- 7. OUTBOX MESSAGES
-- ===========================================

CREATE TABLE outbox_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    shipment_id UUID NOT NULL,

    event_type VARCHAR(60) NOT NULL,
    routing_key VARCHAR(120) NOT NULL,
    payload JSONB NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',

    retry_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ,
    last_error TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    published_at TIMESTAMPTZ,

    CONSTRAINT fk_outbox_shipment
        FOREIGN KEY (shipment_id)
        REFERENCES shipments(id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_outbox_status CHECK (
        status IN ('PENDING', 'PUBLISHED', 'FAILED')
    ),

    CONSTRAINT chk_outbox_retry CHECK (
        retry_count >= 0
    ),

    CONSTRAINT chk_outbox_type CHECK (
        LENGTH(TRIM(event_type)) > 0
    ),

    CONSTRAINT chk_outbox_routing CHECK (
        LENGTH(TRIM(routing_key)) > 0
    ),

    CONSTRAINT chk_outbox_published_at CHECK (
        (status = 'PUBLISHED' AND published_at IS NOT NULL)
        OR
        (status <> 'PUBLISHED' AND published_at IS NULL)
    )
);

CREATE INDEX idx_outbox_pending
ON outbox_messages (next_attempt_at, created_at)
WHERE status = 'PENDING';

CREATE INDEX idx_outbox_shipment
ON outbox_messages (shipment_id, created_at DESC);

COMMIT;
