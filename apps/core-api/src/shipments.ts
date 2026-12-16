import { randomBytes, randomUUID, createHash } from "node:crypto";
import { Router } from "express";
import jwt from "jsonwebtoken";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "./db";
import { isPromisedDeliveryAfterCreation } from "./shipment-promised-delivery";

export const shipmentsRouter = Router();

const location = z.strictObject({
  address: z.string().trim().min(1),
  coordinates: z.strictObject({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  }),
});

const createShipmentSchema = z.strictObject({
  customerId: z.uuid().optional(),
  recipientName: z.string().trim().min(1).max(150),
  recipientPhone: z.string().trim().min(1).max(20),
  pickup: location,
  dropoff: location,
  weightKg: z.number().positive(),
  promisedDeliveryAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

export async function readShipment(client: PoolClient, id: string) {
  const { rows } = await client.query(
    `SELECT s.*,
       ST_Y(s.pickup_geom::geometry) AS pickup_lat,
       ST_X(s.pickup_geom::geometry) AS pickup_lng,
       ST_Y(s.dropoff_geom::geometry) AS dropoff_lat,
       ST_X(s.dropoff_geom::geometry) AS dropoff_lng
     FROM shipments s WHERE s.id = $1`,
    [id]
  );
  const s = rows[0];
  if (!s) throw new Error("Shipment not found after insert");
  return {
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
    estimatedDeliveryAt: s.estimated_delivery_at?.toISOString() ?? null,
    promisedDeliveryAt: s.promised_delivery_at?.toISOString() ?? null,
    lateRisk: s.late_risk,
    version: s.version,
    createdAt: s.created_at.toISOString(),
    updatedAt: s.updated_at.toISOString(),
    deliveredAt: s.delivered_at?.toISOString() ?? null,
  };
}

shipmentsRouter.post("/api/v1/shipments", async (req, res) => {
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

  const key = req.header("Idempotency-Key")?.trim();
  if (!key || key.length > 128) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Valid Idempotency-Key is required" });
    return;
  }

  const parsed = createShipmentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid shipment payload" });
    return;
  }
  const body = parsed.data;

  const client = await pool.connect().catch(() => null);
  if (!client) {
    res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Database unavailable" });
    return;
  }

  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const actor = await client.query(
      "SELECT role FROM users WHERE id = $1 AND is_active = TRUE",
      [userId]
    );
    if (!actor.rowCount) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      res.status(401).json({ code: "UNAUTHORIZED", message: "User inactive or not found" });
      return;
    }

    const role = actor.rows[0].role as string;
    if (role !== "CUSTOMER" && role !== "DISPATCHER") {
      await client.query("ROLLBACK");
      transactionOpen = false;
      res.status(403).json({ code: "FORBIDDEN", message: "Insufficient permissions" });
      return;
    }
    if ((role === "CUSTOMER" && body.customerId !== undefined) ||
        (role === "DISPATCHER" && !body.customerId)) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid customerId for role" });
      return;
    }

    const customerId = role === "CUSTOMER" ? userId : body.customerId!;
    const customer = await client.query(
      "SELECT id FROM users WHERE id = $1 AND role = 'CUSTOMER' AND is_active = TRUE",
      [customerId]
    );
    if (!customer.rowCount) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      res.status(400).json({ code: "INVALID_CUSTOMER", message: "Customer not found" });
      return;
    }

    const requestHash = createHash("sha256")
      .update(JSON.stringify({ actorId: userId, customerId, body }))
      .digest("hex");

    // Serialize requests sharing an idempotency key, even when they arrive concurrently.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [key]);
    const previous = await client.query(
      "SELECT shipment_id, payload->>'requestHash' AS request_hash FROM shipment_events WHERE idempotency_key = $1",
      [key]
    );
    if (previous.rowCount) {
      if (previous.rows[0].request_hash !== requestHash) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        res.status(409).json({ code: "IDEMPOTENCY_CONFLICT", message: "Key used with different request" });
        return;
      }
      const shipment = await readShipment(client, previous.rows[0].shipment_id);
      await client.query("COMMIT");
      transactionOpen = false;
      res.status(201).json(shipment);
      return;
    }

    // Check only after the idempotency replay lookup so an accepted request can
    // still be replayed with its original key after its promised time has passed.
    if (!isPromisedDeliveryAfterCreation(body.promisedDeliveryAt, new Date())) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid shipment payload" });
      return;
    }

    const trackingCode = `LGS-${Date.now()}-${randomBytes(4).toString("hex").toUpperCase()}`;
    const saved = await client.query(
      `INSERT INTO shipments (
        tracking_code, customer_id, recipient_name, recipient_phone,
        pickup_address, dropoff_address, pickup_geom, dropoff_geom,
        weight_kg, promised_delivery_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        ST_SetSRID(ST_MakePoint($7, $8), 4326)::geography,
        ST_SetSRID(ST_MakePoint($9, $10), 4326)::geography,
        $11, $12
      ) RETURNING id`,
      [
        trackingCode, customerId, body.recipientName, body.recipientPhone,
        body.pickup.address, body.dropoff.address,
        body.pickup.coordinates.longitude, body.pickup.coordinates.latitude,
        body.dropoff.coordinates.longitude, body.dropoff.coordinates.latitude,
        body.weightKg, body.promisedDeliveryAt ?? null,
      ]
    );
    const shipmentId = saved.rows[0].id as string;
    const eventId = randomUUID();
    const occurredAt = new Date().toISOString();
    const event = {
      eventId,
      eventType: "SHIPMENT_CREATED",
      schemaVersion: 1,
      shipmentId,
      shipmentVersion: 0,
      occurredAt,
      data: { trackingCode, customerId, status: "CREATED" },
    };

    await client.query(
      `INSERT INTO shipment_events (
        event_id, shipment_id, idempotency_key, event_type,
        from_status, to_status, payload, occurred_at
      ) VALUES ($1, $2, $3, 'SHIPMENT_CREATED', NULL, 'CREATED', $4::jsonb, $5)`,
      [eventId, shipmentId, key, JSON.stringify({ requestHash, ...event.data }), occurredAt]
    );
    await client.query(
      `INSERT INTO outbox_messages (shipment_id, event_type, routing_key, payload)
       VALUES ($1, 'SHIPMENT_CREATED', 'shipment.created', $2::jsonb)`,
      [shipmentId, JSON.stringify(event)]
    );

    const shipment = await readShipment(client, shipmentId);
    await client.query("COMMIT");
    transactionOpen = false;
    res.status(201).json(shipment);
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    console.error("Create shipment failed:", error);
    if ((error as { code?: string }).code === "23505") {
      res.status(409).json({ code: "CONFLICT", message: "Unique constraint conflict" });
    } else {
      res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not create shipment" });
    }
  } finally {
    client.release();
  }
});
