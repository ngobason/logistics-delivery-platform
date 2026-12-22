-- Resolve and check SELECT access as the same role that serves the Inbox.
SELECT event_id, customer_id, shipment_id, kind, occurred_at, read_at
FROM customer_notification_inbox LIMIT 0;

WITH inbox AS (
    SELECT oid, relkind, relpersistence FROM pg_class
    WHERE oid = 'customer_notification_inbox'::regclass
), expected(name, data_type, required) AS (
    VALUES ('event_id', 'uuid', true),
           ('customer_id', 'uuid', true),
           ('shipment_id', 'uuid', true),
           ('kind', 'character varying(30)', true),
           ('occurred_at', 'timestamp with time zone', true),
           ('read_at', 'timestamp with time zone', false)
), columns AS (
    SELECT expected.name, a.attnum, format_type(a.atttypid, a.atttypmod) = data_type
           AND a.attnotnull = required AND a.attgenerated = ''
           AND (required OR NOT a.atthasdef
                OR pg_get_expr(d.adbin, d.adrelid, true) = 'NULL::timestamp with time zone') AS compatible
    FROM expected
    LEFT JOIN pg_attribute AS a ON a.attrelid = (SELECT oid FROM inbox)
        AND a.attname = expected.name AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
), keys AS (
    SELECT max(attnum) FILTER (WHERE name = 'event_id') AS event_id,
           max(attnum) FILTER (WHERE name = 'customer_id') AS customer_id,
           max(attnum) FILTER (WHERE name = 'shipment_id') AS shipment_id,
           max(attnum) FILTER (WHERE name = 'kind') AS kind,
           max(attnum) FILTER (WHERE name = 'occurred_at') AS occurred_at,
           bool_and(compatible IS TRUE) AS compatible
    FROM columns
), constraints AS (
    SELECT c.* FROM pg_constraint AS c JOIN inbox ON c.conrelid = inbox.oid
    WHERE c.convalidated
), valid_indexes AS (
    SELECT i.* FROM pg_index AS i JOIN inbox ON i.indrelid = inbox.oid
    WHERE i.indisvalid AND i.indisready AND i.indislive
), inbox_indexes AS (
    SELECT i.*, first_op.opcdefault AND second_op.opcdefault AS default_prefix,
           third_op.opcdefault AS default_third
    FROM valid_indexes AS i
    JOIN pg_class AS idx ON idx.oid = i.indexrelid
    JOIN pg_am AS am ON am.oid = idx.relam AND am.amname = 'btree'
    JOIN pg_opclass AS first_op ON first_op.oid = i.indclass[0]
    JOIN pg_opclass AS second_op ON second_op.oid = i.indclass[1]
    LEFT JOIN pg_opclass AS third_op ON third_op.oid = i.indclass[2]
), allowed_kinds AS (
    SELECT ARRAY[
        quote_literal('PICKED_UP'), quote_literal('IN_TRANSIT'),
        quote_literal('NEAR_DESTINATION'), quote_literal('DELIVERED')
    ] AS literals
)
SELECT inbox.relkind = 'r' AND inbox.relpersistence = 'p' AND keys.compatible
    AND (SELECT count(*) FROM pg_attribute
         WHERE attrelid = inbox.oid AND attnum > 0 AND NOT attisdropped) = 6
    -- The five required constraints below must be the entire integrity contract.
    -- Count even unvalidated constraints, which can still restrict new writes.
    AND (SELECT count(*) FROM pg_constraint WHERE conrelid = inbox.oid) = 5
    -- A standalone unique index can also suppress writes under ON CONFLICT DO NOTHING.
    AND (SELECT count(*) FROM pg_index
         WHERE indrelid = inbox.oid AND (indisunique OR indisexclusion)) = 2
    AND NOT EXISTS (
        SELECT 1 FROM columns WHERE name <> 'read_at'
            AND has_column_privilege(inbox.oid, attnum, 'INSERT') IS NOT TRUE
    )
    AND has_column_privilege(inbox.oid, 'read_at', 'UPDATE')
    AND EXISTS (
        SELECT 1 FROM constraints AS c JOIN valid_indexes AS i ON i.indexrelid = c.conindid
        WHERE c.contype = 'p' AND c.conkey = ARRAY[keys.event_id] AND NOT c.condeferrable
    )
    AND EXISTS (
        SELECT 1 FROM constraints AS c JOIN valid_indexes AS i ON i.indexrelid = c.conindid
        WHERE c.contype = 'u' AND NOT c.condeferrable AND cardinality(c.conkey) = 2
            AND c.conkey @> ARRAY[keys.shipment_id, keys.kind]
    )
    AND NOT EXISTS (
        SELECT 1
        FROM (VALUES (keys.customer_id, 'users'::regclass),
                     (keys.shipment_id, 'shipments'::regclass)) AS fk(column_number, target)
        WHERE NOT EXISTS (
            SELECT 1 FROM constraints AS c
            JOIN pg_attribute AS a ON a.attrelid = fk.target AND a.attname = 'id' AND NOT a.attisdropped
            WHERE c.contype = 'f' AND c.conkey = ARRAY[fk.column_number]
                AND c.confrelid = fk.target AND c.confkey = ARRAY[a.attnum]
                AND c.confdeltype = 'r' AND c.confupdtype = 'a'
        )
    )
    AND EXISTS (
        SELECT 1 FROM constraints AS c CROSS JOIN allowed_kinds
        CROSS JOIN LATERAL regexp_match(pg_get_expr(c.conbin, c.conrelid, true),
            '^kind::text = ANY [(]ARRAY\[(.*)\]::text\[\][)]$') AS match(parts)
        CROSS JOIN LATERAL (
            SELECT array_agg(regexp_replace(literal, '::character varying$', '')) AS literals
            FROM unnest(string_to_array(match.parts[1], ', ')) AS item(literal)
        ) AS allowed
        WHERE c.contype = 'c' AND c.conkey = ARRAY[keys.kind]
            AND allowed.literals @> allowed_kinds.literals AND allowed.literals <@ allowed_kinds.literals
    )
    -- idx_customer_notification_recent: equality on customer, then matching sort directions.
    AND EXISTS (
        SELECT 1 FROM inbox_indexes AS i
        WHERE i.indpred IS NULL AND i.indnkeyatts >= 3 AND i.default_prefix AND i.default_third
            AND i.indkey[0] = keys.customer_id AND i.indkey[1] = keys.occurred_at
            AND i.indkey[2] = keys.event_id AND (i.indoption[1] & 1) = (i.indoption[2] & 1)
    )
    -- idx_customer_notification_unread: scoped partial index for unread rows.
    AND EXISTS (
        SELECT 1 FROM inbox_indexes AS i
        WHERE i.indnkeyatts >= 2 AND i.default_prefix
            AND i.indkey[0] = keys.customer_id AND i.indkey[1] = keys.shipment_id
            AND pg_get_expr(i.indpred, i.indrelid, true) = 'read_at IS NULL'
    )
FROM inbox CROSS JOIN keys;
