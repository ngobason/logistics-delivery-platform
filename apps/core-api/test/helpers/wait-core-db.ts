import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { testPostgresPort } from "./test-postgres-port";

const pollIntervalMs = 250;
const defaultTimeoutMs = 30_000;
const maxConnectionTimeoutMs = 2_000;
const queryTimeoutMs = 5_000;

class CapabilityError extends Error {}

function parseHost(raw: string | undefined): string {
  const host = raw ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "postgres") {
    throw new Error("CORE_TEST_POSTGRES_HOST must be the isolated local test service");
  }
  return host;
}

function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) return defaultTimeoutMs;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error("CORE_TEST_DB_READY_TIMEOUT_MS must be an integer between 100 and 120000");
  }
  const value = Number(raw);
  if (value < 100 || value > 120_000) {
    throw new Error("CORE_TEST_DB_READY_TIMEOUT_MS must be an integer between 100 and 120000");
  }
  return value;
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${code}: ${error.message}` : error.message;
  }
  return String(error);
}

async function main(): Promise<void> {
  const host = parseHost(process.env.CORE_TEST_POSTGRES_HOST);
  const port = testPostgresPort(process.env.CORE_TEST_POSTGRES_PORT);
  const timeoutMs = parseTimeoutMs(process.env.CORE_TEST_DB_READY_TIMEOUT_MS);

  process.env.PGOPTIONS = "";
  process.env.PGSSLMODE = "disable";

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let attempts = 0;
  let lastError: unknown;

  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    attempts += 1;

    const client = new Client({
      host,
      port,
      user: "gps_test",
      password: "gps_test_local",
      database: "postgres",
      connectionTimeoutMillis: Math.min(maxConnectionTimeoutMs, remainingMs),
      query_timeout: Math.min(queryTimeoutMs, remainingMs),
      application_name: "core_test_db_readiness_probe",
    });
    client.on("error", () => {});

    try {
      await client.connect();
      const result = await client.query<{
        role: string;
        db: string;
        can_create_db: boolean;
        has_postgis: boolean;
      }>(`
        SELECT current_user AS role,
               current_database() AS db,
               (SELECT rolsuper OR rolcreatedb FROM pg_roles WHERE rolname = current_user) AS can_create_db,
               EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'postgis') AS has_postgis
      `);
      const row = result.rows[0];
      if (
        !row ||
        row.role !== "gps_test" ||
        row.db !== "postgres" ||
        row.can_create_db !== true ||
        row.has_postgis !== true
      ) {
        throw new CapabilityError(
          `Connected to ${host}:${port}, but required test database capabilities are missing: ` +
          `role=${String(row?.role)} db=${String(row?.db)} ` +
          `can_create_db=${String(row?.can_create_db)} has_postgis=${String(row?.has_postgis)}`
        );
      }
      const elapsedMs = Date.now() - startedAt;
      console.log(
        `Core test PostgreSQL/PostGIS ready at ${host}:${port} ` +
        `(attempts=${attempts}, elapsed=${elapsedMs}ms)`
      );
      return;
    } catch (error) {
      if (error instanceof CapabilityError) {
        const elapsedMs = Date.now() - startedAt;
        console.error(
          `Core test PostgreSQL/PostGIS capability check failed at ${host}:${port} ` +
          `(attempts=${attempts}, elapsed=${elapsedMs}ms): ${error.message}`
        );
        process.exitCode = 1;
        return;
      }
      lastError = error;
    } finally {
      await client.end().catch(() => {});
    }

    const waitMs = Math.min(pollIntervalMs, deadline - Date.now());
    if (waitMs > 0) await delay(waitMs);
  }

  const elapsedMs = Date.now() - startedAt;
  console.error(
    `Timed out waiting for isolated PostgreSQL/PostGIS test server at ${host}:${port} ` +
    `(attempts=${attempts}, elapsed=${elapsedMs}ms, timeout=${timeoutMs}ms): ` +
    formatError(lastError)
  );
  process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`Core test DB readiness probe failed: ${formatError(error)}`);
  process.exitCode = 1;
});
