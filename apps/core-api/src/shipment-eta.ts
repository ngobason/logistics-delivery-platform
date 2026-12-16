import type { Pool } from "pg";
import { estimateDeliveryAt, ETA_MAX_LOCATION_AGE_MS } from "./eta-estimation";

export type ShipmentEtaCandidate = { id: string; driverId: string | null; currentStatus: string };

/**
 * Call only after authenticating the actor and authorizing every shipment in the input.
 * Use server-read shipment IDs, assigned driver IDs and statuses. This function performs no access checks.
 * Pass one server evaluation time per response for GPS freshness and ETA calculation.
 * Use a one-element array for a single shipment or pass one authorized page as a batch.
 * Runs zero queries without eligible shipments, otherwise one batched SELECT on the supplied pool or client.
 * Returns only available ETAs keyed by shipment ID. Callers can map an absent entry to null.
 */
export async function readLiveShipmentEtas(
  db: Pick<Pool, "query">,
  shipments: readonly ShipmentEtaCandidate[],
  now: Date,
): Promise<Map<string, Date>> {
  const etas = new Map<string, Date>();
  const eligible = shipments.filter(s => s.currentStatus === "IN_TRANSIT" && s.driverId !== null);
  if (!eligible.length) return etas;

  const { rows } = await db.query<{
    id: string;
    distance_metres: number | null;
    speed_kmh: number | null;
  }>(
    `SELECT s.id, gps.payload->'speedKmh' AS speed_kmh,
       CASE WHEN point.longitude BETWEEN -180 AND 180 AND point.latitude BETWEEN -90 AND 90
         THEN ST_Distance(
           ST_SetSRID(ST_MakePoint(point.longitude::float8, point.latitude::float8), 4326)::geography,
           s.dropoff_geom
         )
       END AS distance_metres
     FROM unnest($1::uuid[], $2::uuid[]) AS candidate(shipment_id, driver_id)
     JOIN shipments s ON s.id = candidate.shipment_id AND s.driver_id = candidate.driver_id
     JOIN driver_latest_locations gps ON gps.driver_id = s.driver_id AND gps.shipment_id = s.id
     CROSS JOIN LATERAL (SELECT
       CASE WHEN jsonb_typeof(gps.payload->'longitude') = 'number'
         THEN (gps.payload->>'longitude')::numeric END AS longitude,
       CASE WHEN jsonb_typeof(gps.payload->'latitude') = 'number'
         THEN (gps.payload->>'latitude')::numeric END AS latitude
     ) AS point
     WHERE s.current_status = 'IN_TRANSIT'
       AND gps.recorded_at BETWEEN $3::timestamptz - $4::int * interval '1 millisecond'
                               AND $3::timestamptz`,
    [eligible.map(s => s.id), eligible.map(s => s.driverId), now, ETA_MAX_LOCATION_AGE_MS],
  );

  for (const row of rows) {
    const eta = estimateDeliveryAt(row.distance_metres, row.speed_kmh, now);
    if (eta) etas.set(row.id, eta);
  }
  return etas;
}
