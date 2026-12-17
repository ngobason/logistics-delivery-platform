import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { ApiError, authenticate, authorizedShipment, type Actor } from "./tracking-auth";
import { connectRedis, redis } from "./tracking-cache";
import { subscribeUpdates, updates } from "./tracking-updates";
import { isNewer, type LiveLocation } from "./gps-contract";
import { sendTrackingError } from "./gps-routes";
import { readShipmentEtaSnapshot } from "./shipment-eta";
import type { AiEtaShadow } from "./ai-eta-shadow";

async function readTrackingSnapshot(actor: Actor, shipmentId: string, collect: boolean) {
  const s = await authorizedShipment(actor, shipmentId);
  // PostgreSQL UUIDs are canonical; URL casing must not change cache or ETA keys.
  shipmentId = s.id;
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
  const { etas, observations } = await readShipmentEtaSnapshot(
    pool, [{ id: shipmentId, driverId: s.driver_id, currentStatus: s.current_status }], now, collect);
  const snapshot = {
    shipmentId, trackingCode: s.tracking_code, currentStatus: s.current_status,
    version: s.version, driverId: s.driver_id, estimatedDeliveryAt: etas.get(shipmentId)?.toISOString() ?? null,
    location, stale: !location || now.getTime() - Date.parse(location.recordedAt) > 30_000,
    complete: terminal,
  };
  return { snapshot, observations };
}

export async function trackingSnapshot(actor: Actor, shipmentId: string) {
  return (await readTrackingSnapshot(actor, shipmentId, false)).snapshot;
}

export function createTrackingRouter(shadow?: AiEtaShadow, streamOptions: {
  subscribe?: () => Promise<void>; refreshMs?: number;
} = {}) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  router.get("/api/v1/shipments/:shipmentId/tracking", async (req, res) => {
    try {
      const actor = await authenticate(req);
      const { snapshot, observations } = await readTrackingSnapshot(actor, String(req.params.shipmentId), shadow?.enabled === true);
      const connected = !res.destroyed;
      res.json(snapshot);
      if (connected) shadow?.submit(observations, res);
    } catch (error) { sendTrackingError(res, error); }
  });
  return router.use(createStreamAndNearbyRoutes(streamOptions));
}

function createStreamAndNearbyRoutes(streamOptions: { subscribe?: () => Promise<void>; refreshMs?: number }) {
const streamAndNearbyRoutes = Router();
streamAndNearbyRoutes.get("/api/v1/shipments/:shipmentId/tracking/stream", async (req, res) => {
  try {
    const actor = await authenticate(req);
    let snapshot = await trackingSnapshot(actor, String(req.params.shipmentId));
    const id = snapshot.shipmentId;
    if (!snapshot.complete) await (streamOptions.subscribe ?? subscribeUpdates)();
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
      if (snapshot.complete || res.writableEnded || res.destroyed) return;
      if (Date.now() >= actor.expiresAt) { res.end(); return; }
      if (point.driverId !== snapshot.driverId || (snapshot.location && !isNewer(point, snapshot.location))) return;
      // GPS pushes keep the last scheduled ETA and never wait for a database read.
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
        const fresh = await trackingSnapshot(freshActor, id);
        if (res.destroyed || res.writableEnded) return;
        if (Date.now() >= actor.expiresAt) { res.end(); return; }
        // A push can overtake the poll. Preserve only the newer position for the
        // same assignment. Terminal snapshots always own the frozen location.
        const current = snapshot.location;
        if (!fresh.complete && fresh.driverId === snapshot.driverId && current &&
            (!fresh.location || isNewer(current, fresh.location))) {
          fresh.location = current;
          fresh.stale = Date.now() - Date.parse(current.recordedAt) > 30_000;
        }
        snapshot = fresh;
        send("snapshot", snapshot);
        if (snapshot.complete) { send("complete", snapshot); res.end(); }
      })().catch(() => res.end()).finally(() => { polling = false; });
    }, streamOptions.refreshMs ?? 5000);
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
streamAndNearbyRoutes.get("/api/v1/drivers/nearby", async (req, res) => {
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
return streamAndNearbyRoutes;
}

export const trackingRouter = createTrackingRouter();
