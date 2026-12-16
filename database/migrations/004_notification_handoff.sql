-- Notification handoff leases and safe rejection journal; extends migration 003.
-- Extends 003; no changes to 001, 002, business events or provider dedupe.
BEGIN;
ALTER TABLE notification_handoffs
    ADD COLUMN claim_token UUID,
    ADD COLUMN lease_until TIMESTAMPTZ,
    ADD COLUMN next_publish_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN publish_attempts INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN rejection_digest VARCHAR(64),
    ADD COLUMN rejection_code VARCHAR(30),
    ADD CONSTRAINT chk_handoff_publish_attempts CHECK (publish_attempts >= 0),
    ADD CONSTRAINT chk_handoff_lease_pair
        CHECK ((claim_token IS NULL) = (lease_until IS NULL)),
    ADD CONSTRAINT chk_handoff_confirmed_unclaimed
        CHECK (status <> 'CONFIRMED' OR claim_token IS NULL),
    ADD CONSTRAINT chk_handoff_rejection_pair
        CHECK ((rejection_digest IS NULL) = (rejection_code IS NULL)),
    ADD CONSTRAINT chk_handoff_rejection_digest
        CHECK (rejection_digest IS NULL OR rejection_digest ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT chk_handoff_rejection_code
        CHECK (rejection_code IS NULL OR rejection_code IN
            ('INVALID_EVENT','EVENT_ID_CONFLICT','RECIPIENT_ERROR','RECIPIENT_CHANGED')),
    ADD CONSTRAINT chk_handoff_rejection_target
        -- 003 still enforces the nullable ID pair and composite attempt FK.
        -- Retry recipient failures must retain their delivery/attempt lineage.
        CHECK (rejection_digest IS NULL OR destination IN ('DEAD','REVIEW'));
CREATE INDEX idx_handoff_publish_due
    ON notification_handoffs(next_publish_at, created_at)
    WHERE status = 'PENDING';
CREATE INDEX idx_handoff_publish_lease
    ON notification_handoffs(lease_until)
    WHERE status = 'PENDING' AND claim_token IS NOT NULL;
CREATE UNIQUE INDEX uq_handoff_rejection
    ON notification_handoffs(rejection_digest, rejection_code)
    WHERE rejection_digest IS NOT NULL;
-- PENDING also covers a publisher claim. Claim in a short DB transaction;
-- publish outside it; confirm using matching unexpired token, clear lease.
-- Broker errors clear/recover the claim and advance next_publish_at.
-- A confirmed publish followed by DB failure can be republished with the
-- original handoff id; receivers must check DB identity/state/generation.
-- rejection_digest is an HMAC, never raw payload or an unkeyed PII hash.
COMMIT;
