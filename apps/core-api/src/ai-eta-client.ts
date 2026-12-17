import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { AiEtaConfig } from "./ai-eta-config";

const MAX_BATCH_SIZE = 100;
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MODEL_VERSION = "v2-mae/hgb-b-mae";

// Unknown input fields are stripped so only the inference contract crosses the wire.
const observation = z.object({
  distance_metres: z.number().min(0).max(20_015_114.442035925),
  speed_kmh: z.number().min(5).max(120),
  hour_of_day: z.number().int().min(0).max(23),
  day_of_week: z.number().int().min(0).max(6),
});
const observationsSchema = z.array(observation);
const predictionResponse = z.strictObject({
  model_version: z.literal(MODEL_VERSION),
  predictions: z.array(z.strictObject({
    remaining_seconds: z.number().nonnegative().refine(seconds => {
      const milliseconds = Math.round(seconds * 1000);
      return Number.isSafeInteger(milliseconds) && milliseconds <= MAX_DATE_MS;
    }),
  })).max(MAX_BATCH_SIZE),
});

export type AiEtaObservation = z.infer<typeof observation>;

type ResponseFailure = "redirect" | "http_error" | "service_unavailable" | "invalid_response" | "response_too_large";
type StopReason = "timeout" | "cancelled" | "closed";
export type AiEtaUnavailableReason = ResponseFailure | StopReason | "disabled" | "invalid_configuration" |
  "invalid_input" | "saturated" | "network_error";

export type AiEtaResult =
  | { kind: "ok"; durationsSeconds: readonly number[]; elapsedMs: number }
  | { kind: "unavailable"; reason: AiEtaUnavailableReason; elapsedMs: number };

export interface AiEtaClient {
  predict(observations: readonly AiEtaObservation[], signal?: AbortSignal): Promise<AiEtaResult>;
  close(): void;
}

export interface AiEtaClock {
  now(): number;
  schedule(delayMs: number, callback: () => void): () => void;
}

const systemClock: AiEtaClock = {
  now: () => performance.now(),
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

class InvalidResponse extends Error {
  constructor(readonly reason: ResponseFailure) { super(reason); }
}

async function readPredictions(response: Response, count: number, signal: AbortSignal,
                               checkpoint: () => void): Promise<number[]> {
  const body = response.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let pendingCancel: Promise<void> | undefined;
  let complete = false;
  const cancel = () => (pendingCancel ??= Promise.resolve()
    .then(() => reader ? reader.cancel() : body?.cancel()).catch(() => undefined));
  const onAbort = () => { void cancel(); };

  try {
    checkpoint();
    if (response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      throw new InvalidResponse("redirect");
    }
    if (response.status !== 200) {
      throw new InvalidResponse(response.status === 503 ? "service_unavailable" : "http_error");
    }
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() ?? "";
    if (!body || body.locked || !(mediaType === "application/json" || /^application\/[a-z0-9.+-]+\+json$/.test(mediaType))) {
      throw new InvalidResponse("invalid_response");
    }

    reader = body.getReader();
    signal.addEventListener("abort", onAbort, { once: true });
    checkpoint();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      checkpoint();
      if (done) { complete = true; break; }
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new InvalidResponse("response_too_large");
      text += decoder.decode(value, { stream: true });
    }
    const parsed = predictionResponse.safeParse(JSON.parse(text + decoder.decode()) as unknown);
    checkpoint();
    if (!parsed.success || parsed.data.predictions.length !== count) throw new InvalidResponse("invalid_response");
    return parsed.data.predictions.map(({ remaining_seconds }) => remaining_seconds);
  } catch (error) {
    checkpoint();
    throw error instanceof InvalidResponse ? error : new InvalidResponse("invalid_response");
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!complete && (reader || (body && !body.locked))) await cancel();
    reader?.releaseLock();
  }
}

export function createAiEtaClient(config: AiEtaConfig, options: { fetchRequest?: typeof fetch; clock?: AiEtaClock } = {}): AiEtaClient {
  const fetchRequest = options.fetchRequest ?? fetch;
  const clock = options.clock ?? systemClock;
  const active = new Set<(reason: StopReason) => void>();
  let closed = false;

  return {
    async predict(observations, signal) {
      const startedAt = clock.now();
      const elapsedMs = () => clock.now() - startedAt;
      const unavailable = (reason: AiEtaUnavailableReason): AiEtaResult => ({ kind: "unavailable", reason, elapsedMs: elapsedMs() });
      if (closed) return unavailable("closed");
      if (config.kind !== "enabled") return unavailable(config.kind === "invalid" ? "invalid_configuration" : "disabled");
      if (signal?.aborted) return unavailable("cancelled");
      if (active.size >= config.maxInFlight) return unavailable("saturated");

      let body: string;
      let count: number;
      try {
        if (!Array.isArray(observations) || !observations.length || observations.length > MAX_BATCH_SIZE) {
          return unavailable("invalid_input");
        }
        const parsed = observationsSchema.safeParse(observations);
        if (!parsed.success) return unavailable("invalid_input");
        count = parsed.data.length;
        body = JSON.stringify({ observations: parsed.data });
      } catch {
        return unavailable("invalid_input");
      }

      const deadline = startedAt + config.timeoutMs;
      const controller = new AbortController();
      let finishStopped!: (result: AiEtaResult) => void;
      const stopped = new Promise<AiEtaResult>(resolve => { finishStopped = resolve; });
      let reason: StopReason | undefined;
      function stop(value: StopReason) {
        if (reason !== undefined) return;
        reason = value;
        finishStopped(unavailable(value));
        controller.abort();
      }
      function checkpoint() {
        if (clock.now() >= deadline) stop("timeout");
        controller.signal.throwIfAborted();
      }

      let cancelTimer = () => {};
      function armTimer() {
        cancelTimer = clock.schedule(Math.max(1, Math.ceil(deadline - clock.now())), () => {
          if (clock.now() >= deadline) stop("timeout");
          else if (!reason) armTimer();
        });
      }
      const onAbort = () => stop("cancelled");
      active.add(stop);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      armTimer();

      // Return promptly on abort, but keep the slot until transport and stream cleanup settle.
      const work = (async (): Promise<AiEtaResult> => {
        try {
          checkpoint();
          const response = await fetchRequest(new URL("/predict", config.origin), {
            method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
            body, credentials: "omit", redirect: "manual", signal: controller.signal,
          });
          const durationsSeconds = await readPredictions(response, count, controller.signal, checkpoint);
          checkpoint();
          return { kind: "ok", durationsSeconds, elapsedMs: elapsedMs() };
        } catch (error) {
          if (clock.now() >= deadline) stop("timeout");
          return unavailable(reason ?? (error instanceof InvalidResponse ? error.reason : "network_error"));
        } finally {
          active.delete(stop);
        }
      })();
      try {
        return await Promise.race([work, stopped]);
      } finally {
        cancelTimer();
        signal?.removeEventListener("abort", onAbort);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      for (const stop of active) stop("closed");
    },
  };
}
