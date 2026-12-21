import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { ApiError, authenticate } from "./tracking-auth";

export const driverDetailRouter = Router();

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
