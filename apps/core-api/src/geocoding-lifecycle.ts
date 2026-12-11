import { performance } from "node:perf_hooks";

export interface GeocodingClock {
  now(): number;
  schedule(delayMs: number, callback: () => void): () => void;
}

export const geocodingClock: GeocodingClock = {
  now: () => performance.now(),
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export interface GeocodingRequestContext {
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  checkpoint(): void;
}

export interface GeocodingResponse {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  readonly headersSent: boolean;
  once(event: "close", listener: () => void): unknown;
  off(event: "close", listener: () => void): unknown;
  set(name: string, value: string): unknown;
  status(status: number): { json(body: { code: string; message: string }): unknown };
}

export function startGeocodingRequest(res: GeocodingResponse, clock: GeocodingClock) {
  const deadlineAt = clock.now() + 5000;
  const controller = new AbortController();
  let finished = false;
  let cancelTimer = () => {};

  function finish(response?: { status: number; code: string; message: string }) {
    if (finished) return;
    finished = true;
    cancelTimer();
    res.off("close", onClose);
    if (response && !res.destroyed && !res.writableEnded && !res.headersSent) {
      res.status(response.status).json({ code: response.code, message: response.message });
    }
  }

  function onTimeout() {
    if (finished) return;
    controller.abort("timeout");
    finish({ status: 504, code: "GEOCODE_TIMEOUT", message: "Geocoding request timed out" });
  }

  function onClose() {
    if (!res.writableEnded) controller.abort("disconnect");
    finish();
  }

  function armDeadline() {
    cancelTimer = clock.schedule(Math.max(1, Math.ceil(deadlineAt - clock.now())), () => {
      if (finished) return;
      if (clock.now() < deadlineAt) armDeadline();
      else onTimeout();
    });
  }

  if (res.destroyed || res.writableEnded || res.headersSent) {
    controller.abort("disconnect");
    finished = true;
  } else {
    res.set("Cache-Control", "private, no-store");
    res.once("close", onClose);
    armDeadline();
  }

  function expireIfDue() {
    if (clock.now() >= deadlineAt) onTimeout();
  }

  const context: GeocodingRequestContext = {
    signal: controller.signal,
    deadlineAt,
    checkpoint() {
      expireIfDue();
      controller.signal.throwIfAborted();
    },
  };

  return {
    context,
    reply(status: number, code: string, message: string) {
      expireIfDue();
      finish({ status, code, message });
    },
  };
}
