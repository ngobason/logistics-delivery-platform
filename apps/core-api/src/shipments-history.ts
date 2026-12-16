import { Router } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";

export const shipmentsHistoryRouter = Router();

function parseInteger(value: unknown, defaultValue: number, min: number, max: number): number | null {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

// A capture-free pattern lets History handle decoding errors from its shipment segment.
shipmentsHistoryRouter.get(/^\/api\/v1\/shipments\/[^/]+\/history\/?$/i, async (req, res) => {
  let shipmentId: string;
  try {
    shipmentId = decodeURIComponent(req.path.split("/")[4]);
  } catch {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid shipmentId" });
    return;
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    res.status(500).json({ code: "SERVER_CONFIG_ERROR", message: "JWT_SECRET missing" });
    return;
  }

  const bearer = /^Bearer\s+(.+)$/i.exec(req.header("Authorization") ?? "");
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
    userId = claims.sub.toLowerCase();
  } catch {
    res.status(401).json({ code: "UNAUTHORIZED", message: "Invalid or expired token" });
    return;
  }

  if (!z.uuid().safeParse(shipmentId).success) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid shipmentId" });
    return;
  }

  const limit = parseInteger(req.query.limit, 20, 1, 100);
  const offset = parseInteger(req.query.offset, 0, 0, 2147483647);
  if (limit === null || offset === null) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid limit or offset" });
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

    const shipmentResult = await client.query(
      `SELECT s.customer_id, d.user_id AS driver_user_id
       FROM shipments s
       LEFT JOIN drivers d ON d.id = s.driver_id
       WHERE s.id = $1`,
      [shipmentId]
    );
    if (!shipmentResult.rowCount) {
      res.status(404).json({ code: "NOT_FOUND", message: "Shipment not found" });
      return;
    }

    const role = actorResult.rows[0].role as string;
    const shipment = shipmentResult.rows[0];
    const allowed =
      role === "ADMIN" ||
      role === "DISPATCHER" ||
      (role === "CUSTOMER" && shipment.customer_id === userId) ||
      (role === "DRIVER" && shipment.driver_user_id === userId);

    if (!allowed) {
      res.status(403).json({ code: "FORBIDDEN", message: "Insufficient permissions" });
      return;
    }

    const totalResult = await client.query(
      "SELECT COUNT(*) AS total FROM shipment_events WHERE shipment_id = $1",
      [shipmentId]
    );
    const eventsResult = await client.query(
      `SELECT event_id, event_type, from_status, to_status, occurred_at,
              CASE
                WHEN event_type = 'SHIPMENT_STATUS_CHANGED'
                 AND to_status = 'FAILED_DELIVERY'
                THEN payload->>'reason'
                ELSE NULL
              END AS reason
       FROM shipment_events
       WHERE shipment_id = $1
       ORDER BY occurred_at ASC, event_id ASC
       LIMIT $2 OFFSET $3`,
      [shipmentId, limit, offset]
    );

    res.status(200).json({
      shipmentId,
      events: eventsResult.rows.map((event) => ({
        eventId: event.event_id,
        eventType: event.event_type,
        fromStatus: event.from_status,
        toStatus: event.to_status,
        occurredAt: event.occurred_at.toISOString(),
        reason: event.reason,
      })),
      total: Number(totalResult.rows[0].total),
      limit,
      offset,
    });
  } catch {
    console.error("Read shipment history failed");
    res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not get shipment history" });
  } finally {
    client.release();
  }
});
