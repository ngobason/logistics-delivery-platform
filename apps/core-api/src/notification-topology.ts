import type { ConfirmChannel } from "amqplib";
export const INTERNAL_EXCHANGE = "logistics.notifications.internal";
export const READY_QUEUE = "logistics.notifications.ready";
export const DEAD_QUEUE = "logistics.notifications.dlq";
export const DEFAULT_RETRY_DELAYS = [5000, 30000, 120000] as const;
export function validateRetryDelays(delays: readonly number[]) {
  if (delays.length !== 3 || delays.some(n => !Number.isSafeInteger(n) || n < 1 || n > 86400000)) throw new Error("INVALID_RETRY_DELAYS");
}
export async function assertNotificationTopology(channel: ConfirmChannel, delays: readonly number[] = DEFAULT_RETRY_DELAYS) {
  validateRetryDelays(delays);
  await channel.assertExchange(INTERNAL_EXCHANGE, "direct", { durable: true });
  const base = { "x-queue-type": "quorum", "x-overflow": "reject-publish", "x-max-length": 10000 };
  await channel.assertQueue(READY_QUEUE, { durable: true, arguments: { ...base, "x-delivery-limit": -1 } });
  await channel.bindQueue(READY_QUEUE, INTERNAL_EXCHANGE, "ready");
  await channel.assertQueue(DEAD_QUEUE, { durable: true, arguments: base });
  await channel.bindQueue(DEAD_QUEUE, INTERNAL_EXCHANGE, "dead");
  for (let i = 0; i < 3; i++) {
    const queue = `logistics.notifications.retry.${i + 1}`;
    await channel.assertQueue(queue, { durable: true, arguments: { ...base,
      "x-message-ttl": delays[i], "x-dead-letter-exchange": INTERNAL_EXCHANGE,
      "x-dead-letter-routing-key": "ready", "x-dead-letter-strategy": "at-least-once" } });
    await channel.bindQueue(queue, INTERNAL_EXCHANGE, `retry.${i + 1}`);
  }
}
