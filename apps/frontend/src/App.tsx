import DriverDashboard from "./DriverDashboard";
import "./DriverDashboard.css";
import DispatcherDashboard from "./DispatcherDashboard";
import "./DispatcherDashboard.css";
import { CreateShipmentForm } from "./CreateShipmentForm";
import { useCallback, useEffect, useRef, useState } from "react";
import "./App.css";
import { TrackingMap } from "./TrackingMap";
import { ShipmentHistory } from "./ShipmentHistory";
import { ShipmentDeliveryAssessment } from "./ShipmentDeliveryAssessment";
import type { Coordinates } from "./delivery-route";
import { statuses, statusLabels, type ShipmentStatus } from "./shipment-status";

type Shipment = {
  id: string;
  trackingCode: string;
  recipientName: string;
  recipientPhone: string;
  currentStatus: ShipmentStatus;
  driverId: string | null;
  customerId: string;
  pickup: { address: string; coordinates: Coordinates };
  dropoff: { address: string; coordinates: Coordinates };
  weightKg: number;
  version: number;
  createdAt: string;
  deliveredAt: string | null;
  promisedDeliveryAt: string | null;
  estimatedDeliveryAt: string | null;
  lateRisk: boolean;
  isOverdue: boolean;
};

type ShipmentPage = {
  data: Shipment[];
  total: number;
  limit: number;
  offset: number;
  role: string;
};

const PAGE_SIZE = 10;
function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString("vi-VN") : "—";
}

async function getApiError(response: Response): Promise<string> {
  const data = (await response.json().catch(() => ({}))) as {
    message?: string;
  };
  return data.message || `Yêu cầu thất bại (HTTP ${response.status})`;
}

function App() {

const [backendStatus, setBackendStatus] = useState<
  "checking" | "online" | "offline"
>("checking");
const [dispatchRefreshKey, setDispatchRefreshKey] = useState(0);
const [token, setToken] = useState("");
const sessionRef = useRef(0);
const [sessionVersion, setSessionVersion] = useState(0);
const currentSession = sessionVersion;
const [shipments, setShipments] = useState<Shipment[]>([]);
const [userRole, setUserRole] = useState<string | null>(null);
const [total, setTotal] = useState(0);
const [offset, setOffset] = useState(0);
const [statusFilter, setStatusFilter] = useState<"ALL" | ShipmentStatus>(
  "ALL",
);
const [detail, setDetail] = useState<Shipment | null>(null);
const [trackingVersion, setTrackingVersion] = useState(0);
const [loading, setLoading] = useState(false);
const [detailLoading, setDetailLoading] = useState(false);
const [hasLoaded, setHasLoaded] = useState(false);
const [error, setError] = useState("");

useEffect(() => {
  fetch("/api/v1/health")
    .then((response) => {
      if (!response.ok) throw new Error("Backend unavailable");
      return response.json();
    })
    .then((data: { status?: string }) => {
      setBackendStatus(data.status === "ok" ? "online" : "offline");
    })
    .catch(() => setBackendStatus("offline"));
}, []);


const loadShipments = useCallback(
  async (
    nextOffset = 0,
    nextStatus: "ALL" | ShipmentStatus = statusFilter,
  ) => {
    const requestToken = token.trim();

    if (!requestToken) {
      setError("Hãy nhập JWT thử nghiệm trước khi tải vận đơn.");
      return;
    }

    const requestSession = sessionRef.current;

    setLoading(true);
    setError("");
    setDetail(null);

    const params = new URLSearchParams({
      limit: String(PAGE_SIZE),
      offset: String(nextOffset),
    });

    if (nextStatus !== "ALL") {
      params.set("status", nextStatus);
    }

    try {
      const response = await fetch(`/api/v1/shipments?${params}`, {
        headers: { Authorization: `Bearer ${requestToken}` },
      });

      if (requestSession !== sessionRef.current) return;

      if (!response.ok) {
        throw new Error(await getApiError(response));
      }

      const page = (await response.json()) as ShipmentPage;

      if (requestSession !== sessionRef.current) return;

      setUserRole(page.role);
      setShipments(page.data);
      setTotal(page.total);
      setOffset(page.offset);
      setHasLoaded(true);
    } catch (caught) {
      if (requestSession !== sessionRef.current) return;

      setUserRole(null);
      setShipments([]);
      setTotal(0);
      setHasLoaded(false);
      setError(
        caught instanceof Error
          ? caught.message
          : "Không thể tải dữ liệu.",
      );
    } finally {
      if (requestSession === sessionRef.current) {
        setLoading(false);
      }
    }
  },
  [token, statusFilter],
);




useEffect(() => {
  if (!token.trim()) return;

  let cancelled = false;

  const run = async () => {
    await Promise.resolve();

    if (!cancelled) {
      await loadShipments(0);
    }
  };

  void run();

  return () => {
    cancelled = true;
  };
}, [token, loadShipments]);




useEffect(() => {
  if (!detail || trackingVersion <= detail.version) return;

  const controller = new AbortController();
  const id = detail.id;
  const requestToken = token.trim();
  const requestSession = sessionRef.current;

  async function refreshDetails() {
    try {
      const response = await fetch(`/api/v1/shipments/${id}`, {
        headers: { Authorization: `Bearer ${requestToken}` },
        signal: controller.signal,
      });

      if (
        controller.signal.aborted ||
        requestSession !== sessionRef.current
      ) {
        return;
      }

      if (!response.ok) return;

      const fresh = (await response.json()) as Shipment;

      if (
        controller.signal.aborted ||
        requestSession !== sessionRef.current
      ) {
        return;
      }

      setDetail((current) =>
        current?.id === id && fresh.version > current.version
          ? fresh
          : current,
      );

      setShipments((current) =>
        current.map((shipment) =>
          shipment.id === id && fresh.version > shipment.version
            ? fresh
            : shipment,
        ),
      );
    } catch {
      // Live tracking remains available if refreshing shipment details fails.
    }
  }

  void refreshDetails();

  return () => controller.abort();
}, [detail, token, trackingVersion]);



async function openDetails(id: string) {
  const requestToken = token.trim();
  const requestSession = sessionRef.current;

  if (!requestToken) return;

  setDetailLoading(true);
  setDetail(null);
  setTrackingVersion(0);
  setError("");

  try {
    const response = await fetch(`/api/v1/shipments/${id}`, {
      headers: { Authorization: `Bearer ${requestToken}` },
    });

    if (requestSession !== sessionRef.current) return;

    if (!response.ok) {
      throw new Error(await getApiError(response));
    }

    const shipment = (await response.json()) as Shipment;

    if (requestSession !== sessionRef.current) return;

    setDetail(shipment);
  } catch (caught) {
    if (requestSession !== sessionRef.current) return;

    setError(
      caught instanceof Error
        ? caught.message
        : "Không thể xem chi tiết.",
    );
  } finally {
    if (requestSession === sessionRef.current) {
      setDetailLoading(false);
    }
  }
}


  const delivered = shipments.filter((s) => s.currentStatus === "DELIVERED").length;
  const inTransit = shipments.filter((s) =>
    ["ASSIGNED", "PICKED_UP", "IN_TRANSIT"].includes(s.currentStatus),
  ).length;
  const failed = shipments.filter((s) => s.currentStatus === "FAILED_DELIVERY").length;
  const nextPageAvailable = offset + PAGE_SIZE < total;

  return (
    <div className="app">
      <header className="header">
        <div className="header-content">
          <div className="brand">
            <span className="brand-icon">L</span>
            <div>
              <h1>Logistics &amp; Delivery</h1>
              <p>Shipment Management Platform</p>
            </div>
          </div>
          <span className="environment-badge">
            {backendStatus === "checking"
              ? "Đang kết nối..."
              : backendStatus === "online"
                ? "Backend Online"
                : "Backend Offline"}
          </span>
        </div>
      </header>

      <main className="main">
        <section className="page-heading">
          <p className="eyebrow">DASHBOARD</p>
          <h2>Quản lý vận đơn</h2>
          <p className="description">Theo dõi vận đơn từ Core Backend.</p>
        </section>

        <section className="auth-panel" aria-label="Xác thực thử nghiệm">
          <label htmlFor="test-jwt">JWT thử nghiệm</label>
          <div className="auth-controls">
            <input
              id="test-jwt"
              type="password"
              autoComplete="off"
              placeholder="Dán JWT của Customer hoặc Dispatcher"
              value={token}
             
onChange={(event) => {
  sessionRef.current += 1;
  setSessionVersion((current) => current + 1);

  setToken(event.target.value);
  setShipments([]);
  setUserRole(null);
  setDetail(null);
  setTrackingVersion(0);
  setHasLoaded(false);
  setTotal(0);
  setOffset(0);
  setStatusFilter("ALL");
  setLoading(false);
  setDetailLoading(false);
  setError("");
}}

            />
            <button type="button" onClick={() => void loadShipments(0)} disabled={loading}>
              {loading ? "Đang tải..." : "Tải vận đơn"}
            </button>
          </div>
          <p>Chỉ dùng token thử nghiệm ở môi trường phát triển; không nhập JWT_SECRET.</p>
        </section>
       {token.trim() &&
  (userRole === "CUSTOMER" || userRole === "DISPATCHER") && (
    <CreateShipmentForm
      key={`create-shipment:${token.trim()}:${currentSession}`}
      token={token}
      role={userRole}
      onCreated={() => {
        if (currentSession !== sessionRef.current) return;

        void loadShipments(0);

        if (userRole === "DISPATCHER") {
          setDispatchRefreshKey((current) => current + 1);
        }
      }}
    />
  )}
    
        <section className="summary-grid" aria-label="Thống kê vận đơn">
          <article className="summary-card">
            <p>Tổng vận đơn (theo bộ lọc)</p>
            <h3>{hasLoaded ? total : "--"}</h3>
          </article>
          <article className="summary-card">
            <p>Đang vận chuyển (trang này)</p>
            <h3>{hasLoaded ? inTransit : "--"}</h3>
          </article>
          <article className="summary-card">
            <p>Đã giao (trang này)</p>
            <h3>{hasLoaded ? delivered : "--"}</h3>
          </article>
          <article className="summary-card">
            <p>Giao thất bại (trang này)</p>
            <h3>{hasLoaded ? failed : "--"}</h3>
          </article>
        </section>

        <section className="shipment-panel">
          <div className="panel-heading panel-heading-flex">
            <div>
              <h3>Danh sách vận đơn</h3>
              <p>Dữ liệu thực từ PostgreSQL thông qua Core Backend</p>
            </div>
            <label className="filter-control">
              Trạng thái
              <select
                value={statusFilter}
                onChange={(event) => {
                  const next = event.target.value as "ALL" | ShipmentStatus;
                  setStatusFilter(next);
                  void loadShipments(0, next);
                }}
              >
                <option value="ALL">Tất cả</option>
                {statuses.map((status) => (
                  <option key={status} value={status}>
                    {statusLabels[status]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {error && <p className="error-message" role="alert">{error}</p>}
          <div className="table-container">
            <table>
              <thead>
                <tr>
                  <th>Mã vận đơn</th>
                  <th>Người nhận</th>
                  <th>Trạng thái</th>
                  <th>Tài xế</th>
                  <th>Ngày tạo</th>
                  <th>Chi tiết</th>
                </tr>
              </thead>
              <tbody>
                {shipments.map((shipment) => (
                  <tr key={shipment.id}>
                    <td>{shipment.trackingCode}</td>
                    <td>{shipment.recipientName}</td>
                    <td>
                      <span className={`status-tag status-${shipment.currentStatus.toLowerCase()}`}>
                        {statusLabels[shipment.currentStatus]}
                      </span>
                    </td>
                    <td>{shipment.driverId ? "Đã phân công" : "Chưa phân công"}</td>
                    <td>{formatDate(shipment.createdAt)}</td>
                    <td>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={detailLoading}
                        onClick={() => void openDetails(shipment.id)}
                      >
                        Xem
                      </button>
                    </td>
                  </tr>
                ))}
                {shipments.length === 0 && (
                  <tr>
                    <td colSpan={6} className="empty-state">
                      <strong>{loading ? "Đang tải dữ liệu..." : "Chưa có vận đơn để hiển thị"}</strong>
                      <p>{hasLoaded ? "Không có vận đơn phù hợp." : "Nhập JWT và chọn Tải vận đơn."}</p>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {hasLoaded && (
            <div className="pagination">
              <span>
                {total === 0 ? "0 vận đơn" : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} / ${total} vận đơn`}
              </span>
              <div className="pagination-actions">
                <button type="button" className="secondary-button" disabled={loading || offset === 0} onClick={() => void loadShipments(Math.max(0, offset - PAGE_SIZE))}>
                  Trước
                </button>
                <button type="button" className="secondary-button" disabled={loading || !nextPageAvailable} onClick={() => void loadShipments(offset + PAGE_SIZE)}>
                  Sau
                </button>
              </div>
            </div>
          )}
        </section>

        {detailLoading && <p className="detail-loading">Đang tải chi tiết...</p>}
        {detail && (
          <section className="shipment-panel detail-panel" aria-label="Chi tiết vận đơn">
            <div className="panel-heading panel-heading-flex">
              <div>
                <h3>Chi tiết vận đơn</h3>
                <p>{detail.trackingCode}</p>
              </div>
              <button type="button" className="secondary-button" onClick={() => setDetail(null)}>Đóng</button>
            </div>
            <dl className="detail-grid">
              <div><dt>Người nhận</dt><dd>{detail.recipientName}</dd></div>
              <div><dt>Số điện thoại</dt><dd>{detail.recipientPhone}</dd></div>
              <div><dt>Trạng thái</dt><dd>{statusLabels[detail.currentStatus]}</dd></div>
              <div><dt>Khối lượng</dt><dd>{detail.weightKg} kg</dd></div>
              <div><dt>Điểm lấy hàng</dt><dd>{detail.pickup.address}</dd></div>
              <div><dt>Điểm giao hàng</dt><dd>{detail.dropoff.address}</dd></div>
              <div><dt>Ngày tạo</dt><dd>{formatDate(detail.createdAt)}</dd></div>
              <div><dt>Ngày giao thành công</dt><dd>{formatDate(detail.deliveredAt)}</dd></div>
              <div><dt>Phiên bản</dt><dd>{detail.version}</dd></div>
            </dl>
            <ShipmentDeliveryAssessment
              promisedDeliveryAt={detail.promisedDeliveryAt}
              estimatedDeliveryAt={detail.estimatedDeliveryAt}
              lateRisk={detail.lateRisk}
              isOverdue={detail.isOverdue}
            />
            <ShipmentHistory
              key={`${detail.id}:${currentSession}:${token.trim()}`}
              shipmentId={detail.id}
              token={token}
            />
            <TrackingMap key={`${detail.id}:${currentSession}:${token.trim()}`} shipmentId={detail.id} token={token} destination={detail.dropoff} onVersionChange={setTrackingVersion} />
          </section>
        )}

<DriverDashboard key={`driver-dashboard:${token.trim()}:${currentSession}`} token={token} />

<DispatcherDashboard
  key={`dispatcher-dashboard:${token.trim()}:${currentSession}:${userRole ?? ""}`}
  token={token}
  role={userRole}
  onRefresh={() => {
    if (currentSession !== sessionRef.current) return;

    void loadShipments(0);
    setDispatchRefreshKey((current) => current + 1);
  }}
  refreshKey={dispatchRefreshKey}
/>
      </main>
    </div>
  );
}

export default App;
