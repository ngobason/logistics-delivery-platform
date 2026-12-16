import { Router } from "express";
import { z } from "zod";
import { pool } from "./db";
import { ApiError, authenticate, authorizedShipment } from "./tracking-auth";
import { sendTrackingError } from "./gps-routes";

const cursorSchema = z.object({
  shipmentId: z.uuid(), recordedAt: z.iso.datetime({ precision: 6 }),
  sequenceNumber: z.string().regex(/^(0|[1-9]\d{0,15})$/), eventId: z.uuid(),
}).strict();

export const shipmentsJourneyRouter = Router();
shipmentsJourneyRouter.get("/api/v1/shipments/:shipmentId/journey", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const actor = await authenticate(req);
    const shipmentId = String(req.params.shipmentId).toLowerCase();
    await authorizedShipment(actor, shipmentId);
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? 20 :
      typeof rawLimit === "string" && /^[1-9]\d{0,2}$/.test(rawLimit) ? Number(rawLimit) : 0;
    if (limit < 1 || limit > 100) throw new ApiError(400, "INVALID_REQUEST", "Invalid limit");
    let cursor: z.infer<typeof cursorSchema> | undefined;
    if (req.query.cursor !== undefined) {
      try {
        const raw = req.query.cursor;
        if (typeof raw !== "string" || raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error();
        cursor = cursorSchema.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
        if (cursor.shipmentId !== shipmentId || !Number.isSafeInteger(Number(cursor.sequenceNumber))) throw new Error();
      } catch { throw new ApiError(400, "INVALID_REQUEST", "Invalid cursor"); }
    }
    const result = await pool.query(
      `SELECT gps_event_id AS "eventId", driver_id AS "driverId", shipment_id AS "shipmentId",
         ST_Y(location::geometry) AS latitude, ST_X(location::geometry) AS longitude,
         speed_kmh::float AS "speedKmh", heading, sequence_number::float AS "sequenceNumber",
         recorded_at AS "recordedAt", received_at AS "receivedAt",
         to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
       FROM driver_location_history WHERE shipment_id = $1
         AND ($2::timestamptz IS NULL OR (recorded_at, sequence_number, gps_event_id) >
           ($2::timestamptz, $3::bigint, $4::uuid))
       ORDER BY recorded_at ASC, sequence_number ASC, gps_event_id ASC LIMIT $5`,
      [shipmentId, cursor?.recordedAt ?? null, cursor?.sequenceNumber ?? null, cursor?.eventId ?? null, limit + 1]);
    const rows = result.rows.slice(0, limit);
    const last = rows.at(-1);
    const nextCursor = result.rows.length > limit && last ? Buffer.from(JSON.stringify({
      shipmentId, recordedAt: last.cursor_time, sequenceNumber: String(last.sequenceNumber), eventId: last.eventId,
    })).toString("base64url") : null;
    const points = rows.map(({ cursor_time: _cursorTime, ...row }) => ({
      ...row, recordedAt: row.recordedAt.toISOString(), receivedAt: row.receivedAt.toISOString(),
    }));
    res.json({ shipmentId, points, limit, nextCursor });
  } catch (error) { sendTrackingError(res, error); }
});
