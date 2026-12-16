import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { evaluateLateDelivery } from "./late-delivery";
import { NOTIFICATION_TRIGGER_ROUTES, type NotificationTrigger } from "./notification-policy";

const MAX_GPS_AGE_MS = 30_000;
const NEAR_DESTINATION_METRES = 1_000;

type TriggerObservation = { shipmentId: string; evaluatedAt: Date };
type NearDestinationObservation = TriggerObservation & { driverId: string; gpsEventId: string };
type LateRiskObservation = TriggerObservation & { shipmentVersion: number; estimatedDeliveryAt: Date | null };

/** Caller owns the transaction. Null means ineligible or already enqueued. */
export async function enqueueNearDestination(
  client: PoolClient, observation: NearDestinationObservation,
): Promise<string | null> {
  const { shipmentId, driverId, gpsEventId, evaluatedAt } = observation;
  // Lock the canonical point before the shipment, as the GPS writer does.
  const { rows: [point] } = await client.query<{ recorded_at: Date; location: string }>(`
    SELECT gps.recorded_at, history.location::text AS location
    FROM driver_latest_locations gps
    JOIN driver_location_history history ON history.gps_event_id = gps.event_id
      AND history.recorded_at = gps.recorded_at AND history.driver_id = gps.driver_id
      AND history.shipment_id = gps.shipment_id
    WHERE gps.driver_id = $1 AND gps.shipment_id = $2 AND gps.event_id = $3 AND isfinite(gps.recorded_at)
    FOR SHARE OF gps`, [driverId, shipmentId, gpsEventId]);
  if (!point) return null;
  const age = evaluatedAt.getTime() - point.recorded_at.getTime();
  if (!(age >= 0 && age <= MAX_GPS_AGE_MS)) return null;

  const { rows: [shipment] } = await client.query<{ version: number; distance_metres: number }>(`
    SELECT version, ST_Distance(dropoff_geom, $3::geography) AS distance_metres
    FROM shipments WHERE id = $1 AND driver_id = $2 AND current_status = 'IN_TRANSIT'
    FOR NO KEY UPDATE`, [shipmentId, driverId, point.location]);
  if (!shipment || !Number.isFinite(shipment.distance_metres) ||
      shipment.distance_metres < 0 || shipment.distance_metres >= NEAR_DESTINATION_METRES) return null;
  return enqueue(client, "NOTIFICATION_NEAR_DESTINATION", observation, shipment.version);
}

/** Caller supplies a live ETA for this shipment snapshot from the agreed UC07 source. */
export async function enqueueLateRisk(client: PoolClient, observation: LateRiskObservation): Promise<string | null> {
  const { shipmentId, shipmentVersion, estimatedDeliveryAt, evaluatedAt } = observation;
  if (!estimatedDeliveryAt || !(estimatedDeliveryAt >= evaluatedAt)) return null;

  const { rows: [shipment] } = await client.query<{ current_status: string; promised_delivery_at: Date }>(`
    SELECT current_status, promised_delivery_at FROM shipments
    WHERE id = $1 AND version = $2 AND isfinite(promised_delivery_at)
    FOR NO KEY UPDATE`, [shipmentId, shipmentVersion]);
  if (!shipment || !evaluateLateDelivery({
    currentStatus: shipment.current_status,
    promisedDeliveryAt: shipment.promised_delivery_at,
    estimatedDeliveryAt,
  }, evaluatedAt).lateRisk) return null;
  return enqueue(client, "NOTIFICATION_LATE_RISK", observation, shipmentVersion);
}

async function enqueue(
  client: PoolClient, eventType: NotificationTrigger, { shipmentId, evaluatedAt }: TriggerObservation,
  shipmentVersion: number,
): Promise<string | null> {
  const eventId = randomUUID();
  const payload = { eventId, eventType, schemaVersion: 1, shipmentId, shipmentVersion,
    occurredAt: evaluatedAt.toISOString(), data: {} };
  const result = await client.query(`
    INSERT INTO outbox_messages (shipment_id, event_type, routing_key, payload)
    VALUES ($1, $2, $3, $4::jsonb)
    ON CONFLICT (shipment_id, event_type)
      WHERE event_type IN ('NOTIFICATION_NEAR_DESTINATION', 'NOTIFICATION_LATE_RISK') DO NOTHING`,
  [shipmentId, eventType, NOTIFICATION_TRIGGER_ROUTES[eventType], JSON.stringify(payload)]);
  return result.rowCount === 1 ? eventId : null;
}
