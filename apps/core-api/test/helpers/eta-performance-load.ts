import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

export class BoundedSamples {
  private readonly values: number[] = [];
  private count = 0;
  constructor(private readonly capacity: number) {}

  add(value: number) {
    if (!Number.isFinite(value) || value < 0) return;
    this.count++;
    if (this.values.length < this.capacity) this.values.push(value);
  }

  summary() {
    const stored = this.values.length;
    const exact = stored === this.count;
    const sorted = exact ? [...this.values].sort((a, b) => a - b) : [];
    const percentile = (q: number) => sorted.length ? sorted[Math.ceil(sorted.length * q) - 1] : null;
    return { count: this.count, stored, dropped: this.count - stored, exact,
      p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
  }
}

export function measureLoop() {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  const start = performance.eventLoopUtilization();
  const cpu = process.cpuUsage();
  histogram.enable();
  return () => {
    histogram.disable();
    return { cpuMicros: process.cpuUsage(cpu), eventLoopUtilization: performance.eventLoopUtilization(start).utilization,
      eventLoopDelay: { samples: histogram.count, resolutionMs: 10,
        p95Ms: histogram.count ? histogram.percentile(95) / 1e6 : null,
        p99Ms: histogram.count ? histogram.percentile(99) / 1e6 : null,
        maxMs: histogram.count ? histogram.max / 1e6 : null } };
  };
}

export const isolatedWorkload = { rate: 300, warmupMs: 5000, measuredMs: 30000, maxActive: 256,
  fixtures: 100, sse: 10, sampleCap: 10000 } as const;

export function dueSlots(now: number, next: number, every: number, capacity: number) {
  const due = now < next ? 0 : 1 + Math.floor((now - next) / every);
  const launches = Math.min(due, Math.max(0, capacity));
  return { due, launches, skipped: due - launches, next: next + due * every };
}

type Read = (index: number) => Promise<{ status: number; etaSource?: string }>;

export async function runLoadWindow(rate: number, duration: number, maxActive: number, read: Read,
                                    signal?: AbortSignal, launchLag?: BoundedSamples) {
  let attempted = 0, completed = 0, inWindow = 0, errors = 0, skipped = 0;
  const sourceCounts = { ai: 0, rule: 0, unavailable: 0 };
  const active = new Set<Promise<void>>();
  const start = performance.now();
  const end = start + duration;
  const every = 1000 / rate;
  let next = performance.now();
  let windowEnd: number;
  try {
    while (performance.now() < end) {
      signal?.throwIfAborted();
      const now = performance.now();
      if (now < next) { await delay(Math.min(5, next - now), undefined, { signal }); continue; }
      const slots = dueSlots(now, next, every, maxActive - active.size);
      skipped += slots.skipped;
      for (let i = 0; i < slots.launches; i++) {
        launchLag?.add(performance.now() - (next + i * every));
        const operation = read(attempted++).then(({ status, etaSource }) => {
          completed++;
          if (performance.now() <= end) inWindow++;
          if (status !== 200) errors++;
          sourceCounts[etaSource === "ai" || etaSource === "rule" ? etaSource : "unavailable"]++;
        }).finally(() => active.delete(operation));
        active.add(operation);
      }
      next = slots.next;
      if (!slots.launches && active.size) await Promise.race(active);
    }
  } finally {
    windowEnd = performance.now();
    await Promise.all(active);
  }
  signal?.throwIfAborted();
  assert.equal(completed, attempted);
  const elapsedSeconds = (windowEnd - start) / 1000;
  const targetSlots = Math.round(rate * duration / 1000);
  // A scheduler pause at the end may leave slots unvisited. Keep these distinct from cap skips.
  const unvisitedTargetSlots = Math.max(0, targetSlots - attempted - skipped);
  return { targetSlots, scheduledSlots: attempted + skipped, unvisitedTargetSlots, attempted,
    completedInWindow: inWindow, completed, errors, skipped, durationMs: Math.round(elapsedSeconds * 1000),
    drainMs: performance.now() - windowEnd, achievedAttemptedRps: attempted / elapsedSeconds,
    achievedCompletedRps: inWindow / elapsedSeconds, sourceCounts };
}

type ChildInput = { base: string; shipmentIds: string[]; token: string };
type Phase = "warmup" | "measured";
type ChildCommand = { phase: Phase; input: ChildInput };

async function runChildWindow({ phase, input }: ChildCommand, signal: AbortSignal) {
  const { rate, measuredMs, warmupMs, maxActive, sampleCap, fixtures } = isolatedWorkload;
  assert.equal(input.shipmentIds.length, fixtures);
  assert.match(input.base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const http = new BoundedSamples(sampleCap), lag = new BoundedSamples(sampleCap);
  const stopLoop = measureLoop();
  let report: Awaited<ReturnType<typeof runLoadWindow>>;
  try {
    report = await runLoadWindow(rate, phase === "warmup" ? warmupMs : measuredMs, maxActive, async index => {
      const started = performance.now();
      try {
        const response = await fetch(`${input.base}/api/v1/shipments/${input.shipmentIds[index % fixtures]}/tracking`, {
          headers: { Authorization: `Bearer ${input.token}`, "X-Eta-Performance-Load": "isolated" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        const body = await response.json() as { etaSource?: string };
        return { status: response.status, etaSource: body?.etaSource };
      } catch {
        return { status: 0 };
      } finally {
        http.add(performance.now() - started);
      }
    }, signal, lag);
  } catch (error) {
    stopLoop();
    throw error;
  }
  const generator = stopLoop();
  const httpLatencyMs = http.summary();
  assert.equal(httpLatencyMs.count, report.attempted);
  assert.ok(report.attempted > 0, "Isolated load generator launched no requests");
  return { ...report, generator, httpLatencyMs, launchLagMs: lag.summary() };
}

type ChildReport = Awaited<ReturnType<typeof runChildWindow>>;
type ChildResult = { phase: Phase; report?: ChildReport };

export function createIsolatedGenerator(input: ChildInput) {
  // Ignore child stdout/stderr. Only fixed aggregate results travel back over IPC.
  const child = fork(__filename, [], { execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "ignore", "ipc"] });
  let closed = false;
  let pending: { phase: Phase; finish: (error?: Error, result?: ChildReport) => void } | undefined;
  const exited = new Promise<void>(resolve => {
    const done = () => { closed = true; resolve(); };
    child.once("exit", done);
    child.once("error", () => { if (child.pid === undefined) done(); });
  });
  child.on("error", () => pending?.finish(new Error("Isolated load generator process error")));
  child.on("exit", (code, signal) => pending?.finish(new Error(`Isolated load generator exited (${code ?? signal})`)));
  child.on("message", (result: ChildResult) => {
    if (!pending || result?.phase !== pending.phase || !result.report) {
      pending?.finish(new Error("Isolated load generator did not return a valid phase report"));
      return;
    }
    pending.finish(undefined, result.report);
  });
  let stopping: Promise<void> | undefined;
  function close() {
    return stopping ??= (async () => {
      if (closed) return;
      pending?.finish(new Error("Isolated load generator cancelled"));
      if (child.connected) child.disconnect();
      const grace = new AbortController();
      try {
        await Promise.race([exited, delay(2000, undefined, { signal: grace.signal })]);
        if (closed) return;
        child.kill("SIGKILL");
        await Promise.race([exited, delay(2000, undefined, { signal: grace.signal }).then(() => {
          throw new Error("Could not confirm isolated generator exit after forced shutdown");
        })]);
      } finally { grace.abort(); }
    })();
  }
  return {
    close,
    run(phase: Phase): Promise<ChildReport> {
      assert.ok(child.connected && !pending, "Expected one isolated load phase at a time");
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => pending?.finish(new Error("Isolated load generator exceeded phase deadline")),
          (phase === "warmup" ? isolatedWorkload.warmupMs : isolatedWorkload.measuredMs) + 20000);
        pending = { phase, finish(error, result) {
          clearTimeout(timer);
          pending = undefined;
          if (error || !result) reject(error ?? new Error("Isolated load generator returned no report"));
          else resolve(result);
        } };
        child.send({ phase, input } satisfies ChildCommand, error => {
          if (error) pending?.finish(new Error("Could not send isolated load phase"));
        });
      });
    },
  };
}

if (require.main === module && process.send) {
  const controller = new AbortController();
  process.once("disconnect", () => controller.abort());
  process.on("message", (command: ChildCommand) => {
    void runChildWindow(command, controller.signal).then(
      report => { if (process.connected) process.send?.({ phase: command.phase, report }); },
      () => { if (process.connected) process.send?.({ phase: command.phase }); },
    );
  });
}
