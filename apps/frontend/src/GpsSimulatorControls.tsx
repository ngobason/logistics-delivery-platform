import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { useSessionFetch } from "./auth-session";
import { fetchAzureDeliveryRoute, isCoordinates, type Coordinates } from "./delivery-route";
import { prepareSimulationRoute } from "./gps-simulation";
import { GpsSimulationReplay, PermanentGpsError, type ReplayState } from "./gps-simulation-replay";

type Props = {
  shipmentId: string; token: string; enabled: boolean;
  workspaceLock: RefObject<AbortController | null>;
  onReplayState?: (state: ReplayState | null) => void;
};
type Detail = { id: string; driverId: string | null; currentStatus: string;
  pickup: { coordinates: Coordinates }; dropoff: { coordinates: Coordinates } };
export function GpsSimulatorControls(props: Props) {
  return <GpsSimulatorSession key={`${props.shipmentId}:${props.token}:${props.enabled}`} {...props} />;
}

function GpsSimulatorSession({ shipmentId, token, enabled, workspaceLock: workspaceLockRef, onReplayState }: Props) {
  const apiFetch = useSessionFetch();
  const run = useRef<AbortController | null>(null);
  const replay = useRef<GpsSimulationReplay | null>(null);
  const snapshotRef = useRef<ReplayState | null>(null);
  const [snapshot, setSnapshot] = useState<ReplayState | null>(null);
  const [phase, setPhase] = useState<"idle" | "loading" | "running" | "complete" | "failed">("idle");
  const [error, setError] = useState("");

  useEffect(() => {
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      if (snapshotRef.current?.pending) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => {
      window.removeEventListener("beforeunload", warnBeforeLeaving);
      replay.current?.stop();
      const current = run.current;
      current?.abort();
      if (workspaceLockRef.current === current) workspaceLockRef.current = null;
      run.current = null;
    };
  }, [shipmentId, token, enabled, workspaceLockRef]);

  function stop() {
    const pending = snapshotRef.current?.pending ?? 0;
    if (pending && !window.confirm(`Dừng mô phỏng sẽ xóa ${pending} điểm GPS chưa đồng bộ trong bộ nhớ. Bạn có muốn dừng?`)) return;
    const lastState = snapshotRef.current;
    replay.current?.stop();
    replay.current = null;
    snapshotRef.current = null;
    setSnapshot(null);
    onReplayState?.(lastState ? {
      ...lastState,
      status: "failed",
      pending: 0,
      lastGenerated: lastState.pending > 0 ? lastState.lastAcknowledged ?? null : lastState.lastGenerated,
      syncing: false,
    } : null);
    const current = run.current;
    current?.abort();
    if (workspaceLockRef.current === current) workspaceLockRef.current = null;
    run.current = null;
    setPhase("idle");
    setError("");
  }

  async function start() {
    if (!enabled || run.current) return;
    if (workspaceLockRef.current) { setError("Một vận đơn khác đang mô phỏng GPS. Hãy dừng mô phỏng đó trước."); return; }
    const controller = new AbortController();
    run.current = controller;
    workspaceLockRef.current = controller;
    const signal = controller.signal;
    setPhase("loading"); setSnapshot(null); snapshotRef.current = null; setError("");
    onReplayState?.({ progress: 0, pending: 0, acknowledged: 0, atDestination: false, offline: false,
      syncing: false, recovered: false, error: "", syncError: "", status: "running", lastGenerated: null });

    async function readActiveShipment() {
      const response = await apiFetch(`/api/v1/shipments/${shipmentId}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      }).catch(cause => {
        if (cause instanceof DOMException && cause.name === "AbortError") throw new PermanentGpsError("Phiên đăng nhập đã kết thúc. Đã dừng mô phỏng GPS.");
        throw new Error("Không tải được trạng thái vận đơn. Hãy kiểm tra kết nối rồi thử mô phỏng lại.", { cause });
      });
      signal.throwIfAborted();
      if (!response.ok) {
        const message = "Không thể truy cập vận đơn. Đã dừng mô phỏng GPS.";
        if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) throw new PermanentGpsError(message);
        throw new Error(message);
      }
      const detail = await response.json().catch(() => null) as Detail | null;
      signal.throwIfAborted();
      if (detail?.id !== shipmentId || !detail.driverId || detail.currentStatus !== "IN_TRANSIT") {
        throw new PermanentGpsError("Vận đơn không còn đang vận chuyển. Đã dừng mô phỏng GPS.");
      }
      return detail;
    }

    try {
      const detail = await readActiveShipment();
      if (!isCoordinates(detail.pickup?.coordinates) || !isCoordinates(detail.dropoff?.coordinates)) {
        throw new Error("Vận đơn chưa có tọa độ lấy hàng và giao hàng hợp lệ.");
      }
      const geometry = await fetchAzureDeliveryRoute(detail.pickup.coordinates, detail.dropoff.coordinates,
        apiFetch, token, AbortSignal.any([signal, AbortSignal.timeout(8000)]))
        .catch(() => { throw new Error("Không tải được tuyến đường Azure Maps. Hãy thử lại để bắt đầu mô phỏng GPS."); });
      signal.throwIfAborted();
      const route = prepareSimulationRoute(geometry.positions);
      const session = new GpsSimulationReplay({ route, shipmentId, signal, apiFetch, checkShipment: readActiveShipment,
        onChange: next => {
          if (signal.aborted || run.current !== controller) return;
          snapshotRef.current = next;
          setSnapshot(next);
          onReplayState?.(next);
          setPhase(next.status);
          if (next.status === "complete") {
            run.current = null;
            replay.current = null;
            if (workspaceLockRef.current === controller) workspaceLockRef.current = null;
          }
        },
      });
      replay.current = session;
      session.start();
    } catch (caught) {
      if (!signal.aborted) {
        setError(caught instanceof Error ? caught.message : "Không thể mô phỏng GPS. Hãy thử lại.");
        setPhase("idle");
      }
    } finally {
      if (!replay.current && run.current === controller) {
        run.current = null;
        if (workspaceLockRef.current === controller) workspaceLockRef.current = null;
      }
    }
  }

  if (!enabled) return null;
  const busy = phase === "loading" || phase === "running" || phase === "failed";
  return <div aria-label="Mô phỏng GPS">
    <button type="button" onClick={() => { if (busy) stop(); else void start(); }}>
      {busy ? "Dừng cập nhật vị trí" : "Xem vị trí"}
    </button>
    {phase === "loading" && <p role="status">Đang tải tuyến đường...</p>}
    {snapshot && <>
      <p role="status">{phase === "failed" ? "Đã dừng cập nhật vị trí" : snapshot.atDestination && snapshot.pending > 0 ? "Đã đến cuối tuyến đường – Chờ đồng bộ" :
        phase === "complete" ? "Đã đến cuối tuyến đường" : "Đang di chuyển"} · {snapshot.progress}%</p>
      <progress aria-label="Tiến độ hành trình" max={100} value={snapshot.progress} />
      <p>Đã gửi: {snapshot.acknowledged} · Chờ đồng bộ: {snapshot.pending}</p>
      {snapshot.offline && !snapshot.syncing && phase !== "failed" && <p role="status">Mất kết nối – Đang lưu vị trí</p>}
      {snapshot.syncing && (snapshot.offline || snapshot.recovered || snapshot.pending > 100 || snapshot.atDestination) && <p role="status">Đang đồng bộ GPS tồn đọng</p>}
      {snapshot.recovered && !snapshot.offline && snapshot.pending === 0 && <p role="status">Đã đồng bộ</p>}
      {snapshot.syncError && phase !== "failed" && <p role="status">{snapshot.syncError}</p>}
      {snapshot.error && <p role="alert">{snapshot.error}</p>}
    </>}
    {phase === "complete" && <p>Hãy xác nhận kết quả giao hàng bằng thao tác trạng thái.</p>}
    {snapshot && snapshot.pending > 0 && <p>Không tải lại hoặc rời trang khi chưa đồng bộ.</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
