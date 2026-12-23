import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareSimulationRoute, type SimulationEvent } from "./gps-simulation";
import { GpsSimulationReplay, PermanentGpsError, type ReplayState } from "./gps-simulation-replay";

const controllers: AbortController[] = [];
const longRoute = prepareSimulationRoute([[10, 106], [10.005, 106], [10.005, 106.005]]);
const shortRoute = prepareSimulationRoute([[10, 106], [10.00002, 106], [10.00002, 106.00002]]);
const ack = (events: SimulationEvent[]) => Response.json({ accepted: events.length, eventIds: events.map(e => e.eventId) }, { status: 202 });
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-23T10:00:00Z")); });
afterEach(() => { controllers.splice(0).forEach(c => c.abort()); vi.useRealTimers(); });

function setup(route = longRoute, capacity?: number) {
  const controller = new AbortController(); controllers.push(controller);
  const states: ReplayState[] = [];
  const attempts: SimulationEvent[][] = [];
  const accepted: SimulationEvent[] = [];
  let available = false;
  const apiFetch = vi.fn(async (_path: string, init?: RequestInit) => {
    const { events } = JSON.parse(init!.body as string) as { events: SimulationEvent[] };
    attempts.push(events);
    if (!available) throw new TypeError("network unavailable");
    accepted.push(...events);
    return ack(events);
  });
  const checkShipment = vi.fn(async () => {});
  const replay = new GpsSimulationReplay({ route, capacity, shipmentId: "11111111-1111-4111-8111-111111111111",
    apiFetch, checkShipment, signal: controller.signal, onChange: s => states.push(s) });
  return { replay, controller, states, attempts, accepted, apiFetch, checkShipment,
    recover: () => { available = true; }, latest: () => states.at(-1)! };
}

it("generates through 20 seconds offline, then automatically replays FIFO without connectivity events", async () => {
  const run = setup(); run.replay.start();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(run.latest()).toMatchObject({ pending: 7, acknowledged: 0, offline: true, status: "running", progress: 10 });
  expect(run.attempts.length).toBeGreaterThan(3);
  const original = run.attempts[0];
  expect(run.attempts.every(batch => JSON.stringify(batch) === JSON.stringify(original))).toBe(true);
  run.recover();
  await vi.advanceTimersByTimeAsync(5000);
  expect(run.latest()).toMatchObject({ pending: 0, offline: false, recovered: true });
  expect(run.accepted[0]).toEqual(original[0]);
  expect(run.latest().lastAcknowledged).toMatchObject({ eventId: run.accepted.at(-1)!.eventId,
    recordedAt: run.accepted.at(-1)!.recordedAt, sequenceNumber: run.accepted.at(-1)!.sequenceNumber });
  const samples = run.accepted;
  samples.forEach((p, i) => {
    expect(p.sequenceNumber).toBe(i);
    expect(Date.parse(p.recordedAt)).toBeLessThanOrEqual(Date.now());
    if (i) expect(Date.parse(p.recordedAt)).toBeGreaterThanOrEqual(Date.parse(samples[i - 1].recordedAt));
  });
  expect(new Set(samples.map(p => p.eventId)).size).toBe(samples.length);
});

it("stops generating at the offline destination and waits for all acknowledgements before completion", async () => {
  const run = setup(shortRoute); run.replay.start();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(run.latest()).toMatchObject({ atDestination: true, progress: 100, acknowledged: 0, status: "running" });
  const count = run.latest().pending;
  expect(count).toBeGreaterThan(1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(run.latest().pending).toBe(count);
  run.recover(); window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  expect(run.latest()).toMatchObject({ pending: 0, acknowledged: count, status: "complete" });
  expect(run.accepted.map(p => [p.latitude, p.longitude])).toContainEqual([10.00002, 106]);
  expect(run.accepted.at(-1)).toMatchObject({ latitude: 10.00002, longitude: 106.00002 });
  const attempts = run.attempts.length;
  await vi.advanceTimersByTimeAsync(20_000);
  window.dispatchEvent(new Event("online"));
  expect(run.attempts).toHaveLength(attempts);
});

it("preserves an ambiguously accepted batch exactly while newer points accumulate behind it", async () => {
  const run = setup();
  const serverIds = new Set<string>();
  run.apiFetch.mockImplementation(async (_path, init) => {
    const events = JSON.parse(init!.body as string).events as SimulationEvent[];
    run.attempts.push(events); events.forEach(e => serverIds.add(e.eventId));
    if (run.attempts.length === 1) throw new TypeError("response lost after acceptance");
    return ack(events);
  });
  run.replay.start(); await vi.advanceTimersByTimeAsync(3000);
  expect(run.attempts[1]).toEqual(run.attempts[0]);
  expect(run.latest()).toMatchObject({ acknowledged: 2, pending: 0 });
  expect(serverIds.size).toBe(2);
});

it("retains events on invalid acknowledgement instead of discarding them", async () => {
  const run = setup();
  run.apiFetch.mockImplementation(async (_path, init) => {
    run.attempts.push(JSON.parse(init!.body as string).events);
    return Response.json({ accepted: 0, eventIds: [] }, { status: 202 });
  });
  run.replay.start(); await vi.advanceTimersByTimeAsync(6000);
  expect(run.latest()).toMatchObject({ pending: 3, acknowledged: 0 });
  expect(run.attempts[1]).toEqual(run.attempts[0]);
  run.apiFetch.mockImplementation(async (_path, init) => ack(JSON.parse(init!.body as string).events));
  window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0);
  expect(run.latest()).toMatchObject({ pending: 0, acknowledged: 3 });
});

it("keeps uploads serialized, batches <=100, and never lets new points overtake buffered vertices", async () => {
  const positions: [number, number][] = Array.from({ length: 250 }, (_, i) => [10 + i * 0.00000001, 106]);
  positions.push([10.01, 106]);
  const run = setup(prepareSimulationRoute(positions));
  let resolve!: (response: Response) => void;
  run.apiFetch.mockImplementationOnce(async (_path, init) => {
    run.attempts.push(JSON.parse(init!.body as string).events);
    return new Promise<Response>(r => { resolve = r; });
  });
  run.replay.start();
  await vi.advanceTimersByTimeAsync(6000);
  expect(run.apiFetch).toHaveBeenCalledTimes(1);
  expect(run.latest().pending).toBeGreaterThan(250);
  run.recover(); resolve(ack(run.attempts[0]));
  await vi.advanceTimersByTimeAsync(0);
  expect(run.latest().pending).toBe(0);
  const samples = run.attempts.flat();
  samples.forEach((p, i) => expect(p.sequenceNumber).toBe(i));
  expect(run.attempts.every(events => events.length <= 100)).toBe(true);
  expect(run.attempts.some(events => events.length === 100)).toBe(true);
  positions.slice(0, -1).forEach(([latitude, longitude]) => expect(samples).toContainEqual(expect.objectContaining({ latitude, longitude })));
});

it.each([400, 401, 403, 404, 409, 422])("stops retry and generation on permanent HTTP %s", async status => {
  const run = setup(); run.apiFetch.mockResolvedValue(Response.json({}, { status }));
  run.replay.start(); await vi.advanceTimersByTimeAsync(20_000);
  expect(run.apiFetch).toHaveBeenCalledTimes(1);
  expect(run.latest()).toMatchObject({ pending: 1, acknowledged: 0, status: "failed" });
  window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(20_000);
  expect(run.apiFetch).toHaveBeenCalledTimes(1);
});

it.each([408, 429, 500, 503, 504])("retains and retries recoverable HTTP %s", async status => {
  const run = setup(); run.apiFetch.mockResolvedValue(Response.json({}, { status }));
  run.replay.start(); await vi.advanceTimersByTimeAsync(20_000);
  expect(run.latest()).toMatchObject({ pending: 7, status: "running", offline: true });
  expect(run.apiFetch.mock.calls.length).toBeGreaterThan(3);
});

it("treats offline/online browser events as hints and still detects server failures", async () => {
  const run = setup(); run.recover(); run.replay.start(); await vi.advanceTimersByTimeAsync(0);
  window.dispatchEvent(new Event("offline"));
  expect(run.latest().offline).toBe(true);
  await vi.advanceTimersByTimeAsync(3000);
  expect(run.latest()).toMatchObject({ acknowledged: 2, offline: false });
});

it("bounds buffer capacity, stops new generation, retains queued points and drains them after recovery", async () => {
  const run = setup(longRoute, 3); run.replay.start();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(run.latest()).toMatchObject({ pending: 3, status: "running", acknowledged: 0 });
  expect(run.latest().error).toContain("Bộ đệm GPS đầy");
  run.recover(); window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0);
  expect(run.accepted).toHaveLength(3);
  expect(run.latest()).toMatchObject({ pending: 0, acknowledged: 3, status: "failed", atDestination: false });
  expect(run.latest().error).toContain("Bộ đệm GPS đầy");
});

it("does not upload buffered points after terminal/access loss is observed on recovery", async () => {
  const run = setup(); run.replay.start(); await vi.advanceTimersByTimeAsync(20_000);
  const calls = run.apiFetch.mock.calls.length;
  run.checkShipment.mockRejectedValue(new PermanentGpsError("terminal shipment"));
  run.recover(); window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0);
  expect(run.apiFetch).toHaveBeenCalledTimes(calls);
  expect(run.latest()).toMatchObject({ status: "failed", pending: 7 });
});

it("keeps generating if shipment checks temporarily fail and revalidates before replay", async () => {
  const run = setup(); run.checkShipment.mockRejectedValue(new TypeError("network"));
  run.replay.start(); await vi.advanceTimersByTimeAsync(20_000);
  expect(run.apiFetch).not.toHaveBeenCalled(); expect(run.latest().pending).toBe(7);
  run.checkShipment.mockResolvedValue(); run.recover();
  await vi.advanceTimersByTimeAsync(5000);
  expect(run.latest().pending).toBe(0);
});

it("retains timed-out uploads and retries with original identities", async () => {
  const run = setup();
  run.apiFetch.mockImplementation(async (_path, init) => {
    run.attempts.push(JSON.parse(init!.body as string).events);
    throw new DOMException("request timed out", "TimeoutError");
  });
  run.replay.start(); await vi.advanceTimersByTimeAsync(20_000);
  expect(run.latest()).toMatchObject({ pending: 7, acknowledged: 0, status: "running" });
  expect(run.attempts[1]).toEqual(run.attempts[0]);
  run.apiFetch.mockImplementation(async (_path, init) => ack(JSON.parse(init!.body as string).events));
  window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0);
  expect(run.latest()).toMatchObject({ pending: 0, acknowledged: 7 });
});

it("cancels timers and connectivity listeners and ignores a late upload after logout/unmount", async () => {
  const run = setup(); let resolve!: (response: Response) => void;
  run.apiFetch.mockImplementationOnce(async (_path, init) => {
    run.attempts.push(JSON.parse(init!.body as string).events);
    return new Promise<Response>(r => { resolve = r; });
  });
  run.replay.start(); await vi.advanceTimersByTimeAsync(6000);
  run.controller.abort();
  const changes = run.states.length;
  resolve(ack(run.attempts[0]));
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(run.apiFetch).toHaveBeenCalledTimes(1); expect(run.states).toHaveLength(changes);
});
