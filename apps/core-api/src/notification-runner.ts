import type { ConfirmChannel } from "amqplib";
import type { Pool, PoolConfig } from "pg";
import { NotificationConsumer } from "./notification-worker";
import { NotificationStore } from "./notification-store";
import { projectNotificationInbox } from "./notification-inbox";
import { NotificationHandoffStore } from "./notification-handoff-store";
import { NotificationHandoffPublisher } from "./notification-handoff-publisher";
import { MockNotificationProvider } from "./notification-provider";
import { assertNotificationTopology, READY_QUEUE } from "./notification-topology";

export type RunnerConfig = {
  environment: "development" | "test"; storeKey: Buffer; handoffKey: Buffer;
  prefetch: number; reconnectMs: number; startupMs: number; shutdownMs: number;
  database: PoolConfig; rabbitUrl: string;
};
function failure(code: string): Error { return new Error(code); }
function rabbitConfiguration(env: NodeJS.ProcessEnv): string {
  try {
    let value = env.RABBITMQ_URL;
    if (value === undefined) {
      const { RABBITMQ_HOST: host, RABBITMQ_PORT: port, RABBITMQ_USER: user,
        RABBITMQ_PASSWORD: password, RABBITMQ_VHOST: vhost } = env;
      if (![host, port, user, password, vhost].every(v => typeof v === "string" && v.trim().length > 0)) throw new Error();
      if (!/^\d+$/.test(port!) || Number(port) < 1 || Number(port) > 65535 || /[\s/@?#]/.test(host!)) throw new Error();
      const authority = host!.includes(":") && !host!.startsWith("[") ? `[${host}]` : host;
      value = `amqp://${encodeURIComponent(user!)}:${encodeURIComponent(password!)}@${authority}:${Number(port)}/${vhost === "/" ? "" : encodeURIComponent(vhost!)}`;
    }
    if (!value || /[\s\u0000-\u001f\u007f]/.test(value)) throw new Error();
    const url = new URL(value);
    if (!["amqp:", "amqps:"].includes(url.protocol) || !url.hostname || !url.username || !url.password ||
        url.hash || (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) || url.pathname.slice(1).includes("/")) throw new Error();
    for (const field of [url.username, url.password, url.pathname]) decodeURIComponent(field);
    // An explicit URL without a path denotes the root vhost. Component mode
    // requires RABBITMQ_VHOST explicitly ("/" for root), never localhost/guest fallbacks.
    return value;
  } catch { throw failure("INVALID_RUNNER_BROKER_CONFIGURATION"); }
}
export function readRunnerConfig(env: NodeJS.ProcessEnv): RunnerConfig {
  env = { ...env }; // Validate and retain one snapshot, independent of later dotenv/imports.
  if (env.NOTIFICATION_RUNNER_ENABLED !== "true" || !["development", "test"].includes(env.NODE_ENV ?? "")) {
    throw failure("RUNNER_NOT_ENABLED_FOR_THIS_ENVIRONMENT");
  }
  const key = (name: string) => {
    const value = env[name] ?? "";
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw failure("INVALID_HMAC_CONFIGURATION");
    const decoded = Buffer.from(value, "base64");
    if (decoded.length < 32 || decoded.toString("base64") !== value) throw failure("INVALID_HMAC_CONFIGURATION");
    return decoded;
  };
  const integer = (name: string, fallback: number, min = 1) => {
    const value = env[name] ?? String(fallback);
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > 3600000) throw failure("INVALID_RUNNER_CONFIGURATION");
    return n;
  };
  const storeKey = key("NOTIFICATION_STORE_HMAC_KEY_B64"), handoffKey = key("NOTIFICATION_HANDOFF_HMAC_KEY_B64");
  const rabbitUrl = rabbitConfiguration(env);
  for (const name of ["DB_HOST", "DB_PORT", "POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"]) {
    if (!env[name]?.trim()) throw failure("INVALID_RUNNER_DATABASE_CONFIGURATION");
  }
  if (!/^\d+$/.test(env.DB_PORT!) || Number(env.DB_PORT) < 1 || Number(env.DB_PORT) > 65535) throw failure("INVALID_RUNNER_DATABASE_CONFIGURATION");
  return { environment: env.NODE_ENV as RunnerConfig["environment"], storeKey, handoffKey, rabbitUrl,
    database: { host: env.DB_HOST, port: Number(env.DB_PORT), user: env.POSTGRES_USER, password: env.POSTGRES_PASSWORD, database: env.POSTGRES_DB },
    prefetch: integer("NOTIFICATION_PREFETCH", 1), reconnectMs: integer("NOTIFICATION_RECONNECT_MS", 1000, 100),
    startupMs: integer("NOTIFICATION_STARTUP_TIMEOUT_MS", 30000), shutdownMs: integer("NOTIFICATION_SHUTDOWN_TIMEOUT_MS", 15000) };
}

type BrokerHandle = { connect(): Promise<ConfirmChannel>; close(): Promise<void> };
/** Own one broker per consumer/publisher. Topology is ready before exposing a channel.
 * Single-flight also protects Broker.connect(), which has no connecting latch. */
export class TopologyBroker implements BrokerHandle {
  private opening?: Promise<ConfirmChannel>;
  private active?: BrokerHandle;
  private closed = false;
  private closing?: Promise<void>;
  private readonly retiring = new Set<Promise<void>>();
  private cleanupFailed = false;
  constructor(private readonly factory: () => BrokerHandle,
    private readonly topology = assertNotificationTopology) {}
  connect(): Promise<ConfirmChannel> {
    if (this.closed) return Promise.reject(failure("RUNNER_BROKER_CLOSED"));
    if (!this.opening) {
      this.opening = this.open();
    }
    return this.opening;
  }
  private async open(): Promise<ConfirmChannel> {
    // Defer factory invocation so opening is assigned even for synchronous failure.
    await Promise.resolve();
    let broker: BrokerHandle | undefined;
    try {
      if (this.closed) throw failure("RUNNER_BROKER_CLOSED");
      broker = this.factory(); this.active = broker;
      const channel = await broker.connect();
      if (this.closed) throw failure("RUNNER_BROKER_CLOSED");
      await this.topology(channel);
      if (this.closed) throw failure("RUNNER_BROKER_CLOSED");
      const lost = () => {
        if (this.active !== broker) return;
        this.opening = undefined; this.active = undefined;
        void this.retire(broker!).catch(() => undefined);
      };
      channel.once("close", lost); channel.once("error", lost);
      return channel;
    } catch {
      this.active = undefined; this.opening = undefined;
      if (broker) await this.retire(broker).catch(() => undefined);
      throw failure("RUNNER_BROKER_UNAVAILABLE");
    }
  }
  private retire(broker: BrokerHandle): Promise<void> {
    const task = Promise.resolve().then(() => broker.close());
    this.retiring.add(task);
    void task.then(() => this.retiring.delete(task), () => {
      this.retiring.delete(task); this.cleanupFailed = true;
    });
    return task;
  }
  close(): Promise<void> {
    this.closed = true;
    this.closing ??= this.dispose();
    return this.closing;
  }
  private async dispose(): Promise<void> {
    // Broker.close cannot cancel an in-progress amqp.connect. Wait for open()
    // to acquire and dispose its late connection before reporting cleanup done.
    await this.opening?.catch(() => undefined);
    const active = this.active; this.active = undefined;
    if (active) await this.retire(active).catch(() => undefined);
    await Promise.allSettled([...this.retiring]);
    if (this.cleanupFailed) throw failure("RUNNER_BROKER_CLOSE_FAILED");
  }
}

export type RunnerResources = {
  checkSchema(): Promise<void>;
  consumers: { state: string; start(): Promise<void>; stop(): Promise<void> }[];
  publisher: { start(): void; stop(): Promise<void> };
  closeBrokers(): Promise<void>; closePool(): Promise<void>;
};
export function assembleRunner(config: RunnerConfig, pool: Pool, brokerFactory: () => BrokerHandle): RunnerResources {
  const brokers = new Set<TopologyBroker>();
  const ownedBroker = () => {
    const b = new TopologyBroker(brokerFactory); brokers.add(b);
    const close = b.close.bind(b);
    b.close = async () => { await close(); brokers.delete(b); };
    return b;
  };
  const publishing = ownedBroker();
  const store = new NotificationStore(pool, config.storeKey);
  const handoffStore = new NotificationHandoffStore(pool, config.handoffKey);
  const publisher = new NotificationHandoffPublisher(handoffStore, () => publishing.connect());
  const deps = { store, db: pool, provider: new MockNotificationProvider(), handoff: publisher,
    projectInbox: (event: Parameters<typeof projectNotificationInbox>[1]) => projectNotificationInbox(pool, event),
    findDelivery: (id: string) => store.findDelivery(id) };
  const consumers = ([undefined, READY_QUEUE] as const).map(queue => new NotificationConsumer(deps, {
    enabled: true, environment: config.environment, queue, prefetch: config.prefetch,
    reconnectMs: config.reconnectMs,
    // Runner's outer deadline must expire BEFORE Consumer's silent drain deadline.
    shutdownMs: config.shutdownMs + 1000,
  }, ownedBroker));
  return { consumers, publisher,
    async checkSchema() {
      // Read-only shape check: no migration execution or fixture writes.
      await pool.query("SELECT id, customer_id, current_status FROM shipments LIMIT 0");
      await pool.query("SELECT id, role, is_active, email FROM users LIMIT 0");
      await pool.query("SELECT event_id, customer_id, shipment_id, kind, occurred_at, read_at FROM customer_notification_inbox LIMIT 0");
      await pool.query("SELECT id, event_id, shipment_id, customer_id, shipment_version, milestone, channel, template_version, event_digest, status, attempt_count, next_attempt_at, claim_token, lease_until, created_at, updated_at FROM notification_deliveries LIMIT 0");
      await pool.query("SELECT id, delivery_id, attempt_no, claim_token, phase, outcome, call_started_at, finished_at, error_code, claimed_at FROM notification_attempts LIMIT 0");
      await pool.query("SELECT id, delivery_id, attempt_id, event_id, generation, destination, status, claim_token, lease_until, publish_attempts, next_publish_at, rejection_digest, rejection_code, created_at, confirmed_at FROM notification_handoffs LIMIT 0");
      await publishing.connect();
    },
    async closeBrokers() {
      const results = await Promise.allSettled([...brokers].map(b => b.close()));
      if (results.some(r => r.status === "rejected")) throw failure("RUNNER_BROKER_CLOSE_FAILED");
    },
    closePool: () => pool.end() };
}

export type RunnerConnections = { pool(config: PoolConfig): Pool; broker(url: string): BrokerHandle };
export function localResources(config: RunnerConfig, connections: RunnerConnections = {
  pool: settings => { const { Pool } = require("pg") as typeof import("pg"); return new Pool(settings); },
  broker: url => { const { Broker } = require("./outbox-publisher") as typeof import("./outbox-publisher"); return new Broker(undefined, () => url); },
}): RunnerResources {
  // Own a pool configured from the validated snapshot, not db.ts's global pool.
  const pool = connections.pool({ ...config.database });
  return assembleRunner(config, pool, () => connections.broker(config.rabbitUrl));
}

async function bounded<T>(work: Promise<T>, ms: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(failure(code)), ms); })]); }
  finally { clearTimeout(timer); }
}

export class NotificationRunner {
  private resources?: RunnerResources;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private stopped = false;
  constructor(private readonly config: RunnerConfig,
    private readonly factory: (config: RunnerConfig) => RunnerResources = localResources) {}
  start(): Promise<void> {
    if (this.starting || this.stopped) return Promise.reject(failure("RUNNER_ALREADY_STARTED_OR_STOPPED"));
    this.starting = this.boot(); return this.starting;
  }
  private async boot(): Promise<void> {
    try {
      this.resources = this.factory(this.config);
      await bounded((async () => {
        await this.resources!.checkSchema();
        if (this.stopped) throw failure("RUNNER_STOPPED");
        this.resources!.publisher.start();
        await Promise.all(this.resources!.consumers.map(c => c.start()));
        while (!this.stopped && !this.resources!.consumers.every(c => c.state === "RUNNING")) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        if (this.stopped) throw failure("RUNNER_STOPPED");
      })(), this.config.startupMs, "RUNNER_STARTUP_TIMEOUT");
    } catch {
      await this.stop();
      throw failure("RUNNER_STARTUP_FAILED");
    }
  }
  stop(): Promise<void> {
    this.stopped = true;
    this.stopping ??= this.shutdown(); return this.stopping;
  }
  private async shutdown(): Promise<void> {
    const r = this.resources; if (!r) return;
    let failed = false;
    const phase = async (work: () => Promise<unknown>) => {
      try { await bounded(Promise.resolve().then(work), this.config.shutdownMs, "RUNNER_SHUTDOWN_TIMEOUT"); }
      catch { failed = true; }
    };
    await phase(async () => {
      const results = await Promise.allSettled(r.consumers.map(c => c.stop()));
      if (results.some(v => v.status === "rejected")) throw failure("RUNNER_DRAIN_FAILED");
    });
    await phase(() => r.publisher.stop());
    await phase(() => r.closeBrokers());
    await phase(() => r.closePool());
    if (failed) throw failure("RUNNER_SHUTDOWN_INCOMPLETE");
  }
}

export function attachRunnerSignals(runner: Pick<NotificationRunner, "stop">,
  signals: Pick<NodeJS.Process, "on" | "removeListener">, failed: () => void): () => void {
  const detach = () => { signals.removeListener("SIGINT", stop); signals.removeListener("SIGTERM", stop); };
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= Promise.resolve().then(() => runner.stop()).then(detach, () => { detach(); failed(); });
  };
  signals.on("SIGINT", stop); signals.on("SIGTERM", stop);
  return detach;
}

export async function runNotificationCli(env: NodeJS.ProcessEnv = process.env,
  factory: (config: RunnerConfig) => RunnerResources = localResources): Promise<void> {
  const runner = new NotificationRunner(readRunnerConfig(env), factory);
  const detach = attachRunnerSignals(runner, process, () => {
    // A stuck DB/provider task may keep handles alive after bounded cleanup.
    console.error("RUNNER_SHUTDOWN_INCOMPLETE"); process.exit(1);
  });
  try { await runner.start(); }
  catch {
    detach();
    try { await runner.stop(); }
    catch { console.error("RUNNER_SHUTDOWN_INCOMPLETE"); process.exit(1); }
    throw failure("RUNNER_STARTUP_FAILED");
  }
}
if (require.main === module) {
  void runNotificationCli().catch(() => { console.error("RUNNER_STARTUP_FAILED"); process.exitCode = 1; });
}
