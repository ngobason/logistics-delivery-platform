import { randomUUID } from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import dotenv from "dotenv";
import { locationBatchSchema, type LiveLocation } from "../src/gps-contract";

dotenv.config({ path: resolve(__dirname, "../../../.env"), quiet: true });
const args = process.argv.slice(2);
function option(name: string, fallback: string) { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1] ?? fallback; }
const shipmentId = option("--shipment", process.env.GPS_SHIPMENT_ID ?? "");
const token = process.env.GPS_DRIVER_TOKEN;
const baseUrl = option("--url", "http://localhost:3000");
const count = Number(option("--count", "60"));
const interval = Number(option("--interval", "3000"));
const offlineCount = Number(option("--offline", "0"));
const file = resolve(option("--buffer", `${shipmentId}.gps-buffer.json`));
type Point = Omit<LiveLocation, "driverId" | "receivedAt">;

async function main() {
  if (!token || !shipmentId) throw new Error("Set GPS_DRIVER_TOKEN and pass --shipment <UUID>");
  if (!Number.isInteger(count) || count < 1 || !Number.isFinite(interval) || interval < 100 ||
      !Number.isInteger(offlineCount) || offlineCount < 0) throw new Error("Invalid count, interval or offline count");
  let pending: Point[] = [];
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(raw)) throw new Error("Invalid offline buffer");
    // Validate in chunks because an offline buffer can exceed one HTTP batch.
    for (let i = 0; i < raw.length; i += 100) {
      pending.push(...locationBatchSchema.parse({ events: raw.slice(i, i + 100) }).events.map(e => ({ ...e, shipmentId: e.shipmentId ?? null })));
    }
    if (pending.some(p => p.shipmentId !== shipmentId)) throw new Error("Buffer belongs to another shipment");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  async function persist() { await writeFile(`${file}.tmp`, JSON.stringify(pending), "utf8"); await rename(`${file}.tmp`, file); }
  async function flush() {
    while (pending.length) {
      const batch = pending.slice(0, 100);
      const events = args.includes("--reverse") ? [...batch].reverse() : batch;
      const body = JSON.stringify({ events });
      const response = await fetch(`${baseUrl}/api/v1/drivers/me/locations`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body, signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      if (args.includes("--duplicate")) {
        // Repeat exactly the same IDs to demonstrate consumer idempotency.
        const duplicate = await fetch(`${baseUrl}/api/v1/drivers/me/locations`, {
          method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body, signal: AbortSignal.timeout(5000),
        });
        if (!duplicate.ok) throw new Error(`Duplicate retry HTTP ${duplicate.status}`);
      }
      pending.splice(0, batch.length);
      await persist();
      console.log(`Accepted ${batch.length} points; offline buffer: ${pending.length}`);
    }
  }
  const sequenceBase = Math.max(Date.now(), ...pending.map(p => p.sequenceNumber));
  for (let i = 0; i < count; i++) {
    if (pending.length >= 5000) throw new Error("Offline buffer full (5000); restore connectivity and rerun");
    const progress = i / Math.max(1, count - 1);
    pending.push({ eventId: randomUUID(), shipmentId, latitude: 21.0285 + 0.0053 * progress,
      longitude: 105.8542 - 0.04 * progress, speedKmh: 25, heading: 278,
      sequenceNumber: sequenceBase + i + 1, recordedAt: new Date().toISOString() });
    await persist();
    if (i >= offlineCount) {
      try { await flush(); } catch (error) { console.log(`Buffered for retry: ${(error as Error).message}`); }
    } else console.log(`Simulated offline: ${pending.length} points buffered`);
    if (i + 1 < count) await delay(interval);
  }
  await flush();
  console.log("Simulation complete. No buffered points remain.");
}
void main().catch(error => { console.error(error.message); process.exitCode = 1; });
