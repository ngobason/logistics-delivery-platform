import { useSessionFetch } from "./auth-session";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { divIcon } from "leaflet";
import { CircleMarker, MapContainer, Marker, Polyline, Popup, TileLayer, useMap } from "react-leaflet";
import driverMarkerSvg from "./assets/driver-marker.svg?raw";
import { readTrackingStream, reconcileTrackingSnapshot, type TrackingSnapshot } from "./tracking-stream";
import { EtaDisplay } from "./EtaDisplay";
import { statusLabels } from "./shipment-status";
import { isCoordinates, type Coordinates } from "./delivery-route";
import { useDeliveryRoute } from "./use-delivery-route";
import { fetchGpsJourney, fetchGpsJourneyPage, gpsJourneyPositions, isEarlierJourneyPoint, type GpsJourneyPoint } from "./gps-journey";
import { GpsJourneyPanel } from "./GpsJourneyPanel";
import "leaflet/dist/leaflet.css";
import { MapResize } from "./MapResize";
import { externalProvidersEnabled } from "./external-providers";

// Core emits a heartbeat every 15 seconds. Allow two intervals plus five seconds.
const STREAM_SILENCE_MS = 35_000;

const driverIcons = {
  live: divIcon({
    html: driverMarkerSvg,
    className: "driver-marker",
    iconSize: [56, 64],
    iconAnchor: [28, 61],
    popupAnchor: [0, -54],
  }),
  stale: divIcon({
    html: driverMarkerSvg,
    className: "driver-marker driver-marker-stale",
    iconSize: [56, 64],
    iconAnchor: [28, 61],
    popupAnchor: [0, -54],
  }),
};

const destinationIcon = divIcon({
  className: "destination-marker",
  html: '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="44" viewBox="0 0 36 44" aria-hidden="true"><path d="M18 42S3 28 3 18a15 15 0 1 1 30 0c0 10-15 24-15 24Z" fill="#15803d" stroke="white" stroke-width="2.5"/><path d="M13 27V11m1 1h10l-3 4 3 4H14" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  iconSize: [36, 44], iconAnchor: [18, 42], popupAnchor: [0, -36],
});

function TrackingViewport({ coordinates, ready }: { coordinates: [number, number][]; ready: boolean }) {
  const map = useMap();
  const didInitialFit = useRef(false);

  useEffect(() => {
    if (!ready || didInitialFit.current || coordinates.length === 0) return;

    if (coordinates.length > 1) {
      map.fitBounds(coordinates, { padding: [40, 40], maxZoom: 16, animate: false });
    } else {
      map.setView(coordinates[0], 15, { animate: false });
    }

    didInitialFit.current = true;
  }, [map, coordinates, ready]);

  useEffect(() => {
    const fitOnResize = () => {
      if (coordinates.length === 0) return;

      if (coordinates.length > 1) {
        map.fitBounds(coordinates, { padding: [40, 40], maxZoom: 16, animate: false });
      } else {
        map.setView(coordinates[0], 15, { animate: false });
      }
    };

    map.on("resize", fitOnResize);
    return () => {
      map.off("resize", fitOnResize);
    };
  }, [map, coordinates]);

  return null;
}
function JourneyLayer({ points }: { points: GpsJourneyPoint[] }) {
  const positions = gpsJourneyPositions(points);
  return <>
    {positions.length > 1 && <Polyline positions={positions} className="gps-journey-line" pathOptions={{ color: "#ea580c", weight: 5, opacity: 0.95 }} />}
    {positions.length === 1 && <CircleMarker center={positions[0]} radius={7} pathOptions={{ color: "#9a3412", fillColor: "#f97316", fillOpacity: 1 }}><Popup>Điểm GPS trong hành trình</Popup></CircleMarker>}
  </>;
}

type TrackingMapProps = {
  shipmentId: string; token: string; destination: { address: string; coordinates: Coordinates };
  onVersionChange: (version: number, terminal: boolean) => void;
  onEtaChange?: () => void;
  onAccessLost?: () => void;
};

export function TrackingMap(props: TrackingMapProps) {
  return <TrackingSession key={`${props.shipmentId}\u0000${props.token}`} {...props} />;
}

function TrackingSession({ shipmentId, token, destination, onVersionChange, onEtaChange, onAccessLost }: {
  shipmentId: string; token: string; destination: { address: string; coordinates: Coordinates };
  onVersionChange: (version: number, terminal: boolean) => void;
  onEtaChange?: () => void;
  onAccessLost?: () => void;
}) {
  const sessionFetch = useSessionFetch();
  const accessLostCallback = useRef(onAccessLost);
  useEffect(() => { accessLostCallback.current = onAccessLost; }, [onAccessLost]);
  const deniedRef = useRef(false);
  const [denied, setDenied] = useState(false);
  const streamControllerRef = useRef<AbortController | null>(null);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);
  const [snapshot, setSnapshot] = useState<TrackingSnapshot | null>(null);
  const snapshotRef = useRef<TrackingSnapshot | null>(null);
  const [connection, setConnection] = useState("Đang kết nối");
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const [journeyPoints, setJourneyPoints] = useState<GpsJourneyPoint[]>([]);
  const [journeyLoaded, setJourneyLoaded] = useState(0);
  const [journeyHasMore, setJourneyHasMore] = useState(false);
  const [journeyLoading, setJourneyLoading] = useState(true);
  const [journeyError, setJourneyError] = useState("");
  const [journeyLivePoint, setJourneyLivePoint] = useState<GpsJourneyPoint | null>(null);
  const journeyActionRef = useRef<{ type: "initial" | "more" | "refresh" | "refresh-tail" }>({ type: "initial" });
  const journeyNextCursorRef = useRef<string | null>(null);
  const journeyTailCursorRef = useRef<string | null>(null);
  const journeyTailStartIndexRef = useRef(0);
  const journeyTailStartLoadedRef = useRef(0);
  const journeyPointsRef = useRef<GpsJourneyPoint[]>([]);
  const journeyLoadedRef = useRef(0);
  const journeyHasMoreRef = useRef(false);
  const journeyLivePointRef = useRef<GpsJourneyPoint | null>(null);
  const journeyInFlightRef = useRef(false);
  const pendingJourneyActionRef = useRef<{ type: "initial" | "more" | "refresh" | "refresh-tail" } | null>(null);
  const journeyControllerRef = useRef<AbortController | null>(null);
  const [journeyControllerKey, setJourneyControllerKey] = useState(0);
  // Both GPS reads share the same access boundary. Cancel the sibling request
  // before clearing state so late results cannot restore revoked data.
  const apiFetch = useCallback(async (path: string, init?: RequestInit) => {
    if (deniedRef.current) throw new DOMException("Access stopped", "AbortError");
    const response = await sessionFetch(path, init);
    if (!init?.signal?.aborted && [401, 403, 404].includes(response.status)) {
      deniedRef.current = true;
      streamControllerRef.current?.abort();
      journeyControllerRef.current?.abort();
      pendingJourneyActionRef.current = null;
      journeyPointsRef.current = [];
      journeyLivePointRef.current = null;
      snapshotRef.current = null;
      setSnapshot(null);
      setJourneyPoints([]);
      setJourneyLivePoint(null);
      setDenied(true);
      accessLostCallback.current?.();
    }
    return response;
  }, [sessionFetch]);
  const startJourneyAction = (action: { type: "initial" | "more" | "refresh" | "refresh-tail" }) => {
    if (deniedRef.current) return;
    setJourneyLoading(true);
    setJourneyError("");
    if (journeyInFlightRef.current) {
      if (action.type === "refresh" || pendingJourneyActionRef.current?.type !== "refresh") {
        pendingJourneyActionRef.current = action;
      }
      return;
    }
    journeyActionRef.current = action;
    setJourneyControllerKey(value => value + 1);
  };
  const onJourneyLive = useEffectEvent((location: TrackingSnapshot["location"]) => {
    if (!location || deniedRef.current) return;
    const point = location as GpsJourneyPoint;
    if (journeyPointsRef.current.some(existing => existing.eventId === point.eventId)) {
      journeyLivePointRef.current = null;
      setJourneyLivePoint(null);
      return;
    }
    const last = journeyPointsRef.current.at(-1);
    if (last && isEarlierJourneyPoint(point, last)) {
      journeyLivePointRef.current = null;
      setJourneyLivePoint(null);
      startJourneyAction({ type: "refresh" });
      return;
    }
    journeyLivePointRef.current = point;
    setJourneyLivePoint(point);
    if (!journeyHasMoreRef.current) startJourneyAction({ type: "refresh-tail" });
  });
  const notifyVersionChange = useEffectEvent((version: number, terminal: boolean) => onVersionChange(version, terminal));
  const version = snapshot?.version;
  const terminal = snapshot?.complete === true || snapshot?.currentStatus === "DELIVERED" ||
    snapshot?.currentStatus === "FAILED_DELIVERY";
  useEffect(() => { if (version !== undefined) notifyVersionChange(version, terminal); }, [version, terminal]);
  const notifyEtaChange = useEffectEvent(() => onEtaChange?.());
  const etaArrival = snapshot?.estimatedDeliveryAt, etaSource = snapshot?.etaSource, etaObservedAt = snapshot?.etaObservedAt;
  useEffect(() => { if (etaArrival !== undefined) notifyEtaChange(); }, [etaArrival, etaSource, etaObservedAt]);

  useEffect(() => {
    const controller = new AbortController();
    streamControllerRef.current = controller;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let silenceTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    async function connect() {
      if (controller.signal.aborted) return;
      const attempt = new AbortController();
      const signal = AbortSignal.any([controller.signal, attempt.signal]);
      const resetSilenceTimer = () => {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => attempt.abort(new DOMException("Tracking stream timed out", "TimeoutError")), STREAM_SILENCE_MS);
      };
      resetSilenceTimer();
      try {
        const response = await apiFetch(`/api/v1/shipments/${shipmentId}/tracking/stream`, {
          headers: { Authorization: `Bearer ${token.trim()}`, Accept: "text/event-stream" },
          signal,
        });
        signal.throwIfAborted();
        if ([401, 403, 404].includes(response.status)) {
          setConnection("Đã dừng");
          const body = await response.json().catch(() => null) as { message?: string } | null;
          setError(body?.message || `Không thể theo dõi vận đơn (HTTP ${response.status}).`);
          return;
        }
        await readTrackingStream(response, (_event, data) => {
          if (signal.aborted) return;
          const previous = snapshotRef.current;
          const next = reconcileTrackingSnapshot(previous, data);
          attempts = 0;
          setError("");
          setConnection(next.complete ? "Đã kết thúc giao hàng" : "Đang nhận trực tiếp");
          if (next.location?.eventId !== previous?.location?.eventId) onJourneyLive(next.location);
          snapshotRef.current = next;
          setSnapshot(next);
        }, { shipmentId, signal, onActivity: resetSilenceTimer });
        signal.throwIfAborted();
        if (snapshotRef.current?.complete) return;
        throw new Error("Kết nối bị gián đoạn");
      } catch (caught) {
        if (controller.signal.aborted || (!attempt.signal.aborted && caught instanceof DOMException && caught.name === "AbortError")) return;
        setConnection("Đang kết nối lại");
        setError(attempt.signal.aborted ? "Mất tín hiệu theo dõi. Đang kết nối lại." :
          caught instanceof Error ? caught.message : "Không thể kết nối tracking");
        retryTimer = setTimeout(() => void connect(), Math.min(15_000, 1000 * 2 ** attempts++));
      } finally {
        clearTimeout(silenceTimer);
        attempt.abort();
      }
    }
    const initial = setTimeout(() => void connect(), 0);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { controller.abort(); clearTimeout(initial); clearTimeout(retryTimer); clearTimeout(silenceTimer); clearInterval(clock); };
  }, [apiFetch, shipmentId, token]);

  const journeySessionRef = useRef(`${shipmentId}\u0000${token}`);
  useEffect(() => {
    const session = `${shipmentId}\u0000${token}`;
    if (journeySessionRef.current === session) return;
    journeySessionRef.current = session;
    journeyControllerRef.current?.abort();
    journeyPointsRef.current = [];
    journeyLoadedRef.current = 0;
    journeyHasMoreRef.current = false;
    journeyNextCursorRef.current = null;
    journeyTailCursorRef.current = null;
    journeyTailStartIndexRef.current = 0;
    journeyTailStartLoadedRef.current = 0;
    journeyLivePointRef.current = null;
    pendingJourneyActionRef.current = null;
    journeyActionRef.current = { type: "initial" };
    setJourneyPoints([]);
    setJourneyLoaded(0);
    setJourneyHasMore(false);
    setJourneyLivePoint(null);
    setJourneyError("");
    setJourneyLoading(true);
  }, [shipmentId, token]);

  useEffect(() => {
    const controller = new AbortController();
    journeyInFlightRef.current = true;
    journeyControllerRef.current = controller;
    const action = journeyActionRef.current;
    async function load() {
      try {
        if (action.type === "initial" || action.type === "more") {
          const cursor = action.type === "initial" ? null : journeyNextCursorRef.current;
          if (action.type === "more" && cursor === null) return;
          const page = await fetchGpsJourneyPage(shipmentId, token, cursor, controller.signal, apiFetch);
          if (controller.signal.aborted) return;
          const prior = action.type === "initial" ? [] : journeyPointsRef.current;
          const known = new Set(prior.map(point => point.eventId));
          const additions = page.points.filter(point => !known.has(point.eventId));
          const merged = [...prior, ...additions];
          journeyPointsRef.current = merged;
          journeyNextCursorRef.current = page.nextCursor;
          journeyTailCursorRef.current = cursor;
          journeyTailStartIndexRef.current = prior.length;
          journeyTailStartLoadedRef.current = action.type === "initial" ? 0 : journeyLoadedRef.current;
          journeyHasMoreRef.current = page.nextCursor !== null;
          setJourneyPoints(merged);
          const loaded = (action.type === "initial" ? 0 : journeyLoadedRef.current) + page.receivedCount;
          journeyLoadedRef.current = loaded;
          setJourneyLoaded(loaded);
          setJourneyHasMore(journeyHasMoreRef.current);
          if (journeyLivePointRef.current && merged.some(point => point.eventId === journeyLivePointRef.current?.eventId)) {
            journeyLivePointRef.current = null;
            setJourneyLivePoint(null);
          }
          return;
        }

        if (action.type === "refresh-tail") {
          const startCursor = journeyTailCursorRef.current;
          const startIndex = journeyTailStartIndexRef.current;
          const startLoaded = journeyTailStartLoadedRef.current;
          const traversal = await fetchGpsJourney(shipmentId, token, controller.signal, startCursor, apiFetch);
          if (controller.signal.aborted) return;
          const prefix = journeyPointsRef.current.slice(0, startIndex);
          const known = new Set(prefix.map(point => point.eventId));
          const suffix = traversal.points.filter(point => !known.has(point.eventId));
          const merged = [...prefix, ...suffix];
          journeyPointsRef.current = merged;
          journeyTailCursorRef.current = traversal.tailCursor;
          journeyTailStartIndexRef.current = prefix.length + traversal.tailStartIndex;
          journeyTailStartLoadedRef.current = startLoaded + traversal.tailStartIndex;
          journeyNextCursorRef.current = null;
          journeyHasMoreRef.current = false;
          setJourneyPoints(merged);
          journeyLoadedRef.current = startLoaded + traversal.loadedCount;
          setJourneyLoaded(journeyLoadedRef.current);
          setJourneyHasMore(false);
          if (journeyLivePointRef.current && merged.some(point => point.eventId === journeyLivePointRef.current?.eventId)) {
            journeyLivePointRef.current = null;
            setJourneyLivePoint(null);
          }
          return;
        }

        const traversal = await fetchGpsJourney(shipmentId, token, controller.signal, null, apiFetch);
        if (controller.signal.aborted) return;
        journeyPointsRef.current = traversal.points;
        journeyLoadedRef.current = traversal.loadedCount;
        journeyNextCursorRef.current = null;
        journeyTailCursorRef.current = traversal.tailCursor;
        journeyTailStartIndexRef.current = traversal.tailStartIndex;
        journeyTailStartLoadedRef.current = traversal.tailStartIndex;
        journeyHasMoreRef.current = false;
        setJourneyPoints(traversal.points);
        setJourneyLoaded(traversal.loadedCount);
        setJourneyHasMore(false);
        if (journeyLivePointRef.current && traversal.points.some(point => point.eventId === journeyLivePointRef.current?.eventId)) {
          journeyLivePointRef.current = null;
          setJourneyLivePoint(null);
        }
      } catch (caught) {
        if (!controller.signal.aborted) {
          setJourneyError(caught instanceof Error ? caught.message : "Không tải được hành trình GPS.");
        }
      } finally {
        if (!controller.signal.aborted) setJourneyLoading(false);
        if (journeyControllerRef.current === controller) {
          journeyInFlightRef.current = false;
          const pending = pendingJourneyActionRef.current;
          pendingJourneyActionRef.current = null;
          const livePoint = journeyLivePointRef.current;

const skipTailRefresh =
  pending?.type === "refresh-tail" &&
  (journeyHasMoreRef.current ||
    (action.type === "initial" && livePoint === null));

if (pending && !skipTailRefresh) {
  startJourneyAction(pending);
}
        }
      }
    }

    // React StrictMode runs an extra setup/cleanup cycle in development. Defer
    // the network request one task so that the probe setup is cleaned up before
    // it can issue a request that is immediately aborted but still observable.
    const requestTimer = setTimeout(() => void load(), 0);
    return () => {
      clearTimeout(requestTimer);
      controller.abort();
      if (journeyControllerRef.current === controller) {
        journeyControllerRef.current = null;
        journeyInFlightRef.current = false;
      }
    };
  }, [apiFetch, shipmentId, token, journeyControllerKey]);

  const point = denied ? undefined : snapshot?.location;
  const providersEnabled = externalProvidersEnabled();
  const stale = !point || now - Date.parse(point.recordedAt) > 30_000;
  const destinationPoint = isCoordinates(destination.coordinates) ? destination.coordinates : undefined;
  const planned = useDeliveryRoute(point, destinationPoint, snapshot?.complete ?? false);
  const journeyPointIds = new Set(journeyPoints.map(item => item.eventId));
  const showLiveJourneyPoint = journeyLivePoint && !journeyHasMore && !journeyPointIds.has(journeyLivePoint.eventId) &&
    (!journeyPoints.length || !isEarlierJourneyPoint(journeyLivePoint, journeyPoints[journeyPoints.length - 1]));
  const displayedJourneyPoints = showLiveJourneyPoint ? [...journeyPoints, journeyLivePoint] : journeyPoints;
  if (denied) return <section className="tracking-panel" aria-label="Theo dõi vị trí tài xế"><p className="error-message" role="alert">Bạn không còn quyền theo dõi vận đơn này hoặc vận đơn không còn tồn tại.</p></section>;
  return <section className="tracking-panel" aria-label="Theo dõi vị trí tài xế">
    <div className="panel-heading panel-heading-flex">
      <div><h3>Theo dõi tài xế</h3><p aria-live="polite">{connection}</p></div>
      <span className={`status-tag${snapshot ? ` status-${snapshot.currentStatus.toLowerCase()}` : ""}`}>
        {snapshot ? statusLabels[snapshot.currentStatus] : "Đang tải"}
      </span>
    </div>
    {error && <p className="error-message" role="status">{error}</p>}
    <div className="tracking-info">
      <p>{point ? `Cập nhật: ${new Date(point.recordedAt).toLocaleString("vi-VN")}` : "Chưa nhận được vị trí GPS của vận đơn này."}</p>
      {point && !snapshot?.complete && stale && <p className="tracking-stale">Vị trí đã cũ — đang chờ tín hiệu mới từ tài xế.</p>}
      {snapshot && <p>Dự kiến giao: <EtaDisplay estimatedDeliveryAt={snapshot.estimatedDeliveryAt} etaSource={snapshot.etaSource}
        etaObservedAt={snapshot.etaObservedAt} currentStatus={snapshot.currentStatus} now={now} showObservation /></p>}
      {point && !snapshot?.complete && <div className="route-info" role="status">
        {planned.loading && <p>Đang tìm đường đến điểm giao…</p>}
        {planned.route && <p><span className="route-line-key" aria-hidden="true" />Đường đi dự kiến · {(planned.route.distanceMeters / 1000).toLocaleString("vi-VN", { maximumFractionDigits: 1 })} km · khoảng {Math.max(1, Math.ceil(planned.route.durationSeconds / 60))} phút</p>}
        {planned.route && <p className="route-note">Tuyến tham khảo theo đường ô tô, chưa tính giao thông trực tiếp.</p>}
        {planned.error && <p className="tracking-stale">{planned.error}</p>}
        {!destinationPoint && <p>Chưa có tọa độ điểm giao để tính đường đi.</p>}
      </div>}
    </div>
    <GpsJourneyPanel points={displayedJourneyPoints} loadedCount={journeyLoaded} hasMore={journeyHasMore} loading={journeyLoading} error={journeyError}
      onRetry={() => startJourneyAction({ type: "refresh" })}
      onRefresh={() => startJourneyAction({ type: "refresh" })}
      onLoadMore={() => startJourneyAction({ type: "more" })} />
    {(!providersEnabled || tilesUnavailable) && <p className="session-notice" role="status">Không tải được nền bản đồ. Thông tin GPS, ETA và lịch sử vẫn được cập nhật.</p>}
    {point && <p className="tracking-coordinates">Tọa độ tài xế: {point.latitude.toFixed(6)}, {point.longitude.toFixed(6)}</p>}
    {(point || displayedJourneyPoints.length > 0) && <MapContainer center={[point?.latitude ?? displayedJourneyPoints[0].latitude, point?.longitude ?? displayedJourneyPoints[0].longitude]} zoom={15} className="tracking-map" scrollWheelZoom={false}>
      <MapResize/>
      {providersEnabled && <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" eventHandlers={{ tileerror: () => setTilesUnavailable(true) }} />}
      {planned.route && <>
        <Polyline positions={planned.route.positions} pathOptions={{ color: "#fff", weight: 9, opacity: 0.9 }} interactive={false} />
        {/* Leaflet reads className when creating the SVG path, before pathOptions applies. */}
        <Polyline positions={planned.route.positions} className="planned-route" pathOptions={{ color: "#2563eb", weight: 5, opacity: 0.9, dashArray: "8 8" }} interactive={false} />
      </>}
      <JourneyLayer points={displayedJourneyPoints} />
      {destinationPoint && <Marker position={[destinationPoint.latitude, destinationPoint.longitude]} icon={destinationIcon} title="Điểm giao hàng" alt="Điểm giao hàng">
        <Popup>Điểm giao hàng · {destination.address}</Popup>
      </Marker>}
      {point && <Marker position={[point.latitude, point.longitude]} icon={stale ? driverIcons.stale : driverIcons.live} title="Vị trí tài xế" alt="Vị trí tài xế" zIndexOffset={1000}>
        <Popup>Tài xế · {point.speedKmh ?? "—"} km/h</Popup>
      </Marker>}
      <TrackingViewport ready={!journeyLoading} coordinates={[...displayedJourneyPoints.map(p => [p.latitude, p.longitude] as [number, number]), ...(planned.route?.positions ?? []), ...(point ? [[point.latitude, point.longitude] as [number, number]] : []), ...(destinationPoint ? [[destinationPoint.latitude, destinationPoint.longitude] as [number, number]] : [])]} />
    </MapContainer>}
  </section>;
}
