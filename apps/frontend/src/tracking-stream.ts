import { statuses, type ShipmentStatus } from "./shipment-status.js";
import type { EtaMetadata } from "./eta-presentation.js";
import { isGpsJourneyPoint } from "./gps-journey.js";

export type LocationPoint = {
  eventId: string; driverId: string; shipmentId: string | null;
  latitude: number; longitude: number; recordedAt: string;
  receivedAt: string; sequenceNumber: number; speedKmh?: number | null; heading?: number | null;
};
export type TrackingSnapshot = EtaMetadata & {
  shipmentId: string; trackingCode: string; currentStatus: ShipmentStatus;
  version: number; driverId: string | null; estimatedDeliveryAt: string | null;
  location: LocationPoint | null; stale: boolean; complete: boolean;
  deliveryConfirmation?: DeliveryConfirmation | null;
};
export type DeliveryConfirmation = { gpsEventId: string; distanceMetres: number; recordedAt: string; sequenceNumber: number };
export function isDeliveryConfirmation(value: unknown): value is DeliveryConfirmation {
  if (!value || typeof value !== "object") return false;
  const point = value as Partial<DeliveryConfirmation>;
  return typeof point.gpsEventId === "string" && Number.isFinite(point.distanceMetres) && point.distanceMetres! >= 0 &&
    typeof point.recordedAt === "string" && Number.isFinite(Date.parse(point.recordedAt)) &&
    Number.isSafeInteger(point.sequenceNumber) && point.sequenceNumber! >= 0;
}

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
function validSnapshot(value: unknown, shipmentId?: string): value is TrackingSnapshot {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<TrackingSnapshot>;
  const timestamp = (value: unknown) => value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
  return typeof data.shipmentId === "string" && (!shipmentId || data.shipmentId === shipmentId) &&
    (data.deliveryConfirmation === undefined || data.deliveryConfirmation === null || isDeliveryConfirmation(data.deliveryConfirmation)) &&
    typeof data.trackingCode === "string" && statuses.includes(data.currentStatus as ShipmentStatus) &&
    Number.isSafeInteger(data.version) && data.version! >= 0 &&
    (data.driverId === null || typeof data.driverId === "string") &&
    timestamp(data.estimatedDeliveryAt) &&
    (data.etaSource === undefined || ["ai", "rule", "unavailable"].includes(data.etaSource)) &&
    (data.etaObservedAt === undefined || timestamp(data.etaObservedAt)) &&
    typeof data.stale === "boolean" && typeof data.complete === "boolean" &&
    data.complete === (data.currentStatus === "DELIVERED" || data.currentStatus === "FAILED_DELIVERY") &&
    (data.location === null || (data.location !== undefined &&
      isGpsJourneyPoint(data.location, data.shipmentId) && data.location.driverId === data.driverId));
}

export async function readTrackingStream(response: Response, receive: (event: string, data: TrackingSnapshot) => void,
  { shipmentId, signal, onActivity }: { shipmentId?: string; signal?: AbortSignal; onActivity?: () => void } = {}) {
  if (!response.ok || !response.body) {
    const error = await response.json().catch(() => ({})) as { message?: string };
    throw new Error(error.message ?? `Tracking HTTP ${response.status}`);
  }
  if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream") {
    await response.body.cancel().catch(() => undefined);
    throw new Error("Phản hồi theo dõi không hợp lệ.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // The API uses LF; normalize CRLF for compatible proxies.
      buffer = buffer.replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const lines = block.split("\n");
        if (lines.some(line => line.trim() === ": heartbeat")) onActivity?.();
        const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (event === "snapshot" || event === "complete") {
          const snapshot: unknown = JSON.parse(data);
          if (!validSnapshot(snapshot, shipmentId) || (event === "complete" && !snapshot.complete)) {
            throw new Error("Dữ liệu theo dõi không hợp lệ.");
          }
          onActivity?.();
          receive(event, snapshot);
          if (event === "complete") return true;
        }
      }
    }
  } finally {
    // A malformed frame/callback error must close the old HTTP stream before the
    // component reconnects, otherwise each retry can leave a live SSE connection.
    signal?.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return false;
}
