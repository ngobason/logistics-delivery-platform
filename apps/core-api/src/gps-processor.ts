import { pool } from "./db";
import type { GpsEvent, LiveLocation } from "./gps-contract";
import { projectLocation } from "./tracking-cache";
import { publishTrackingUpdate } from "./tracking-updates";

export async function processGpsBatch(events: GpsEvent[]) {
  if (!events.length) return;
  // First occurrence owns an event ID. Retries keep the original payload.
  const byId = new Map<string, GpsEvent>();
  for (const event of events) if (!byId.has(event.eventId)) byId.set(event.eventId, event);
  const unique = [...byId.values()];
  const client = await pool.connect();
  let locations: LiveLocation[];
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO gps_processed_events (event_id, driver_id, payload)
       SELECT (e->>'eventId')::uuid, (e->>'driverId')::uuid, e
       FROM jsonb_array_elements($1::jsonb) e
       ON CONFLICT (event_id) DO NOTHING RETURNING payload`, [JSON.stringify(unique)]);
    const fresh = inserted.rows.map(row => row.payload as GpsEvent);
    if (fresh.length) {
      await client.query(
        `INSERT INTO driver_location_history
          (gps_event_id, driver_id, shipment_id, location, speed_kmh, heading, sequence_number, recorded_at, received_at)
         SELECT (e->>'eventId')::uuid, (e->>'driverId')::uuid, (e->>'shipmentId')::uuid,
           ST_SetSRID(ST_MakePoint((e->'data'->>'longitude')::double precision,
             (e->'data'->>'latitude')::double precision), 4326)::geography,
           (e->'data'->>'speedKmh')::numeric, (e->'data'->>'heading')::smallint,
           (e->'data'->>'sequenceNumber')::bigint, (e->'data'->>'recordedAt')::timestamptz,
           (e->>'receivedAt')::timestamptz
         FROM jsonb_array_elements($1::jsonb) e`, [JSON.stringify(fresh)]);
      // DISTINCT ON ensures only one row per driver reaches ON CONFLICT.
      await client.query(
        `INSERT INTO driver_latest_locations (driver_id, event_id, shipment_id, recorded_at, sequence_number, payload)
         SELECT DISTINCT ON (driver_id) driver_id, event_id, shipment_id, recorded_at, sequence_number, payload
         FROM (
           SELECT (e->>'driverId')::uuid AS driver_id, (e->>'eventId')::uuid AS event_id,
             (e->>'shipmentId')::uuid AS shipment_id, (e->'data'->>'recordedAt')::timestamptz AS recorded_at,
             (e->'data'->>'sequenceNumber')::bigint AS sequence_number,
             (e->'data') || jsonb_build_object('eventId', e->>'eventId', 'driverId', e->>'driverId',
               'shipmentId', e->>'shipmentId', 'receivedAt', e->>'receivedAt') AS payload
           FROM jsonb_array_elements($1::jsonb) e
         ) points ORDER BY driver_id, recorded_at DESC, sequence_number DESC
         ON CONFLICT (driver_id) DO UPDATE SET event_id = EXCLUDED.event_id,
           shipment_id = EXCLUDED.shipment_id, recorded_at = EXCLUDED.recorded_at,
           sequence_number = EXCLUDED.sequence_number, payload = EXCLUDED.payload
         WHERE (EXCLUDED.recorded_at, EXCLUDED.sequence_number) >
           (driver_latest_locations.recorded_at, driver_latest_locations.sequence_number)`, [JSON.stringify(fresh)]);
    }
    // Also project on redelivery after a DB commit + Redis failure. Always read
    // canonical latest state, rather than republishing the redelivered old event.
    const latest = await client.query("SELECT payload FROM driver_latest_locations WHERE driver_id = ANY($1::uuid[])",
      [[...new Set(unique.map(event => event.driverId))]]);
    locations = latest.rows.map(row => row.payload as LiveLocation);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
  for (const location of locations) {
    await projectLocation(location);
    // Publish even on redelivery after a successful cache write: a previous
    // RabbitMQ confirm may have failed. SSE consumers discard duplicate/old points.
    await publishTrackingUpdate(location);
  }
}
