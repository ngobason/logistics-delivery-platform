import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Pool } from "pg";
import type { redis } from "../../src/tracking-cache";
import { BoundedSamples, isolatedWorkload, measureLoop } from "./eta-performance-load";

export function observeIsolatedCore(server: Server, pool: Pool, cache: typeof redis) {
  const queryContext = new AsyncLocalStorage<{ acquiredAt?: number }>();
  const connect = pool.connect, query = pool.query, hGet = cache.hGet;
  function startWindow() {
    const sample = () => new BoundedSamples(isolatedWorkload.sampleCap);
    // Each REST request can issue five queries, plus the overlapping SSE work.
    const dbSample = () => new BoundedSamples(60000);
    return { serverTime: sample(), checkout: dbSample(), queryRoundTrip: dbSample(), historyRoundTrip: sample(),
      redisTime: sample(), historyReads: 0, redisHits: 0, redisMisses: 0, redisErrors: 0, abortedResponses: 0,
      peakWaiting: pool.waitingCount, peakBusy: pool.totalCount - pool.idleCount, stopLoop: measureLoop() };
  }
  let window: ReturnType<typeof startWindow> | undefined;
  function observePoolPressure() {
    if (!window) return;
    window.peakWaiting = Math.max(window.peakWaiting, pool.waitingCount);
    window.peakBusy = Math.max(window.peakBusy, pool.totalCount - pool.idleCount);
  }
  function observedConnect(...args: unknown[]) {
    const current = window;
    const context = queryContext.getStore();
    const callback = args[0];
    if (!current || !context || typeof callback !== "function") return Reflect.apply(connect, pool, args);
    const start = performance.now();
    const result = Reflect.apply(connect, pool, [(...values: unknown[]) => {
      if (!values[0]) {
        context.acquiredAt = performance.now();
        current.checkout.add(context.acquiredAt - start);
      }
      observePoolPressure();
      return Reflect.apply(callback, undefined, values);
    }]);
    observePoolPressure();
    return result;
  }
  function observedQuery(...args: unknown[]) {
    const current = window;
    if (!current || typeof args[0] !== "string" || args.some(arg => typeof arg === "function")) {
      return Reflect.apply(query, pool, args);
    }
    const history = /\bFROM driver_location_history\b/i.test(args[0]);
    if (history) current.historyReads++;
    const context: { acquiredAt?: number } = {};
    return queryContext.run(context, async () => {
      try {
        return await Reflect.apply(query, pool, args);
      } finally {
        if (context.acquiredAt !== undefined) {
          const elapsed = performance.now() - context.acquiredAt;
          current.queryRoundTrip.add(elapsed);
          if (history) current.historyRoundTrip.add(elapsed);
        }
      }
    });
  }
  async function observedHGet(...args: Parameters<typeof hGet>) {
    const current = window;
    if (!current) return hGet.apply(cache, args);
    const start = performance.now();
    try {
      const result = await hGet.apply(cache, args);
      if (result === null) current.redisMisses++;
      else current.redisHits++;
      return result;
    } catch (error) {
      current.redisErrors++;
      throw error;
    } finally {
      current.redisTime.add(performance.now() - start);
    }
  }

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const current = window;
    if (!current || req.headers["x-eta-performance-load"] !== "isolated") return;
    const started = performance.now();
    res.once("finish", () => current.serverTime.add(performance.now() - started));
    res.once("close", () => { if (!res.writableFinished) current.abortedResponses++; });
  };
  const restorers: (() => void)[] = [];
  function observeMethod(target: object, key: string, fn: Function) {
    // Avoid node:test mocks here because they would retain arguments and results.
    const original = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value: fn });
    restorers.push(() => {
      if (original) Object.defineProperty(target, key, original);
      else Reflect.deleteProperty(target, key);
    });
  }
  function close() {
    window?.stopLoop();
    window = undefined;
    server.off("request", onRequest);
    for (const restore of restorers.splice(0).reverse()) restore();
  }
  try {
    observeMethod(pool, "connect", observedConnect);
    observeMethod(pool, "query", observedQuery);
    observeMethod(cache, "hGet", observedHGet);
    server.prependListener("request", onRequest);
  } catch (error) {
    close();
    throw error;
  }
  return {
    close,
    start() { window = startWindow(); },
    stop() {
      const current = window!;
      window = undefined;
      return { core: current.stopLoop(), serverRequestMs: current.serverTime.summary(), abortedResponses: current.abortedResponses,
        postgres: { peakWaiting: current.peakWaiting, peakBusy: current.peakBusy, endWaiting: pool.waitingCount,
          checkoutMs: current.checkout.summary(), queryRoundTripMs: current.queryRoundTrip.summary(),
          historyReads: current.historyReads, historyRoundTripMs: current.historyRoundTrip.summary() },
        redis: { valuesFound: current.redisHits, misses: current.redisMisses, errors: current.redisErrors,
          hGetMs: current.redisTime.summary() },
      };
    },
  };
}
