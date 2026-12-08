
import { useCallback, useEffect, useRef, useState } from "react";
import { TrackingMap } from "./TrackingMap";
import type { Coordinates } from "./delivery-route";
import { statusLabels, type ShipmentStatus } from "./shipment-status";

type DriverShipment = {
  id: string;
  trackingCode: string;
  recipientName: string;
  recipientPhone: string;
  currentStatus: ShipmentStatus;
  driverId: string | null;
  pickup: {
    address: string;
    coordinates: Coordinates;
  };
  dropoff: {
    address: string;
    coordinates: Coordinates;
  };
  weightKg: number;
  version: number;
  createdAt: string;
  deliveredAt: string | null;
};

type ShipmentPage = {
  data: DriverShipment[];
  total: number;
  limit: number;
  offset: number;
role: string;
};

type Props = {
  token: string;
};

function getNextStatuses(status: ShipmentStatus): {
  value: "PICKED_UP" | "IN_TRANSIT" | "DELIVERED" | "FAILED_DELIVERY";
  label: string;
}[] {
  switch (status) {
    case "ASSIGNED":
      return [{ value: "PICKED_UP", label: "Đã lấy hàng" }];

    case "PICKED_UP":
      return [{ value: "IN_TRANSIT", label: "Bắt đầu vận chuyển" }];

    case "IN_TRANSIT":
      return [
        { value: "DELIVERED", label: "Đã giao hàng" },
        { value: "FAILED_DELIVERY", label: "Giao thất bại" },
      ];

    default:
      return [];
  }
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString("vi-VN") : "—";
}

async function getApiError(response: Response): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as {
    message?: string;
  };

  return data.message || `Yêu cầu thất bại (HTTP ${response.status})`;
}

export default function DriverDashboard({ token }: Props) {
const [shipments, setShipments] = useState<DriverShipment[]>([]);
const [shipmentTotal, setShipmentTotal] = useState(0);
const [shipmentOffset, setShipmentOffset] = useState(0);

const SHIPMENT_LIMIT = 20;
const totalPages = Math.ceil(shipmentTotal / SHIPMENT_LIMIT);
const currentPage = Math.floor(shipmentOffset / SHIPMENT_LIMIT) + 1;
  const sessionRef = useRef(0);
  const idempotencyKeysRef = useRef(new Map<string, string>());
  const [failedDeliveryShipmentId, setFailedDeliveryShipmentId] =
  useState<string | null>(null);
const [failedDeliveryReason, setFailedDeliveryReason] = useState("");
const [isDriver, setIsDriver] = useState(false);
  const [loading, setLoading] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [trackingVersions, setTrackingVersions] = useState<
    Record<string, number>
  >({});


const fetchShipments = useCallback(async () => {
  const requestToken = token.trim();
  const requestSession = sessionRef.current;

  if (!requestToken) {
    setShipments([]);
    setIsDriver(false);
    return;
  }

  setLoading(true);
  setError("");

  try {
    const params = new URLSearchParams({
  limit: String(SHIPMENT_LIMIT),
  offset: String(shipmentOffset),
});

    const response = await fetch(`/api/v1/shipments?${params}`, {
      headers: {
        Authorization: `Bearer ${requestToken}`,
      },
    });

    if (requestSession !== sessionRef.current) return;

    if (!response.ok) {
      throw new Error(await getApiError(response));
    }

    const page = (await response.json()) as ShipmentPage;

    if (requestSession !== sessionRef.current) return;

    if (page.role !== "DRIVER") {
      setShipments([]);
      setIsDriver(false);
      return;
    }

  setIsDriver(true);
setShipmentTotal(page.total ?? 0);

if (page.data.length === 0 && shipmentOffset > 0) {
  setShipmentOffset(
    Math.max(
      0,
      Math.floor((page.total - 1) / SHIPMENT_LIMIT) * SHIPMENT_LIMIT
    )
  );
} else {
  setShipments(page.data);
}
  } catch (caught) {
    if (requestSession !== sessionRef.current) return;

    setShipments([]);
    setError(
      caught instanceof Error
        ? caught.message
        : "Không thể tải danh sách vận đơn.",
    );
  } finally {
    if (requestSession === sessionRef.current) {
      setLoading(false);
    }
  }
}, [token, shipmentOffset]);



useEffect(() => {
  sessionRef.current += 1;
  let cancelled = false;

  const run = async () => {
    await Promise.resolve();

    if (!cancelled) {
      await fetchShipments();
    }
  };

  void run();

  return () => {
    cancelled = true;
  };
}, [fetchShipments]);


  


async function updateStatus(
  shipment: DriverShipment,
  newStatus: "PICKED_UP" | "IN_TRANSIT" | "DELIVERED" | "FAILED_DELIVERY",
  reason?: string,
) {
  const requestToken = token.trim();
  const requestSession = sessionRef.current;

  if (!requestToken) return;

  const confirmMessage: Record<string, string> = {
    PICKED_UP: "Xác nhận bạn đã lấy hàng?",
    IN_TRANSIT: "Xác nhận bắt đầu vận chuyển?",
    DELIVERED: "Xác nhận đơn hàng đã được giao thành công?",
    FAILED_DELIVERY: "Xác nhận giao hàng thất bại?",
  };

  if (newStatus === "FAILED_DELIVERY" && !reason?.trim()) {
    setError("Vui lòng nhập lý do giao hàng thất bại.");
    return;
  }

  if (!window.confirm(confirmMessage[newStatus])) return;

  const requestPayload = {
    newStatus,
    expectedVersion: shipment.version,
    ...(newStatus === "FAILED_DELIVERY"
      ? { reason: reason!.trim() }
      : {}),
  };

  const idempotencyKeyId = JSON.stringify([
    requestSession,
    shipment.id,
    requestPayload.newStatus,
    requestPayload.expectedVersion,
    "reason" in requestPayload ? requestPayload.reason : "",
  ]);

  let idempotencyKey = idempotencyKeysRef.current.get(idempotencyKeyId);

  if (!idempotencyKey) {
    idempotencyKey = crypto.randomUUID();
    idempotencyKeysRef.current.set(idempotencyKeyId, idempotencyKey);
  }

  setUpdatingId(shipment.id);
  setError("");
  setMessage("");

  try {
    const response = await fetch(
      `/api/v1/shipments/${shipment.id}/status`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${requestToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(requestPayload),
      },
    );

    if (requestSession !== sessionRef.current) return;

    if (response.status === 409) {
  idempotencyKeysRef.current.delete(idempotencyKeyId);

  await fetchShipments();

  setError(
    "Trạng thái vận đơn đã được cập nhật bởi thao tác khác. Danh sách đã được làm mới, vui lòng kiểm tra lại."
  );

  return;
}

if (!response.ok) {
  throw new Error(await getApiError(response));
}

    idempotencyKeysRef.current.delete(idempotencyKeyId);

    setMessage(
      `Đã cập nhật trạng thái: ${statusLabels[newStatus]}`,
    );

    if (newStatus === "FAILED_DELIVERY") {
      setFailedDeliveryShipmentId(null);
      setFailedDeliveryReason("");
    }

    await fetchShipments();
  } catch (caught) {
    if (requestSession !== sessionRef.current) return;

    setError(
      caught instanceof Error
        ? caught.message
        : "Không thể cập nhật trạng thái.",
    );
  } finally {
    if (requestSession === sessionRef.current) {
      setUpdatingId(null);
    }
  }
}




  function handleTrackingVersion(shipmentId: string, version: number) {
    setTrackingVersions((current) => {
      if ((current[shipmentId] ?? 0) >= version) return current;

      return {
        ...current,
        [shipmentId]: version,
      };
    });
  }

 if (!token.trim() || !isDriver) return null;

  const activeShipments = shipments.filter((shipment) =>
    ["ASSIGNED", "PICKED_UP", "IN_TRANSIT"].includes(
      shipment.currentStatus,
    ),
  );

  const completedShipments = shipments.filter((shipment) =>
    ["DELIVERED", "FAILED_DELIVERY"].includes(
      shipment.currentStatus,
    ),
  );

  return (
    <section className="driver-dashboard">
      <div className="page-heading">
        <p className="eyebrow">DRIVER WORKSPACE</p>
        <h2>Khu vực tài xế</h2>
        <p className="description">
          Quản lý đơn hàng được phân công và cập nhật tiến trình giao hàng.
        </p>
      </div>

      <section className="summary-grid" aria-label="Thống kê công việc">
        <article className="summary-card">
          <p>Đơn đang thực hiện</p>
          <h3>{activeShipments.length}</h3>
        </article>

        <article className="summary-card">
          <p>Đã hoàn thành</p>
          <h3>
            {
              completedShipments.filter(
                (shipment) => shipment.currentStatus === "DELIVERED",
              ).length
            }
          </h3>
        </article>

        <article className="summary-card">
          <p>Giao thất bại</p>
          <h3>
            {
              completedShipments.filter(
                (shipment) =>
                  shipment.currentStatus === "FAILED_DELIVERY",
              ).length
            }
          </h3>
        </article>
      </section>

      <section className="shipment-panel">
        <div className="panel-heading panel-heading-flex">
          <div>
            <h3>Đơn hàng được phân công</h3>
            <p>Danh sách vận đơn thuộc tài xế đang đăng nhập</p>
          </div>

          <button
            type="button"
            className="secondary-button"
            onClick={() => void fetchShipments()}
            disabled={loading || updatingId !== null}
          >
            {loading ? "Đang tải..." : "Làm mới"}
          </button>
        </div>

        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}

        {message && (
          <p className="success-message" role="status">
            {message}
          </p>
        )}

        {loading && shipments.length === 0 ? (
          <p className="empty-state">Đang tải danh sách đơn hàng...</p>
        ) : activeShipments.length === 0 ? (
          <div className="empty-state">
            <strong>Hiện chưa có đơn hàng đang thực hiện</strong>
            <p>Các đơn được phân công sẽ xuất hiện tại đây.</p>
          </div>
        ) : (
          <div className="driver-shipment-list">
            {activeShipments.map((shipment) => {
              const nextStatuses = getNextStatuses(
                shipment.currentStatus,
              );

              const isExpanded = expandedId === shipment.id;
              const isUpdating = updatingId === shipment.id;

              return (
                <article className="driver-shipment-card" key={shipment.id}>
                  <div className="driver-shipment-heading">
                    <div>
                      <p className="eyebrow">MÃ VẬN ĐƠN</p>
                      <h3>{shipment.trackingCode}</h3>
                    </div>

                    <span
                      className={`status-tag status-${shipment.currentStatus.toLowerCase()}`}
                    >
                      {statusLabels[shipment.currentStatus]}
                    </span>
                  </div>

                  <div className="driver-shipment-info">
                    <div>
                      <span>Người nhận</span>
                      <strong>{shipment.recipientName}</strong>
                    </div>

                    <div>
                      <span>Số điện thoại</span>
                      <strong>{shipment.recipientPhone}</strong>
                    </div>

                    <div>
                      <span>Điểm lấy hàng</span>
                      <strong>{shipment.pickup.address}</strong>
                    </div>

                    <div>
                      <span>Điểm giao hàng</span>
                      <strong>{shipment.dropoff.address}</strong>
                    </div>

                    <div>
                      <span>Khối lượng</span>
                      <strong>{shipment.weightKg} kg</strong>
                    </div>

                    <div>
                      <span>Ngày tạo</span>
                      <strong>{formatDate(shipment.createdAt)}</strong>
                    </div>
                  </div>

                  <div className="driver-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() =>
                        setExpandedId(isExpanded ? null : shipment.id)
                      }
                    >
                      {isExpanded ? "Ẩn bản đồ" : "Xem bản đồ GPS"}
                    </button>

                    {nextStatuses.map((next) => (
                      <button
                        type="button"
                        key={next.value}
                        disabled={isUpdating || updatingId !== null}
                        onClick={() => {
  if (next.value === "FAILED_DELIVERY") {
    setFailedDeliveryShipmentId(shipment.id);
    setFailedDeliveryReason("");
    setError("");
    return;
  }

  void updateStatus(shipment, next.value);
}}
                      >
                        {isUpdating ? "Đang cập nhật..." : next.label}
                      </button>
                    ))}
                  </div>

{failedDeliveryShipmentId === shipment.id && (
  <div className="driver-failed-delivery-form">
    <label htmlFor={`failed-reason-${shipment.id}`}>
      Lý do giao hàng thất bại
    </label>

    <textarea
      id={`failed-reason-${shipment.id}`}
      value={failedDeliveryReason}
      onChange={(event) => setFailedDeliveryReason(event.target.value)}
      placeholder="Nhập lý do giao hàng thất bại..."
      rows={3}
    />

    <div className="driver-actions">
      <button
        type="button"
        disabled={!failedDeliveryReason.trim() || isUpdating}
        onClick={() => {
          void updateStatus(
            shipment,
            "FAILED_DELIVERY",
            failedDeliveryReason,
          );
        }}
      >
        Xác nhận giao thất bại
      </button>

      <button
        type="button"
        className="secondary-button"
        onClick={() => {
          setFailedDeliveryShipmentId(null);
          setFailedDeliveryReason("");
          setError("");
        }}
      >
        Hủy
      </button>
    </div>
  </div>
)}


                  {isExpanded && (
                    <div className="driver-tracking">
                      <TrackingMap
                        key={`${shipment.id}:${token}`}
                        shipmentId={shipment.id}
                        token={token}
                        destination={shipment.dropoff}
                        onVersionChange={(version) =>
                          handleTrackingVersion(shipment.id, version)
                        }
                      />
                    </div>
                  )}

                  {trackingVersions[shipment.id] !== undefined &&
                    trackingVersions[shipment.id] > shipment.version && (
                      <p className="tracking-stale">
                        Dữ liệu GPS ghi nhận phiên bản mới hơn. Hãy làm mới
                        danh sách trước khi cập nhật trạng thái.
                      </p>
                    )}
                </article>
              );
            })}
                 </div>
        )}

        {totalPages > 1 && (
          <div className="driver-pagination">
            <button
              type="button"
              className="secondary-button"
              disabled={shipmentOffset === 0 || loading || updatingId !== null}
              onClick={() =>
                setShipmentOffset((current) =>
                  Math.max(0, current - SHIPMENT_LIMIT)
                )
              }
            >
              Trang trước
            </button>

            <span>
              Trang {currentPage} / {totalPages}
            </span>

            <button
              type="button"
              className="secondary-button"
              disabled={
                shipmentOffset + SHIPMENT_LIMIT >= shipmentTotal ||
                loading ||
                updatingId !== null
              }
              onClick={() =>
                setShipmentOffset((current) => current + SHIPMENT_LIMIT)
              }
            >
              Trang sau
            </button>
          </div>
        )}
      </section>
    </section>
  );
}
