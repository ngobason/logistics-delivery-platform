
import { useCallback, useEffect, useState } from "react";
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
    if (!token.trim()) {
      setShipments([]);
      return;
    }

    setLoading(true);
    setError("");

    try {
      const params = new URLSearchParams({
        limit: "100",
        offset: "0",
      });

      const response = await fetch(`/api/v1/shipments?${params}`, {
        headers: {
          Authorization: `Bearer ${token.trim()}`,
        },
      });

      if (!response.ok) {
        throw new Error(await getApiError(response));
      }

      const page = (await response.json()) as ShipmentPage;

if (page.role !== "DRIVER") {
  setShipments([]);
  setIsDriver(false);
  return;
}

setIsDriver(true);
setShipments(page.data);
    } catch (caught) {
      setShipments([]);
      setError(
        caught instanceof Error
          ? caught.message
          : "Không thể tải danh sách vận đơn.",
      );
    } finally {
      setLoading(false);
    }
  }, [token]);

 useEffect(() => {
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
  ) {
    const confirmMessage: Record<string, string> = {
      PICKED_UP: "Xác nhận bạn đã lấy hàng?",
      IN_TRANSIT: "Xác nhận bắt đầu vận chuyển?",
      DELIVERED: "Xác nhận đơn hàng đã được giao thành công?",
      FAILED_DELIVERY: "Xác nhận giao hàng thất bại?",
    };

    if (!window.confirm(confirmMessage[newStatus])) return;

    setUpdatingId(shipment.id);
    setError("");
    setMessage("");

    try {
      const response = await fetch(
        `/api/v1/shipments/${shipment.id}/status`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token.trim()}`,
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            newStatus,
            expectedVersion: shipment.version,
            ...(newStatus === "FAILED_DELIVERY"
              ? { reason: "Không thể giao hàng cho người nhận" }
              : {}),
          }),
        },
      );

      if (!response.ok) {
        throw new Error(await getApiError(response));
      }

      setMessage(
        `Đã cập nhật trạng thái: ${statusLabels[newStatus]}`,
      );

      await fetchShipments();
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Không thể cập nhật trạng thái.",
      );
    } finally {
      setUpdatingId(null);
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
                        onClick={() =>
                          void updateStatus(shipment, next.value)
                        }
                      >
                        {isUpdating ? "Đang cập nhật..." : next.label}
                      </button>
                    ))}
                  </div>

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
      </section>
    </section>
  );
}
