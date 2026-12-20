import type { Pool } from "pg";
import { estimateDeliveryAt, ETA_MAX_LOCATION_AGE_MS } from "./eta-estimation";
import type { AiEtaObservation } from "./ai-eta-client";
import type { Response } from "express";
import type { ShipmentEtaResolutionInput, ShipmentEtaResolution } from "./shipment-eta-resolver";

export type ShipmentEtaCandidate = { id: string; driverId: string | null; currentStatus: string };
export type ShipmentEtaObservation = {
  shipmentId: string; eventId: string; recordedAt: Date; distanceMetres: number; speedKmh: number;
  driverId?: string; version?: number; destinationKey?: string;
};

export function responseEtaSignal(response: Response): AbortSignal {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  if (response.destroyed) controller.abort();
  return controller.signal;
}

export function shipmentEtaInputs(candidates: readonly (ShipmentEtaCandidate & { version?: number })[], observations: readonly ShipmentEtaObservation[]): ShipmentEtaResolutionInput[] {
  const byId = new Map(observations.map(row => [row.shipmentId, row]));
  return candidates.map(s => {
    const row = byId.get(s.id);
    return { identity: { shipmentId: s.id, driverId: s.driverId ?? "", version: s.version ?? row?.version ?? 0,
      destinationKey: row?.destinationKey ?? "unavailable" }, currentStatus: s.currentStatus,
      observation: row ? { ...row, driverId: row.driverId ?? s.driverId ?? "" } : null };
  });
}

export function etaResponseFields(result: Pick<ShipmentEtaResolution, "estimatedDeliveryAt" | "etaSource" | "etaObservedAt">) {
  return { estimatedDeliveryAt: result.estimatedDeliveryAt?.toISOString() ?? null,
    etaSource: result.etaSource, etaObservedAt: result.etaObservedAt?.toISOString() ?? null };
}

export class EtaReadAuthorizationError extends Error {
  constructor(readonly status: 401 | 403) { super("ETA read authorization changed"); }
}

/** One short batched read after inference; pool.query releases its connection before returning. */
export async function recheckShipmentEtaInputs(db: Pick<Pool, "query">, userId: string, inputs: readonly ShipmentEtaResolutionInput[]) {
  if (!inputs.length) return { inputs: [], shipments: new Map<string, Record<string, any>>() };
  const { rows } = await db.query(`SELECT s.*, u.role AS actor_role, u.is_active AS actor_active, d.user_id AS driver_user_id,
      encode(ST_AsEWKB(s.dropoff_geom::geometry), 'hex') AS destination_key
    FROM users u LEFT JOIN shipments s ON s.id = ANY($1::uuid[])
    LEFT JOIN drivers d ON d.id = s.driver_id WHERE u.id = $2`, [inputs.map(i => i.identity.shipmentId), userId]);
  if (!rows.length || rows.some(r => !r.actor_active)) throw new EtaReadAuthorizationError(401);
  const shipments = new Map<string, Record<string, any>>();
  for (const s of rows) {
    if (!s.id) continue;
    const allowed = s.actor_role === "ADMIN" || s.actor_role === "DISPATCHER" ||
      (s.actor_role === "CUSTOMER" && s.customer_id === userId.toLowerCase()) ||
      (s.actor_role === "DRIVER" && s.driver_user_id === userId.toLowerCase());
    if (!allowed) throw new EtaReadAuthorizationError(403);
    shipments.set(s.id, s);
  }
  if (shipments.size !== new Set(inputs.map(i => i.identity.shipmentId)).size) throw new EtaReadAuthorizationError(403);
  return { shipments, inputs: inputs.map(input => {
    const s = shipments.get(input.identity.shipmentId)!;
    const unchanged = s.driver_id === input.identity.driverId && s.version === input.identity.version && s.destination_key === input.identity.destinationKey;
    return { ...input, currentStatus: s.current_status,
      identity: { ...input.identity, driverId: s.driver_id ?? "", version: s.version, destinationKey: s.destination_key },
      observation: unchanged ? input.observation : null };
  }) };
}

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function createAiEtaTimeFeatures(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" });
  return (recordedAt: Date): Pick<AiEtaObservation, "hour_of_day" | "day_of_week"> => {
    const parts = formatter.formatToParts(recordedAt);
    return { hour_of_day: Number(parts.find(part => part.type === "hour")?.value),
      day_of_week: weekdays.indexOf(parts.find(part => part.type === "weekday")?.value ?? "") };
  };
}

/** Only the existing four-feature service contract is allowed across the wire. */
export function shipmentEtaFeatures(row: ShipmentEtaObservation, timeFeatures: ReturnType<typeof createAiEtaTimeFeatures>): AiEtaObservation {
  return { distance_metres: row.distanceMetres, speed_kmh: row.speedKmh, ...timeFeatures(row.recordedAt) };
}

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
  return (await readShipmentEtaSnapshot(db, shipments, now, false)).etas;
}

/** Same rule calculation, with optional observations for authorized REST shadow reads. */
export async function readShipmentEtaSnapshot(
  db: Pick<Pool, "query">, shipments: readonly ShipmentEtaCandidate[], now: Date, collect: boolean,
): Promise<{ etas: Map<string, Date>; observations: ShipmentEtaObservation[] }> {
  const etas = new Map<string, Date>();
  const observations: ShipmentEtaObservation[] = [];
  const eligible = shipments.filter(s => s.currentStatus === "IN_TRANSIT" && s.driverId !== null);
  if (!eligible.length) return { etas, observations };

  const { rows } = await db.query<{
    id: string;
    distance_metres: number | null;
    speed_kmh: number | null;
    event_id: string;
    recorded_at: Date;
    driver_id: string; version: number; destination_key: string;
  }>(
    `SELECT s.id, s.driver_id, s.version, encode(ST_AsEWKB(s.dropoff_geom::geometry), 'hex') AS destination_key,
       gps.event_id, gps.recorded_at, gps.payload->'speedKmh' AS speed_kmh,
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

  const byShipment = collect ? new Map<string, ShipmentEtaObservation>() : undefined;
  for (const row of rows) {
    const eta = estimateDeliveryAt(row.distance_metres, row.speed_kmh, now);
    if (!eta) continue;
    etas.set(row.id, eta);
    if (byShipment && row.distance_metres !== null && row.speed_kmh !== null) {
      byShipment.set(row.id, { shipmentId: row.id, eventId: row.event_id, recordedAt: row.recorded_at,
        distanceMetres: row.distance_metres, speedKmh: row.speed_kmh,
        driverId: row.driver_id, version: row.version, destinationKey: row.destination_key });
    }
  }
  if (byShipment) for (const { id } of eligible) {
    const observation = byShipment.get(id);
    if (observation) observations.push(observation);
  }
  return { etas, observations };
}
