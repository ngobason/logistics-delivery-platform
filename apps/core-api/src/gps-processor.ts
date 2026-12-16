import type { Pool, PoolClient } from "pg";
import { pool } from "./db";
import { enqueueLateRisk, enqueueNearDestination } from "./notification-triggers";
import { readLiveShipmentEtas } from "./shipment-eta";
import type { GpsEvent, LiveLocation } from "./gps-contract";
import { projectLocation } from "./tracking-cache";
import { publishTrackingUpdate } from "./tracking-updates";

export async function processGpsBatch(events: GpsEvent[]) {
  for (const location of await persistGpsBatch(events, pool)) {
    await projectLocation(location);
    // Redelivery repairs projection and may repeat the broadcast. SSE ignores old points.
    await publishTrackingUpdate(location);
  }
}

export async function persistGpsBatch(events: GpsEvent[], db: Pick<Pool, "connect">): Promise<LiveLocation[]> {
  if (!events.length) return [];
  // First occurrence owns an event ID. Retries keep the original payload.
  const byId = new Map<string, GpsEvent>();
  for (const event of events) if (!byId.has(event.eventId)) byId.set(event.eventId, event);
  const unique = [...byId.values()];
  const client = await db.connect();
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
      const advanced = await client.query<AdvancedLocation>(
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
           (driver_latest_locations.recorded_at, driver_latest_locations.sequence_number)
         RETURNING driver_id, shipment_id, event_id`, [JSON.stringify(fresh)]);
      await enqueueGpsNotifications(client, advanced.rows);
    }
    // Also project on redelivery after a DB commit + Redis failure. Always read
    // canonical latest state, rather than republishing the redelivered old event.
    const latest = await client.query("SELECT payload FROM driver_latest_locations WHERE driver_id = ANY($1::uuid[])",
      [[...new Set(unique.map(event => event.driverId))]]);
    await client.query("COMMIT");
    return latest.rows.map(row => row.payload as LiveLocation);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

type AdvancedLocation = { driver_id: string; shipment_id: string | null; event_id: string };

async function enqueueGpsNotifications(client: PoolClient, advanced: AdvancedLocation[]) {
  const linked = advanced.filter(point => point.shipment_id !== null);
  if (!linked.length) return;

  // The upsert already locked the winning GPS rows. Lock shipments in ID order
  // so assignment, status, dropoff and promise stay consistent through enqueue.
  const { rows: candidates } = await client.query<{
    id: string; driverId: string; currentStatus: string; version: number; gpsEventId: string;
  }>(`
    SELECT s.id, s.driver_id AS "driverId", s.current_status AS "currentStatus", s.version,
           point.event_id AS "gpsEventId"
    FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS point(shipment_id, driver_id, event_id)
    JOIN shipments s ON s.id = point.shipment_id AND s.driver_id = point.driver_id
    WHERE s.current_status = 'IN_TRANSIT'
    ORDER BY s.id FOR NO KEY UPDATE OF s`,
  [linked.map(point => point.shipment_id), linked.map(point => point.driver_id), linked.map(point => point.event_id)]);
  if (!candidates.length) return;

  const evaluatedAt = new Date();
  const etas = await readLiveShipmentEtas(client, candidates, evaluatedAt);
  for (const { id: shipmentId, driverId, version: shipmentVersion, gpsEventId } of candidates) {
    await enqueueNearDestination(client, { shipmentId, driverId, gpsEventId, evaluatedAt });
    await enqueueLateRisk(client, {
      shipmentId, shipmentVersion, estimatedDeliveryAt: etas.get(shipmentId) ?? null, evaluatedAt,
    });
  }
}
