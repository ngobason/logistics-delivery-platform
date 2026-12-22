import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { ApiError, authenticate } from "./tracking-auth";
import { parseListSearch, parsePageInteger, searchableColumn } from "./list-search";

export const driverDetailRouter = Router();

const availabilityStatus = z.enum(["AVAILABLE", "BUSY", "OFFLINE"]);
const rosterQuery = z.strictObject({
  availability: availabilityStatus.optional(),
  vehicleType: z.string().trim().min(1).max(50).regex(/^[^\p{Cc}]+$/u).optional(),
  q: z.string().optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
});

driverDetailRouter.get("/api/v1/drivers", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const actor = await authenticate(req);
    if (!["DISPATCHER", "ADMIN"].includes(actor.role)) throw new ApiError(403, "FORBIDDEN", "Insufficient permissions");
    const parsed = rosterQuery.safeParse(req.query);
    if (!parsed.success) throw new ApiError(400, "INVALID_REQUEST", "Invalid driver filters");
    const { q, vehicleType, availability } = parsed.data;
    const limit = parsePageInteger(parsed.data.limit, 20, 1, 100);
    const offset = parsePageInteger(parsed.data.offset, 0, 0, 2147483647);
    const search = parseListSearch(q);
    if (!search || limit === null || offset === null) throw new ApiError(400, "INVALID_REQUEST", "Invalid driver search or pagination");
    const { rows: [result] } = await pool.query(`
      WITH roster AS (
        SELECT d.id AS "driverId", u.full_name AS "fullName", d.vehicle_type AS "vehicleType",
          d.license_plate AS "licensePlate", d.availability_status AS "availabilityStatus"
        FROM drivers d JOIN users u ON u.id = d.user_id
        WHERE u.is_active AND u.role = 'DRIVER'
      ), filtered AS (
        SELECT * FROM roster
        WHERE ($3::text IS NULL OR ${searchableColumn('"fullName"')} LIKE $3
          OR ${searchableColumn('COALESCE("licensePlate", \'\')')} LIKE $3)
          AND ($4::text IS NULL OR "vehicleType" = $4)
          AND ($5::text IS NULL OR "availabilityStatus" = $5)
      ), page AS (
        SELECT * FROM filtered ORDER BY "fullName", "driverId" LIMIT $1 OFFSET $2
      ), with_work AS (
        SELECT p.*, COALESCE(work.total, 0) AS "activeAssignmentCount",
          CASE WHEN work.id IS NOT NULL THEN jsonb_build_object(
            'id', work.id, 'trackingCode', work.tracking_code, 'currentStatus', work.current_status
          ) END AS "latestAssignment"
        FROM page p LEFT JOIN LATERAL (
          SELECT s.id, s.tracking_code, s.current_status, count(*) OVER () AS total
          FROM shipments s WHERE s.driver_id = p."driverId"
            AND s.current_status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
          ORDER BY s.created_at DESC, s.id DESC LIMIT 1
        ) work ON TRUE
      )
      SELECT (SELECT count(*)::int FROM filtered) AS total,
        (SELECT count(*)::int FROM roster) AS "rosterTotal",
        (SELECT jsonb_build_object(
          'AVAILABLE', count(*) FILTER (WHERE "availabilityStatus" = 'AVAILABLE'),
          'BUSY', count(*) FILTER (WHERE "availabilityStatus" = 'BUSY'),
          'OFFLINE', count(*) FILTER (WHERE "availabilityStatus" = 'OFFLINE')
        ) FROM roster) AS "availabilityCounts",
        COALESCE((SELECT jsonb_agg(w ORDER BY w."fullName", w."driverId") FROM with_work w), '[]'::jsonb) AS data
    `, [limit, offset, search.pattern, vehicleType ?? null, availability ?? null]);
    res.json({ ...result, limit, offset });
  } catch (error) {
    if (error instanceof ApiError) {
      res.status(error.status).json({ code: error.code, message: error.message });
      return;
    }
    res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Could not list drivers" });
  }
});

// Operational facts only. Availability and assignment commands remain authoritative.
driverDetailRouter.get("/api/v1/drivers/:driverId", async (req, res, next) => {
  // Preserve the existing static GPS route registered by the tracking module.
  if (req.params.driverId === "nearby") { next(); return; }
  res.setHeader("Cache-Control", "no-store");
  try {
    const actor = await authenticate(req);
    if (!["DISPATCHER", "ADMIN"].includes(actor.role)) throw new ApiError(403, "FORBIDDEN", "Insufficient permissions");
    if (!z.uuid().safeParse(req.params.driverId).success) throw new ApiError(400, "INVALID_REQUEST", "Invalid driverId");
    const result = await pool.query(`
      WITH profile AS (
        SELECT d.id AS "driverId", u.full_name AS "fullName", d.vehicle_type AS "vehicleType",
          d.license_plate AS "licensePlate", d.availability_status AS "availabilityStatus",
          d.updated_at AS "updatedAt"
        FROM drivers d JOIN users u ON u.id = d.user_id
        WHERE d.id = $1 AND u.is_active = TRUE AND u.role = 'DRIVER'
      ), work AS (
        SELECT s.id, s.tracking_code AS "trackingCode", s.current_status AS "currentStatus",
          s.pickup_address AS "pickupAddress", s.dropoff_address AS "dropoffAddress", s.created_at AS "createdAt"
        FROM shipments s JOIN profile p ON s.driver_id = p."driverId"
      ), active AS (
        SELECT * FROM work WHERE "currentStatus" IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
        ORDER BY "createdAt" DESC, id LIMIT 10
      )
      SELECT p.*,
        jsonb_build_object('total', (SELECT count(*) FROM work),
          'active', (SELECT count(*) FROM work WHERE "currentStatus" IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')),
          'delivered', (SELECT count(*) FROM work WHERE "currentStatus" = 'DELIVERED'),
          'failedDelivery', (SELECT count(*) FROM work WHERE "currentStatus" = 'FAILED_DELIVERY')) AS "shipmentCounts",
        COALESCE((SELECT jsonb_agg(a ORDER BY a."createdAt" DESC, a.id) FROM active a), '[]'::jsonb) AS "activeShipments"
      FROM profile p`, [req.params.driverId]);
    if (!result.rowCount) throw new ApiError(404, "NOT_FOUND", "Driver not found");
    res.json(result.rows[0]);
  } catch (error) {
    if (error instanceof ApiError) { res.status(error.status).json({ code: error.code, message: error.message }); return; }
    res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Could not read driver details" });
  }
});
