import { randomUUID } from "node:crypto";
import type { ConfirmChannel, Options } from "amqplib";

type Pending = Map<string, (error?: Error | null) => void>;
const publishers = new WeakMap<ConfirmChannel, Pending>();

// One return listener per channel, even for 100 concurrent publishes. Broker ACK
// alone also acknowledges unroutable messages; mandatory/basic.return is required.
export function publishGpsConfirmed(channel: ConfirmChannel, exchange: string, route: string,
  content: Buffer, options: Options.Publish = {}) {
  let pending = publishers.get(channel);
  if (!pending) {
    pending = new Map();
    publishers.set(channel, pending);
    const active = pending;
    channel.on("return", message => {
      const id = message.properties.headers?.["x-gps-publish-id"];
      if (typeof id === "string") active.get(id)?.(new Error("GPS message is not routable"));
    });
    channel.on("close", () => {
      for (const finish of active.values()) finish(new Error("GPS publisher channel closed"));
    });
  }
  const active = pending;
  return new Promise<void>((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => finish(new Error("GPS publisher confirm timed out")), 5000);
    function finish(error?: Error | null) {
      if (!active.delete(id)) return;
      clearTimeout(timer);
      if (error) reject(error); else resolve();
    }
    active.set(id, finish);
    try {
      channel.publish(exchange, route, content, { ...options, persistent: true, mandatory: options.mandatory ?? true,
        headers: { ...options.headers, "x-gps-publish-id": id } }, finish);
    } catch (error) { finish(error instanceof Error ? error : new Error("GPS publish failed")); }
  });
}
