import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";
import { readShipment } from "./shipments";
import { readDeliveryConfirmation } from "./delivery-confirmation";

export const statusRouter = Router();

const updateStatusSchema = z.strictObject({
  newStatus: z.enum(["PICKED_UP", "IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"]),
  expectedVersion: z.number().int().nonnegative(),
  reason: z.string().trim().min(1).max(1000).optional(),
});

const allowedNextStatuses: Record<string, readonly string[]> = {
  ASSIGNED: ["PICKED_UP"],
  PICKED_UP: ["IN_TRANSIT"],
  IN_TRANSIT: ["DELIVERED", "FAILED_DELIVERY"],
};

statusRouter.patch("/api/v1/shipments/:shipmentId/status", async (req, res) => {
  const shipmentId = req.params.shipmentId;
  if (typeof shipmentId !== "string" || !z.uuid().safeParse(shipmentId).success) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid shipmentId" });
    return;
  }

  const parsed = updateStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid status payload" });
    return;
  }
  const { newStatus, expectedVersion, reason } = parsed.data;
  if (newStatus === "FAILED_DELIVERY" && !reason) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Reason is required for FAILED_DELIVERY" });
    return;
  }

  const key = req.header("Idempotency-Key")?.trim();
  if (!key || key.length > 128) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Valid Idempotency-Key is required" });
    return;
  }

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

  let actorId: string;
  try {
    const claims = jwt.verify(bearer[1], secret, { algorithms: ["HS256"] });
    if (typeof claims === "string" || !claims.sub || !z.uuid().safeParse(claims.sub).success) {
      throw new Error("Invalid JWT subject");
    }
    actorId = claims.sub;
  } catch {
    res.status(401).json({ code: "UNAUTHORIZED", message: "Invalid or expired token" });
    return;
  }

  const client = await pool.connect().catch(() => null);
  if (!client) {
    res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Database unavailable" });
    return;
  }

  let transactionOpen = false;
  const abortWith = async (status: number, code: string, message: string) => {
    await client.query("ROLLBACK");
    transactionOpen = false;
    res.status(status).json({ code, message });
  };

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const actor = await client.query(
      "SELECT role FROM users WHERE id = $1 AND is_active = TRUE",
      [actorId]
    );
    if (!actor.rowCount) {
      await abortWith(401, "UNAUTHORIZED", "User inactive or not found");
      return;
    }
    const actorRole = actor.rows[0].role as string;
    if (actorRole !== "DRIVER" && actorRole !== "ADMIN") {
      await abortWith(403, "FORBIDDEN", "Only assigned drivers or administrators may update status");
      return;
    }

    const requestHash = createHash("sha256")
      .update(JSON.stringify({ actorId, shipmentId, newStatus, expectedVersion, reason: reason ?? null }))
      .digest("hex");

    // Serialise concurrent retries that share the same idempotency key.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [key]);
    const previous = await client.query(
      `SELECT shipment_id, event_type, payload->>'requestHash' AS request_hash
       FROM shipment_events WHERE idempotency_key = $1`,
      [key]
    );
    const saved = previous.rows[0];
    // PostgreSQL returns lowercase UUIDs. Keep the original spelling in the request hash.
    if (saved && (saved.shipment_id !== shipmentId.toLowerCase() ||
        saved.event_type !== "SHIPMENT_STATUS_CHANGED" ||
        saved.request_hash !== requestHash)) {
      await abortWith(409, "IDEMPOTENCY_CONFLICT", "Key already used for a different request");
      return;
    }

    const selected = await client.query(
      `SELECT current_status, version, driver_id
       FROM shipments WHERE id = $1 FOR UPDATE`,
      [shipmentId]
    );
    if (!selected.rowCount) {
      await abortWith(404, "NOT_FOUND", "Shipment not found");
      return;
    }
    const current = selected.rows[0] as {
      current_status: string;
      version: number;
      driver_id: string | null;
    };

    if (actorRole === "DRIVER") {
      const driver = await client.query("SELECT id FROM drivers WHERE user_id = $1", [actorId]);
      if (!driver.rowCount || driver.rows[0].id !== current.driver_id) {
        await abortWith(403, "FORBIDDEN", "Driver is not assigned to this shipment");
        return;
      }
    }

    if (saved) {
      const shipment = await readShipment(client, shipmentId);
      await client.query("COMMIT");
      transactionOpen = false;
      res.status(200).json(shipment);
      return;
    }

    if (current.version !== expectedVersion) {
      await abortWith(409, "VERSION_CONFLICT", "Shipment version has changed");
      return;
    }
    if (!allowedNextStatuses[current.current_status]?.includes(newStatus)) {
      await abortWith(409, "INVALID_TRANSITION", "Invalid shipment status transition");
      return;
    }

    if (actorRole === "DRIVER" && newStatus === "DELIVERED") {
      const confirmation = current.driver_id
        ? await readDeliveryConfirmation(client, shipmentId, current.driver_id) : null;
      if (!confirmation || confirmation.distanceMetres > 100) {
        await abortWith(409, "DELIVERY_LOCATION_NOT_ELIGIBLE", "Processed GPS location is not within 100 metres of dropoff");
        return;
      }
    }

    await client.query(
    `UPDATE shipments
    SET current_status = $2::varchar(30),
        version = version + 1,
        delivered_at = CASE
            WHEN $2::varchar(30) = 'DELIVERED'
            THEN CURRENT_TIMESTAMP
            ELSE NULL
        END,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $1`,
    [shipmentId, newStatus]
    );


    if ((newStatus === "DELIVERED" || newStatus === "FAILED_DELIVERY") && current.driver_id) {
      // Keep an offline driver offline; only release a currently BUSY driver.
      await client.query(
        `UPDATE drivers
         SET availability_status = 'AVAILABLE', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND availability_status = 'BUSY'`,
        [current.driver_id]
      );
    }

    const eventId = randomUUID();
    const occurredAt = new Date().toISOString();
    const event = {
      eventId,
      eventType: "SHIPMENT_STATUS_CHANGED",
      schemaVersion: 1,
      shipmentId,
      shipmentVersion: expectedVersion + 1,
      occurredAt,
      data: {
        fromStatus: current.current_status,
        toStatus: newStatus,
        actorId,
        reason: reason ?? null,
      },
    };

    await client.query(
      `INSERT INTO shipment_events (
         event_id, shipment_id, idempotency_key, event_type,
         from_status, to_status, payload, occurred_at
       ) VALUES ($1, $2, $3, 'SHIPMENT_STATUS_CHANGED', $4, $5, $6::jsonb, $7)`,
      [eventId, shipmentId, key, current.current_status, newStatus,
       JSON.stringify({ requestHash, ...event.data }), occurredAt]
    );
    await client.query(
      `INSERT INTO outbox_messages (shipment_id, event_type, routing_key, payload)
       VALUES ($1, 'SHIPMENT_STATUS_CHANGED', 'shipment.status.changed', $2::jsonb)`,
      [shipmentId, JSON.stringify(event)]
    );

    const updatedShipment = await readShipment(client, shipmentId);
    await client.query("COMMIT");
    transactionOpen = false;
    res.status(200).json(updatedShipment);
  } catch {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    console.error("Update shipment status failed");
    res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not update shipment status" });
  } finally {
    client.release();
  }
});
