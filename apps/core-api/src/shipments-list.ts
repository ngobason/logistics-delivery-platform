import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";
import { evaluateLateDelivery } from "./late-delivery";
import { readShipmentEtaSnapshot, type ShipmentEtaObservation } from "./shipment-eta";
import type { AiEtaShadow } from "./ai-eta-shadow";

export const shipmentsListRouter = createShipmentsListRouter();

const shipmentStatuses = [
  "CREATED", "ASSIGNED", "PICKED_UP", "IN_TRANSIT",
  "DELIVERED", "FAILED_DELIVERY",
] as const;

function parseInteger(value: unknown, defaultValue: number, min: number, max: number): number | null {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

export function createShipmentsListRouter(shadow?: AiEtaShadow) {
  return Router().get("/api/v1/shipments", listShipments.bind(null, shadow));
}

async function listShipments(shadow: AiEtaShadow | undefined, req: Request, res: Response) {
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

  const limit = parseInteger(req.query.limit, 20, 1, 100);
  const offset = parseInteger(req.query.offset, 0, 0, 2147483647);
  const status = req.query.status;
  if (
    limit === null || offset === null ||
    (status !== undefined &&
      (typeof status !== "string" || !shipmentStatuses.includes(status as typeof shipmentStatuses[number])))
  ) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid status, limit or offset" });
    return;
  }

  const client = await pool.connect().catch(() => null);
  if (!client) {
    res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Database unavailable" });
    return;
  }

  let shadowObservations: readonly ShipmentEtaObservation[] = [];
  try {
    const actor = await client.query(
      "SELECT role FROM users WHERE id = $1 AND is_active = TRUE",
      [userId]
    );
    if (!actor.rowCount) {
      res.status(401).json({ code: "UNAUTHORIZED", message: "User inactive or not found" });
      return;
    }

    const role = actor.rows[0].role as string;
    if (
  role !== "CUSTOMER" &&
  role !== "DRIVER" &&
  role !== "DISPATCHER" &&
  role !== "ADMIN"
) {
  res.status(403).json({ code: "FORBIDDEN", message: "Insufficient permissions" });
  return;
}

    const conditions: string[] = [];
const values: unknown[] = [];

if (role === "CUSTOMER") {
  values.push(userId);
  conditions.push(`s.customer_id = $${values.length}`);
}

if (role === "DRIVER") {
  const driverResult = await client.query(
    "SELECT id FROM drivers WHERE user_id = $1",
    [userId]
  );

  if (!driverResult.rowCount) {
    res.status(403).json({
      code: "FORBIDDEN",
      message: "Driver profile not found",
    });
    return;
  }

  values.push(driverResult.rows[0].id);
  conditions.push(`s.driver_id = $${values.length}`);
}
    if (status !== undefined) {
      values.push(status);
      conditions.push(`s.current_status = $${values.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const totalResult = await client.query(
      `SELECT COUNT(*) AS total FROM shipments s ${where}`,
      values
    );

    const pageValues = [...values, limit, offset];
    const limitPlaceholder = `$${values.length + 1}`;
    const offsetPlaceholder = `$${values.length + 2}`;
    const rowsResult = await client.query(
      `SELECT s.*,
         ST_Y(s.pickup_geom::geometry) AS pickup_lat,
         ST_X(s.pickup_geom::geometry) AS pickup_lng,
         ST_Y(s.dropoff_geom::geometry) AS dropoff_lat,
         ST_X(s.dropoff_geom::geometry) AS dropoff_lng
       FROM shipments s
       ${where}
       ORDER BY s.created_at DESC, s.id DESC
       LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
      pageValues
    );

    const now = new Date();
    const { etas, observations } = await readShipmentEtaSnapshot(client, rowsResult.rows.map(s => ({
      id: s.id, driverId: s.driver_id, currentStatus: s.current_status,
    })), now, shadow?.enabled === true);
    const data = rowsResult.rows.map((s) => ({
      id: s.id,
      trackingCode: s.tracking_code,
      customerId: s.customer_id,
      driverId: s.driver_id,
      recipientName: s.recipient_name,
      recipientPhone: s.recipient_phone,
      pickup: {
        address: s.pickup_address,
        coordinates: { latitude: s.pickup_lat, longitude: s.pickup_lng },
      },
      dropoff: {
        address: s.dropoff_address,
        coordinates: { latitude: s.dropoff_lat, longitude: s.dropoff_lng },
      },
      weightKg: Number(s.weight_kg),
      currentStatus: s.current_status,
      estimatedDeliveryAt: etas.get(s.id)?.toISOString() ?? null,
      promisedDeliveryAt: s.promised_delivery_at?.toISOString() ?? null,
      ...evaluateLateDelivery({
        currentStatus: s.current_status,
        estimatedDeliveryAt: etas.get(s.id) ?? null,
        promisedDeliveryAt: s.promised_delivery_at,
      }, now),
      version: s.version,
      createdAt: s.created_at.toISOString(),
      updatedAt: s.updated_at.toISOString(),
      deliveredAt: s.delivered_at?.toISOString() ?? null,
    }));

    const connected = !res.destroyed;
    res.status(200).json({
      data,
      total: Number(totalResult.rows[0].total),
      limit,
      offset,
      role,
    });
    if (connected) shadowObservations = observations;
  } catch (error) {
    console.error("List shipments failed:", error);
    res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not list shipments" });
  } finally {
    client.release();
  }
  shadow?.submit(shadowObservations, res);
}
