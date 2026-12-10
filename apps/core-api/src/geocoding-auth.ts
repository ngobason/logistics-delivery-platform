import jwt from "jsonwebtoken";
import { z } from "zod";
import type { PoolClient } from "pg";
import { createGeocodingAuthPool } from "./db";
import type { GeocodingRequestContext } from "./geocoding-lifecycle";

export type GeocodingActorLookup =
  (userId: string, context: GeocodingRequestContext) => Promise<{ role: string } | null>;

interface AuthClient {
  query(text: string, values: string[]): Promise<{ rows: { role: string }[] }>;
  release(discard?: true): void | Promise<void>;
}

interface AuthPool {
  connect(): Promise<AuthClient>;
  end(): Promise<void>;
}

const AUTH_LIMIT = 4;
const authPoolLimits = {
  max: AUTH_LIMIT,
  connectionTimeoutMillis: 500,
  statement_timeout: 1000,
  query_timeout: 1500,
};

export class GeocodingAuthError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

function databaseUnavailable() {
  return new GeocodingAuthError(503, "DATABASE_UNAVAILABLE", "Database unavailable");
}

function openAuthPool(limits: typeof authPoolLimits): AuthPool {
  const pool = createGeocodingAuthPool(limits);
  const clients = new Set<PoolClient>();
  let finishRemovals: (() => void) | undefined;
  pool.on("connect", client => clients.add(client));
  pool.on("remove", client => {
    clients.delete(client);
    if (!clients.size) finishRemovals?.();
  });
  // Idle connection errors are handled by pg. Keep raw database errors out of logs.
  pool.on("error", () => undefined);
  return {
    async connect() {
      const client = await pool.connect();
      // A checked-out pg client can emit a socket error as well as rejecting its query.
      let connectionFailed = false;
      const onError = () => { connectionFailed = true; };
      client.on("error", onError);

      return {
        async query(text, values) {
          if (connectionFailed) throw databaseUnavailable();
          return client.query<{ role: string }>(text, values);
        },
        release(discard) {
          if (!discard && !connectionFailed) {
            try {
              return client.release();
            } finally {
              client.off("error", onError);
            }
          }

          // pg emits remove after closing the discarded client. Wait for that cleanup.
          return new Promise<void>((resolve, reject) => {
            const onRemove = (removed: PoolClient) => {
              if (removed !== client) return;
              pool.off("remove", onRemove);
              client.off("error", onError);
              resolve();
            };
            pool.on("remove", onRemove);
            try {
              client.release(true);
            } catch (error) {
              pool.off("remove", onRemove);
              client.off("error", onError);
              reject(error);
            }
          });
        },
      };
    },
    async end() {
      // pg-pool can resolve end() before idle sockets finish closing.
      const removed = new Promise<void>(resolve => {
        if (clients.size) finishRemovals = resolve;
        else resolve();
      });
      try {
        await pool.end();
        await removed;
      } finally {
        finishRemovals = undefined;
      }
    },
  };
}

function isDatabaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === "Query read timeout" || error.message === "Connection terminated unexpectedly") return true;

  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" &&
    (/^08[A-Z0-9]{3}$/.test(code) ||
      ["57014", "57P01", "57P02", "57P03", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(code));
}

export function createGeocodingAuthResources(makePool: (limits: typeof authPoolLimits) => AuthPool = openAuthPool) {
  const pool = makePool({ ...authPoolLimits });
  const tasks = new Set<Promise<unknown>>();
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;

  async function runLookup(userId: string, context: GeocodingRequestContext) {
    const signal = AbortSignal.any([context.signal, shutdown.signal]);
    const checkpoint = () => {
      context.checkpoint();
      if (signal.aborted) throw databaseUnavailable();
    };

    checkpoint();
    let client: AuthClient;
    try {
      client = await pool.connect();
    } catch {
      checkpoint();
      throw databaseUnavailable();
    }

    let releaseResult: Promise<boolean> | undefined;
    const release = (discard?: true) => (releaseResult ??= Promise.resolve()
      .then(() => client.release(discard))
      .then(() => true, () => false));
    const onAbort = () => { void release(true); };
    let discard: true | undefined;

    try {
      checkpoint();
      signal.addEventListener("abort", onAbort, { once: true });

      let result;
      try {
        result = await client.query("SELECT role FROM users WHERE id = $1 AND is_active = TRUE", [userId]);
      } catch (error) {
        discard = true;
        checkpoint();
        if (error instanceof GeocodingAuthError) throw error;
        if (isDatabaseUnavailable(error)) throw databaseUnavailable();
        throw new GeocodingAuthError(500, "INTERNAL_ERROR", "Could not look up geocoding actor");
      }

      checkpoint();
      return result.rows[0] ?? null;
    } finally {
      signal.removeEventListener("abort", onAbort);
      const cleaned = await release(discard);
      checkpoint();
      if (!cleaned) throw databaseUnavailable();
    }
  }

  const lookupActor: GeocodingActorLookup = async (userId, context) => {
    context.checkpoint();
    if (closing || tasks.size >= AUTH_LIMIT) throw databaseUnavailable();

    const task = Promise.resolve().then(() => runLookup(userId, context));
    tasks.add(task);
    try {
      return await task;
    } finally {
      tasks.delete(task);
    }
  };

  return {
    lookupActor,
    close() {
      if (!closing) {
        closing = Promise.resolve().then(async () => {
          await Promise.allSettled(tasks);
          await pool.end();
        });
        shutdown.abort("shutdown");
      }
      return closing;
    },
  };
}

export async function authenticateGeocodingActor(
  authorization: string | undefined,
  lookupActor: GeocodingActorLookup,
  context: GeocodingRequestContext,
  readSecret: () => string | undefined = () => process.env.JWT_SECRET,
): Promise<{ id: string; role: string }> {
  context.checkpoint();
  const secret = readSecret();
  if (!secret) {
    throw new GeocodingAuthError(500, "SERVER_CONFIG_ERROR", "JWT_SECRET missing");
  }

  const bearer = /^Bearer (\S+)$/i.exec(authorization ?? "");
  if (!bearer) {
    throw new GeocodingAuthError(401, "UNAUTHORIZED", "Bearer token required");
  }

  let userId: string;
  try {
    const claims = jwt.verify(bearer[1], secret, { algorithms: ["HS256"] });
    if (typeof claims === "string" || !claims.sub || !z.uuid().safeParse(claims.sub).success) {
      throw new Error("Invalid JWT subject");
    }
    userId = claims.sub;
  } catch {
    throw new GeocodingAuthError(401, "UNAUTHORIZED", "Invalid or expired token");
  }

  context.checkpoint();
  const actor = await lookupActor(userId, context);
  context.checkpoint();
  if (!actor) {
    throw new GeocodingAuthError(401, "UNAUTHORIZED", "User inactive or not found");
  }

  return { id: userId, role: actor.role };
}
