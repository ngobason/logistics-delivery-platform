import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";
import { evaluateLateDelivery } from "./late-delivery";
import { readShipmentEtaSnapshot, type ShipmentEtaObservation } from "./shipment-eta";
import type { AiEtaShadow } from "./ai-eta-shadow";
import { readShipment } from "./shipments";

export const shipmentsReadRouter = createShipmentsReadRouter();

export function createShipmentsReadRouter(shadow?: AiEtaShadow) {
  return Router().get("/api/v1/shipments/:shipmentId", readShipmentDetails.bind(null, shadow));
}

async function readShipmentDetails(shadow: AiEtaShadow | undefined, req: Request, res: Response) {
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

  let shadowObservations: readonly ShipmentEtaObservation[] = [];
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
    const { etas, observations } = await readShipmentEtaSnapshot(
      client, [{ ...details, driverId: shipment.driver_id }], now, shadow?.enabled === true);
    const eta = etas.get(details.id) ?? null;
    const assessment = evaluateLateDelivery({
      currentStatus: details.currentStatus,
      estimatedDeliveryAt: eta,
      promisedDeliveryAt: details.promisedDeliveryAt === null ? null : new Date(details.promisedDeliveryAt),
    }, now);
    const connected = !res.destroyed;
    res.status(200).json({ ...details, estimatedDeliveryAt: eta?.toISOString() ?? null, ...assessment });
    if (connected) shadowObservations = observations;
  } catch (error) {
    console.error("Read shipment failed:", error);
    res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not get shipment" });
  } finally {
    client.release();
  }
  shadow?.submit(shadowObservations, res);
}
