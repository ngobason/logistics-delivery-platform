import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { prepareGpsSchema } from "../helpers/prepare-gps-schema";
import { resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import jwt from "jsonwebtoken";
import { gpsTestEnv, isolatedBrowser } from "../gps-test-env";
import { hashPassword } from "../../src/password";

Object.assign(process.env, gpsTestEnv);
const { pool } = require("../../src/db") as typeof import("../../src/db");
const { redis, connectRedis, closeTrackingCache } = require("../../src/tracking-cache") as typeof import("../../src/tracking-cache");
const apiBase = "http://127.0.0.1:3101";
const deliveryCoordinates = { latitude: 21.0338, longitude: 105.8142 };
type Fixture = { users: string[]; driverId: string; shipmentId: string; trackingCode: string;
  customerPassword: string;
  customerToken: string; driverToken: string; dispatcherToken: string; otherToken: string };
let fixture: Fixture | undefined;
let worker: ChildProcess | undefined;

async function api(path: string, token: string, method = "GET", body?: unknown) {
  const response = await fetch(apiBase + path, { method, headers: {
    Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID(),
  }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  const data = await response.json();
  expect(response.ok, JSON.stringify(data)).toBe(true);
  return data;
}

test.beforeAll(async () => {
  if (isolatedBrowser) {
    expect(pool.options.host).toBe("127.0.0.1");
    expect(Number(pool.options.port)).toBe(55434);
    expect(pool.options.database).toBe(gpsTestEnv.POSTGRES_DB);
    expect(process.env.REDIS_URL).toBe("redis://127.0.0.1:56380");
    expect(new URL(process.env.RABBITMQ_URL!).port).toBe("55674");
    expect(process.env.AI_ETA_ENABLED).toBe("false");
  }
  await prepareGpsSchema(pool);
  await connectRedis();
  if (process.env.GPS_E2E_CONTAINERS === "1") return;
  worker = spawn(process.execPath, ["dist/gps-worker.js"], { cwd: resolve(__dirname, "../.."),
    env: { ...process.env, ...gpsTestEnv }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error("GPS worker did not become ready")), 15_000);
    worker!.stdout!.on("data", chunk => {
      if (chunk.toString().includes("GPS worker consuming")) { clearTimeout(timer); resolveReady(); }
    });
    worker!.once("exit", code => { clearTimeout(timer); reject(new Error(`GPS worker exited: ${code}`)); });
  });
});

test.beforeEach(async ({ page }) => {
  // Routing, like map tiles, must not depend on a public service in CI.
  await page.route("https://router.project-osrm.org/route/v1/driving/**", route => {
    const [from, to] = new URL(route.request().url()).pathname.split("/").at(-1)!.split(";")
      .map(pair => pair.split(",").map(Number));
    return route.fulfill({ json: { code: "Ok", routes: [{ distance: 4500, duration: 720,
      geometry: { type: "LineString", coordinates: [from, [from[0], to[1]], to] } }] } });
  });
  // CI remains independent of the basemap; opt in to live tiles for visual reports.
  if (process.env.GPS_E2E_LIVE_TILES !== "1") {
    await page.route("https://*.tile.openstreetmap.org/**", route => route.fulfill({
      contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FZQAAAAASUVORK5CYII=", "base64"),
    }));
  }
  const users = Array.from({ length: 4 }, () => randomUUID());
  const driverId = randomUUID();
  const token = (sub: string) => jwt.sign({}, gpsTestEnv.JWT_SECRET, { subject: sub, expiresIn: 600 });
  const customerPassword = randomUUID();
  fixture = { users, driverId, shipmentId: "", trackingCode: "", customerPassword, customerToken: token(users[0]),
    driverToken: token(users[1]), dispatcherToken: token(users[2]), otherToken: token(users[3]) };
  for (const [i, id] of users.entries()) await pool.query(
    "INSERT INTO users(id,full_name,email,role,password_hash) VALUES($1,'GPS Browser E2E',$2,$3,$4)",
    [id, `${id}@gps-browser.test.invalid`, ["CUSTOMER", "DRIVER", "DISPATCHER", "CUSTOMER"][i],
      i === 0 ? await hashPassword(customerPassword) : null]);
  await pool.query("INSERT INTO drivers(id,user_id,availability_status) VALUES($1,$2,'AVAILABLE')", [driverId, users[1]]);
  const shipment = await api("/api/v1/shipments", fixture.customerToken, "POST", {
    recipientName: "GPS Browser Recipient", recipientPhone: "0900000000", weightKg: 1,
    pickup: { address: "Điểm lấy hàng E2E", coordinates: { latitude: 21.0285, longitude: 105.8542 } },
    dropoff: { address: "Điểm giao hàng E2E", coordinates: deliveryCoordinates },
  });
  fixture.shipmentId = shipment.id; fixture.trackingCode = shipment.trackingCode;
  const path = `/api/v1/shipments/${shipment.id}`;
  await api(path + "/assignment", fixture.dispatcherToken, "PATCH", { driverId, expectedVersion: 0 });
  await api(path + "/status", fixture.driverToken, "PATCH", { newStatus: "PICKED_UP", expectedVersion: 1 });
  await api(path + "/status", fixture.driverToken, "PATCH", { newStatus: "IN_TRANSIT", expectedVersion: 2 });
});

test.afterEach(async () => {
  if (!fixture) return;
  const { shipmentId, driverId, users } = fixture;
  await redis.del(`tracking:driver:${driverId}`);
  await redis.zRem("drivers:active_locations", driverId); await redis.zRem("drivers:location_times", driverId);
  await pool.query("DELETE FROM driver_latest_locations WHERE driver_id=$1", [driverId]);
  await pool.query("DELETE FROM driver_location_history WHERE driver_id=$1", [driverId]);
  await pool.query("DELETE FROM gps_processed_events WHERE driver_id=$1", [driverId]);
  if (shipmentId) {
    await pool.query("DELETE FROM outbox_messages WHERE shipment_id=$1", [shipmentId]);
    await pool.query("DELETE FROM shipment_events WHERE shipment_id=$1", [shipmentId]);
    await pool.query("DELETE FROM shipments WHERE id=$1", [shipmentId]);
  }
  await pool.query("DELETE FROM drivers WHERE id=$1", [driverId]);
  await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [users]);
  fixture = undefined;
});

test.afterAll(async () => {
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    const stopped = once(worker, "exit"); worker.kill(); await stopped;
  }
  await closeTrackingCache(); await pool.end();
});

async function openTracking(page: Page) {
  const f = fixture!;
  await page.goto("/");
  const loginButton = page.getByRole("button", { name: "Đăng nhập", exact: true });
  await expect(loginButton).toBeEnabled();
  const health = await page.request.get(new URL("/api/v1/health", page.url()).toString());
  expect(health.status()).toBe(200);
  expect(await health.json()).toMatchObject({ status: "ok", service: "core-api" });
  await page.getByLabel("Email", { exact: true }).fill(`${f.users[0]}@gps-browser.test.invalid`);
  await page.getByLabel("Mật khẩu", { exact: true }).fill(f.customerPassword);
  const loginResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/auth/login" && response.request().method() === "POST");
  await loginButton.click();
  expect((await loginResponse).status()).toBe(200);
  await page.getByRole("row").filter({ hasText: f.trackingCode }).getByRole("button", { name: "Xem", exact: true }).click();
  await expect(page.getByText("Đang cập nhật", { exact: true })).toBeVisible();
  await expect(page.locator(".tracking-panel .status-tag")).toHaveText("Đang vận chuyển");
  await expect(page.locator(".tracking-panel .status-tag")).toHaveClass(/status-in_transit/);
}

async function sendPoint(speedKmh: number, assigned = true,
  coordinates = { latitude: 21.03, longitude: 105.83 }) {
  const f = fixture!;
  const event = { eventId: randomUUID(), shipmentId: assigned ? f.shipmentId : null,
    ...coordinates, speedKmh, heading: 278,
    sequenceNumber: Date.now(), recordedAt: new Date().toISOString() };
  await api("/api/v1/drivers/me/locations", f.driverToken, "POST", { events: [event] });
  await expect.poll(async () => (await pool.query("SELECT count(*)::int n FROM gps_processed_events WHERE event_id=$1", [event.eventId])).rows[0].n).toBe(1);
  if (assigned) await expect.poll(async () => (await pool.query(`
    SELECT count(*)::int n
    FROM driver_latest_locations gps
    JOIN driver_location_history history ON history.gps_event_id=gps.event_id
      AND history.driver_id=gps.driver_id AND history.shipment_id=gps.shipment_id
      AND history.recorded_at=gps.recorded_at AND history.sequence_number=gps.sequence_number
    WHERE gps.driver_id=$1 AND gps.shipment_id=$2 AND gps.event_id=$3`,
    [f.driverId, f.shipmentId, event.eventId])).rows[0].n).toBe(1);
  return event;
}

async function captureTracking(page: Page, path: string) {
  await page.setViewportSize({ width: 1280, height: 1000 });
  const panel = page.locator(".tracking-panel");
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeInViewport({ ratio: 1 });
  // Wait for the map's pan/fade and visible tiles, so the report captures the
  // settled web UI rather than a partially painted frame after reconnect.
  await page.evaluate(() => new Promise<void>(resolveFrame => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()));
  }));
  await expect(page.locator(".tracking-map.leaflet-pan-anim, .tracking-map.leaflet-zoom-anim")).toHaveCount(0);
  if (process.env.GPS_E2E_LIVE_TILES === "1") {
    await page.waitForFunction(() => {
      const bounds = document.querySelector(".tracking-map")!.getBoundingClientRect();
      const tiles = Array.from(document.querySelectorAll<HTMLImageElement>(".tracking-map .leaflet-tile"));
      const visible = tiles.filter(tile => {
        const rect = tile.getBoundingClientRect();
        return rect.right > bounds.left && rect.left < bounds.right && rect.bottom > bounds.top && rect.top < bounds.bottom;
      });
      return visible.length > 0 && visible.every(tile => tile.complete && tile.naturalWidth > 0 && Number(getComputedStyle(tile).opacity) === 1);
    });
  }
  await panel.screenshot({ path, animations: "disabled" });
}

test("core lifecycle + offline/reversed/duplicate simulator reaches the actual React tracking map", async ({ page }, testInfo) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await openTracking(page);
  const detailUrl = page.url();
  const restored = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/auth/session");
  await page.reload();
  expect((await restored).status()).toBe(200);
  await expect(page).toHaveURL(detailUrl);
  await expect(page.getByText("Đang cập nhật", { exact: true })).toBeVisible();
  await sendPoint(10);
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeVisible();
  await expect(page.locator(".planned-route")).toBeVisible();
  await expect(page.getByRole("button", { name: "Điểm giao hàng" })).toBeVisible();
  await page.getByRole("button", { name: "Vị trí tài xế" }).click();
  await expect(page.getByText(/Tài xế · 10 km\/h/)).toBeVisible();
  const f = fixture!;
  const simulation = spawn(process.execPath, ["--import", "tsx", "scripts/gps-simulator.ts", "--shipment", f.shipmentId,
    "--url", apiBase, "--count", "5", "--interval", "100", "--offline", "2", "--duplicate", "--reverse",
    "--buffer", testInfo.outputPath("offline.gps-buffer.json")], {
    cwd: resolve(__dirname, "../.."), env: { ...process.env, ...gpsTestEnv, GPS_DRIVER_TOKEN: f.driverToken },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let output = ""; simulation.stdout!.on("data", data => { output += data; }); simulation.stderr!.on("data", data => { output += data; });
  const [code] = await once(simulation, "exit"); expect(code, output).toBe(0);
  await expect.poll(async () => (await pool.query("SELECT count(*)::int n FROM driver_location_history WHERE shipment_id=$1", [f.shipmentId])).rows[0].n).toBe(6);
  await expect(page.getByText(/Tài xế · 25 km\/h/)).toBeVisible();
  expect(JSON.parse(await readFile(testInfo.outputPath("offline.gps-buffer.json"), "utf8"))).toEqual([]);
  expect((await api(`/api/v1/shipments/${f.shipmentId}`, f.customerToken)).version).toBe(3);
  expect((await pool.query("SELECT count(*)::int n FROM shipment_events WHERE shipment_id=$1", [f.shipmentId])).rows[0].n).toBe(4);
  const { rows: outbox } = await pool.query<{
    event_type: string; routing_key: string; shipment_version: number; to_status: string | null; occurred_at: Date;
  }>(`
    SELECT event_type, routing_key, (payload->>'shipmentVersion')::int AS shipment_version,
           payload->'data'->>'toStatus' AS to_status, (payload->>'occurredAt')::timestamptz AS occurred_at
    FROM outbox_messages WHERE shipment_id=$1
    ORDER BY shipment_version`, [f.shipmentId]);
  const lifecycle = outbox.filter(row => row.routing_key.startsWith("shipment."));
  expect(lifecycle.map(({ event_type, shipment_version, to_status }) => [event_type, shipment_version, to_status])).toEqual([
    ["SHIPMENT_CREATED", 0, null],
    ["DRIVER_ASSIGNED", 1, null],
    ["SHIPMENT_STATUS_CHANGED", 2, "PICKED_UP"],
    ["SHIPMENT_STATUS_CHANGED", 3, "IN_TRANSIT"],
  ]);

  // The simulator ends at the dropoff. Its duplicate submissions must still leave one trigger.
  const triggers = outbox.filter(row => !row.routing_key.startsWith("shipment."));
  expect(triggers).toMatchObject([{
    event_type: "NOTIFICATION_NEAR_DESTINATION",
    routing_key: "notification.trigger.near_destination",
    shipment_version: 3,
  }]);
  const { rows: [eligibility] } = await pool.query<{
    current_status: string; driver_id: string; promised_delivery_at: Date | null; distance_metres: number; age_seconds: number;
  }>(`
    SELECT s.current_status, s.driver_id, s.promised_delivery_at,
           ST_Distance(h.location, s.dropoff_geom) AS distance_metres,
           EXTRACT(EPOCH FROM ($2::timestamptz - gps.recorded_at))::double precision AS age_seconds
    FROM shipments s
    JOIN driver_latest_locations gps ON gps.driver_id=s.driver_id AND gps.shipment_id=s.id
    JOIN driver_location_history h ON h.gps_event_id=gps.event_id AND h.recorded_at=gps.recorded_at
    WHERE s.id=$1`, [f.shipmentId, triggers[0].occurred_at]);
  expect(eligibility).toMatchObject({ current_status: "IN_TRANSIT", driver_id: f.driverId, promised_delivery_at: null });
  expect(eligibility.distance_metres).toBeLessThan(1000);
  expect(eligibility.age_seconds).toBeGreaterThanOrEqual(0);
  expect(eligibility.age_seconds).toBeLessThanOrEqual(30);
  if (process.env.GPS_E2E_LIVE_TILES === "1") {
    await expect(page.locator(".tracking-map .leaflet-tile-loaded").first()).toBeVisible();
  }
  await captureTracking(page, testInfo.outputPath("gps-live.png"));
  await page.screenshot({ path: testInfo.outputPath("gps-desktop.png"), fullPage: true });
  for (const width of process.env.GPS_E2E_DESKTOP_ONLY === "1" ? [] : [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator(".tracking-panel .status-tag")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`gps-mobile-${width}.png`), fullPage: true });
  }
  expect(errors).toEqual([]);
});

for (const terminal of ["DELIVERED", "FAILED_DELIVERY"] as const) {
  test(`browser reconnects and freezes GPS after shared Core API marks ${terminal}`, async ({ page, context }, testInfo) => {
    await openTracking(page); await sendPoint(12);
    await page.getByRole("button", { name: "Vị trí tài xế" }).click();
    await expect(page.getByText(/Tài xế · 12 km\/h/)).toBeVisible();
    await context.setOffline(true);
    const newer = await sendPoint(37, true, terminal === "DELIVERED" ? deliveryCoordinates : undefined);
    await context.setOffline(false);
    await expect(page.getByText("Đang cập nhật", { exact: true })).toBeVisible();
    await expect(page.getByText(/Tài xế · 37 km\/h/)).toBeVisible();
    await captureTracking(page, testInfo.outputPath("gps-reconnected.png"));
    const f = fixture!; const path = `/api/v1/shipments/${f.shipmentId}`;
    if (terminal === "DELIVERED") {
      const { rows: [confirmation] } = await pool.query<{ distance_metres: number }>(`
        SELECT ST_Distance(history.location, s.dropoff_geom) AS distance_metres
        FROM shipments s
        JOIN driver_latest_locations gps ON gps.driver_id=s.driver_id AND gps.shipment_id=s.id
        JOIN driver_location_history history ON history.gps_event_id=gps.event_id
          AND history.driver_id=gps.driver_id AND history.shipment_id=gps.shipment_id
          AND history.recorded_at=gps.recorded_at AND history.sequence_number=gps.sequence_number
        WHERE s.id=$1 AND gps.event_id=$2 AND s.driver_id=$3 AND s.current_status='IN_TRANSIT'`,
        [f.shipmentId, newer.eventId, f.driverId]);
      expect(confirmation).toBeDefined();
      expect(confirmation!.distance_metres).toBeLessThanOrEqual(100);
    }
    await api(path + "/status", f.driverToken, "PATCH", { newStatus: terminal, expectedVersion: 3,
      ...(terminal === "FAILED_DELIVERY" ? { reason: "GPS E2E: recipient unavailable" } : {}) });
    await expect(page.getByText("Đã kết thúc giao hàng", { exact: true })).toBeVisible();
    await expect(page.locator(".planned-route")).toHaveCount(0);
    await expect(page.locator(".tracking-panel .status-tag")).toHaveText(terminal === "DELIVERED" ? "Đã giao" : "Giao thất bại");
    await expect(page.locator(".tracking-panel .status-tag")).toHaveClass(new RegExp(`status-${terminal.toLowerCase()}`));
    await sendPoint(88, false);
    const frozen = await api(path + "/tracking", f.customerToken);
    expect(frozen.complete).toBe(true); expect(frozen.location.eventId).toBe(newer.eventId);
    await expect(page.getByText(/Tài xế · 37 km\/h/)).toBeVisible();
    const forbidden = await fetch(apiBase + path + "/tracking", { headers: { Authorization: `Bearer ${f.otherToken}` } });
    expect(forbidden.status).toBe(403);
    await captureTracking(page, testInfo.outputPath(`gps-${terminal.toLowerCase()}.png`));
  });
}
