import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Pool } from "pg";

export async function ensureGpsSchema(db: Pool) {
  const { rows: [row] } = await db.query("SELECT to_regclass('driver_latest_locations') AS name");
  if (!row.name) await db.query(await readFile(resolve(__dirname,
    "../../../../database/migrations/002_gps_tracking.sql"), "utf8"));
}

export async function seedDeliveryGps(db: Pool, shipmentId: string, driverId: string,
  distanceMetres = 0, recordedAt = new Date().toISOString(), sequenceNumber = 1) {
  await ensureGpsSchema(db);
  const eventId = randomUUID();
  const { rows: [point] } = await db.query<{ latitude: number; longitude: number }>(`
    SELECT ST_Y(position::geometry) AS latitude, ST_X(position::geometry) AS longitude
    FROM (SELECT ST_Project(dropoff_geom, $2::float8, 0) AS position
          FROM shipments WHERE id = $1) projected`, [shipmentId, distanceMetres]);
  const payload = { eventId, driverId, shipmentId, ...point, sequenceNumber, recordedAt,
    speedKmh: 10, heading: 0, receivedAt: new Date().toISOString() };
  await db.query("INSERT INTO gps_processed_events(event_id,driver_id,payload) VALUES($1,$2,$3)",
    [eventId, driverId, payload]);
  await db.query(`INSERT INTO driver_location_history
    (gps_event_id,driver_id,shipment_id,location,speed_kmh,heading,sequence_number,recorded_at,received_at)
    VALUES ($1,$2,$3,ST_SetSRID(ST_MakePoint($4,$5),4326)::geography,10,0,$6,$7,$8)`,
  [eventId, driverId, shipmentId, point.longitude, point.latitude, sequenceNumber, recordedAt, payload.receivedAt]);
  await db.query(`INSERT INTO driver_latest_locations(driver_id,event_id,shipment_id,recorded_at,sequence_number,payload)
    VALUES($1,$2,$3,$4,$5,$6)
    ON CONFLICT(driver_id) DO UPDATE SET event_id=EXCLUDED.event_id,shipment_id=EXCLUDED.shipment_id,
      recorded_at=EXCLUDED.recorded_at,sequence_number=EXCLUDED.sequence_number,payload=EXCLUDED.payload`,
  [driverId, eventId, shipmentId, recordedAt, sequenceNumber, payload]);
  return eventId;
}
