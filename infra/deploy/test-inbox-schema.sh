#!/usr/bin/env bash
# Run only against the disposable release-candidate database.
set -euo pipefail

level=${1:?Expected migration level 005 or 006}
shift
postgres=("$@" -qAt)
probe=$(cat infra/deploy/check-inbox-schema.sql)
[[ "$("${postgres[@]}" -c 'SELECT current_database(), current_user')" == 'release_test|release_test' ]]

if [[ "$level" == 005 ]]; then
  if [[ $("${postgres[@]}" -c "$probe" 2>/dev/null || true) == t ]]; then
    echo 'FAIL: migration 005 was accepted.' >&2
    exit 1
  fi
  echo 'PASS: migration 005 rejected.'
  exit 0
fi
[[ "$level" == 006 ]]

expect() {
  local label=$1 expected=$2 sql=$3 result
  result=$("${postgres[@]}" -c "$sql")
  if [[ "$result" != "$expected" ]]; then
    echo "FAIL: $label" >&2
    exit 1
  fi
  echo "PASS: $label"
}

expect 'canonical migration 006' t "BEGIN READ ONLY; $probe COMMIT;"

# Every mutation runs in its own rolled-back transaction.
inbox='ALTER TABLE customer_notification_inbox'
expect 'missing shipment and kind uniqueness' f "BEGIN; $inbox
  DROP CONSTRAINT customer_notification_inbox_shipment_id_kind_key; $probe ROLLBACK;"
expect 'incorrect column nullability' f "BEGIN; $inbox
  ALTER COLUMN occurred_at DROP NOT NULL; $probe ROLLBACK;"
expect 'missing customer foreign key' f "BEGIN; $inbox
  DROP CONSTRAINT customer_notification_inbox_customer_id_fkey; $probe ROLLBACK;"
expect 'extra customer unique constraint' f "BEGIN; $inbox
  ADD UNIQUE (customer_id); $probe ROLLBACK;"
expect 'standalone customer unique index' f "BEGIN;
  CREATE UNIQUE INDEX extra_customer_unique ON customer_notification_inbox (customer_id);
  $probe ROLLBACK;"
expect 'extra restrictive unvalidated check' f "BEGIN; $inbox
  ADD CHECK (kind <> 'IN_TRANSIT') NOT VALID; $probe ROLLBACK;"
expect 'extra restrictive exclusion constraint' f "BEGIN; $inbox
  ADD EXCLUDE USING btree (customer_id WITH =); $probe ROLLBACK;"
expect 'equivalent CHECK outside the supported representation' f "BEGIN; $inbox
  DROP CONSTRAINT customer_notification_inbox_kind_check,
  ADD CHECK (kind = 'PICKED_UP' OR kind = 'IN_TRANSIT'
    OR kind = 'NEAR_DESTINATION' OR kind = 'DELIVERED'); $probe ROLLBACK;"
expect 'compatible renames and an extra non-unique index' t "BEGIN; $inbox
  RENAME CONSTRAINT customer_notification_inbox_shipment_id_kind_key TO alternate_identity;
  ALTER INDEX idx_customer_notification_recent RENAME TO alternate_recent;
  CREATE INDEX extra_customer_index ON customer_notification_inbox (customer_id);
  $probe ROLLBACK;"

least_privilege=$(cat <<'SQL'
CREATE ROLE inbox_fixture_app;
GRANT SELECT ON users, shipments, customer_notification_inbox TO inbox_fixture_app;
GRANT INSERT (event_id, shipment_id, customer_id, kind, occurred_at), UPDATE (read_at)
    ON customer_notification_inbox TO inbox_fixture_app;
SQL
)
milestones=$(cat <<'SQL'
WITH customer AS (
    INSERT INTO users (email, full_name, role)
    VALUES ('inbox-schema@example.invalid', 'Inbox schema fixture', 'CUSTOMER')
    RETURNING id
)
INSERT INTO shipments (
    tracking_code, customer_id, recipient_name, recipient_phone, pickup_address, dropoff_address,
    pickup_geom, dropoff_geom, weight_kg
)
SELECT 'INBOX-SCHEMA-FIXTURE', id, 'Fixture', '0000000000', 'Pickup', 'Dropoff',
    'SRID=4326;POINT(106 10)', 'SRID=4326;POINT(107 11)', 1
FROM customer;
SET LOCAL ROLE inbox_fixture_app;
INSERT INTO customer_notification_inbox (event_id, shipment_id, customer_id, kind, occurred_at)
SELECT gen_random_uuid(), s.id, s.customer_id, milestone.kind, now()
FROM shipments AS s JOIN users AS u ON u.id = s.customer_id
CROSS JOIN (VALUES ('PICKED_UP'), ('IN_TRANSIT')) AS milestone(kind)
WHERE s.tracking_code = 'INBOX-SCHEMA-FIXTURE' AND u.is_active AND u.role = 'CUSTOMER'
ON CONFLICT DO NOTHING;
SELECT count(*) = 2 AND count(DISTINCT i.kind) = 2
    AND NOT has_table_privilege('customer_notification_inbox', 'INSERT')
FROM customer_notification_inbox AS i JOIN shipments AS s ON s.id = i.shipment_id
WHERE s.tracking_code = 'INBOX-SCHEMA-FIXTURE';
SQL
)
expect 'non-owner column grants and two milestones for one Customer' $'t\nt' \
  "BEGIN; $least_privilege $milestones $probe ROLLBACK;"
expect 'missing INSERT privilege on one worker column' f "BEGIN; $least_privilege
  REVOKE INSERT (kind) ON customer_notification_inbox FROM inbox_fixture_app;
  SET LOCAL ROLE inbox_fixture_app; $probe ROLLBACK;"
expect 'canonical schema remains valid after fixture rollback' t "BEGIN READ ONLY; $probe COMMIT;"
