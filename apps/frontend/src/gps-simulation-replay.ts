import type { ProtectedFetch } from "./protected-fetch";
import { acceptGpsBatch, samplesBetween, type SimulationEvent, type SimulationRoute } from "./gps-simulation";

export class PermanentGpsError extends Error {}
export const GPS_BUFFER_CAPACITY = 5000;
export type ReplayState = {
  progress: number; pending: number; acknowledged: number; atDestination: boolean;
  offline: boolean; syncing: boolean; recovered: boolean; error: string; syncError: string;
  status: "running" | "complete" | "failed";
  lastGenerated: { eventId: string; recordedAt: string; sequenceNumber: number } | null;
  lastAcknowledged?: { eventId: string; recordedAt: string; sequenceNumber: number } | null;
};
type ReplayOptions = {
  route: SimulationRoute; shipmentId: string; signal: AbortSignal; apiFetch: ProtectedFetch;
  checkShipment: () => Promise<unknown>; onChange: (state: ReplayState) => void; capacity?: number;
};

// One independent producer and one serialized FIFO uploader per workspace lease.
export class GpsSimulationReplay {
  private options: ReplayOptions;
  private queue: SimulationEvent[] = [];
  private retryBatch: SimulationEvent[] | null = null;
  private generationTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private uploading = false;
  private generationStopped = false;
  private capacityReached = false;
  private startedAt = 0;
  private previous = -1;
  private sequence = 0;
  private failures = 0;
  private state: ReplayState = { progress: 0, pending: 0, acknowledged: 0, atDestination: false,
    offline: false, syncing: false, recovered: false, error: "", syncError: "", status: "running", lastGenerated: null };

  constructor(options: ReplayOptions) { this.options = options; }

  start() {
    this.options.signal.throwIfAborted();
    this.startedAt = Date.now();
    this.options.signal.addEventListener("abort", this.stop, { once: true });
    window.addEventListener("online", this.online);
    window.addEventListener("offline", this.offline);
    this.generate();
  }

  stop = () => {
    this.stopped = true;
    this.cleanup();
    this.queue = [];
    this.retryBatch = null;
  };

  private cleanup() {
    clearTimeout(this.generationTimer);
    clearTimeout(this.retryTimer);
    window.removeEventListener("online", this.online);
    window.removeEventListener("offline", this.offline);
    this.options.signal.removeEventListener("abort", this.stop);
  }

  private active() { return !this.stopped && !this.options.signal.aborted && this.state.status === "running"; }

  private publish(patch: Partial<ReplayState> = {}) {
    if (this.stopped || this.options.signal.aborted) return;
    this.state = { ...this.state, ...patch, pending: this.queue.length };
    this.options.onChange({ ...this.state });
  }

  private fail(message: string) {
    this.cleanup();
    this.publish({ status: "failed", syncing: false, error: message });
    // Retain the failed queue until the driver explicitly stops or leaves.
  }

  private offline = () => { if (this.active()) this.publish({ offline: true }); };
  private online = () => {
    if (!this.active()) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    void this.synchronize();
  };

  private generate = () => {
    if (!this.active() || this.generationStopped) return;
    try {
      const { route, shipmentId } = this.options;
      const now = Date.now();
      const distance = Math.min(route.distance, Math.max(0, now - this.startedAt) / route.durationMs * route.distance);
      const samples = samplesBetween(route, this.previous, distance);
      const room = (this.options.capacity ?? GPS_BUFFER_CAPACITY) - this.queue.length;
      const accepted = samples.slice(0, room);
      for (const sample of accepted) {
        const event = { eventId: crypto.randomUUID(), shipmentId, latitude: sample.latitude, longitude: sample.longitude,
          heading: sample.heading, speedKmh: route.speedKmh, sequenceNumber: this.sequence++,
          recordedAt: new Date(Math.min(now, Math.floor(this.startedAt + sample.distance / route.distance * route.durationMs))).toISOString() };
        this.queue.push(event);
        this.state.lastGenerated = { eventId: event.eventId, recordedAt: event.recordedAt, sequenceNumber: event.sequenceNumber };
      }
      if (accepted.length) this.previous = accepted.at(-1)!.distance;
      const atDestination = this.previous >= route.distance;
      if (samples.length > room || (!atDestination && this.queue.length >= (this.options.capacity ?? GPS_BUFFER_CAPACITY))) {
        this.capacityReached = true;
        this.generationStopped = true;
      }
      this.generationStopped ||= atDestination;
      this.publish({ progress: Math.round(Math.max(0, this.previous) / route.distance * 100), atDestination,
        ...(this.capacityReached ? { error: "Bộ đệm GPS đầy. Đã dừng sinh điểm; các điểm đang lưu vẫn chờ đồng bộ. Hãy dừng mô phỏng sau khi đồng bộ xong." } : {}) });
      if (!this.retryTimer) void this.synchronize();
      if (!this.generationStopped) this.generationTimer = setTimeout(this.generate,
        Math.min(3000, Math.max(1, route.durationMs - (Date.now() - this.startedAt))));
    } catch (error) {
      this.fail(error instanceof Error ? error.message : "Không thể tạo điểm GPS mô phỏng.");
    }
  };

  private async synchronize() {
    if (!this.active() || this.uploading || !this.queue.length) return;
    this.uploading = true;
    this.publish({ syncing: true });
    try {
      while (this.active() && this.queue.length) {
        // Revalidate assignment/lifetime before replay, including when the map is collapsed.
        await this.options.checkShipment();
        if (!this.active()) return;
        const events = this.retryBatch ?? this.queue.slice(0, 100);
        this.retryBatch = events;
        const response = await this.options.apiFetch("/api/v1/drivers/me/locations", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ events }),
          signal: AbortSignal.any([this.options.signal, AbortSignal.timeout(8000)]),
        });
        if (!this.active()) return;
        if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
          throw new PermanentGpsError("Vận đơn đã kết thúc, dữ liệu bị từ chối hoặc bạn không còn quyền gửi GPS. Đã dừng mô phỏng.");
        }
        await acceptGpsBatch(response, events);
        if (!this.active()) return;
        this.queue.splice(0, events.length);
        this.retryBatch = null;
        const recovered = this.state.recovered || this.state.offline || this.failures > 0;
        this.failures = 0;
        const lastAcknowledged = events.at(-1)!;
        this.publish({ acknowledged: this.state.acknowledged + events.length, offline: false, recovered, syncError: "",
          lastAcknowledged: { eventId: lastAcknowledged.eventId, recordedAt: lastAcknowledged.recordedAt,
            sequenceNumber: lastAcknowledged.sequenceNumber } });
      }
      if (!this.active()) return;
      if (this.capacityReached) this.fail(this.state.error);
      else if (this.state.atDestination && !this.queue.length) {
        this.cleanup();
        this.publish({ status: "complete", syncing: false });
      }
    } catch (error) {
      if (!this.active()) return;
      if (error instanceof PermanentGpsError || (error instanceof DOMException && error.name === "AbortError")) this.fail(error.message);
      else {
        this.publish({ offline: true, syncError: "Chưa đồng bộ được GPS. Các điểm được giữ nguyên và sẽ tự động gửi lại, tối đa 10 giây giữa các lần thử." });
        const waitMs = Math.min(10_000, 1000 * 2 ** Math.min(this.failures++, 4));
        this.retryTimer = setTimeout(() => { this.retryTimer = undefined; void this.synchronize(); }, waitMs);
      }
    } finally {
      this.uploading = false;
      if (this.active()) this.publish({ syncing: false });
    }
  }
}
