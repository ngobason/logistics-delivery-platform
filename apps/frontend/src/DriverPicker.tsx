import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AvailableDriver } from "./use-dispatch-data";
import { Icon, Initials, StatusTag } from "./ui";
import "./DriverPicker.css";
import { DRIVER_PAGE_SIZE, useDriverDirectory } from "./use-available-drivers";
import { DriverDetail } from "./DriverDetail";

function vehicleLabel(value: string | null) {
  return ({ MOTORBIKE: "Xe máy", VAN: "Xe van", TRUCK: "Xe tải" } as Record<string, string>)[value ?? ""] ?? value ?? "Chưa có loại xe";
}
const availabilityLabels = { AVAILABLE: "Sẵn sàng", BUSY: "Đang bận", OFFLINE: "Không nhận phân công" };
export function DriverDirectory({ token, onChoose, selectedId, disabled = false, refreshKey = 0 }: {
  token: string;
  refreshKey?: number;
  onChoose?: (driver: AvailableDriver) => void;
  selectedId?: string;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [vehicle, setVehicle] = useState("");
  const [availability, setAvailability] = useState("");
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [detailId, setDetailId] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 300);
    return () => clearTimeout(timer);
  }, [query]);
  const roster = !onChoose;
  const result = useDriverDirectory(token, debouncedQuery, vehicle, offset, query === debouncedQuery,
    revision + refreshKey, setOffset, roster, availability);
  const { data: drivers, total, loading, error, rosterTotal, availabilityCounts } = result;
  return <div className="driver-directory">
    <div className="directory-tools">
      <label className="form-field">Tìm tài xế
        <input type="search" placeholder="Tên hoặc biển số, có thể gõ không dấu" value={query} maxLength={100}
          onChange={event => { setQuery(event.target.value); setOffset(0); }} />
      </label>
      <label className="form-field">Loại xe
        <select value={vehicle} onChange={event => { setVehicle(event.target.value); setOffset(0); }}>
          <option value="">Tất cả loại xe</option>
          {["MOTORBIKE", "VAN", "TRUCK"].map(type => <option key={type} value={type}>{vehicleLabel(type)}</option>)}
        </select>
      </label>
      {roster && <label className="form-field">Trạng thái nhận đơn
        <select value={availability} onChange={event => { setAvailability(event.target.value); setOffset(0); }}>
          <option value="">Tất cả trạng thái</option>
          {Object.entries(availabilityLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>}
    </div>
    {rosterTotal !== undefined && availabilityCounts && <p className="directory-count">
      Tổng số tài xế {rosterTotal} · Sẵn sàng {availabilityCounts.AVAILABLE} · Đang bận {availabilityCounts.BUSY} · Không nhận phân công {availabilityCounts.OFFLINE}
    </p>}
    <p className="directory-count" role="status">{loading ? "Đang tìm tài xế…" : `${total.toLocaleString("vi-VN")} tài xế phù hợp`}</p>
    {error && <p className="error-message" role="alert">{error}<button type="button" className="text-button" onClick={() => setRevision(value => value + 1)}>Thử lại</button></p>}
    {!loading && !error && (drivers.length ? <ul className="directory-results" aria-label="Kết quả tài xế">
      {drivers.map(driver => <li key={driver.driverId}>
        {onChoose ? <button type="button" className="directory-driver" disabled={disabled}
          aria-label={`Chọn ${driver.fullName} · ${driver.licensePlate ?? "Chưa có biển số"}`}
          onClick={() => onChoose(driver)}>
          <Initials name={driver.fullName} /><span><strong>{driver.fullName}</strong><small>{driver.licensePlate ?? "Chưa có biển số"} · {vehicleLabel(driver.vehicleType)}</small></span>
          {selectedId === driver.driverId ? <span className="directory-selected">Đang chọn</span> : <Icon name="arrow" />}
        </button> : <div className="directory-driver"><Initials name={driver.fullName} /><span>
          <strong>{driver.fullName}</strong><small>{driver.licensePlate ?? "Chưa có biển số"} · {vehicleLabel(driver.vehicleType)}</small>
          <small>Nhận đơn · {availabilityLabels[driver.availabilityStatus]}</small>
          <small>Vận đơn đang xử lý · {driver.activeAssignmentCount ?? 0}</small>
          {driver.latestAssignment && <small>{driver.latestAssignment.trackingCode} <StatusTag status={driver.latestAssignment.currentStatus} /></small>}
        </span></div>}
        <button type="button" className="text-button directory-detail-link" aria-label={`Xem chi tiết ${driver.fullName}`} onClick={() => setDetailId(driver.driverId)}>Xem chi tiết</button>
      </li>)}
    </ul> : <div className="empty-state"><p>Không có tài xế phù hợp.</p><button type="button" className="secondary-button" onClick={() => { setQuery(""); setVehicle(""); setAvailability(""); setOffset(0); }}>Xóa bộ lọc</button></div>)}
    {!loading && !error && total > DRIVER_PAGE_SIZE && <nav className="pagination" aria-label="Phân trang tài xế">
      <span>{offset + 1}–{Math.min(offset + DRIVER_PAGE_SIZE, total)} / {total.toLocaleString("vi-VN")}</span>
      <div className="pagination-actions">
        <button type="button" className="secondary-button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - DRIVER_PAGE_SIZE))}>Trước</button>
        <button type="button" className="secondary-button" disabled={offset + DRIVER_PAGE_SIZE >= total} onClick={() => setOffset(offset + DRIVER_PAGE_SIZE)}>Sau</button>
      </div>
    </nav>}
    {detailId && <DriverDetail driverId={detailId} token={token} onClose={() => setDetailId(null)} />}
  </div>;
}

export function DriverPicker({ id, drivers, value, onChange, disabled, shipmentCode, token, selectedLabel, active = true }: {
  id: string; drivers: AvailableDriver[]; value: string; token: string; selectedLabel?: string; active?: boolean;
  onChange: (value: string, label?: string) => void; disabled: boolean; shipmentCode: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = drivers.find(driver => driver.driverId === value);
  const displayLabel = value ? selectedLabel ?? (selected ? `${selected.fullName} · ${selected.licensePlate ?? "Chưa có biển số"}` : "Chọn lại tài xế") : "Tìm và chọn tài xế";
  useEffect(() => { if (!active) dialog.current?.close(); }, [active]);
  useEffect(() => {
    if (!open || !active) return;
    const opener = trigger.current;
    const modal = dialog.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    modal?.showModal();
    modal?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    return () => { modal?.close(); document.body.style.overflow = previousOverflow; opener?.focus(); };
  }, [open, active]);
  return <>
    <button id={id} ref={trigger} type="button" className="driver-picker-trigger secondary-button" disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <span>{displayLabel}</span><Icon name="search" />
    </button>
    {open && active && createPortal(<dialog ref={dialog} className="driver-picker-dialog" aria-labelledby={`${id}-heading`} aria-describedby={`${id}-context`}
      onClose={event => { if (event.target === event.currentTarget && !event.currentTarget.open) setOpen(false); }}
      onCancel={event => { if (event.target === event.currentTarget) { event.preventDefault(); setOpen(false); } }}>
      <header className="picker-heading"><div><h2 id={`${id}-heading`}>Chọn tài xế</h2><p id={`${id}-context`}>Vận đơn <strong>{shipmentCode}</strong></p></div>
        <button type="button" className="icon-button secondary-button" aria-label="Đóng chọn tài xế" onClick={() => setOpen(false)}><Icon name="close" /></button>
      </header>
      <DriverDirectory token={token} selectedId={value} onChoose={driver => { onChange(driver.driverId, `${driver.fullName} · ${driver.licensePlate ?? "Chưa có biển số"}`); setOpen(false); }} />
      {value && <footer className="picker-footer">
        <button type="button" className="text-button" onClick={() => { onChange(""); setOpen(false); }}>Bỏ chọn tài xế</button>
      </footer>}
    </dialog>, document.body)}
  </>;
}
