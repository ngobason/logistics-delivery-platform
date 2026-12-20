import { useSessionFetch } from "./auth-session";
import { useCallback, useEffect, useRef, useState } from "react";
import { ShipmentDeliveryAssessment } from "./ShipmentDeliveryAssessment";
import type { EtaMetadata } from "./eta-presentation";

type ShipmentStatus =
  | "CREATED"
  | "ASSIGNED"
  | "PICKED_UP"
  | "IN_TRANSIT"
  | "DELIVERED"
  | "FAILED_DELIVERY";

type DispatchShipment = EtaMetadata & {
  id: string;
  trackingCode: string;
  recipientName: string;
  recipientPhone: string;
  pickup: {
    address: string;
  };
  dropoff: {
    address: string;
  };
  weightKg: number;
  currentStatus: ShipmentStatus;
  driverId: string | null;
  version: number;
  promisedDeliveryAt: string | null;
  estimatedDeliveryAt: string | null;
  lateRisk: boolean;
  isOverdue: boolean;
};

type Driver = {
  driverId: string;
  fullName: string;
  vehicleType: string | null;
  licensePlate: string | null;
  availabilityStatus: "AVAILABLE" | "BUSY" | "OFFLINE";
};

type ApiResponse<T> = {
  data: T;
  total: number;
  limit: number;
  offset: number;
};

type Props = {
  token: string;
   role: string | null;
  onRefresh: () => void;
  refreshKey: number;
};

const API_BASE = "/api/v1";

export default function DispatcherDashboard({
  token,
    role,
  onRefresh,
  refreshKey,
}: Props) {
  const apiFetch = useSessionFetch();
const [shipments, setShipments] = useState<DispatchShipment[]>([]);
const [drivers, setDrivers] = useState<Driver[]>([]);
const [shipmentTotal, setShipmentTotal] = useState(0);
const [shipmentOffset, setShipmentOffset] = useState(0);

const SHIPMENT_LIMIT = 20;
const totalPages = Math.ceil(shipmentTotal / SHIPMENT_LIMIT);
const currentPage = Math.floor(shipmentOffset / SHIPMENT_LIMIT) + 1;
  const [selectedDrivers, setSelectedDrivers] = useState<
    Record<string, string>
  >({});
  const [loading, setLoading] = useState(false);
  const [assigningId, setAssigningId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const assignmentRequestsRef = useRef(
  new Map<string, { key: string; body: string }>()
);

const sessionRef = useRef(0);
const fetchRequestRef = useRef(0);

useEffect(() => {
  return () => {
    sessionRef.current += 1;
  };
}, []);

const fetchData = useCallback(async (): Promise<boolean> => {
  const requestSession = sessionRef.current;
  const requestId = ++fetchRequestRef.current;

if (!token.trim()) {
  setShipments([]);
  setDrivers([]);
  setShipmentTotal(0);
  setLoading(false);
  return false;
}

  setLoading(true);
  setError("");

  try {
    const headers = {
      Authorization: `Bearer ${token.trim()}`,
    };

   const shipmentResponse = await apiFetch(
  `${API_BASE}/shipments?limit=${SHIPMENT_LIMIT}&offset=${shipmentOffset}&status=CREATED`,
  { headers },
);

const driverResponse = await apiFetch(
  `${API_BASE}/drivers/available?limit=100&offset=0`,
  { headers },
);
  if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) {
  return false;
}

const shipmentResult = await shipmentResponse.json();
  if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) {
  return false;
}
const firstDriverResult = await driverResponse.json();

if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) {
  return false;
}

if (!driverResponse.ok) {
  throw new Error(
    firstDriverResult.message || "Không thể tải danh sách tài xế.",
  );
}

const firstDriverData =
  firstDriverResult as ApiResponse<Driver[]>;

const allDrivers = Array.isArray(firstDriverData.data)
  ? [...firstDriverData.data]
  : [];

const driverLimit =
  Number.isInteger(firstDriverData.limit) &&
  firstDriverData.limit > 0 &&
  firstDriverData.limit <= 100
    ? firstDriverData.limit
    : 100;

const driverTotal =
  Number.isFinite(firstDriverData.total) && firstDriverData.total > 0
    ? firstDriverData.total
    : 0;

for (
  let offset = driverLimit;
offset < driverTotal;
  offset += driverLimit
) {
  const response = await apiFetch(
  `${API_BASE}/drivers/available?limit=${driverLimit}&offset=${offset}`,
    { headers },
  );

  if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) {
  return false;
}

  const result = await response.json();

  if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) {
  return false;
}

  if (!response.ok) {
    throw new Error(
      result.message || "Không thể tải danh sách tài xế.",
    );
  }

  const pageData = result as ApiResponse<Driver[]>;

  if (Array.isArray(pageData.data)) {
    allDrivers.push(...pageData.data);
  }
}
    if (!shipmentResponse.ok) {
      throw new Error(
        shipmentResult.message || "Không thể tải danh sách vận đơn.",
      );
    }

    const shipmentData = shipmentResult as ApiResponse<DispatchShipment[]>;

    const shipmentRows = Array.isArray(shipmentData.data)
      ? shipmentData.data
      : [];
    const total = shipmentData.total ?? 0;

    setShipmentTotal(total);

    if (shipmentRows.length === 0 && shipmentOffset > 0) {
      setShipmentOffset(
        Math.max(
          0,
          Math.floor((total - 1) / SHIPMENT_LIMIT) * SHIPMENT_LIMIT,
        ),
      );
    } else {
      setShipments(shipmentRows);
    }

  setDrivers(allDrivers);
  return true;
  } catch (err) {
    if (
      requestSession !== sessionRef.current ||
      requestId !== fetchRequestRef.current
    ) {
      return false;
    }

    setError(
      err instanceof Error
        ? err.message
        : "Đã xảy ra lỗi khi tải dữ liệu.",
    );
    return false;
  } finally {
  if (
    requestSession === sessionRef.current &&
    requestId === fetchRequestRef.current
  ) {
    setLoading(false);
  }
}
}, [apiFetch, token, shipmentOffset]);

 useEffect(() => {
  let cancelled = false;

  const run = async () => {
    await Promise.resolve();

    if (!cancelled) {
      await fetchData();
    }
  };

  void run();

  return () => {
    cancelled = true;
  };
}, [fetchData, refreshKey]);

  const handleDriverChange = (
    shipmentId: string,
    driverId: string
  ) => {
    setSelectedDrivers((current) => ({
      ...current,
      [shipmentId]: driverId,
    }));
  };


const handleAssign = async (shipment: DispatchShipment) => {
  const requestSession = sessionRef.current;
  const driverId = selectedDrivers[shipment.id];

  if (!driverId) {
    setError("Vui lòng chọn tài xế trước khi phân công.");
    return;
  }

  const requestId = JSON.stringify([
    shipment.id,
    driverId,
    shipment.version,
  ]);

  let pendingRequest = assignmentRequestsRef.current.get(requestId);

  if (!pendingRequest) {
    pendingRequest = {
      key: crypto.randomUUID(),
      body: JSON.stringify({
        driverId,
        expectedVersion: shipment.version,
      }),
    };

    assignmentRequestsRef.current.set(requestId, pendingRequest);
  }

  setAssigningId(shipment.id);
  setError("");
  setSuccess("");

  try {
    const response = await apiFetch(
      `${API_BASE}/shipments/${shipment.id}/assignment`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          "Content-Type": "application/json",
          "Idempotency-Key": pendingRequest.key,
        },
        body: pendingRequest.body,
      }
    );
    if (requestSession !== sessionRef.current) return;

    const result = await response.json().catch(() => ({})) as {
      message?: string;
    };
if (requestSession !== sessionRef.current) return;
if (response.status === 409) {
assignmentRequestsRef.current.delete(requestId);

const refreshed = await fetchData();

if (requestSession !== sessionRef.current) return;

if (!refreshed) {
  setError(
    "Vận đơn đã thay đổi bởi thao tác khác, nhưng không thể tải lại danh sách. Vui lòng thử tải lại."
  );
  return;
}

onRefresh();

setError(
  "Vận đơn đã được cập nhật bởi thao tác khác. Danh sách đã được làm mới, vui lòng kiểm tra lại trước khi phân công."
);
  return;
}

    if (!response.ok) {
      if (response.status < 500) {
        assignmentRequestsRef.current.delete(requestId);
      }

      throw new Error(
        result.message || "Không thể phân công tài xế cho vận đơn."
      );
    }

    assignmentRequestsRef.current.delete(requestId);

    setSuccess(
      `Đã phân công tài xế cho vận đơn ${shipment.trackingCode}.`
    );

    setSelectedDrivers((current) => {
      const next = { ...current };
      delete next[shipment.id];
      return next;
    });

const refreshed = await fetchData();

if (requestSession !== sessionRef.current) return;

if (!refreshed) {
  setError(
    "Đã phân công tài xế nhưng không thể tải lại danh sách. Vui lòng thử tải lại."
  );
  return;
}

onRefresh();
  } catch (err) {
    if (requestSession !== sessionRef.current) return;

    setError(
      err instanceof Error ? err.message : "Phân công thất bại."
    );
  } finally {
    if (requestSession === sessionRef.current) {
      setAssigningId(null);
    }
  }
};


return (
    <section className="dispatcher-dashboard">
      <div className="dispatcher-header">
        <div>
          <h2>Dispatcher Dashboard</h2>
          <p>Quản lý và phân công tài xế cho các vận đơn mới.</p>
        </div>

        <button
          type="button"
          className="dispatcher-refresh"
          onClick={() => void fetchData()}
          disabled={loading}
        >
          {loading ? "Đang tải..." : "Làm mới"}
        </button>
      </div>

      <div className="dispatcher-summary">
        <article className="dispatcher-summary-card">
          <span>Vận đơn chờ phân công</span>
      <strong>{shipmentTotal}</strong>
        </article>

        <article className="dispatcher-summary-card">
          <span>Tài xế khả dụng</span>
          <strong>{drivers.length}</strong>
        </article>
      </div>

      {error && (
        <div className="dispatcher-message dispatcher-error">
          {error}
        </div>
      )}

      {success && (
        <div className="dispatcher-message dispatcher-success">
          {success}
        </div>
      )}

      <div className="dispatcher-section">
        <div className="dispatcher-section-heading">
          <h3>Vận đơn chờ điều phối</h3>
       <span>{shipmentTotal} vận đơn</span>
        </div>

        {loading ? (
          <p className="dispatcher-empty">Đang tải dữ liệu...</p>
        ) : shipments.length === 0 ? (
          <p className="dispatcher-empty">
            Hiện không có vận đơn nào đang chờ phân công.
          </p>
        ) : (
          <div className="dispatcher-shipment-list">
            {shipments.map((shipment) => (
              <article
                className="dispatcher-shipment-card"
                key={shipment.id}
              >
                <div className="dispatcher-shipment-top">
                  <div>
                    <strong>{shipment.trackingCode}</strong>
                    <span className="dispatcher-status">
                      Chờ phân công
                    </span>
                  </div>
                  <span className="dispatcher-weight">
                    {shipment.weightKg} kg
                  </span>
                </div>

                <div className="dispatcher-shipment-info">
                  <p>
                    <strong>Người nhận:</strong>{" "}
                    {shipment.recipientName}
                  </p>
                  <p>
                    <strong>Số điện thoại:</strong>{" "}
                    {shipment.recipientPhone}
                  </p>
                  <p>
                    <strong>Lấy hàng:</strong>{" "}
                    {shipment.pickup.address}
                  </p>
                  <p>
                    <strong>Giao hàng:</strong>{" "}
                    {shipment.dropoff.address}
                  </p>
                </div>

                <ShipmentDeliveryAssessment
                  promisedDeliveryAt={shipment.promisedDeliveryAt}
                  estimatedDeliveryAt={shipment.estimatedDeliveryAt}
                  etaSource={shipment.etaSource}
                  etaObservedAt={shipment.etaObservedAt}
                  currentStatus={shipment.currentStatus}
                  lateRisk={shipment.lateRisk}
                  isOverdue={shipment.isOverdue}
                />

                <div className="dispatcher-assignment">
                  <label htmlFor={`driver-${shipment.id}`}>
                    Chọn tài xế
                  </label>

                  <select
                    id={`driver-${shipment.id}`}
                    value={selectedDrivers[shipment.id] || ""}
                    onChange={(event) =>
                      handleDriverChange(
                        shipment.id,
                        event.target.value
                      )
                    }
                    disabled={drivers.length === 0 || assigningId === shipment.id}
                  >
                    <option value="">-- Chọn tài xế khả dụng --</option>
                    {drivers.map((driver) => (
                      <option
                        key={driver.driverId}
                        value={driver.driverId}
                      >
                        {driver.fullName} - {driver.vehicleType ?? "Chưa cập nhật loại xe"} (
{driver.licensePlate ?? "Chưa có biển số"})
                      </option>
                    ))}
                  </select>

                                    {role === "DISPATCHER" && (
                    <button
                      type="button"
                      onClick={() => void handleAssign(shipment)}
                      disabled={
                        !selectedDrivers[shipment.id] ||
                        drivers.length === 0 ||
                        assigningId !== null
                      }
                    >
                      {assigningId === shipment.id
                        ? "Đang phân công..."
                        : "Phân công"}
                    </button>
                  )}
                </div>

                {drivers.length === 0 && (
                  <p className="dispatcher-no-driver">
                    Hiện chưa có tài xế khả dụng. Bạn có thể phân công
                    khi có tài xế chuyển sang trạng thái AVAILABLE.
                  </p>
                )}
              </article>
            ))}
          </div>
        )}
                {totalPages > 1 && (
          <div className="dispatcher-pagination">
            <button
              type="button"
              disabled={shipmentOffset === 0 || loading}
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
              disabled={
                shipmentOffset + SHIPMENT_LIMIT >= shipmentTotal || loading
              }
              onClick={() =>
                setShipmentOffset((current) => current + SHIPMENT_LIMIT)
              }
            >
              Trang sau
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
