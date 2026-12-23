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

vi.mock("./DriverDashboard", () => ({
  default: () => <h3>Driver workspace</h3>,
}));
vi.mock("./DispatcherDashboard", () => ({
  default: () => <h3>Dispatch workspace</h3>,
}));
vi.mock("./CreateShipmentForm", () => ({
  CreateShipmentForm: ({ role }: { role: string }) => (
    <section aria-label="Tạo vận đơn">{role}</section>
  ),
}));

const customerId = "00000000-0000-4000-8000-000000000001";
const shipmentId = "00000000-0000-4000-8000-000000000002";
const shipment = {
  id: shipmentId,
  trackingCode: "PRIVATE-001",
  recipientName: "Private recipient",
  currentStatus: "IN_TRANSIT",
  version: 2,
  pickup: { address: "Pickup" },
  dropoff: { address: "Dropoff" },
};
const credentials = {
  email: "customer@example.invalid",
  password: " e\u0301 🧪 ",
};
const logout = () =>
  fireEvent.click(screen.getByRole("button", { name: "Đăng xuất" }));
const loginButton = () => screen.getByRole("button", { name: "Đăng nhập" });
const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(body, { status, headers });

function profile(role = "CUSTOMER", expiresIn = 1800) {
  return json({
    accessToken: `fixture.${role}.token`,
    tokenType: "Bearer",
    expiresIn,
    user: { id: customerId, fullName: `Demo ${role}`, role },
  });
}

async function submitLogin() {
  if (!screen.queryByLabelText("Email")) await screen.findByLabelText("Email");
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: credentials.email },
  });
  fireEvent.change(screen.getByLabelText("Mật khẩu"), {
    target: { value: credentials.password },
  });
  fireEvent.click(loginButton());
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe("App authentication", () => {
  let reply: () => Response | Promise<Response>;
  let list: () => Response | Promise<Response>;
  let restore: () => Response;
  let logoutResponse: () => Response;
  let stream: () => Response | Promise<Response>;
  let detail: () => Response | Promise<Response>;
  let historyReply: () => Response | Promise<Response>;
  let journeyReply: () => Response | Promise<Response>;
  const fetchMock = vi.fn<
    (url: string, init?: RequestInit) => Promise<Response>
  >(async (url) => {
    if (url.endsWith("/health")) return json({ status: "ok" });
    if (url.endsWith("/auth/session")) return restore();
    if (url.endsWith("/auth/logout")) return logoutResponse();
    if (url.endsWith("/notifications")) return json({ data: [], unreadCount: 0 });
    if (url.endsWith("/auth/login")) return reply();
    if (url.includes("/drivers/available"))
      return json({ data: [], total: 0, limit: 100, offset: 0 });
    if (url.includes("status=CREATED"))
      return json({ data: [], total: 0, limit: 20, offset: 0 });
    if (url.includes("/shipments?")) return list();
    if (url.endsWith("/history?limit=20&offset=0"))
      return historyReply();
    if (url.includes("/journey?"))
      return journeyReply();
    if (url.endsWith("/tracking/stream")) return stream();
    return detail();
  });

  beforeEach(() => {
    history.replaceState(null, "", "/");
    reply = () => profile();
    restore = () => json({}, 401);
    logoutResponse = () => new Response(null, { status: 204 });
    list = () =>
      json({ data: [shipment], total: 1, offset: 0, role: "DRIVER" });
    stream = () => json({}, 503);
    detail = () => json(shipment);
    historyReply = () => json({ events: [], total: 0 });
    journeyReply = () => json({ shipmentId, points: [], limit: 100, nextCursor: null });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows the actual read ETA source in the customer shipment list without changing its columns", async () => {
    list = () =>
      json({
        data: [
          {
            ...shipment,
            estimatedDeliveryAt: new Date(Date.now() + 300_000).toISOString(),
            etaSource: "ai",
            etaObservedAt: new Date(Date.now() - 1000).toISOString(),
          },
        ],
        total: 1,
        offset: 0,
      });
    render(<App />);
    await submitLogin();
    expect(await screen.findByText("ETA do AI dự báo")).toBeVisible();
    expect(screen.getAllByRole("columnheader")).toHaveLength(6);
  });

  it("uses the login profile for all four workspaces and sends the exact password and Bearer header", async () => {
    render(<App />);
    for (const role of ["CUSTOMER", "DISPATCHER", "DRIVER", "ADMIN"]) {
      reply = () => profile(role);
      await submitLogin();
      expect(await screen.findByText(`Demo ${role}`)).toBeVisible();
      expect(Boolean(screen.queryByRole("link", { name: "Tạo vận đơn" }))).toBe(
        role === "CUSTOMER" || role === "DISPATCHER",
      );
      expect(Boolean(screen.queryByRole("link", { name: "Điều phối" }))).toBe(
        ["DISPATCHER", "ADMIN"].includes(role),
      );
      if (["DISPATCHER", "ADMIN"].includes(role)) {
        fireEvent.click(screen.getByRole("link", { name: "Điều phối" }));
        expect(screen.getByText("Dispatch workspace")).toBeVisible();
      }
      expect(Boolean(screen.queryByText("Driver workspace"))).toBe(
        role === "DRIVER",
      );
      if (role === "CUSTOMER" || role === "DISPATCHER") {
        fireEvent.click(screen.getByRole("link", { name: "Tạo vận đơn" }));
        expect(
          within(screen.getByRole("region", { name: "Tạo vận đơn" })).getByText(
            role,
          ),
        ).toBeVisible();
      }
      fireEvent.click(
        screen.getByRole("link", {
          name: role === "CUSTOMER" ? "Vận đơn của tôi" : "Vận đơn",
        }),
      );
      expect(await screen.findByText("PRIVATE-001")).toBeVisible();
      const loginCall = fetchMock.mock.calls.findLast(([url]) =>
        url.endsWith("/auth/login"),
      );
      expect(JSON.parse(String(loginCall?.[1]?.body))).toEqual(credentials);
      const listCall = fetchMock.mock.calls.findLast(([url]) =>
        url.includes("/shipments?"),
      );
      expect(new Headers(listCall?.[1]?.headers).get("Authorization")).toBe(
        `Bearer fixture.${role}.token`,
      );
      logout();
      expect(screen.queryByText("PRIVATE-001")).toBeNull();
    }
  });

  it.each([
    [
      "credentials",
      () => json({ message: "private information" }, 401),
      /Email hoặc mật khẩu không đúng/,
    ],
    [
      "invalid payload",
      () => json({ accessToken: "private information" }),
      /Phản hồi đăng nhập không hợp lệ/,
    ],
    [
      "invalid JSON",
      () => new Response("invalid"),
      /Phản hồi đăng nhập không hợp lệ/,
    ],
    [
      "network",
      () => Promise.reject(new Error("private information")),
      /Không thể kết nối/,
    ],
    ["unavailable", () => json({}, 503), /tạm thời không khả dụng/],
    ["rate limit", () => json({}, 429, { "Retry-After": "37" }), /37 giây/],
  ] as const)(
    "shows a safe error for %s",
    async (_label, response, message) => {
      reply = response;
      render(<App />);
      await submitLogin();
      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(screen.queryByText(/private information/)).toBeNull();
      expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/auth/login")),
      ).toHaveLength(1);
      expect(screen.queryByRole("button", { name: "Đăng xuất" })).toBeNull();
    },
  );

  it("blocks duplicate submissions and ignores an obsolete login response after unmount", async () => {
    const pending = deferred<Response>();
    reply = () => pending.promise;
    const first = render(<App />);
    await submitLogin();
    const button = screen.getByRole("button", { name: "Đang đăng nhập…" });
    expect(button).toBeDisabled();
    fireEvent.submit(button.closest("form")!);
    const requests = fetchMock.mock.calls.filter(([url]) =>
      url.endsWith("/auth/login"),
    );
    expect(requests).toHaveLength(1);
    first.unmount();
    expect(requests[0][1]?.signal?.aborted).toBe(true);
    render(<App />);
    await act(async () => pending.resolve(profile()));
    expect(loginButton()).toBeVisible();
  });

  it("restores an in-memory Bearer and the current route after a fresh mount", async () => {
    const persist = vi.spyOn(Storage.prototype, "setItem");
    const first = render(<App />);
    await submitLogin();
    expect(await screen.findByText("PRIVATE-001")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    expect(location.hash).toBe(`#/shipments/${shipmentId}`);
    first.unmount();
    restore = () => profile("CUSTOMER", 120);
    render(<App />);
    expect(await screen.findByText("Private recipient")).toBeVisible();
    expect(location.hash).toBe(`#/shipments/${shipmentId}`);
    expect(persist).not.toHaveBeenCalled();
    expect(document.cookie).toBe("");
    expect(location.href).not.toContain("fixture.CUSTOMER.token");
  });

  it("keeps the route while retrying a temporary session restoration failure", async () => {
    history.replaceState(null, "", `#/shipments/${shipmentId}`);
    restore = () => json({}, 503);
    render(<App />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Chưa thể khôi phục phiên đăng nhập.");
    expect(screen.queryByLabelText("Email")).toBeNull();
    restore = () => profile("CUSTOMER", 120);
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByText("Private recipient")).toBeVisible();
    expect(location.hash).toBe(`#/shipments/${shipmentId}`);
  });

  it("hides the workspace while retrying an unconfirmed logout", async () => {
    render(<App />);
    await submitLogin();
    expect(await screen.findByText("PRIVATE-001")).toBeVisible();
    logoutResponse = () => json({}, 503);
    await act(async () => logout());
    expect(screen.queryByText("PRIVATE-001")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Chưa thể đăng xuất");
    logoutResponse = () => new Response(null, { status: 204 });
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(await screen.findByRole("button", { name: "Đăng nhập" })).toBeVisible();
    expect(location.hash).toBe("");
  });

  it("refreshes history only when the accepted shipment version advances", async () => {
    let tracking!: ReadableStreamDefaultController<Uint8Array>;
    stream = () => new Response(new ReadableStream({ start(controller) { tracking = controller; } }), { headers: { "Content-Type": "text/event-stream" } });
    const historyRequests = () => fetchMock.mock.calls.filter(([url]) => url.includes("/history?")).length;
    const detailRequests = () => fetchMock.mock.calls.filter(([url]) => url === `/api/v1/shipments/${shipmentId}`).length;
    const snapshot = {
      shipmentId, version: shipment.version, currentStatus: shipment.currentStatus,
      etaSource: "rule", etaObservedAt: "2026-12-20T10:00:00Z",
      estimatedDeliveryAt: "2026-12-20T10:10:00Z", location: null,
      trackingCode: shipment.trackingCode, driverId: null, stale: true, complete: false,
    };
    const frame = (fields: Record<string, unknown> = {}) => act(async () => {
      tracking.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ ...snapshot, ...fields })}\n\n`));
    });
    render(<App />);
    await submitLogin();
    expect(await screen.findByText("PRIVATE-001")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    await waitFor(() => expect(tracking).toBeDefined());
    await waitFor(() => expect(historyRequests()).toBe(1));

    detail = () => json({ ...shipment, ...snapshot });
    await frame();
    await waitFor(() => expect(detailRequests()).toBe(2));
    await frame({ estimatedDeliveryAt: "2026-12-20T10:10:05Z" });
    await waitFor(() => expect(detailRequests()).toBe(3));
    expect(historyRequests()).toBe(1);

    detail = () => json({ ...shipment, ...snapshot, version: 3 });
    await frame({ version: 3 });
    await waitFor(() => expect(historyRequests()).toBe(2));
    await frame({ version: 3 });
    await frame({ version: 2, estimatedDeliveryAt: "2026-12-20T10:10:09Z" });
    expect(historyRequests()).toBe(2);
  });

  it("removes a denied shipment from a previously loaded list and refreshes authorization", async () => {
    render(<App />);
    await submitLogin();
    expect(await screen.findByText("PRIVATE-001")).toBeVisible();
    const pending = deferred<Response>();
    stream = () => pending.promise;
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    await screen.findByText("Private recipient");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/tracking/stream"))).toBe(true));
    const freshList = deferred<Response>();
    list = () => freshList.promise;
    await act(async () => pending.resolve(json({}, 403)));
    expect(screen.queryByText("Private recipient")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Quay lại danh sách" }));
    expect(screen.queryByText("PRIVATE-001")).toBeNull();
    await act(async () => freshList.resolve(json({ data: [], total: 0, offset: 0 })));
    expect(await screen.findByText("Chưa có vận đơn để hiển thị")).toBeVisible();
  });

  it("cancels concurrent detail, history and journey reads after tracking loses access", async () => {
    let tracking!: ReadableStreamDefaultController<Uint8Array>;
    let attempts = 0;
    stream = () => ++attempts === 1
      ? new Response(new ReadableStream({ start(controller) { tracking = controller; } }), { headers: { "Content-Type": "text/event-stream" } })
      : json({}, 403);
    const lateHistory = deferred<Response>(), lateJourney = deferred<Response>(), lateDetail = deferred<Response>();
    historyReply = () => lateHistory.promise;
    journeyReply = () => lateJourney.promise;
    render(<App />);
    await submitLogin();
    await screen.findByText("PRIVATE-001");
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    await screen.findByText("Private recipient");
    await waitFor(() => expect(tracking).toBeDefined());
    detail = () => lateDetail.promise;
    await act(async () => tracking.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({
      shipmentId, trackingCode: shipment.trackingCode, currentStatus: "IN_TRANSIT", version: 2,
      driverId: null, estimatedDeliveryAt: null, location: null, stale: true, complete: false,
    })}\n\n`)));
    const reads = () => fetchMock.mock.calls.filter(([url]) => url === `/api/v1/shipments/${shipmentId}` || url.includes("/history?") || url.includes("/journey?"));
    await waitFor(() => expect(reads().length).toBeGreaterThanOrEqual(4));
    await act(async () => tracking.close());
    await waitFor(() => expect(screen.queryByText("Private recipient")).toBeNull(), { timeout: 2500 });
    await waitFor(() => expect(reads().slice(1).every(([,init]) => init?.signal?.aborted)).toBe(true));
    await act(async () => {
      lateDetail.resolve(json({ ...shipment, recipientName: "Revoked recipient" }));
      lateHistory.resolve(json({ events: [], total: 1 }));
      lateJourney.resolve(json({ shipmentId, points: [], limit: 100, nextCursor: null }));
    });
    expect(screen.queryByText("Revoked recipient")).toBeNull();
    expect(screen.queryByRole("region", { name: "Chi tiết vận đơn" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Lịch sử hành trình" })).toBeNull();
  });

  it("discards an in-flight list response started before tracking denied access", async () => {
    let tracking!: ReadableStreamDefaultController<Uint8Array>;
    let attempts = 0;
    stream = () => ++attempts === 1
      ? new Response(new ReadableStream({ start(controller) { tracking = controller; } }), { headers: { "Content-Type": "text/event-stream" } })
      : json({}, 403);
    render(<App />);
    await submitLogin();
    await screen.findByText("PRIVATE-001");
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    await screen.findByText("Private recipient");
    await waitFor(() => expect(tracking).toBeDefined());
    const oldList = deferred<Response>(), newList = deferred<Response>();
    let listReads = 0;
    list = () => ++listReads === 1 ? oldList.promise : newList.promise;
    detail = () => json({ ...shipment, version: 3 });
    await act(async () => tracking.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({
      shipmentId, trackingCode: shipment.trackingCode, currentStatus: "IN_TRANSIT", version: 3,
      driverId: null, estimatedDeliveryAt: null, location: null, stale: true, complete: false,
    })}\n\n`)));
    await waitFor(() => expect(listReads).toBe(1));
    const oldSignal = fetchMock.mock.calls.filter(([url]) => url.includes("/shipments?")).at(-1)?.[1]?.signal;
    await act(async () => tracking.close());
    await waitFor(() => expect(listReads).toBe(2), { timeout: 2500 });
    expect(oldSignal?.aborted).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Quay lại danh sách" }));
    await act(async () => oldList.resolve(json({ data: [shipment], total: 1, offset: 0 })));
    expect(screen.queryByText("PRIVATE-001")).toBeNull();
    await act(async () => newList.resolve(json({ data: [], total: 0, offset: 0 })));
    expect(await screen.findByText("Chưa có vận đơn để hiển thị")).toBeVisible();
  });

  it("synchronizes terminal delivery through a failed and a stale detail read, preserving business history", async () => {
    let tracking!: ReadableStreamDefaultController<Uint8Array>;
    stream = () => new Response(new ReadableStream({ start(controller) { tracking = controller; } }), { headers: { "Content-Type": "text/event-stream" } });
    const delivered = { ...shipment, currentStatus: "DELIVERED", version: 3 };
    const createdEvent = { eventId: "created", eventType: "SHIPMENT_CREATED", fromStatus: null, toStatus: "CREATED", occurredAt: "2026-12-20T10:00:00Z", reason: null };
    const deliveredEvent = { eventId: "delivered", eventType: "SHIPMENT_STATUS_CHANGED", fromStatus: "IN_TRANSIT", toStatus: "DELIVERED", occurredAt: "2026-12-20T10:10:00Z", reason: null };
    historyReply = () => json({ events: [createdEvent], total: 1 });
    render(<App />);
    await submitLogin();
    await screen.findByText("PRIVATE-001");
    fireEvent.click(screen.getByRole("button", { name: "Xem" }));
    await screen.findByText("Đã tạo vận đơn");
    await waitFor(() => expect(tracking).toBeDefined());
    let refreshes = 0;
    detail = () => {
      refreshes++;
      if (refreshes === 1) return json({}, 500);
      if (refreshes === 2) return json(shipment);
      historyReply = () => json({ events: [createdEvent, deliveredEvent], total: 2 });
      return json(delivered);
    };
    await act(async () => tracking.enqueue(new TextEncoder().encode(`event: complete\ndata: ${JSON.stringify({
      shipmentId, trackingCode: shipment.trackingCode, currentStatus: "DELIVERED", version: 3,
      driverId: null, estimatedDeliveryAt: null, location: null, stale: true, complete: true,
    })}\n\n`)));
    expect(screen.getByText("Đã kết thúc giao hàng")).toBeVisible();
    expect(await screen.findByText("2 sự kiện", {}, { timeout: 3500 })).toBeVisible();
    expect(refreshes).toBe(3);
    expect(screen.getByText("Đã tạo vận đơn")).toBeVisible();
    expect(screen.getByText(/Đang vận chuyển → Đã giao/)).toBeVisible();
    expect(screen.getByText("Chưa có dữ liệu hành trình GPS cho vận đơn này.")).toBeVisible();
  });

  it("keeps the session on protected 403 and ends it on protected 401", async () => {
    list = () => json({ message: "Insufficient permissions" }, 403);
    render(<App />);
    await submitLogin();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Insufficient permissions",
    );
    expect(screen.getByRole("button", { name: "Đăng xuất" })).toBeVisible();
    list = () => json({ message: "Expired" }, 401);
    fireEvent.click(screen.getByRole("button", { name: "Tải vận đơn" }));
    expect(
      await screen.findByRole("button", { name: "Đăng nhập" }),
    ).toBeVisible();
  });

  it("ignores an old protected 401 after a different account logs in", async () => {
    const old = deferred<Response>();
    list = () => old.promise;
    render(<App />);
    await submitLogin();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => url.includes("/shipments?")),
      ).toBe(true),
    );
    const oldCall = fetchMock.mock.calls.find(([url]) =>
      url.includes("/shipments?"),
    );
    logout();
    expect(oldCall?.[1]?.signal?.aborted).toBe(true);
    reply = () => profile("ADMIN");
    list = () => json({ data: [], total: 0, offset: 0 });
    await submitLogin();
    expect(await screen.findByText("Demo ADMIN")).toBeVisible();
    await act(async () => old.resolve(json({}, 401)));
    expect(screen.getByText("Demo ADMIN")).toBeVisible();
  });

  it.each(["timer", "resume"])("expires with %s checks", async (trigger) => {
    vi.useFakeTimers();
    reply = () => profile("CUSTOMER", 1);
    render(<App />);
    await act(async () => {});
    await act(async () => submitLogin());
    expect(screen.getByText("PRIVATE-001")).toBeVisible();
    if (trigger === "timer")
      await act(async () => vi.advanceTimersByTimeAsync(1000));
    else {
      vi.setSystemTime(Date.now() + 1001);
      fireEvent(window, new Event("pageshow"));
    }
    expect(loginButton()).toBeVisible();
    expect(screen.queryByText("PRIVATE-001")).toBeNull();
  });

  it.each([false, true])(
    "aborts tracking and prevents reconnect after logout (already retrying: %s)",
    async (retrying) => {
      vi.useFakeTimers();
      const pending = deferred<Response>();
      stream = () => (retrying ? json({}, 503) : pending.promise);
      render(<App />);
      await act(async () => {});
      await act(async () => submitLogin());
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Xem" })),
      );
      await act(async () => vi.advanceTimersByTimeAsync(1));
      const streamCalls = () =>
        fetchMock.mock.calls.filter(([url]) =>
          url.endsWith("/tracking/stream"),
        );
      expect(streamCalls()).toHaveLength(1);
      fireEvent.click(
        screen.getByRole("button", { name: "Thu mở menu điều hướng" }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Thu mở menu điều hướng" }),
      );
      expect(streamCalls()).toHaveLength(1);
      expect(
        new Headers(streamCalls()[0][1]?.headers).get("Authorization"),
      ).toBe("Bearer fixture.CUSTOMER.token");
      expect(
        new Headers(
          fetchMock.mock.calls.find(([url]) => url.includes("/journey?"))?.[1]
            ?.headers,
        ).get("Authorization"),
      ).toBe("Bearer fixture.CUSTOMER.token");
      if (retrying) expect(screen.getByText("Đang kết nối lại")).toBeVisible();
      logout();
      expect(streamCalls()[0][1]?.signal?.aborted).toBe(true);
      await act(async () => {
        pending.resolve(json({}, 503));
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(streamCalls()).toHaveLength(1);
      expect(screen.queryByText("Private recipient")).toBeNull();
    },
  );
});
