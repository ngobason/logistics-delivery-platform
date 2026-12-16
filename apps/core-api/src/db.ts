
import { Pool, type PoolConfig } from "pg";
import dotenv from "dotenv";
import path from "node:path";

// Load .env from repository root
dotenv.config({
  path: path.resolve(__dirname, "../../../.env"),
});

const databaseConnection = {
  host: process.env.DB_HOST ?? "127.0.0.1",
  port: Number(process.env.DB_PORT ?? 5433),
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB,
};

export const pool = new Pool(databaseConnection);

export function createLoginAuthPool() {
  // Bound checkout and startup separately from statement execution. Pool.query
  // discards a client on query failure, including when the read deadline fires.
  const loginPool = new Pool({
    ...databaseConnection,
    max: 4,
    connectionTimeoutMillis: 500,
    statement_timeout: 1000,
    query_timeout: 1500,
  });
  // pg removes idle clients with connection errors. Keep dependency details out of logs.
  loginPool.on("error", () => undefined);
  return loginPool;
}

export function createGeocodingAuthPool(
  limits: Pick<PoolConfig, "max" | "connectionTimeoutMillis" | "statement_timeout" | "query_timeout">,
) {
  return new Pool({ ...databaseConnection, ...limits });
}
