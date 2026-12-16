import { test, expect, type Page } from "@playwright/test";

const shipment = {
  id: "00000000-0000-4000-8000-000000000001", trackingCode: "GPS-ROUTE", recipientName: "Người nhận thử nghiệm",
  recipientPhone: "0900000000", currentStatus: "IN_TRANSIT", driverId: "00000000-0000-4000-8000-000000000002", customerId: "00000000-0000-4000-8000-000000000003",
  pickup: { address: "Hoàn Kiếm", coordinates: { latitude: 21.0285, longitude: 105.8542 } },
  dropoff: { address: "Cầu Giấy", coordinates: { latitude: 21.0338, longitude: 105.8142 } },
  weightKg: 1, version: 3, createdAt: "2026-11-16T10:00:00.000Z", deliveredAt: null as string | null,
};
const location = { eventId: "00000000-0000-4000-8000-000000000011", driverId: shipment.driverId, shipmentId: shipment.id,
  ...shipment.pickup.coordinates, speedKmh: 25, recordedAt: "2026-11-16T10:00:00.000Z",
  receivedAt: "2026-11-16T10:00:00.000Z", sequenceNumber: 1 };
type Snapshot = { currentStatus: string; version: number; complete: boolean; location: typeof location };
type TrackingWindow = Window & { pushTracking: (change: Partial<Snapshot>) => void };

async function openTracking(page: Page, options: { fail?: boolean; missingDestination?: boolean; journeyPaging?: boolean } = {}) {
  await page.clock.install({ time: new Date(location.recordedAt) });
  const requests: string[] = [];
  const journeyRequests: { limit: string | null; cursor: string | null }[] = [];
  const errors: string[] = [];
  const detail = options.missingDestination ? { ...shipment, dropoff: { address: "Cầu Giấy" } } : { ...shipment };
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://router.project-osrm.org/route/v1/driving/**", route => {
    requests.push(route.request().url());
    if (options.fail) return route.fulfill({ status: 503, body: "Unavailable" });
    const [from, to] = new URL(route.request().url()).pathname.split("/").at(-1)!.split(";")
      .map(pair => pair.split(",").map(Number));
    return route.fulfill({ json: { code: "Ok", routes: [{ distance: 4500, duration: 720,
      geometry: { type: "LineString", coordinates: [from, [from[0] - 0.001, from[1]], [from[0] - 0.001, to[1]], to] } }] } });
  });
  await page.route("https://*.tile.openstreetmap.org/**", route => route.fulfill({ contentType: "image/png",
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FZQAAAAASUVORK5CYII=", "base64") }));
  await page.route("**/api/v1/**", route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const offset = Number(url.searchParams.get("offset") ?? 0);

    if (path === "/api/v1/auth/login") {
      return route.fulfill({ json: { accessToken: "mock.route.token", tokenType: "Bearer", expiresIn: 1800,
        user: { id: shipment.customerId, fullName: "Route preview fixture", role: "CUSTOMER" } } });
    }

    if (path.endsWith("/history")) {
      return route.fulfill({
        json: {
          shipmentId: shipment.id,
          events: [],
          total: 0,
          limit: Number(url.searchParams.get("limit") ?? 20),
          offset,
        },
      });
    }

    if (path.endsWith("/journey")) {
      const cursor = url.searchParams.get("cursor");
      journeyRequests.push({ limit: url.searchParams.get("limit"), cursor });
      const firstJourneyPoint = { ...location };
      const secondJourneyPoint = { ...location, eventId: "00000000-0000-4000-8000-000000000012",
        latitude: 21.0290, longitude: 105.8535,
        sequenceNumber: 2, recordedAt: "2026-11-16T10:00:01.000Z", receivedAt: "2026-11-16T10:00:01.000Z" };
      const thirdJourneyPoint = { ...location, eventId: "00000000-0000-4000-8000-000000000013",
        latitude: 21.0295, longitude: 105.8528,
        sequenceNumber: 3, recordedAt: "2026-11-16T10:00:02.000Z", receivedAt: "2026-11-16T10:00:02.000Z" };
      if (options.journeyPaging && cursor === null) {
        return route.fulfill({ json: { shipmentId: shipment.id, points: [firstJourneyPoint], limit: 100, nextCursor: "opaque-page-cursor" } });
      }
      if (options.journeyPaging && cursor === "opaque-page-cursor") {
        const occurrence = journeyRequests.filter(item => item.cursor === cursor).length;
        return route.fulfill({ json: { shipmentId: shipment.id,
          points: occurrence === 1 ? [secondJourneyPoint] : [secondJourneyPoint, thirdJourneyPoint],
          limit: 100, nextCursor: null } });
      }
      return route.fulfill({ json: { shipmentId: shipment.id, points: [], limit: 100, nextCursor: null } });
    }

    return route.fulfill({ json: path.endsWith("/health") ? { status: "ok" }
      : path.endsWith("/shipments") ? { data: [detail], total: 1, limit: 10, offset: 0 } : detail });
  });
  // Keep SSE open so GPS changes exercise the real stream parser without a backend or reconnects.
  await page.addInitScript(({ shipment, location }) => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (typeof input !== "string" || !input.endsWith("/tracking/stream")) return originalFetch(input, init);
      let stopped = false;
      let snapshot = { shipmentId: shipment.id, trackingCode: shipment.trackingCode, driverId: shipment.driverId,
        currentStatus: shipment.currentStatus, version: 3, location, estimatedDeliveryAt: null, stale: false, complete: false };
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          const push = (change: Partial<Snapshot>) => {
            if (stopped) return;
            snapshot = { ...snapshot, ...change };
            controller.enqueue(encoder.encode(`event: ${snapshot.complete ? "complete" : "snapshot"}\ndata: ${JSON.stringify(snapshot)}\n\n`));
            if (snapshot.complete) { stopped = true; controller.close(); }
          };
          (window as unknown as TrackingWindow).pushTracking = push;
          push({});
          init?.signal?.addEventListener("abort", () => { if (!stopped) { stopped = true; controller.close(); } }, { once: true });
        },
        cancel() { stopped = true; },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
  }, { shipment, location });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("route-preview@example.invalid");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("mock-only");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: "Xem", exact: true }).click();
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeVisible();
  return { requests, journeyRequests, errors, options, detail };
}

test("road geometry, destination pin and distance display; GPS reroutes are throttled and stop on completion", async ({ page }, testInfo) => {
  const { requests, errors } = await openTracking(page);
  await expect(page.locator(".planned-route")).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("105.8542,21.0285;105.8142,21.0338");
  expect((await page.locator(".planned-route").getAttribute("d"))!.split("L").length).toBeGreaterThan(2);
  await expect(page.getByText(/Đường đi dự kiến · 4,5 km · khoảng 12 phút/)).toBeVisible();
  await page.getByRole("button", { name: "Điểm giao hàng" }).click();
  await expect(page.getByText("Điểm giao hàng · Cầu Giấy", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close popup" }).click();
  const marker = await page.getByRole("button", { name: "Vị trí tài xế" }).elementHandle();
  for (let i = 1; i <= 4; i++) {
    await page.evaluate(point => (window as unknown as TrackingWindow).pushTracking({ location: point }), {
      ...location, eventId: `point-${i + 1}`, latitude: 21.0285 + i * 0.0003,
      sequenceNumber: i + 1, recordedAt: new Date(Date.parse(location.recordedAt) + i * 1000).toISOString(),
    });
  }
  expect(requests).toHaveLength(1);
  await page.clock.fastForward(15_000);
  await expect.poll(() => requests.length).toBe(2);
  const latestOrigin = new URL(requests[1]).pathname.split("/").at(-1)!.split(";")[0].split(",").map(Number);
  expect(latestOrigin[0]).toBe(105.8542);
  expect(latestOrigin[1]).toBeCloseTo(21.0297, 6);
  expect(await marker!.evaluate(el => el === document.querySelector(".driver-marker"))).toBe(true);
  await page.clock.fastForward(15_000);
  expect(requests).toHaveLength(2);
  await expect(page.getByRole("button", { name: "Điểm giao hàng" })).toBeInViewport();
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeInViewport();
  await page.locator(".tracking-panel").screenshot({ path: testInfo.outputPath("route-desktop.png"), animations: "disabled" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.runFor(100);
  await page.locator(".tracking-map").scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Điểm giao hàng" })).toBeInViewport();
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator(".tracking-panel").screenshot({ path: testInfo.outputPath("route-mobile.png"), animations: "disabled" });
  await page.evaluate(() => (window as unknown as TrackingWindow).pushTracking({ complete: true, currentStatus: "DELIVERED", version: 4 }));
  await expect(page.getByText("Đã kết thúc giao hàng", { exact: true })).toBeVisible();
  await expect(page.locator(".planned-route")).toHaveCount(0);
  await page.clock.fastForward(60_000);
  expect(requests).toHaveLength(2);
  expect(errors).toEqual([]);
});

test("GPS journey uses cursor pages and refreshes the loaded tail from realtime GPS without changing server order", async ({ page }) => {
  const { journeyRequests, errors } = await openTracking(page, { journeyPaging: true });
  await expect.poll(() => journeyRequests.length).toBe(1);
  expect(journeyRequests[0]).toEqual({ limit: "100", cursor: null });
  await page.getByRole("button", { name: "Tải thêm điểm" }).click();
  await expect.poll(() => journeyRequests.length).toBe(2);
  expect(journeyRequests[1]).toEqual({ limit: "100", cursor: "opaque-page-cursor" });
  await expect(page.locator(".gps-journey-line")).toBeVisible();
  await page.evaluate(point => (window as unknown as TrackingWindow).pushTracking({ location: point }), {
    ...location, eventId: "00000000-0000-4000-8000-000000000013",
    latitude: 21.0295, longitude: 105.8528, sequenceNumber: 3,
    recordedAt: "2026-11-16T10:00:02.000Z", receivedAt: "2026-11-16T10:00:02.000Z",
  });
  await expect.poll(() => journeyRequests.length).toBe(3);
  expect(journeyRequests[2]).toEqual({ limit: "100", cursor: "opaque-page-cursor" });
  await expect(page.getByText("3 điểm hợp lệ đã tải · 3 điểm từ server")).toBeVisible();
  expect(errors).toEqual([]);
});

test("routing failure keeps GPS visible without a straight-line fallback, then recovers", async ({ page }) => {
  const { requests, options, errors } = await openTracking(page, { fail: true });
  await expect(page.getByText("Không tải được đường đi dự kiến. Hệ thống sẽ thử lại.")).toBeVisible();
  await expect(page.locator(".planned-route")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeVisible();
  options.fail = false;
  await page.clock.fastForward(15_000);
  await expect(page.locator(".planned-route")).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(errors).toEqual([]);
});

test("missing destination coordinates do not break tracking or send routing requests", async ({ page }) => {
  const { requests, errors } = await openTracking(page, { missingDestination: true });
  await expect(page.getByText("Chưa có tọa độ điểm giao để tính đường đi.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeVisible();
  await page.clock.fastForward(30_000);
  expect(requests).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("driver popup remains clickable when the driver arrives at the destination pin", async ({ page }) => {
  await openTracking(page);
  await expect(page.locator(".planned-route")).toBeVisible();
  await page.evaluate(point => (window as unknown as TrackingWindow).pushTracking({ location: point }), {
    ...location, ...shipment.dropoff.coordinates, eventId: "arrived", speedKmh: 0,
    sequenceNumber: 2, recordedAt: "2026-11-16T10:00:01.000Z",
  });
  await page.getByRole("button", { name: "Vị trí tài xế" }).click();
  await expect(page.getByText("Tài xế · 0 km/h", { exact: true })).toBeVisible();
});

test("SSE status changes refresh shipment details and the list without reopening the shipment", async ({ page }) => {
  const { detail } = await openTracking(page);
  const status = page.locator('.detail-grid > div').filter({ has: page.getByText('Trạng thái', { exact: true }) }).locator('dd');
  await expect(status).toHaveText('Đang vận chuyển');
  detail.currentStatus = 'DELIVERED'; detail.version = 4; detail.deliveredAt = '2026-11-16T10:00:02.000Z';
  await page.evaluate(() => (window as unknown as TrackingWindow).pushTracking({ complete: true, currentStatus: 'DELIVERED', version: 4 }));
  await expect(status).toHaveText('Đã giao');
  await expect(page.getByRole('row').filter({ hasText: shipment.trackingCode }).locator('.status-tag')).toHaveText('Đã giao');
  await expect(page.locator('.detail-grid > div').filter({ has: page.getByText('Phiên bản', { exact: true }) }).locator('dd')).toHaveText('4');
  await expect(page.locator('.detail-grid > div').filter({ has: page.getByText('Ngày giao thành công', { exact: true }) }).locator('dd')).not.toHaveText('—');
});
