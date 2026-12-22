import { testPostgresPort } from "./test-postgres-port";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import { Pool } from "pg";

export type Role = "CUSTOMER" | "DISPATCHER" | "DRIVER" | "ADMIN";
export type Actor = { id: string; role: Role; token: string };
export type Driver = Actor & { driverId: string };
export type Shipment = {
  id: string;
  trackingCode: string;
  customerId: string;
  driverId: string | null;
  recipientName: string;
  recipientPhone: string;
  pickup: { address: string; coordinates: { latitude: number; longitude: number } };
  dropoff: { address: string; coordinates: { latitude: number; longitude: number } };
  weightKg: number;
  currentStatus: string;
  version: number;
  lateRisk: boolean;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
  estimatedDeliveryAt: string | null;
  promisedDeliveryAt: string | null;
};
export type ShipmentPage = { data: Shipment[]; total: number; limit: number; offset: number; role: Role };
export type ApiResponse<T = Shipment> = { status: number; body: T };

const testSecret = "core-http-integration-local-fixture-only";
// Deliberately no overrides from .env, DATABASE_URL or production DB variables.
// Optional endpoints are accepted only as explicit test-harness arguments or
// CORE_TEST_* settings used by an isolated test Compose project.
const testServerDefaults = {
  user: "gps_test", password: "gps_test_local",
  connectionTimeoutMillis: 2000, query_timeout: 10_000,
};

export type CoreHarnessOptions = {
  productionApp?: boolean;
  testPostgresHost?: string;
  testPostgresPort?: number;
  redisUrl?: string;
  rabbitUrl?: string;
};

function testHost(value: string): string {
  if (value !== "127.0.0.1" && value !== "localhost" && value !== "postgres") {
    throw new Error("Core test PostgreSQL host must be the isolated local test service");
  }
  return value;
}

function testServiceUrl(value: string, service: "redis" | "rabbitmq"): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error(`Core test ${service} URL is invalid`); }
  const allowedHosts = new Set(["127.0.0.1", "localhost", service]);
  const allowedProtocols = service === "redis" ? ["redis:", "rediss:"] : ["amqp:", "amqps:"];
  if (!allowedHosts.has(url.hostname) || !allowedProtocols.includes(url.protocol)) {
    throw new Error(`Core test ${service} URL must target the isolated local test service`);
  }
  return url.toString();
}

export function shipmentBody(overrides: Record<string, unknown> = {}) {
  return {
    recipientName: "Core Test Recipient", recipientPhone: "0000000000",
    pickup: { address: "Test pickup", coordinates: { latitude: 21.0285, longitude: 105.8542 } },
    dropoff: { address: "Test dropoff", coordinates: { latitude: 21.0338, longitude: 105.8142 } },
    weightKg: 1.25, ...overrides,
  };
}

export function expectError(response: ApiResponse<unknown>, status: number, code: string) {
  assert.equal(response.status, status);
  assert.ok(response.body && typeof response.body === "object");
  assert.equal((response.body as { code: string }).code, code);
}

export async function createCoreHarness(t: TestContext, options: CoreHarnessOptions = {}) {
  const productionApp = options.productionApp ?? false;
  const testServer = {
    ...testServerDefaults,
    host: testHost(options.testPostgresHost ?? process.env.CORE_TEST_POSTGRES_HOST ?? "127.0.0.1"),
    port: options.testPostgresPort ?? testPostgresPort(process.env.CORE_TEST_POSTGRES_PORT),
  };
  if (!Number.isInteger(testServer.port) || testServer.port < 1 || testServer.port > 65535) {
    throw new Error("Core test PostgreSQL port must be an integer between 1 and 65535");
  }
  const redisUrl = options.redisUrl === undefined ? "redis://127.0.0.1:1" : testServiceUrl(options.redisUrl, "redis");
  const rabbitUrl = options.rabbitUrl === undefined ? "amqp://127.0.0.1:1" : testServiceUrl(options.rabbitUrl, "rabbitmq");
  const closeHooks: (() => Promise<void>)[] = [];
  const previousEnv = new Map<string, string | undefined>();
  function setEnv(values: Record<string, string>) {
    for (const [key, value] of Object.entries(values)) {
      if (!previousEnv.has(key)) previousEnv.set(key, process.env[key]);
      process.env[key] = value;
    }
  }
  const database = `logistics_core_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ ...testServer, database: "postgres", max: 2 });
  let created = false;
  let db: Pool | undefined;
  let applicationPool: Pool | undefined;
  let server: ReturnType<ReturnType<typeof express>["listen"]> | undefined;
  t.after(async () => {
    try {
      const listener = server;
      const cleanup = await Promise.allSettled([
        listener?.listening ? new Promise<void>((done, reject) => {
          listener.close(error => error ? reject(error) : done());
          listener.closeAllConnections();
        }) : undefined,
      ]);
      cleanup.push(...await Promise.allSettled(closeHooks.map(close => Promise.resolve().then(close))));
      cleanup.push(...await Promise.allSettled([applicationPool?.end(), db?.end()]));
      try {
        // Only a database created by this harness in this invocation is removed.
        if (created) {
          assert.match(database, /^logistics_core_test_[a-f0-9]{32}$/);
          await admin.query(`DROP DATABASE "${database}"`);
        }
      } finally { await admin.end(); }
      const failures = cleanup.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Core test cleanup failed");
    } finally {
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  setEnv({ PGOPTIONS: "", PGSSLMODE: "disable" });
  try {
    const identity = await admin.query("SELECT current_user AS role, current_database() AS db");
    assert.equal(identity.rows[0].role, "gps_test");
    assert.equal(identity.rows[0].db, "postgres");
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
  } catch (error) {
    throw new Error(
      `BLOCKED: isolated PostgreSQL/PostGIS test server 127.0.0.1:${testServer.port} is unavailable ` +
      "or gps_test cannot create a disposable database. Start test/compose.core.yaml " +
      "or reuse the GPS test PostgreSQL. No application database was used.",
      { cause: error }
    );
  }

  const databasePool = new Pool({ ...testServer, database, max: 5, application_name: "core_test_assertions" });
  db = databasePool;
  await databasePool.query(await readFile(resolve(__dirname, "../../../../database/migrations/001_initial_schema.sql"), "utf8"));
  const gis = await databasePool.query("SELECT PostGIS_Version() AS version");
  assert.match(gis.rows[0].version, /^3\./);

  setEnv({
    NODE_ENV: "test", DB_HOST: testServer.host, DB_PORT: String(testServer.port),
    POSTGRES_USER: testServer.user, POSTGRES_PASSWORD: testServer.password,
    POSTGRES_DB: database, JWT_SECRET: testSecret, PGAPPNAME: "core_http_integration_api",
  });
  if (productionApp) {
    setEnv({
      GEOCODING_PROVIDER: "disabled",
      REDIS_URL: redisUrl,
      RABBITMQ_URL: rabbitUrl,
    });
    for (const modulePath of [
      "../../src/db", "../../src/server", "../../src/geocoding-runtime",
      "../../src/gps-broker", "../../src/tracking-cache", "../../src/tracking-updates",
    ]) {
      assert.equal(require.cache[require.resolve(modulePath)], undefined,
        `Production Core fixture must own the first import of ${modulePath}`);
    }
  }
  // The real pool captures the explicit fixture settings on import. Suppress its
  // dotenv loader and the production app's dotenv/config side-effect import.
  const dotenv = require("dotenv") as typeof import("dotenv");
  const loadEnv = t.mock.method(dotenv, "config", () => ({ parsed: {} }));
  let app: ReturnType<typeof express>;
  try {
    applicationPool = (require("../../src/db") as typeof import("../../src/db")).pool;
    if (productionApp) {
      const { host, port, user, database: poolDatabase } = applicationPool.options;
      assert.deepEqual({ host, port, user, database: poolDatabase }, {
        host: testServer.host, port: testServer.port, user: testServer.user, database,
      });
      closeHooks.push((require("../../src/gps-broker") as typeof import("../../src/gps-broker")).closeGpsPublisher);
      closeHooks.push((require("../../src/tracking-cache") as typeof import("../../src/tracking-cache")).closeTrackingCache);
      closeHooks.push((require("../../src/tracking-updates") as typeof import("../../src/tracking-updates")).closeTrackingUpdates);

      // Even with the provider disabled, server.ts owns a private geocoding auth pool.
      // Capture the real runtime's close function as soon as the app constructs it.
      const runtimePath = require.resolve("../../src/geocoding-runtime");
      const runtime = require(runtimePath) as typeof import("../../src/geocoding-runtime");
      const runtimeModule = require.cache[runtimePath]!;
      const previousHookCount = closeHooks.length;
      runtimeModule.exports = {
        ...runtime,
        createGeocodingRuntime(...args: Parameters<typeof runtime.createGeocodingRuntime>) {
          const resources = runtime.createGeocodingRuntime(...args);
          closeHooks.push(resources.close);
          return resources;
        },
      };
      try {
        app = (require("../../src/server") as typeof import("../../src/server")).app;
        assert.equal(closeHooks.length, previousHookCount + 1, "Production geocoding runtime was not captured");
      } finally {
        runtimeModule.exports = runtime;
      }
    } else {
      app = express();
      app.use(express.json());
      app.use((require("../../src/shipments") as typeof import("../../src/shipments")).shipmentsRouter);
      app.use((require("../../src/dispatch") as typeof import("../../src/dispatch")).dispatchRouter);
      app.use((require("../../src/status") as typeof import("../../src/status")).statusRouter);
      app.use((require("../../src/shipments-read") as typeof import("../../src/shipments-read")).shipmentsReadRouter);
      app.use((require("../../src/shipments-list") as typeof import("../../src/shipments-list")).shipmentsListRouter);
    }
  } finally {
    loadEnv.mock.restore();
  }
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;

  function sign(sub: string, claims: Record<string, unknown> = {}, expiresIn = 600, secret = testSecret) {
    return jwt.sign(claims, secret, { subject: sub, expiresIn, algorithm: "HS256" });
  }
  async function actor(role: Role, active = true, id: string = randomUUID()): Promise<Actor> {
    await databasePool.query(
      "INSERT INTO users(id,full_name,email,role,is_active) VALUES($1,'Core Test',$2,$3,$4)",
      [id, `${id}@core.test.invalid`, role, active]
    );
    return { id, role, token: sign(id) };
  }
  async function driver(availability = "AVAILABLE", id?: string): Promise<Driver> {
    const user = await actor("DRIVER", true, id);
    const result = await databasePool.query(
      "INSERT INTO drivers(user_id,availability_status) VALUES($1,$2) RETURNING id", [user.id, availability]
    );
    return { ...user, driverId: result.rows[0].id };
  }
  async function request<T = Shipment>(method: string, path: string, user: Actor | string | null,
    body?: unknown, key: string | null = randomUUID()): Promise<ApiResponse<T>> {
    const token = typeof user === "string" ? user : user?.token;
    const response = await fetch(base + path, {
      method, headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(key === null ? {} : { "Idempotency-Key": key }),
      },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    return { status: response.status, body: await response.json() as T };
  }
  async function createShipment(customer: Actor, overrides: Record<string, unknown> = {}, key?: string) {
    const result = await request("POST", "/api/v1/shipments", customer, shipmentBody(overrides), key);
    assert.equal(result.status, 201);
    return result.body;
  }
  async function assign(shipment: Shipment, candidate: Driver, dispatcher: Actor) {
    const result = await request("PATCH", `/api/v1/shipments/${shipment.id}/assignment`, dispatcher,
      { driverId: candidate.driverId, expectedVersion: shipment.version });
    assert.equal(result.status, 200);
    return result.body;
  }
  async function inTransit(customer: Actor, candidate: Driver, dispatcher: Actor) {
    let shipment = await assign(await createShipment(customer), candidate, dispatcher);
    for (const newStatus of ["PICKED_UP", "IN_TRANSIT"]) {
      const result = await request("PATCH", `/api/v1/shipments/${shipment.id}/status`, candidate,
        { newStatus, expectedVersion: shipment.version });
      assert.equal(result.status, 200);
      shipment = result.body;
    }
    return shipment;
  }
  async function counts() {
    return (await databasePool.query(`SELECT
      (SELECT count(*)::int FROM shipments) AS shipments,
      (SELECT count(*)::int FROM shipment_events) AS events,
      (SELECT count(*)::int FROM outbox_messages) AS outbox`)).rows[0];
  }
  async function state(id: string) {
    return (await databasePool.query(`SELECT to_jsonb(s) AS shipment,
      (SELECT to_jsonb(d) FROM drivers d WHERE d.id=s.driver_id) AS driver,
      (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.event_id),'[]')
       FROM shipment_events e WHERE e.shipment_id=s.id) AS events,
      (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id),'[]')
       FROM outbox_messages o WHERE o.shipment_id=s.id) AS outbox
      FROM shipments s WHERE s.id=$1`, [id])).rows[0];
  }
  async function assertEvent(key: string, shipment: Shipment, eventType: string, routing: string,
    from: string | null, to: string, data: Record<string, unknown>) {
    const rows = await databasePool.query(`SELECT e.*, o.payload AS envelope, o.routing_key, o.status AS outbox_status
      FROM shipment_events e LEFT JOIN outbox_messages o ON o.payload->>'eventId'=e.event_id::text
      WHERE e.idempotency_key=$1 AND e.shipment_id=$2`, [key, shipment.id]);
    assert.equal(rows.rowCount, 1);
    const row = rows.rows[0];
    assert.equal(row.event_type, eventType);
    assert.equal(row.from_status, from);
    assert.equal(row.to_status, to);
    assert.match(row.payload.requestHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(row.payload, { requestHash: row.payload.requestHash, ...data });
    assert.equal(row.routing_key, routing);
    assert.equal(row.outbox_status, "PENDING");
    assert.deepEqual(row.envelope, {
      eventId: row.event_id, eventType, schemaVersion: 1, shipmentId: shipment.id,
      shipmentVersion: shipment.version, occurredAt: row.occurred_at.toISOString(), data,
    });
  }
  async function failOutbox<T>(eventType: string, action: () => Promise<T>): Promise<T> {
    assert.ok(["SHIPMENT_CREATED", "DRIVER_ASSIGNED", "SHIPMENT_STATUS_CHANGED"].includes(eventType));
    // Real PostgreSQL failure after shipment/driver/history writes. This trigger
    // exists ONLY in the disposable test database, never in a migration.
    await databasePool.query(`CREATE FUNCTION core_test_fail_outbox() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'Injected Core integration outbox failure'; END $$`);
    try {
      await databasePool.query(`CREATE TRIGGER core_test_fail_outbox BEFORE INSERT ON outbox_messages
        FOR EACH ROW WHEN (NEW.event_type='${eventType}') EXECUTE FUNCTION core_test_fail_outbox()`);
      return await action();
    } finally {
      await databasePool.query("DROP TRIGGER IF EXISTS core_test_fail_outbox ON outbox_messages; DROP FUNCTION core_test_fail_outbox()");
    }
  }
  async function concurrent<T>(lockSql: string, values: unknown[], actions: (() => Promise<T>)[]): Promise<T[]> {
    const holder = await databasePool.connect();
    let pending: Promise<T>[] = [];
    try {
      await holder.query("BEGIN");
      await holder.query(lockSql, values);
      pending = actions.map(action => action());
      const deadline = Date.now() + 5000;
      for (;;) {
        const waiting = await databasePool.query(`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname=current_database() AND application_name='core_http_integration_api'
            AND wait_event_type='Lock'`);
        if (waiting.rows[0].n >= actions.length) break;
        assert.ok(Date.now() < deadline, "HTTP transactions did not overlap at the PostgreSQL lock barrier");
        await delay(25);
      }
      await holder.query("COMMIT");
      return await Promise.all(pending);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await Promise.allSettled(pending);
    }
  }
  return { app, base, server, db: databasePool, applicationPool, sign, actor, driver, request, createShipment, assign, inTransit,
    readSecret: () => testSecret,
    onClose(hook: () => Promise<void>) { closeHooks.push(hook); },
    counts, state, assertEvent, failOutbox, concurrent };
}
