import type { Pool, PoolClient } from "pg";

export type DeliveryConfirmation = {
  gpsEventId: string;
  distanceMetres: number;
  recordedAt: string;
  sequenceNumber: number;
};

/** Read the committed, processed location for this exact assignment. No row locks. */
export async function readDeliveryConfirmation(
  db: Pick<Pool | PoolClient, "query">, shipmentId: string, driverId: string,
): Promise<DeliveryConfirmation | null> {
  const { rows: [row] } = await db.query<{
    event_id: string; recorded_at: Date; sequence_number: string; payload: unknown;
    latitude: number; longitude: number; distance_metres: number;
  }>(`
    SELECT gps.event_id, gps.recorded_at, gps.sequence_number, gps.payload,
           ST_Y(history.location::geometry) AS latitude,
           ST_X(history.location::geometry) AS longitude,
           ST_Distance(history.location, s.dropoff_geom) AS distance_metres
    FROM shipments s
    JOIN driver_latest_locations gps ON gps.driver_id = s.driver_id AND gps.shipment_id = s.id
    JOIN driver_location_history history ON history.gps_event_id = gps.event_id
      AND history.driver_id = gps.driver_id AND history.shipment_id = gps.shipment_id
      AND history.recorded_at = gps.recorded_at AND history.sequence_number = gps.sequence_number
    WHERE s.id = $1 AND s.driver_id = $2 AND s.current_status = 'IN_TRANSIT'
      AND isfinite(gps.recorded_at)`, [shipmentId, driverId]);
  if (!row) return null;
  const payload = row.payload as Record<string, unknown> | null;
  const sequenceNumber = Number(row.sequence_number);
  if (!payload || typeof payload !== "object" ||
      payload.eventId !== row.event_id || payload.driverId !== driverId || payload.shipmentId !== shipmentId ||
      payload.recordedAt !== row.recorded_at.toISOString() || payload.sequenceNumber !== sequenceNumber ||
      payload.latitude !== row.latitude || payload.longitude !== row.longitude ||
      !Number.isSafeInteger(sequenceNumber) || sequenceNumber < 0 ||
      !Number.isFinite(row.latitude) || Math.abs(row.latitude) > 90 ||
      !Number.isFinite(row.longitude) || Math.abs(row.longitude) > 180 ||
      !Number.isFinite(row.distance_metres) || row.distance_metres < 0) return null;
  return { gpsEventId: row.event_id, distanceMetres: row.distance_metres,
    recordedAt: row.recorded_at.toISOString(), sequenceNumber };
}
