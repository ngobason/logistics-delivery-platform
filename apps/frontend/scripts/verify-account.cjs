// Run against Vite on 5173. Browser fixtures only; never changes a real account.
const {
  chromium,
  expect,
} = require("../../core-api/node_modules/@playwright/test");
const fs = require("node:fs");
const path = require("node:path");
const output = path.resolve(__dirname, "../artifacts/account");
fs.mkdirSync(output, { recursive: true });
(async () => {
  const browser = await chromium.launch({ headless: true });
  const results = [];
  try {
    for (const [width, height] of [
      [1366, 768],
      [390, 844],
      [320, 844],
    ]) {
      const context = await browser.newContext({
        viewport: { width, height },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const errors = [];
      const writes = [];
      page.on("pageerror", (error) => errors.push(error.message));
      let profile = {
        id: "00000000-0000-4000-8000-000000000001",
        fullName: "Người dùng thử nghiệm",
        email: "fixture@example.invalid",
        phone: null,
        role: "CUSTOMER",
      };
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const reply = (body, status = 200) =>
          route.fulfill({
            status,
            contentType: "application/json",
            body: JSON.stringify(body),
          });
        if (url.pathname.endsWith("/auth/session")) return reply({}, 401);
        if (url.pathname.endsWith("/notifications")) return reply({ data: [], unreadCount: 0 });
        if (url.pathname.endsWith("/auth/login"))
          return reply({
            accessToken: "account.fixture.token",
            tokenType: "Bearer",
            expiresIn: 1800,
            user: {
              id: profile.id,
              fullName: profile.fullName,
              role: profile.role,
            },
          });
        if (url.pathname.endsWith("/users/me/password")) {
          writes.push({ path: url.pathname, body: request.postDataJSON() });
          if (
            request.postDataJSON().currentPassword !==
            " current fixture password "
          )
            return reply({ code: "CURRENT_PASSWORD_INVALID" }, 400);
          return route.fulfill({ status: 204 });
        }
        if (url.pathname.endsWith("/users/me")) {
          if (request.method() === "PATCH") {
            writes.push({ path: url.pathname, body: request.postDataJSON() });
            profile = { ...profile, ...request.postDataJSON() };
          }
          return reply(profile);
        }
        if (url.pathname.endsWith("/shipments"))
          return reply({ data: [], total: 0, limit: 10, offset: 0 });
        return reply({ status: "ok" });
      });
      await page.goto("http://127.0.0.1:5173/");
      await page
        .getByLabel("Email", { exact: true })
        .fill("fixture@example.invalid");
      await page
        .getByLabel("Mật khẩu", { exact: true })
        .fill("fixture-password");
      await page
        .getByRole("button", { name: "Đăng nhập", exact: true })
        .click();
      await page.getByRole("button", { name: "Mở tài khoản của tôi" }).click();
      await expect(page.getByLabel("Họ và tên *", { exact: true })).toHaveValue(
        profile.fullName,
      );
      await expect(
        page.getByLabel("Email đăng nhập", { exact: true }),
      ).toHaveAttribute("readonly", "");
      await expect(page.getByLabel("Vai trò", { exact: true })).toHaveAttribute(
        "readonly",
        "",
      );
      await page.screenshot({
        path: path.join(output, `account-${width}x${height}.png`),
        fullPage: true,
      });
      await page
        .getByLabel("Họ và tên *", { exact: true })
        .fill("Tên đã cập nhật");
      await page
        .getByLabel("Số điện thoại", { exact: true })
        .fill("0900000000");
      await page
        .getByRole("button", { name: "Lưu thay đổi", exact: true })
        .click();
      await expect(page.getByText("Đã lưu thông tin tài khoản.")).toBeVisible();
      if (width >= 768)
        await expect(page.locator(".user-profile strong")).toHaveText(
          "Tên đã cập nhật",
        );
      await expect(
        page.getByRole("heading", { name: "Tên đã cập nhật", exact: true }),
      ).toBeVisible();
      expect(writes[0].body).toEqual({
        fullName: "Tên đã cập nhật",
        phone: "0900000000",
      });
      await page
        .getByLabel("Mật khẩu hiện tại *", { exact: true })
        .fill("wrong fixture password");
      await page
        .getByLabel("Mật khẩu mới *", { exact: true })
        .fill(" new fixture password ");
      await page
        .getByLabel("Xác nhận mật khẩu mới *", { exact: true })
        .fill(" new fixture password ");
      await page
        .getByRole("button", { name: "Đổi mật khẩu", exact: true })
        .click();
      await expect(page.getByRole("alert")).toHaveText(
        "Mật khẩu hiện tại không đúng.",
      );
      await expect(
        page.getByLabel("Mật khẩu hiện tại *", { exact: true }),
      ).toBeFocused();
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({
        path: path.join(output, `account-error-${width}x${height}.png`),
        fullPage: true,
      });
      await page
        .getByLabel("Mật khẩu hiện tại *", { exact: true })
        .fill(" current fixture password ");
      await page
        .getByRole("button", { name: "Đổi mật khẩu", exact: true })
        .click();
      await expect(page.getByText(/Đã đổi mật khẩu/)).toBeVisible();
      await expect(
        page.getByLabel("Mật khẩu mới *", { exact: true }),
      ).toHaveValue("");
      expect(writes.at(-1).body).toEqual({
        currentPassword: " current fixture password ",
        newPassword: " new fixture password ",
      });
      expect(
        await page.evaluate(() => localStorage.length + sessionStorage.length),
      ).toBe(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      expect(errors).toEqual([]);
      results.push(
        `${width}x${height}: read-only fields, profile save, topbar/session, wrong current password focus, password change, no storage or horizontal overflow`,
      );
      await context.close();
    }
    fs.writeFileSync(
      path.join(output, "verification.txt"),
      results.join("\n") +
        "\nBrowser fixtures only. Real password persistence is verified separately on disposable PostgreSQL.\n",
    );
    console.log(results.join("\n"));
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
