import { Router } from "express";
import jwt from "jsonwebtoken";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { estimateDeliveryAt, ETA_MAX_LOCATION_AGE_MS } from "./eta-estimation";
import { evaluateLateDelivery } from "./late-delivery";
import { readShipment } from "./shipments";

export const shipmentsReadRouter = Router();

type ShipmentEtaCandidate = { id: string; driverId: string | null; currentStatus: string };

export async function readLiveShipmentEtas(client: PoolClient, shipments: ShipmentEtaCandidate[], now: Date) {
  const etas = new Map<string, Date>();
  const eligible = shipments.filter(s => s.currentStatus === "IN_TRANSIT" && s.driverId !== null);
  if (!eligible.length) return etas;

  const { rows } = await client.query<{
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

// GET /api/v1/shipments/:shipmentId
shipmentsReadRouter.get("/api/v1/shipments/:shipmentId", async (req, res) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    res.status(500).json({ code: "SERVER_CONFIG_ERROR", message: "JWT_SECRET missing" });
    return;
  }

  const bearer = /^Bearer (\S+)$/i.exec(req.header("Authorization") ?? "");
  if (!bearer) {
    res.status(401).json({ code: "UNAUTHORIZED", message: "Bearer token required" });
    return;
  }

  let userId: string;
  try {
    const claims = jwt.verify(bearer[1], secret, { algorithms: ["HS256"] });
    if (typeof claims === "string" || !claims.sub || !z.uuid().safeParse(claims.sub).success) {
      throw new Error("Invalid token subject");
    }
    userId = claims.sub;
  } catch {
    res.status(401).json({ code: "UNAUTHORIZED", message: "Invalid or expired token" });
    return;
  }

  const shipmentId = req.params.shipmentId;
  if (typeof shipmentId !== "string" || !z.uuid().safeParse(shipmentId).success) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid shipmentId" });
    return;
  }

  const client = await pool.connect().catch(() => null);
  if (!client) {
    res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Database unavailable" });
    return;
  }

  try {
    const actorResult = await client.query(
      "SELECT role FROM users WHERE id = $1 AND is_active = TRUE",
      [userId]
    );
    if (!actorResult.rowCount) {
      res.status(401).json({ code: "UNAUTHORIZED", message: "User inactive or not found" });
      return;
    }

    const result = await client.query(
      `SELECT s.customer_id, s.driver_id, d.user_id AS driver_user_id
       FROM shipments s
       LEFT JOIN drivers d ON d.id = s.driver_id
       WHERE s.id = $1`,
      [shipmentId]
    );
    if (!result.rowCount) {
      res.status(404).json({ code: "NOT_FOUND", message: "Shipment not found" });
      return;
    }

    const role = actorResult.rows[0].role as string;
    const shipment = result.rows[0];
    const allowed =
      role === "ADMIN" ||
      role === "DISPATCHER" ||
      (role === "CUSTOMER" && shipment.customer_id === userId) ||
      (role === "DRIVER" && shipment.driver_user_id === userId);

    if (!allowed) {
      res.status(403).json({ code: "FORBIDDEN", message: "Insufficient permissions" });
      return;
    }

    const details = await readShipment(client, shipmentId);
    const now = new Date();
    const etas = await readLiveShipmentEtas(client, [{ ...details, driverId: shipment.driver_id }], now);
    const eta = etas.get(details.id) ?? null;
    const assessment = evaluateLateDelivery({
      currentStatus: details.currentStatus,
      estimatedDeliveryAt: eta,
      promisedDeliveryAt: details.promisedDeliveryAt === null ? null : new Date(details.promisedDeliveryAt),
    }, now);
    res.status(200).json({ ...details, estimatedDeliveryAt: eta?.toISOString() ?? null, ...assessment });
  } catch (error) {
    console.error("Read shipment failed:", error);
    res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not get shipment" });
  } finally {
    client.release();
  }
});
