import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { ApiError, authenticate, authorizedShipment, type Actor } from "./tracking-auth";
import { connectRedis, redis } from "./tracking-cache";
import { subscribeUpdates, updates } from "./tracking-updates";
import { isNewer, type LiveLocation } from "./gps-contract";
import { sendTrackingError } from "./gps-routes";
import { readLiveShipmentEtas } from "./shipment-eta";

export const trackingRouter = Router();
trackingRouter.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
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
  const now = new Date();
  const etas = await readLiveShipmentEtas(pool, [{ id: shipmentId, driverId: s.driver_id, currentStatus: s.current_status }], now);
  return {
    shipmentId, trackingCode: s.tracking_code, currentStatus: s.current_status,
    version: s.version, driverId: s.driver_id, estimatedDeliveryAt: etas.get(shipmentId)?.toISOString() ?? null,
    location, stale: !location || now.getTime() - Date.parse(location.recordedAt) > 30_000,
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
    let generation = 0;
    let pendingPoint: LiveLocation | null = null;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        while (pendingPoint && !res.destroyed && !res.writableEnded) {
          pendingPoint = null;
          const ticket = generation;
          const fresh = await trackingSnapshot(await authenticate(req), id);
          if (ticket !== generation) continue;
          if (Date.now() >= actor.expiresAt) { res.end(); return; }
          snapshot = fresh;
          send("snapshot", snapshot);
          if (snapshot.complete) { send("complete", snapshot); res.end(); return; }
        }
      } catch { res.end(); } finally { refreshing = false; }
    };
    const onPoint = (point: LiveLocation) => {
      if (Date.now() >= actor.expiresAt) { res.end(); return; }
      if (point.driverId !== snapshot.driverId || (snapshot.location && !isNewer(point, snapshot.location))) return;
      if (pendingPoint && !isNewer(point, pendingPoint)) return;
      pendingPoint = point;
      generation++;
      void refresh();
    };
    updates.on(id, onPoint);
    let polling = false;
    const poll = setInterval(() => {
      if (polling) return;
      polling = true;
      void (async () => {
        // Recheck account/ownership and recover missed RabbitMQ tracking updates.
        const freshActor = await authenticate(req);
        const ticket = generation;
        const fresh = await trackingSnapshot(freshActor, id);
        if (ticket !== generation || refreshing || res.destroyed || res.writableEnded) return;
        snapshot = fresh;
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
