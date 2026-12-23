import { useSessionFetch } from "./auth-session";

import { useCallback, useEffect, useRef, useState } from "react";
import { SearchForm } from "./SearchForm";
import { TrackingMap } from "./TrackingMap";
import type { Coordinates } from "./delivery-route";
import { statusLabels, type ShipmentStatus } from "./shipment-status";
import { ShipmentDeliveryAssessment } from "./ShipmentDeliveryAssessment";
import { GpsSimulatorControls } from "./GpsSimulatorControls";
import type { EtaMetadata } from "./eta-presentation";
import { isDeliveryConfirmation, type DeliveryConfirmation } from "./tracking-stream";
import type { ReplayState } from "./gps-simulation-replay";

type DriverShipment = EtaMetadata & {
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
  promisedDeliveryAt: string | null;
  estimatedDeliveryAt: string | null;
  lateRisk: boolean;
  isOverdue: boolean;
  deliveryConfirmation?: DeliveryConfirmation | null;
};

type ShipmentPage = {
  data: DriverShipment[];
  total: number;
  limit: number;
  offset: number;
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

function preferNewerShipmentVersions(
  current: DriverShipment[],
  incoming: DriverShipment[],
): DriverShipment[] {
  const currentById = new Map(current.map((shipment) => [shipment.id, shipment]));
  return incoming.map((shipment) => {
    const existing = currentById.get(shipment.id);
    return existing && existing.version > shipment.version ? existing : shipment;
  });
}

function deliveryEligible(point: DeliveryConfirmation | null | undefined, simulation: ReplayState | null | undefined) {
  if (!point || point.distanceMetres > 100 || simulation?.status === "running" || (simulation?.pending ?? 0) > 0) return false;
  const final = simulation?.lastGenerated;
  return !final || Date.parse(point.recordedAt) > Date.parse(final.recordedAt) ||
    (point.recordedAt === final.recordedAt && point.sequenceNumber >= final.sequenceNumber);
}

function confirmationFromSnapshot(snapshot: unknown, shipmentId: string, expectedVersion: number) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const data = snapshot as { shipmentId?: unknown; version?: unknown; deliveryConfirmation?: unknown };
  if (data.shipmentId !== shipmentId || !Number.isSafeInteger(data.version) || (data.version as number) < expectedVersion) return null;
  return isDeliveryConfirmation(data.deliveryConfirmation) ? data.deliveryConfirmation : null;
}

export default function DriverDashboard({ token }: Props) {
  const apiFetch = useSessionFetch();
  const simulationLock = useRef<AbortController | null>(null);
  const [terminalShipments, setTerminalShipments] = useState<Record<string, boolean>>({});
const [shipments, setShipments] = useState<DriverShipment[]>([]);
const [searchQuery, setSearchQuery] = useState("");
const [shipmentTotal, setShipmentTotal] = useState(0);
const [shipmentOffset, setShipmentOffset] = useState(0);

const SHIPMENT_LIMIT = 20;
const totalPages = Math.ceil(shipmentTotal / SHIPMENT_LIMIT);
const currentPage = Math.floor(shipmentOffset / SHIPMENT_LIMIT) + 1;
  const sessionRef = useRef(0);
  const fetchRequestRef = useRef(0);
  const sessionTokenRef = useRef(token.trim());
  const idempotencyKeysRef = useRef(new Map<string, string>());
  const [failedDeliveryShipmentId, setFailedDeliveryShipmentId] =
  useState<string | null>(null);
const [failedDeliveryReason, setFailedDeliveryReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [trackingVersions, setTrackingVersions] = useState<
    Record<string, number>
  >({});
  const [confirmation, setConfirmation] = useState<Record<string, DeliveryConfirmation | null>>({});
  const [simulations, setSimulations] = useState<Record<string, ReplayState | null>>({});
  const confirmationGenerationRef = useRef<Record<string, number>>({});
  const confirmationReadControllersRef = useRef(new Set<AbortController>());

  const invalidateDeliveryConfirmation = useCallback((shipmentId: string) => {
    confirmationGenerationRef.current[shipmentId] = (confirmationGenerationRef.current[shipmentId] ?? 0) + 1;
    setConfirmation(current => ({ ...current, [shipmentId]: null }));
  }, []);

  const refreshDeliveryConfirmation = useCallback(async (shipmentId: string, expectedVersion: number,
    requestToken: string, signal?: AbortSignal, requestSession = sessionRef.current) => {
    const generation = (confirmationGenerationRef.current[shipmentId] ?? 0) + 1;
    confirmationGenerationRef.current[shipmentId] = generation;
    const ownedController = signal ? undefined : new AbortController();
    const requestSignal = signal ?? ownedController?.signal;
    if (ownedController) confirmationReadControllersRef.current.add(ownedController);
    try {
      const response = await apiFetch(`/api/v1/shipments/${shipmentId}/tracking`, {
        headers: { Authorization: `Bearer ${requestToken}` }, ...(requestSignal ? { signal: requestSignal } : {}),
      });
      if (!response.ok) throw new Error("tracking unavailable");
      const snapshot: unknown = await response.json();
      if (requestSignal?.aborted || requestSession !== sessionRef.current || confirmationGenerationRef.current[shipmentId] !== generation) return;
      setConfirmation(current => ({ ...current, [shipmentId]: confirmationFromSnapshot(snapshot, shipmentId, expectedVersion) }));
    } catch {
      if (!requestSignal?.aborted && requestSession === sessionRef.current && confirmationGenerationRef.current[shipmentId] === generation) {
        setConfirmation(current => ({ ...current, [shipmentId]: null }));
      }
    } finally {
      if (ownedController) confirmationReadControllersRef.current.delete(ownedController);
    }
  }, [apiFetch]);

useEffect(() => {
  const nextToken = token.trim();
  if (sessionTokenRef.current === nextToken) return;

  sessionTokenRef.current = nextToken;
  sessionRef.current += 1;
  fetchRequestRef.current += 1;
  idempotencyKeysRef.current.clear();
  setShipments([]);
  setShipmentTotal(0);
  setShipmentOffset(0);
  setExpandedId(null);
  setUpdatingId(null);
  setFailedDeliveryShipmentId(null);
  setFailedDeliveryReason("");
  setTrackingVersions({});
  setTerminalShipments({});
  setConfirmation({}); setSimulations({});
  setError("");
  setMessage("");
}, [token]);


const fetchShipments = useCallback(async () => {
  const requestToken = token.trim();
  const requestSession = sessionRef.current;
  const requestId = ++fetchRequestRef.current;

 if (!requestToken) {
  setShipments([]);
  return false;
}

  setLoading(true);
  setError("");
let fetchSucceeded = false;
  try {
    const params = new URLSearchParams({
  limit: String(SHIPMENT_LIMIT),
  offset: String(shipmentOffset),
});

    if (searchQuery) params.set("q", searchQuery);
    const response = await apiFetch(`/api/v1/shipments?${params}`, {
      headers: {
        Authorization: `Bearer ${requestToken}`,
      },
    });

   if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) return;

    if (!response.ok) {
      if ([401, 403, 404].includes(response.status)) { setShipments([]); setShipmentTotal(0); setExpandedId(null); }
      throw new Error(await getApiError(response));
    }

    const page = (await response.json()) as ShipmentPage;

 if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) return;

setShipmentTotal(page.total ?? 0);

if (page.data.length === 0 && shipmentOffset > 0) {
  setShipmentOffset(
    Math.max(
      0,
      Math.floor((page.total - 1) / SHIPMENT_LIMIT) * SHIPMENT_LIMIT
    )
  );
} else {
  setShipments((current) => preferNewerShipmentVersions(current, page.data));
}  fetchSucceeded = true;
  } catch (caught) {

   if (
  requestSession !== sessionRef.current ||
  requestId !== fetchRequestRef.current
) return;

    setError(
      caught instanceof Error
        ? caught.message
        : "Không thể tải danh sách vận đơn.",
    );
} finally {
  if (
    requestSession === sessionRef.current &&
    requestId === fetchRequestRef.current
  ) {
    setLoading(false);
  }
}

return fetchSucceeded;
}, [apiFetch, token, shipmentOffset, searchQuery]);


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

useEffect(() => {
  const controller = new AbortController();
  const confirmationReadControllers = confirmationReadControllersRef.current;
  let cancelled = false;
  let refreshing = false;
  const requestToken = token.trim();
  const refresh = async () => {
    if (cancelled || controller.signal.aborted || refreshing || !requestToken) return;
    refreshing = true;
    const requestSession = sessionRef.current;
    try {
      for (const shipment of shipments.filter(item => item.currentStatus === "IN_TRANSIT" && item.driverId)) {
        if (cancelled || controller.signal.aborted) return;
        await refreshDeliveryConfirmation(shipment.id, shipment.version, requestToken, controller.signal, requestSession);
      }
    } finally {
      refreshing = false;
    }
  };
  void refresh();
  const timer = window.setInterval(() => { void refresh(); }, 3000);
  return () => {
    cancelled = true;
    controller.abort();
    for (const request of confirmationReadControllers) request.abort();
    confirmationReadControllers.clear();
    window.clearInterval(timer);
  };
}, [token, shipments, refreshDeliveryConfirmation]);

useEffect(() => {
  return () => {
    sessionRef.current += 1;
  };
}, []);





async function updateStatus(
  shipment: DriverShipment,
  newStatus: "PICKED_UP" | "IN_TRANSIT" | "DELIVERED" | "FAILED_DELIVERY",
  reason?: string,
) {
  const requestToken = token.trim();
  const requestSession = sessionRef.current;

  if (!requestToken) return;
  if (newStatus === "DELIVERED") {
    if (!deliveryEligible(confirmation[shipment.id], simulations[shipment.id])) return;
  }

  const confirmMessage: Record<string, string> = {
    PICKED_UP: "Xác nhận bạn đã lấy hàng?",
    IN_TRANSIT: "Xác nhận bắt đầu vận chuyển?",
    DELIVERED: "Xác nhận đơn hàng đã được giao thành công?",
    FAILED_DELIVERY: "Xác nhận giao hàng thất bại?",
  };

const trimmedReason = reason?.trim() ?? "";

if (newStatus === "FAILED_DELIVERY") {
  if (!trimmedReason) {
    setError("Vui lòng nhập lý do giao hàng thất bại.");
    return;
  }

  if (trimmedReason.length > 1000) {
    setError("Lý do giao hàng thất bại không được vượt quá 1000 ký tự.");
    return;
  }
}

  if (!window.confirm(confirmMessage[newStatus])) return;

  const requestPayload = {
    newStatus,
    expectedVersion: shipment.version,
    ...(newStatus === "FAILED_DELIVERY"
    ? { reason: trimmedReason }
      : {}),
  };

const idempotencyKeyId = JSON.stringify([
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
    const response = await apiFetch(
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
  const errorBody = await response.json().catch(() => ({})) as { code?: string };
  idempotencyKeysRef.current.delete(idempotencyKeyId);

  if (errorBody.code === "DELIVERY_LOCATION_NOT_ELIGIBLE") {
    invalidateDeliveryConfirmation(shipment.id);
    setError("Đang xác nhận vị trí. Vui lòng chờ cập nhật rồi thử lại.");
    void refreshDeliveryConfirmation(shipment.id, shipment.version, requestToken, undefined, requestSession);
    return;
  }

  const fetchSucceeded = await fetchShipments();

  if (requestSession !== sessionRef.current) return;

  if (fetchSucceeded) {
    setError(
      "Trạng thái vận đơn đã được cập nhật bởi thao tác khác. Danh sách đã được làm mới, vui lòng kiểm tra lại.",
    );
  } else {
    setError(
      "Trạng thái vận đơn đã được cập nhật bởi thao tác khác, nhưng không thể tải lại danh sách. Vui lòng thử tải lại.",
    );
  }

  return;
}

if (!response.ok) {
  if ([401, 403, 404].includes(response.status)) {
    fetchRequestRef.current += 1;
    setLoading(false);
    setShipments(current => current.filter(item => item.id !== shipment.id));
    setExpandedId(null);
  }
  if (response.status < 500) {
    idempotencyKeysRef.current.delete(idempotencyKeyId);
  }
  throw new Error(await getApiError(response));
}

const updatedShipment = (await response.json()) as Partial<DriverShipment>;
if (updatedShipment.id !== shipment.id || updatedShipment.currentStatus !== newStatus ||
  !Number.isSafeInteger(updatedShipment.version) || updatedShipment.version! <= shipment.version) {
  throw new Error("Invalid shipment status response.");
}

idempotencyKeysRef.current.delete(idempotencyKeyId);
setShipments((current) => current.map((existing) => {
  if (existing.id !== updatedShipment.id || existing.version > updatedShipment.version!) return existing;
  return {
    ...existing,
    ...updatedShipment,
    // Commands contain stored fields, not authoritative live ETA. Await the existing read refresh.
    estimatedDeliveryAt: null,
    etaSource: "unavailable",
    etaObservedAt: null,
    lateRisk: ["DELIVERED", "FAILED_DELIVERY"].includes(newStatus) ? false : existing.lateRisk,
    isOverdue: ["DELIVERED", "FAILED_DELIVERY"].includes(newStatus) ? false : existing.isOverdue,
  } as DriverShipment;
}));
setMessage(
      `Đã cập nhật trạng thái: ${statusLabels[newStatus]}`,
    );

    if (newStatus === "FAILED_DELIVERY") {
      setFailedDeliveryShipmentId(null);
      setFailedDeliveryReason("");
    }

  const fetchSucceeded = await fetchShipments();

if (requestSession !== sessionRef.current) return;

if (!fetchSucceeded) {
  setError(
    "Đã cập nhật trạng thái thành công nhưng không thể tải lại danh sách. Vui lòng thử tải lại."
  );
}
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

 if (!token.trim()) return null;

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
      <p className="scope-note">Thống kê công việc trên trang hiện tại</p>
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

        <SearchForm value={searchQuery} onSearch={query => { setSearchQuery(query); setShipmentOffset(0); }} />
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
        ) : shipments.length === 0 && !error ? (
          <div className="empty-state">
            <strong>{searchQuery ? "Không tìm thấy vận đơn phù hợp" : "Hiện chưa có đơn hàng đang thực hiện"}</strong>
            <p>{searchQuery ? "Thử tìm bằng mã vận đơn, tên hoặc số điện thoại khác." : "Các đơn được phân công sẽ xuất hiện tại đây."}</p>
          </div>
        ) : (
          <div className="driver-shipment-list">
            {shipments.map((shipment) => {
              const nextStatuses = getNextStatuses(
                shipment.currentStatus,
              );

              const isExpanded = expandedId === shipment.id;
              const isUpdating = updatingId === shipment.id;

              return (
                <article className="driver-shipment-card" key={shipment.id}>
                  <div className="driver-shipment-heading">
                    <div>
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

                  <ShipmentDeliveryAssessment
                    promisedDeliveryAt={shipment.promisedDeliveryAt}
                    estimatedDeliveryAt={shipment.estimatedDeliveryAt}
                    etaSource={shipment.etaSource}
                    etaObservedAt={shipment.etaObservedAt}
                    currentStatus={shipment.currentStatus}
                    lateRisk={shipment.lateRisk}
                    isOverdue={shipment.isOverdue}
                  />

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
                        className={next.value === "FAILED_DELIVERY" ? "danger-button" : undefined}
                        disabled={isUpdating || updatingId !== null || (next.value === "DELIVERED" &&
                          !deliveryEligible(confirmation[shipment.id], simulations[shipment.id]))}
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

                  {shipment.currentStatus === "IN_TRANSIT" && shipment.driverId && !terminalShipments[shipment.id] && (
                    <GpsSimulatorControls key={`${shipment.id}:${token}`} shipmentId={shipment.id} token={token}
                      enabled workspaceLock={simulationLock} onReplayState={state => setSimulations(current => ({ ...current, [shipment.id]: state }))} />
                  )}
                  {shipment.currentStatus === "IN_TRANSIT" && shipment.driverId && <p role="status">{!confirmation[shipment.id]
                    ? "Chưa có vị trí tài xế."
                    : confirmation[shipment.id]!.distanceMetres > 100 ? "Chưa đến điểm giao hàng."
                    : simulations[shipment.id]?.status === "running" ? "Đang di chuyển."
                    : (simulations[shipment.id]?.pending ?? 0) > 0 ? "Đang chờ đồng bộ vị trí."
                    : deliveryEligible(confirmation[shipment.id], simulations[shipment.id]) ? "Đã đến điểm giao hàng."
                    : "Đang xác nhận vị trí."}</p>}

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
        maxLength={1000}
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
                        key={shipment.id}
                        shipmentId={shipment.id}
                        token={token}
                        destination={shipment.dropoff}
                        onAccessLost={() => {
                          fetchRequestRef.current += 1;
                          setLoading(false);
                          setShipments(current => current.filter(item => item.id !== shipment.id));
                          setExpandedId(null);
                          setError("Bạn không còn quyền truy cập vận đơn này hoặc vận đơn không còn tồn tại. Hãy làm mới danh sách.");
                        }}
                        onVersionChange={(version, terminal) => {
                          handleTrackingVersion(shipment.id, version);
                          if (terminal) setTerminalShipments(current => current[shipment.id] ? current : { ...current, [shipment.id]: true });
                        }}
                        onEtaChange={() => { void fetchShipments(); }}
                        onGpsUpdate={() => invalidateDeliveryConfirmation(shipment.id)}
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
