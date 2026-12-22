import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import type { PoolClient } from "pg";

test("database failures keep Core and tracking HTTP diagnostics free of sensitive details", { timeout: 15_000 }, async t => {
  const settings = {
    NODE_ENV: "test", DB_HOST: "127.0.0.1", DB_PORT: "1",
    POSTGRES_USER: "logging_fixture", POSTGRES_PASSWORD: "synthetic-password-only",
    POSTGRES_DB: "logging_fixture", JWT_SECRET: "synthetic-security-logging-test-key",
    GEOCODING_PROVIDER: "disabled", AI_ETA_MODE: "rule", AI_ETA_ENABLED: "false",
    REDIS_URL: "redis://127.0.0.1:1", RABBITMQ_URL: "amqp://127.0.0.1:1",
  };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  t.mock.method(dotenv, "config", () => ({ parsed: {} }));
  const { pool } = require("../src/db") as typeof import("../src/db");
  const { app } = require("../src/server") as typeof import("../src/server");

  // Match the shape of a PostgreSQL error, including fields that can contain a
  // rejected row, credentials, SQL text, or attacker-controlled server messages.
  const sensitiveError = Object.assign(new Error("synthetic-secret-in-message"), {
    code: "23514", detail: "synthetic-recipient-and-coordinates", hint: "synthetic-password-hint",
    where: "synthetic-query-parameter", internalQuery: "synthetic-private-query",
  });
  const query = async (sql: string) => {
    if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
    throw sensitiveError;
  };
  const client = { query, release() {} } as unknown as PoolClient;
  t.mock.method(pool, "connect", async () => client);
  t.mock.method(pool, "query", query);
  const diagnostic = t.mock.method(console, "error", () => {});

  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.end();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const id = "00000000-0000-4000-8000-000000000001";
  const token = jwt.sign({}, settings.JWT_SECRET, { subject: id, expiresIn: 60 });
  const shipments = "/api/v1/shipments";
  const shipment = {
    recipientName: "Synthetic recipient", recipientPhone: "0000000000", weightKg: 1,
    pickup: { address: "Synthetic pickup", coordinates: { latitude: 21, longitude: 105 } },
    dropoff: { address: "Synthetic dropoff", coordinates: { latitude: 22, longitude: 106 } },
  };
  const cases = [
    { path: shipments, method: "POST", body: shipment, status: 500, message: "Could not create shipment", log: "Create shipment failed" },
    { path: "/api/v1/drivers/available", status: 500, message: "Could not list available drivers", log: "List available drivers failed" },
    { path: `${shipments}/${id}/assignment`, method: "PATCH", body: { driverId: id, expectedVersion: 0 }, status: 500, message: "Could not assign driver", log: "Assign driver failed" },
    { path: `${shipments}/${id}`, status: 500, message: "Could not get shipment", log: "Read shipment failed" },
    { path: shipments, status: 500, message: "Could not list shipments", log: "List shipments failed" },
    { path: `${shipments}/${id}/tracking`, status: 503, message: "Tracking dependency unavailable; retry with the same event IDs", log: "Tracking dependency unavailable" },
    { path: "/api/v1/drivers/me/locations", method: "POST", body: { events: [] }, status: 503, message: "Tracking dependency unavailable; retry with the same event IDs", log: "Tracking dependency unavailable" },
    { path: "/health/db", status: 503, log: "Database connection failed" },
  ];
  for (const fixture of cases) {
    const before = diagnostic.mock.callCount();
    const response = await fetch(base + fixture.path, {
      method: fixture.method ?? "GET", body: fixture.body && JSON.stringify(fixture.body),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": "synthetic-request" },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, fixture.status, fixture.path);
    const body = await response.json();
    const expected = fixture.message ? {
      code: fixture.status === 503 ? "SERVICE_UNAVAILABLE" : "INTERNAL_ERROR", message: fixture.message,
    } : { status: "error", service: "postgres" };
    assert.ok(JSON.stringify(body) === JSON.stringify(expected), `Unexpected error envelope for ${fixture.path}`);
    assert.equal(diagnostic.mock.callCount(), before + 1, fixture.path);
    const args = diagnostic.mock.calls[before].arguments as unknown[];
    assert.ok(args.length === 1 && args[0] === fixture.log, `Unsafe diagnostic for ${fixture.path}`);
  }
});
