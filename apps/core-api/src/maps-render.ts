import express, { Router, type Request, type Response, type ErrorRequestHandler } from "express";
import { authenticateGeocodingActor, createGeocodingAuthResources, GeocodingAuthError } from "./geocoding-auth";
import { geocodingClock, type GeocodingRequestContext } from "./geocoding-lifecycle";
import { createMapsQuota, type MapsOperation, type MapsQuota } from "./maps-limits";
import { MapsProviderError, readMapsConfig, requestAzureMaps, routeRequest, type MapsRequest } from "./maps-provider";

const MAX_IN_FLIGHT = 8;
const REQUEST_TIMEOUT_MS = 6000;
const UPSTREAM_TIMEOUT_MS = 4000;
const ROLES = new Set(["CUSTOMER", "DISPATCHER", "DRIVER", "ADMIN"]);
const ERROR = {
  INVALID_REQUEST: [400, "Invalid Maps request"],
  UNAUTHORIZED: [401, "Authentication required"],
  FORBIDDEN: [403, "Insufficient permissions"],
  NOT_FOUND: [404, "Maps operation not found"],
  MAPS_ROUTE_NOT_FOUND: [404, "No reference route found"],
  RATE_LIMITED: [429, "Maps request limit exceeded"],
  MAPS_PROVIDER_ERROR: [502, "Maps provider returned an error"],
  MAPS_UNAVAILABLE: [503, "Maps provider is unavailable"],
  MAPS_TIMEOUT: [504, "Maps request timed out"],
} as const;
type ErrorCode = keyof typeof ERROR;
function fail(res: Response, code: ErrorCode) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const [status, message] = ERROR[code];
  res.status(status).json({ code, message });
}

function tileIndex(value: unknown, max: number): number | null {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,6})$/.test(value)) return null;
  const number = Number(value);
  return number <= max ? number : null;
}

function decimal(value: string | undefined, limit: number): number | null {
  if (value === undefined || !/^-?[0-9]{1,3}(?:\.[0-9]{1,8})?$/.test(value)) return null;
  const number = Number(value);
  return Math.abs(number) <= limit ? number : null;
}

function parseInput(req: Request, operation: MapsOperation): MapsRequest | null {
  const queryStart = req.originalUrl.indexOf("?");
  const hasBody = req.headers["transfer-encoding"] !== undefined ||
    (req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0");
  if (operation === "route") {
    if (queryStart !== -1 || !req.is("application/json")) return null;
    const parsed = routeRequest.safeParse(req.body);
    return parsed.success ? { kind: "route", coordinates: parsed.data } : null;
  }
  if (hasBody) return null;
  if (operation === "tile") {
    if (queryStart !== -1) return null;
    const z = tileIndex(req.params.z, 22);
    if (z === null) return null;
    const x = tileIndex(req.params.x, 2 ** z - 1);
    const y = tileIndex(req.params.y, 2 ** z - 1);
    return x === null || y === null ? null : { kind: "tile", z, x, y };
  }
  if (queryStart === -1) return null;
  const pairs = req.originalUrl.slice(queryStart + 1).split("&");
  const keys = ["zoom", "west", "south", "east", "north"];
  const values = new Map<string, string>();
  if (pairs.length !== keys.length) return null;
  for (const pair of pairs) {
    const [key, value, extra] = pair.split("=");
    if (!keys.includes(key) || value === undefined || extra !== undefined || values.has(key)) return null;
    values.set(key, value);
  }
  const zoom = tileIndex(values.get("zoom"), 22);
  const west = decimal(values.get("west"), 180), south = decimal(values.get("south"), 90);
  const east = decimal(values.get("east"), 180), north = decimal(values.get("north"), 90);
  if (zoom === null || west === null || south === null || east === null || north === null ||
      west >= east || south >= north) return null;
  return { kind: "attribution", zoom, bounds: [west, south, east, north] };
}

type Options = {
  env?: Readonly<Record<string, string | undefined>>;
  auth?: Pick<ReturnType<typeof createGeocodingAuthResources>, "lookupActor" | "close">;
  quota?: MapsQuota;
  fetchRequest?: typeof fetch;
  // Injectable only for focused lifecycle tests.
  requestTimeoutMs?: number;
  upstreamTimeoutMs?: number;
};

export function createMapsRuntime(options: Options = {}) {
  const env = options.env ?? process.env;
  let auth = options.auth;
  const fetchRequest = options.fetchRequest ?? fetch;
  let config: ReturnType<typeof readMapsConfig> = null;
  try {
    config = readMapsConfig(env);
  } catch (error) {
    if (!(error instanceof MapsProviderError)) throw error;
    console.warn("Maps configuration unavailable");
  }
  const quota = config ? options.quota ?? createMapsQuota(env.REDIS_URL, config.limits) : undefined;
  const shutdown = new AbortController();
  const tasks = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  const router = Router({ strict: true, caseSensitive: true });
  router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });

  async function processRequest(req: Request, res: Response, operation: MapsOperation) {
    const disconnected = new AbortController();
    const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    const deadlineAt = geocodingClock.now() + timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([disconnected.signal, shutdown.signal, timeout]);
    const onClose = () => disconnected.abort();
    res.once("close", onClose);
    const context: GeocodingRequestContext = {
      signal, deadlineAt,
      checkpoint() { signal.throwIfAborted(); },
    };
    let upstreamTimeout: AbortSignal | undefined;
    try {
      if (res.destroyed || res.writableEnded) return;
      const resources = auth ??= createGeocodingAuthResources();
      const actor = await authenticateGeocodingActor(req.header("Authorization"), resources.lookupActor,
        context, () => env.JWT_SECRET);
      signal.throwIfAborted();
      if (!ROLES.has(actor.role)) return fail(res, "FORBIDDEN");
      const input = parseInput(req, operation);
      if (!input) return fail(res, "INVALID_REQUEST");
      if (!config || !quota) return fail(res, "MAPS_UNAVAILABLE");

      const delay = await quota.reserve(operation, actor.id.toLowerCase());
      signal.throwIfAborted();
      if (delay > 0) {
        res.set("Retry-After", String(delay));
        return fail(res, "RATE_LIMITED");
      }

      upstreamTimeout = AbortSignal.timeout(options.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS);
      const upstreamSignal = AbortSignal.any([signal, upstreamTimeout]);
      const result = await requestAzureMaps(input, config.key, upstreamSignal, fetchRequest);
      upstreamSignal.throwIfAborted();
      if (Buffer.isBuffer(result)) {
        res.set("Content-Type", "image/png");
        res.set("Content-Length", String(result.length));
        res.end(result);
      } else {
        res.json(result);
      }
    } catch (error) {
      if (disconnected.signal.aborted) return;
      if (shutdown.signal.aborted) return fail(res, "MAPS_UNAVAILABLE");
      if (timeout.aborted || upstreamTimeout?.aborted) return fail(res, "MAPS_TIMEOUT");
      if (error instanceof GeocodingAuthError) {
        return fail(res, error.status === 401 ? "UNAUTHORIZED" : error.status === 403 ? "FORBIDDEN" : "MAPS_UNAVAILABLE");
      }
      if (error instanceof MapsProviderError) {
        return fail(res, error.kind === "not-found" ? "MAPS_ROUTE_NOT_FOUND" :
          error.kind === "unavailable" ? "MAPS_UNAVAILABLE" : "MAPS_PROVIDER_ERROR");
      }
      // Quota/database/transport diagnostics must never contain credential, URL or coordinate data.
      return fail(res, "MAPS_UNAVAILABLE");
    } finally {
      res.off("close", onClose);
    }
  }

  function handle(operation: MapsOperation) {
    return (req: Request, res: Response) => {
      if (req.method !== (operation === "route" ? "POST" : "GET")) return fail(res, "NOT_FOUND");
      if (closing || tasks.size >= MAX_IN_FLIGHT) return fail(res, "MAPS_UNAVAILABLE");
      const task = processRequest(req, res, operation);
      tasks.add(task);
      return task.finally(() => { tasks.delete(task); });
    };
  }
  router.get("/tiles/:z/:x/:y", handle("tile"));
  router.get("/attribution", handle("attribution"));
  router.post("/route", express.json({ limit: "4kb", strict: true }), handle("route"));
  router.use((_req, res) => fail(res, "NOT_FOUND"));
  const invalidBody: ErrorRequestHandler = (_error, _req, res, _next) => {
    fail(res, "INVALID_REQUEST");
  };
  router.use(invalidBody);

  return {
    router,
    close() {
      if (!closing) {
        closing = Promise.resolve().then(async () => {
          const results = await Promise.allSettled([
            Promise.resolve().then(() => quota?.close()),
            Promise.resolve().then(() => auth?.close()),
            ...tasks,
          ]);
          if (results.some(result => result.status === "rejected")) throw new Error("Maps cleanup failed");
        });
        shutdown.abort();
      }
      return closing;
    },
  };
}
