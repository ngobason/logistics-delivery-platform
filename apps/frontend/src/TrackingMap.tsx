import { useEffect, useEffectEvent, useRef, useState } from "react";
import { divIcon } from "leaflet";
import { CircleMarker, MapContainer, Marker, Polyline, Popup, TileLayer, useMap } from "react-leaflet";
import driverMarkerSvg from "./assets/driver-marker.svg?raw";
import { readTrackingStream, type TrackingSnapshot } from "./tracking-stream";
import { statusLabels } from "./shipment-status";
import { isCoordinates, type Coordinates } from "./delivery-route";
import { useDeliveryRoute } from "./use-delivery-route";
import { fetchGpsJourney, gpsJourneyPositions, JOURNEY_INITIAL_CAP, JOURNEY_PAGE_SIZE, JOURNEY_REFRESH_INTERVAL_MS, type GpsJourneyPoint } from "./gps-journey";
import { GpsJourneyPanel } from "./GpsJourneyPanel";
import "leaflet/dist/leaflet.css";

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

export function TrackingMap({ shipmentId, token, destination, onVersionChange }: {
  shipmentId: string; token: string; destination: { address: string; coordinates: Coordinates };
  onVersionChange: (version: number) => void;
}) {
  const [snapshot, setSnapshot] = useState<TrackingSnapshot | null>(null);
  const [connection, setConnection] = useState("Đang kết nối");
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const [journeyPoints, setJourneyPoints] = useState<GpsJourneyPoint[]>([]);
  const [journeyTotal, setJourneyTotal] = useState(0);
  const [journeyLoaded, setJourneyLoaded] = useState(0);
  const [journeyLoading, setJourneyLoading] = useState(true);
  const [journeyError, setJourneyError] = useState("");
  const [journeyUnstable, setJourneyUnstable] = useState(false);
  const journeyCountRef = useRef(JOURNEY_INITIAL_CAP);
  const [journeyRefresh, setJourneyRefresh] = useState(0);
  const canAutoRefreshJourney = useEffectEvent(() => !snapshot?.complete && journeyTotal <= JOURNEY_INITIAL_CAP);
  const notifyVersionChange = useEffectEvent((version: number) => onVersionChange(version));
  const version = snapshot?.version;
  useEffect(() => { if (version !== undefined) notifyVersionChange(version); }, [version]);

  useEffect(() => {
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    async function connect() {
      if (controller.signal.aborted) return;
      try {
        const response = await fetch(`/api/v1/shipments/${shipmentId}/tracking/stream`, {
          headers: { Authorization: `Bearer ${token.trim()}`, Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if ([401, 403, 404].includes(response.status)) {
          setConnection("Đã dừng");
          const body = await response.json() as { message: string };
          setError(body.message);
          return;
        }
        const complete = await readTrackingStream(response, (event, data) => {
          if (controller.signal.aborted) return;
          attempts = 0;
          setError("");
          setConnection(event === "complete" ? "Đã kết thúc giao hàng" : "Đang nhận trực tiếp");
          setSnapshot(previous => {
            if (previous && data.version < previous.version) return previous;
            if (previous?.location && data.location && data.version === previous.version) {
              const a = previous.location, b = data.location;
              if (Date.parse(b.recordedAt) < Date.parse(a.recordedAt) ||
                (b.recordedAt === a.recordedAt && b.sequenceNumber < a.sequenceNumber)) return previous;
            }
            return data;
          });
        });
        if (complete || controller.signal.aborted) return;
        throw new Error("Kết nối bị gián đoạn");
      } catch (caught) {
        if (controller.signal.aborted) return;
        setConnection("Đang kết nối lại");
        setError(caught instanceof Error ? caught.message : "Không thể kết nối tracking");
        retryTimer = setTimeout(() => void connect(), Math.min(15_000, 1000 * 2 ** attempts++));
      }
    }
    void connect();
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => { controller.abort(); clearTimeout(retryTimer); clearInterval(clock); };
  }, [shipmentId, token]);

  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    async function load() {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      setJourneyLoading(true);
      try {
        const result = await fetchGpsJourney(shipmentId, token, journeyCountRef.current, controller.signal);
        if (controller.signal.aborted) return;
        setJourneyPoints(result.points);
        setJourneyLoaded(result.loadedCount);
        setJourneyTotal(result.total);
        setJourneyUnstable(result.unstable);
        setJourneyError("");
      } catch (caught) {
        if (!controller.signal.aborted) setJourneyError(caught instanceof Error ? caught.message : "Không tải được hành trình GPS.");
      } finally { if (!controller.signal.aborted) setJourneyLoading(false); inFlight = false; }
    }
    void load();
    const timer = setInterval(() => { if (canAutoRefreshJourney()) void load(); }, JOURNEY_REFRESH_INTERVAL_MS);
    return () => { controller.abort(); clearInterval(timer); };
  }, [shipmentId, token, journeyRefresh]);

  const point = snapshot?.location;
  const stale = !point || now - Date.parse(point.recordedAt) > 30_000;
  const destinationPoint = isCoordinates(destination.coordinates) ? destination.coordinates : undefined;
  const planned = useDeliveryRoute(point, destinationPoint, snapshot?.complete ?? false);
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
      {snapshot?.estimatedDeliveryAt && <p>Dự kiến giao: {new Date(snapshot.estimatedDeliveryAt).toLocaleString("vi-VN")}</p>}
      {point && !snapshot?.complete && <div className="route-info" role="status">
        {planned.loading && <p>Đang tìm đường đến điểm giao…</p>}
        {planned.route && <p><span className="route-line-key" aria-hidden="true" />Đường đi dự kiến · {(planned.route.distanceMeters / 1000).toLocaleString("vi-VN", { maximumFractionDigits: 1 })} km · khoảng {Math.max(1, Math.ceil(planned.route.durationSeconds / 60))} phút</p>}
        {planned.route && <p className="route-note">Tuyến tham khảo theo đường ô tô, chưa tính giao thông trực tiếp.</p>}
        {planned.error && <p className="tracking-stale">{planned.error}</p>}
        {!destinationPoint && <p>Chưa có tọa độ điểm giao để tính đường đi.</p>}
      </div>}
    </div>
    <GpsJourneyPanel points={journeyPoints} total={journeyTotal} loadedCount={journeyLoaded} loading={journeyLoading} error={journeyError} unstable={journeyUnstable}
      onRetry={() => setJourneyRefresh(value => value + 1)}
      onLoadMore={() => { journeyCountRef.current = Math.min(journeyCountRef.current + JOURNEY_PAGE_SIZE, journeyTotal); setJourneyRefresh(value => value + 1); }} />
    {(point || journeyPoints.length > 0) && <MapContainer center={[point?.latitude ?? journeyPoints[0].latitude, point?.longitude ?? journeyPoints[0].longitude]} zoom={15} className="tracking-map" scrollWheelZoom={false}>
      <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
      {planned.route && <>
        <Polyline positions={planned.route.positions} pathOptions={{ color: "#fff", weight: 9, opacity: 0.9 }} interactive={false} />
        {/* Leaflet reads className when creating the SVG path, before pathOptions applies. */}
        <Polyline positions={planned.route.positions} className="planned-route" pathOptions={{ color: "#2563eb", weight: 5, opacity: 0.9, dashArray: "8 8" }} interactive={false} />
      </>}
      <JourneyLayer points={journeyPoints} />
      {destinationPoint && <Marker position={[destinationPoint.latitude, destinationPoint.longitude]} icon={destinationIcon} title="Điểm giao hàng" alt="Điểm giao hàng">
        <Popup>Điểm giao hàng · {destination.address}</Popup>
      </Marker>}
      {point && <Marker position={[point.latitude, point.longitude]} icon={stale ? driverIcons.stale : driverIcons.live} title="Vị trí tài xế" alt="Vị trí tài xế" zIndexOffset={1000}>
        <Popup>Tài xế · {point.speedKmh ?? "—"} km/h</Popup>
      </Marker>}
      <TrackingViewport ready={!journeyLoading} coordinates={[...journeyPoints.map(p => [p.latitude, p.longitude] as [number, number]), ...(planned.route?.positions ?? []), ...(point ? [[point.latitude, point.longitude] as [number, number]] : []), ...(destinationPoint ? [[destinationPoint.latitude, destinationPoint.longitude] as [number, number]] : [])]} />
    </MapContainer>}
  </section>;
}
