import { useEffect, useRef, useState } from "react";
import { useSessionFetch } from "./auth-session";
import { ShipmentDeliveryAssessment } from "./ShipmentDeliveryAssessment";
import {
  useDispatchData,
  DISPATCH_LIMIT,
  type DispatchData,
  type DispatchShipment,
} from "./use-dispatch-data";
import { Icon, Journey, StatusTag } from "./ui";

type Props = {
  token: string;
  role: string | null;
  onRefresh: () => void;
  refreshKey: number;
  data?: DispatchData;
  focusShipmentId?: string;
  active?: boolean;
};
export default function DispatcherDashboard({
  token,
  role,
  onRefresh,
  refreshKey,
  data,
  focusShipmentId,
  active = true,
}: Props) {
  const apiFetch = useSessionFetch();
  const local = useDispatchData(
    token,
    !data && (role === "DISPATCHER" || role === "ADMIN"),
    refreshKey,
  );
  const queue = data ?? local;
  const {
    shipments,
    drivers,
    shipmentTotal,
    shipmentOffset,
    setShipmentOffset,
    queueLoading,
    driversLoading,
    queueError,
    driversError,
    reload,
  } = queue;
  const [selectedDrivers, setSelectedDrivers] = useState<
    Record<string, string>
  >({});
  const [assigningId, setAssigningId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const assignmentRequests = useRef(
    new Map<string, { key: string; body: string }>(),
  );
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!active || !focusShipmentId || queueLoading || role !== "DISPATCHER")
      return;
    const select = document.getElementById(`driver-${focusShipmentId}`);
    select?.focus();
    select?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [active, focusShipmentId, queueLoading, role]);
  async function assign(shipment: DispatchShipment) {
    if (busy.current || role !== "DISPATCHER") return;
    const driverId = selectedDrivers[shipment.id];
    if (!driverId) {
      setError("Vui lòng chọn tài xế trước khi phân công.");
      return;
    }
    const id = JSON.stringify([shipment.id, driverId, shipment.version]);
    let pending = assignmentRequests.current.get(id);
    if (!pending) {
      pending = {
        key: crypto.randomUUID(),
        body: JSON.stringify({ driverId, expectedVersion: shipment.version }),
      };
      assignmentRequests.current.set(id, pending);
    }
    busy.current = true;
    setAssigningId(shipment.id);
    setError("");
    setSuccess("");
    try {
      const response = await apiFetch(
        `/api/v1/shipments/${shipment.id}/assignment`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token.trim()}`,
            "Content-Type": "application/json",
            "Idempotency-Key": pending.key,
          },
          body: pending.body,
        },
      );
      const result = await response.json().catch(() => ({}));
      if (!mounted.current) return;
      if (response.status === 409) {
        assignmentRequests.current.delete(id);
        reload();
        onRefresh();
        setError(
          "Vận đơn đã được cập nhật bởi thao tác khác. Danh sách đã được làm mới, vui lòng kiểm tra lại trước khi phân công.",
        );
        return;
      }
      if (!response.ok) {
        if (response.status < 500) assignmentRequests.current.delete(id);
        throw new Error(
          result.message || "Không thể phân công tài xế cho vận đơn.",
        );
      }
      assignmentRequests.current.delete(id);
      setSuccess(`Đã phân công tài xế cho vận đơn ${shipment.trackingCode}.`);
      setSelectedDrivers((current) => {
        const next = { ...current };
        delete next[shipment.id];
        return next;
      });
      reload();
      onRefresh();
    } catch (caught) {
      if (mounted.current)
        setError(
          caught instanceof Error ? caught.message : "Phân công thất bại.",
        );
    } finally {
      busy.current = false;
      if (mounted.current) setAssigningId(null);
    }
  }
  const totalPages = Math.ceil((shipmentTotal ?? 0) / DISPATCH_LIMIT);
  return (
    <section className="dispatcher-dashboard" aria-label="Điều phối vận đơn">
      <div className="page-heading page-heading-row">
        <div>
          <h2>Điều phối giao hàng</h2>
          <p>Phân công đúng tài xế, sẵn sàng cho hành trình tiếp theo.</p>
        </div>
        <button
          className="secondary-button"
          onClick={reload}
          disabled={queueLoading || driversLoading}
        >
          <Icon name="refresh" />
          Làm mới
        </button>
      </div>
      <div className="dispatch-totals">
        <span>
          <strong>{queueLoading ? "—" : (shipmentTotal ?? "—")}</strong> vận đơn
          chờ phân công
        </span>
        <span>
          <strong>
            {driversLoading || driversError ? "—" : drivers.length}
          </strong>{" "}
          tài xế khả dụng
        </span>
        {role === "ADMIN" && <span>Chế độ chỉ xem</span>}
      </div>
      {(error || queueError) && (
        <p className="error-message" role="alert">
          {error || queueError}
        </p>
      )}
      {driversError && (
        <p className="error-message" role="alert">
          {driversError}{" "}
          <button className="text-button" onClick={reload}>
            Thử lại
          </button>
        </p>
      )}
      {success && (
        <p className="success-message" role="status">
          {success}
        </p>
      )}
      {queueLoading ? (
        <div className="empty-state" role="status">
          Đang tải dữ liệu...
        </div>
      ) : !queueError && shipments.length === 0 ? (
        <div className="shipment-panel empty-state">
          <Icon name="check" />
          <h3>Đã xử lý hết hàng chờ</h3>
          <p>Hiện không có vận đơn nào đang chờ phân công.</p>
        </div>
      ) : (
        <div className="dispatcher-shipment-list">
          {shipments.map((shipment) => (
            <article
              key={shipment.id}
              className={`dispatcher-shipment-card ${focusShipmentId === shipment.id ? "highlight-card" : ""}`}
            >
              <div className="dispatcher-shipment-top">
                <strong>{shipment.trackingCode}</strong>
                <StatusTag status={shipment.currentStatus} />
              </div>
              <Journey
                pickup={shipment.pickup.address}
                dropoff={shipment.dropoff.address}
              />
              <div className="dispatch-recipient">
                <span>
                  {shipment.recipientName}
                  <small>{shipment.recipientPhone}</small>
                </span>
                <span>{shipment.weightKg} kg</span>
              </div>
              <ShipmentDeliveryAssessment {...shipment} />
              {role === "DISPATCHER" && (
                <div className="dispatcher-assignment">
                  <label htmlFor={`driver-${shipment.id}`}>Chọn tài xế</label>
                  <div>
                    <select
                      id={`driver-${shipment.id}`}
                      value={selectedDrivers[shipment.id] || ""}
                      onChange={(event) =>
                        setSelectedDrivers((current) => ({
                          ...current,
                          [shipment.id]: event.target.value,
                        }))
                      }
                      disabled={
                        driversLoading ||
                        drivers.length === 0 ||
                        assigningId === shipment.id
                      }
                    >
                      <option value="">Chọn tài xế khả dụng</option>
                      {drivers.map((driver) => (
                        <option key={driver.driverId} value={driver.driverId}>
                          {driver.fullName} -{" "}
                          {driver.vehicleType ?? "Chưa cập nhật loại xe"} (
                          {driver.licensePlate ?? "Chưa có biển số"})
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={() => void assign(shipment)}
                      disabled={
                        !selectedDrivers[shipment.id] ||
                        driversLoading ||
                        !drivers.length ||
                        assigningId !== null
                      }
                    >
                      {assigningId === shipment.id
                        ? "Đang phân công..."
                        : "Phân công"}
                    </button>
                  </div>
                </div>
              )}
              {!driversLoading && !driversError && !drivers.length && (
                <p className="route-note">
                  Hiện chưa có tài xế khả dụng. Có thể phân công khi tài xế
                  chuyển sang Sẵn sàng.
                </p>
              )}
            </article>
          ))}
        </div>
      )}
      {totalPages > 1 && (
        <nav className="pagination" aria-label="Phân trang điều phối">
          <button
            className="secondary-button"
            disabled={shipmentOffset === 0 || queueLoading}
            onClick={() =>
              setShipmentOffset((value) => Math.max(0, value - DISPATCH_LIMIT))
            }
          >
            Trang trước
          </button>
          <span>
            Trang {Math.floor(shipmentOffset / DISPATCH_LIMIT) + 1} /{" "}
            {totalPages}
          </span>
          <button
            className="secondary-button"
            disabled={
              shipmentOffset + DISPATCH_LIMIT >= (shipmentTotal ?? 0) ||
              queueLoading
            }
            onClick={() => setShipmentOffset((value) => value + DISPATCH_LIMIT)}
          >
            Trang sau
          </button>
        </nav>
      )}
    </section>
  );
}
