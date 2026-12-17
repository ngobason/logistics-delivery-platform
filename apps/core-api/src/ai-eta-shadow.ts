import type { Response } from "express";
import { createAiEtaClient, type AiEtaObservation, type AiEtaUnavailableReason } from "./ai-eta-client";
import { readAiEtaConfig } from "./ai-eta-config";
import type { ShipmentEtaObservation } from "./shipment-eta";

export interface AiEtaShadow {
  readonly enabled: boolean;
  submit(observations: readonly ShipmentEtaObservation[], response: Pick<Response, "destroyed" | "writableFinished" | "once" | "off">): void;
}

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function createAiEtaTimeFeatures(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" });
  return (recordedAt: Date): Pick<AiEtaObservation, "hour_of_day" | "day_of_week"> => {
    const parts = formatter.formatToParts(recordedAt);
    return { hour_of_day: Number(parts.find(part => part.type === "hour")?.value),
      day_of_week: weekdays.indexOf(parts.find(part => part.type === "weekday")?.value ?? "") };
  };
}

type Outcome = "ok" | "unexpected_error" | AiEtaUnavailableReason;

export function createAiEtaShadow(options: { env?: NodeJS.ProcessEnv; fetchRequest?: typeof fetch } = {}) {
  const config = readAiEtaConfig(options.env ?? process.env);
  const client = createAiEtaClient(config, { fetchRequest: options.fetchRequest });
  const timeFeatures = config.kind === "enabled" ? createAiEtaTimeFeatures(config.timezone) : undefined;
  const counts = new Map<Outcome, { count: number; totalElapsedMs: number }>();
  let closed = false;

  function record(outcome: Outcome, elapsedMs: number) {
    const previous = counts.get(outcome) ?? { count: 0, totalElapsedMs: 0 };
    counts.set(outcome, { count: previous.count + 1, totalElapsedMs: previous.totalElapsedMs + elapsedMs });
  }

  const shadow: AiEtaShadow = {
    enabled: timeFeatures !== undefined,
    submit(observations, response) {
      if (!timeFeatures || closed || !observations.length || (response.destroyed && !response.writableFinished)) return;
      const controller = new AbortController();
      function onClose() { if (!response.writableFinished) controller.abort(); }
      response.once("close", onClose);
      void (async () => {
        try {
          // Time features describe the measured GPS fix. Rule ETA still uses the read evaluation time.
          // Discard shadow predictions; diagnostics retain only aggregate outcomes and latency.
          const features = observations.flatMap(row => row.distanceMetres <= 20_015_114.442035925
            ? [{ distance_metres: row.distanceMetres, speed_kmh: row.speedKmh, ...timeFeatures(row.recordedAt) }] : []);
          if (!features.length) return;
          const result = await client.predict(features, controller.signal);
          record(result.kind === "ok" ? "ok" : result.reason, result.elapsedMs);
        } catch {
          record("unexpected_error", 0);
        } finally {
          response.off("close", onClose);
        }
      })();
    },
  };

  return {
    shadow,
    diagnostics: () => ({ configuration: config.kind === "invalid" ? { kind: config.kind, field: config.field } : { kind: config.kind },
      outcomes: Object.fromEntries([...counts].map(([outcome, stats]) => [outcome, { ...stats }])) }),
    close() { closed = true; client.close(); },
  };
}
