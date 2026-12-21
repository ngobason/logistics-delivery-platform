import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DriverDashboard from "./DriverDashboard";
import "./DriverDashboard.css";
import DispatcherDashboard from "./DispatcherDashboard";
import "./DispatcherDashboard.css";
import { CreateShipmentForm } from "./CreateShipmentForm";
import { LoginForm } from "./LoginForm";
import {
  createSessionFetch,
  SessionFetch,
  useSessionFetch,
  type Session,
} from "./auth-session";
import { TrackingMap } from "./TrackingMap";
import { ShipmentHistory } from "./ShipmentHistory";
import { ShipmentDeliveryAssessment } from "./ShipmentDeliveryAssessment";
import { statuses, statusLabels, type ShipmentStatus } from "./shipment-status";
import { WorkspaceShell, type NavigationItem } from "./WorkspaceShell";
import { Icon, Initials, Journey, StatusTag } from "./ui";
import { formatDate } from "./ui-format";
import { useDispatchData } from "./use-dispatch-data";
import {
  getApiError,
  PAGE_SIZE,
  useShipmentPage,
  type Shipment,
} from "./shipment-data";
import { ShipmentTable } from "./ShipmentTable";
import "./App.css";
import { ShipmentStatusActions } from "./ShipmentStatusActions";
import { AccountPage } from "./AccountPage";

function defaultRoute(role: Session["user"]["role"]) {
  return role === "DRIVER"
    ? "/work"
    : role === "CUSTOMER"
      ? "/shipments"
      : "/overview";
}
function safeRoute(value: string, role: Session["user"]["role"]) {
  const path = value.split("?")[0];
  if (path === "/account") return "/account";
  const operations = role === "DISPATCHER" || role === "ADMIN";
  if (path === "/shipments" || /^\/shipments\/[\w-]+$/.test(path)) return value;
  if (path === "/create" && (role === "DISPATCHER" || role === "CUSTOMER"))
    return value;
  if (["/overview", "/dispatch", "/drivers"].includes(path) && operations)
    return value;
  if (path === "/work" && role === "DRIVER") return value;
  return defaultRoute(role);
}
function Workspace({
  session,
  onLogout,
}: {
  session: Session;
  onLogout: () => void;
}) {
  const apiFetch = useSessionFetch();
  const { accessToken: token, controller } = session;
  const [user, setUser] = useState(session.user);
  const operations = user.role === "DISPATCHER" || user.role === "ADMIN";
  const canCreate = user.role === "DISPATCHER" || user.role === "CUSTOMER";
  const [route, setRoute] = useState(() =>
    safeRoute(location.hash.slice(1), user.role),
  );
  const path = route.split("?")[0];
  const detailId = path.startsWith("/shipments/") ? path.slice(11) : null;
  const listRoute = useRef(path === "/shipments" ? route : "/shipments");
  const scrollPositions = useRef(new Map<string, number>());
  const routeRef = useRef(route);
  const [listQuery, setListQuery] = useState(() =>
    path === "/shipments" ? (route.split("?")[1] ?? "") : "",
  );
  const params = new URLSearchParams(listQuery);
  const rawStatus = params.get("status");
  const statusFilter = statuses.includes(rawStatus as ShipmentStatus)
    ? (rawStatus as ShipmentStatus)
    : "ALL";
  const rawOffset = Number(params.get("offset") ?? 0);
  const offset =
    Number.isSafeInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 2147483647
      ? rawOffset
      : 0;
  const [revision, setRevision] = useState(0);
  const [visited, setVisited] = useState(() => new Set([path]));
  const [driversPage, setDriversPage] = useState(0);
  const [draftDirty, setDraftDirty] = useState(false);
  useEffect(() => {
    if (!draftDirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draftDirty]);
  const [detail, setDetail] = useState<Shipment | null>(null);
  const [detailNotice, setDetailNotice] = useState<{ id: string; message: string } | null>(null);
  const [detailError, setDetailError] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [trackingVersion, setTrackingVersion] = useState(0);
  const [trackingEtaRevision, setTrackingEtaRevision] = useState(0);
  const [detailRevision, setDetailRevision] = useState(0);
  const queue = useDispatchData(token, operations);
  const visibleDriverPage = Math.min(
    driversPage,
    Math.max(0, Math.ceil(queue.drivers.length / 10) - 1),
  );
  const allQuery = `limit=${PAGE_SIZE}&offset=0`;
  const activeQuery = `limit=${PAGE_SIZE}&offset=${offset}${statusFilter === "ALL" ? "" : `&status=${statusFilter}`}`;
  const overview = useShipmentPage(allQuery, operations, revision);
  const filtered = useShipmentPage(
    activeQuery,
    (!operations || activeQuery !== allQuery) &&
      (path === "/shipments" || visited.has("/shipments")),
    revision,
  );
  const list = operations && activeQuery === allQuery ? overview : filtered;
  const refreshLists = () => setRevision((value) => value + 1);

  const acceptRoute = useCallback(
    (next: string) => {
      const allowed = safeRoute(next, user.role);
      if (allowed === routeRef.current) return allowed;
      if (
        routeRef.current.split("?")[0] === "/work" &&
        allowed.split("?")[0] === "/shipments"
      )
        setRevision((value) => value + 1);
      scrollPositions.current.set(routeRef.current, window.scrollY);
      routeRef.current = allowed;
      setRoute(allowed);
      const nextPath = allowed.split("?")[0];
      if (nextPath === "/shipments") {
        listRoute.current = allowed;
        setListQuery(allowed.split("?")[1] ?? "");
      }
      setVisited((current) => new Set(current).add(nextPath));
      return allowed;
    },
    [user.role],
  );
  const navigate = useCallback(
    (next: string) => {
      const allowed = acceptRoute(next);
      if (location.hash !== `#${allowed}`)
        history.pushState(null, "", `#${allowed}`);
    },
    [acceptRoute],
  );
  useEffect(() => {
    history.replaceState(
      null,
      "",
      `#${safeRoute(location.hash.slice(1), user.role)}`,
    );
    const change = () => {
      const allowed = acceptRoute(location.hash.slice(1));
      if (location.hash !== `#${allowed}`)
        history.replaceState(null, "", `#${allowed}`);
    };
    window.addEventListener("hashchange", change);
    window.addEventListener("popstate", change);
    return () => {
      window.removeEventListener("hashchange", change);
      window.removeEventListener("popstate", change);
    };
  }, [user.role, acceptRoute]);
  useEffect(() => {
    const frame = requestAnimationFrame(() =>
      window.scrollTo?.(0, scrollPositions.current.get(route) ?? 0),
    );
    return () => cancelAnimationFrame(frame);
  }, [route]);

  useEffect(() => {
    if (!detailId) return;
    const request = new AbortController();
    async function load() {
      await Promise.resolve();
      if (request.signal.aborted) return;
      setDetailLoading(true);
      setDetailError("");
      setDetail(null);
      setTrackingVersion(0);
      try {
        const response = await apiFetch(`/api/v1/shipments/${detailId}`, {
          signal: request.signal,
        });
        if (!response.ok) throw new Error(await getApiError(response));
        const shipment = (await response.json()) as Shipment;
        if (!request.signal.aborted) setDetail(shipment);
      } catch (error) {
        if (!request.signal.aborted)
          setDetailError(
            error instanceof Error ? error.message : "Không thể xem chi tiết.",
          );
      } finally {
        if (!request.signal.aborted) setDetailLoading(false);
      }
    }
    void load();
    return () => request.abort();
  }, [apiFetch, detailId, detailRevision]);
  useEffect(() => {
    if (!detailId || (!trackingVersion && !trackingEtaRevision)) return;
    const request = new AbortController();
    async function refresh() {
      try {
        const response = await apiFetch(`/api/v1/shipments/${detailId}`, {
          signal: request.signal,
        });
        if ([403, 404].includes(response.status)) {
          const message = await getApiError(response);
          if (!request.signal.aborted) { setDetail(null); setDetailError(message); }
          return;
        }
        if (!response.ok) return;
        const fresh = (await response.json()) as Shipment;
        if (!request.signal.aborted)
          setDetail((current) =>
            current?.id === fresh.id && fresh.version >= current.version
              ? fresh
              : current,
          );
      } catch {
        /* Tracking can continue when the detail refresh fails. */
      }
    }
    const timer = setTimeout(() => void refresh(), 0);
    return () => { clearTimeout(timer); request.abort(); };
  }, [apiFetch, detailId, trackingVersion, trackingEtaRevision]);

  const listLabel = user.role === "CUSTOMER" ? "Vận đơn của tôi" : "Vận đơn";
  const items: NavigationItem[] = [
    ...(operations
      ? [
          {
            label: "Tổng quan",
            icon: "overview",
            href: "/overview",
            group: "Điều hành",
            selected: path === "/overview",
          },
        ]
      : []),
    ...(user.role === "DRIVER"
      ? [
          {
            label: "Việc của tôi",
            icon: "overview",
            href: "/work",
            group: "Điều hành",
            selected: path === "/work",
          },
        ]
      : []),
    {
      label: listLabel,
      icon: "box",
      href: "/shipments",
      group: "Điều hành",
      selected:
        (path === "/shipments" || !!detailId) &&
        !["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"].includes(statusFilter),
    },
    ...(canCreate
      ? [
          {
            label: "Tạo vận đơn",
            icon: "plus",
            href: "/create",
            group: "Điều hành",
            selected: path === "/create",
          },
        ]
      : []),
    ...(operations
      ? [
          {
            label: "Điều phối",
            icon: "dispatch",
            href: "/dispatch",
            group: "Phân công",
            badge: queue.shipmentTotal,
            selected: path === "/dispatch",
          },
          {
            label: "Tài xế khả dụng",
            icon: "drivers",
            href: "/drivers",
            group: "Phân công",
            selected: path === "/drivers",
          },
        ]
      : []),
    ...(
      [
        ["IN_TRANSIT", "Đang vận chuyển", "truck"],
        ["DELIVERED", "Đã giao", "check"],
        ["FAILED_DELIVERY", "Giao thất bại", "failed"],
      ] as const
    ).map(([status, label, icon]) => ({
      label,
      icon,
      href: `/shipments?status=${status}`,
      group: "Theo dõi",
      selected:
        (path === "/shipments" || !!detailId) && statusFilter === status,
    })),
  ];
  const title = detailId
    ? listLabel
    : path === "/account"
      ? "Tài khoản của tôi"
      : path === "/shipments"
        ? listLabel
        : (items.find((item) => item.href.split("?")[0] === path)?.label ??
          listLabel);
  const openDetails = (id: string) => {
    setTrackingEtaRevision(0);
    navigate(`/shipments/${id}`);
  };
  const page = list.page;
  const data = page?.data ?? [];
  const loaded = !list.loading && !!page;
  const stats = [
    {
      label: "Tổng theo bộ lọc",
      value: page?.total,
      icon: "box",
      color: "blue",
    },
    {
      label: "Đang thực hiện",
      value: data.filter((s) =>
        ["ASSIGNED", "PICKED_UP", "IN_TRANSIT"].includes(s.currentStatus),
      ).length,
      icon: "truck",
      color: "purple",
      page: true,
    },
    {
      label: "Đã giao",
      value: data.filter((s) => s.currentStatus === "DELIVERED").length,
      icon: "check",
      color: "green",
      page: true,
    },
    {
      label: "Giao thất bại",
      value: data.filter((s) => s.currentStatus === "FAILED_DELIVERY").length,
      icon: "failed",
      color: "red",
      page: true,
    },
  ];
  const createButton = canCreate && (
    <button onClick={() => navigate("/create")}>
      <Icon name="plus" />
      Tạo vận đơn
    </button>
  );
  return (
    <WorkspaceShell
      user={user}
      items={items}
      title={title}
      detailCode={detailId ? (detail?.trackingCode ?? "Chi tiết") : undefined}
      onNavigate={navigate}
      onLogout={() => {
        if (
          !draftDirty ||
          window.confirm(
            "Vận đơn còn thay đổi chưa hoàn tất. Đăng xuất sẽ bỏ bản nháp trên thiết bị này. Bạn muốn tiếp tục?",
          )
        )
          onLogout();
      }}
    >
      {path === "/account" && <AccountPage onUpdated={setUser} />}
      {path === "/overview" && operations && (
        <>
          <div className="page-heading page-heading-row">
            <div>
              <h2>Tổng quan vận hành</h2>
              <p>Nắm bắt hàng chờ, tài xế và những hành trình mới nhất.</p>
            </div>
            {createButton}
          </div>
          <section className="overview-stats" aria-label="Tổng quan vận hành">
            <button
              className="metric-card"
              onClick={() => navigate("/shipments")}
            >
              <span className="metric-icon blue">
                <Icon name="box" />
              </span>
              <span>
                <small>Tổng vận đơn</small>{" "}
                <strong>
                  {overview.loading ? "—" : (overview.page?.total ?? "—")}
                </strong>
              </span>
              <Icon name="arrow" />
            </button>
            <button
              className="metric-card"
              onClick={() => navigate("/dispatch")}
            >
              <span className="metric-icon amber">
                <Icon name="dispatch" />
              </span>
              <span>
                <small>Chờ phân công</small>{" "}
                <strong>
                  {queue.queueLoading ? "—" : (queue.shipmentTotal ?? "—")}
                </strong>
              </span>
              <Icon name="arrow" />
            </button>
            <button
              className="metric-card"
              onClick={() => navigate("/drivers")}
            >
              <span className="metric-icon green">
                <Icon name="drivers" />
              </span>
              <span>
                <small>Tài xế khả dụng</small>{" "}
                <strong>
                  {queue.driversLoading || queue.driversError
                    ? "—"
                    : queue.drivers.length}
                </strong>
              </span>
              <Icon name="arrow" />
            </button>
          </section>
          <div className="overview-columns">
            <section className="shipment-panel">
              <div className="panel-heading panel-heading-flex">
                <h3>Chờ phân công</h3>
                <button
                  className="text-button"
                  onClick={() => navigate("/dispatch")}
                >
                  Điều phối
                  <Icon name="arrow" />
                </button>
              </div>
              {queue.queueError ? (
                <p className="error-message" role="alert">
                  {queue.queueError}
                  <button className="text-button" onClick={queue.reload}>
                    Thử lại
                  </button>
                </p>
              ) : queue.queueLoading ? (
                <p className="empty-state" role="status">
                  Đang tải hàng chờ…
                </p>
              ) : queue.shipments.length ? (
                <div className="queue-preview">
                  {queue.shipments.slice(0, 2).map((shipment) => (
                    <article key={shipment.id}>
                      <div className="preview-title">
                        <strong>{shipment.trackingCode}</strong>
                        <time>{formatDate(shipment.createdAt)}</time>
                      </div>
                      <div className="queue-preview-body">
                        <Journey
                          pickup={shipment.pickup.address}
                          dropoff={shipment.dropoff.address}
                        />
                        {user.role === "DISPATCHER" && (
                          <button
                            className="secondary-button"
                            onClick={() =>
                              navigate(`/dispatch?shipment=${shipment.id}`)
                            }
                          >
                            Phân công
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  <Icon name="check" />
                  <p>Không có vận đơn chờ phân công.</p>
                </div>
              )}
            </section>
            <section className="shipment-panel">
              <div className="panel-heading panel-heading-flex">
                <h3>Tài xế khả dụng</h3>
                <button
                  className="text-button"
                  onClick={() => navigate("/drivers")}
                >
                  Xem tất cả
                  <Icon name="arrow" />
                </button>
              </div>
              {queue.driversError ? (
                <p className="error-message" role="alert">
                  {queue.driversError}
                  <button className="text-button" onClick={queue.reload}>
                    Thử lại
                  </button>
                </p>
              ) : queue.driversLoading ? (
                <p className="empty-state" role="status">
                  Đang tải tài xế…
                </p>
              ) : queue.drivers.length ? (
                <div className="drivers-preview">
                  {queue.drivers.slice(0, 2).map((driver) => (
                    <article key={driver.driverId}>
                      <Initials name={driver.fullName} />
                      <div>
                        <strong>{driver.fullName}</strong>
                        <small>
                          {driver.licensePlate ?? "Chưa có biển số"}
                        </small>
                      </div>
                      <span className="status-tag status-delivered">
                        Sẵn sàng
                      </span>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  <Icon name="drivers" />
                  <p>Chưa có tài xế sẵn sàng.</p>
                </div>
              )}
              <p className="panel-footnote">
                Chỉ hiển thị tài xế hiện có thể nhận vận đơn.
              </p>
            </section>
          </div>
          <section className="shipment-panel">
            <div className="panel-heading panel-heading-flex">
              <h3>Vận đơn gần đây</h3>
              <button
                className="text-button"
                onClick={() => navigate("/shipments")}
              >
                Xem tất cả
                <Icon name="arrow" />
              </button>
            </div>
            {overview.error ? (
              <p className="error-message" role="alert">
                {overview.error}
                <button className="text-button" onClick={refreshLists}>
                  Thử lại
                </button>
              </p>
            ) : overview.loading ? (
              <p className="empty-state" role="status">
                Đang tải vận đơn…
              </p>
            ) : overview.page?.data.length ? (
              <ShipmentTable
                compact
                shipments={overview.page.data.slice(0, 4)}
                onOpen={openDetails}
              />
            ) : (
              <div className="empty-state">
                <Icon name="box" />
                <p>Chưa có vận đơn nào.</p>
              </div>
            )}
          </section>
        </>
      )}
      {path === "/shipments" && (
        <>
          <div className="page-heading page-heading-row">
            <div>
              <h2>{listLabel}</h2>
              <p>Theo dõi tiến độ và thông tin giao nhận ở một nơi.</p>
            </div>
            {createButton}
          </div>
          <section className="summary-grid" aria-label="Thống kê vận đơn">
            {stats.map((stat) => (
              <article className="summary-card" key={stat.label}>
                <span className={`metric-icon ${stat.color}`}>
                  <Icon name={stat.icon} />
                </span>
                <div>
                  <p>{stat.label}</p>
                  <strong>{loaded ? stat.value : "—"}</strong>
                  {stat.page && <small>Trang này</small>}
                </div>
              </article>
            ))}
          </section>
          <section className="shipment-panel">
            <div className="panel-heading panel-heading-flex">
              <h3>Danh sách vận đơn</h3>
              <div className="table-tools">
                <label className="filter-control">
                  Trạng thái
                  <select
                    value={statusFilter}
                    onChange={(event) =>
                      navigate(
                        `/shipments${event.target.value === "ALL" ? "" : `?status=${event.target.value}`}`,
                      )
                    }
                  >
                    <option value="ALL">Tất cả</option>
                    {statuses.map((status) => (
                      <option key={status} value={status}>
                        {statusLabels[status]}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  className="icon-button secondary-button"
                  aria-label="Tải vận đơn"
                  title="Tải vận đơn"
                  onClick={refreshLists}
                  disabled={list.loading}
                >
                  <Icon name="refresh" />
                </button>
              </div>
            </div>
            {list.error && (
              <p className="error-message" role="alert">
                {list.error}
                <button className="text-button" onClick={refreshLists}>
                  Thử lại
                </button>
              </p>
            )}
            {list.loading ? (
              <div className="empty-state" role="status">
                Đang tải dữ liệu...
              </div>
            ) : data.length ? (
              <ShipmentTable shipments={data} onOpen={openDetails} />
            ) : (
              !list.error && (
                <div className="empty-state">
                  <Icon name="box" />
                  <h3>Chưa có vận đơn để hiển thị</h3>
                  <p>Không có vận đơn phù hợp với bộ lọc hiện tại.</p>
                </div>
              )
            )}
            {loaded && (
              <nav className="pagination" aria-label="Phân trang vận đơn">
                <span>
                  {page.total === 0
                    ? "0 vận đơn"
                    : `${offset + 1}–${Math.min(offset + PAGE_SIZE, page.total)} / ${page.total} vận đơn`}
                </span>
                <div className="pagination-actions">
                  <button
                    className="secondary-button"
                    disabled={offset === 0}
                    onClick={() =>
                      navigate(
                        `/shipments?${statusFilter !== "ALL" ? `status=${statusFilter}&` : ""}offset=${Math.max(0, offset - PAGE_SIZE)}`,
                      )
                    }
                  >
                    Trước
                  </button>
                  <button
                    className="secondary-button"
                    disabled={offset + PAGE_SIZE >= page.total}
                    onClick={() =>
                      navigate(
                        `/shipments?${statusFilter !== "ALL" ? `status=${statusFilter}&` : ""}offset=${offset + PAGE_SIZE}`,
                      )
                    }
                  >
                    Sau
                  </button>
                </div>
              </nav>
            )}
          </section>
        </>
      )}
      {canCreate && visited.has("/create") && (
        <div hidden={path !== "/create"}>
          <CreateShipmentForm
            token={token}
            role={user.role as "CUSTOMER" | "DISPATCHER"}
            onDraftChange={setDraftDirty}
            onCancel={() => navigate(listRoute.current)}
            onCreated={() => {
              if (!controller.signal.aborted) {
                refreshLists();
                if (operations) queue.reload();
              }
            }}
          />
        </div>
      )}
      {operations && visited.has("/dispatch") && (
        <div hidden={path !== "/dispatch"}>
          <DispatcherDashboard
            token={token}
            role={user.role}
            data={queue}
            refreshKey={0}
            onRefresh={refreshLists}
            active={path === "/dispatch"}
            focusShipmentId={
              new URLSearchParams(route.split("?")[1]).get("shipment") ??
              undefined
            }
          />
        </div>
      )}
      {path === "/drivers" && operations && (
        <>
          <div className="page-heading page-heading-row">
            <div>
              <h2>Tài xế khả dụng</h2>
              <p>Danh sách tài xế sẵn sàng nhận vận đơn · Chỉ xem</p>
            </div>
            <button
              className="secondary-button"
              onClick={queue.reload}
              disabled={queue.driversLoading}
            >
              <Icon name="refresh" />
              Làm mới
            </button>
          </div>
          <section className="shipment-panel">
            {queue.driversError && (
              <p className="error-message" role="alert">
                {queue.driversError}
              </p>
            )}
            {queue.driversLoading ? (
              <p className="empty-state" role="status">
                Đang tải tài xế…
              </p>
            ) : !queue.drivers.length ? (
              <p className="empty-state">Chưa có tài xế sẵn sàng.</p>
            ) : (
              <div className="available-drivers">
                {queue.drivers
                  .slice(visibleDriverPage * 10, visibleDriverPage * 10 + 10)
                  .map((driver) => (
                    <article key={driver.driverId}>
                      <Initials name={driver.fullName} />
                      <div>
                        <strong>{driver.fullName}</strong>
                        <small>
                          {driver.licensePlate ?? "Chưa có biển số"} ·{" "}
                          {driver.vehicleType ?? "Chưa có loại xe"}
                        </small>
                      </div>
                      <span className="status-tag status-delivered">
                        Sẵn sàng
                      </span>
                    </article>
                  ))}
              </div>
            )}
            {queue.drivers.length > 10 && (
              <nav className="pagination" aria-label="Phân trang tài xế">
                <button
                  className="secondary-button"
                  disabled={!visibleDriverPage}
                  onClick={() => setDriversPage(visibleDriverPage - 1)}
                >
                  Trước
                </button>
                <span>
                  Trang {visibleDriverPage + 1} /{" "}
                  {Math.ceil(queue.drivers.length / 10)}
                </span>
                <button
                  className="secondary-button"
                  disabled={
                    (visibleDriverPage + 1) * 10 >= queue.drivers.length
                  }
                  onClick={() => setDriversPage(visibleDriverPage + 1)}
                >
                  Sau
                </button>
              </nav>
            )}
          </section>
        </>
      )}
      {path === "/work" && user.role === "DRIVER" && (
        <DriverDashboard token={token} />
      )}
      {detailId && (
        <>
          <button
            className="text-button back-button"
            onClick={() => navigate(listRoute.current)}
          >
            <Icon name="back" />
            Quay lại danh sách
          </button>
          {detailNotice?.id === detailId && <p className="session-notice" role="status">{detailNotice.message}</p>}
          {detailLoading && (
            <p className="empty-state" role="status">
              Đang tải chi tiết...
            </p>
          )}
          {detailError && (
            <p className="error-message" role="alert">
              {detailError}
              <button
                className="text-button"
                onClick={() => setDetailRevision((value) => value + 1)}
              >
                Thử lại
              </button>
            </p>
          )}
          {detail?.id === detailId && (
            <section aria-label="Chi tiết vận đơn">
              <div className="page-heading detail-heading">
                <div>
                  <p className="eyebrow">Chi tiết vận đơn</p>
                  <h2>{detail.trackingCode}</h2>
                </div>
                <StatusTag status={detail.currentStatus} />
              </div>
              <ShipmentDeliveryAssessment {...detail} />
              {user.role === "ADMIN" && <ShipmentStatusActions key={`${detail.id}:${detail.version}`} shipment={detail}
                onRefresh={(message) => { setDetailNotice({ id: detail.id, message }); setDetailRevision(value => value + 1); refreshLists(); queue.reload(); }}
                onAccessLost={() => { setDetail(null); setDetailError("Bạn không còn quyền truy cập vận đơn này hoặc vận đơn không còn tồn tại."); }} />}

              <div className="detail-columns">
                <div className="shipment-panel">
                  <div className="panel-heading">
                    <h3>Thông tin giao nhận</h3>
                  </div>
                  <dl className="detail-grid">
                    <div>
                      <dt>Người nhận</dt>
                      <dd>{detail.recipientName}</dd>
                    </div>
                    <div>
                      <dt>Số điện thoại</dt>
                      <dd>{detail.recipientPhone}</dd>
                    </div>
                    <div>
                      <dt>Khối lượng</dt>
                      <dd>{detail.weightKg} kg</dd>
                    </div>
                    <div>
                      <dt>Ngày tạo</dt>
                      <dd>{formatDate(detail.createdAt)}</dd>
                    </div>
                    <div>
                      <dt>Ngày giao thành công</dt>
                      <dd>{formatDate(detail.deliveredAt)}</dd>
                    </div>
                  </dl>
                  <div className="detail-journey">
                    <Journey
                      pickup={detail.pickup.address}
                      dropoff={detail.dropoff.address}
                    />
                  </div>
                  <ShipmentHistory
                    key={`history:${detail.id}`}
                    shipmentId={detail.id}
                    token={token}
                    onAccessLost={() => { setDetail(null); setDetailError("Bạn không còn quyền truy cập vận đơn này hoặc vận đơn không còn tồn tại."); }}
                  />
                </div>
                <div className="shipment-panel">
                  <TrackingMap
                    key={`tracking:${detail.id}`}
                    shipmentId={detail.id}
                    token={token}
                    destination={detail.dropoff}
                    onAccessLost={() => { setDetail(null); setDetailError("Bạn không còn quyền truy cập vận đơn này hoặc vận đơn không còn tồn tại."); }}
                    onVersionChange={setTrackingVersion}
                    onEtaChange={() =>
                      setTrackingEtaRevision((value) => value + 1)
                    }
                  />
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </WorkspaceShell>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState("");
  const endSession = useCallback((current: Session, message: string) => {
    if (current.controller.signal.aborted) return;
    current.controller.abort();
    setNotice(message);
    setSession((active) => (active === current ? null : active));
  }, []);
  const expire = useCallback(
    (current: Session) =>
      endSession(
        current,
        "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
      ),
    [endSession],
  );
  useEffect(() => {
    if (!session) return;
    let timer: ReturnType<typeof setTimeout>;
    function checkExpiration() {
      clearTimeout(timer);
      if (!session) return;
      const remaining = session.expiresAt - Date.now();
      if (remaining <= 0) expire(session);
      else timer = setTimeout(checkExpiration, remaining);
    }
    checkExpiration();
    document.addEventListener("visibilitychange", checkExpiration);
    window.addEventListener("focus", checkExpiration);
    window.addEventListener("pageshow", checkExpiration);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkExpiration);
      window.removeEventListener("focus", checkExpiration);
      window.removeEventListener("pageshow", checkExpiration);
      session.controller.abort();
    };
  }, [session, expire]);
  const apiFetch = useMemo(
    () => (session ? createSessionFetch(session, expire) : null),
    [session, expire],
  );
  return session && apiFetch ? (
    <SessionFetch.Provider value={apiFetch}>
      <Workspace
        key={session.accessToken}
        session={session}
        onLogout={() => {
          history.replaceState(null, "", location.pathname);
          endSession(session, "");
        }}
      />
    </SessionFetch.Provider>
  ) : (
    <LoginForm notice={notice} onLogin={setSession} />
  );
}
