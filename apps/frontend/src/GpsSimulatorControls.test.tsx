import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GpsSimulatorControls } from "./GpsSimulatorControls";
import { SessionFetch, createSessionFetch, type Session, type ProtectedFetch } from "./auth-session";
import { fetchAzureDeliveryRoute } from "./delivery-route";
import type { SimulationEvent } from "./gps-simulation";
import type { ReplayState } from "./gps-simulation-replay";

vi.mock("./delivery-route", async importOriginal => ({
  ...await importOriginal<typeof import("./delivery-route")>(), fetchAzureDeliveryRoute: vi.fn(),
}));
const id = "11111111-1111-4111-8111-111111111111";
const detail = { id, driverId: "22222222-2222-4222-8222-222222222222", currentStatus: "IN_TRANSIT",
  pickup: { coordinates: { latitude: 10, longitude: 106 } },
  dropoff: { coordinates: { latitude: 10.00002, longitude: 106.00002 } } };
const route = { positions: [[10, 106], [10.00002, 106], [10.00002, 106.00002]] as [number, number][],
  distanceMeters: 4, durationSeconds: 1 };
let current = detail;
let batches: SimulationEvent[][];
let ingestion: (events: SimulationEvent[]) => Promise<Response>;
let requests: ReturnType<typeof vi.fn<ProtectedFetch>>;

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-23T10:00:00Z"));
  vi.stubGlobal("confirm", vi.fn(() => true));
  current = { ...detail }; batches = [];
  ingestion = async events => Response.json({ accepted: events.length, eventIds: events.map(e => e.eventId) }, { status: 202 });
  vi.mocked(fetchAzureDeliveryRoute).mockReset().mockResolvedValue(route);
  requests = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/locations")) {
      const { events } = JSON.parse(init!.body as string) as { events: SimulationEvent[] };
      batches.push(events);
      return ingestion(events);
    }
    return Response.json(current);
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function mount(overrides: Partial<Parameters<typeof GpsSimulatorControls>[0]> = {}) {
  const props = { shipmentId: id, token: "driver-token", enabled: true,
    workspaceLock: { current: null as AbortController | null }, ...overrides };
  const view = render(<SessionFetch.Provider value={requests}><GpsSimulatorControls {...props} /></SessionFetch.Provider>);
  return { ...view, props };
}
async function start() {
  fireEvent.click(screen.getByRole("button", { name: "Xem vị trí" }));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

it("uses current shipment coordinates, completes at the route endpoint, and never changes status", async () => {
  mount(); await start();
  expect(fetchAzureDeliveryRoute).toHaveBeenCalledExactlyOnceWith(detail.pickup.coordinates, detail.dropoff.coordinates,
    requests, "driver-token", expect.any(AbortSignal));
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(screen.getByText(/Đã đến cuối tuyến đường/)).toBeInTheDocument();
  expect(screen.getByRole("progressbar", { name: "Tiến độ hành trình" })).toHaveValue(100);
  expect(screen.getByText(/Đã gửi: \d+ · Chờ đồng bộ: 0/)).toBeInTheDocument();
  expect(screen.queryByText("Không tải lại hoặc rời trang khi chưa đồng bộ.")).toBeNull();
  const points = batches.flat();
  expect(points.map(p => [p.latitude, p.longitude])).toContainEqual([10.00002, 106]);
  expect(points.at(-1)).toMatchObject({ latitude: 10.00002, longitude: 106.00002 });
  points.forEach((p, i) => {
    expect(Object.keys(p).sort()).toEqual(["eventId", "shipmentId", "latitude", "longitude", "speedKmh", "heading", "sequenceNumber", "recordedAt"].sort());
    expect(p.eventId).toMatch(/^[0-9a-f-]{36}$/i); expect(p.shipmentId).toBe(id);
    expect(p.heading).toBeGreaterThanOrEqual(0); expect(p.heading).toBeLessThan(360); expect(Number.isInteger(p.heading)).toBe(true);
    expect(p.speedKmh).toBeGreaterThanOrEqual(5); expect(p.speedKmh).toBeLessThanOrEqual(120);
    expect(Date.parse(p.recordedAt)).toBeLessThanOrEqual(Date.now());
    expect(p.sequenceNumber).toBe(i);
    if (i) expect(Date.parse(p.recordedAt)).toBeGreaterThanOrEqual(Date.parse(points[i - 1].recordedAt));
  });
  expect(requests.mock.calls.every(([, init]) => init?.method !== "PATCH")).toBe(true);
  const count = batches.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(batches).toHaveLength(count);
});

it("splits crossed geometry into batches of at most 100", async () => {
  const dense: [number, number][] = Array.from({ length: 250 }, (_, i) => [10 + i * 0.00000001, 106]);
  dense.push([10.01, 106]);
  vi.mocked(fetchAzureDeliveryRoute).mockResolvedValue({ ...route, positions: dense });
  mount(); await start();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(Math.max(...batches.map(b => b.length))).toBe(100);
  expect(batches.every(b => b.length <= 100)).toBe(true);
  const points = batches.flat();
  for (const [latitude, longitude] of dense.slice(0, -1)) expect(points).toContainEqual(expect.objectContaining({ latitude, longitude }));
});

it("keeps buffering after three transient failures and synchronizes automatically", async () => {
  vi.mocked(fetchAzureDeliveryRoute).mockResolvedValue({ ...route, positions: [[10, 106], [10.01, 106]] });
  ingestion = async () => { throw new TypeError("network unavailable"); };
  mount(); await start();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(batches).toHaveLength(3);
  expect(batches[1]).toEqual(batches[0]); expect(batches[2]).toEqual(batches[0]);
  await act(async () => { await vi.advanceTimersByTimeAsync(17_000); });
  expect(screen.getByText(/Đang di chuyển · 10%/)).toBeInTheDocument();
  expect(screen.getByRole("progressbar", { name: "Tiến độ hành trình" })).toHaveValue(10);
  expect(screen.getByText(/Mất kết nối/)).toBeInTheDocument();
  expect(screen.getByText(/Chờ đồng bộ: 7/)).toBeInTheDocument();
  expect(screen.getByText(/Đã gửi: 0 · Chờ đồng bộ: 7/)).toBeInTheDocument();
  expect(screen.getByText("Không tải lại hoặc rời trang khi chưa đồng bộ.")).toBeInTheDocument();
  ingestion = async events => Response.json({ accepted: events.length, eventIds: events.map(e => e.eventId) }, { status: 202 });
  await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByText("Đã đồng bộ")).toBeInTheDocument();
  expect(screen.getByText(/Đã gửi: 7 · Chờ đồng bộ: 0/)).toBeInTheDocument();
  expect(screen.queryByText("Không tải lại hoặc rời trang khi chưa đồng bộ.")).toBeNull();
  expect(fetchAzureDeliveryRoute).toHaveBeenCalledTimes(1);
});

it("retries malformed acknowledgements with the same payload and can recover", async () => {
  let calls = 0;
  ingestion = async events => ++calls === 1 ? Response.json({ accepted: 0, eventIds: [] }, { status: 202 })
    : Response.json({ accepted: events.length, eventIds: events.map(e => e.eventId) }, { status: 202 });
  mount(); await start();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(batches[1]).toEqual(batches[0]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shows pending destination state, warns before discarding RAM events, and completes only after replay", async () => {
  ingestion = async () => { throw new TypeError("network unavailable"); };
  const view = mount(); await start();
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(screen.getByText(/Đã đến cuối tuyến đường – Chờ đồng bộ/)).toBeInTheDocument();
  expect(screen.getByText(/Đã gửi: 0/)).toBeInTheDocument();
  expect(view.props.workspaceLock.current).not.toBeNull();
  const leaving = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving); expect(leaving.defaultPrevented).toBe(true);
  vi.mocked(window.confirm).mockReturnValue(false);
  fireEvent.click(screen.getByRole("button", { name: "Dừng cập nhật vị trí" }));
  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("chưa đồng bộ"));
  expect(view.props.workspaceLock.current).not.toBeNull();
  ingestion = async events => Response.json({ accepted: events.length, eventIds: events.map(e => e.eventId) }, { status: 202 });
  await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.queryByText(/Chờ đồng bộ GPS/)).toBeNull();
  expect(screen.getByText(/Đã đến cuối tuyến đường · 100%/)).toBeInTheDocument();
  expect(screen.getByText("Đã đồng bộ")).toBeInTheDocument();
  expect(view.props.workspaceLock.current).toBeNull();
});

it("discards unsynchronized events only after confirmed stop and removes recovery work", async () => {
  ingestion = async () => { throw new TypeError("network unavailable"); };
  const view = mount(); await start();
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  fireEvent.click(screen.getByRole("button", { name: "Dừng cập nhật vị trí" }));
  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("chưa đồng bộ"));
  const calls = batches.length;
  await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(30_000); });
  expect(batches).toHaveLength(calls);
  expect(view.props.workspaceLock.current).toBeNull();
  const leaving = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving); expect(leaving.defaultPrevented).toBe(false);
});

it("reports a safe replay state after manual stop so discarded events do not block delivery forever", async () => {
  const states: (ReplayState | null)[] = [];
  ingestion = async () => { throw new TypeError("network unavailable"); };
  mount({ onReplayState: state => states.push(state) });
  await start();
  expect(states.at(-1)?.pending).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Dừng cập nhật vị trí" }));
  expect(states.at(-1)).toMatchObject({ status: "failed", pending: 0, lastGenerated: null, syncing: false });
});

it("keeps the last acknowledged event as the worker-processing watermark after manual stop", async () => {
  const states: (ReplayState | null)[] = [];
  mount({ onReplayState: state => states.push(state) });
  await start();
  const activeState = states.at(-1);
  expect(activeState?.lastAcknowledged).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Dừng cập nhật vị trí" }));
  expect(states.at(-1)).toMatchObject({ status: "failed", pending: 0, lastGenerated: activeState?.lastAcknowledged });
});

it("prevents duplicate starts across cards and allows a new start after manual stop", async () => {
  const lock = { current: null as AbortController | null };
  render(<SessionFetch.Provider value={requests}><section aria-label="first"><GpsSimulatorControls shipmentId={id} token="t" enabled workspaceLock={lock} /></section>
    <section aria-label="second"><GpsSimulatorControls shipmentId="other" token="t" enabled workspaceLock={lock} /></section></SessionFetch.Provider>);
  const first = within(screen.getByRole("region", { name: "first" }));
  const second = within(screen.getByRole("region", { name: "second" }));
  const button = first.getByRole("button");
  fireEvent.click(button); fireEvent.click(second.getByRole("button"));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(fetchAzureDeliveryRoute).toHaveBeenCalledTimes(1);
  expect(second.getByRole("alert")).toHaveTextContent(/vận đơn khác/);
  fireEvent.click(first.getByRole("button", { name: "Dừng cập nhật vị trí" }));
  const count = batches.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(batches).toHaveLength(count); expect(lock.current).toBeNull();
  fireEvent.click(first.getByRole("button"));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(fetchAzureDeliveryRoute).toHaveBeenCalledTimes(2);
});

it.each(["DELIVERED", "FAILED_DELIVERY"])("stops when current shipment becomes %s even with the map collapsed", async status => {
  mount(); await start(); current = { ...detail, currentStatus: status };
  const count = batches.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(batches).toHaveLength(count); expect(screen.getByRole("alert")).toHaveTextContent(/không còn đang vận chuyển/);
});

it("stops immediately on ingestion access loss without retry", async () => {
  ingestion = async () => Response.json({}, { status: 403 });
  mount(); await start();
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(batches).toHaveLength(1); expect(screen.getByRole("alert")).toHaveTextContent(/không còn quyền/);
});

it("does not acquire a route for a terminal shipment", async () => {
  current = { ...detail, currentStatus: "DELIVERED" }; mount(); await start();
  expect(fetchAzureDeliveryRoute).not.toHaveBeenCalled(); expect(batches).toHaveLength(0);
});

it("reports Azure failure with zero GPS submissions", async () => {
  vi.mocked(fetchAzureDeliveryRoute).mockRejectedValue(new Error("upstream failed"));
  mount(); await start(); expect(batches).toHaveLength(0);
  expect(screen.getByRole("alert")).toHaveTextContent(/Không tải được tuyến đường Azure Maps/);
});

it("rejects degenerate provider geometry without submitting GPS", async () => {
  vi.mocked(fetchAzureDeliveryRoute).mockResolvedValue({ ...route, positions: [[10, 106], [10, 106]] });
  mount(); await start(); expect(batches).toHaveLength(0);
  expect(screen.getByRole("alert")).toHaveTextContent(/Tuyến đường quá ngắn/);
});

it("does not acquire a route after shipment access is denied", async () => {
  requests.mockResolvedValue(Response.json({}, { status: 403 }));
  mount(); await start();
  expect(fetchAzureDeliveryRoute).not.toHaveBeenCalled(); expect(batches).toHaveLength(0);
  expect(screen.getByRole("alert")).toHaveTextContent(/Không thể truy cập vận đơn/);
});

it("ignores a late route response after cancellation", async () => {
  let resolve!: (value: typeof route) => void;
  vi.mocked(fetchAzureDeliveryRoute).mockReturnValue(new Promise(r => { resolve = r; }));
  const view = mount(); await start();
  fireEvent.click(screen.getByRole("button", { name: "Dừng cập nhật vị trí" }));
  await act(async () => { resolve(route); await vi.advanceTimersByTimeAsync(6000); });
  expect(batches).toHaveLength(0); expect(view.props.workspaceLock.current).toBeNull();
});

it("serializes uploads and ignores acknowledgement arriving after manual stop", async () => {
  let acknowledge!: (response: Response) => void;
  ingestion = () => new Promise(resolve => { acknowledge = resolve; });
  const view = mount(); await start();
  expect(batches).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(batches).toHaveLength(1);
  const post = requests.mock.calls.find(([path]) => path.endsWith("/locations"))!;
  fireEvent.click(screen.getByRole("button", { name: "Dừng cập nhật vị trí" }));
  expect(post[1]?.signal?.aborted).toBe(true);
  await act(async () => {
    acknowledge(Response.json({ accepted: batches[0].length, eventIds: batches[0].map(e => e.eventId) }, { status: 202 }));
    await vi.advanceTimersByTimeAsync(9000);
  });
  expect(batches).toHaveLength(1); expect(view.props.workspaceLock.current).toBeNull();
  expect(screen.queryByText(/Đã đến cuối tuyến đường/)).toBeNull();
});

it("cancels route acquisition on unmount and ignores its late response", async () => {
  let resolve!: (value: typeof route) => void;
  vi.mocked(fetchAzureDeliveryRoute).mockReturnValue(new Promise(r => { resolve = r; }));
  const view = mount(); await start();
  const signal = vi.mocked(fetchAzureDeliveryRoute).mock.calls[0][4];
  view.unmount(); expect(signal.aborted).toBe(true);
  await act(async () => { resolve(route); await vi.advanceTimersByTimeAsync(9000); });
  expect(batches).toHaveLength(0); expect(view.props.workspaceLock.current).toBeNull();
});

it.each(["unmount", "session", "terminal"])("cleans up requests/timers on %s", async change => {
  const view = mount(); await start();
  if (change === "unmount") view.unmount();
  else view.rerender(<SessionFetch.Provider value={requests}><GpsSimulatorControls {...view.props}
    token={change === "session" ? "new-token" : view.props.token} enabled={change !== "terminal"} /></SessionFetch.Provider>);
  const count = batches.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(batches).toHaveLength(count); expect(view.props.workspaceLock.current).toBeNull();
});

it("uses browser Bearer authentication and cancels on logout/session abort", async () => {
  vi.stubGlobal("fetch", requests);
  const session: Session = { accessToken: "browser-token", expiresAt: Date.now() + 60_000,
    user: { id, fullName: "Demo", role: "DRIVER" }, controller: new AbortController() };
  const apiFetch = createSessionFetch(session, () => session.controller.abort());
  render(<SessionFetch.Provider value={apiFetch}><GpsSimulatorControls shipmentId={id} token="browser-token" enabled workspaceLock={{ current: null }} /></SessionFetch.Provider>);
  await start();
  const post = requests.mock.calls.find(([path]) => path.endsWith("/locations"))!;
  expect(new Headers(post[1]?.headers).get("Authorization")).toBe("Bearer browser-token");
  session.controller.abort();
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(batches).toHaveLength(1);
});
