/* Browser-only fixtures. Requires the repository's existing Core API Playwright installation.
 * Start frontend, then run: node scripts/verify-ui.cjs
 * No database calls or application data are used. Screenshots are ignored by Git.
 */
const {
  chromium,
  expect,
} = require("../../core-api/node_modules/@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const output = path.resolve(__dirname, "../artifacts/ui");
fs.mkdirSync(output, { recursive: true });
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const now = new Date().toISOString();
const shipments = Array.from({ length: 26 }, (_, i) => ({
  id: id(i + 100),
  trackingCode:
    i === 2
      ? "LDP-2026-000000000000000000000000003"
      : `LDP-2026-${String(1048 - i).padStart(6, "0")}`,
  recipientName: [
    "Người nhận thử nghiệm A",
    "Người nhận thử nghiệm B",
    "Người nhận thử nghiệm C",
    "Người nhận thử nghiệm D",
  ][i % 4],
  recipientPhone: "0900000000",
  customerId: id(1),
  driverId: i > 1 ? id(2) : null,
  currentStatus: [
    "CREATED",
    "CREATED",
    "IN_TRANSIT",
    "DELIVERED",
    "ASSIGNED",
    "FAILED_DELIVERY",
    "PICKED_UP",
  ][i % 7],
  pickup: {
    address: "Điểm lấy thử nghiệm, Hoàn Kiếm, Hà Nội",
    coordinates: { latitude: 21.0285, longitude: 105.8542 },
  },
  dropoff: {
    address: "Điểm giao thử nghiệm, Ba Đình, Hà Nội",
    coordinates: { latitude: 21.0338, longitude: 105.8142 },
  },
  weightKg: 2.5,
  version: 3,
  createdAt: new Date(Date.now() - i * 1800000).toISOString(),
  deliveredAt: null,
  promisedDeliveryAt: new Date(Date.now() + 3600000).toISOString(),
  estimatedDeliveryAt:
    i % 7 === 2 ? new Date(Date.now() + 1800000).toISOString() : null,
  etaSource: i % 7 === 2 ? "rule" : "unavailable",
  etaObservedAt: i % 7 === 2 ? now : null,
  lateRisk: false,
  isOverdue: false,
}));
const drivers = Array.from({ length: 13 }, (_, i) => ({
  driverId: id(i + 10),
  fullName: `Tài xế thử nghiệm ${String.fromCharCode(65 + i)}`,
  vehicleType: "MOTORBIKE",
  licensePlate: `DEMO-${String(i + 1).padStart(3, "0")}`,
  availabilityStatus: "AVAILABLE",
}));
async function fixture(page, state) {
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const reply = (body, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    if (pathname.endsWith("/auth/login"))
      return reply({
        accessToken: "browser.fixture.token",
        tokenType: "Bearer",
        expiresIn: 1800,
        user: {
          id: id(1),
          fullName: "Điều phối thử nghiệm",
          role: state.role ?? "DISPATCHER",
        },
      });
    if (pathname.endsWith("/geocode/reverse"))
      return reply({ code: "GEOCODE_UNAVAILABLE" }, 503);
    if (pathname.endsWith("/drivers/available"))
      return reply({
        data: state.empty ? [] : drivers,
        total: state.empty ? 0 : drivers.length,
        limit: 100,
        offset: 0,
      });
    if (pathname === "/api/v1/shipments") {
      if (state.mode === "loading")
        await new Promise((resolve) => setTimeout(resolve, 1200));
      if (state.mode === "error")
        return reply(
          { message: "Không thể tải vận đơn. Vui lòng thử lại." },
          503,
        );
      const all = state.empty
        ? []
        : shipments.filter(
            (s) =>
              !url.searchParams.get("status") ||
              s.currentStatus === url.searchParams.get("status"),
          );
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return reply({
        data: all.slice(offset, offset + limit),
        total: all.length,
        limit,
        offset,
      });
    }
    const shipmentId = pathname.split("/")[4];
    const shipment = shipments.find((s) => s.id === shipmentId) ?? shipments[0];
    const point = {
      eventId: id(900),
      shipmentId,
      driverId: id(2),
      latitude: 21.0305,
      longitude: 105.8342,
      recordedAt: now,
      receivedAt: now,
      sequenceNumber: 1,
    };
    if (pathname.endsWith("/history"))
      return reply({
        events: [
          {
            id: id(800),
            eventType: "SHIPMENT_CREATED",
            fromStatus: null,
            toStatus: "CREATED",
            occurredAt: now,
          },
        ],
        total: 1,
        limit: 20,
        offset: 0,
      });
    if (pathname.endsWith("/journey"))
      return reply({
        shipmentId,
        points: [point],
        limit: 100,
        nextCursor: null,
      });
    if (pathname.endsWith("/tracking/stream"))
      return route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: `event: complete\ndata: ${JSON.stringify({ ...shipment, shipmentId, location: point, stale: false, complete: true })}\n\n`,
      });
    return reply(shipment);
  });
  // Deterministic map tiles, without requesting external map providers in tests.
  await page.route("https://*.tile.openstreetmap.org/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#E9EFE9"/><path d="M0 40h256M0 130h256M0 210h256M50 0v256M180 0v256" stroke="#FAFCF8" stroke-width="12"/><path d="M0 90 256 175" stroke="#C8DCED" stroke-width="16"/></svg>',
    }),
  );
}
async function signIn(page) {
  await page
    .getByLabel("Email", { exact: true })
    .fill("fixture@example.invalid");
  await page
    .getByLabel("Mật khẩu", { exact: true })
    .fill("browser-fixture-password");
  await page.getByRole("button", { name: "Đăng nhập", exact: true }).click();
}
async function navigate(page, label, mobile) {
  if (mobile)
    await page.getByRole("button", { name: "Thu mở menu điều hướng" }).click();
  await page.getByRole("link", { name: label, exact: true }).click();
}
async function screenshot(page, name, fullPage = false) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(output, `${name}.png`), fullPage });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > innerWidth + 1,
  );
  if (overflow) throw Error(`Horizontal overflow: ${name}`);
}
(async () => {
  const browser = await chromium.launch({ headless: true });
  const results = [];
  const errors = [];
  try {
    for (const [width, height] of [
      [1440, 900],
      [1366, 768],
      [390, 844],
      [320, 844],
    ]) {
      const mobile = width < 768;
      const size = `${width}x${height}`;
      const context = await browser.newContext({
        viewport: { width, height },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      const state = {};
      await fixture(page, state);
      await page.goto("http://127.0.0.1:5173/");
      await expect(
        page.getByRole("button", { name: "Đăng nhập", exact: true }),
      ).toBeVisible();
      await screenshot(page, `login-${size}`);
      await signIn(page);
      await expect(
        page.getByRole("heading", { name: "Tổng quan vận hành" }),
      ).toBeVisible();
      await expect(page.locator(".queue-preview article")).toHaveCount(2);
      await screenshot(page, `overview-${size}`);
      if (!mobile) {
        const visibleRows = await page
          .locator(".recent-table tbody tr")
          .evaluateAll(
            (rows) =>
              rows.filter(
                (row) => row.getBoundingClientRect().bottom <= innerHeight,
              ).length,
          );
        if (visibleRows < 2)
          throw Error(`Overview shows fewer than two recent rows at ${size}`);
        await page
          .getByRole("button", { name: "Thu mở menu điều hướng" })
          .click();
        await screenshot(page, `overview-collapsed-${size}`);
        await page
          .getByRole("button", { name: "Thu mở menu điều hướng" })
          .click();
      } else {
        const open = page.getByRole("button", {
          name: "Thu mở menu điều hướng",
        });
        await open.click();
        await screenshot(page, `menu-${size}`);
        await page.keyboard.press("Shift+Tab");
        await expect(
          page.getByRole("button", { name: "Đăng xuất" }),
        ).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(open).toBeFocused();
      }
      await navigate(page, "Vận đơn", mobile);
      await expect(page.locator("tbody tr")).toHaveCount(10);
      await screenshot(page, `shipments-${size}`);
      if (!mobile) {
        const visibleRows = await page
          .locator("tbody tr")
          .evaluateAll(
            (rows) =>
              rows.filter(
                (row) => row.getBoundingClientRect().bottom <= innerHeight,
              ).length,
          );
        if (visibleRows < 4)
          throw Error(`List shows fewer than four rows at ${size}`);
      }
      await page
        .getByRole("button", { name: "Xem", exact: true })
        .nth(3)
        .click();
      await expect(
        page.getByRole("region", { name: "Chi tiết vận đơn", exact: true }),
      ).toBeVisible();
      await expect(page.locator(".tracking-map")).toBeVisible();
      await screenshot(page, `detail-${size}`, true);
      await navigate(page, "Tạo vận đơn", mobile);
      await expect(
        page.getByRole("heading", { name: "Tạo vận đơn mới" }),
      ).toBeVisible();
      await page.getByLabel(/Tên người nhận/).fill("Người nhận bản nháp");
      await page.getByRole("button", { name: "Ghim điểm giao" }).click();
      await page.getByRole("button", { name: "Ghim điểm lấy" }).click();
      await expect(
        page.getByText(
          "Không thể tự tìm địa chỉ. Bạn có thể nhập địa chỉ thủ công.",
        ),
      ).toBeVisible();
      await screenshot(page, `create-${size}`, true);
      await navigate(page, "Điều phối", mobile);
      await expect(
        page.getByRole("heading", { name: "Điều phối giao hàng" }),
      ).toBeVisible();
      await screenshot(page, `dispatch-${size}`, true);
      await navigate(page, "Tạo vận đơn", mobile);
      await expect(page.getByLabel(/Tên người nhận/)).toHaveValue(
        "Người nhận bản nháp",
      );
      await navigate(page, "Vận đơn", mobile);
      state.empty = true;
      await page.getByRole("button", { name: "Tải vận đơn" }).click();
      await expect(page.getByText("Chưa có vận đơn để hiển thị")).toBeVisible();
      await screenshot(page, `empty-${size}`);
      state.empty = false;
      state.mode = "loading";
      await page.getByRole("button", { name: "Tải vận đơn" }).click();
      await expect(
        page.getByText("Đang tải dữ liệu...", { exact: true }),
      ).toBeVisible();
      await screenshot(page, `loading-${size}`);
      await expect(page.locator(".shipment-table tbody tr")).toHaveCount(10);
      state.mode = "error";
      await page.getByRole("button", { name: "Tải vận đơn" }).click();
      await expect(page.getByRole("alert")).toBeVisible();
      await screenshot(page, `error-${size}`);
      results.push(
        `${size}: login, overview, navigation, list, detail, create, dispatch, empty/loading/error, no horizontal overflow`,
      );
      await context.close();
    }
    for (const role of ["CUSTOMER", "DRIVER", "DISPATCHER", "ADMIN"]) {
      for (const [width, height] of [[1366, 768], [320, 844]]) {
        const mobile = width < 768;
        const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
        const page = await context.newPage();
        page.on("pageerror", error => errors.push(error.message));
        const state = { role };
        await fixture(page, state);
        await page.goto("http://127.0.0.1:5173/");
        await signIn(page);
        await expect(page.locator(".workspace-shell")).toBeVisible();
        if (role === "DRIVER") {
          await expect(page.getByRole("heading", { name: "Việc của tôi", exact: true })).toBeVisible();
          await expect(page.locator(".driver-shipment-card")).toHaveCount(20);
          await screenshot(page, `driver-work-${width}x${height}`, true);
        }
        await navigate(page, role === "CUSTOMER" ? "Vận đơn của tôi" : "Vận đơn", mobile);
        await expect(page.locator("tbody tr")).toHaveCount(10);
        await screenshot(page, `${role.toLowerCase()}-list-${width}x${height}`);
        await page.getByRole("button", { name: "Xem", exact: true }).nth(2).click();
        await expect(page.getByRole("region", { name: "Chi tiết vận đơn", exact: true })).toBeVisible();
        await expect(page.getByRole("region", { name: "Lịch sử vận đơn", exact: true })).toBeVisible();
        await expect(page.getByRole("region", { name: "Cập nhật trạng thái vận đơn", exact: true })).toHaveCount(role === "ADMIN" ? 1 : 0);
        await screenshot(page, `${role.toLowerCase()}-detail-${width}x${height}`, true);
        if (role === "CUSTOMER" || role === "DISPATCHER") {
          // Exercise the restricted Cloud path without changing any service or policy.
          await page.evaluate(() => {
            const meta = document.createElement("meta");
            meta.httpEquiv = "Content-Security-Policy";
            meta.content = "img-src 'self' data:; connect-src 'self'";
            document.head.append(meta);
          });
          await navigate(page, "Tạo vận đơn", mobile);
          await expect(page.getByText(/Không tải được nền bản đồ/)).toBeVisible();
          await expect(page.getByText(/Không thể tự tìm địa chỉ/)).toBeVisible();
          await page.getByText("Nhập hoặc xem tọa độ hai điểm", { exact: true }).click();
          await page.getByLabel(/Vĩ độ điểm lấy/).fill("10.123456");
          await expect(page.getByLabel(/Vĩ độ điểm lấy/)).toHaveValue("10.123456");
          await page.getByLabel(/Địa chỉ lấy hàng/).fill("Điểm lấy nhập thủ công");
          await expect(page.getByLabel(/Địa chỉ lấy hàng/)).toHaveValue("Điểm lấy nhập thủ công");
          await screenshot(page, `${role.toLowerCase()}-manual-${width}x${height}`, true);
        }
        results.push(`${role} ${width}x${height}: role navigation, list, detail, history, permitted actions, no horizontal overflow`);
        await context.close();
      }
    }
    if (errors.length) throw Error(errors.join("\n"));
    fs.writeFileSync(
      path.join(output, "verification.txt"),
      results.join("\n") +
        "\nAll data are browser fixtures; live API/SSE not verified by this script.\n",
    );
    console.log(results.join("\n"));
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
