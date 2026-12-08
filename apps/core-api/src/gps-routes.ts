import { Router, type Response } from "express";
import { pool } from "./db";
import { locationBatchSchema, type GpsEvent } from "./gps-contract";
import { publishLocations } from "./gps-broker";
import { ApiError, authenticate } from "./tracking-auth";

export function sendTrackingError(res: Response, error: unknown) {
  if (res.headersSent) { res.end(); return; }
  if (error instanceof ApiError) {
    res.status(error.status).json({ code: error.code, message: error.message });
  } else {
    console.error("Tracking dependency unavailable:", error instanceof Error ? error.message : "Unknown error");
    res.status(503).json({ code: "SERVICE_UNAVAILABLE", message: "Tracking dependency unavailable; retry with the same event IDs" });
  }
}

export const gpsRouter = Router();
gpsRouter.post("/api/v1/drivers/me/locations", async (req, res) => {
  try {
    const actor = await authenticate(req);
    if (actor.role !== "DRIVER") throw new ApiError(403, "FORBIDDEN", "Only drivers may submit their location");
    const parsed = locationBatchSchema.safeParse(req.body);
    // Validation issues can contain client-controlled keys and values; keep them out of logs.
    if (!parsed.success) throw new ApiError(400, "INVALID_REQUEST", "Expected 1–100 valid GPS events");
    if (parsed.data.events.some(e => Date.parse(e.recordedAt) > Date.now() + 60_000)) {
      throw new ApiError(400, "INVALID_REQUEST", "GPS recordedAt cannot be more than 60 seconds in the future");
    }
    const driver = await pool.query("SELECT id FROM drivers WHERE user_id = $1", [actor.id]);
    if (!driver.rowCount) throw new ApiError(403, "FORBIDDEN", "Driver profile required");
    const driverId = driver.rows[0].id as string;
    const ids = [...new Set(parsed.data.events.flatMap(e => e.shipmentId ? [e.shipmentId] : []))];
    const shipments = ids.length ? await pool.query(
      `SELECT id, created_at, current_status, delivered_at, updated_at
       FROM shipments WHERE id = ANY($1::uuid[]) AND driver_id = $2`, [ids, driverId]) : { rows: [] };
    const byId = new Map(shipments.rows.map(s => [s.id, s]));
    for (const point of parsed.data.events) {
      if (!point.shipmentId) continue;
      const s = byId.get(point.shipmentId);
      if (!s) throw new ApiError(403, "FORBIDDEN", "Shipment is not assigned to this driver");
      const recorded = Date.parse(point.recordedAt);
      const end = s.current_status === "DELIVERED" ? s.delivered_at :
        s.current_status === "FAILED_DELIVERY" ? s.updated_at : null;
      if (recorded < new Date(s.created_at).getTime() || (end && recorded > new Date(end).getTime())) {
        throw new ApiError(409, "SHIPMENT_CLOSED", "Point is outside the shipment lifetime");
      }
    }
    const receivedAt = new Date().toISOString();
    const events: GpsEvent[] = parsed.data.events.map(({ eventId, shipmentId, ...data }) => ({
      eventId, eventType: "DRIVER_LOCATION_RECORDED", schemaVersion: 1,
      driverId, shipmentId: shipmentId ?? null, receivedAt, data,
    }));
    await publishLocations(events);
    res.status(202).json({ accepted: events.length, eventIds: events.map(e => e.eventId) });
  } catch (error) { sendTrackingError(res, error); }
});
