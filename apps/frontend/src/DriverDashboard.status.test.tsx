import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DriverDashboard from "./DriverDashboard";
import { statusLabels } from "./shipment-status";

vi.mock("./TrackingMap", () => ({
  TrackingMap: ({ shipmentId, onAccessLost, onVersionChange }: { shipmentId: string; onAccessLost?: () => void; onVersionChange?: (version: number, terminal: boolean) => void }) => <div data-testid="tracking-map">{shipmentId}<button onClick={onAccessLost}>Revoke fixture</button><button onClick={() => onVersionChange?.(5, true)}>Terminal fixture</button></div>,
}));

const activeShipment = {
  id: "shipment-1", trackingCode: "TEST001", recipientName: "Nguyen Van A", recipientPhone: "0900000000",
  currentStatus: "IN_TRANSIT", driverId: "driver-1", pickup: { address: "Pickup", coordinates: { latitude: 21, longitude: 105 } },
  dropoff: { address: "Dropoff", coordinates: { latitude: 21.1, longitude: 105.1 } }, weightKg: 2, version: 4,
  createdAt: "2026-12-16T10:00:00.000Z", deliveredAt: null, promisedDeliveryAt: "2026-12-17T00:00:00.000Z",
  estimatedDeliveryAt: "2026-12-16T20:00:00.000Z", lateRisk: true, isOverdue: true,
};

function response(data: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function shipmentPage(data: unknown[]) {
  return response({ data, total: data.length, limit: 20, offset: 0, role: "DRIVER" });
}

function cardFor(code: string) {
  return screen.getByText(code).closest("article") as HTMLElement;
}

describe("DriverDashboard status mutation synchronization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("confirm", vi.fn(() => true));
    let keyCount = 0;
    vi.stubGlobal("crypto", { randomUUID: () => `status-test-key-${++keyCount}` });
  });

  it("shows simulated GPS only for assigned IN_TRANSIT cards and removes it on terminal tracking", async () => {
    const fixtures = [activeShipment, { ...activeShipment, id: "picked-up", trackingCode: "PICKEDUP", currentStatus: "PICKED_UP" },
      { ...activeShipment, id: "unassigned", trackingCode: "NOASSIGNMENT", driverId: null }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(shipmentPage(fixtures)));
    render(<DriverDashboard token="fixture" />);
    await screen.findByText("TEST001");
    expect(screen.getAllByRole("button", { name: "Bắt đầu mô phỏng GPS" })).toHaveLength(1);
    const card = within(cardFor("TEST001"));
    expect(card.getByRole("button", { name: "Đã giao hàng" })).toBeEnabled();
    fireEvent.click(card.getByRole("button", { name: "Xem bản đồ GPS" }));
    fireEvent.click(card.getByRole("button", { name: "Terminal fixture" }));
    expect(screen.queryByRole("button", { name: "Bắt đầu mô phỏng GPS" })).toBeNull();
  });

  it("never merges stored command ETA with live AI metadata when the read refresh fails", async () => {
    const live = { ...activeShipment, etaSource: "ai", etaObservedAt: new Date().toISOString(),
      estimatedDeliveryAt: new Date(Date.now() + 300_000).toISOString() };
    let lists = 0;
    vi.stubGlobal("fetch", vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (options?.method === "PATCH") return Promise.resolve(response({ ...activeShipment, currentStatus: "DELIVERED", version: 5,
        estimatedDeliveryAt: "2099-01-01T00:00:00Z" }));
      return Promise.resolve(++lists === 1 ? shipmentPage([live]) : response({ message: "Unavailable" }, 503));
    }));
    render(<DriverDashboard token="test-token" />);
    expect(await screen.findByText("ETA do AI dự báo")).toBeInTheDocument();
    const card = cardFor("TEST001"); fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(within(card).queryByText("ETA do AI dự báo")).toBeNull(); expect(within(card).getByText("ETA chưa khả dụng")).toBeInTheDocument();
  });

  it("renders authoritative DELIVERED response immediately and ignores an older list version", async () => {
    let listCalls = 0;
    const delivered = { ...activeShipment, currentStatus: "DELIVERED", version: 5,
      deliveredAt: "2026-12-16T12:00:00.000Z", lateRisk: false };
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (options?.method === "PATCH") return Promise.resolve(response(delivered));
      listCalls += 1;
      return Promise.resolve(shipmentPage([activeShipment]));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    fireEvent.click(within(card).getByRole("button", { name: /bản đồ GPS/i }));
    expect(within(card).getByTestId("tracking-map")).toHaveTextContent("shipment-1");

    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));

    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(within(card).getByTestId("tracking-map")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /giao hàng|giao thất bại/i })).not.toBeInTheDocument();
    expect(listCalls).toBe(2);
    expect(screen.getByText("1", { selector: ".summary-card:nth-child(2) h3" })).toBeInTheDocument();
    expect(within(card).getByLabelText("Cảnh báo giao hàng")).toHaveTextContent("Nguy cơ giao trễ: Không");
    expect(within(card).getByLabelText("Cảnh báo giao hàng")).toHaveTextContent("Đã quá hạn: Không");
  });

  it("applies other lifecycle transitions and advances the available action", async () => {
    const assigned = { ...activeShipment, currentStatus: "ASSIGNED" };
    const pickedUp = { ...activeShipment, currentStatus: "PICKED_UP", version: 5 };
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === "PATCH" ? Promise.resolve(response(pickedUp)) : Promise.resolve(shipmentPage([assigned])));
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));

    fireEvent.click(within(card).getByRole("button", { name: /lấy hàng/i }));
    await waitFor(() => expect(within(card).getByText(statusLabels.PICKED_UP)).toBeInTheDocument());
    expect(within(card).getByRole("button", { name: /bắt đầu vận chuyển/i })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /giao hàng|giao thất bại/i })).not.toBeInTheDocument();
  });

  it("renders confirmed FAILED_DELIVERY with the submitted reason and no terminal actions", async () => {
    const failed = { ...activeShipment, currentStatus: "FAILED_DELIVERY", version: 5, lateRisk: false };
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === "PATCH" ? Promise.resolve(response(failed)) : Promise.resolve(shipmentPage([activeShipment])));
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));

    fireEvent.click(within(card).getByRole("button", { name: /giao thất bại/i }));
    fireEvent.change(within(card).getByRole("textbox"), { target: { value: "Không liên hệ được" } });
    fireEvent.click(within(card).getByRole("button", { name: /xác nhận giao thất bại/i }));

    await waitFor(() => expect(within(card).getByText(statusLabels.FAILED_DELIVERY)).toBeInTheDocument());
    expect(within(card).queryByRole("button", { name: /giao hàng|giao thất bại/i })).not.toBeInTheDocument();
    const patchCall = fetchMock.mock.calls.find(([, options]) => options?.method === "PATCH")!;
    expect(JSON.parse(patchCall[1].body)).toMatchObject({ newStatus: "FAILED_DELIVERY", reason: "Không liên hệ được" });
  });

  it("leaves the current badge unchanged when the mutation fails", async () => {
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) =>
      options?.method === "PATCH" ? Promise.resolve(response({ message: "Server error" }, 500)) : Promise.resolve(shipmentPage([activeShipment])));
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));

    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await screen.findByRole("alert");
    expect(within(card).getByText(statusLabels.IN_TRANSIT)).toBeInTheDocument();
    expect(within(card).queryByText(statusLabels.DELIVERED)).not.toBeInTheDocument();
  });

  it("keeps the confirmed status if the follow-up list request fails", async () => {
    const delivered = { ...activeShipment, currentStatus: "DELIVERED", version: 5, lateRisk: false };
    let listCalls = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (options?.method === "PATCH") return Promise.resolve(response(delivered));
      listCalls += 1;
      return listCalls === 1 ? Promise.resolve(shipmentPage([activeShipment])) : Promise.reject(new Error("List offline"));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));

    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(await screen.findByRole("alert")).toHaveTextContent("không thể tải lại danh sách");
  });

  it("keeps the existing 409 refresh behavior", async () => {
    const latest = { ...activeShipment, currentStatus: "DELIVERED", version: 5, lateRisk: false, isOverdue: false };
    let listCalls = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (options?.method === "PATCH") return Promise.resolve(response({ message: "Version conflict" }, 409));
      listCalls += 1;
      return Promise.resolve(shipmentPage([listCalls === 1 ? activeShipment : latest]));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));

    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(await screen.findByRole("alert")).toHaveTextContent("cập nhật bởi thao tác khác");
  });

  it("does not apply a pending mutation response after the token session changes", async () => {
    let resolvePatch!: (value: ReturnType<typeof response>) => void;
    const pendingPatch = new Promise<ReturnType<typeof response>>((resolve) => { resolvePatch = resolve; });
    const oldShipment = { ...activeShipment, trackingCode: "OLDSESSION" };
    const newShipment = { ...activeShipment, id: "shipment-new", trackingCode: "NEWSESSION" };
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (options?.method === "PATCH") return pendingPatch;
      const authorization = new Headers(options?.headers).get("Authorization");
      return Promise.resolve(shipmentPage([authorization === "Bearer old-token" ? oldShipment : newShipment]));
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<DriverDashboard token="old-token" />);
    const oldCard = await screen.findByText("OLDSESSION").then(() => cardFor("OLDSESSION"));

    fireEvent.click(within(oldCard).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(true));
    view.rerender(<DriverDashboard token="new-token" />);
    expect(await screen.findByText("NEWSESSION")).toBeInTheDocument();

    await act(async () => resolvePatch(response({ ...oldShipment, currentStatus: "DELIVERED", version: 5 })));
    expect(screen.queryByText("OLDSESSION")).not.toBeInTheDocument();
    expect(screen.getByText("NEWSESSION")).toBeInTheDocument();
  });
  it("does not restore a revoked shipment from an already pending list request", async () => {
    let resolveList!: (value: ReturnType<typeof shipmentPage>) => void;
    const fetchMock = vi.fn().mockResolvedValueOnce(shipmentPage([activeShipment]))
      .mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="fixture" />);
    await screen.findByText("TEST001");
    fireEvent.click(screen.getByRole("button", { name: "Xem bản đồ GPS" }));
    fireEvent.click(screen.getByRole("button", { name: "Làm mới" }));
    fireEvent.click(screen.getByRole("button", { name: "Revoke fixture" }));
    expect(screen.queryByText("TEST001")).toBeNull();
    await act(async () => resolveList(shipmentPage([activeShipment])));
    expect(screen.queryByText("TEST001")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Bạn không còn quyền");
  });

});
