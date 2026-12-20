import type { Response } from "express";
import type { AiEtaUnavailableReason } from "./ai-eta-client";
import { readAiEtaConfig, effectiveAiEtaMode } from "./ai-eta-config";
import { createEtaObservability, createObservedEtaClient } from "./ai-eta-observability";
import { createAiEtaTimeFeatures, shipmentEtaFeatures, type ShipmentEtaObservation } from "./shipment-eta";
import { createShipmentEtaResolver } from "./shipment-eta-resolver";
export { createAiEtaTimeFeatures } from "./shipment-eta";

export interface AiEtaShadow {
  readonly enabled: boolean;
  submit(observations: readonly ShipmentEtaObservation[], response: Pick<Response, "destroyed" | "writableFinished" | "once" | "off">): void;
}

type Outcome = "ok" | "unexpected_error" | AiEtaUnavailableReason;

export function createAiEtaShadow(options: { env?: NodeJS.ProcessEnv; fetchRequest?: typeof fetch } = {}) {
  const config = readAiEtaConfig(options.env ?? process.env);
  const metrics = createEtaObservability(effectiveAiEtaMode(config));
  const client = createObservedEtaClient(config, metrics, options.fetchRequest);
  // One process runtime owns the sole client/concurrency budget for REST, SSE and shadow work.
  const resolver = createShipmentEtaResolver({ config, client, metrics });
  const timeFeatures = config.kind === "enabled" ? createAiEtaTimeFeatures(config.timezone) : undefined;
  const counts = new Map<Outcome, { count: number; totalElapsedMs: number }>();
  let closed = false;

  function record(outcome: Outcome, elapsedMs: number) {
    const previous = counts.get(outcome) ?? { count: 0, totalElapsedMs: 0 };
    counts.set(outcome, { count: previous.count + 1, totalElapsedMs: previous.totalElapsedMs + elapsedMs });
  }

  const shadow: AiEtaShadow = {
    enabled: timeFeatures !== undefined && config.kind === "enabled" && config.mode === "shadow",
    submit(observations, response) {
      if (!shadow.enabled || !timeFeatures || closed || !observations.length || (response.destroyed && !response.writableFinished)) return;
      const controller = new AbortController();
      function onClose() { if (!response.writableFinished) controller.abort(); }
      response.once("close", onClose);
      void (async () => {
        try {
          // Time features describe the measured GPS fix. Rule ETA still uses the read evaluation time.
          // Discard shadow predictions; diagnostics retain only aggregate outcomes and latency.
          const features = observations.flatMap(row => row.distanceMetres <= 20_015_114.442035925
            ? [shipmentEtaFeatures(row, timeFeatures)] : []);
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
    resolver,
    diagnostics: () => ({ mode: resolver.mode,
      configuration: config.kind === "invalid" ? { kind: config.kind, field: config.field } : { kind: config.kind },
      outcomes: Object.fromEntries([...counts].map(([outcome, stats]) => [outcome, { ...stats }])), resolver: resolver.diagnostics(), operational: metrics.snapshot() }),
    close() { if (closed) return; closed = true; resolver.close(); client.close(); },
  };
}
