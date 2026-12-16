import "dotenv/config";
import type { ChannelModel, ConfirmChannel, Message } from "amqplib";
import amqp from "amqplib";
import type { Pool, PoolClient } from "pg";
import { pool } from "./db";
import { NOTIFICATION_TRIGGER_ROUTES } from "./notification-policy";

export const EXCHANGE_NAME = "logistics.events";
export const NOTIFICATION_QUEUE = "logistics.notifications";
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 10_000;

export type OutboxMessage = {
  id: string;
  event_type: string;
  routing_key: string;
  payload: unknown;
  retry_count: number;
};

export class EnvelopeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeValidationError";
  }
}

export class BrokerPublishError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BrokerPublishError";
  }
}

type DbClient = Pick<Pool, "connect">;
type Queryable = Pick<PoolClient, "query">;

export type PublisherConfig = {
  batchSize: number;
  maxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  pollIntervalMs: number;
  publishTimeoutMs: number;
};

export function calculateBackoffMs(
  retryCount: number,
  baseBackoffMs: number,
  maxBackoffMs: number
): number {
  return Math.min(
    maxBackoffMs,
    baseBackoffMs * 2 ** Math.max(0, retryCount - 1)
  );
}

export function getPublisherConfig(env: NodeJS.ProcessEnv = process.env): PublisherConfig {
  const positiveInt = (name: string, fallback: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }
    return value;
  };

  return {
    batchSize: positiveInt("OUTBOX_BATCH_SIZE", DEFAULT_BATCH_SIZE),
    maxRetries: positiveInt("OUTBOX_MAX_RETRIES", DEFAULT_MAX_RETRIES),
    baseBackoffMs: positiveInt("OUTBOX_BASE_BACKOFF_MS", DEFAULT_BASE_BACKOFF_MS),
    maxBackoffMs: positiveInt("OUTBOX_MAX_BACKOFF_MS", DEFAULT_MAX_BACKOFF_MS),
    pollIntervalMs: positiveInt("OUTBOX_POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS),
    publishTimeoutMs: positiveInt(
      "OUTBOX_PUBLISH_TIMEOUT_MS",
      DEFAULT_PUBLISH_TIMEOUT_MS
    ),
  };
}

export function getRabbitUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RABBITMQ_URL) return env.RABBITMQ_URL;
  const user = encodeURIComponent(env.RABBITMQ_USER ?? "guest");
  const configuredPassword = env.RABBITMQ_PASSWORD;
  if (!configuredPassword) {
    throw new Error("RABBITMQ_PASSWORD is required");
  }
  const password = encodeURIComponent(configuredPassword);
  const host = env.RABBITMQ_HOST ?? "127.0.0.1";
  const port = env.RABBITMQ_PORT ?? "5672";
  const vhost = env.RABBITMQ_VHOST ?? "/";
  const encodedVhost = vhost === "/" ? "" : encodeURIComponent(vhost);
  return `amqp://${user}:${password}@${host}:${port}/${encodedVhost}`;
}

export function validateEnvelope(message: OutboxMessage): void {
  if (!message.payload || typeof message.payload !== "object" || Array.isArray(message.payload)) {
    throw new EnvelopeValidationError(`Outbox ${message.id} payload is not an object`);
  }
  const payload = message.payload as Record<string, unknown>;
  if (
    typeof payload.eventId !== "string" ||
    payload.eventId.length === 0 ||
    payload.eventType !== message.event_type ||
    payload.schemaVersion !== 1 ||
    typeof payload.shipmentId !== "string" ||
    payload.shipmentId.length === 0 ||
    !Number.isInteger(payload.shipmentVersion) ||
    typeof payload.occurredAt !== "string" ||
    payload.occurredAt.length === 0 ||
    !payload.data ||
    typeof payload.data !== "object" ||
    Array.isArray(payload.data)
  ) {
    throw new EnvelopeValidationError(
      `Outbox ${message.id} payload is not a valid event envelope`
    );
  }
}

export function publishWithConfirm(
  channel: ConfirmChannel,
  message: OutboxMessage,
  timeoutMs: number
): Promise<void> {
  try {
    validateEnvelope(message);
  } catch (error) {
    return Promise.reject(error);
  }
  const payload = message.payload as Record<string, unknown>;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const onReturn = (returned: Message) => {
      if (returned.properties.messageId !== payload.eventId) return;
      finish(
        new BrokerPublishError(
          `RabbitMQ returned event ${payload.eventId}: no matching binding`
        )
      );
    };
    const onChannelError = (error: Error) => {
      finish(new BrokerPublishError("RabbitMQ channel error", { cause: error }));
    };
    const onChannelClose = () => {
      finish(new BrokerPublishError("RabbitMQ channel closed before confirm"));
    };
    const cleanup = () => {
      channel.removeListener("return", onReturn);
      channel.removeListener("error", onChannelError);
      channel.removeListener("close", onChannelClose);
      if (timer) clearTimeout(timer);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };

    channel.on("return", onReturn);
    channel.on("error", onChannelError);
    channel.on("close", onChannelClose);
    timer = setTimeout(
      () =>
        finish(
          new BrokerPublishError(
            `RabbitMQ confirm timed out for event ${payload.eventId}`
          )
        ),
      timeoutMs
    );
    try {
      channel.publish(
        EXCHANGE_NAME,
        message.routing_key,
        Buffer.from(JSON.stringify(message.payload)),
        {
          contentType: "application/json",
          deliveryMode: 2,
          messageId: String(payload.eventId),
          persistent: true,
          mandatory: true,
        },
        (error) =>
          finish(
            error
              ? new BrokerPublishError("RabbitMQ publish was negatively confirmed", {
                  cause: error,
                })
              : undefined
          )
      );
    } catch (error) {
      finish(
        new BrokerPublishError(
          "RabbitMQ publish failed",
          { cause: error }
        )
      );
    }
  });
}

export async function publishBatch(
  db: DbClient,
  channel: ConfirmChannel,
  config: PublisherConfig
): Promise<number> {
  let processed = 0;
  for (let index = 0; index < config.batchSize; index += 1) {
    const client = await db.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const result = await client.query<OutboxMessage>(
        `SELECT id, event_type, routing_key, payload, retry_count
         FROM outbox_messages
         WHERE status = 'PENDING'
           AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP)
         ORDER BY created_at, id
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        []
      );
      const message = result.rows[0];
      if (!message) {
        await client.query("COMMIT");
        transactionOpen = false;
        return processed;
      }

      try {
        validateEnvelope(message);
        await publishWithConfirm(channel, message, config.publishTimeoutMs);
        await client.query(
          `UPDATE outbox_messages
           SET status = 'PUBLISHED', published_at = CURRENT_TIMESTAMP,
               next_attempt_at = NULL, last_error = NULL
           WHERE id = $1 AND status = 'PENDING'`,
          [message.id]
        );
      } catch (error) {
        if (error instanceof EnvelopeValidationError) {
          await client.query(
            `UPDATE outbox_messages
             SET status = 'FAILED', retry_count = retry_count + 1, last_error = $2,
                 next_attempt_at = NULL
             WHERE id = $1 AND status = 'PENDING'`,
            [message.id, error.message]
          );
        } else if (error instanceof BrokerPublishError) {
          const retryCount = message.retry_count + 1;
          if (retryCount >= config.maxRetries) {
            await client.query(
              `UPDATE outbox_messages
               SET status = 'FAILED', retry_count = $2, last_error = $3,
                   next_attempt_at = NULL
               WHERE id = $1 AND status = 'PENDING'`,
              [message.id, retryCount, error.message]
            );
          } else {
            const delay = calculateBackoffMs(
              retryCount,
              config.baseBackoffMs,
              config.maxBackoffMs
            );
            await client.query(
              `UPDATE outbox_messages
               SET retry_count = $2, last_error = $3,
                   next_attempt_at = CURRENT_TIMESTAMP + ($4 * INTERVAL '1 millisecond')
               WHERE id = $1 AND status = 'PENDING'`,
              [message.id, retryCount, error.message, delay]
            );
          }
          await client.query("COMMIT");
          transactionOpen = false;
          throw error;
        } else {
          throw error;
        }
      }
      await client.query("COMMIT");
      transactionOpen = false;
      processed += 1;
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return processed;
}

export class Broker {
  private connection?: ChannelModel;
  private channel?: ConfirmChannel;
  private closing = false;

  constructor(
    private readonly connectFn: (url: string) => Promise<ChannelModel> = amqp.connect,
    private readonly urlProvider: () => string = getRabbitUrl
  ) {}

  async connect(): Promise<ConfirmChannel> {
    if (this.closing) throw new Error("RabbitMQ broker is shutting down");
    if (this.channel) return this.channel;
    const connection = await this.connectFn(this.urlProvider());
    this.connection = connection;
    let channel: ConfirmChannel | undefined;
    try {
      channel = await connection.createConfirmChannel();
      this.channel = channel;
      const invalidate = () => {
        if (this.channel === channel) this.channel = undefined;
      };
      const closeConnection = () => {
        invalidate();
        void connection.close().catch(() => undefined);
      };
      connection.on("error", invalidate);
      connection.on("close", invalidate);
      channel.on("error", invalidate);
      channel.on("close", closeConnection);
      await channel.assertExchange(EXCHANGE_NAME, "topic", { durable: true });
      await channel.assertQueue(NOTIFICATION_QUEUE, { durable: true });
      await channel.bindQueue(NOTIFICATION_QUEUE, EXCHANGE_NAME, "shipment.#");
      for (const route of Object.values(NOTIFICATION_TRIGGER_ROUTES)) {
        await channel.bindQueue(NOTIFICATION_QUEUE, EXCHANGE_NAME, route);
      }
      return channel;
    } catch (error) {
      this.channel = undefined;
      await channel?.close().catch(() => undefined);
      await connection.close().catch(() => undefined);
      if (this.connection === connection) this.connection = undefined;
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.closeResources();
  }

  async disconnect(): Promise<void> {
    await this.closeResources();
  }

  private async closeResources(): Promise<void> {
    const channel = this.channel;
    const connection = this.connection;
    this.channel = undefined;
    this.connection = undefined;
    await channel?.close().catch(() => undefined);
    await connection?.close().catch(() => undefined);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runPublisher(
  database: DbClient = pool,
  config: PublisherConfig = getPublisherConfig()
): Promise<void> {
  const broker = new Broker();
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    while (!stopping) {
      try {
        const channel = await broker.connect();
        const count = await publishBatch(database, channel, config);
        await sleep(count ? 0 : config.pollIntervalMs);
      } catch (error) {
        console.error(
          "Outbox publisher cycle failed:",
          error instanceof Error ? error.message : String(error)
        );
        await broker.disconnect();
        if (!stopping) await sleep(config.pollIntervalMs);
      }
    }
  } finally {
    await broker.close();
    await pool.end();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

if (require.main === module) {
  runPublisher().catch((error) => {
    console.error(
      "Outbox publisher stopped:",
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  });
}
