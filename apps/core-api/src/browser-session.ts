import { createHmac, randomBytes } from "node:crypto";
import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import type { Pool } from "pg";
import { createClient } from "redis";
import { z } from "zod";
import { accountRole } from "./account-identity";

export const BEARER_SECONDS = 1800;
const SESSION_PATH = "/api/v1/auth/session";
const LOGOUT_PATH = "/api/v1/auth/logout";
const SESSION_HEADER = "X-Browser-Session";
const unavailable = { code: "AUTH_UNAVAILABLE", message: "Authentication temporarily unavailable" };
const sessionRecord = z.object({ userId: z.uuid(), issuedAt: z.number().int().positive() });
type SessionRecord = z.infer<typeof sessionRecord>;

export function validLoginSecret(secret: string | undefined): secret is string {
  return Boolean(secret && Buffer.byteLength(secret.trim()) >= 32 && !/^(?:replace-|change-?me)/i.test(secret.trim()));
}

export function signAccessToken(secret: string, userId: string, issuedAt: number) {
  return jwt.sign({ iat: issuedAt }, secret, {
    algorithm: "HS256", subject: userId, expiresIn: BEARER_SECONDS,
  });
}

export interface BrowserSessionStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, ttl: number): Promise<void>;
  remove(key: string): Promise<void>;
}

export function createRedisBrowserSessionStore(url: string | undefined) {
  const createConnection = () => createClient({
    url, disableOfflineQueue: true, commandsQueueMaxLength: 64,
    socket: { connectTimeout: 1000, socketTimeout: 1000, reconnectStrategy: false },
  }).on("error", () => undefined);
  let client: ReturnType<typeof createConnection> | undefined;
  let connecting: Promise<unknown> | undefined;
  let closed = false;
  async function run<T>(command: (connection: ReturnType<typeof createConnection>) => Promise<T>): Promise<T> {
    if (closed || !url) throw new Error("Session Redis unavailable");
    const connection = client ??= createConnection();
    const timeout = setTimeout(() => { if (connection.isOpen) connection.destroy(); }, 1000);
    try {
      if (!connection.isReady) {
        connecting ??= connection.connect().finally(() => { connecting = undefined; });
        await connecting;
      }
      return await command(connection);
    } finally {
      clearTimeout(timeout);
    }
  }
  return {
    get: (key: string) => run(connection => connection.get(key)),
    put: async (key: string, value: string, ttl: number) => {
      await run(connection => connection.set(key, value, { EX: ttl }));
    },
    remove: async (key: string) => { await run(connection => connection.del(key)); },
    close() { closed = true; if (client?.isOpen) client.destroy(); },
  };
}

type CookieMode = { name: string; secure: boolean; path: string };

export function createBrowserSessions(store: BrowserSessionStore,
  db: Pick<Pool, "query">, readSecret: () => string | undefined, publicOrigin?: string) {
  function authorize(req: Request, res: Response): CookieMode | undefined {
    try {
      const origin = req.get("Origin");
      const url = new URL(origin ?? "");
      const site = req.get("Sec-Fetch-Site");
      const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      const secure = url.protocol === "https:";
      const expected = publicOrigin || `${url.protocol}//${req.get("Host")}`;
      if (origin === url.origin && origin === expected && (secure || local) &&
          req.get(SESSION_HEADER) === "1" && (!site || site === "same-origin")) {
        return secure ? { name: "__Host-logistics_session", secure, path: "/" } :
          { name: "logistics_local_session", secure, path: "/api/v1/auth" };
      }
    } catch { /* An absent or malformed Origin is rejected. */ }
    res.status(403).json({ code: "FORBIDDEN", message: "Same-origin browser request required" });
  }
  function keyFor(req: Request, mode: CookieMode, secret: string) {
    const cookies = (req.get("Cookie") ?? "").split(";").map(cookie => cookie.trim());
    const matches = cookies.filter(cookie => cookie.startsWith(`${mode.name}=`));
    const handle = matches.length === 1 ? matches[0].slice(mode.name.length + 1) : "";
    return /^[A-Za-z0-9_-]{43}$/.test(handle) ? redisKey(mode, handle, secret) : null;
  }
  function redisKey(mode: CookieMode, handle: string, secret: string) {
    const digest = createHmac("sha256", secret).update(mode.name).update("\0").update(handle).digest("hex");
    return `auth:session:${mode.name}:${digest}`;
  }
  function cookieOptions(mode: CookieMode) {
    return { secure: mode.secure, path: mode.path, httpOnly: true, sameSite: "strict" as const };
  }
  async function begin(req: Request, res: Response, mode: CookieMode, record: SessionRecord, secret: string) {
    const handle = randomBytes(32).toString("base64url");
    const oldKey = keyFor(req, mode, secret);
    if (oldKey) await store.remove(oldKey);
    const ttl = record.issuedAt + BEARER_SECONDS - Math.floor(Date.now() / 1000);
    await store.put(redisKey(mode, handle, secret), JSON.stringify(record), ttl);
    res.cookie(mode.name, handle, { ...cookieOptions(mode), maxAge: ttl * 1000 });
  }

  const router = Router();
  const sessionOperation = (logout: boolean) => async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const mode = authorize(req, res);
    if (!mode) return;
    const secret = readSecret();
    if (!validLoginSecret(secret)) { res.status(503).json(unavailable); return; }
    const key = keyFor(req, mode, secret);
    const invalid = async () => {
      if (key) await store.remove(key);
      res.clearCookie(mode.name, cookieOptions(mode));
      res.status(401).json({ code: "UNAUTHORIZED", message: "Browser session expired or invalid" });
    };
    try {
      if (logout) {
        if (key) await store.remove(key);
        res.clearCookie(mode.name, cookieOptions(mode)).status(204).end();
        return;
      }
      const raw = key ? await store.get(key) : null;
      let value: unknown;
      try { value = raw && JSON.parse(raw); } catch { /* Treat invalid records as expired. */ }
      const record = sessionRecord.safeParse(value);
      const now = Math.floor(Date.now() / 1000);
      if (!record.success || record.data.issuedAt > now ||
          record.data.issuedAt + BEARER_SECONDS <= now) {
        await invalid();
        return;
      }
      const { userId, issuedAt } = record.data;
      const { rows } = await db.query("SELECT id, full_name, role FROM users WHERE id=$1 AND is_active=TRUE", [userId]);
      const account = rows[0];
      const role = accountRole.safeParse(account?.role);
      if (!account || !role.success) { await invalid(); return; }
      // A logout while the account lookup ran must win over this restore.
      const active = await store.get(key!);
      const expiresIn = issuedAt + BEARER_SECONDS - Math.floor(Date.now() / 1000);
      if (expiresIn <= 0 || active !== raw) { await invalid(); return; }
      res.json({ accessToken: signAccessToken(secret, userId, issuedAt), tokenType: "Bearer", expiresIn,
        user: { id: userId, fullName: account.full_name, role: role.data } });
    } catch {
      res.status(503).json(unavailable);
    }
  };
  router.post(SESSION_PATH, sessionOperation(false));
  router.post(LOGOUT_PATH, sessionOperation(true));
  return { router, authorize, begin };
}
