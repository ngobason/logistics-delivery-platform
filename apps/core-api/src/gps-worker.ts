import { setTimeout as delay } from "node:timers/promises";
import type { ConsumeMessage } from "amqplib";
import { pool } from "./db";
import { connectGpsBroker, GPS_QUEUE } from "./gps-broker";
import { gpsEventSchema, type GpsEvent } from "./gps-contract";
import { processGpsBatch } from "./gps-processor";
import { closeTrackingCache } from "./tracking-cache";

let stopping = false;
let stopConnection: (() => Promise<void>) | undefined;

async function consume() {
  const { connection, channel } = await connectGpsBroker();
  stopConnection = () => connection.close();
  let timer: NodeJS.Timeout | undefined;
  let pending: { message: ConsumeMessage; event: GpsEvent }[] = [];
  let flushing: Promise<void> | undefined;
  let closed = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const close = () => { closed = true; clearTimeout(timer); finish(); };
  connection.on("close", close);
  channel.on("close", () => { close(); void connection.close().catch(() => undefined); });
  await channel.prefetch(50);

  async function flush() {
    if (flushing || closed || !pending.length) return;
    clearTimeout(timer);
    timer = undefined;
    const batch = pending;
    pending = [];
    flushing = (async () => {
      try {
        await processGpsBatch(batch.map(item => item.event));
        if (!closed) for (const item of batch) channel.ack(item.message);
      } catch (error) {
        console.error("GPS batch failed; unacknowledged messages will be redelivered:", error instanceof Error ? error.message : "Unknown error");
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
  console.log("GPS worker consuming tracking.locations (batch 50 / 250ms)");
  await done;
  await flushing;
  stopConnection = undefined;
}

async function main() {
  while (!stopping) {
    try { await consume(); }
    catch (error) { console.error("GPS worker unavailable:", error instanceof Error ? error.message : "Unknown error"); }
    if (!stopping) await delay(3000);
  }
  await closeTrackingCache();
  await pool.end();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {
  stopping = true;
  void stopConnection?.().catch(() => undefined);
});
void main().catch(error => { console.error(error); process.exitCode = 1; });
