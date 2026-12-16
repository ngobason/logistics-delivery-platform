import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { ApiError, authenticate, authorizedShipment, type Actor } from "./tracking-auth";
import { connectRedis, redis } from "./tracking-cache";
import { subscribeUpdates, updates } from "./tracking-updates";
import { isNewer, type LiveLocation } from "./gps-contract";
import { sendTrackingError } from "./gps-routes";

export const trackingRouter = Router();
trackingRouter.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

function parseJourneyInteger(value: unknown, defaultValue: number, min: number, max: number): number | null {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

trackingRouter.get("/api/v1/shipments/:shipmentId/tracking/journey", async (req, res) => {
  try {
    const actor = await authenticate(req);
    const limit = parseJourneyInteger(req.query.limit, 500, 1, 1000);
    const offset = parseJourneyInteger(req.query.offset, 0, 0, 2_147_483_647);
    if (limit === null || offset === null) {
      throw new ApiError(400, "INVALID_REQUEST", "Invalid limit or offset");
    }

    const shipment = await authorizedShipment(actor, String(req.params.shipmentId));
    const terminal = ["DELIVERED", "FAILED_DELIVERY"].includes(shipment.current_status);
    const terminalAt = terminal ? (shipment.delivered_at ?? shipment.updated_at) : null;
    const result = await pool.query<{
      total: string;
      eventId: string | null;
      latitude: number | null;
      longitude: number | null;
      recordedAt: Date | null;
      sequenceNumber: string | null;
    }>(
      `WITH total AS (
         SELECT COUNT(*) AS total
         FROM driver_location_history history
         WHERE history.shipment_id = $1 AND history.driver_id = $2
           AND history.recorded_at >= $3::timestamptz
           AND ($4::timestamptz IS NULL OR history.recorded_at <= $4::timestamptz)
       ), page AS (
         SELECT history.gps_event_id, history.location, history.recorded_at,
                history.sequence_number
         FROM driver_location_history history
         WHERE history.shipment_id = $1 AND history.driver_id = $2
           AND history.recorded_at >= $3::timestamptz
           AND ($4::timestamptz IS NULL OR history.recorded_at <= $4::timestamptz)
         ORDER BY history.recorded_at ASC, history.sequence_number ASC, history.gps_event_id ASC
         LIMIT $5 OFFSET $6
       )
       SELECT total.total::text AS total, page.gps_event_id AS "eventId",
              ST_Y(page.location::geometry) AS latitude,
              ST_X(page.location::geometry) AS longitude,
              page.recorded_at AS "recordedAt",
              page.sequence_number::text AS "sequenceNumber"
       FROM total LEFT JOIN page ON TRUE
       ORDER BY page.recorded_at ASC, page.sequence_number ASC, page.gps_event_id ASC`,
      [shipment.id, shipment.driver_id, shipment.created_at, terminalAt, limit, offset],
    );

    const first = result.rows[0];
    const points = result.rows.filter(row => row.eventId !== null).map(row => ({
      latitude: row.latitude!,
      longitude: row.longitude!,
      recordedAt: row.recordedAt!.toISOString(),
      sequenceNumber: Number(row.sequenceNumber),
    }));
    res.status(200).json({
      shipmentId: shipment.id,
      points,
      total: Number(first?.total ?? 0),
      limit,
      offset,
    });
  } catch (error) { sendTrackingError(res, error); }
});

export async function trackingSnapshot(actor: Actor, shipmentId: string) {
  const s = await authorizedShipment(actor, shipmentId);
  let location: LiveLocation | null = null;
  const terminal = ["DELIVERED", "FAILED_DELIVERY"].includes(s.current_status);
  if (s.driver_id && !terminal) {
    try {
      await connectRedis();
      const raw = await redis.hGet(`tracking:driver:${s.driver_id}`, "payload");
      if (raw) {
        const cached = JSON.parse(raw) as LiveLocation;
        if (cached.shipmentId === shipmentId) location = cached;
      }
    } catch { /* Durable history remains readable during a cache outage. */ }
  }
  if (!location && s.driver_id) {
    const result = await pool.query(
      `SELECT gps_event_id AS "eventId", driver_id AS "driverId", shipment_id AS "shipmentId",
         ST_Y(location::geometry) AS latitude, ST_X(location::geometry) AS longitude,
         speed_kmh::float AS "speedKmh", heading, sequence_number::float AS "sequenceNumber",
         recorded_at AS "recordedAt", received_at AS "receivedAt"
       FROM driver_location_history WHERE shipment_id = $1 AND driver_id = $2
         AND ($3::timestamptz IS NULL OR recorded_at <= $3::timestamptz)
       ORDER BY recorded_at DESC, sequence_number DESC LIMIT 1`,
      [shipmentId, s.driver_id, terminal ? (s.delivered_at ?? s.updated_at) : null]);
    if (result.rowCount) {
      const row = result.rows[0];
      location = { ...row, recordedAt: row.recordedAt.toISOString(), receivedAt: row.receivedAt.toISOString() };
    }
  }
  return {
    shipmentId, trackingCode: s.tracking_code, currentStatus: s.current_status,
    version: s.version, driverId: s.driver_id, estimatedDeliveryAt: s.estimated_delivery_at,
    location, stale: !location || Date.now() - Date.parse(location.recordedAt) > 30_000,
    complete: terminal,
  };
}

trackingRouter.get("/api/v1/shipments/:shipmentId/tracking", async (req, res) => {
  try {
    const actor = await authenticate(req);
    res.json(await trackingSnapshot(actor, String(req.params.shipmentId)));
  } catch (error) { sendTrackingError(res, error); }
});

trackingRouter.get("/api/v1/shipments/:shipmentId/tracking/stream", async (req, res) => {
  try {
    const actor = await authenticate(req);
    const id = String(req.params.shipmentId);
    let snapshot = await trackingSnapshot(actor, id);
    if (!snapshot.complete) await subscribeUpdates();
    if (res.destroyed) return;
    res.status(200).set({ "Content-Type": "text/event-stream", "Cache-Control": "private, no-store, no-transform",
      Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    res.write("retry: 3000\n\n");
    const send = (event: string, data: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.writableLength > 64 * 1024) { res.end(); return; }
      const eventId = `${snapshot.version}:${snapshot.location?.eventId ?? "none"}`;
      res.write(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("snapshot", snapshot);
    if (snapshot.complete) { send("complete", snapshot); res.end(); return; }
    const onPoint = (point: LiveLocation) => {
      if (Date.now() >= actor.expiresAt) { res.end(); return; }
      if (point.driverId !== snapshot.driverId || (snapshot.location && !isNewer(point, snapshot.location))) return;
      snapshot = { ...snapshot, location: point, stale: Date.now() - Date.parse(point.recordedAt) > 30_000 };
      send("snapshot", snapshot);
    };
    updates.on(id, onPoint);
    let polling = false;
    const poll = setInterval(() => {
      if (polling) return;
      polling = true;
      void (async () => {
        // Recheck account/ownership and recover missed RabbitMQ tracking updates.
        const freshActor = await authenticate(req);
        snapshot = await trackingSnapshot(freshActor, id);
        send("snapshot", snapshot);
        if (snapshot.complete) { send("complete", snapshot); res.end(); }
      })().catch(() => res.end()).finally(() => { polling = false; });
    }, 5000);
    const heartbeat = setInterval(() => { if (!res.destroyed) res.write(": heartbeat\n\n"); }, 15_000);
    const expiry = setTimeout(() => res.end(), Math.max(0, actor.expiresAt - Date.now()));
    res.on("close", () => {
      updates.off(id, onPoint);
      clearInterval(poll); clearInterval(heartbeat); clearTimeout(expiry);
    });
  } catch (error) { sendTrackingError(res, error); }
});

const nearbySchema = z.object({
  latitude: z.coerce.number().min(-85.05112878).max(85.05112878),
  longitude: z.coerce.number().min(-180).max(180),
  radiusKm: z.coerce.number().positive().max(50).default(5),
});
trackingRouter.get("/api/v1/drivers/nearby", async (req, res) => {
  try {
    const actor = await authenticate(req);
    if (!["ADMIN", "DISPATCHER"].includes(actor.role)) throw new ApiError(403, "FORBIDDEN", "Dispatcher access required");
    const parsed = nearbySchema.safeParse(req.query);
    if (!parsed.success) throw new ApiError(400, "INVALID_REQUEST", "Valid latitude, longitude and radiusKm (0–50) required");
    await connectRedis();
    const q = parsed.data;
    const ids = await redis.geoSearch("drivers:active_locations", { latitude: q.latitude, longitude: q.longitude },
      { radius: q.radiusKm, unit: "km" }, { SORT: "ASC", COUNT: 100 });
    if (!ids.length) { res.json({ data: [] }); return; }
    const drivers = await pool.query(
      `SELECT d.id, u.full_name AS "fullName", d.vehicle_type AS "vehicleType"
       FROM drivers d JOIN users u ON u.id = d.user_id
       WHERE d.id = ANY($1::uuid[]) AND d.availability_status = 'AVAILABLE' AND u.is_active = TRUE`, [ids]);
    const byId = new Map(drivers.rows.map(d => [d.id, d]));
    const points = await Promise.all(ids.map(id => redis.hGet(`tracking:driver:${id}`, "payload")));
    const data = ids.flatMap((id, i) => {
      if (!byId.has(id) || !points[i]) return [];
      const location = JSON.parse(points[i]!) as LiveLocation;
      return Date.now() - Date.parse(location.recordedAt) <= 120_000 ? [{ ...byId.get(id), location }] : [];
    });
    res.json({ data });
  } catch (error) { sendTrackingError(res, error); }
});
