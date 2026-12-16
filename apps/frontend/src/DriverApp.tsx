import { useSessionFetch } from "./auth-session";
import { useRef, useState } from "react";

type Status = "CREATED" | "ASSIGNED" | "PICKED_UP" | "IN_TRANSIT" | "DELIVERED" | "FAILED_DELIVERY";
type Shipment = {
  id: string; trackingCode: string; recipientName: string; recipientPhone: string;
  pickup: { address: string }; dropoff: { address: string };
  weightKg: number; currentStatus: Status; version: number;
};

const statusLabel: Record<Status, string> = {
  CREATED: "Mới tạo", ASSIGNED: "Đã phân công", PICKED_UP: "Đã lấy hàng",
  IN_TRANSIT: "Đang vận chuyển", DELIVERED: "Đã giao", FAILED_DELIVERY: "Giao thất bại",
};

async function fail(response: Response): Promise<never> {
  const body = (await response.json().catch(() => ({}))) as { message?: string };
  throw Object.assign(new Error(body.message ?? `Yêu cầu thất bại (HTTP ${response.status})`), { status: response.status });
}

export default function DriverApp({ token }: { token: string }) {
  const apiFetch = useSessionFetch();
  const [shipmentId, setShipmentId] = useState("");
  const [shipment, setShipment] = useState<Shipment | null>(null);
  const [busy, setBusy] = useState(false);
  const [showFail, setShowFail] = useState(false);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const lock = useRef(false); // chặn bấm đúp: state cập nhật chậm hơn lần bấm thứ hai
  const auth = { Authorization: `Bearer ${token.trim()}` };

  async function fetchShipment(id: string): Promise<Shipment> {
    const response = await apiFetch(`/api/v1/shipments/${id}`, { headers: auth });
    if (!response.ok) await fail(response);
    return (await response.json()) as Shipment;
  }

  async function load() {
    const id = shipmentId.trim();
    if (!id) { setMessage({ ok: false, text: "Nhập ID vận đơn." }); return; }
    setBusy(true); setMessage(null);
    try {
      setShipment(await fetchShipment(id));
      setShowFail(false); setReason("");
    } catch (caught) {
      setShipment(null);
      setMessage({ ok: false, text: caught instanceof Error ? caught.message : "Không tải được vận đơn." });
    } finally { setBusy(false); }
  }

  async function update(newStatus: Exclude<Status, "CREATED" | "ASSIGNED">, reasonText?: string) {
    if (!shipment || lock.current) return;
    lock.current = true; setBusy(true); setMessage(null);
    try {
      const response = await apiFetch(`/api/v1/shipments/${shipment.id}/status`, {
        method: "PATCH",
        headers: { ...auth, "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ newStatus, expectedVersion: shipment.version, ...(reasonText ? { reason: reasonText } : {}) }),
      });
      if (!response.ok) {
        const status = response.status;
        const text = await response.json().then((b: { message?: string }) => b.message).catch(() => undefined);
        if (status === 409) setShipment(await fetchShipment(shipment.id)); // tải lại để lấy version mới
        setMessage({ ok: false, text: status === 409
          ? "Vận đơn vừa thay đổi hoặc sai thứ tự trạng thái. Đã tải lại, hãy kiểm tra rồi thử lại."
          : text ?? `Cập nhật thất bại (HTTP ${status})` });
        return;
      }
      setShipment(await fetchShipment(shipment.id));
      setShowFail(false); setReason("");
      setMessage({ ok: true, text: `Đã cập nhật: ${statusLabel[newStatus]}` });
    } catch {
      setMessage({ ok: false, text: "Không kết nối được máy chủ. Hãy thử lại." });
    } finally { lock.current = false; setBusy(false); }
  }

  function submitFailure() {
    if (!reason.trim()) { setMessage({ ok: false, text: "Nhập lý do giao thất bại." }); return; }
    void update("FAILED_DELIVERY", reason.trim());
  }

  const status = shipment?.currentStatus;

  return (
    <section className="shipment-panel" aria-label="Ứng dụng tài xế">
      <div className="panel-heading"><h3>Ứng dụng tài xế</h3></div>
      <div className="auth-controls">
        <label className="form-field">ID vận đơn
          <input value={shipmentId} onChange={e => setShipmentId(e.target.value)} disabled={busy} />
        </label>
        <button type="button" onClick={() => void load()} disabled={busy}>Tải đơn</button>
      </div>

      {message && <p className={message.ok ? "success-message" : "error-message"} role="status">{message.text}</p>}

      {shipment && (
        <div className="driver-card">
          <p><strong>{shipment.trackingCode}</strong> · {status && statusLabel[status]} · {shipment.weightKg} kg</p>
          <p><strong>Người nhận:</strong> {shipment.recipientName} ({shipment.recipientPhone})</p>
          <p><strong>Lấy hàng:</strong> {shipment.pickup.address}</p>
          <p><strong>Giao hàng:</strong> {shipment.dropoff.address}</p>

          <div className="driver-actions">
            {status === "ASSIGNED" && <button type="button" disabled={busy} onClick={() => void update("PICKED_UP")}>Đã lấy hàng</button>}
            {status === "PICKED_UP" && <button type="button" disabled={busy} onClick={() => void update("IN_TRANSIT")}>Bắt đầu đi giao</button>}
            {status === "IN_TRANSIT" && (
              <>
                <button type="button" disabled={busy} onClick={() => void update("DELIVERED")}>Đã giao hàng</button>
                <button type="button" className="danger" disabled={busy} onClick={() => setShowFail(v => !v)}>Giao thất bại</button>
              </>
            )}
            {(status === "DELIVERED" || status === "FAILED_DELIVERY") && <p>Đơn đã kết thúc, không còn thao tác.</p>}
            {status === "CREATED" && <p>Đơn chưa được phân công tài xế.</p>}
          </div>

          {showFail && status === "IN_TRANSIT" && (
            <div className="driver-fail">
              <label className="form-field">Lý do (khách không nghe máy, sai địa chỉ...)
                <input value={reason} onChange={e => setReason(e.target.value)} disabled={busy} maxLength={1000} />
              </label>
              <button type="button" className="danger" disabled={busy} onClick={submitFailure}>Xác nhận giao thất bại</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}