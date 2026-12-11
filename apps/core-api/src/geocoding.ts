import { Router } from "express";
import { mapGeocodingHttp } from "./geocoding-errors";
import type { createGeocodingService } from "./geocoding-service";
import {
  authenticateGeocodingActor,
  GeocodingAuthError,
  type GeocodingActorLookup,
} from "./geocoding-auth";
import {
  geocodingClock,
  startGeocodingRequest,
  type GeocodingClock,
  type GeocodingResponse,
} from "./geocoding-lifecycle";

function normalizeCoordinate(value: string, limit: number): string | null {
  const match = /^(-?)([0-9]+)(?:\.([0-9]{1,8}))?$/.exec(value);
  if (!match || match[0] !== value || Math.abs(Number(value)) > limit) return null;

  const integer = match[2].replace(/^0+/, "") || "0";
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  if (integer === "0" && !fraction) return "0";
  return fraction ? match[1] + integer + "." + fraction : match[1] + integer;
}

export function parseGeocodingQuery(originalUrl: string): { lat: string; lon: string } | null {
  const queryStart = originalUrl.indexOf("?");
  if (queryStart === -1) return null;

  // Parse the original query so duplicate keys and malformed encoding cannot be hidden by coercion.
  const pairs = originalUrl.slice(queryStart + 1).split("&");
  if (pairs.length !== 2) return null;

  const coordinates = new Map<string, string>();
  try {
    for (const pair of pairs) {
      const separator = pair.indexOf("=");
      if (separator === -1) return null;

      const key = decodeURIComponent(pair.slice(0, separator));
      if ((key !== "lat" && key !== "lon") || coordinates.has(key)) return null;

      const value = decodeURIComponent(pair.slice(separator + 1));
      const normalized = normalizeCoordinate(value, key === "lat" ? 90 : 180);
      if (normalized === null) return null;
      coordinates.set(key, normalized);
    }
  } catch {
    return null;
  }

  const lat = coordinates.get("lat");
  const lon = coordinates.get("lon");
  return lat === undefined || lon === undefined ? null : { lat, lon };
}

export type GeocodingState =
  | { kind: "disabled" | "invalid" }
  | { kind: "enabled"; service: Pick<ReturnType<typeof createGeocodingService>, "lookup" | "getCooldownUntil"> };

type GeocodingRouteResponse = Omit<GeocodingResponse, "status"> & {
  status(status: number): { json(body: { code: string; message: string } | { address: string }): unknown };
};

export function createGeocodingHandler(
  lookupActor: GeocodingActorLookup,
  clock: GeocodingClock = geocodingClock,
  readSecret?: () => string | undefined,
  getState: () => GeocodingState = () => ({ kind: "disabled" }),
  shutdownSignal?: AbortSignal,
) {
  return async (
    req: { originalUrl: string; header(name: "Authorization"): string | undefined },
    res: GeocodingRouteResponse,
  ): Promise<void> => {
    let mapped: ReturnType<typeof mapGeocodingHttp>;
    // Adapt the body/headers at the existing lifecycle's single response write point.
    // Its independent 504 must bypass any outcome prepared just before expiry.
    const { context: http, reply } = startGeocodingRequest({
      get destroyed() { return res.destroyed; },
      get writableEnded() { return res.writableEnded; },
      get headersSent() { return res.headersSent; },
      once: (event, listener) => res.once(event, listener),
      off: (event, listener) => res.off(event, listener),
      set: (name, value) => res.set(name, value),
      status: status => ({
        json(body) {
          const response = mapped?.status === status && ("code" in mapped.body ? mapped.body.code === body.code : status === 200)
            ? mapped : undefined;
          if (response && "headers" in response && response.headers) {
            res.set("Retry-After", response.headers["Retry-After"]);
          }
          return res.status(status).json(response?.body ?? body);
        },
      }),
    }, clock);
    const signal = shutdownSignal ? AbortSignal.any([http.signal, shutdownSignal]) : http.signal;
    const context = {
      deadlineAt: http.deadlineAt,
      signal,
      checkpoint() {
        http.checkpoint();
        signal.throwIfAborted();
      },
    };

    function send(outcome: Parameters<typeof mapGeocodingHttp>[0], cooldownUntil?: number) {
      mapped = mapGeocodingHttp(outcome, {
        now: clock.now(), cooldownUntil,
        writable: !http.signal.aborted && !res.destroyed && !res.writableEnded && !res.headersSent,
      });
      if (!mapped) return;
      const { status, body } = mapped;
      if ("code" in body) reply(status, body.code, body.message);
      else reply(status, "", "");
    }

    function onShutdown() {
      if (signal.reason === "shutdown") send({ kind: "provider-disabled" });
    }

    if (signal.aborted) {
      onShutdown();
      return;
    }
    signal.addEventListener("abort", onShutdown, { once: true });
    try {
      context.checkpoint();
      const actor = await authenticateGeocodingActor(req.header("Authorization"), lookupActor, context, readSecret);
      context.checkpoint();
      if (actor.role !== "CUSTOMER" && actor.role !== "DISPATCHER") {
        send({ kind: "request-error", code: "FORBIDDEN" });
        return;
      }

      const coordinates = parseGeocodingQuery(req.originalUrl);
      if (!coordinates) {
        send({ kind: "request-error", code: "INVALID_REQUEST" });
        return;
      }

      const state = getState();
      if (state.kind !== "enabled") {
        send(state.kind === "disabled" ? { kind: "provider-disabled" }
          : { kind: "request-error", code: "SERVER_CONFIG_ERROR" });
        return;
      }

      context.checkpoint();
      const result = await state.service.lookup(actor.id, coordinates, context);
      context.checkpoint();
      send({ kind: "result", result }, state.service.getCooldownUntil());
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GeocodingAuthError) {
        switch (error.code) {
          case "UNAUTHORIZED":
          case "FORBIDDEN":
          case "SERVER_CONFIG_ERROR":
          case "DATABASE_UNAVAILABLE":
            send({ kind: "request-error", code: error.code });
            return;
        }
      }

      send({ kind: "error", error });
    } finally {
      signal.removeEventListener("abort", onShutdown);
    }
  };
}

export function createGeocodingRouter(
  lookupActor: GeocodingActorLookup,
  options: {
    clock?: GeocodingClock;
    readSecret?: () => string | undefined;
    getState?: () => GeocodingState;
    shutdownSignal?: AbortSignal;
  } = {},
) {
  const router = Router();
  router.get("/api/v1/geocode/reverse",
    createGeocodingHandler(lookupActor, options.clock, options.readSecret, options.getState, options.shutdownSignal));
  return router;
}
