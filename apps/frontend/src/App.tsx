import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DriverDashboard from "./DriverDashboard";
import "./DriverDashboard.css";
import DispatcherDashboard from "./DispatcherDashboard";
import "./DispatcherDashboard.css";
import { CreateShipmentForm } from "./CreateShipmentForm";
import { LoginForm } from "./LoginForm";
import {
  createSessionFetch,
  logoutBrowserSession,
  restoreSession,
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
import { SearchForm } from "./SearchForm";
import { AccountPage } from "./AccountPage";
import { DriverDetail } from "./DriverDetail";
import "./DriverPicker.css";

function defaultRoute(role: Session["user"]["role"]) {
  return role === "DRIVER"
    ? "/work"
    : role === "CUSTOMER"
      ? "/shipments"
      : "/overview";
}
function safeRoute(value: string, role: Session["user"]["role"]) {
  const path = value.split("?")[0];
  if (path === "/drivers" && (role === "DISPATCHER" || role === "ADMIN")) return "/dispatch?view=drivers";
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
  const [driverDetailId, setDriverDetailId] = useState<string | null>(null);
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
  const searchQuery = [...(params.get("q") ?? "")].slice(0, 100).join("");
  const listHref = (status = statusFilter, nextOffset = 0, query = searchQuery) => {
    const next = new URLSearchParams();
    if (status !== "ALL") next.set("status", status);
    if (query) next.set("q", query);
    if (nextOffset) next.set("offset", String(nextOffset));
    return `/shipments${next.size ? `?${next}` : ""}`;
  };
  const trackingList = ["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"].includes(statusFilter);
  const rawOffset = Number(params.get("offset") ?? 0);
  const offset =
    Number.isSafeInteger(rawOffset) && rawOffset >= 0 && rawOffset <= 2147483647
      ? rawOffset
      : 0;
  const [visited, setVisited] = useState(() => new Set([path]));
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
  const [{ detail, revision }, setShipmentView] = useState<{
    detail: Shipment | null;
    revision: number;
  }>({ detail: null, revision: 0 });
  const setDetail = useCallback((detail: Shipment | null) => {
    setShipmentView((current) => ({ ...current, detail }));
  }, []);
  const refreshLists = useCallback(() => {
    setShipmentView((current) => ({ ...current, revision: current.revision + 1 }));
  }, []);
  const [detailNotice, setDetailNotice] = useState<{ id: string; message: string } | null>(null);
  const [detailError, setDetailError] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [trackingTarget, setTrackingTarget] = useState<{ id: string; version: number; terminal: boolean } | null>(null);
  const [trackingEtaRevision, setTrackingEtaRevision] = useState(0);
  const [detailRevision, setDetailRevision] = useState(0);
  const [syncAttempt, setSyncAttempt] = useState(0);
  const [syncError, setSyncError] = useState<string | null>(null);
  const queue = useDispatchData(token, operations);
  const reloadQueue = queue.reload;
  const detailRequestRef = useRef<AbortController | null>(null);
  const detailRefreshRef = useRef<AbortController | null>(null);
  const loseDetailAccess = useCallback((message: string) => {
    detailRequestRef.current?.abort();
    detailRefreshRef.current?.abort();
    setTrackingTarget(null);
    setSyncError(null);
    setDetail(null);
    setDetailLoading(false);
    setDetailError(message);
    refreshLists();
    if (operations) reloadQueue();
  }, [setDetail, setTrackingTarget, setSyncError, setDetailError, setDetailLoading, refreshLists, operations, reloadQueue]);
  const allQuery = `limit=${PAGE_SIZE}&offset=0`;
  const activeQuery = `limit=${PAGE_SIZE}&offset=${offset}${statusFilter === "ALL" ? "" : `&status=${statusFilter}`}${searchQuery ? `&q=${encodeURIComponent(searchQuery)}` : ""}${user.role === "DISPATCHER" ? "&sort=latest-status-event" : ""}`;
  const overview = useShipmentPage(allQuery, operations, revision);
  const filtered = useShipmentPage(
    activeQuery,
    (!operations || activeQuery !== allQuery) &&
      (path === "/shipments" || visited.has("/shipments")),
    revision,
  );
  const list = operations && activeQuery === allQuery ? overview : filtered;

  const acceptRoute = useCallback(
    (next: string) => {
      const allowed = safeRoute(next, user.role);
      if (allowed === routeRef.current) return allowed;
      setDriverDetailId(null);
      if (
        routeRef.current.split("?")[0] === "/work" &&
        allowed.split("?")[0] === "/shipments"
      )
        refreshLists();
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
    [refreshLists, user.role],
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
    detailRequestRef.current = request;
    async function load() {
      await Promise.resolve();
      if (request.signal.aborted) return;
      setDetailLoading(true);
      setDetailError("");
      setDetail(null);
      setTrackingTarget(null);
      setSyncError(null);
      try {
        const response = await apiFetch(`/api/v1/shipments/${detailId}`, {
          signal: request.signal,
        });
        if ([403, 404].includes(response.status)) {
          const message = await getApiError(response);
          if (!request.signal.aborted) loseDetailAccess(message);
          return;
        }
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
  }, [apiFetch, detailId, detailRevision, setDetail, loseDetailAccess]);
  const etaRefresh = trackingTarget?.terminal ? 0 : trackingEtaRevision;
  useEffect(() => {
    if (!detailId || trackingTarget?.id !== detailId) return;
    const { version: targetVersion, terminal } = trackingTarget;
    const request = new AbortController();
    detailRefreshRef.current = request;
    const retryDelays = [500, 1500];
    let retries = 0;
    let timer: ReturnType<typeof setTimeout>;
    function retryTerminal() {
      if (!terminal || request.signal.aborted) return;
      const delay = retryDelays[retries++];
      if (delay === undefined) setSyncError(detailId);
      else timer = setTimeout(() => void refresh(), delay);
    }
    async function refresh() {
      const signal = terminal ? AbortSignal.any([request.signal, AbortSignal.timeout(5000)]) : request.signal;
      try {
        const response = await apiFetch(`/api/v1/shipments/${detailId}`, {
          signal,
        });
        if ([401, 403, 404].includes(response.status)) {
          const message = await getApiError(response);
          if (!request.signal.aborted) loseDetailAccess(message);
          return;
        }
        if (!response.ok) {
          if (response.status >= 500) retryTerminal();
          else if (terminal && !request.signal.aborted) setSyncError(detailId);
          return;
        }
        const fresh = (await response.json()) as Shipment;
        if (request.signal.aborted) return;
        if (fresh.id !== detailId || (terminal && !(fresh.version >= targetVersion))) {
          retryTerminal();
          return;
        }
        if (terminal) setSyncError(null);
        setShipmentView((current) => {
          const previous = current.detail;
          if (previous?.id !== fresh.id || !(fresh.version >= previous.version))
            return current;

          const hasEta = fresh.estimatedDeliveryAt != null;
          const hadEta = previous.estimatedDeliveryAt != null;
          // Rule ETA uses the evaluation time, so the same observation can yield a later arrival on each poll.
          const etaChanged = fresh.etaSource !== previous.etaSource || hasEta !== hadEta ||
            (hasEta && (fresh.etaObservedAt !== previous.etaObservedAt ||
              (fresh.etaSource !== "rule" && fresh.estimatedDeliveryAt !== previous.estimatedDeliveryAt)));
          const shouldRefreshList = fresh.version >= targetVersion && (
            fresh.version > previous.version || etaChanged
          );
          return {
            detail: fresh,
            revision: shouldRefreshList ? current.revision + 1 : current.revision,
          };
        });
      } catch {
        retryTerminal();
      }
    }
    timer = setTimeout(() => void refresh(), 0);
    return () => { clearTimeout(timer); request.abort(); };
  }, [apiFetch, detailId, trackingTarget, etaRefresh, syncAttempt, loseDetailAccess]);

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
            badge: queue.queueTotal,
            selected: path === "/dispatch",
          },

        ]
      : []),
    {
      label: "Theo dõi",
      icon: "truck",
      href: "/shipments?status=IN_TRANSIT",
      group: "Điều hành",
      selected: (path === "/shipments" || !!detailId) &&
        ["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"].includes(statusFilter),
    },
  ];
  const title = detailId
    ? listLabel
    : path === "/account"
      ? "Tài khoản của tôi"
      : path === "/shipments"
        ? trackingList ? "Theo dõi" : listLabel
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
          {createButton && <div className="page-actions">{createButton}</div>}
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
                  {queue.queueLoading ? "—" : (queue.queueTotal ?? "—")}
                </strong>
              </span>
              <Icon name="arrow" />
            </button>
            <button
              className="metric-card"
              onClick={() => navigate("/dispatch?view=drivers")}
            >
              <span className="metric-icon green">
                <Icon name="drivers" />
              </span>
              <span>
                <small>Tài xế khả dụng</small>{" "}
                <strong>
                  {queue.driversLoading || queue.driversError
                    ? "—"
                    : queue.driverTotal ?? "—"}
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
              ) : queue.previewShipments.length ? (
                <div className="queue-preview">
                  {queue.previewShipments.slice(0, 2).map((shipment) => (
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
                  onClick={() => navigate("/dispatch?view=drivers")}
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
                      <button type="button" className="text-button" onClick={() => setDriverDetailId(driver.driverId)} aria-label={`Xem chi tiết ${driver.fullName}`}>Xem chi tiết</button>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  <Icon name="drivers" />
                  <p>Chưa có tài xế sẵn sàng.</p>
                </div>
              )}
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
          {!trackingList && <section className="summary-grid" aria-label="Thống kê vận đơn">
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
          </section>}
          <section className="shipment-panel" aria-label="Danh sách vận đơn">
            {["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"].includes(statusFilter) && (
              <div className="tracking-toolbar">
              <div className="workspace-tabs" role="tablist" aria-label="Theo dõi vận đơn">
                {(["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"] as const).map(status => (
                  <button key={status} role="tab" aria-selected={statusFilter === status}
                    aria-controls="tracking-shipments" id={`tab-${status}`} tabIndex={statusFilter === status ? 0 : -1}
                    onClick={() => navigate(listHref(status))}
                    onKeyDown={event => {
                      const tabs = ["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"];
                      const index = tabs.indexOf(status);
                      const next = event.key === "ArrowRight" ? (index + 1) % 3 : event.key === "ArrowLeft" ? (index + 2) % 3 : event.key === "Home" ? 0 : event.key === "End" ? 2 : -1;
                      if (next < 0) return;
                      event.preventDefault(); navigate(listHref(tabs[next] as ShipmentStatus));
                      document.getElementById(`tab-${tabs[next]}`)?.focus();
                    }}>{statusLabels[status]}</button>
                ))}
              </div>
              <button className="icon-button secondary-button" aria-label="Tải vận đơn" title="Tải vận đơn" onClick={refreshLists} disabled={list.loading}><Icon name="refresh" /></button>
              </div>
            )}
            <div id="tracking-shipments" role={["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"].includes(statusFilter) ? "tabpanel" : undefined}
              aria-labelledby={["IN_TRANSIT", "DELIVERED", "FAILED_DELIVERY"].includes(statusFilter) ? `tab-${statusFilter}` : undefined}>
            {!trackingList && <div className="panel-heading panel-heading-flex shipment-list-toolbar">
              {!trackingList && createButton}
              <div className="table-tools">
                {!trackingList && <label className="filter-control">
                  Trạng thái
                  <select
                    value={statusFilter}
                    onChange={(event) =>
                      navigate(
                        listHref(event.target.value as ShipmentStatus | "ALL"),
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
                </label>}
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
            </div>}
            <SearchForm value={searchQuery} onSearch={query => navigate(listHref(statusFilter, 0, query))} />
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
                        listHref(statusFilter, Math.max(0, offset - PAGE_SIZE)),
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
                        listHref(statusFilter, offset + PAGE_SIZE),
                      )
                    }
                  >
                    Sau
                  </button>
                </div>
              </nav>
            )}
            </div>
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
            refreshKey={revision}
            onRefresh={refreshLists}
            active={path === "/dispatch"}
            tab={new URLSearchParams(route.split("?")[1]).get("view") === "drivers" ? "drivers" : "shipments"}
            onTabChange={tab => navigate(tab === "drivers" ? "/dispatch?view=drivers" : "/dispatch")}
            focusShipmentId={
              new URLSearchParams(route.split("?")[1]).get("shipment") ??
              undefined
            }
          />
        </div>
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
          {syncError && syncError === detailId && (
            <p className="error-message" role="alert">
              Chưa thể đồng bộ trạng thái kết thúc của vận đơn.
              <button className="text-button" type="button" onClick={() => {
                setSyncError(null);
                setSyncAttempt(value => value + 1);
              }}>Thử đồng bộ lại</button>
            </p>
          )}
          {detail?.id === detailId && (
            <section aria-label="Chi tiết vận đơn">
              <div className="page-heading detail-heading">
                <div>
                  <h2>{detail.trackingCode}</h2>
                </div>
                <StatusTag status={detail.currentStatus} />
              </div>
              <ShipmentDeliveryAssessment {...detail} />
              {user.role === "ADMIN" && <ShipmentStatusActions key={`${detail.id}:${detail.version}`} shipment={detail}
                onRefresh={(message) => { setDetailNotice({ id: detail.id, message }); setDetailRevision(value => value + 1); refreshLists(); queue.reload(); }}
                onAccessLost={() => loseDetailAccess("Bạn không còn quyền truy cập vận đơn này hoặc vận đơn không còn tồn tại.")} />}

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
                    shipmentVersion={detail.version}
                    token={token}
                    onAccessLost={() => loseDetailAccess("Bạn không còn quyền truy cập vận đơn này hoặc vận đơn không còn tồn tại.")}
                  />
                </div>
                <div className="shipment-panel">
                  <TrackingMap
                    key={`tracking:${detail.id}`}
                    shipmentId={detail.id}
                    token={token}
                    destination={detail.dropoff}
                    onAccessLost={() => loseDetailAccess("Bạn không còn quyền truy cập vận đơn này hoặc vận đơn không còn tồn tại.")}
                    onVersionChange={(version, terminal) => setTrackingTarget({ id: detail.id, version, terminal })}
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
      {driverDetailId && operations && path === "/overview" && <DriverDetail driverId={driverDetailId} token={token} onClose={() => setDriverDetailId(null)} />}
    </WorkspaceShell>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState("");
  const [restore, setRestore] = useState<"loading" | "failed" | "done">("loading");
  const [logout, setLogout] = useState<"idle" | "loading" | "failed">("idle");
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    async function load() {
      await Promise.resolve();
      if (request.signal.aborted) return;
      try {
        const restored = await restoreSession(AbortSignal.any([request.signal, AbortSignal.timeout(5000)]));
        if (!request.signal.aborted) {
          setSession(restored);
          setRestore("done");
        }
      } catch {
        if (!request.signal.aborted) setRestore("failed");
      }
    }
    void load();
    return () => request.abort();
  }, [restoreAttempt]);
  async function finishLogout() {
    setLogout("loading");
    try {
      await logoutBrowserSession();
      history.replaceState(null, "", location.pathname);
      setNotice("");
      setLogout("idle");
    } catch {
      setLogout("failed");
    }
  }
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
  if (restore !== "done" || logout !== "idle") {
    return <main className="auth-shell">
      {restore === "loading" || logout === "loading" ? (
        <p role="status">{logout === "loading" ? "Đang đăng xuất…" : "Đang khôi phục phiên đăng nhập…"}</p>
      ) : (
        <div role="alert">
          <p>{logout === "failed" ? "Chưa thể đăng xuất. Vui lòng thử lại." : "Chưa thể khôi phục phiên đăng nhập."}</p>
          <button type="button" onClick={() => {
            if (logout === "failed") void finishLogout();
            else { setRestore("loading"); setRestoreAttempt(value => value + 1); }
          }}>Thử lại</button>
        </div>
      )}
    </main>;
  }
  return session && apiFetch ? (
    <SessionFetch.Provider value={apiFetch}>
      <Workspace
        key={session.accessToken}
        session={session}
        onLogout={() => {
          endSession(session, "");
          void finishLogout();
        }}
      />
    </SessionFetch.Provider>
  ) : (
    <LoginForm notice={notice} onLogin={setSession} />
  );
}
