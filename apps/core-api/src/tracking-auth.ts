import type { Request } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { pool } from "./db";

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export type Actor = { id: string; role: string; expiresAt: number };

export async function authenticate(req: Request): Promise<Actor> {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new ApiError(500, "SERVER_CONFIG_ERROR", "JWT_SECRET missing");
  const bearer = /^Bearer (\S+)$/i.exec(req.header("Authorization") ?? "");
  if (!bearer) throw new ApiError(401, "UNAUTHORIZED", "Bearer token required");
  let claims: jwt.JwtPayload;
  try {
    const decoded = jwt.verify(bearer[1], secret, { algorithms: ["HS256"] });
    if (typeof decoded === "string" || !z.uuid().safeParse(decoded.sub).success) throw new Error();
    claims = decoded;
  } catch { throw new ApiError(401, "UNAUTHORIZED", "Invalid or expired token"); }
  const result = await pool.query("SELECT role FROM users WHERE id = $1 AND is_active = TRUE", [claims.sub]);
  if (!result.rowCount) throw new ApiError(401, "UNAUTHORIZED", "User inactive or not found");
  return { id: claims.sub!.toLowerCase(), role: result.rows[0].role,
    expiresAt: Math.min((claims.exp ?? Infinity) * 1000, Date.now() + 15 * 60_000) };
}

export async function authorizedShipment(actor: Actor, shipmentId: string) {
  if (!z.uuid().safeParse(shipmentId).success) throw new ApiError(400, "INVALID_REQUEST", "Invalid shipmentId");
  const result = await pool.query(
    `SELECT s.*, d.user_id AS driver_user_id FROM shipments s
     LEFT JOIN drivers d ON d.id = s.driver_id WHERE s.id = $1`, [shipmentId]);
  if (!result.rowCount) throw new ApiError(404, "NOT_FOUND", "Shipment not found");
  const s = result.rows[0];
  const allowed = actor.role === "ADMIN" || actor.role === "DISPATCHER" ||
    (actor.role === "CUSTOMER" && s.customer_id === actor.id) ||
    (actor.role === "DRIVER" && s.driver_user_id === actor.id);
  if (!allowed) throw new ApiError(403, "FORBIDDEN", "Insufficient permissions");
  return s;
}
