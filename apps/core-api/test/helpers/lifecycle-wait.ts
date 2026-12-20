import { EventEmitter } from "node:events";

/** Owns and removes its timer and listener on every completion path. */
export function waitForLifecycle(
  events: EventEmitter, check: () => boolean, label: string, timeoutMs = 5000, signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      clearTimeout(timer);
      events.off("change", inspect);
      signal?.removeEventListener("abort", abort);
      error ? reject(error) : resolve();
    };
    const inspect = () => { try { if (check()) finish(); } catch (error) { finish(error as Error); } };
    const abort = () => finish(new Error("Cancelled waiting for " + label));
    events.on("change", inspect);
    signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => finish(new Error("Deadline exceeded for " + label)), timeoutMs);
    if (signal?.aborted) abort();
    else inspect();
  });
}
