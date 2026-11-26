import type { ConsumeMessage, ConfirmChannel } from "amqplib";
import type { Broker } from "./outbox-publisher";
import { evaluateNotificationPolicy } from "./notification-policy";
import { prepareNotification } from "./notification-composer";
import type { RecipientDatabase } from "./notification-recipient";
import type { NotificationProvider, ProviderResult } from "./notification-provider";
import { NotificationStoreError, NOTIFICATION_HEARTBEAT_SECONDS, type NotificationStore } from "./notification-store";

export type ConsumerStore = Pick<NotificationStore, "recoverExpired" | "createOrFind" | "claim" | "markCallStarted" | "heartbeat" | "saveOutcome">;
export type ConsumerDependencies = { store: ConsumerStore; db: RecipientDatabase; provider: NotificationProvider };
export type ProcessingResult = { action: "ACK" | "DEFER"; reason: string };

/** No broker ACK here. The transport ACKs only on the original live channel. */
export async function processNotification(input: unknown, deps: ConsumerDependencies,
  canCall: () => boolean = () => true): Promise<ProcessingResult> {
  const defer = (reason: string): ProcessingResult => ({ action: "DEFER", reason });
  const decision = evaluateNotificationPolicy(input);
  if (decision.action === "SKIP") return { action: "ACK", reason: "SKIP" };
  if (decision.action === "INVALID") return defer("INVALID");
  try {
    await deps.store.recoverExpired();
    // Consult durable identity first, including when the current recipient has
    // become inactive since a successful delivery. Never bypass event conflicts.
    const delivery = await deps.store.createOrFind(decision.event);
    if (delivery.status === "SENT") return { action: "ACK", reason: "SENT" };
    if (delivery.status !== "PENDING") return defer(delivery.status);
    const prepared = await prepareNotification(decision.event, deps.db);
    if (!("status" in prepared)) return defer(prepared.action);
    if (prepared.status !== "READY") return defer(prepared.status);
    if (prepared.notification.recipient.customerId !== delivery.customer_id) return defer("RECIPIENT_CHANGED");
    if (!canCall()) return defer("SESSION_ENDED");
    const claim = await deps.store.claim(delivery.id);
    if (!claim) return defer("CONCURRENT_CLAIM");
    if (!canCall()) return defer("SESSION_ENDED");
    await deps.store.markCallStarted(delivery.id, claim.token);
    if (!canCall()) return defer("SESSION_ENDED"); // recovery will classify the uncertain attempt

    let heartbeat: Promise<void> = Promise.resolve();
    const interval = setInterval(() => {
      heartbeat = heartbeat.then(() => deps.store.heartbeat(delivery.id, claim.token)).catch(() => undefined);
    }, NOTIFICATION_HEARTBEAT_SECONDS * 1000);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let outcome: ProviderResult;
    try {
      outcome = await Promise.race([
        Promise.resolve().then(() => deps.provider.send(prepared.notification)).catch((): ProviderResult => ({ status: "UNKNOWN", code: "MOCK_TIMEOUT" })),
        new Promise<ProviderResult>(resolve => { deadline = setTimeout(() => resolve({ status: "UNKNOWN", code: "MOCK_TIMEOUT" }), 10_000); }),
      ]);
    } finally {
      clearInterval(interval); if (deadline) clearTimeout(deadline);
      await heartbeat;
    }
    // No retry execution in C2.1e. Only the first retry's store intent is recorded;
    // existing RETRY_WAIT deliveries remain deferred until C2.1f.
    await deps.store.saveOutcome(delivery.id, claim.token, outcome.status, 5000);
    return outcome.status === "SUCCESS" ? { action: "ACK", reason: "SENT" } : defer(outcome.status);
  } catch (error) {
    return defer(error instanceof NotificationStoreError ? error.code : "PROCESSING_FAILED");
  }
}

export type ConsumerConfig = {
  enabled: boolean;
  environment: "test" | "development" | "production";
  prefetch: number;
  reconnectMs: number;
  shutdownMs?: number;
};
type BrokerHandle = Pick<Broker, "connect" | "close">;

/** Explicit opt-in only; production consumption is blocked until C2.1f.
 * PAUSED is latched: no automatic reconnect/resume after a business defer.
 * stop/start is an explicit retry of consumption, not a handoff publisher.
 */
export class NotificationConsumer {
  state: "STOPPED" | "CONNECTING" | "RUNNING" | "RECONNECTING" | "PAUSED" | "STOPPING" = "STOPPED";
  pauseReason: string | undefined;
  private broker?: BrokerHandle;
  private channel?: ConfirmChannel;
  private tag?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private readonly pending = new Set<Promise<void>>();
  private stopping?: Promise<void>;

  constructor(private readonly deps: ConsumerDependencies, private readonly config: ConsumerConfig,
    private readonly brokerFactory: () => BrokerHandle = () => {
      // Outbox's module imports the application pool. Load only after explicit
      // start, so merely importing this module never initializes that pool.
      const { Broker } = require("./outbox-publisher") as typeof import("./outbox-publisher");
      return new Broker();
    }) {
    if (!Number.isSafeInteger(config.prefetch) || config.prefetch < 1 ||
        !Number.isSafeInteger(config.reconnectMs) || config.reconnectMs < 100 ||
        !Number.isSafeInteger(config.shutdownMs ?? 15000) || (config.shutdownMs ?? 15000) < 1) throw new Error("INVALID_CONSUMER_CONFIG");
  }

  async start(): Promise<void> {
    if (!this.config.enabled || this.config.environment === "production") throw new Error("CONSUMER_NOT_ENABLED_FOR_THIS_STAGE");
    if (this.state !== "STOPPED") throw new Error("CONSUMER_ALREADY_STARTED");
    this.pauseReason = undefined;
    this.state = "CONNECTING";
    await this.open();
  }

  private async open(): Promise<void> {
    const generation = ++this.generation;
    let cleanup: BrokerHandle | undefined;
    try {
      const broker = this.brokerFactory(); cleanup = broker; this.broker = broker;
      const channel = await broker.connect();
      if (generation !== this.generation) { await broker.close(); return; }
      this.channel = channel;
      const lost = () => {
        if (generation !== this.generation) return;
        this.channel = undefined; this.tag = undefined;
        if (this.state === "PAUSED" || this.state === "STOPPING" || this.state === "STOPPED") return;
        ++this.generation;
        this.state = "RECONNECTING";
        void broker.close().catch(() => undefined);
        this.schedule();
      };
      channel.on("error", lost); channel.on("close", lost);
      await channel.prefetch(this.config.prefetch);
      if (generation !== this.generation) return;
      this.state = "RUNNING";
      const consumed = await channel.consume("logistics.notifications", msg => {
        if (!msg) { lost(); return; }
        if (generation !== this.generation || this.state !== "RUNNING") return;
        // Both completion paths settle the tracked task. Do not discard the
        // rejecting Promise returned by finally(), or ACK on unexpected errors.
        const task = this.receive(msg, channel, generation).then(
          () => { this.pending.delete(task); },
          () => {
            this.pending.delete(task);
            if (generation === this.generation) this.pause("UNEXPECTED_PROCESSING_FAILURE");
          },
        );
        this.pending.add(task);
      }, { noAck: false });
      if (generation === this.generation) {
        this.tag = consumed.consumerTag;
        if (!this.isRunning()) await channel.cancel(consumed.consumerTag);
      }
    } catch {
      try { await cleanup?.close(); } catch { /* Preserve the delayed reconnect path. */ }
      if (generation !== this.generation || this.state === "PAUSED" || this.state === "STOPPING" || this.state === "STOPPED") return;
      ++this.generation; this.channel = undefined; this.tag = undefined;
      this.state = "RECONNECTING"; this.schedule();
    }
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.open(); }, this.config.reconnectMs);
  }

  private isRunning() { return this.state === "RUNNING"; }

  private async receive(msg: ConsumeMessage, channel: ConfirmChannel, generation: number): Promise<void> {
    const alive = () => generation === this.generation && this.channel === channel;
    const active = () => alive() && this.state === "RUNNING";
    const result = await processNotification(msg.content.toString("utf8"), this.deps, active);
    if (!alive()) return; // delivery tags are channel-local; never ACK on a replacement
    if (result.action === "ACK") {
      try { channel.ack(msg); } catch { this.pause("ACK_FAILED"); }
    } else this.pause(result.reason);
  }

  private pause(reason: string) {
    if (this.state === "STOPPING" || this.state === "STOPPED") return;
    this.state = "PAUSED"; this.pauseReason = reason;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // Cancel stops new deliveries but keeps unacked messages on this channel.
    try {
      if (this.channel && this.tag) void this.channel.cancel(this.tag).catch(() => undefined);
    } catch { /* Already paused; keep the message unacked even if cancel throws. */ }
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.shutdown().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    if (this.state === "STOPPED") return;
    this.state = "STOPPING";
    if (this.timer) clearTimeout(this.timer); this.timer = undefined;
    if (this.channel && this.tag) await this.channel.cancel(this.tag).catch(() => undefined);
    // Drain provider calls/outcome commits before closing the original channel.
    // Interrupted pre-call tasks defer; interrupted CALL_STARTED tasks recover UNKNOWN.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<void>(resolve => { deadline = setTimeout(resolve, this.config.shutdownMs ?? 15000); }),
      ]);
    } finally { if (deadline) clearTimeout(deadline); }
    ++this.generation;
    await this.broker?.close().catch(() => undefined);
    this.channel = undefined; this.tag = undefined; this.broker = undefined;
    this.state = "STOPPED";
  }
}
