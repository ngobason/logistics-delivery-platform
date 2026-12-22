import { StrictMode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { roleLabels } from "./ui-format";

vi.mock("./TrackingMap", () => ({
  TrackingMap: () => <p>Tracking fixture</p>,
}));
vi.mock("./DriverDashboard", () => ({ default: () => <h2>Việc của tôi</h2> }));
vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="map">{children}</div>
  ),
  Marker: () => null,
  TileLayer: () => null,
  useMapEvents: () => null,
  useMap: () => ({
    invalidateSize() {},
    fitBounds() {},
    setView() {},
    getZoom: () => 15,
    getContainer: () => document.createElement("div"),
  }),
}));
const shipment = {
  id: "shipment-1",
  trackingCode: "LDP-LONG-2026-0000000000000001",
  recipientName: "Người nhận thử nghiệm",
  recipientPhone: "0900000000",
  currentStatus: "CREATED",
  pickup: {
    address: "Điểm lấy",
    coordinates: { latitude: 21, longitude: 105 },
  },
  dropoff: {
    address: "Điểm giao",
    coordinates: { latitude: 22, longitude: 106 },
  },
  weightKg: 2,
  version: 3,
  createdAt: "2026-12-20T10:00:00Z",
  promisedDeliveryAt: null,
  estimatedDeliveryAt: null,
  lateRisk: false,
  isOverdue: false,
  deliveredAt: null,
};
const driver = {
  driverId: "driver-1",
  fullName: "Tài xế thử nghiệm",
  vehicleType: "MOTORBIKE",
  licensePlate: "DEMO-001",
  availabilityStatus: "AVAILABLE",
};
const json = (body: unknown, status = 200) => Response.json(body, { status });
async function login() {
  await screen.findByLabelText("Email");
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "fixture@example.invalid" },
  });
  fireEvent.change(screen.getByLabelText("Mật khẩu"), {
    target: { value: "fixture-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Đăng nhập" }));
}
function nav(name: string) {
  if (["Đang vận chuyển", "Đã giao", "Giao thất bại"].includes(name)) {
    if (!screen.queryByRole("tab", { name })) fireEvent.click(screen.getByRole("link", { name: "Theo dõi" }));
    fireEvent.click(screen.getByRole("tab", { name }));
  } else fireEvent.click(screen.getByRole("link", { name }));
}
describe("LMS workspace", () => {
  let role: keyof typeof roleLabels;
  let assigned: boolean;
  let assignmentFailures: number;
  let listReply: ((url: string) => Promise<Response>) | undefined;
  let createFailures: number;
  const fetchMock = vi.fn(
    async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.endsWith("/auth/session")) return json({}, 401);
      if (url.endsWith("/auth/logout")) return new Response(null, { status: 204 });
      if (url.endsWith("/notifications")) return json({ data: [], unreadCount: 0 });
      if (url.endsWith("/auth/login"))
        return json({
          accessToken: `fixture.${role}.token`,
          tokenType: "Bearer",
          expiresIn: 1800,
          user: {
            id: "00000000-0000-4000-8000-000000000001",
            fullName: "Người dùng thử nghiệm",
            role,
          },
        });
      if (url === "/api/v1/users/me")
        return json({
          id: "00000000-0000-4000-8000-000000000001",
          fullName:
            init?.method === "PATCH"
              ? "Tên hồ sơ mới"
              : "Người dùng thử nghiệm",
          email: "fixture@example.invalid",
          phone: null,
          role,
        });
      if (url.startsWith("/api/v1/drivers?"))
        return json({ data: [driver], total: 1, rosterTotal: 1, availabilityCounts: { AVAILABLE: 1, BUSY: 0, OFFLINE: 0 } });
      if (url.includes("/drivers/available"))
        return json({
          data: assigned ? [] : [driver],
          total: assigned ? 0 : 1,
          limit: 100,
          offset: 0,
        });
      if (url.includes("/assignment")) {
        if (assignmentFailures-- > 0) return json({}, 503);
        assigned = true;
        return json({});
      }
      if (url === "/api/v1/shipments" && init?.method === "POST")
        return createFailures-- > 0
          ? json({}, 503)
          : json({ trackingCode: "NEW-001" }, 201);
      if (url.includes("/shipments?")) {
        if (listReply) return listReply(url);
        const params = new URLSearchParams(url.split("?")[1]);
        return json({
          data:
            params.get("status") === "CREATED" && assigned ? [] : [shipment],
          total: params.get("status") === "CREATED" ? (assigned ? 0 : 23) : 48,
          limit: Number(params.get("limit")),
          offset: Number(params.get("offset")),
        });
      }
      if (url.includes("/history?")) return json({ events: [], total: 0 });
      if (url.includes("/geocode/reverse"))
        return json({ code: "GEOCODE_UNAVAILABLE" }, 503);
      return json(shipment);
    },
  );
  beforeEach(() => {
    history.replaceState(null, "", "/");
    role = "DISPATCHER";
    assigned = false;
    assignmentFailures = 0;
    createFailures = 0;
    listReply = undefined;
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it.each(["CUSTOMER", "DISPATCHER", "DRIVER", "ADMIN"] as const)(
    "guards direct routes and shows only authorized navigation for %s",
    async (nextRole) => {
      role = nextRole;
      history.replaceState(null, "", "/#/dispatch");
      render(<App />);
      await login();
      expect(await screen.findByText(roleLabels[role])).toBeVisible();
      const operationRole = ["DISPATCHER", "ADMIN"].includes(role);
      expect(Boolean(screen.queryByRole("link", { name: "Điều phối" }))).toBe(
        operationRole,
      );
      expect(Boolean(screen.queryByRole("link", { name: "Tạo vận đơn" }))).toBe(
        ["CUSTOMER", "DISPATCHER"].includes(role),
      );
      if (!operationRole) {
        expect(
          fetchMock.mock.calls.some(([url]) =>
            url.includes("/drivers/available"),
          ),
        ).toBe(false);
        await waitFor(() =>
          expect(location.hash).toBe(
            role === "CUSTOMER" ? "#/shipments" : "#/work",
          ),
        );
      } else {
        await screen.findByText(shipment.trackingCode);
        expect(Boolean(screen.queryByLabelText("Chọn tài xế"))).toBe(
          role === "DISPATCHER",
        );
      }
    },
  );
  it("uses server totals on overview and never mounts a form or map there", async () => {
    render(<App />);
    await login();
    expect(await screen.findByText("48")).toBeVisible();
    const totals = screen.getByRole("region", { name: "Tổng quan vận hành" });
    expect(
      within(totals).getByRole("button", { name: /Chờ phân công 23/ }),
    ).toBeVisible();
    expect(screen.queryByTestId("map")).toBeNull();
    expect(screen.queryByLabelText(/Mã khách hàng/)).toBeNull();
    expect(
      fetchMock.mock.calls.filter(([url]) => url.includes("status=CREATED")),
    ).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.includes("/drivers/available"),
      ),
    ).toHaveLength(1);
    fireEvent.click(
      within(totals).getByRole("button", { name: /Tài xế khả dụng/ }),
    );
    expect(
      await screen.findByRole("tab", { name: "Danh sách tài xế" }),
    ).toBeVisible();
  });
  it("keeps form values on collapse, sidebar navigation and uncertain creation retry", async () => {
    createFailures = 1;
    render(<App />);
    await login();
    await screen.findByText("48");
    nav("Tạo vận đơn");
    fireEvent.change(screen.getByLabelText(/Mã khách hàng/), {
      target: { value: "00000000-0000-4000-8000-000000000001" },
    });
    fireEvent.change(screen.getByLabelText(/Tên người nhận/), {
      target: { value: "Người nhận mới" },
    });
    fireEvent.change(screen.getByLabelText(/Số điện thoại/), {
      target: { value: "0900000000" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Thu mở menu điều hướng" }),
    );
    expect(screen.getByLabelText(/Tên người nhận/)).toHaveValue(
      "Người nhận mới",
    );
    fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));
    expect(
      await screen.findByRole("button", { name: "Gửi lại vận đơn" }),
    ).toBeVisible();
    nav("Tổng quan");
    nav("Tạo vận đơn");
    fireEvent.click(screen.getByRole("button", { name: "Gửi lại vận đơn" }));
    await screen.findByText("Đã tạo vận đơn NEW-001");
    const requests = fetchMock.mock.calls.filter(
      ([url, init]) => url === "/api/v1/shipments" && init?.method === "POST",
    );
    expect(requests).toHaveLength(2);
    expect(requests[1][1]?.body).toBe(requests[0][1]?.body);
    expect(new Headers(requests[1][1]?.headers).get("Idempotency-Key")).toBe(
      new Headers(requests[0][1]?.headers).get("Idempotency-Key"),
    );
  });
  it("opens exact queue selection, preserves assignment retry and refreshes badge after success", async () => {
    assignmentFailures = 1;
    render(<App />);
    await login();
    await screen.findByText("48");
    fireEvent.click(screen.getByRole("button", { name: "Phân công" }));
    const select = await screen.findByLabelText("Chọn tài xế");
    expect(select).toHaveFocus();
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole("button", { name: /^Chọn Tài xế thử nghiệm/ }));
    fireEvent.click(screen.getByRole("button", { name: "Phân công" }));
    await screen.findByText("Không thể phân công tài xế cho vận đơn.");
    nav("Tổng quan");
    nav("Điều phối");
    expect(screen.getByLabelText("Chọn tài xế")).toHaveTextContent("Tài xế thử nghiệm");
    fireEvent.click(screen.getByRole("button", { name: "Phân công" }));
    await waitFor(() =>
      expect(screen.getByLabelText("0 vận đơn chờ")).toBeInTheDocument(),
    );
    const calls = fetchMock.mock.calls.filter(([url]) =>
      url.includes("/assignment"),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0][1]?.body).toBe(calls[1][1]?.body);
    expect(JSON.parse(calls[0][1]?.body as string)).toEqual({
      driverId: "driver-1",
      expectedVersion: 3,
    });
    expect(new Headers(calls[0][1]?.headers).get("Idempotency-Key")).toBe(
      new Headers(calls[1][1]?.headers).get("Idempotency-Key"),
    );
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        url.includes("/drivers/available"),
      ),
    ).toHaveLength(3);
  });
  it("filters once, returns to the same list page and supports browser Back", async () => {
    role = "CUSTOMER";
    render(<App />);
    await login();
    await screen.findByText(shipment.trackingCode);
    nav("Đã giao");
    const filteredRoute = location.hash;
    fireEvent.click(screen.getByRole("link", { name: "Đến nội dung chính" }));
    expect(location.hash).toBe(filteredRoute);
    expect(screen.getByRole("main")).toHaveFocus();
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Đã giao" })).toHaveAttribute("aria-selected", "true"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sau" }));
    await waitFor(() =>
      expect(screen.getByText("11–20 / 48 vận đơn")).toBeVisible(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    await screen.findByRole("region", { name: "Chi tiết vận đơn" });
    expect(screen.getByText("Tracking fixture")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Quay lại danh sách" }));
    expect(screen.getByText("11–20 / 48 vận đơn")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Đã giao" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByText("Tracking fixture")).toBeNull();
    nav("Đang vận chuyển");
    await waitFor(() =>
      expect(screen.getByText("1–10 / 48 vận đơn")).toBeVisible(),
    );
    await act(async () => {
      history.back();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(screen.getByRole("tab", { name: "Đã giao" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("11–20 / 48 vận đơn")).toBeVisible();
    const filteredCalls = fetchMock.mock.calls.filter(([url]) =>
      url.includes("status=IN_TRANSIT"),
    );
    expect(filteredCalls).toHaveLength(1);
  });
  it("ignores a slow filter response after switching to another status", async () => {
    role = "CUSTOMER";
    let resolve!: (value: Response) => void;
    listReply = async (url) =>
      url.includes("status=IN_TRANSIT")
        ? new Promise<Response>((accept) => {
            resolve = accept;
          })
        : json({
            data: [
              {
                ...shipment,
                currentStatus: url.includes("DELIVERED")
                  ? "DELIVERED"
                  : "CREATED",
              },
            ],
            total: 1,
            limit: 10,
            offset: 0,
          });
    render(<App />);
    await login();
    await screen.findByText(shipment.trackingCode);
    nav("Đang vận chuyển");
    await waitFor(() => expect(resolve).toBeDefined());
    nav("Đã giao");
    await screen.findByText(shipment.trackingCode);
    await act(async () =>
      resolve(json({ data: [], total: 0, limit: 10, offset: 0 })),
    );
    expect(screen.getByText(shipment.trackingCode)).toBeVisible();
    expect(screen.getByRole("tab", { name: "Đã giao" })).toHaveAttribute("aria-selected", "true");
  });
  it("shows and hides password without changing its value", async () => {
    render(<App />);
    const input = await screen.findByLabelText("Mật khẩu");
    fireEvent.change(input, { target: { value: "fixture-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Hiện mật khẩu" }));
    expect(input).toHaveAttribute("type", "text");
    fireEvent.click(screen.getByRole("button", { name: "Ẩn mật khẩu" }));
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveValue("fixture-password");
  });
  it("opens account from avatar, updates the topbar and keeps the session alive", async () => {
    render(<App />);
    await login();
    await screen.findByText("48");
    fireEvent.click(
      screen.getByRole("button", { name: "Mở tài khoản của tôi" }),
    );
    await screen.findByDisplayValue("Người dùng thử nghiệm");
    fireEvent.change(screen.getByLabelText("Họ và tên *"), {
      target: { value: "Tên hồ sơ mới" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Lưu thay đổi" }));
    await screen.findByText("Đã lưu thông tin tài khoản.");
    expect(
      within(
        screen.getByRole("button", { name: "Mở tài khoản của tôi" }),
      ).getByText("Tên hồ sơ mới"),
    ).toBeVisible();
    nav("Vận đơn");
    await screen.findByText(shipment.trackingCode);
    expect(screen.queryByRole("button", { name: "Đăng nhập" })).toBeNull();
  });
  it("keeps a draft when discard is declined and restores a direct list filter after details", async () => {
    role = "CUSTOMER";
    history.replaceState(null, "", "/#/shipments?status=DELIVERED&offset=10");
    render(<App />);
    await login();
    await screen.findByText(shipment.trackingCode);
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    await screen.findByRole("region", { name: "Chi tiết vận đơn" });
    fireEvent.click(screen.getByRole("button", { name: "Quay lại danh sách" }));
    expect(screen.getByRole("tab", { name: "Đã giao" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("11–20 / 48 vận đơn")).toBeVisible();
    nav("Tạo vận đơn");
    fireEvent.change(screen.getByLabelText(/Tên người nhận/), {
      target: { value: "Bản nháp cần giữ" },
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Hủy" }));
    expect(screen.getByLabelText(/Tên người nhận/)).toHaveValue(
      "Bản nháp cần giữ",
    );
    fireEvent.click(screen.getByRole("button", { name: "Đăng xuất" }));
    expect(screen.getByLabelText(/Tên người nhận/)).toHaveValue(
      "Bản nháp cần giữ",
    );
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Hủy" }));
    expect(screen.getByRole("tab", { name: "Đã giao" })).toHaveAttribute("aria-selected", "true");
  });
  it("issues only one initial request per operations resource in StrictMode", async () => {
    render(<StrictMode><App /></StrictMode>);
    await login();
    await screen.findByText("48");
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("status=CREATED"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("/drivers/available"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/v1/shipments?limit=10&offset=0")).toHaveLength(1);
    nav("Vận đơn");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
      url === "/api/v1/shipments?limit=10&offset=0&sort=latest-status-event")).toBe(true));
  });

  it("groups tracking in one destination with keyboard tabs and no duplicate page heading", async () => {
    render(<App />); await login();
    await screen.findByText("48");
    expect(screen.queryByRole("heading", { name: "Tổng quan vận hành" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Tài xế khả dụng" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Đang vận chuyển" })).toBeNull();
    nav("Theo dõi");
    const transit = screen.getByRole("tab", { name: "Đang vận chuyển" });
    fireEvent.keyDown(transit, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Đã giao" })).toHaveFocus();
    expect(location.hash).toBe("#/shipments?status=DELIVERED");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", "tab-DELIVERED");
  });
  it("redirects the former driver page to the useful assignment tab", async () => {
    history.replaceState(null, "", "/#/drivers");
    render(<App />); await login();
    expect(await screen.findByRole("tab", { name: "Danh sách tài xế" })).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(location.hash).toBe("#/dispatch?view=drivers"));
  });

  it("searches shipments on the server and preserves the query across status and paging", async () => {
    role = "CUSTOMER";
    render(<App />); await login();
    await screen.findByText(shipment.trackingCode);
    fireEvent.change(screen.getByRole("searchbox", { name: "Tìm vận đơn" }), { target: { value: "Nguoi nhan" } });
    fireEvent.submit(screen.getByRole("search", { name: "Tìm vận đơn" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("q=Nguoi%20nhan"))).toBe(true));
    fireEvent.change(screen.getByLabelText("Trạng thái"), { target: { value: "ASSIGNED" } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("status=ASSIGNED") && url.includes("q=Nguoi%20nhan"))).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Sau" }));
    await waitFor(() => expect(location.hash).toContain("offset=10"));
    expect(location.hash).toContain("q=Nguoi+nhan");
    expect(screen.getByRole("searchbox", { name: "Tìm vận đơn" })).toHaveValue("Nguoi nhan");
  });

  it("keeps queue badges and overview totals global when an assignment search has no matches", async () => {
    listReply = async url => {
      const params = new URLSearchParams(url.split("?")[1]);
      return json({ data: params.get("q") ? [] : [shipment], total: params.get("q") ? 0 : params.get("status") === "CREATED" ? 23 : 48, limit: Number(params.get("limit")), offset: 0 });
    };
    render(<App />); await login(); await screen.findByText("48");
    nav("Điều phối");
    fireEvent.change(screen.getByRole("searchbox", { name: "Tìm vận đơn chờ" }), { target: { value: "not-found" } });
    fireEvent.submit(screen.getByRole("search", { name: "Tìm vận đơn chờ" }));
    await screen.findByText("Không tìm thấy vận đơn");
    expect(screen.getByLabelText("23 vận đơn chờ")).toBeVisible();
    nav("Tổng quan");
    const totals = screen.getByRole("region", { name: "Tổng quan vận hành" });
    expect(within(totals).getByRole("button", { name: /Chờ phân công 23/ })).toBeVisible();
  });

});
