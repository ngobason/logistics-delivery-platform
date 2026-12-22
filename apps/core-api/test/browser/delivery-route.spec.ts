import { test, expect, type Page, type Request, type Response } from "@playwright/test";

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
type SnapshotEta = { estimatedDeliveryAt: string; etaSource: "rule" | "ai"; etaObservedAt: string };
type Snapshot = Partial<SnapshotEta> & { currentStatus: string; version: number; complete: boolean; location: typeof location };
type TrackingWindow = Window & { pushTracking: (change: Partial<Snapshot>) => void };

async function openTracking(page: Page, options: { fail?: boolean; missingDestination?: boolean; journeyPaging?: boolean; initialEta?: SnapshotEta; azure?: boolean; mapFail?: boolean } = {}) {
  await page.clock.install({ time: new Date(location.recordedAt) });
  const requests: string[] = [];
  const mapsRequests: string[] = [];
  const journeyRequests: { limit: string | null; cursor: string | null }[] = [];
  const errors: string[] = [];
  const detail = { ...shipment, ...options.initialEta,
    dropoff: options.missingDestination ? { address: "Cầu Giấy" } : shipment.dropoff };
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

    if (path.startsWith("/api/v1/maps/") && options.azure) {
      mapsRequests.push(url.pathname + url.search);
      if (route.request().headers().authorization !== "Bearer mock.route.token") return route.fulfill({ status: 401 });
      if (path === "/api/v1/maps/route") {
        requests.push(path);
        if (options.fail) return route.fulfill({ status: 503 });
        const { origin, destination } = route.request().postDataJSON();
        return route.fulfill({ json: {
          positions: [[origin.latitude, origin.longitude], [origin.latitude, destination.longitude],
            [destination.latitude, destination.longitude]], distanceMeters: 4500, durationSeconds: 720,
        } });
      }
      if (options.mapFail) return route.fulfill({ status: 503 });
      if (path === "/api/v1/maps/attribution") {
        return route.fulfill({ json: { copyrights: [`<a>&copy; Maps fixture Z${url.searchParams.get("zoom")}</a>`] } });
      }
      return route.fulfill({ contentType: "image/png", body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAAAAAB5Gfe6AAAAVElEQVR42u3BAQEAAACAkP6v7ggKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGAEPAAEccgnDAAAAAElFTkSuQmCC", "base64") });
    }
    if (path === "/api/v1/auth/session") return route.fulfill({ status: 401, json: {} });
    if (path === "/api/v1/notifications") return route.fulfill({ json: { data: [], unreadCount: 0 } });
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
  await page.addInitScript(({ shipment, location, initialEta }) => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (typeof input !== "string" || !input.endsWith("/tracking/stream")) return originalFetch(input, init);
      let stopped = false;
      let snapshot = { shipmentId: shipment.id, trackingCode: shipment.trackingCode, driverId: shipment.driverId,
        currentStatus: shipment.currentStatus, version: 3, location, estimatedDeliveryAt: null, ...initialEta, stale: false, complete: false };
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
  }, { shipment, location, initialEta: options.initialEta });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("route-preview@example.invalid");
  await page.getByLabel("Mật khẩu", { exact: true }).fill("mock-only");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
  await page.getByRole("button", { name: "Xem", exact: true }).click();
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeVisible();
  return { requests, mapsRequests, journeyRequests, errors, options, detail };
}

test("Azure Maps uses authenticated raster tiles and attribution in both Leaflet views", async ({ page }) => {
  test.skip(process.env.MAPS_BROWSER_FIXTURE !== "1", "Run the isolated Azure Maps browser configuration");
  const external: string[] = [];
  const geocoding: string[] = [];
  const consoleErrors: string[] = [];
  page.on("console", message => {
    if (message.type() === "error" && /TypeError|ReferenceError|Uncaught/.test(message.text())) consoleErrors.push(message.text());
  });
  page.on("request", request => {
    if (request.url().startsWith("https://")) external.push(request.url());
    if (request.url().includes("/api/v1/geocode/")) geocoding.push(request.url());
  });
  await page.route("https://**/*", route => route.abort());
  const options = { azure: true, journeyPaging: true, mapFail: false };
  const { mapsRequests, requests, errors } = await openTracking(page, options);
  const trackingMap = page.locator(".tracking-map");
  const attribution = trackingMap.locator(".leaflet-control-attribution");
  await expect(trackingMap.locator("img.leaflet-tile-loaded[src^='blob:']").first()).toBeVisible();
  await expect(attribution).toContainText("© Maps fixture Z");
  await expect(page.locator(".planned-route")).toBeVisible();
  expect(requests).toEqual(["/api/v1/maps/route"]);
  await page.getByRole("button", { name: "Tải thêm điểm" }).click();
  await expect(page.locator(".gps-journey-line")).toBeVisible();
  const oldAttribution = await attribution.textContent();
  await trackingMap.locator(".leaflet-control-zoom-in").click();
  await expect.poll(() => attribution.textContent()).not.toBe(oldAttribution);
  await expect(trackingMap.locator("img.leaflet-tile-loaded[src^='blob:']").first()).toBeVisible();
  expect(mapsRequests.filter(path => path.startsWith("/api/v1/maps/attribution?")).length).toBeGreaterThan(1);

  options.mapFail = true;
  await trackingMap.locator(".leaflet-control-zoom-out").click();
  await expect(page.getByText(/Không tải được nền bản đồ/)).toBeVisible();
  await expect(page.locator(".gps-journey-line")).toBeVisible();
  await expect(page.getByRole("button", { name: "Vị trí tài xế" })).toBeVisible();
  await expect(page.locator(".planned-route")).toBeVisible();

  options.mapFail = false;
  await page.getByRole("link", { name: "Tạo vận đơn" }).click();
  const picker = page.locator(".location-picker-map");
  await expect(picker.locator("img.leaflet-tile-loaded[src^='blob:']").first()).toBeVisible();
  await expect(picker.locator(".leaflet-control-attribution")).toContainText("© Maps fixture Z");
  const latitude = page.getByLabel(/Vĩ độ điểm lấy/);
  const startLatitude = await latitude.inputValue();
  await picker.click({ position: { x: 80, y: 90 } });
  await expect.poll(() => latitude.inputValue()).not.toBe(startLatitude);
  const clickedLatitude = await latitude.inputValue();
  const marker = picker.locator("[title='Điểm lấy hàng']");
  const box = await marker.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 30, box!.y + box!.height / 2 + 35, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => latitude.inputValue()).not.toBe(clickedLatitude);
  await page.getByLabel(/Địa chỉ lấy hàng/).fill("Địa chỉ nhập thủ công");
  await expect(page.getByLabel(/Địa chỉ lấy hàng/)).toHaveValue("Địa chỉ nhập thủ công");
  expect(geocoding).toEqual([]);
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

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
  const journey = page.getByRole("region", { name: "Hành trình GPS thực tế" });
  await expect(journey.getByText("3 điểm hợp lệ đã tải · 3 điểm đã nhận", { exact: true })).toBeVisible();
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

test("terminal SSE recovers detail, history and list after a failed and stale read", async ({ page }) => {
  const listPath = "/api/v1/shipments";
  const detailPath = `${listPath}/${shipment.id}`;
  const isListRequest = (request: Request) => request.method() === "GET" && new URL(request.url()).pathname === listPath;
  const isDetailResponse = (response: Response) => response.request().method() === "GET" && new URL(response.url()).pathname === detailPath;
  let listRequests = 0;
  let historyRequests = 0;
  page.on("request", request => {
    if (isListRequest(request)) listRequests += 1;
    if (new URL(request.url()).pathname === `${detailPath}/history`) historyRequests += 1;
  });
  const pushSnapshot = (change: Partial<Snapshot>) =>
    page.evaluate(update => (window as unknown as TrackingWindow).pushTracking(update), change);
  const waitForRender = () => page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
  const initialEta: SnapshotEta = {
    estimatedDeliveryAt: "2026-11-16T10:12:00.000Z", etaSource: "rule", etaObservedAt: location.recordedAt,
  };
  // Let the refresh from the initial SSE snapshot finish before changing the fixture.
  let initialDetailResponses = 0;
  const [initialRefresh, { detail }] = await Promise.all([
    page.waitForResponse(response => {
      if (!isDetailResponse(response)) return false;
      initialDetailResponses += 1;
      return initialDetailResponses === 2;
    }),
    openTracking(page, { initialEta }),
  ]);
  expect(await initialRefresh.json()).toMatchObject({ id: shipment.id, version: 3 });
  await page.clock.setFixedTime(new Date(location.recordedAt));

  const detailRegion = page.getByRole("region", { name: "Chi tiết vận đơn" });
  const status = detailRegion.locator(".detail-heading .status-tag");
  const deliveredDate = detailRegion.locator(".detail-grid > div").filter({
    has: page.getByText("Ngày giao thành công", { exact: true }),
  }).locator("dd");
  await expect(status).toHaveText("Đang vận chuyển");
  await expect(deliveredDate).toHaveText("—");
  expect(listRequests).toBe(1);
  await expect(detailRegion.getByText("0 sự kiện")).toBeVisible();
  await pushSnapshot({ location: { ...location, sequenceNumber: location.sequenceNumber + 1 } });
  await waitForRender();
  expect(historyRequests).toBe(1);

  const assessment = detailRegion.getByRole("region", { name: "Thời gian giao hàng" });
  for (const estimatedDeliveryAt of ["2026-11-16T10:12:05.000Z", "2026-11-16T10:12:10.000Z"]) {
    detail.estimatedDeliveryAt = estimatedDeliveryAt;
    const [response] = await Promise.all([
      page.waitForResponse(isDetailResponse),
      pushSnapshot({ estimatedDeliveryAt }),
    ]);
    expect(await response.json()).toMatchObject({ version: 3, etaObservedAt: location.recordedAt, estimatedDeliveryAt });
    const formattedEta = await page.evaluate(eta => new Date(eta).toLocaleString("vi-VN"), estimatedDeliveryAt);
    await expect(assessment).toContainText(formattedEta);
    expect(listRequests).toBe(1);
    expect(historyRequests).toBe(1);
  }

  const rejectedDetail = { ...detail, recipientName: "Unexpected refresh payload" };
  const invalidResponses = [
    { status: 200, json: { ...rejectedDetail, version: 2 } },
    { status: 200, json: { ...rejectedDetail, version: undefined } },
    { status: 200, json: { ...rejectedDetail, id: shipment.driverId } },
    { status: 500, json: rejectedDetail },
  ];
  for (const [index, fixture] of invalidResponses.entries()) {
    await page.route(`**${detailPath}`, route => route.fulfill(fixture), { times: 1 });
    const estimatedDeliveryAt = `2026-11-16T10:13:0${index}.000Z`;
    const [response] = await Promise.all([
      page.waitForResponse(isDetailResponse),
      pushSnapshot({ estimatedDeliveryAt }),
    ]);
    expect(response.status()).toBe(fixture.status);
    expect(await response.json()).toMatchObject({ recipientName: rejectedDetail.recipientName });
    await waitForRender();
    await expect(detailRegion.getByText(shipment.recipientName, { exact: true })).toBeVisible();
    expect(listRequests).toBe(1);
    expect(historyRequests).toBe(1);
  }

  // Accept an intermediate detail version below the SSE version without refreshing the list.
  Object.assign(detail, { version: 4, etaSource: "ai" });
  const [intermediateResponse] = await Promise.all([
    page.waitForResponse(isDetailResponse),
    pushSnapshot({ version: 5 }),
  ]);
  expect(await intermediateResponse.json()).toMatchObject({ version: 4, etaSource: "ai" });
  await expect(assessment).toContainText("ETA do AI dự báo");
  expect(listRequests).toBe(1);
  await expect.poll(() => historyRequests).toBe(2);

  const deliveredAt = "2026-11-16T10:00:02.000Z";
  Object.assign(detail, { currentStatus: "DELIVERED", version: 5, deliveredAt,
    estimatedDeliveryAt: null, etaSource: "unavailable", etaObservedAt: null });
  await page.route(`**${detailPath}`, route => route.fulfill({
    json: { ...detail, version: 4, currentStatus: "IN_TRANSIT", deliveredAt: null },
  }), { times: 1 });
  await page.route(`**${detailPath}`, route => route.fulfill({ status: 500, json: {} }), { times: 1 });
  const staleResponse = page.waitForResponse(async response =>
    isDetailResponse(response) && response.ok() && (await response.json()).version === 4);
  const [detailResponse, listResponse, failedResponse] = await Promise.all([
    page.waitForResponse(async response =>
      isDetailResponse(response) && response.ok() && (await response.json()).version === 5),
    page.waitForResponse(response => isListRequest(response.request())),
    page.waitForResponse(response => isDetailResponse(response) && response.status() === 500),
    pushSnapshot({ complete: true, currentStatus: "DELIVERED", version: 5 }),
  ]);
  expect(failedResponse.status()).toBe(500);
  expect(await (await staleResponse).json()).toMatchObject({ version: 4, currentStatus: "IN_TRANSIT" });
  expect(detailResponse.status()).toBe(200);
  expect(await detailResponse.json()).toMatchObject({ id: shipment.id, version: 5, deliveredAt });
  expect(listResponse.status()).toBe(200);
  expect(Object.fromEntries(new URL(listResponse.url()).searchParams)).toEqual({ limit: "10", offset: "0" });
  expect(await listResponse.json()).toMatchObject({ data: [{ id: shipment.id, currentStatus: "DELIVERED" }] });

  const expectedDate = await page.evaluate(timestamp => new Date(timestamp).toLocaleString("vi-VN", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  }), deliveredAt);
  await expect(detailRegion).toBeVisible();
  await expect(status).toHaveText("Đã giao");
  await expect(deliveredDate).toBeVisible();
  await expect(deliveredDate).toHaveText(expectedDate);
  expect(listRequests).toBe(2);
  await expect.poll(() => historyRequests).toBe(3);

  await page.getByRole("button", { name: "Quay lại danh sách", exact: true }).click();
  const shipmentRow = page.getByRole("region", { name: "Danh sách vận đơn" }).getByRole("row").filter({
    has: page.getByRole("button", { name: shipment.trackingCode, exact: true }),
  });
  await expect(shipmentRow.locator(".status-tag")).toHaveText("Đã giao");
  await waitForRender();
  expect(listRequests).toBe(2);
});
