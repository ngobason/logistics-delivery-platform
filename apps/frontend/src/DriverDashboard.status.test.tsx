import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DriverDashboard from "./DriverDashboard";
import { statusLabels } from "./shipment-status";

vi.mock("./TrackingMap", () => ({
  TrackingMap: ({ shipmentId, onAccessLost, onVersionChange, onGpsUpdate }: { shipmentId: string; onAccessLost?: () => void; onVersionChange?: (version: number, terminal: boolean) => void; onGpsUpdate?: () => void }) => <div data-testid="tracking-map">{shipmentId}<button onClick={onAccessLost}>Revoke fixture</button><button onClick={() => onVersionChange?.(5, true)}>Terminal fixture</button><button onClick={onGpsUpdate}>SSE GPS fixture</button></div>,
}));

vi.mock("./GpsSimulatorControls", () => ({
  GpsSimulatorControls: ({ onReplayState }: { onReplayState?: (state: {
    progress: number; pending: number; acknowledged: number; atDestination: boolean; offline: boolean;
    syncing: boolean; recovered: boolean; error: string; syncError: string; status: "running" | "complete" | "failed";
    lastGenerated: { eventId: string; recordedAt: string; sequenceNumber: number } | null;
  } | null) => void }) => {
    const lastGenerated = { eventId: "generated-final", recordedAt: "2026-12-23T10:01:00.000Z", sequenceNumber: 9 };
    const state = (overrides: Partial<{
      progress: number; pending: number; acknowledged: number; status: "running" | "complete" | "failed";
      lastGenerated: typeof lastGenerated | null;
    }> = {}) => ({ progress: 40, pending: 0, acknowledged: 0, atDestination: false, offline: false,
      syncing: false, recovered: false, error: "", syncError: "", status: "running" as const,
      lastGenerated: null, ...overrides });
    return <div aria-label="Mô phỏng GPS fixture">
      <button onClick={() => onReplayState?.(state())}>Xem vị trí</button>
      <button onClick={() => onReplayState?.(state({ pending: 1, lastGenerated }))}>Fixture: chờ đồng bộ</button>
      <button onClick={() => onReplayState?.(state({ status: "failed", pending: 1, lastGenerated }))}>Fixture: replay lỗi</button>
      <button onClick={() => onReplayState?.(state({ status: "complete", acknowledged: 1, lastGenerated }))}>Fixture: API đã chấp nhận</button>
      <button onClick={() => onReplayState?.(state({ status: "failed", lastGenerated: null }))}>Dừng cập nhật vị trí</button>
    </div>;
  },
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
function trackingResponse(shipment: typeof activeShipment, distanceMetres = 80) {
  return response({ shipmentId: shipment.id, version: shipment.version, currentStatus: shipment.currentStatus,
    deliveryConfirmation: { gpsEventId: `event-${shipment.id}`, distanceMetres,
      recordedAt: "2026-12-23T10:00:00.000Z", sequenceNumber: 7 } });
}

function trackingResponseAt(shipment: typeof activeShipment, distanceMetres: number, recordedAt: string, sequenceNumber: number) {
  return response({ shipmentId: shipment.id, version: shipment.version, currentStatus: shipment.currentStatus,
    deliveryConfirmation: { gpsEventId: `event-${shipment.id}-${sequenceNumber}`, distanceMetres, recordedAt, sequenceNumber } });
}

function cardFor(code: string) {
  return screen.getByText(code).closest("article") as HTMLElement;
}

async function renderGuard(readTracking: (call: number) => ReturnType<typeof response> = () => trackingResponse(activeShipment)) {
  let trackingCalls = 0;
  const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
    if (url.endsWith("/tracking")) return Promise.resolve(readTracking(trackingCalls++));
    if (options?.method === "PATCH") return Promise.resolve(response({ ...activeShipment, currentStatus: "DELIVERED", version: 5 }));
    return Promise.resolve(shipmentPage([activeShipment]));
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<DriverDashboard token="guard-token" />);
  const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
  await waitFor(() => expect(trackingCalls).toBeGreaterThan(0));
  return { card, fetchMock, trackingCalls: () => trackingCalls };
}

function deliveredButton(card: HTMLElement): HTMLButtonElement {
  return within(card).getByRole("button", { name: "Đã giao hàng" }) as HTMLButtonElement;
}

describe("DriverDashboard status mutation synchronization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("confirm", vi.fn(() => true));
    let keyCount = 0;
    vi.stubGlobal("crypto", { randomUUID: () => `status-test-key-${++keyCount}` });
  });

  afterEach(() => { vi.useRealTimers(); });

  it("shows simulated GPS only for assigned IN_TRANSIT cards and removes it on terminal tracking", async () => {
    const fixtures = [activeShipment, { ...activeShipment, id: "picked-up", trackingCode: "PICKEDUP", currentStatus: "PICKED_UP" },
      { ...activeShipment, id: "unassigned", trackingCode: "NOASSIGNMENT", driverId: null }];
    const fetchMock = vi.fn().mockImplementation((url: string) => url.endsWith("/tracking")
      ? Promise.resolve(trackingResponse(activeShipment)) : Promise.resolve(shipmentPage(fixtures)));
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="fixture" />);
    await screen.findByText("TEST001");
    expect(screen.getAllByRole("button", { name: "Xem vị trí" })).toHaveLength(1);
    const card = within(cardFor("TEST001"));
    await waitFor(() => expect(card.getByRole("button", { name: "Đã giao hàng" })).toBeEnabled());
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/tracking"))).toHaveLength(1);
    fireEvent.click(card.getByRole("button", { name: "Xem bản đồ GPS" }));
    fireEvent.click(card.getByRole("button", { name: "Terminal fixture" }));
    expect(screen.queryByRole("button", { name: "Xem vị trí" })).toBeNull();
  });

  it("never merges stored command ETA with live AI metadata when the read refresh fails", async () => {
    const live = { ...activeShipment, etaSource: "ai", etaObservedAt: new Date().toISOString(),
      estimatedDeliveryAt: new Date(Date.now() + 300_000).toISOString() };
    let lists = 0;
    vi.stubGlobal("fetch", vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (_url.endsWith("/tracking")) return Promise.resolve(trackingResponse(live));
      if (options?.method === "PATCH") return Promise.resolve(response({ ...activeShipment, currentStatus: "DELIVERED", version: 5,
        estimatedDeliveryAt: "2099-01-01T00:00:00Z" }));
      return Promise.resolve(++lists === 1 ? shipmentPage([live]) : response({ message: "Unavailable" }, 503));
    }));
    render(<DriverDashboard token="test-token" />);
    expect(await screen.findByText("ETA do AI dự báo")).toBeInTheDocument();
    const card = cardFor("TEST001");
    await waitFor(() => expect(within(card).getByRole("button", { name: "Đã giao hàng" })).toBeEnabled());
    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(within(card).queryByText("ETA do AI dự báo")).toBeNull(); expect(within(card).getByText("Chưa có dự báo")).toBeInTheDocument();
  });

  it("renders authoritative DELIVERED response immediately and ignores an older list version", async () => {
    let listCalls = 0;
    const trackingSignals: AbortSignal[] = [];
    const delivered = { ...activeShipment, currentStatus: "DELIVERED", version: 5,
      deliveredAt: "2026-12-16T12:00:00.000Z", lateRisk: false };
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (_url.endsWith("/tracking")) {
        trackingSignals.push(options?.signal as AbortSignal);
        return Promise.resolve(trackingResponse(activeShipment));
      }
      if (options?.method === "PATCH") return Promise.resolve(response(delivered));
      listCalls += 1;
      return Promise.resolve(shipmentPage([activeShipment]));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    fireEvent.click(within(card).getByRole("button", { name: /bản đồ GPS/i }));
    expect(within(card).getByTestId("tracking-map")).toHaveTextContent("shipment-1");

    await waitFor(() => expect(within(card).getByRole("button", { name: "Đã giao hàng" })).toBeEnabled());
    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));

    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(trackingSignals[0].aborted).toBe(true);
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
      _url.endsWith("/tracking") ? Promise.resolve(response({ shipmentId: activeShipment.id, version: 4, deliveryConfirmation: null })) :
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
      _url.endsWith("/tracking") ? Promise.resolve(response({ shipmentId: activeShipment.id, version: 4, deliveryConfirmation: null })) :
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
      _url.endsWith("/tracking") ? Promise.resolve(trackingResponse(activeShipment)) :
      options?.method === "PATCH" ? Promise.resolve(response({ message: "Server error" }, 500)) : Promise.resolve(shipmentPage([activeShipment])));
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    await waitFor(() => expect(within(card).getByRole("button", { name: "Đã giao hàng" })).toBeEnabled());
    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await screen.findByRole("alert");
    expect(within(card).getByText(statusLabels.IN_TRANSIT)).toBeInTheDocument();
    expect(within(card).queryByText(statusLabels.DELIVERED)).not.toBeInTheDocument();
  });

  it("keeps the confirmed status if the follow-up list request fails", async () => {
    const delivered = { ...activeShipment, currentStatus: "DELIVERED", version: 5, lateRisk: false };
    let listCalls = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (_url.endsWith("/tracking")) return Promise.resolve(trackingResponse(activeShipment));
      if (options?.method === "PATCH") return Promise.resolve(response(delivered));
      listCalls += 1;
      return listCalls === 1 ? Promise.resolve(shipmentPage([activeShipment])) : Promise.reject(new Error("List offline"));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    await waitFor(() => expect(within(card).getByRole("button", { name: "Đã giao hàng" })).toBeEnabled());
    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(await screen.findByRole("alert")).toHaveTextContent("không thể tải lại danh sách");
  });

  it("keeps the existing 409 refresh behavior", async () => {
    const latest = { ...activeShipment, currentStatus: "DELIVERED", version: 5, lateRisk: false, isOverdue: false };
    let listCalls = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (_url.endsWith("/tracking")) return Promise.resolve(trackingResponse(activeShipment));
      if (options?.method === "PATCH") return Promise.resolve(response({ message: "Version conflict" }, 409));
      listCalls += 1;
      return Promise.resolve(shipmentPage([listCalls === 1 ? activeShipment : latest]));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="test-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    await waitFor(() => expect(within(card).getByRole("button", { name: "Đã giao hàng" })).toBeEnabled());

    fireEvent.click(within(card).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(within(card).getByText(statusLabels.DELIVERED)).toBeInTheDocument());
    expect(await screen.findByRole("alert")).toHaveTextContent("cập nhật bởi thao tác khác");
  });

  it("does not apply a pending mutation response after the token session changes", async () => {
    let resolvePatch!: (value: ReturnType<typeof response>) => void;
    const pendingPatch = new Promise<ReturnType<typeof response>>((resolve) => { resolvePatch = resolve; });
    const trackingSignals: AbortSignal[] = [];
    const oldShipment = { ...activeShipment, trackingCode: "OLDSESSION" };
    const newShipment = { ...activeShipment, id: "shipment-new", trackingCode: "NEWSESSION" };
    const fetchMock = vi.fn().mockImplementation((_url: string, options?: RequestInit) => {
      if (_url.endsWith("/tracking")) {
        trackingSignals.push(options?.signal as AbortSignal);
        const tracked = new Headers(options?.headers).get("Authorization") === "Bearer old-token" ? oldShipment : newShipment;
        return Promise.resolve(trackingResponse(tracked));
      }
      if (options?.method === "PATCH") return pendingPatch;
      const authorization = new Headers(options?.headers).get("Authorization");
      return Promise.resolve(shipmentPage([authorization === "Bearer old-token" ? oldShipment : newShipment]));
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<DriverDashboard token="old-token" />);
    const oldCard = await screen.findByText("OLDSESSION").then(() => cardFor("OLDSESSION"));
    await waitFor(() => expect(within(oldCard).getByRole("button", { name: "Đã giao hàng" })).toBeEnabled());
    fireEvent.click(within(oldCard).getByRole("button", { name: /giao hàng/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(true));
    view.rerender(<DriverDashboard token="new-token" />);
    expect(await screen.findByText("NEWSESSION")).toBeInTheDocument();
    expect(trackingSignals[0].aborted).toBe(true);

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

  it.each([
    { label: "missing canonical GPS", read: () => response({ shipmentId: activeShipment.id, version: 4, deliveryConfirmation: null }), eligible: false },
    { label: "distance above 100 metres", read: () => trackingResponse(activeShipment, 100.01), eligible: false },
    { label: "distance equal to 100 metres", read: () => trackingResponse(activeShipment, 100), eligible: true },
    { label: "distance below 100 metres", read: () => trackingResponse(activeShipment, 99.99), eligible: true },
    { label: "qualifying GPS older than 30 seconds", read: () => trackingResponseAt(activeShipment, 80, "2020-01-01T00:00:00.000Z", 1), eligible: true },
  ])("applies delivery radius and freshness rules for $label", async ({ read, eligible }) => {
    const { card } = await renderGuard(read);
    await waitFor(() => expect(deliveredButton(card).disabled).toBe(!eligible));
    if (eligible) expect(within(card).getByRole("status")).toHaveTextContent("Đã đến điểm giao hàng.");
    else expect(within(card).getByRole("status")).toHaveTextContent(/Chưa có vị trí tài xế|Chưa đến điểm giao hàng/);
    expect(screen.queryByTestId("tracking-map")).toBeNull();
  });

  it("keeps pending and failed replay events blocked even after the API accepted another batch", async () => {
    const { card } = await renderGuard(() => trackingResponse(activeShipment));
    expect(deliveredButton(card)).toBeEnabled();
    fireEvent.click(within(card).getByRole("button", { name: "Xem vị trí" }));
    expect(deliveredButton(card)).toBeDisabled();
    fireEvent.click(within(card).getByRole("button", { name: "Dừng cập nhật vị trí" }));
    expect(deliveredButton(card)).toBeEnabled();
    fireEvent.click(within(card).getByRole("button", { name: "Fixture: chờ đồng bộ" }));
    expect(deliveredButton(card)).toBeDisabled();
    fireEvent.click(within(card).getByRole("button", { name: "Fixture: replay lỗi" }));
    expect(deliveredButton(card)).toBeDisabled();
  });

  it.each([
    { label: "older timestamp despite a higher sequence", recordedAt: "2026-12-23T10:00:00.000Z", sequenceNumber: 99, distance: 80, eligible: false },
    { label: "same timestamp with an older sequence", recordedAt: "2026-12-23T10:01:00.000Z", sequenceNumber: 8, distance: 80, eligible: false },
    { label: "final generated event processed by GPS Worker", recordedAt: "2026-12-23T10:01:00.000Z", sequenceNumber: 9, distance: 80, eligible: true },
    { label: "newer canonical event", recordedAt: "2026-12-23T10:02:00.000Z", sequenceNumber: 1, distance: 80, eligible: true },
    { label: "newer canonical event outside the radius", recordedAt: "2026-12-23T10:02:00.000Z", sequenceNumber: 10, distance: 100.01, eligible: false },
  ])("orders canonical GPS by recordedAt and sequenceNumber: $label", async ({ recordedAt, sequenceNumber, distance, eligible }) => {
    const { card } = await renderGuard(() => trackingResponseAt(activeShipment, distance, recordedAt, sequenceNumber));
    fireEvent.click(within(card).getByRole("button", { name: "Fixture: API đã chấp nhận" }));
    expect(deliveredButton(card).disabled).toBe(!eligible);
  });

  it("does not let the delivery action handler bypass an ineligible canonical location", async () => {
    const { card, fetchMock } = await renderGuard(() => response({ shipmentId: activeShipment.id, version: 4, deliveryConfirmation: null }));
    const button = deliveredButton(card) as HTMLButtonElement;
    expect(button).toBeDisabled();
    button.disabled = false;
    fireEvent.click(button);
    expect(fetchMock.mock.calls.some(([, options]) => options?.method === "PATCH")).toBe(false);
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it("invalidates old eligibility after a GPS SSE event and enables only after a processed canonical read", async () => {
    let canonical = trackingResponseAt(activeShipment, 80, "2026-12-23T10:00:00.000Z", 7);
    const { card } = await renderGuard(() => canonical);
    fireEvent.click(within(card).getByRole("button", { name: "Fixture: API đã chấp nhận" }));
    expect(deliveredButton(card)).toBeDisabled();
    fireEvent.click(within(card).getByRole("button", { name: "Xem bản đồ GPS" }));
    fireEvent.click(within(card).getByRole("button", { name: "SSE GPS fixture" }));
    expect(deliveredButton(card)).toBeDisabled();
    canonical = trackingResponseAt(activeShipment, 80, "2026-12-23T10:01:00.000Z", 9);
    await act(async () => { await new Promise<void>(resolve => window.setTimeout(resolve, 3100)); });
    expect(deliveredButton(card)).toBeEnabled();
  });

  it("handles backend DELIVERY_LOCATION_NOT_ELIGIBLE and refreshes eligibility", async () => {
    let trackingValue = trackingResponse(activeShipment);
    let trackingCalls = 0;
    let patchCalls = 0;
    const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
      if (url.endsWith("/tracking")) { trackingCalls += 1; return Promise.resolve(trackingValue); }
      if (options?.method === "PATCH") {
        patchCalls += 1;
        trackingValue = response({ shipmentId: activeShipment.id, version: 4, deliveryConfirmation: null });
        return Promise.resolve(response({ code: "DELIVERY_LOCATION_NOT_ELIGIBLE" }, 409));
      }
      return Promise.resolve(shipmentPage([activeShipment]));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="guard-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    await waitFor(() => expect(deliveredButton(card)).toBeEnabled());
    fireEvent.click(deliveredButton(card));
    expect(await screen.findByRole("alert")).toHaveTextContent("Đang xác nhận vị trí. Vui lòng chờ cập nhật rồi thử lại.");
    await waitFor(() => expect(trackingCalls).toBeGreaterThanOrEqual(2));
    expect(deliveredButton(card)).toBeDisabled();
    trackingValue = trackingResponse(activeShipment, 90);
    await act(async () => { await new Promise<void>(resolve => window.setTimeout(resolve, 3100)); });
    expect(deliveredButton(card)).toBeEnabled();
    expect(patchCalls).toBe(1);
  });

  it("prevents overlapping polls and clears a positive result after a failed tracking read", async () => {
    let resolveInitial!: (value: ReturnType<typeof response>) => void;
    let trackingCalls = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith("/tracking")) {
        trackingCalls += 1;
        return trackingCalls === 1 ? new Promise(resolve => { resolveInitial = resolve; }) : Promise.resolve(response({}, 503));
      }
      return Promise.resolve(shipmentPage([activeShipment]));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="guard-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    await waitFor(() => expect(trackingCalls).toBe(1));
    await act(async () => { await new Promise<void>(resolve => window.setTimeout(resolve, 3100)); });
    expect(trackingCalls).toBe(1);
    await act(async () => resolveInitial(trackingResponse(activeShipment)));
    await waitFor(() => expect(deliveredButton(card)).toBeEnabled());
    await act(async () => { await new Promise<void>(resolve => window.setTimeout(resolve, 3100)); });
    expect(trackingCalls).toBe(2);
    expect(deliveredButton(card)).toBeDisabled();
  }, 15_000);

  it("does not restore a positive result from a REST read that started before a GPS SSE update", async () => {
    let resolveTracking!: (value: ReturnType<typeof response>) => void;
    const fetchMock = vi.fn().mockImplementation((url: string) => url.endsWith("/tracking")
      ? new Promise(resolve => { resolveTracking = resolve; }) : Promise.resolve(shipmentPage([activeShipment])));
    vi.stubGlobal("fetch", fetchMock);
    render(<DriverDashboard token="guard-token" />);
    const card = await screen.findByText("TEST001").then(() => cardFor("TEST001"));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/tracking"))).toBe(true));
    fireEvent.click(within(card).getByRole("button", { name: "Xem bản đồ GPS" }));
    fireEvent.click(within(card).getByRole("button", { name: "SSE GPS fixture" }));
    await act(async () => resolveTracking(trackingResponse(activeShipment)));
    expect(deliveredButton(card)).toBeDisabled();
  });

  it("aborts tracking requests and clears their timer on unmount", async () => {
    let resolveTracking!: (value: ReturnType<typeof response>) => void;
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn().mockImplementation((url: string, options?: RequestInit) => {
      if (url.endsWith("/tracking")) {
        signal = options?.signal as AbortSignal | undefined;
        return new Promise(resolve => { resolveTracking = resolve; });
      }
      return Promise.resolve(shipmentPage([activeShipment]));
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<DriverDashboard token="guard-token" />);
    await screen.findByText("TEST001");
    await waitFor(() => expect(signal).toBeDefined());
    view.unmount();
    expect(signal?.aborted).toBe(true);
    resolveTracking(trackingResponse(activeShipment));
    await Promise.resolve();
  });

});
