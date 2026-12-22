import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { pool } from "./db";
import { ApiError, authenticate } from "./tracking-auth";

export const notificationInboxRouter = Router();
const PATH = "/api/v1/notifications";
const owned = "i.customer_id = $1 AND s.id = i.shipment_id AND s.customer_id = $1";

function customer(handler: (req: Request, res: Response, id: string) => Promise<void>) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      const actor = await authenticate(req);
      if (actor.role !== "CUSTOMER") throw new ApiError(403, "FORBIDDEN", "Insufficient permissions");
      await handler(req, res, actor.id);
    } catch (error) {
      if (error instanceof ApiError) {
        res.status(error.status).json({ code: error.code, message: error.message });
        return;
      }
      res.status(503).json({ code: "DATABASE_UNAVAILABLE", message: "Notification inbox temporarily unavailable" });
    }
  };
}

notificationInboxRouter.get(PATH, customer(async (_req, res, id) => {
  const { rows: [page] } = await pool.query(`
    WITH recent AS (
      SELECT i.event_id AS id, i.kind, i.shipment_id AS "shipmentId", s.tracking_code AS "trackingCode",
        i.occurred_at AS "occurredAt", i.read_at AS "readAt"
      FROM customer_notification_inbox i JOIN shipments s ON ${owned}
      ORDER BY i.occurred_at DESC, i.event_id DESC LIMIT 20
    )
    SELECT COALESCE(
      (SELECT jsonb_agg(r ORDER BY r."occurredAt" DESC, r.id DESC) FROM recent r), '[]'::jsonb
    ) AS data, (
      SELECT count(*)::int FROM customer_notification_inbox i JOIN shipments s ON ${owned}
      WHERE i.read_at IS NULL
    ) AS "unreadCount"
  `, [id]);
  res.json(page);
}));

notificationInboxRouter.patch(`${PATH}/:id/read`, customer(async (req, res, id) => {
  const notificationId = z.uuid().safeParse(req.params.id);
  if (!notificationId.success) throw new ApiError(400, "INVALID_REQUEST", "Invalid notification id");
  const write = await pool.query(`
    UPDATE customer_notification_inbox i SET read_at = COALESCE(i.read_at, now())
    FROM shipments s WHERE ${owned} AND i.event_id = $2
  `, [id, notificationId.data]);
  if (!write.rowCount) throw new ApiError(404, "NOT_FOUND", "Notification not found");
  res.status(204).end();
}));

notificationInboxRouter.post(`${PATH}/read-all`, customer(async (_req, res, id) => {
  await pool.query(`
    UPDATE customer_notification_inbox i SET read_at = now()
    FROM shipments s WHERE ${owned} AND i.read_at IS NULL
  `, [id]);
  res.status(204).end();
}));
