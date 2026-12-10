import { createGeocodingRouter, type GeocodingState } from "./geocoding";
import { createGeocodingAuthResources } from "./geocoding-auth";
import { geocodingClock, type GeocodingClock } from "./geocoding-lifecycle";
import { createGeocodingProvider, GeocodingProviderError } from "./geocoding-provider";
import { createGeocodingService } from "./geocoding-service";

type RuntimeOptions = {
  env?: Readonly<Record<string, string | undefined>>;
  auth?: ReturnType<typeof createGeocodingAuthResources>;
  fetchRequest?: typeof fetch;
  clock?: GeocodingClock;
  readSecret?: () => string | undefined;
  makeService?: typeof createGeocodingService;
};

export function createGeocodingRuntime(options: RuntimeOptions = {}) {
  const env = options.env ?? process.env;
  const clock = options.clock ?? geocodingClock;
  const shutdown = new AbortController();
  let closing: Promise<void> | undefined;
  let state: GeocodingState = { kind: "disabled" };
  let service: ReturnType<typeof createGeocodingService> | undefined;

  try {
    const config = createGeocodingProvider(env, options.fetchRequest);
    if (config.kind === "enabled") {
      service = (options.makeService ?? createGeocodingService)(config.provider, clock, env.GEOCODING_LANGUAGE ?? "vi");
      state = { kind: "enabled", service };
    }
  } catch (error) {
    if (!(error instanceof GeocodingProviderError) || error.code !== "INVALID_CONFIGURATION") throw error;
    state = { kind: "invalid" };
  }

  const auth = options.auth ?? createGeocodingAuthResources();
  const router = createGeocodingRouter(auth.lookupActor, {
    clock, readSecret: options.readSecret, getState: () => state, shutdownSignal: shutdown.signal,
  });

  function close(): Promise<void> {
    if (!closing) {
      // Establish the single cleanup promise before notifying listeners synchronously.
      closing = Promise.allSettled([
        Promise.resolve().then(() => service?.close()),
        Promise.resolve().then(() => auth.close()),
      ]).then(results => {
        if (results.some(result => result.status === "rejected")) {
          throw new Error("Geocoding resource cleanup failed");
        }
      });
      shutdown.abort("shutdown");
    }
    return closing;
  }

  return { router, close };
}

export type GeocodingCleanupStatus = "complete" | "incomplete" | "failed";
const CLEANUP_OBSERVATION_MS = 10_000;

// A bounded wait for reporting only. The original cleanup still owns all resources.
export function observeGeocodingCleanup(cleanup: Promise<void>, clock = geocodingClock): Promise<GeocodingCleanupStatus> {
  const deadlineAt = clock.now() + CLEANUP_OBSERVATION_MS;
  return new Promise(resolve => {
    let stopTimer = () => {};
    function checkDeadline() {
      const remaining = deadlineAt - clock.now();
      if (remaining <= 0) resolve("incomplete");
      else stopTimer = clock.schedule(Math.ceil(remaining), checkDeadline);
    }
    function finish(status: "complete" | "failed") {
      stopTimer();
      resolve(clock.now() >= deadlineAt ? "incomplete" : status);
    }
    checkDeadline();
    void cleanup.then(() => finish("complete"), () => finish("failed"));
  });
}
