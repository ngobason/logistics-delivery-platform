import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import type { GpsEvent } from "./gps-contract";
import { GPS_RETRY_DELAYS, gpsRetryQueue } from "./gps-retry";
import { publishGpsConfirmed } from "./gps-publish";

export const GPS_EXCHANGE = "logistics.events";
export const GPS_QUEUE = "tracking.locations";
export const GPS_ROUTING_KEY = "driver.location.recorded";

export function rabbitUrl() {
  return process.env.RABBITMQ_URL ?? `amqp://${encodeURIComponent(process.env.RABBITMQ_USER ?? "logistics_user")}:${encodeURIComponent(process.env.RABBITMQ_PASSWORD ?? "")}@${process.env.RABBITMQ_HOST ?? "127.0.0.1"}:${process.env.RABBITMQ_PORT ?? "5672"}`;
}

export async function connectGpsBroker() {
  const connection = await amqp.connect(rabbitUrl(), { timeout: 5000 });
  // amqplib emits errors separately from close; callers handle close/reconnect.
  connection.on("error", () => undefined);
  try {
  const channel = await connection.createConfirmChannel();
  channel.on("error", () => undefined);
  await channel.assertExchange(GPS_EXCHANGE, "topic", { durable: true });
  await channel.assertExchange("tracking.dead", "fanout", { durable: true });
  await channel.assertQueue(`${GPS_QUEUE}.dead`, { durable: true });
  await channel.bindQueue(`${GPS_QUEUE}.dead`, "tracking.dead", "");
  await channel.assertQueue(GPS_QUEUE, { durable: true, arguments: { "x-dead-letter-exchange": "tracking.dead" } });
  await channel.bindQueue(GPS_QUEUE, GPS_EXCHANGE, GPS_ROUTING_KEY);
  for (const [index, milliseconds] of GPS_RETRY_DELAYS.entries()) {
    await channel.assertQueue(gpsRetryQueue(index + 1), { durable: true, arguments: {
      "x-message-ttl": milliseconds,
      "x-dead-letter-exchange": GPS_EXCHANGE,
      "x-dead-letter-routing-key": GPS_ROUTING_KEY,
    } });
  }
  return { connection, channel };
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
}

let publisher: Promise<{ connection: ChannelModel; channel: ConfirmChannel }> | undefined;

export async function publishLocations(events: GpsEvent[]) {
  publisher ??= connectGpsBroker().then(value => {
    value.connection.on("close", () => { publisher = undefined; });
    value.channel.on("close", () => { publisher = undefined; });
    return value;
  }).catch(error => { publisher = undefined; throw error; });
  const active = publisher;
  try {
    const { channel } = await active;
    await Promise.all(events.map(event => publishGpsConfirmed(channel, GPS_EXCHANGE, GPS_ROUTING_KEY,
      Buffer.from(JSON.stringify(event)), { contentType: "application/json", messageId: event.eventId })));
  } catch (error) {
    if (publisher === active) publisher = undefined;
    void active.then(({ connection }) => connection.close()).catch(() => undefined);
    throw error;
  }
}

export async function closeGpsPublisher() {
  const active = publisher;
  publisher = undefined;
  if (active) await active.then(({ connection }) => connection.close()).catch(() => undefined);
}
