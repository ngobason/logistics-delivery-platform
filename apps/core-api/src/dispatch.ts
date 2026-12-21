import { createHash, randomUUID } from "node:crypto";
import { Router } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";
import { parseListSearch, searchableColumn } from "./list-search";
import { readShipment } from "./shipments";
import { driverDetailRouter } from "./driver-detail";

export const dispatchRouter = Router();

function parseAvailableDriversPageInteger(value: unknown, defaultValue: number, min: number, max: number): number | null {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

dispatchRouter.get("/api/v1/drivers/available", async (req, res) => {
  const secret = process.env.JWT_SECRET;

  if (!secret) {
    res.status(500).json({
      code: "SERVER_CONFIG_ERROR",
      message: "JWT_SECRET missing",
    });
    return;
  }

  const bearer = /^Bearer (\S+)$/i.exec(
    req.header("Authorization") ?? ""
  );

  if (!bearer) {
    res.status(401).json({
      code: "UNAUTHORIZED",
      message: "Bearer token required",
    });
    return;
  }

  let actorId: string;

  try {
    const claims = jwt.verify(bearer[1], secret, {
      algorithms: ["HS256"],
    });

    if (
      typeof claims === "string" ||
      !claims.sub ||
      !z.uuid().safeParse(claims.sub).success
    ) {
      throw new Error("Invalid JWT subject");
    }

    actorId = claims.sub;
  } catch {
    res.status(401).json({
      code: "UNAUTHORIZED",
      message: "Invalid or expired token",
    });
    return;
  }

  const client = await pool.connect().catch(() => null);
  if (!client) {
    res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Database unavailable" });
    return;
  }

  try {
    const actor = await client.query(
      "SELECT role FROM users WHERE id = $1 AND is_active = TRUE",
      [actorId]
    );

    if (!actor.rowCount) {
      res.status(401).json({
        code: "UNAUTHORIZED",
        message: "User inactive or not found",
      });
      return;
    }

    if (!["DISPATCHER", "ADMIN"].includes(actor.rows[0].role)) {
      res.status(403).json({
        code: "FORBIDDEN",
        message: "Insufficient permissions",
      });
      return;
    }

    const limit = parseAvailableDriversPageInteger(req.query.limit, 20, 1, 100);
    const offset = parseAvailableDriversPageInteger(req.query.offset, 0, 0, 2147483647);
    const search = parseListSearch(req.query.q);
    const vehicleType = req.query.vehicleType;
    if (limit === null || offset === null || search === null ||
      (vehicleType !== undefined && (typeof vehicleType !== "string" || !vehicleType.trim() || [...vehicleType].length > 50 || /\p{Cc}/u.test(vehicleType))) ||
      Object.keys(req.query).some(key => !["limit", "offset", "q", "vehicleType"].includes(key))) {
      res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid limit, offset or query parameter" });
      return;
    }

    // Count and page share one statement snapshot. Scalar aggregates still return a row for an empty page.
    const result = await client.query(`
      WITH eligible AS (
        SELECT
          d.id AS "driverId",
          u.full_name AS "fullName",
          d.vehicle_type AS "vehicleType",
          d.license_plate AS "licensePlate",
          d.availability_status AS "availabilityStatus"
        FROM drivers d
        JOIN users u ON u.id = d.user_id
        WHERE d.availability_status = 'AVAILABLE'
          AND u.role = 'DRIVER'
          AND u.is_active = TRUE
          AND ($3::text IS NULL OR ${searchableColumn("u.full_name")} LIKE $3 OR ${searchableColumn("COALESCE(d.license_plate, '')")} LIKE $3)
          AND ($4::varchar IS NULL OR d.vehicle_type = $4)
      ), page AS (
        SELECT * FROM eligible
        ORDER BY "fullName" ASC, "driverId" ASC
        LIMIT $1 OFFSET $2
      )
      SELECT
        (SELECT COUNT(*) FROM eligible) AS total,
        COALESCE(jsonb_agg(page ORDER BY page."fullName" ASC, page."driverId" ASC), '[]'::jsonb) AS data
      FROM page
    `, [limit, offset, search.pattern, typeof vehicleType === "string" ? vehicleType.trim() : null]);
    const { data, total } = result.rows[0];

    res.status(200).json({
      data,
      total: Number(total),
      limit,
      offset,
    });
  } catch (error) {
    console.error("List available drivers failed:", error);

    res.status(500).json({
      code: "INTERNAL_ERROR",
      message: "Could not list available drivers",
    });
  } finally {
    client.release();
  }
});

dispatchRouter.use(driverDetailRouter);

const assignmentSchema = z.strictObject({
  driverId: z.uuid(),
  expectedVersion: z.number().int().nonnegative(),
});

dispatchRouter.patch("/api/v1/shipments/:shipmentId/assignment", async (req, res) => {
  const shipmentId = req.params.shipmentId;
  if (typeof shipmentId !== "string" || !z.uuid().safeParse(shipmentId).success) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid shipmentId" });
    return;
  }

  const parsed = assignmentSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid assignment payload" });
    return;
  }
  const { driverId, expectedVersion } = parsed.data;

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
  const rollbackAndRespond = async (status: number, code: string, message: string) => {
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
      await rollbackAndRespond(401, "UNAUTHORIZED", "User inactive or not found");
      return;
    }
    if (actor.rows[0].role !== "DISPATCHER") {
      await rollbackAndRespond(403, "FORBIDDEN", "Only dispatchers may assign drivers");
      return;
    }

    const requestHash = createHash("sha256")
      .update(JSON.stringify({ actorId, shipmentId, driverId, expectedVersion }))
      .digest("hex");

    // Serialize retries of the same logical command.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [key]);
    const previous = await client.query(
      `SELECT shipment_id, event_type, payload->>'requestHash' AS request_hash
       FROM shipment_events WHERE idempotency_key = $1`,
      [key]
    );
    if (previous.rowCount) {
      const recorded = previous.rows[0];
      if (recorded.event_type !== "DRIVER_ASSIGNED" ||
          recorded.shipment_id !== shipmentId ||
          recorded.request_hash !== requestHash) {
        await rollbackAndRespond(409, "IDEMPOTENCY_CONFLICT", "Key already used for a different request");
        return;
      }
      const shipment = await readShipment(client, shipmentId);
      await client.query("COMMIT");
      transactionOpen = false;
      res.status(200).json(shipment);
      return;
    }

    const shipmentResult = await client.query(
      "SELECT current_status, version FROM shipments WHERE id = $1 FOR UPDATE",
      [shipmentId]
    );
    if (!shipmentResult.rowCount) {
      await rollbackAndRespond(404, "NOT_FOUND", "Shipment not found");
      return;
    }
    const shipment = shipmentResult.rows[0];
    if (shipment.version !== expectedVersion) {
      await rollbackAndRespond(409, "VERSION_CONFLICT", "Shipment version has changed");
      return;
    }
    if (shipment.current_status !== "CREATED") {
      await rollbackAndRespond(409, "INVALID_TRANSITION", "Only CREATED shipments can be assigned");
      return;
    }

    const driverResult = await client.query(
      "SELECT user_id, availability_status FROM drivers WHERE id = $1 FOR UPDATE",
      [driverId]
    );
    if (!driverResult.rowCount) {
      await rollbackAndRespond(404, "NOT_FOUND", "Driver not found");
      return;
    }
    if (driverResult.rows[0].availability_status !== "AVAILABLE") {
      await rollbackAndRespond(409, "DRIVER_UNAVAILABLE", "Driver is not available");
      return;
    }

    // Keep the shipment-before-driver lock order. Lock the linked account against edits until commit.
    const driverAccount = await client.query(
      "SELECT id FROM users WHERE id = $1 AND is_active = TRUE AND role = 'DRIVER' FOR SHARE",
      [driverResult.rows[0].user_id]
    );
    if (!driverAccount.rowCount) {
      await rollbackAndRespond(409, "DRIVER_UNAVAILABLE", "Driver is not available");
      return;
    }

    await client.query(
      `UPDATE shipments
       SET driver_id = $2, current_status = 'ASSIGNED',
           version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [shipmentId, driverId]
    );
    await client.query(
      "UPDATE drivers SET availability_status = 'BUSY', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [driverId]
    );

    const eventId = randomUUID();
    const occurredAt = new Date().toISOString();
    const event = {
      eventId,
      eventType: "DRIVER_ASSIGNED",
      schemaVersion: 1,
      shipmentId,
      shipmentVersion: expectedVersion + 1,
      occurredAt,
      data: { driverId, previousStatus: "CREATED", newStatus: "ASSIGNED" },
    };

    await client.query(
      `INSERT INTO shipment_events (
        event_id, shipment_id, idempotency_key, event_type,
        from_status, to_status, payload, occurred_at
      ) VALUES ($1, $2, $3, 'DRIVER_ASSIGNED', 'CREATED', 'ASSIGNED', $4::jsonb, $5)`,
      [eventId, shipmentId, key, JSON.stringify({ requestHash, ...event.data }), occurredAt]
    );
    await client.query(
      `INSERT INTO outbox_messages (shipment_id, event_type, routing_key, payload)
       VALUES ($1, 'DRIVER_ASSIGNED', 'shipment.assigned', $2::jsonb)`,
      [shipmentId, JSON.stringify(event)]
    );

    const updatedShipment = await readShipment(client, shipmentId);
    await client.query("COMMIT");
    transactionOpen = false;
    res.status(200).json(updatedShipment);
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    console.error("Assign driver failed:", error);
    if ((error as { code?: string }).code === "23505") {
      res.status(409).json({ code: "DRIVER_CONFLICT", message: "Driver already has an active shipment" });
    } else {
      res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not assign driver" });
    }
  } finally {
    client.release();
  }
});
