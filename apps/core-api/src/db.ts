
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

export function createGeocodingAuthPool(
  limits: Pick<PoolConfig, "max" | "connectionTimeoutMillis" | "statement_timeout" | "query_timeout">,
) {
  return new Pool({ ...databaseConnection, ...limits });
}
