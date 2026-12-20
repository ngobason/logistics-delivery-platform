import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";
import { evaluateLateDelivery } from "./late-delivery";
import { readShipmentEtaSnapshot, shipmentEtaInputs, recheckShipmentEtaInputs, responseEtaSignal, etaResponseFields,
  EtaReadAuthorizationError, type ShipmentEtaObservation } from "./shipment-eta";
import type { AiEtaShadow } from "./ai-eta-shadow";
import type { ShipmentEtaResolver } from "./shipment-eta-resolver";
import { readShipment } from "./shipments";

export const shipmentsReadRouter = createShipmentsReadRouter();

export function createShipmentsReadRouter(shadow?: AiEtaShadow, resolver?: ShipmentEtaResolver) {
  return Router().get("/api/v1/shipments/:shipmentId", readShipmentDetails.bind(null, shadow, resolver));
}

async function readShipmentDetails(shadow: AiEtaShadow | undefined, resolver: ShipmentEtaResolver | undefined, req: Request, res: Response) {
  const signal = responseEtaSignal(res);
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
  let released = false;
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
    let now = new Date();
    const { etas, observations } = await readShipmentEtaSnapshot(
      client, [{ ...details, driverId: shipment.driver_id }], now, true);
    client.release(); released = true;
    let input = shipmentEtaInputs([{ ...details, driverId: shipment.driver_id }], observations)[0];
    const resolved = resolver ? await resolver.resolve(input, signal) : undefined;
    if (signal.aborted || res.destroyed) return;
    if (resolver?.mode === "ai-first") {
      const checked = await recheckShipmentEtaInputs(pool, userId, [input]);
      if (signal.aborted || res.destroyed) return;
      try { jwt.verify(bearer[1], secret, { algorithms: ["HS256"] }); }
      catch { res.status(401).json({ code: "UNAUTHORIZED", message: "Invalid or expired token" }); return; }
      input = checked.inputs[0];
      const fresh = checked.shipments.get(details.id)!;
      details.currentStatus = fresh.current_status; details.version = fresh.version; details.driverId = fresh.driver_id;
      details.promisedDeliveryAt = fresh.promised_delivery_at?.toISOString() ?? null;
      details.deliveredAt = fresh.delivered_at?.toISOString() ?? null; details.updatedAt = fresh.updated_at.toISOString();
    }
    if (signal.aborted || res.destroyed) return;
    now = new Date();
    const selected = resolver?.select(input, resolved?.prediction, now);
    const eta = selected ? selected.estimatedDeliveryAt : etas.get(details.id) ?? null;
    const assessment = evaluateLateDelivery({
      currentStatus: details.currentStatus,
      estimatedDeliveryAt: eta,
      promisedDeliveryAt: details.promisedDeliveryAt === null ? null : new Date(details.promisedDeliveryAt),
    }, now);
    const connected = !res.destroyed;
    res.once("finish", () => {
      if (!signal.aborted && !res.destroyed && selected) resolver?.recordPublication("detail", selected, resolved);
    });
    res.status(200).json({ ...details, estimatedDeliveryAt: eta?.toISOString() ?? null,
      ...(selected ? etaResponseFields(selected) : { etaSource: eta ? "rule" : "unavailable", etaObservedAt: observations[0]?.recordedAt.toISOString() ?? null }), ...assessment });
    if (connected) shadowObservations = observations;
  } catch (error) {
    if (signal.aborted || res.destroyed) return;
    if (error instanceof EtaReadAuthorizationError) { res.status(error.status).json({ code: error.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", message: "Read authorization changed" }); return; }
    console.error("Read shipment failed:", error);
    res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not get shipment" });
  } finally {
    if (!released) client.release();
  }
  shadow?.submit(shadowObservations, res);
}
