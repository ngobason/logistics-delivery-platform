import type { ShipmentStatus } from "./shipment-status.js";
import type { EtaMetadata } from "./eta-presentation.js";

export type LocationPoint = {
  eventId: string; driverId: string; shipmentId: string | null;
  latitude: number; longitude: number; recordedAt: string;
  receivedAt: string; sequenceNumber: number; speedKmh?: number | null; heading?: number | null;
};
export type TrackingSnapshot = EtaMetadata & {
  shipmentId: string; trackingCode: string; currentStatus: ShipmentStatus;
  version: number; driverId: string | null; estimatedDeliveryAt: string | null;
  location: LocationPoint | null; stale: boolean; complete: boolean;
};

/** Reconcile position independently, but always replace or retain the complete ETA provenance tuple. */
export function reconcileTrackingSnapshot(previous: TrackingSnapshot | null, incoming: TrackingSnapshot): TrackingSnapshot {
  if (previous && (incoming.shipmentId !== previous.shipmentId || incoming.version < previous.version || previous.complete)) return previous;
  if (incoming.complete || incoming.currentStatus === "DELIVERED" || incoming.currentStatus === "FAILED_DELIVERY") {
    return { ...incoming, estimatedDeliveryAt: null, etaSource: "unavailable", etaObservedAt: null };
  }
  if (!previous || incoming.version > previous.version || incoming.driverId !== previous.driverId) return incoming;
  const a = previous.location, b = incoming.location;
  const olderPosition = a && (!b || Date.parse(b.recordedAt) < Date.parse(a.recordedAt) ||
    (b.recordedAt === a.recordedAt && b.sequenceNumber < a.sequenceNumber));
  const olderEta = incoming.estimatedDeliveryAt && previous.etaObservedAt && incoming.etaObservedAt &&
    Date.parse(incoming.etaObservedAt) < Date.parse(previous.etaObservedAt);
  return { ...incoming, ...(olderPosition ? { location: a, stale: previous.stale } : {}), ...(olderEta ? {
    estimatedDeliveryAt: previous.estimatedDeliveryAt, etaSource: previous.etaSource, etaObservedAt: previous.etaObservedAt,
  } : {}) };
}

// fetch streaming permits Authorization headers; native EventSource would need
// credentials in a URL or a different cookie authentication contract.
export async function readTrackingStream(response: Response, receive: (event: string, data: TrackingSnapshot) => void) {
  if (!response.ok || !response.body) {
    const error = await response.json().catch(() => ({})) as { message?: string };
    throw new Error(error.message ?? `Tracking HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // The API uses LF; normalize CRLF for compatible proxies.
      buffer = buffer.replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const lines = block.split("\n");
        const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (event && data) {
          receive(event, JSON.parse(data) as TrackingSnapshot);
          if (event === "complete") completed = true;
        }
      }
    }
  } finally {
    // A malformed frame/callback error must close the old HTTP stream before the
    // component reconnects, otherwise each retry can leave a live SSE connection.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return completed;
}
