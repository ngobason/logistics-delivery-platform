import type { ConfirmChannel, ConsumeMessage } from "amqplib";
import { publishGpsConfirmed } from "./gps-publish";

export const GPS_RETRY_DELAYS = [2000, 4000, 8000] as const;
export const gpsRetryQueue = (attempt: number) => `tracking.locations.retry.${attempt}`;

// Publish a durable replacement and wait for confirm before releasing the original.
// If publication fails, the caller closes the channel to redeliver the original.
export async function retryGpsMessage(channel: ConfirmChannel, message: ConsumeMessage) {
  const header = message.properties.headers?.["x-gps-retry"];
  const retries = typeof header === "number" && Number.isInteger(header) && header >= 0
    ? Math.min(header, GPS_RETRY_DELAYS.length) : 0;
  const exhausted = retries >= GPS_RETRY_DELAYS.length;
  await publishGpsConfirmed(channel, exhausted ? "tracking.dead" : "", exhausted ? "" : gpsRetryQueue(retries + 1),
    message.content, { contentType: "application/json", messageId: message.properties.messageId,
      headers: { ...message.properties.headers,
        "x-gps-retry": exhausted ? retries : retries + 1,
        "x-gps-attempts": retries + 1, "x-gps-error": "PROCESSING_FAILED" } });
  channel.ack(message);
}
