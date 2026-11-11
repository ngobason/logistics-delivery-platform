import { useEffect, useState } from "react";
import { CircleMarker, MapContainer, Popup, TileLayer, useMap } from "react-leaflet";
import { readTrackingStream, type TrackingSnapshot } from "./tracking-stream";
import { statusLabels } from "./shipment-status";
import "leaflet/dist/leaflet.css";

function FollowDriver({ latitude, longitude }: { latitude: number; longitude: number }) {
  const map = useMap();
  useEffect(() => { map.panTo([latitude, longitude]); }, [map, latitude, longitude]);
  return null;
}

export function TrackingMap({ shipmentId, token }: { shipmentId: string; token: string }) {
  const [snapshot, setSnapshot] = useState<TrackingSnapshot | null>(null);
  const [connection, setConnection] = useState("Đang kết nối");
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);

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

  const point = snapshot?.location;
  const stale = !point || now - Date.parse(point.recordedAt) > 30_000;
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
    </div>
    {point && <MapContainer center={[point.latitude, point.longitude]} zoom={15} className="tracking-map" scrollWheelZoom={false}>
      <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
      <CircleMarker center={[point.latitude, point.longitude]} radius={10} pathOptions={{ color: stale ? "#b45309" : "#2563eb", fillOpacity: 0.85 }}>
        <Popup>Tài xế · {point.speedKmh ?? "—"} km/h</Popup>
      </CircleMarker>
      <FollowDriver latitude={point.latitude} longitude={point.longitude} />
    </MapContainer>}
  </section>;
}
