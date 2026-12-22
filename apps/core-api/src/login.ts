import express, { Router, type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import { BEARER_SECONDS, signAccessToken, validLoginSecret, type createBrowserSessions } from "./browser-session";
import { isIP } from "node:net";
import type { Pool } from "pg";
import { z } from "zod";
import { accountEmail, accountRole, EMAIL_WHITESPACE, MATCH_ACCOUNT_EMAIL } from "./account-identity";
import { isLoginPassword, isSupportedPasswordHash, verifyPassword } from "./password";

const PATH = "/api/v1/auth/login";
// Same parameters as provisioned credentials, generated from a disposable random input.
const DUMMY_HASH = "$argon2id$v=19$m=19456,t=2,p=1$OtZi39LdFJ8kfLeTGKujBw$em4zoBSQcCbm8YcmanSh8SzuD1Gl/xctsmCd/+k8R6c";
const inputSchema = z.strictObject({ email: accountEmail, password: z.string().refine(isLoginPassword) });
const unavailable = { code: "AUTH_UNAVAILABLE", message: "Authentication temporarily unavailable" };
const invalidRequest = { code: "INVALID_REQUEST", message: "A valid email and password are required" };
const invalidCredentials = { code: "INVALID_CREDENTIALS", message: "Invalid email or password" };
const configError = { code: "SERVER_CONFIG_ERROR", message: "Authentication is misconfigured" };

function canonicalIp(value: string): string | undefined {
  if (isIP(value) === 4) return value;
  if (isIP(value) !== 6 || value.includes("%")) return undefined;
  const ip = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (!mapped) return ip;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export function loginClientIp(req: Request, trustedProxy?: string): string {
  const peer = canonicalIp(req.socket.remoteAddress ?? "") ?? "unknown";
  if (trustedProxy && peer === canonicalIp(trustedProxy)) {
    // Only the immediate trusted proxy may append the rightmost client address.
    const forwarded = req.get("X-Forwarded-For")?.split(",").at(-1)?.trim();
    if (forwarded) return canonicalIp(forwarded) ?? peer;
  }
  return peer;
}

type StoredAccount = { id: string; full_name: string; role: string; is_active: boolean; password_hash: string | null; padded: boolean };
type LoginOptions = {
  db: Pick<Pool, "query">;
  admit: (email: string, ip: string, secret: string) => Promise<number>;
  readSecret: () => string | undefined;
  concurrency?: string;
  trustedProxy?: string;
  verify?: typeof verifyPassword;
  browserSessions?: ReturnType<typeof createBrowserSessions>;
};

export function createLoginRouter({ db, admit, readSecret, concurrency = "4", trustedProxy, verify = verifyPassword, browserSessions }: LoginOptions) {
  const router = Router();
  const limit = Number(concurrency);
  let inFlight = 0;
  const parserError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error.type === "entity.too.large") {
      res.status(413).json({ code: "PAYLOAD_TOO_LARGE", message: "Login request exceeds 8 KiB" });
      return;
    }
    res.status(400).json(invalidRequest);
  };

  router.post(PATH, (_req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "no-store");
    next();
  }, express.json({ limit: 8192, type: () => true }), parserError, async (req: Request, res: Response) => {
    const browserLogin = browserSessions && req.get("X-Browser-Session") !== undefined;
    const cookieMode = browserLogin ? browserSessions.authorize(req, res) : undefined;
    if (browserLogin && !cookieMode) return;
    const input = inputSchema.safeParse(req.body);
    if (!req.is("application/json") || !input.success) { res.status(400).json(invalidRequest); return; }
    const secret = readSecret();
    if (!validLoginSecret(secret) ||
        !Number.isInteger(limit) || limit < 1 || limit > 32 || (trustedProxy && !canonicalIp(trustedProxy))) {
      res.status(500).json(configError);
      return;
    }

    const { email, password } = input.data;
    try {
      const delay = await admit(email, loginClientIp(req, trustedProxy), secret);
      if (delay > 0) {
        res.set("Retry-After", String(delay)).status(429).json({ code: "RATE_LIMITED", message: "Too many login attempts" });
        return;
      }
    } catch {
      res.status(503).json(unavailable);
      return;
    }

    if (inFlight >= limit) { res.status(503).json(unavailable); return; }
    inFlight++;
    try {
      const { rows } = await db.query<StoredAccount>(
        `SELECT id, full_name, role, is_active, password_hash, email <> btrim(email, $2) AS padded
         FROM users WHERE ${MATCH_ACCOUNT_EMAIL} LIMIT 2`, [email, EMAIL_WHITESPACE]);
      const account = rows[0];
      const role = accountRole.safeParse(account?.role);
      const eligible = rows.length === 1 && !account.padded && account.is_active && role.success &&
        isSupportedPasswordHash(account.password_hash);
      const matched = await verify(password, eligible ? account.password_hash : DUMMY_HASH);
      if (!eligible || !matched || !role.success) { res.status(401).json(invalidCredentials); return; }

      const issuedAt = Math.floor(Date.now() / 1000);
      let accessToken: string;
      try {
        accessToken = signAccessToken(secret, account.id, issuedAt);
      } catch {
        res.status(500).json(configError);
        return;
      }
      if (cookieMode) await browserSessions!.begin(req, res, cookieMode, { userId: account.id, issuedAt }, secret);
      res.json({ accessToken, tokenType: "Bearer", expiresIn: BEARER_SECONDS,
        user: { id: account.id, fullName: account.full_name, role: role.data } });
    } catch {
      res.status(503).json(unavailable);
    } finally {
      inFlight--;
    }
  });
  return router;
}
