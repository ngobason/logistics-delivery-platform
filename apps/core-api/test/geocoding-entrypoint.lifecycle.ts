import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import jwt from "jsonwebtoken";
import { Pool } from "pg";

const core = resolve(__dirname, "..");
const preload = join(__dirname, "helpers", "geocoding-entrypoint-preload.cjs");
const fixture = {
  host: "127.0.0.1", port: 55433, user: "gps_test", password: "gps_test_local", ssl: false,
  connectionTimeoutMillis: 2000, query_timeout: 12_000, statement_timeout: 10_000, max: 1,
};
const reverse = "/api/v1/geocode/reverse?lat=1&lon=2";
const shortWait = 5000;
const sensitiveSentinel = "synthetic-secret-shutdown-fault";
type ShutdownFault = "http-sync" | "core-reject" | "geocoding-late";
type Report = { event: string; detail?: unknown };
type Exit = { code: number | null; signal: NodeJS.Signals | null };
type Reply = { kind: "response"; status: number | undefined; body: string; cache: string | undefined }
  | { kind: "eof" | "reset" | "refused" | "transport-error" };

async function bounded<T>(operation: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function withCleanup<T>(run: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let failed = false;
  let primary: unknown;
  try {
    return await run();
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    try {
      await cleanup();
    } catch (error) {
      if (failed) throw new AggregateError([primary, error], "Operation and cleanup both failed", { cause: primary });
      throw error;
    }
  }
}

async function dropDisposableDatabase(admin: Pool, database: string) {
  // A child may exit before PostgreSQL has observed its TCP disconnect.
  // Wait only for this database and never terminate backend sessions.
  const deadline = performance.now() + 3000;
  do {
    const activity = await admin.query(
      "SELECT count(*)::int AS total FROM pg_stat_activity WHERE datname = $1", [database],
    );
    if (activity.rows[0].total === 0) {
      await admin.query(`DROP DATABASE "${database}"`);
      return;
    }
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error("Disposable database still has connections");
}

function launch(cwd: string, database: string, secret: string, mode: "import" | "disabled" | "mock", fault?: ShutdownFault) {
  const entry = join(cwd, "dist", "server.js");
  const importing = mode === "import";
  const env: NodeJS.ProcessEnv = {
    ENTRYPOINT_PROBE: "1", NODE_ENV: "test", PORT: "0",
    // The preload blocks attempts to reach any port other than the fixture.
    DB_HOST: fixture.host, DB_PORT: importing ? "1" : String(fixture.port),
    POSTGRES_USER: importing ? undefined : fixture.user,
    POSTGRES_PASSWORD: importing ? undefined : fixture.password,
    POSTGRES_DB: importing ? undefined : database, JWT_SECRET: importing ? undefined : secret,
    PGSSLMODE: "disable", PGAPPNAME: "geocoding_entrypoint_probe",
    ENTRYPOINT_SHUTDOWN_FAULT: fault,
  };
  for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP"] as const) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (mode === "mock") Object.assign(env, {
    GEOCODING_PROVIDER: "nominatim",
    GEOCODING_PROVIDER_URL: "https://geocoding.test.invalid/reverse",
    GEOCODING_ALLOWED_ORIGINS: "https://geocoding.test.invalid",
    GEOCODING_LANGUAGE: "en",
    GEOCODING_USER_AGENT: "CoreLifecycleProbe/1 (lifecycle@test.invalid)",
  });
  const execArgv = ["--unhandled-rejections=strict", "--require", preload];
  if (importing) execArgv.push("--eval", `require(${JSON.stringify(entry)})`);
  const child = fork(entry, [], { cwd, env, execArgv, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const changes = new EventEmitter();
  let result: Exit | undefined;
  let spawnFailure: Error | undefined;
  const exited = new Promise<Exit | Error>(resolveExit => {
    child.once("exit", (code, signal) => {
      result = { code, signal };
      resolveExit(result);
      changes.emit("change");
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return;
      spawnFailure = new Error(`Child failed to spawn (${error.code ?? "unknown"})`);
      resolveExit(spawnFailure);
      changes.emit("change");
    });
  });
  const disconnected = new Promise<void>(resolveDisconnect => child.once("disconnect", resolveDisconnect));
  const journal: Report[] = [];
  let streamsFinished = false;
  let incompleteLog = false;
  let fatal: "duplicate-pool-end" | "unexpected" | undefined;
  let sensitiveOutput = false;
  function observeStream(input: typeof child.stdout, onLine: (line: string) => void) {
    if (!input) return Promise.resolve();
    const lines = createInterface({ input });
    lines.on("line", onLine);
    // readline forwards input errors. finished() retains them for reporting.
    lines.on("error", () => {});
    return finished(input, { cleanup: true });
  }
  const stdoutDone = observeStream(child.stdout, line => {
    if (fault && line.includes(sensitiveSentinel)) sensitiveOutput = true;
    if (line.startsWith("[probe] ")) {
      journal.push(JSON.parse(line.slice("[probe] ".length)) as Report);
      changes.emit("change");
    }
  });
  const stderrDone = observeStream(child.stderr, line => {
    // Extract fixed markers without forwarding raw child errors.
    if (fault && line.includes(sensitiveSentinel)) sensitiveOutput = true;
    if (line.startsWith("Core shutdown cleanup failed:")) {
      const label = /^Core shutdown cleanup failed: ([a-z-]+)$/.exec(line)?.[1] ?? "unexpected";
      journal.push({ event: "cleanup-failure", detail: label });
      changes.emit("change");
    }
    if (line === "Geocoding cleanup is still pending after 10 seconds") incompleteLog = true;
    if (line === "[probe] fatal unhandledRejection duplicate-pool-end") fatal = "duplicate-pool-end";
    else if (line.startsWith("[probe] fatal")) fatal ??= "unexpected";
  });
  const drained = Promise.allSettled([stdoutDone, stderrDone]).then(streams => {
    streamsFinished = true;
    changes.emit("change");
    return streams;
  });

  async function waitForCompletion(): Promise<Exit> {
    const exit = await exited;
    if (exit instanceof Error) throw exit;
    const [streams] = await Promise.all([drained, disconnected]);
    const failedStreams = ["stdout", "stderr"].filter((_, i) => streams[i].status === "rejected");
    if (failedStreams.length) throw new Error(`Child output drain failed: ${failedStreams.join(", ")}`);
    return exit;
  }

  async function seen(event: string, detail?: unknown, ms = shortWait): Promise<Report> {
    let check: () => void = () => {};
    try {
      return await bounded(new Promise<Report>((resolveEvent, reject) => {
        check = () => {
          const found = journal.find(item => item.event === event && (detail === undefined || item.detail === detail));
          if (found) resolveEvent(found);
          else if (spawnFailure) reject(spawnFailure);
          // The exit event can precede trace lines still buffered in stdio.
          else if (result && streamsFinished) {
            reject(new Error(`Child exited before ${event} (code=${result.code}, signal=${result.signal}, fatal=${fatal ?? "none"})`));
          }
        };
        changes.on("change", check);
        check();
      }), ms, event);
    } finally {
      changes.off("change", check);
    }
  }

  function send(message: "SIGINT" | "SIGTERM" | "release") {
    assert.ok(child.connected, "Child IPC must still be connected");
    child.send(message, () => {});
  }

  function disconnect() {
    if (child.connected) child.disconnect();
  }
  function releaseIfConnected() {
    if (child.connected) send("release");
  }

  return {
    seen, send, disconnect, releaseIfConnected,
    reports: (event: string) => journal.filter(item => item.event === event).map(item => item.detail),
    orderOf: (event: string) => journal.findIndex(item => item.event === event),
    exit: () => bounded(waitForCompletion(), shortWait, "natural child exit and transport drain"),
    get incompleteLog() { return incompleteLog; },
    get fatal() { return fatal; },
    get sensitiveOutput() { return sensitiveOutput; },
    async dispose() {
      if (child.connected) {
        if (!result) releaseIfConnected();
        disconnect();
      }
      try {
        if (spawnFailure) {
          await bounded(drained, 2000, "failed spawn output drain");
          return;
        }
        await bounded(waitForCompletion(), 2000, "child disposal");
      } catch (error) {
        try {
          if (spawnFailure || result || child.exitCode !== null || child.signalCode !== null || !child.pid) throw error;
          const requested = child.kill("SIGKILL");
          await bounded(waitForCompletion(), 3000, "owned child termination");
          throw new Error(requested ? "Owned child required watchdog termination" : "Owned child exceeded its disposal deadline");
        } finally {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      }
    },
  };
}

function http(port: number, path: string, token?: string): Promise<Reply> {
  return new Promise(resolveReply => {
    let responseStarted = false;
    const req = request({
      host: "127.0.0.1", port, path, agent: false,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    }, res => {
      responseStarted = true;
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 8192) req.destroy(new Error("Unexpected response size"));
      });
      res.on("aborted", () => resolveReply({ kind: "eof" }));
      res.on("error", () => resolveReply({ kind: "reset" }));
      res.on("close", () => { if (!res.complete) resolveReply({ kind: "eof" }); });
      res.on("end", () => resolveReply({
        kind: "response", status: res.statusCode, body, cache: res.headers["cache-control"],
      }));
    });
    // A total request timer also covers a socket that never connects.
    const timer = setTimeout(() => req.destroy(new Error("HTTP probe timed out")), 6500);
    req.once("close", () => clearTimeout(timer));
    req.on("error", (error: NodeJS.ErrnoException) => resolveReply({
      kind: error.code === "ECONNREFUSED" ? "refused"
        : error.code === "ECONNRESET" ? (responseStarted ? "eof" : "reset") : "transport-error",
    }));
    req.end();
  });
}

function json(reply: Reply, status: number): unknown {
  assert.equal(reply.kind, "response");
  assert.equal(reply.status, status);
  // Avoid printing the raw response if parsing fails.
  try { return JSON.parse(reply.body); }
  catch { throw new Error("Expected a JSON response"); }
}

function errorResponse(reply: Reply, status: number, code: string, message: string) {
  const body = json(reply, status);
  assert.ok(reply.kind === "response");
  assert.equal(reply.cache, "private, no-store");
  assert.ok(typeof body === "object" && body !== null, "Expected JSON error envelope");
  assert.deepEqual(Object.keys(body).sort(), ["code", "message"]);
  assert.ok("code" in body && body.code === code, "Unexpected error code");
  assert.ok("message" in body && body.message === message, "Unexpected or unsanitized error message");
}

type Probe = ReturnType<typeof launch>;
function assertStartup(probe: Probe, mode: "import" | "disabled" | "mock", snapshot: Report) {
  const imported = mode === "import";
  assert.deepEqual(snapshot.detail, { routes: 1, signalHandlers: imported ? [0, 0] : [1, 1], isMain: !imported });
  assert.deepEqual(probe.reports("pool-created").sort(), ["core", "geocoding"]);
  assert.equal(probe.reports("runtime-created").length, 1);
  assert.equal(probe.reports("service-created").length, mode === "mock" ? 1 : 0);
  assert.equal(probe.reports("adapter-created").length, mode === "mock" ? 1 : 0);
  assert.equal(probe.reports("listen-call").length, imported ? 0 : 1);
  assert.equal(probe.reports("db-socket").length, 0, "Unexpected database startup connection");
  assert.equal(probe.reports("upstream-start").length, 0);
  assert.equal(probe.reports("blocked-egress").length, 0);
}

function cleanupCounts(probe: Probe) {
  return {
    runtime: probe.reports("runtime-close").length,
    service: probe.reports("service-close").length,
    geocodingPool: probe.reports("pool-end").filter(label => label === "geocoding").length,
    corePool: probe.reports("pool-end").filter(label => label === "core").length,
    other: probe.reports("other-close"),
  };
}
const otherCleanup = ["gps", "tracking-cache", "tracking-updates"];

async function listenPort(probe: Probe, mode: "disabled" | "mock") {
  assertStartup(probe, mode, await probe.seen("entrypoint"));
  const { detail: port } = await probe.seen("listening");
  assert.ok(typeof port === "number" && port > 0);
  return port;
}

async function finish(probe: Probe) {
  probe.disconnect();
  assert.deepEqual(await probe.exit(), { code: 0, signal: null });
  assert.equal(probe.fatal, undefined);
  assert.deepEqual(probe.reports("blocked-egress"), []);
}

async function withScratch(run: (cwd: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "logistics-entrypoint-"));
  const cwd = join(root, "apps", "core-api");
  await withCleanup(async () => {
    await mkdir(cwd, { recursive: true });
    // Preserve db.ts's layout in a tree without the repository .env.
    await cp(join(core, "dist"), join(cwd, "dist"), {
      recursive: true, filter: source => !source.split(/[\\/]/).at(-1)?.startsWith("."),
    });
    await symlink(join(core, "node_modules"), join(cwd, "node_modules"), "junction");
    await run(cwd);
  }, () => rm(root, { recursive: true, force: true }));
}

test("import constructs objects without listeners, signal handlers or connections", async () => {
  await withScratch(async cwd => {
    const probe = launch(cwd, "", "", "import");
    await withCleanup(async () => {
      assertStartup(probe, "import", await probe.seen("entrypoint"));
      await finish(probe);
      assert.deepEqual(probe.reports("db-socket"), []);
      assert.deepEqual(probe.reports("listen-call"), []);
      assert.deepEqual(probe.reports("upstream-start"), []);
    }, () => probe.dispose());
  });
});

type Fixture = { cwd: string; database: string; secret: string; token: string; adminToken: string };

async function prepareDatabase(admin: Pool, database: string, secret: string, markCreated: () => void) {
  try {
    const identity = await admin.query(`
      SELECT current_user AS role, current_database() AS db, inet_server_port() AS port,
             EXISTS(SELECT 1 FROM pg_available_extensions WHERE name = 'postgis') AS postgis,
             (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS fixture_role
    `);
    assert.deepEqual(identity.rows[0], {
      role: "gps_test", db: "postgres", port: 5432, postgis: true, fixture_role: true,
    }, "Isolated PostgreSQL/PostGIS fixture identity mismatch");
    assert.match(database, /^logistics_core_test_[a-f0-9]{32}$/);
    await admin.query(`CREATE DATABASE "${database}"`);
    markCreated();
    const customer = randomUUID();
    const administrator = randomUUID();
    const db = new Pool({ ...fixture, database });
    await withCleanup(async () => {
      const owned = await db.query(`
        SELECT current_database() AS db, current_user AS role,
               pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = current_database()
      `);
      assert.deepEqual(owned.rows[0], { db: database, role: "gps_test", owner: "gps_test" });
      await db.query(await readFile(join(core, "../../database/migrations/001_initial_schema.sql"), "utf8"));
      await db.query(`
        INSERT INTO users(id,full_name,email,role,is_active)
        VALUES ($1,'Lifecycle Customer',$2,'CUSTOMER',true), ($3,'Lifecycle Admin',$4,'ADMIN',true)
      `, [customer, `${customer}@test.invalid`, administrator, `${administrator}@test.invalid`]);
    }, () => db.end());
    const token = jwt.sign({}, secret, { subject: customer, algorithm: "HS256", expiresIn: 300 });
    const adminToken = jwt.sign({ role: "CUSTOMER" }, secret,
      { subject: administrator, algorithm: "HS256", expiresIn: 300 });
    return { token, adminToken };
  } catch (error) {
    if (error instanceof assert.AssertionError || error instanceof AggregateError) throw error;
    throw new Error("Entrypoint fixture setup failed. Check the isolated PostgreSQL test service.");
  }
}

function testWithDatabase(name: string, run: (t: TestContext, fixture: Fixture) => Promise<void>) {
  test(name, async t => {
    await withScratch(async cwd => {
      // Prevent pg environment fallbacks in the parent. The child uses an allowlist.
      for (const name of Object.keys(process.env)) {
        if (/^PG/i.test(name)) delete process.env[name];
      }
      const database = `logistics_core_test_${randomUUID().replaceAll("-", "")}`;
      const secret = randomBytes(32).toString("hex");
      const admin = new Pool({ ...fixture, database: "postgres" });
      let created = false;
      await withCleanup(async () => {
        const actors = await prepareDatabase(admin, database, secret, () => { created = true; });
        await run(t, { cwd, database, secret, ...actors });
      }, async () => {
        await withCleanup(async () => {
          if (!created) return;
          try { await dropDisposableDatabase(admin, database); }
          catch { throw new Error("Unable to safely drop the disposable lifecycle database"); }
        }, () => admin.end());
      });
    });
  });
}

testWithDatabase("real entry point serves health and authenticated disabled-provider responses", async (_t, { cwd, database, secret, token, adminToken }) => {
  const probe = launch(cwd, database, secret, "disabled");
  await withCleanup(async () => {
    const port = await listenPort(probe, "disabled");
    for (const path of ["/health", "/api/v1/health"]) {
      assert.deepEqual(json(await http(port, path), 200), { status: "ok", service: "core-api" });
    }
    assert.deepEqual(json(await http(port, "/health/db"), 200), { status: "ok", service: "postgres", database });
    errorResponse(await http(port, reverse), 401, "UNAUTHORIZED", "Authentication required");
    errorResponse(await http(port, reverse, "invalid.jwt.value"), 401, "UNAUTHORIZED", "Authentication required");
    errorResponse(await http(port, reverse, adminToken), 403, "FORBIDDEN", "Insufficient permissions");
    errorResponse(await http(port, "/api/v1/geocode/reverse?lat=1", token),
      400, "INVALID_REQUEST", "Invalid lat or lon parameters");
    errorResponse(await http(port, reverse, token), 503, "GEOCODE_UNAVAILABLE", "Geocoding is unavailable");
    assert.deepEqual(probe.reports("upstream-start"), []);
    probe.send("SIGINT");
    await probe.seen("signal-returned", "SIGINT");
    await probe.seen("observation", "complete");
    await finish(probe);
    assert.deepEqual(cleanupCounts(probe), {
      runtime: 1, service: 0, geocodingPool: 1, corePool: 1, other: otherCleanup,
    });
  }, () => probe.dispose());
});

for (const overdue of [false, true]) {
  testWithDatabase(overdue ? "10-second observation ends before actual settlement" : "shutdown with controlled late upstream success", async (t, { cwd, database, secret, token }) => {
    const probe = launch(cwd, database, secret, "mock");
    await withCleanup(async () => {
      const port = await listenPort(probe, "mock");
      const active = http(port, reverse, token);
      await probe.seen("upstream-start");
      const signal = overdue ? "SIGTERM" : "SIGINT";
      probe.send(signal);
      await probe.seen("signal-returned", signal);
      await probe.seen("upstream-abort", "shutdown");
      await probe.seen("pool-end", "geocoding");
      await probe.seen("service-close");
      const reply = await active;
      t.diagnostic(`Client shutdown outcome: ${reply.kind === "response" ? `HTTP ${reply.status}` : reply.kind}`);
      if (reply.kind === "response") {
        errorResponse(reply, 503, "GEOCODE_UNAVAILABLE", "Geocoding is unavailable");
      } else {
        assert.ok(reply.kind === "eof" || reply.kind === "reset", "Expected a complete 503, EOF or reset");
      }
      assert.equal((await http(port, reverse, token)).kind, "refused");
      const writesBeforeSettlement = probe.reports("reverse-end");
      assert.ok(writesBeforeSettlement.length <= 1);
      assert.ok(writesBeforeSettlement.every(status => status === 503));

      if (overdue) await probe.seen("observation", "incomplete", 13_000);
      assert.deepEqual(probe.reports("observation"), overdue ? ["incomplete"] : []);
      assert.deepEqual(probe.reports("service-close-result"), []);
      assert.deepEqual(probe.reports("upstream-fetch-settle"), []);
      assert.deepEqual(probe.reports("adapter-result"), []);
      probe.send("release");
      await probe.seen("upstream-body-cancel");
      await probe.seen("adapter-result", "rejected");
      await probe.seen("service-close-result", "settled");
      assert.ok(probe.orderOf("adapter-result") < probe.orderOf("service-close-result"));
      if (!overdue) await probe.seen("observation", "complete");
      await finish(probe);
      assert.equal(probe.incompleteLog, overdue);
      assert.deepEqual(probe.reports("observation"), [overdue ? "incomplete" : "complete"]);
      assert.deepEqual(probe.reports("reverse-end"), writesBeforeSettlement);
      assert.equal(probe.reports("upstream-start").length, 1);
      assert.deepEqual(probe.reports("cache-write"), []);
      assert.deepEqual(cleanupCounts(probe), {
        runtime: 1, service: 1, geocodingPool: 1, corePool: 1, other: otherCleanup,
      });
    }, () => probe.dispose());
  });
}

testWithDatabase("repeated simulated signals detect duplicate Core cleanup and fatal rejections", async (t, { cwd, database, secret, token }) => {
  const probe = launch(cwd, database, secret, "mock");
  await withCleanup(async () => {
    const port = await listenPort(probe, "mock");
    const active = http(port, reverse, token);
    await probe.seen("upstream-start");
    probe.send("SIGINT");
    await probe.seen("signal-returned", "SIGINT");
    await probe.seen("pool-end", "geocoding");
    await probe.seen("service-close");
    probe.send("SIGTERM");
    await probe.seen("signal-returned", "SIGTERM");
    await active;
    // Let a healthy child finish. The strict-rejection process may
    // already have closed, in which case the trace still has its counts.
    probe.releaseIfConnected();
    probe.disconnect();
    const exit = await probe.exit();
    const actual = { ...cleanupCounts(probe), fatal: probe.fatal ?? null, exit };
    t.diagnostic(`Repeated-signal outcome: ${JSON.stringify(actual)}`);
    assert.deepEqual(actual, {
      runtime: 1, service: 1, geocodingPool: 1, corePool: 1, other: otherCleanup,
      fatal: null, exit: { code: 0, signal: null },
    });
    assert.deepEqual(probe.reports("observation"), ["complete"]);
    assert.deepEqual(probe.reports("blocked-egress"), []);
  }, () => probe.dispose());
});

const settledResources = ["core-pool", "geocoding-pool", "http-server", ...otherCleanup];

async function assertHandledShutdownFailure(probe: Probe, resource: string, serviceCount: number) {
  probe.disconnect();
  assert.deepEqual(await probe.exit(), { code: 1, signal: null });
  assert.equal(probe.fatal, undefined);
  assert.equal(probe.sensitiveOutput, false, "Shutdown diagnostics exposed the injected sentinel");
  assert.deepEqual(probe.reports("cleanup-failure"), [resource]);
  assert.deepEqual(probe.reports("blocked-egress"), []);
  assert.deepEqual(cleanupCounts(probe), {
    runtime: 1, service: serviceCount, geocodingPool: 1, corePool: 1, other: otherCleanup,
  });
  assert.equal(probe.reports("http-close").length, 1);
  assert.equal(probe.reports("http-connections-close").length, 1);
  assert.ok(probe.orderOf("runtime-close") < probe.orderOf("http-close"));
  assert.ok(probe.orderOf("http-close") < probe.orderOf("http-connections-close"));
  assert.deepEqual(probe.reports("cleanup-settled").sort(), settledResources.slice().sort());
}

for (const { name, fault, resource } of [
  { name: "synchronous HTTP cleanup exception", fault: "http-sync", resource: "http-connections" },
  { name: "asynchronous Core pool rejection", fault: "core-reject", resource: "core-pool" },
] as const) {
  testWithDatabase(`shutdown failure: ${name}`, async (_t, { cwd, database, secret, token }) => {
    const probe = launch(cwd, database, secret, "mock", fault);
    await withCleanup(async () => {
      const port = await listenPort(probe, "mock");
      assert.deepEqual(json(await http(port, "/health/db"), 200), { status: "ok", service: "postgres", database });
      const active = http(port, reverse, token);
      await probe.seen("upstream-start");
      probe.send("SIGINT");
      await probe.seen("signal-returned", "SIGINT");
      await probe.seen("upstream-abort", "shutdown");
      await probe.seen("fault-injected", fault);
      // A separate cleanup failure must be reported while the real Service
      // still owns the unsettled adapter operation.
      await probe.seen("cleanup-failure", resource);
      assert.deepEqual(probe.reports("adapter-result"), []);
      assert.deepEqual(probe.reports("observation"), []);
      const reply = await active;
      if (reply.kind === "response") errorResponse(reply, 503, "GEOCODE_UNAVAILABLE", "Geocoding is unavailable");
      else assert.ok(reply.kind === "eof" || reply.kind === "reset");
      probe.send("release");
      await probe.seen("observation", "complete");
      await assertHandledShutdownFailure(probe, resource, 1);
      assert.deepEqual(probe.reports("fault-injected"), [fault]);
      assert.deepEqual(probe.reports("observation"), ["complete"]);
      assert.equal(probe.incompleteLog, false);
    }, () => probe.dispose());
  });
}

testWithDatabase("shutdown failure: late Geocoding cleanup rejection", async (_t, { cwd, database, secret, token }) => {
  const probe = launch(cwd, database, secret, "mock", "geocoding-late");
  await withCleanup(async () => {
    const port = await listenPort(probe, "mock");
    assert.deepEqual(json(await http(port, "/health/db"), 200), { status: "ok", service: "postgres", database });
    const active = http(port, reverse, token);
    await probe.seen("upstream-start");
    probe.send("SIGTERM");
    await probe.seen("signal-returned", "SIGTERM");
    await probe.seen("upstream-abort", "shutdown");
    await probe.seen("late-cleanup-barrier");
    await probe.seen("observation", "incomplete", 13_000);
    assert.deepEqual(probe.reports("observer-shared-cleanup"), [true]);
    assert.deepEqual(probe.reports("observation"), ["incomplete"]);
    assert.deepEqual(probe.reports("fault-injected"), []);
    assert.deepEqual(probe.reports("service-close-result"), []);
    assert.deepEqual(probe.reports("adapter-result"), []);
    assert.deepEqual(probe.reports("cleanup-settled").sort(), settledResources.slice().sort());
    await active;
    probe.send("release");
    await probe.seen("upstream-body-cancel");
    await probe.seen("adapter-result", "rejected");
    await probe.seen("service-close-result", "settled");
    await assertHandledShutdownFailure(probe, "geocoding-runtime", 1);
    assert.deepEqual(probe.reports("exit-code-before-late-rejection"), [null]);
    assert.deepEqual(probe.reports("fault-injected"), ["geocoding-late"]);
    assert.ok(probe.orderOf("observation") < probe.orderOf("fault-injected"));
    assert.deepEqual(probe.reports("observation"), ["incomplete"]);
    assert.equal(probe.incompleteLog, true);
    assert.deepEqual(probe.reports("cache-write"), []);
  }, () => probe.dispose());
});
