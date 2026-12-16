import { setTimeout as delay } from "node:timers/promises";
import type { ConsumeMessage } from "amqplib";
import { pool } from "./db";
import { connectGpsBroker, GPS_QUEUE } from "./gps-broker";
import { gpsEventSchema, type GpsEvent } from "./gps-contract";
import { processGpsBatch } from "./gps-processor";
import { closeTrackingCache } from "./tracking-cache";
import { closeTrackingUpdates } from "./tracking-updates";
import { retryGpsMessage } from "./gps-retry";
import { startWorkerHealthServer } from "./gps-worker-health";

let stopping = false;
let consuming = false;
let stopConnection: (() => Promise<void>) | undefined;
const healthServer = startWorkerHealthServer(() => consuming && !stopping);

async function consume() {
  const { connection, channel } = await connectGpsBroker();
  if (stopping) { await connection.close(); return; }
  stopConnection = () => connection.close();
  let timer: NodeJS.Timeout | undefined;
  let pending: { message: ConsumeMessage; event: GpsEvent }[] = [];
  let flushing: Promise<void> | undefined;
  let closed = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const close = () => { closed = true; consuming = false; clearTimeout(timer); finish(); };
  connection.on("close", close);
  channel.on("close", () => { close(); void connection.close().catch(() => undefined); });
  await channel.prefetch(50);

  async function settle(batch: { message: ConsumeMessage; event: GpsEvent }[]): Promise<void> {
    if (closed || !batch.length) return;
    try {
      await processGpsBatch(batch.map(item => item.event));
      if (!closed) for (const item of batch) channel.ack(item.message);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      // Isolate invalid rows so one FK/data error cannot send healthy GPS to DLQ.
      // Dependency outages stay batched instead of causing N sequential DB retries.
      if (batch.length > 1 && typeof code === "string" && /^(22|23)/.test(code)) {
        const middle = Math.floor(batch.length / 2);
        await settle(batch.slice(0, middle));
        await settle(batch.slice(middle));
        return;
      }
      console.error("GPS processing failed; scheduling retry/DLQ:", error instanceof Error ? error.message : "Unknown error");
      for (const item of batch) {
        if (closed) break;
        await retryGpsMessage(channel, item.message);
      }
    }
  }

  async function flush() {
    if (flushing || closed || !pending.length) return;
    clearTimeout(timer);
    timer = undefined;
    const batch = pending;
    pending = [];
    flushing = (async () => {
      try {
        await settle(batch);
      } catch {
        // Unconfirmed replacements leave originals unacknowledged for redelivery.
        await connection.close().catch(() => undefined);
      }
    })();
    await flushing;
    flushing = undefined;
    if (pending.length && !closed) timer = setTimeout(() => void flush(), 250);
  }

  await channel.consume(GPS_QUEUE, message => {
    if (!message) { void connection.close().catch(() => undefined); return; }
    try {
      const event = gpsEventSchema.parse(JSON.parse(message.content.toString()));
      pending.push({ message, event });
      timer ??= setTimeout(() => { timer = undefined; void flush(); }, 250);
      if (pending.length >= 50) void flush();
    } catch {
      // Poison/schema-incompatible messages go to the durable dead-letter queue.
      channel.nack(message, false, false);
    }
  }, { noAck: false });
  consuming = !closed;
  console.log("GPS worker consuming tracking.locations (batch 50 / 250ms, retries 2s/4s/8s then DLQ)");
  await done;
  await flushing;
  stopConnection = undefined;
}

async function main() {
  while (!stopping) {
    try {
      const { rows: [schema] } = await pool.query(
        "SELECT to_regclass('public.uq_outbox_notification_trigger') AS trigger_index",
      );
      if (!schema.trigger_index) throw new Error("Apply migration 005_notification_triggers.sql before starting GPS Worker");
      if (!stopping) await consume();
    }
    catch (error) { console.error("GPS worker unavailable:", error instanceof Error ? error.message : "Unknown error"); }
    finally { consuming = false; }
    if (!stopping) await delay(3000);
  }
  await closeTrackingCache();
  await closeTrackingUpdates();
  await pool.end();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
  stopping = true;
  void stopConnection?.().catch(() => undefined);
});
void main().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => healthServer?.close());
