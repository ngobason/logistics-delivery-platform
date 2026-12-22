import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { parseListSearch, parsePageInteger, searchableColumn } from "./list-search";
import { pool } from "./db";
import { evaluateLateDelivery } from "./late-delivery";
import { readShipmentEtaSnapshot, shipmentEtaInputs, responseEtaSignal, etaResponseFields,
  EtaReadAuthorizationError, type ShipmentEtaObservation } from "./shipment-eta";
import type { AiEtaShadow } from "./ai-eta-shadow";
import type { ShipmentEtaResolver } from "./shipment-eta-resolver";

export const shipmentsListRouter = createShipmentsListRouter();

const shipmentStatuses = [
  "CREATED", "ASSIGNED", "PICKED_UP", "IN_TRANSIT",
  "DELIVERED", "FAILED_DELIVERY",
] as const;

export function createShipmentsListRouter(shadow?: AiEtaShadow, resolver?: ShipmentEtaResolver) {
  return Router().get("/api/v1/shipments", listShipments.bind(null, shadow, resolver));
}

function shipmentSortTime(byBusinessStatus: boolean) {
  return byBusinessStatus ? `COALESCE((
    SELECT e.occurred_at FROM shipment_events e
    WHERE e.shipment_id = s.id
      AND e.event_type IN ('SHIPMENT_CREATED', 'DRIVER_ASSIGNED', 'SHIPMENT_STATUS_CHANGED')
    ORDER BY e.occurred_at DESC LIMIT 1
  ), s.created_at)` : "s.created_at";
}

async function readFinalListPage(userId: string, status: string | undefined, limit: number, offset: number, capturedIds: string[], searchPattern: string | null, byBusinessStatus: boolean) {
  // Count and page share a statement snapshot. Check access to captured rows
  // separately from the status filter, so a status change is not a 403.
  const { rows } = await pool.query(
    `WITH actor AS (
       SELECT u.role, u.is_active, d.id AS driver_id
       FROM users u LEFT JOIN drivers d ON d.user_id = u.id AND u.role = 'DRIVER'
       WHERE u.id = $1
     ), visible AS NOT MATERIALIZED (
       SELECT s.id, s.current_status, s.created_at, s.tracking_code, s.recipient_name, s.recipient_phone
       FROM shipments s CROSS JOIN actor a
       WHERE a.is_active AND (
         a.role IN ('ADMIN', 'DISPATCHER') OR
         (a.role = 'CUSTOMER' AND s.customer_id = $1) OR
         (a.role = 'DRIVER' AND s.driver_id = a.driver_id)
       )
     ), filtered AS (
       SELECT id, ${shipmentSortTime(byBusinessStatus)} AS sort_at FROM visible s
       WHERE ($2::varchar IS NULL OR current_status = $2)
         AND ($6::text IS NULL OR ${searchableColumn("tracking_code")} LIKE $6 OR ${searchableColumn("recipient_name")} LIKE $6 OR ${searchableColumn("recipient_phone")} LIKE $6)
     ), page AS (
       SELECT id, sort_at FROM filtered ORDER BY sort_at DESC, id DESC LIMIT $3 OFFSET $4
     )
     SELECT a.role AS actor_role, a.is_active AS actor_active, a.driver_id AS actor_driver_id,
       (SELECT COUNT(*) FROM filtered) AS total,
       NOT EXISTS (
         SELECT 1 FROM unnest($5::uuid[]) AS captured(id)
         WHERE NOT EXISTS (SELECT 1 FROM visible WHERE visible.id = captured.id)
       ) AS captured_allowed,
       s.*, ST_Y(s.pickup_geom::geometry) AS pickup_lat, ST_X(s.pickup_geom::geometry) AS pickup_lng,
       ST_Y(s.dropoff_geom::geometry) AS dropoff_lat, ST_X(s.dropoff_geom::geometry) AS dropoff_lng
     FROM actor a LEFT JOIN page p ON TRUE LEFT JOIN shipments s ON s.id = p.id
     ORDER BY p.sort_at DESC, s.id DESC`,
    [userId, status ?? null, limit, offset, capturedIds, searchPattern],
  );
  const actor = rows[0];
  if (!actor?.actor_active) throw new EtaReadAuthorizationError(401);
  if (!["CUSTOMER", "DRIVER", "DISPATCHER", "ADMIN"].includes(actor.actor_role) ||
      (actor.actor_role === "DRIVER" && !actor.actor_driver_id) || !actor.captured_allowed) {
    throw new EtaReadAuthorizationError(403);
  }
  return { role: actor.actor_role, total: Number(actor.total), rows: rows.filter(row => row.id !== null) };
}

async function listShipments(shadow: AiEtaShadow | undefined, resolver: ShipmentEtaResolver | undefined, req: Request, res: Response) {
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

  const limit = parsePageInteger(req.query.limit, 20, 1, 100);
  const offset = parsePageInteger(req.query.offset, 0, 0, 2147483647);
  const status = req.query.status;
  const sort = req.query.sort;
  const byBusinessStatus = sort === "latest-status-event";
  const search = parseListSearch(req.query.q);
  if (
    limit === null || offset === null || search === null || (sort !== undefined && !byBusinessStatus) ||
    Object.keys(req.query).some(key => key.startsWith("q[") || key.startsWith("sort[")) ||
    (status !== undefined &&
      (typeof status !== "string" || !shipmentStatuses.includes(status as typeof shipmentStatuses[number])))
  ) {
    res.status(400).json({ code: "INVALID_REQUEST", message: "Invalid status, limit, offset, search or sort" });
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
    const actor = await client.query(
      "SELECT role FROM users WHERE id = $1 AND is_active = TRUE",
      [userId]
    );
    if (!actor.rowCount) {
      res.status(401).json({ code: "UNAUTHORIZED", message: "User inactive or not found" });
      return;
    }

    let role = actor.rows[0].role as string;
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
    if (search.pattern !== null) {
      values.push(search.pattern);
      const placeholder = `$${values.length}`;
      conditions.push(`(${searchableColumn("s.tracking_code")} LIKE ${placeholder} OR ${searchableColumn("s.recipient_name")} LIKE ${placeholder} OR ${searchableColumn("s.recipient_phone")} LIKE ${placeholder})`);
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
       ORDER BY ${shipmentSortTime(byBusinessStatus)} DESC, s.id DESC
       LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
      pageValues
    );

    let now = new Date();
    const { etas, observations } = await readShipmentEtaSnapshot(client, rowsResult.rows.map(s => ({
      id: s.id, driverId: s.driver_id, currentStatus: s.current_status,
    })), now, true);
    client.release(); released = true;
    const candidates = (rows: typeof rowsResult.rows) => rows.map(s => ({
      id: s.id, driverId: s.driver_id, currentStatus: s.current_status, version: s.version,
    }));
    let rows = rowsResult.rows, total = Number(totalResult.rows[0].total);
    let inputs = shipmentEtaInputs(candidates(rows), observations);
    const resolved = resolver ? await resolver.resolveMany(inputs, signal) : [];
    const attempts = new Map(resolved.map(result => [result.identity.shipmentId, result]));
    if (signal.aborted || res.destroyed) return;
    if (resolver?.mode === "ai-first") {
      const final = await readFinalListPage(userId, status, limit, offset, inputs.map(input => input.identity.shipmentId), search.pattern, byBusinessStatus);
      if (signal.aborted || res.destroyed) return;
      ({ rows, role, total } = final);
      // Newly visible rows can use rule ETA. A second inference would reopen the race.
      const snapshot = await readShipmentEtaSnapshot(pool, candidates(rows), new Date(), true);
      if (signal.aborted || res.destroyed) return;
      inputs = shipmentEtaInputs(candidates(rows), snapshot.observations);
      try { jwt.verify(bearer[1], secret, { algorithms: ["HS256"] }); }
      catch { res.status(401).json({ code: "UNAUTHORIZED", message: "Invalid or expired token" }); return; }
    }
    if (signal.aborted || res.destroyed) return;
    now = new Date();
    const selected = new Map(inputs.map(input => [input.identity.shipmentId,
      resolver?.select(input, attempts.get(input.identity.shipmentId)?.prediction, now)]));
    const data = rows.map((s) => ({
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
      ...(selected.get(s.id) ? etaResponseFields(selected.get(s.id)!) : {
        etaSource: etas.has(s.id) ? "rule" : "unavailable", etaObservedAt: observations.find(o => o.shipmentId === s.id)?.recordedAt.toISOString() ?? null,
      }),
      promisedDeliveryAt: s.promised_delivery_at?.toISOString() ?? null,
      ...evaluateLateDelivery({
        currentStatus: s.current_status,
        estimatedDeliveryAt: selected.get(s.id)?.estimatedDeliveryAt ?? (resolver ? null : etas.get(s.id) ?? null),
        promisedDeliveryAt: s.promised_delivery_at,
      }, now),
      version: s.version,
      createdAt: s.created_at.toISOString(),
      updatedAt: s.updated_at.toISOString(),
      deliveredAt: s.delivered_at?.toISOString() ?? null,
    }));

    const connected = !res.destroyed;
    res.once("finish", () => {
      if (signal.aborted || res.destroyed) return;
      for (const [id, result] of selected) {
        if (result) resolver?.recordPublication("list", result, attempts.get(id));
      }
    });
    res.status(200).json({
      data,
      total,
      limit,
      offset,
      role,
    });
    if (connected) shadowObservations = observations;
  } catch (error) {
    if (signal.aborted || res.destroyed) return;
    if (error instanceof EtaReadAuthorizationError) { res.status(error.status).json({ code: error.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", message: "Read authorization changed" }); return; }
    console.error("List shipments failed:", error);
    res.status(500).json({ code: "INTERNAL_ERROR", message: "Could not list shipments" });
  } finally {
    if (!released) client.release();
  }
  shadow?.submit(shadowObservations, res);
}
