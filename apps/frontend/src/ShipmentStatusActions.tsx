import { useEffect, useRef, useState } from "react";
import { useSessionFetch } from "./auth-session";
import { getApiError, type Shipment } from "./shipment-data";
import { statusLabels, type ShipmentStatus } from "./shipment-status";

// The parent mounts these controls only for Admin. Backend remains authoritative.
export function ShipmentStatusActions({ shipment, onRefresh, onAccessLost }: {
  shipment: Shipment;
  onRefresh: (message: string) => void;
  onAccessLost: () => void;
}) {
  const apiFetch = useSessionFetch();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  const keys = useRef(new Map<string, string>());
  useEffect(() => () => request.current?.abort(), []);
  const next: ShipmentStatus[] = shipment.currentStatus === "ASSIGNED" ? ["PICKED_UP"]
    : shipment.currentStatus === "PICKED_UP" ? ["IN_TRANSIT"]
    : shipment.currentStatus === "IN_TRANSIT" ? ["DELIVERED", "FAILED_DELIVERY"] : [];

  async function update(newStatus: ShipmentStatus) {
    if (request.current) return;
    if (newStatus === "FAILED_DELIVERY" && (!reason.trim() || reason.trim().length > 1000)) {
      setError("Nhập lý do giao thất bại từ 1 đến 1000 ký tự.");
      return;
    }
    if (!window.confirm(`Xác nhận cập nhật: ${statusLabels[newStatus]}?`)) return;
    const body = JSON.stringify({ newStatus, expectedVersion: shipment.version,
      ...(newStatus === "FAILED_DELIVERY" ? { reason: reason.trim() } : {}) });
    let key = keys.current.get(body);
    if (!key) { key = crypto.randomUUID(); keys.current.set(body, key); }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await apiFetch(`/api/v1/shipments/${shipment.id}/status`, {
        method: "PATCH", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if ([401, 403, 404].includes(response.status)) { onAccessLost(); return; }
      if (response.status === 409) { keys.current.delete(body); onRefresh("Vận đơn vừa thay đổi. Dữ liệu đã được tải lại; hãy kiểm tra trước khi cập nhật tiếp."); return; }
      if (!response.ok) {
        if (response.status < 500) keys.current.delete(body);
        throw new Error(await getApiError(response));
      }
      onRefresh("Đã cập nhật trạng thái vận đơn.");
    } catch (caught) {
      if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "Không thể cập nhật. Hãy thử lại.");
    } finally {
      if (!controller.signal.aborted) { request.current = null; setBusy(false); }
    }
  }

  if (!next.length) return null;
  return <section className="shipment-panel status-actions" aria-label="Cập nhật trạng thái vận đơn" aria-busy={busy}>
    <div className="panel-heading"><h3>Cập nhật trạng thái</h3><p>Kiểm tra tiến trình thực tế trước khi xác nhận.</p></div>
    <div className="form-section-body">
      {shipment.currentStatus === "IN_TRANSIT" && <label className="form-field">Lý do giao thất bại
        <textarea value={reason} onChange={event => setReason(event.target.value)} maxLength={1000} disabled={busy} rows={3} />
      </label>}
      {error && <p className="error-message" role="alert">{error}</p>}
      <div className="driver-actions">{next.map(status => <button key={status} disabled={busy} onClick={() => void update(status)}>
        {busy ? "Đang cập nhật…" : statusLabels[status]}
      </button>)}</div>
    </div>
  </section>;
}
