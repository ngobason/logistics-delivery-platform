import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSessionFetch } from "./auth-session";
import { StatusTag } from "./ui";
import type { ShipmentStatus } from "./shipment-status";

type DriverDetailData = {
  driverId: string; fullName: string; vehicleType: string | null; licensePlate: string | null;
  availabilityStatus: "AVAILABLE" | "BUSY" | "OFFLINE"; updatedAt: string;
  shipmentCounts: { total: number; active: number; delivered: number; failedDelivery: number };
  activeShipments: { id: string; trackingCode: string; currentStatus: ShipmentStatus; pickupAddress: string; dropoffAddress: string }[];
};
const availability = {
  AVAILABLE: "Có thể nhận phân công",
  BUSY: "Đang bận",
  OFFLINE: "Không nhận phân công",
};
export function DriverDetail({ driverId, token, onClose }: { driverId: string; token: string; onClose: () => void }) {
  const apiFetch = useSessionFetch();
  const dialog = useRef<HTMLDialogElement>(null);
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([driverId, token, revision]);
  const [state, setState] = useState<{ key: string; data?: DriverDetailData; error?: string }>();
  const current = state?.key === key ? state : undefined;
  useEffect(() => {
    const modal = dialog.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    modal?.showModal();
    return () => { modal?.close(); document.body.style.overflow = overflow; opener?.focus(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      try {
        const response = await apiFetch(`/api/v1/drivers/${encodeURIComponent(driverId)}`, {
          headers: { Authorization: `Bearer ${token.trim()}` }, signal: controller.signal,
        });
        if (!response.ok) throw new Error(response.status === 403 ? "Bạn không còn quyền xem hồ sơ này." : response.status === 404 ? "Hồ sơ không còn tồn tại hoặc tài khoản không còn hoạt động." : "Không tải được chi tiết tài xế. Vui lòng thử lại.");
        const data: DriverDetailData = await response.json();
        if (!controller.signal.aborted) setState({ key, data });
      } catch (error) {
        if (!controller.signal.aborted) setState({ key, error: error instanceof Error ? error.message : "Không tải được hồ sơ." });
      }
    })();
    return () => controller.abort();
  }, [apiFetch, driverId, token, key]);
  const data = current?.data;
  return createPortal(<dialog ref={dialog} className="driver-picker-dialog driver-detail-dialog" aria-labelledby="driver-detail-heading"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="picker-heading"><h2 id="driver-detail-heading">Chi tiết tài xế</h2><button type="button" className="secondary-button" onClick={onClose}>Đóng chi tiết</button></header>
    {!current && <p className="driver-detail-state" role="status">Đang tải hồ sơ và công việc…</p>}
    {current?.error && <div className="driver-detail-state"><p role="alert">{current.error}</p><button type="button" className="secondary-button" onClick={() => setRevision(value => value + 1)}>Thử lại</button></div>}
    {data && <div className="driver-detail-body">
      <section aria-label="Hồ sơ tài xế"><h3>{data.fullName}</h3><dl className="driver-facts">
        <div><dt>Loại xe</dt><dd>{({ MOTORBIKE: "Xe máy", VAN: "Xe van", TRUCK: "Xe tải" } as Record<string, string>)[data.vehicleType ?? ""] ?? data.vehicleType ?? "Chưa có thông tin"}</dd></div>
        <div><dt>Biển số</dt><dd>{data.licensePlate ?? "Chưa có thông tin"}</dd></div>
        <div><dt>Trạng thái nhận đơn</dt><dd>{availability[data.availabilityStatus]}</dd></div>
        <div><dt>Cập nhật hồ sơ</dt><dd>{new Date(data.updatedAt).toLocaleString("vi-VN")}</dd></div>
      </dl></section>
      <section aria-label="Công việc đang xử lý"><h3>Công việc đang xử lý <span>({data.shipmentCounts.active})</span></h3>
        {data.activeShipments.length ? <ul className="driver-work-list">{data.activeShipments.map(shipment => <li key={shipment.id}>
          <strong>{shipment.trackingCode}</strong><StatusTag status={shipment.currentStatus} />
          <dl className="driver-facts"><div><dt>Lấy hàng</dt><dd>{shipment.pickupAddress}</dd></div><div><dt>Giao hàng</dt><dd>{shipment.dropoffAddress}</dd></div></dl>
        </li>)}</ul> : <p>Không có vận đơn đang xử lý được gán cho tài xế.</p>}
        {data.shipmentCounts.active > data.activeShipments.length && <p>Hiển thị {data.activeShipments.length} công việc mới nhất.</p>}
      </section>
      <section aria-label="Kết quả vận đơn"><h3>Kết quả vận đơn</h3><dl className="driver-facts">
        <div><dt>Đã giao</dt><dd>{data.shipmentCounts.delivered}</dd></div><div><dt>Giao thất bại</dt><dd>{data.shipmentCounts.failedDelivery}</dd></div>
        <div><dt>Tổng vận đơn được gán</dt><dd>{data.shipmentCounts.total}</dd></div>
      </dl></section>
      <button type="button" className="secondary-button" onClick={() => setRevision(value => value + 1)}>Làm mới hồ sơ</button>
    </div>}
  </dialog>, document.body);
}
