import express, {
  Router,
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import jwt from "jsonwebtoken";
import type { Pool } from "pg";
import { z } from "zod";
import { accountRole } from "./account-identity";
import { loginClientIp } from "./login";
import {
  hashPassword,
  isLoginPassword,
  isProvisioningPassword,
  verifyPassword,
} from "./password";

const PROFILE = "/api/v1/users/me";
const PASSWORD = `${PROFILE}/password`;
const profileInput = z
  .strictObject({
    fullName: z
      .string()
      .trim()
      .min(1)
      .refine(
        (value) =>
          [...value].length <= 150 && !/[\0\p{Surrogate}]/u.test(value),
      )
      .optional(),
    phone: z
      .string()
      .trim()
      .refine(
        (value) => [...value].length <= 20 && !/[\0\p{Surrogate}]/u.test(value),
      )
      .nullable()
      .optional(),
  })
  .refine((value) => value.fullName !== undefined || value.phone !== undefined);
const passwordInput = z.strictObject({
  currentPassword: z.string().refine(isLoginPassword),
  newPassword: z.string().refine(isProvisioningPassword),
});
type Account = {
  id: string;
  full_name: string;
  email: string;
  phone: string | null;
  role: string;
  password_hash: string | null;
};
const publicFields = "id, full_name, email, phone, role";
const allowedRoles = ["CUSTOMER", "DRIVER", "DISPATCHER", "ADMIN"];
const unavailable = {
  code: "ACCOUNT_UNAVAILABLE",
  message: "Account service temporarily unavailable",
};
const invalid = { code: "INVALID_REQUEST", message: "Invalid account request" };
type Options = {
  db: Pick<Pool, "query">;
  readSecret: () => string | undefined;
  admitPassword: (id: string, ip: string, secret: string) => Promise<number>;
  concurrency?: string;
  trustedProxy?: string;
  verify?: typeof verifyPassword;
  hash?: typeof hashPassword;
};
class AccountError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
function profile(account: Account) {
  return {
    id: account.id,
    fullName: account.full_name,
    email: account.email,
    phone: account.phone,
    role: account.role,
  };
}

export function createAccountRouter({
  db,
  readSecret,
  admitPassword,
  concurrency = "4",
  trustedProxy,
  verify = verifyPassword,
  hash = hashPassword,
}: Options) {
  const router = Router();
  const limit = Number(concurrency);
  let inFlight = 0;
  const parseError: ErrorRequestHandler = (error, _req, res, _next) => {
    res
      .status(error.type === "entity.too.large" ? 413 : 400)
      .json(
        error.type === "entity.too.large"
          ? {
              code: "PAYLOAD_TOO_LARGE",
              message: "Account request exceeds 8 KiB",
            }
          : invalid,
      );
  };
  router.use(
    [PROFILE, PASSWORD],
    (_req: Request, res: Response, next: NextFunction) => {
      res.set("Cache-Control", "no-store");
      next();
    },
    express.json({ limit: 8192, type: () => true }),
    parseError,
  );
  function identity(req: Request) {
    const secret = readSecret();
    if (
      !secret ||
      Buffer.byteLength(secret.trim()) < 32 ||
      /^(?:replace-|change-?me)/i.test(secret.trim())
    )
      throw new AccountError(
        500,
        "SERVER_CONFIG_ERROR",
        "Authentication is misconfigured",
      );
    const bearer = /^Bearer (\S+)$/i.exec(req.get("Authorization") ?? "");
    if (!bearer)
      throw new AccountError(401, "UNAUTHORIZED", "Bearer token required");
    try {
      const claims = jwt.verify(bearer[1], secret, { algorithms: ["HS256"] });
      if (typeof claims === "string" || !z.uuid().safeParse(claims.sub).success)
        throw new Error();
      return { id: claims.sub!, secret };
    } catch {
      throw new AccountError(401, "UNAUTHORIZED", "Invalid or expired token");
    }
  }
  async function account(id: string, withPassword = false) {
    const { rows } = await db.query<Account>(
      `SELECT ${publicFields}${withPassword ? ", password_hash" : ""} FROM users WHERE id=$1 AND is_active=TRUE`,
      [id],
    );
    if (!rows[0])
      throw new AccountError(401, "UNAUTHORIZED", "User inactive or not found");
    if (!accountRole.safeParse(rows[0].role).success)
      throw new AccountError(403, "FORBIDDEN", "Insufficient permissions");
    return rows[0];
  }
  function failure(error: unknown, res: Response) {
    if (error instanceof AccountError)
      res
        .status(error.status)
        .json({ code: error.code, message: error.message });
    else res.status(503).json(unavailable);
  }
  router.get(PROFILE, async (req, res) => {
    try {
      const actor = identity(req);
      res.json(profile(await account(actor.id)));
    } catch (error) {
      failure(error, res);
    }
  });
  router.patch(PROFILE, async (req, res) => {
    try {
      const actor = identity(req);
      const input = profileInput.safeParse(req.body);
      if (!req.is("application/json") || !input.success) {
        res.status(400).json(invalid);
        return;
      }
      // Authorization and update share the same statement; a concurrent deactivation cannot be bypassed.
      const { fullName, phone } = input.data;
      const { rows } = await db.query<Account>(
        `UPDATE users SET
        full_name=CASE WHEN $2::boolean THEN $3 ELSE full_name END,
        phone=CASE WHEN $4::boolean THEN $5 ELSE phone END, updated_at=CURRENT_TIMESTAMP
        WHERE id=$1 AND is_active=TRUE AND role=ANY($6::varchar[]) RETURNING ${publicFields}`,
        [
          actor.id,
          fullName !== undefined,
          fullName ?? null,
          phone !== undefined,
          phone?.trim() || null,
          allowedRoles,
        ],
      );
      if (!rows[0]) {
        await account(actor.id);
        throw new AccountError(
          409,
          "ACCOUNT_CHANGED",
          "Account changed; reload and try again",
        );
      }
      res.json(profile(rows[0]));
    } catch (error) {
      failure(error, res);
    }
  });
  router.patch(PASSWORD, async (req, res) => {
    let reserved = false;
    try {
      const actor = identity(req);
      const input = passwordInput.safeParse(req.body);
      if (!req.is("application/json") || !input.success) {
        res.status(400).json(invalid);
        return;
      }
      if (!Number.isInteger(limit) || limit < 1 || limit > 32)
        throw new AccountError(
          500,
          "SERVER_CONFIG_ERROR",
          "Authentication is misconfigured",
        );
      const stored = await account(actor.id, true);
      const delay = await admitPassword(
        actor.id,
        loginClientIp(req, trustedProxy),
        actor.secret,
      );
      if (delay > 0) {
        res
          .set("Retry-After", String(delay))
          .status(429)
          .json({
            code: "RATE_LIMITED",
            message: "Too many password attempts",
          });
        return;
      }
      if (inFlight >= limit) {
        res.status(503).json(unavailable);
        return;
      }
      inFlight++;
      reserved = true;
      if (!(await verify(input.data.currentPassword, stored.password_hash))) {
        res
          .status(400)
          .json({
            code: "CURRENT_PASSWORD_INVALID",
            message: "Current password is incorrect",
          });
        return;
      }
      const encoded = await hash(input.data.newPassword);
      // Compare-and-swap: never overwrite a password changed since verification. No row lock during hashing.
      const { rows } = await db.query(
        `UPDATE users SET password_hash=$2, updated_at=CURRENT_TIMESTAMP
        WHERE id=$1 AND password_hash=$3 AND is_active=TRUE AND role=ANY($4::varchar[]) RETURNING id`,
        [actor.id, encoded, stored.password_hash, allowedRoles],
      );
      if (!rows.length) {
        await account(actor.id);
        throw new AccountError(
          409,
          "ACCOUNT_CHANGED",
          "Account changed; reload and try again",
        );
      }
      res.status(204).end();
    } catch (error) {
      failure(error, res);
    } finally {
      if (reserved) inFlight--;
    }
  });
  return router;
}
