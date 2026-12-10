
import { useCallback, useEffect, useState } from "react";

type ShipmentStatus =
  | "CREATED"
  | "ASSIGNED"
  | "PICKED_UP"
  | "IN_TRANSIT"
  | "DELIVERED"
  | "FAILED_DELIVERY";

type DispatchShipment = {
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
};

type Driver = {
  driverId: string;
  fullName: string;
  phone: string | null;
  vehicleType: string;
  licensePlate: string;
  availabilityStatus: "AVAILABLE" | "BUSY" | "OFFLINE";
};

type ApiResponse<T> = {
  data: T;
  total?: number;
};

type Props = {
  token: string;
  onRefresh: () => void;
  refreshKey: number;
};

const API_BASE = "/api/v1";

export default function DispatcherDashboard({
  token,
  onRefresh,
  refreshKey,
}: Props) {
  const [shipments, setShipments] = useState<DispatchShipment[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [selectedDrivers, setSelectedDrivers] = useState<
    Record<string, string>
  >({});
  const [loading, setLoading] = useState(false);
  const [assigningId, setAssigningId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const fetchData = useCallback(async () => {
    if (!token.trim()) {
      setShipments([]);
      setDrivers([]);
      return;
    }

    setLoading(true);
    setError("");

    try {
      const headers = {
        Authorization: `Bearer ${token.trim()}`,
      };

      const [shipmentResponse, driverResponse] = await Promise.all([
        fetch(`${API_BASE}/shipments?limit=100&status=CREATED`, {
          headers,
        }),
        fetch(`${API_BASE}/drivers/available`, {
          headers,
        }),
      ]);

      const shipmentResult = await shipmentResponse.json();
      const driverResult = await driverResponse.json();

      if (!shipmentResponse.ok) {
        throw new Error(
          shipmentResult.message || "Không thể tải danh sách vận đơn."
        );
      }

      if (!driverResponse.ok) {
        throw new Error(
          driverResult.message || "Không thể tải danh sách tài xế."
        );
      }

      const shipmentData = shipmentResult as ApiResponse<
        DispatchShipment[]
      >;
      const driverData = driverResult as ApiResponse<Driver[]>;

      setShipments(Array.isArray(shipmentData.data) ? shipmentData.data : []);
      setDrivers(Array.isArray(driverData.data) ? driverData.data : []);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Đã xảy ra lỗi khi tải dữ liệu."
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
    const driverId = selectedDrivers[shipment.id];

    if (!driverId) {
      setError("Vui lòng chọn tài xế trước khi phân công.");
      return;
    }

    setAssigningId(shipment.id);
    setError("");
    setSuccess("");

    try {
      const response = await fetch(
        `${API_BASE}/shipments/${shipment.id}/assignment`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token.trim()}`,
            "Content-Type": "application/json",
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            driverId,
            expectedVersion: shipment.version,
          }),
        }
      );

      const result = await response.json();

      if (!response.ok) {
        throw new Error(
          result.message || "Không thể phân công tài xế cho vận đơn."
        );
      }

      setSuccess(
        `Đã phân công tài xế cho vận đơn ${shipment.trackingCode}.`
      );

      setSelectedDrivers((current) => {
        const next = { ...current };
        delete next[shipment.id];
        return next;
      });

      await fetchData();
      onRefresh();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Phân công thất bại."
      );
    } finally {
      setAssigningId(null);
    }
  };

if (error.toLowerCase().includes("insufficient permissions")) {
  return null;
}  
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
          <strong>{shipments.length}</strong>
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
          <span>{shipments.length} vận đơn</span>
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
                        {driver.fullName} - {driver.vehicleType} (
                        {driver.licensePlate})
                      </option>
                    ))}
                  </select>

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
      </div>
    </section>
  );
}
