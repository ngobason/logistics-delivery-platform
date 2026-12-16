import type { ConfirmChannel, Message } from "amqplib";
import { z } from "zod";
import { NotificationHandoffStore, type Handoff, type RejectionCode } from "./notification-handoff-store";
import { INTERNAL_EXCHANGE } from "./notification-topology";

export const retrySignalSchema = z.object({ schemaVersion: z.literal(1), handoffId: z.uuid(),
  deliveryId: z.uuid().nullable(), generation: z.number().int().positive() });
export function publishHandoff(channel: ConfirmChannel, handoff: Handoff, routing: string, timeoutMs = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (failed = false) => {
      if (settled) return; settled = true; clearTimeout(timer);
      channel.removeListener("return", returned); channel.removeListener("close", closed); channel.removeListener("error", closed);
      if (failed) reject(new Error("HANDOFF_PUBLISH_FAILED")); else resolve();
    };
    const returned = (msg: Message) => { if (msg.properties.messageId === handoff.id) finish(true); };
    const closed = () => finish(true);
    const timer = setTimeout(() => finish(true), timeoutMs);
    channel.on("return", returned); channel.on("close", closed); channel.on("error", closed);
    try {
      channel.publish(INTERNAL_EXCHANGE, routing, Buffer.from(JSON.stringify({ schemaVersion: 1, handoffId: handoff.id,
        deliveryId: handoff.delivery_id, generation: handoff.generation })),
      { persistent: true, mandatory: true, contentType: "application/json", messageId: handoff.id }, err => finish(!!err));
    } catch { finish(true); }
  });
}

export class NotificationHandoffPublisher {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private running?: Promise<boolean>;
  constructor(public readonly store: NotificationHandoffStore, private readonly channel: () => Promise<ConfirmChannel>,
    private readonly confirmMs = 10000, private readonly pollMs = 1000) {
    if (!Number.isSafeInteger(confirmMs) || confirmMs < 1 || !Number.isSafeInteger(pollMs) || pollMs < 10) throw new Error("INVALID_PUBLISHER_CONFIG");
  }
  async runOnce(id?: string): Promise<boolean> {
    const h = await this.store.claim(id); if (!h) return false;
    try {
      const routing = h.destination === "RETRY" ? `retry.${await this.store.retrySlot(h)}` : "dead";
      await publishHandoff(await this.channel(), h, routing, this.confirmMs);
      await this.store.confirm(h.id, h.claim_token!);
      return true;
    } catch {
      await this.store.release(h.id, h.claim_token!, this.pollMs).catch(() => undefined);
      return false;
    }
  }
  async ensure(h: Handoff | null): Promise<boolean> {
    if (!h) return false;
    if (h.status !== "CONFIRMED") await this.runOnce(h.id);
    return (await this.store.find(h.id))?.status === "CONFIRMED";
  }
  async settle(deliveryId: string) { return this.ensure(await this.store.forDelivery(deliveryId)); }
  async reject(raw: unknown, code: RejectionCode, sourceId: string, queue?: string) {
    return this.ensure(await this.store.reject(raw, code, sourceId, queue));
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = () => {
      if (this.stopped) return;
      this.running = this.runOnce().catch(() => false);
      void this.running.then(() => { if (!this.stopped) this.timer = setTimeout(tick, this.pollMs); });
    };
    tick();
  }
  async stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); await this.running; }
}
