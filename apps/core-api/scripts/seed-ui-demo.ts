/** Local, synthetic demo data. Business commands and GPS use the real API.
 * Run: npx tsx scripts/seed-ui-demo.ts --local --live-minutes 30
 * Existing rows/credentials are never reset; create commands use stable demo keys.
 * No JWTs or credentials are printed or written to the manifest.
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import jwt from "jsonwebtoken";

const dataset = "ui-demo-v1";
const api = "http://127.0.0.1:3000";
const root = resolve(__dirname, "../../..");
const args = process.argv.slice(2);
const liveIndex = args.indexOf("--live-minutes");
const liveMinutes = liveIndex < 0 ? 0 : Number(args[liveIndex + 1]);
type Actor = { id: string; role: string };
type Driver = Actor & { driverId: string };
type Coordinates = { latitude: number; longitude: number };
type Shipment = {
  id: string;
  trackingCode: string;
  currentStatus: string;
  version: number;
  driverId: string | null;
  recipientName: string;
  createdAt: string;
  pickup: { address: string; coordinates: Coordinates };
  dropoff: { address: string; coordinates: Coordinates };
};
const plans = [
  "DELIVERED",
  "DELIVERED",
  "DELIVERED",
  "FAILED_DELIVERY",
  "FAILED_DELIVERY",
  "CREATED",
  "CREATED",
  "CREATED",
  "CREATED",
  "ASSIGNED",
  "ASSIGNED",
  "ASSIGNED",
  "PICKED_UP",
  "PICKED_UP",
  "IN_TRANSIT",
  "IN_TRANSIT",
  "IN_TRANSIT",
  "IN_TRANSIT",
];
const destinations = [
  {
    address: "Điểm giao mẫu Ba Đình, Hà Nội",
    coordinates: { latitude: 21.0338, longitude: 105.8142 },
  },
  {
    address: "Điểm giao mẫu Cầu Giấy, Hà Nội",
    coordinates: { latitude: 21.0352, longitude: 105.7912 },
  },
  {
    address: "Điểm giao mẫu Hai Bà Trưng, Hà Nội",
    coordinates: { latitude: 21.005, longitude: 105.857 },
  },
  {
    address: "Điểm giao mẫu Tây Hồ, Hà Nội",
    coordinates: { latitude: 21.061, longitude: 105.824 },
  },
];
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopping = true;
  });

async function main() {
  process.env.DOTENV_QUIET = "true";
  const { pool } = await import("../src/db.js");
  try {
    if (
      !args.includes("--local") ||
      !["127.0.0.1", "localhost"].includes(
        process.env.DB_HOST ?? "127.0.0.1",
      ) ||
      process.env.NODE_ENV === "production"
    )
      throw Error("Requires --local and a non-production localhost database.");
    if (!Number.isFinite(liveMinutes) || liveMinutes < 0 || liveMinutes > 60)
      throw Error("Live minutes must be between 0 and 60.");
    const secret = process.env.JWT_SECRET;
    if (!secret || secret.length < 32)
      throw Error("Local authentication is not configured.");
    const ready = await pool.query(
      "SELECT to_regclass('public.uq_outbox_notification_trigger') IS NOT NULL AS ready",
    );
    if (!ready.rows[0].ready)
      throw Error(
        "Existing migrations 001–005 are required. No migrations are applied by this script.",
      );
    function token(actor: Actor) {
      return jwt.sign({}, secret!, {
        subject: actor.id,
        expiresIn: "2h",
        algorithm: "HS256",
      });
    }
    async function request<T>(
      actor: Actor,
      path: string,
      method = "GET",
      body?: unknown,
      key?: string,
    ): Promise<T> {
      const response = await fetch(`${api}/api/v1${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token(actor)}`,
          "Content-Type": "application/json",
          ...(key ? { "Idempotency-Key": key } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw Error(
          `Demo API ${method} ${path}: HTTP ${response.status} ${typeof error.code === "string" ? error.code : ""}`,
        );
      }
      return (await response.json()) as T;
    }
    async function ensureActor(
      db: Pool,
      email: string,
      fullName: string,
      role: string,
    ): Promise<Actor> {
      await db.query(
        "INSERT INTO users(email,full_name,role,phone) VALUES($1,$2,$3,'0900000000') ON CONFLICT (lower(email)) DO NOTHING",
        [email, fullName, role],
      );
      const found = await db.query(
        "SELECT id, role, is_active FROM users WHERE lower(email)=lower($1)",
        [email],
      );
      if (
        found.rows.length !== 1 ||
        found.rows[0].role !== role ||
        !found.rows[0].is_active
      )
        throw Error(
          "A demo identity conflicts with an existing account. Nothing will be reset.",
        );
      return { id: found.rows[0].id, role };
    }
    const dispatcher = await ensureActor(
      pool,
      "seeder@ui-demo.invalid",
      "Điều phối viên dữ liệu mẫu",
      "DISPATCHER",
    );
    const customers = await Promise.all(
      [1, 2].map((i) =>
        ensureActor(
          pool,
          `customer.${i}@ui-demo.invalid`,
          `Khách hàng mẫu ${i}`,
          "CUSTOMER",
        ),
      ),
    );
    const drivers: Driver[] = [];
    for (let i = 1; i <= 14; i++) {
      const user = await ensureActor(
        pool,
        `driver.${i}@ui-demo.invalid`,
        `Tài xế mẫu ${String(i).padStart(2, "0")}`,
        "DRIVER",
      );
      await pool.query(
        "INSERT INTO drivers(user_id,vehicle_type,license_plate,availability_status) VALUES($1,$2,$3,'AVAILABLE') ON CONFLICT(user_id) DO NOTHING",
        [
          user.id,
          i % 3 ? "MOTORBIKE" : "VAN",
          `DEMO-${String(i).padStart(2, "0")}`,
        ],
      );
      const found = await pool.query(
        "SELECT id FROM drivers WHERE user_id=$1",
        [user.id],
      );
      drivers.push({ ...user, driverId: found.rows[0].id });
    }
    const shipments: Shipment[] = [];
    let activeDriver = 0;
    for (const [index, target] of plans.entries()) {
      const key = `${dataset}-create-${String(index + 1).padStart(2, "0")}`;
      const existing = await pool.query(
        "SELECT shipment_id FROM shipment_events WHERE idempotency_key=$1 AND event_type='SHIPMENT_CREATED'",
        [key],
      );
      if (existing.rows.length) {
        shipments.push(
          await request<Shipment>(
            dispatcher,
            `/shipments/${existing.rows[0].shipment_id}`,
          ),
        );
        if (!["CREATED", "DELIVERED", "FAILED_DELIVERY"].includes(target))
          activeDriver++;
        continue;
      }
      const deadline =
        target === "IN_TRANSIT" && index === 17
          ? 30_000
          : (30 + index * 10) * 60_000;
      let shipment = await request<Shipment>(
        dispatcher,
        "/shipments",
        "POST",
        {
          customerId: customers[index % 2].id,
          recipientName: `Người nhận mẫu ${String(index + 1).padStart(2, "0")}`,
          recipientPhone: "0900000000",
          pickup: {
            address: "Điểm lấy mẫu Hoàn Kiếm, Hà Nội",
            coordinates: { latitude: 21.0285, longitude: 105.8542 },
          },
          dropoff: destinations[index % destinations.length],
          weightKg: Number((0.5 + (index % 7) * 0.75).toFixed(2)),
          promisedDeliveryAt: new Date(Date.now() + deadline).toISOString(),
        },
        key,
      );
      if (target !== "CREATED") {
        const terminal = target === "DELIVERED" || target === "FAILED_DELIVERY";
        const driver = drivers[terminal ? index : activeDriver++];
        shipment = await request<Shipment>(
          dispatcher,
          `/shipments/${shipment.id}/assignment`,
          "PATCH",
          { driverId: driver.driverId, expectedVersion: shipment.version },
          `${dataset}-assign-${index + 1}`,
        );
        const steps = ["ASSIGNED", "PICKED_UP", "IN_TRANSIT", "DELIVERED"];
        const end = target === "FAILED_DELIVERY" ? 3 : steps.indexOf(target);
        for (let step = 1; step <= end; step++) {
          const next =
            target === "FAILED_DELIVERY" && step === end
              ? "FAILED_DELIVERY"
              : steps[step];
          shipment = await request<Shipment>(
            driver,
            `/shipments/${shipment.id}/status`,
            "PATCH",
            {
              newStatus: next,
              expectedVersion: shipment.version,
              ...(next === "FAILED_DELIVERY"
                ? {
                    reason:
                      index === 3
                        ? "Dữ liệu mẫu: người nhận hẹn giao lại."
                        : "Dữ liệu mẫu: chưa liên hệ được người nhận.",
                  }
                : {}),
            },
            `${dataset}-status-${index + 1}-${next}`,
          );
        }
      }
      shipments.push(shipment);
      console.log(
        `Demo ${index + 1}/${plans.length}: ${shipment.trackingCode} ${shipment.currentStatus}`,
      );
    }
    const byDriver = new Map(
      drivers.map((driver) => [driver.driverId, driver]),
    );
    const tracking = shipments.filter(
      (shipment) =>
        shipment.currentStatus === "IN_TRANSIT" &&
        shipment.driverId &&
        byDriver.has(shipment.driverId),
    );
    let sequence = Date.now();
    async function emit(shipment: Shipment, progress: number, count = 1) {
      const driver = byDriver.get(shipment.driverId!)!;
      const started = Date.parse(shipment.createdAt);
      const now = Date.now();
      const events = Array.from({ length: count }, (_, i) => {
        const fraction = count === 1 ? progress : (progress * (i + 1)) / count;
        return {
          eventId: randomUUID(),
          shipmentId: shipment.id,
          latitude:
            shipment.pickup.coordinates.latitude +
            (shipment.dropoff.coordinates.latitude -
              shipment.pickup.coordinates.latitude) *
              fraction,
          longitude:
            shipment.pickup.coordinates.longitude +
            (shipment.dropoff.coordinates.longitude -
              shipment.pickup.coordinates.longitude) *
              fraction,
          recordedAt: new Date(
            Math.max(started + 1, now - (count - i - 1) * 100),
          ).toISOString(),
          sequenceNumber: ++sequence,
          speedKmh: 25,
          heading: 275,
        };
      });
      await request(driver, "/drivers/me/locations", "POST", { events });
    }
    for (const [i, shipment] of tracking.entries())
      await emit(shipment, i === 0 ? 0.95 : 0.3 + i * 0.1, 12);
    for (let attempt = 0; tracking.length && attempt < 40; attempt++) {
      const result = await pool.query(
        "SELECT count(*)::int AS count FROM driver_latest_locations WHERE shipment_id=ANY($1::uuid[])",
        [tracking.map((s) => s.id)],
      );
      if (result.rows[0].count === tracking.length) break;
      if (attempt === 39)
        throw Error(
          "Demo shipments exist, but GPS Worker has not persisted the points. Start worker:gps and rerun.",
        );
      await delay(500);
    }
    const counts: Record<string, number> = {};
    for (const shipment of shipments)
      counts[shipment.currentStatus] =
        (counts[shipment.currentStatus] ?? 0) + 1;
    const gps = await pool.query(
      "SELECT count(*)::int AS count FROM driver_location_history WHERE shipment_id=ANY($1::uuid[])",
      [shipments.map((s) => s.id)],
    );
    const available = await pool.query(
      "SELECT count(*)::int AS count FROM drivers WHERE id=ANY($1::uuid[]) AND availability_status='AVAILABLE'",
      [drivers.map((d) => d.driverId)],
    );
    // Persist only synthetic identities and row references, never credentials or JWTs.
    await mkdir(resolve(root, "reports"), { recursive: true });
    await writeFile(
      resolve(root, "reports/ui-demo-manifest.json"),
      JSON.stringify(
        {
          dataset,
          seededAt: new Date().toISOString(),
          counts,
          availableDrivers: available.rows[0].count,
          gpsPoints: gps.rows[0].count,
          customers,
          dispatcherId: dispatcher.id,
          shipments: shipments.map((s) => ({
            id: s.id,
            trackingCode: s.trackingCode,
            status: s.currentStatus,
            recipientName: s.recipientName,
          })),
        },
        null,
        2,
      ),
    );
    console.log(
      `Dataset ready: ${shipments.length} demo shipments, ${available.rows[0].count} available demo drivers, ${gps.rows[0].count} GPS points. Existing data preserved.`,
    );
    console.log(JSON.stringify(counts));
    if (liveMinutes && tracking.length) {
      console.log(
        `Refreshing demo GPS every 10 seconds for up to ${liveMinutes} minutes. Stop with Ctrl+C; the dataset remains.`,
      );
      const until = Date.now() + liveMinutes * 60_000;
      let tick = 0;
      while (!stopping && Date.now() < until) {
        await delay(10_000);
        if (stopping) break;
        for (const [i, shipment] of tracking.entries()) {
          const current = await pool.query(
            "SELECT current_status, driver_id FROM shipments WHERE id=$1",
            [shipment.id],
          );
          if (
            current.rows[0]?.current_status !== "IN_TRANSIT" ||
            current.rows[0].driver_id !== shipment.driverId
          )
            continue;
          const base = i === 0 ? 0.95 : 0.3 + i * 0.1;
          try {
            await emit(shipment, Math.min(0.98, base + (tick % 40) * 0.001));
          } catch {
            console.error(
              "A demo GPS refresh failed; will retry on the next interval.",
            );
          }
        }
        tick++;
      }
    }
  } finally {
    await pool.end();
  }
}
void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Demo seed failed");
  process.exitCode = 1;
});
