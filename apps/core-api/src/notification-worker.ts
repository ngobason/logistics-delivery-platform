import type { ConsumeMessage, ConfirmChannel } from "amqplib";
import { randomUUID } from "node:crypto";
import type { Broker } from "./outbox-publisher";
import { evaluateNotificationPolicy, type NotificationEvent } from "./notification-policy";
import { prepareNotification, composeStoredNotification } from "./notification-composer";
import type { RecipientDatabase } from "./notification-recipient";
import type { NotificationProvider, ProviderResult } from "./notification-provider";
import { NotificationStoreError, NOTIFICATION_HEARTBEAT_SECONDS, type NotificationStore } from "./notification-store";
import { retrySignalSchema, type NotificationHandoffPublisher } from "./notification-handoff-publisher";
import { DEFAULT_RETRY_DELAYS, READY_QUEUE, validateRetryDelays } from "./notification-topology";

export type ConsumerStore = Pick<NotificationStore, "recoverExpired" | "createOrFind" | "claim" | "markCallStarted" | "heartbeat" | "saveOutcome">;
export type ConsumerDependencies = { store: ConsumerStore; db: RecipientDatabase; provider: NotificationProvider;
  projectInbox?: (event: NotificationEvent) => Promise<void>;
  handoff?: NotificationHandoffPublisher; retryDelays?: readonly number[];
  findDelivery?: NotificationStore["findDelivery"] };
export type ProcessingResult = { action: "ACK" | "DEFER"; reason: string };

/** No broker ACK here. The transport ACKs only on the original live channel. */
export async function processNotification(input: unknown, deps: ConsumerDependencies,
  canCall: () => boolean = () => true, sourceId: string = randomUUID(), ready = false): Promise<ProcessingResult> {
  const defer = (reason: string): ProcessingResult => ({ action: "DEFER", reason });
  const reject = async (reason: "INVALID_EVENT" | "EVENT_ID_CONFLICT" | "RECIPIENT_ERROR" | "RECIPIENT_CHANGED") =>
    deps.handoff && await deps.handoff.reject(input, reason, sourceId, ready ? READY_QUEUE : undefined)
      ? { action: "ACK" as const, reason } : defer(reason === "INVALID_EVENT" ? "INVALID" : reason);
  try {
    const delays = deps.retryDelays ?? DEFAULT_RETRY_DELAYS; validateRetryDelays(delays);
    const decision = ready ? undefined : evaluateNotificationPolicy(input);
    if (decision?.action === "INVALID") return await reject("INVALID_EVENT");
    if (decision?.action === "SKIP") {
      await deps.projectInbox?.(decision.event);
      return { action: "ACK", reason: "SKIP" };
    }
    const isNearDestination = decision?.action === "SEND" && decision.event.eventType === "NOTIFICATION_NEAR_DESTINATION";
    if (isNearDestination) {
      // The inbox validates against committed Outbox evidence independently of provider dedupe.
      try {
        await deps.projectInbox?.(decision.event);
      } catch {
        return defer("PROCESSING_FAILED");
      }
    }
    await deps.store.recoverExpired();
    // Consult durable identity first, including when the current recipient has
    // become inactive since a successful delivery. Never bypass event conflicts.
    let delivery;
    let prepared;
    let retryIdentity: { handoffId: string; generation: number } | undefined;
    if (ready) {
      if (!deps.handoff || !deps.findDelivery) return defer("RETRY_NOT_ENABLED");
      let value: unknown = input;
      try { if (typeof input === "string") value = JSON.parse(input); } catch { return await reject("INVALID_EVENT"); }
      const signal = retrySignalSchema.safeParse(value);
      if (!signal.success || !signal.data.deliveryId) return await reject("INVALID_EVENT");
      const h = await deps.handoff.store.find(signal.data.handoffId);
      if (!h || h.delivery_id !== signal.data.deliveryId || h.generation !== signal.data.generation || h.destination !== "RETRY") return await reject("INVALID_EVENT");
      if (h.status !== "CONFIRMED") return defer("HANDOFF_PENDING");
      const latest = await deps.handoff.store.forDelivery(h.delivery_id!);
      const stored = await deps.findDelivery(h.delivery_id!);
      if (!stored) return await reject("INVALID_EVENT");
      if (latest?.id !== h.id) {
        return stored.status === "SENT" || stored.status === "SUPPRESSED" || await deps.handoff.ensure(latest)
          ? { action: "ACK", reason: "STALE_RETRY_SIGNAL" } : defer("HANDOFF_PENDING");
      }
      delivery = stored;
      retryIdentity = { handoffId: h.id, generation: h.generation };
      prepared = () => composeStoredNotification({ eventId: stored.event_id, shipmentId: stored.shipment_id, milestone: stored.milestone }, deps.db);
    } else {
      if (decision?.action !== "SEND") return await reject("INVALID_EVENT");
      try {
        delivery = await deps.store.createOrFind(decision.event);
      } catch (error) {
        if (!isNearDestination && error instanceof NotificationStoreError && error.code === "RECIPIENT_ERROR") {
          // A missing provider contact does not prevent delivery to an eligible in-app customer.
          await deps.projectInbox?.(decision.event);
        }
        throw error;
      }
      if (!isNearDestination) await deps.projectInbox?.(decision.event);
      prepared = () => prepareNotification(decision.event, deps.db);
    }
    if (delivery.status === "SENT" || delivery.status === "SUPPRESSED") return { action: "ACK", reason: delivery.status };
    if (delivery.status === "PROCESSING") return defer("PROCESSING");
    if (delivery.status !== "PENDING" && !(ready && delivery.status === "RETRY_WAIT")) {
      return deps.handoff && await deps.handoff.settle(delivery.id) ? { action: "ACK", reason: delivery.status } : defer(delivery.status);
    }
    const composed = await prepared();
    if (!("status" in composed)) return defer(composed.action);
    if (composed.status === "LOOKUP_ERROR") return defer("LOOKUP_ERROR");
    const recipientError = composed.status === "RECIPIENT_ERROR" ? "RECIPIENT_ERROR" :
      composed.notification.recipient.customerId !== delivery.customer_id ? "RECIPIENT_CHANGED" : undefined;
    if (recipientError) {
      if (ready && retryIdentity && deps.handoff) {
        const intent = await deps.handoff.store.rejectRetry(delivery.id, retryIdentity, input, recipientError, sourceId, READY_QUEUE);
        return await deps.handoff.ensure(intent) ? { action: "ACK", reason: recipientError } : defer(recipientError);
      }
      return await reject(recipientError);
    }
    if (composed.status !== "READY") return defer("RECIPIENT_ERROR");
    if (!canCall()) return defer("SESSION_ENDED");
    const claim = await deps.store.claim(delivery.id, retryIdentity);
    if (!claim) return defer("CONCURRENT_CLAIM");
    if (!canCall()) return defer("SESSION_ENDED");
    const started = await deps.store.markCallStarted(delivery.id, claim.token);
    if (started === "SUPPRESSED") return { action: "ACK", reason: started };
    if (!canCall()) return defer("SESSION_ENDED"); // recovery will classify the uncertain attempt

    let heartbeat: Promise<void> = Promise.resolve();
    const interval = setInterval(() => {
      heartbeat = heartbeat.then(() => deps.store.heartbeat(delivery.id, claim.token)).catch(() => undefined);
    }, NOTIFICATION_HEARTBEAT_SECONDS * 1000);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let outcome: ProviderResult;
    try {
      outcome = await Promise.race([
        Promise.resolve().then(() => deps.provider.send(composed.notification)).catch((): ProviderResult => ({ status: "UNKNOWN", code: "MOCK_TIMEOUT" })),
        new Promise<ProviderResult>(resolve => { deadline = setTimeout(() => resolve({ status: "UNKNOWN", code: "MOCK_TIMEOUT" }), 10_000); }),
      ]);
    } finally {
      clearInterval(interval); if (deadline) clearTimeout(deadline);
      await heartbeat;
    }
    // Provider budget belongs to Store. Broker redelivery does not advance it.
    await deps.store.saveOutcome(delivery.id, claim.token, outcome.status, delays[Math.min(claim.delivery.attempt_count, 2)]);
    if (outcome.status === "SUCCESS") return { action: "ACK", reason: "SENT" };
    return deps.handoff && await deps.handoff.settle(delivery.id) ? { action: "ACK", reason: outcome.status } : defer(outcome.status);
  } catch (error) {
    if (error instanceof NotificationStoreError && error.code === "DUPLICATE_TRIGGER") {
      return { action: "ACK", reason: error.code };
    }
    if (error instanceof NotificationStoreError && ["EVENT_ID_CONFLICT","RECIPIENT_ERROR"].includes(error.code)) {
      try { return await reject(error.code as "EVENT_ID_CONFLICT" | "RECIPIENT_ERROR"); } catch { return defer("STORE_UNAVAILABLE"); }
    }
    return defer(error instanceof NotificationStoreError ? error.code : "PROCESSING_FAILED");
  }
}

export type ConsumerConfig = {
  enabled: boolean;
  environment: "test" | "development" | "production";
  prefetch: number;
  reconnectMs: number;
  shutdownMs?: number;
  queue?: "logistics.notifications" | typeof READY_QUEUE;
};
type BrokerHandle = Pick<Broker, "connect" | "close">;

/** Explicit opt-in only; production deployment remains a separate checkpoint.
 * Without a handoff publisher, business DEFER stays PAUSED as in C2.1e.
 * With one, retained messages are rechecked at 1s intervals, never NACK-looped.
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
      const consumed = await channel.consume(this.config.queue ?? "logistics.notifications", msg => {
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
    const raw = msg.content.toString("utf8");
    // Absent messageId: use a fresh source identity, preferring extra audit rows
    // on broker redelivery over merging unrelated identical malformed messages.
    const source = msg.properties?.messageId || randomUUID();
    let result = await processNotification(raw, this.deps, active, source, this.config.queue === READY_QUEUE);
    while (result.action === "DEFER" && this.deps.handoff && active()) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (!active()) break;
      result = await processNotification(raw, this.deps, active, source, this.config.queue === READY_QUEUE);
    }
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
