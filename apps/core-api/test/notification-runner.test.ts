import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { ConfirmChannel } from "amqplib";
import type { Pool } from "pg";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { NotificationRunner, TopologyBroker, readRunnerConfig, assembleRunner, attachRunnerSignals, localResources, runNotificationCli, type RunnerResources } from "../src/notification-runner";

const env = () => ({ NODE_ENV: "test", NOTIFICATION_RUNNER_ENABLED: "true",
  NOTIFICATION_STORE_HMAC_KEY_B64: Buffer.alloc(32, 11).toString("base64"),
  NOTIFICATION_HANDOFF_HMAC_KEY_B64: Buffer.alloc(32, 12).toString("base64"),
  DB_HOST: "database.test.invalid", DB_PORT: "55433", POSTGRES_USER: "runner_test",
  POSTGRES_PASSWORD: "test-only", POSTGRES_DB: "runner_test",
  RABBITMQ_URL: "amqp://runner_test:test-only@broker.test.invalid/runner_test" });
const config = () => ({ ...readRunnerConfig(env()), startupMs: 80, shutdownMs: 30 });
function fixture() {
  const calls: string[] = [];
  const consumers = ["business", "retry"].map(name => ({ state: "STOPPED",
    async start() { calls.push(name + ":start"); this.state = "RUNNING"; },
    async stop() { calls.push(name + ":stop"); await delay(1); this.state = "STOPPED"; calls.push(name + ":drained"); } }));
  const resources: RunnerResources = { consumers,
    async checkSchema() { calls.push("schema/topology"); },
    publisher: { start() { calls.push("publisher:start"); }, async stop() { calls.push("publisher:stop"); } },
    async closeBrokers() { calls.push("brokers:close"); }, async closePool() { calls.push("pool:close"); } };
  return { calls, resources, consumers };
}

test("import has no DB/Outbox pool or worker side effect", () => {
  assert.equal(require.cache[require.resolve("../src/db")], undefined);
  assert.equal(require.cache[require.resolve("../src/outbox-publisher")], undefined);
});
test("strict opt-in and environment guard", () => {
  for (const overrides of [{ NOTIFICATION_RUNNER_ENABLED: "false" }, { NOTIFICATION_RUNNER_ENABLED: "TRUE" },
    { NODE_ENV: "production" }, { NODE_ENV: "local" }, { NODE_ENV: "" }]) {
    assert.throws(() => readRunnerConfig({ ...env(), ...overrides }), /RUNNER_NOT_ENABLED/);
  }
  assert.equal(readRunnerConfig({ ...env(), NODE_ENV: "development" }).environment, "development");
});
test("two canonical Base64 HMAC keys require at least 32 decoded bytes, with sanitized errors", () => {
  for (const name of ["NOTIFICATION_STORE_HMAC_KEY_B64", "NOTIFICATION_HANDOFF_HMAC_KEY_B64"]) {
    for (const value of ["", "private-invalid-value", Buffer.alloc(31).toString("base64"), env()[name as keyof ReturnType<typeof env>].trim() + "\n",
      Buffer.alloc(32).toString("base64").replace(/=$/, "")]) {
      assert.throws(() => readRunnerConfig({ ...env(), [name]: value }), { message: "INVALID_HMAC_CONFIGURATION" });
    }
  }
  assert.equal(readRunnerConfig(env()).storeKey.length, 32);
  const nonCanonical = Buffer.alloc(32).toString("base64").slice(0, -2) + "B=";
  assert.throws(() => readRunnerConfig({ ...env(), NOTIFICATION_STORE_HMAC_KEY_B64: nonCanonical }));
});
test("numeric configuration is validated", () => {
  for (const [name, value] of [["NOTIFICATION_PREFETCH", "0"], ["NOTIFICATION_RECONNECT_MS", "99"],
    ["NOTIFICATION_STARTUP_TIMEOUT_MS", "NaN"], ["NOTIFICATION_SHUTDOWN_TIMEOUT_MS", "1.2"],
    ["NOTIFICATION_PREFETCH", "999999999999999999"]]) {
    assert.throws(() => readRunnerConfig({ ...env(), [name]: value }), /INVALID_RUNNER_CONFIGURATION/);
  }
});
test("startup checks schema/topology, starts publisher and BOTH consumers; shutdown drains before closing resources", async () => {
  const f = fixture(), runner = new NotificationRunner(config(), () => f.resources);
  await runner.start();
  assert.deepEqual(f.calls, ["schema/topology", "publisher:start", "business:start", "retry:start"]);
  const stopped = runner.stop(); assert.equal(runner.stop(), stopped); await stopped;
  assert.ok(f.calls.indexOf("publisher:stop") > f.calls.indexOf("business:drained"));
  assert.ok(f.calls.indexOf("publisher:stop") > f.calls.indexOf("retry:drained"));
  assert.deepEqual(f.calls.slice(-3), ["publisher:stop", "brokers:close", "pool:close"]);
});
test("start return is not readiness: wait for actual RUNNING", async () => {
  const f = fixture();
  f.consumers[1].start = async () => { f.consumers[1].state = "RECONNECTING"; };
  const runner = new NotificationRunner(config(), () => f.resources);
  let ready = false; const start = runner.start().then(() => { ready = true; });
  await delay(10); assert.equal(ready, false);
  f.consumers[1].state = "RUNNING"; await start; await runner.stop();
});
test("startup timeout cleans partial initialization without leaking raw errors", async () => {
  const f = fixture(); f.consumers[1].start = async () => { f.consumers[1].state = "RECONNECTING"; };
  const runner = new NotificationRunner(config(), () => f.resources);
  await assert.rejects(runner.start(), { message: "RUNNER_STARTUP_FAILED" });
  assert.ok(f.calls.includes("business:drained")); assert.equal(f.calls.at(-1), "pool:close");
});
test("schema/consumer initialization failures clean up all owned resources", async () => {
  for (const schema of [true, false]) {
    const f = fixture();
    if (schema) f.resources.checkSchema = async () => { throw new Error("private DB detail"); };
    else f.consumers[1].start = async () => { throw new Error("private Rabbit URL"); };
    const runner = new NotificationRunner(config(), () => f.resources);
    await assert.rejects(runner.start(), { message: "RUNNER_STARTUP_FAILED" });
    assert.equal(f.calls.at(-1), "pool:close");
    if (schema) assert.ok(!f.calls.includes("publisher:start"));
  }
});
test("incomplete drain rejects shutdown but still attempts publisher/broker/pool cleanup", async () => {
  const f = fixture(); f.consumers[0].stop = () => new Promise(() => undefined);
  const runner = new NotificationRunner(config(), () => f.resources); await runner.start();
  await assert.rejects(runner.stop(), { message: "RUNNER_SHUTDOWN_INCOMPLETE" });
  assert.deepEqual(f.calls.slice(-3), ["publisher:stop", "brokers:close", "pool:close"]);
});
test("shutdown error does not skip later cleanup; repeated shutdown shares failure", async () => {
  const f = fixture(); f.resources.publisher.stop = async () => { throw new Error("private"); };
  const runner = new NotificationRunner(config(), () => f.resources); await runner.start();
  await assert.rejects(runner.stop(), /RUNNER_SHUTDOWN_INCOMPLETE/);
  await assert.rejects(runner.stop(), /RUNNER_SHUTDOWN_INCOMPLETE/);
  assert.equal(f.calls.filter(x => x === "pool:close").length, 1);
});
test("stop during startup cannot start consumers later", async () => {
  const f = fixture(); let release!: () => void;
  f.resources.checkSchema = () => new Promise<void>(resolve => { release = resolve; });
  const runner = new NotificationRunner(config(), () => f.resources);
  const rejected = assert.rejects(runner.start(), /RUNNER_STARTUP_FAILED/);
  await runner.stop(); release(); await rejected;
  assert.ok(!f.calls.includes("publisher:start"));
});
test("channel factory is single-flight and awaits topology; reconnect uses a fresh broker", async () => {
  let connects = 0, asserts = 0, closes = 0;
  let ch = new EventEmitter() as ConfirmChannel;
  const broker = new TopologyBroker(() => ({ async connect() { connects++; await delay(2); return ch; }, async close() { closes++; } }),
    async () => { asserts++; await delay(2); });
  const [a, b] = await Promise.all([broker.connect(), broker.connect()]);
  assert.equal(a, b); assert.equal(connects, 1); assert.equal(asserts, 1);
  ch.emit("close"); ch = new EventEmitter() as ConfirmChannel;
  await broker.connect(); assert.equal(connects, 2); assert.equal(asserts, 2);
  await broker.close(); assert.ok(closes >= 2); await assert.rejects(broker.connect());
});
test("factory/topology failure can recover and late connect after close is disposed", async () => {
  let attempts = 0, closes = 0;
  const broker = new TopologyBroker(() => {
    if (++attempts === 1) throw new Error("private");
    return { async connect() { return new EventEmitter() as ConfirmChannel; }, async close() { closes++; } };
  }, async () => undefined);
  await assert.rejects(broker.connect(), /RUNNER_BROKER_UNAVAILABLE/); await broker.connect(); await broker.close();
  let release!: (ch: ConfirmChannel) => void;
  const late = new TopologyBroker(() => ({ connect: () => new Promise(resolve => { release = resolve; }), async close() { closes++; } }), async () => undefined);
  const p = assert.rejects(late.connect()); await delay(1);
  let closed = false; const closing = late.close().then(() => { closed = true; });
  await delay(2); assert.equal(closed, false);
  release(new EventEmitter() as ConfirmChannel); await p; await closing;
  assert.equal(closes, 2);
});

test("RabbitMQ URL requires valid AMQP protocol, explicit host and credentials", () => {
  for (const value of ["", "not a url", "http://user:pass@host/", "amqp:///", "amqp://host/",
    "amqp://user@host/", "amqp://user:pass@host:0/", "amqp://user:pass@host:65536/",
    "amqp://user:pass@host/a/b", "amqp://user:pass@host/%ZZ", "amqp://user:pass@host/#fragment",
    " amqp://user:pass@host/"]) {
    assert.throws(() => readRunnerConfig({ ...env(), RABBITMQ_URL: value }), { message: "INVALID_RUNNER_BROKER_CONFIGURATION" });
  }
  for (const value of ["amqp://user:pass@explicit-host/", "amqps://user:pass@explicit-host/%2F",
    "amqp://user:pass@[::1]:5672/test", "amqp://user:pass@explicit-host"]) {
    assert.equal(readRunnerConfig({ ...env(), RABBITMQ_URL: value }).rabbitUrl, value);
  }
});
test("component RabbitMQ mode requires all fields and explicit vhost, without guest/localhost defaults", () => {
  const input: NodeJS.ProcessEnv = { ...env(), RABBITMQ_URL: undefined, RABBITMQ_HOST: "broker.test.invalid", RABBITMQ_PORT: "5673",
    RABBITMQ_USER: "test user", RABBITMQ_PASSWORD: "test:@/only", RABBITMQ_VHOST: "test/vhost" };
  for (const name of ["RABBITMQ_HOST", "RABBITMQ_PORT", "RABBITMQ_USER", "RABBITMQ_PASSWORD", "RABBITMQ_VHOST"]) {
    assert.throws(() => readRunnerConfig({ ...input, [name]: undefined }), { message: "INVALID_RUNNER_BROKER_CONFIGURATION" });
  }
  for (const port of ["0", "65536", "NaN", "5672.5"]) assert.throws(() => readRunnerConfig({ ...input, RABBITMQ_PORT: port }));
  const url = new URL(readRunnerConfig(input).rabbitUrl);
  assert.equal(url.hostname, "broker.test.invalid"); assert.equal(url.port, "5673");
  assert.equal(decodeURIComponent(url.username), input.RABBITMQ_USER);
  assert.equal(decodeURIComponent(url.password), input.RABBITMQ_PASSWORD);
  assert.equal(decodeURIComponent(url.pathname.slice(1)), input.RABBITMQ_VHOST);
  assert.equal(new URL(readRunnerConfig({ ...input, RABBITMQ_VHOST: "/" }).rabbitUrl).pathname, "/");
});
test("DB connection settings fail before resources are created", async () => {
  for (const name of ["DB_HOST", "DB_PORT", "POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"]) {
    assert.throws(() => readRunnerConfig({ ...env(), [name]: undefined }), /INVALID_RUNNER_DATABASE_CONFIGURATION/);
  }
  let constructed = false;
  await assert.rejects(runNotificationCli({ ...env(), RABBITMQ_URL: "invalid-private-url" }, () => {
    constructed = true; return fixture().resources;
  }), { message: "INVALID_RUNNER_BROKER_CONFIGURATION" });
  assert.equal(constructed, false);
});
test("CLI and runtime factories consume the same validated snapshot, not ambient process.env", async () => {
  const input = env(), f = fixture(); let captured: ReturnType<typeof readRunnerConfig> | undefined;
  await runNotificationCli(input, cfg => { captured = cfg; return f.resources; });
  assert.equal(captured!.database.host, input.DB_HOST); assert.equal(captured!.rabbitUrl, input.RABBITMQ_URL);
  input.DB_HOST = "changed.test.invalid"; input.RABBITMQ_URL = "invalid";
  let dbHost: string | undefined, brokerUrl: string | undefined;
  const runtime = localResources(captured!, {
    pool: settings => { dbHost = settings.host; return { async query() { return { rows: [] }; }, async end() {} } as unknown as Pool; },
    broker: url => { brokerUrl = url; return { async connect() { throw new Error("mock-only"); }, async close() {} }; },
  });
  await assert.rejects(runtime.checkSchema()); await runtime.closeBrokers(); await runtime.closePool();
  assert.equal(dbHost, "database.test.invalid");
  assert.equal(brokerUrl, "amqp://runner_test:test-only@broker.test.invalid/runner_test");
  process.emit("SIGTERM"); await delay(15); assert.equal(f.calls.at(-1), "pool:close");
});
test("concurrent close waits for delayed connect AND late resource disposal", async () => {
  let connected!: (ch: ConfirmChannel) => void, disposed!: () => void;
  let closeCalls = 0, closed = false;
  const b = new TopologyBroker(() => ({ connect: () => new Promise(resolve => { connected = resolve; }),
    close: () => { closeCalls++; return new Promise<void>(resolve => { disposed = resolve; }); } }), async () => undefined);
  const failed = assert.rejects(b.connect()); await delay(1);
  const a = b.close(); assert.equal(b.close(), a); void a.then(() => { closed = true; });
  await delay(2); assert.equal(closed, false);
  connected(new EventEmitter() as ConfirmChannel); await delay(2); assert.equal(closed, false);
  assert.equal(closeCalls, 1); disposed(); await failed; await a; assert.equal(closed, true);
});
test("close waits for failed connect cleanup and surfaces cleanup errors", async () => {
  for (const failClose of [false, true]) {
    let rejectConnect!: (e: Error) => void;
    const b = new TopologyBroker(() => ({ connect: () => new Promise((_, reject) => { rejectConnect = reject; }),
      async close() { if (failClose) throw new Error("private cleanup"); } }), async () => undefined);
    const failed = assert.rejects(b.connect(), /RUNNER_BROKER_UNAVAILABLE/); await delay(1);
    const closing = b.close();
    const result = failClose ? assert.rejects(closing, { message: "RUNNER_BROKER_CLOSE_FAILED" }) : closing;
    rejectConnect(new Error("private URL")); await failed; await result;
  }
});
test("a stuck opening connection makes runner shutdown incomplete, not successful", async () => {
  let resolveConnect!: (ch: ConfirmChannel) => void;
  const b = new TopologyBroker(() => ({ connect: () => new Promise(resolve => { resolveConnect = resolve; }), async close() {} }), async () => undefined);
  const f = fixture(); f.resources.checkSchema = async () => { await b.connect(); };
  f.resources.closeBrokers = () => b.close();
  const runner = new NotificationRunner(config(), () => f.resources);
  const starting = assert.rejects(runner.start()); await delay(2);
  await assert.rejects(runner.stop(), { message: "RUNNER_SHUTDOWN_INCOMPLETE" });
  resolveConnect(new EventEmitter() as ConfirmChannel); await starting; await b.close();
});

test("SIGINT/SIGTERM and repeated signals share shutdown and detach listeners", async () => {
  for (const broken of [false, true]) {
    const signals = new EventEmitter(); let calls = 0, failures = 0;
    attachRunnerSignals({ async stop() { calls++; await delay(5); if (broken) throw new Error("private"); } },
      signals as unknown as NodeJS.Process, () => { failures++; });
    signals.emit("SIGINT"); signals.emit("SIGINT"); signals.emit("SIGTERM");
    await delay(15);
    assert.equal(calls, 1); assert.equal(failures, Number(broken));
    assert.equal(signals.listenerCount("SIGINT"), 0); assert.equal(signals.listenerCount("SIGTERM"), 0);
  }
});
test("real assembly uses both queue consumers, asserts topology before consume, and never writes schema", async () => {
  const log: string[] = [];
  const pool = { async query(sql: string) { log.push(sql); return { rows: [] }; },
    async connect() { return { async query() { return { rows: [] }; }, release() {} }; },
    async end() { log.push("pool:end"); } } as unknown as Pool;
  const resources = assembleRunner(config(), pool, () => {
    const c = new EventEmitter() as ConfirmChannel;
    c.assertExchange = async name => { log.push("exchange:" + name); return { exchange: name }; };
    c.assertQueue = async (name = "notification-test-queue") => { log.push("queue:" + name); return { queue: name, messageCount: 0, consumerCount: 0 }; };
    c.bindQueue = async () => ({});
    c.prefetch = async () => ({});
    c.consume = async name => { assert.ok(log.includes("queue:logistics.notifications.ready")); log.push("consume:" + name); return { consumerTag: name }; };
    c.cancel = async tag => ({ consumerTag: tag });
    return { async connect() { return c; }, async close() { c.emit("close"); } };
  });
  const runner = new NotificationRunner(config(), () => resources);
  await runner.start(); await runner.stop();
  assert.deepEqual(log.filter(x => x.startsWith("consume:")), ["consume:logistics.notifications", "consume:logistics.notifications.ready"]);
  assert.ok(log.filter(x => x.startsWith("SELECT")).every(x => x.endsWith("LIMIT 0")));
  assert.equal(log.at(-1), "pool:end");
});
test("topology failure disposes broker and retries initialization", async () => {
  let assertions = 0, closes = 0;
  const b = new TopologyBroker(() => ({ async connect() { return new EventEmitter() as ConfirmChannel; }, async close() { closes++; } }),
    async () => { if (++assertions === 1) throw new Error("private"); });
  await assert.rejects(b.connect(), /RUNNER_BROKER_UNAVAILABLE/);
  await b.connect(); await b.close(); assert.equal(closes, 2);
});
test("compiled CommonJS CLI enforces production guard without opening DB or broker", () => {
  const result = spawnSync(process.execPath, [resolve(__dirname, "../dist/notification-runner.js")], {
    env: { ...process.env, ...env(), NODE_ENV: "production" }, encoding: "utf8", timeout: 5000, windowsHide: true,
  });
  assert.equal(result.status, 1); assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "RUNNER_STARTUP_FAILED");
});
