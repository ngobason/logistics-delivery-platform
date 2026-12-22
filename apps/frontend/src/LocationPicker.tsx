import { useSessionFetch } from "./auth-session";
import { useEffect, useRef, useState } from "react";
import { divIcon, type Marker as LeafletMarker } from "leaflet";
import {
  MapContainer,
  Marker,
  useMap,
  useMapEvents,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { isCoordinates } from "./delivery-route";
import { MapResize } from "./MapResize";
import { externalProviderMode } from "./external-providers";
import { ProviderTileLayer } from "./ProviderTileLayer";

type Props = {
  latitude: number;
  longitude: number;
  onChange: (latitude: number, longitude: number) => void;
  onAddressChange: (address: string) => void;
  token: string;
  disabled?: boolean;
  manualAddress: boolean;
  point?: "pickup" | "dropoff";
  otherPosition?: [number, number];
};
const markerIcon = divIcon({
  className: "location-picker-marker",
  html: '<div class="location-picker-pin"></div>',
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});
const dropoffIcon = divIcon({
  className: "location-picker-marker",
  html: '<div class="location-picker-pin dropoff-pin">G</div>',
  iconSize: [28, 28],
  iconAnchor: [14, 14],
});
const pickupIcon = divIcon({
  className: "location-picker-marker",
  html: '<div class="location-picker-pin">L</div>',
  iconSize: [28, 28],
  iconAnchor: [14, 14],
});
function CenterPoint({
  latitude,
  longitude,
  otherPosition,
}: {
  latitude: number;
  longitude: number;
  otherPosition?: [number, number];
}) {
  const map = useMap();
  const otherLat = otherPosition?.[0];
  const otherLng = otherPosition?.[1];
  useEffect(() => {
    map.invalidateSize({ pan: false });
    if (otherLat !== undefined && otherLng !== undefined)
      map.fitBounds(
        [
          [latitude, longitude],
          [otherLat, otherLng],
        ],
        { padding: [32, 32], maxZoom: 15, animate: false },
      );
    else map.setView([latitude, longitude], map.getZoom(), { animate: false });
  }, [map, latitude, longitude, otherLat, otherLng]);
  return null;
}

function MapClickHandler({
  onChange,
}: {
  onChange: (latitude: number, longitude: number) => void;
}) {
  useMapEvents({
    click(event) {
      onChange(event.latlng.lat, event.latlng.lng);
    },
  });

  return null;
}

export default function LocationPicker({
  latitude,
  longitude,
  onChange,
  onAddressChange,
  token,
  manualAddress,
  disabled = false,
  point,
  otherPosition,
}: Props) {
  const apiFetch = useSessionFetch();
  const mode = externalProviderMode();
  const providersEnabled = mode !== "disabled";
  const geocodingEnabled = mode === "enabled";
  const markerRef = useRef<LeafletMarker>(null);
  const [tilesUnavailable, setTilesUnavailable] = useState(false);
  const valid = isCoordinates({ latitude, longitude });
  const validOther = otherPosition && isCoordinates({ latitude: otherPosition[0], longitude: otherPosition[1] }) ? otherPosition : undefined;
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState("");

  useEffect(() => {
    if (!geocodingEnabled || manualAddress || disabled || !valid) return;

    const controller = new AbortController();

    const timer = window.setTimeout(async () => {
      if (!token.trim()) return;

      setLookingUp(true);
      setLookupError("");

      try {
        const params = new URLSearchParams({
          lat: String(latitude),
          lon: String(longitude),
        });

        const response = await apiFetch(`/api/v1/geocode/reverse?${params}`, {
          headers: {
            Authorization: `Bearer ${token.trim()}`,
          },
          signal: controller.signal,
        });

        const data = (await response.json()) as {
          address?: string;
          message?: string;
        };

        if (controller.signal.aborted) return;

        if (!response.ok || !data.address) {
          throw new Error(
            response.status === 503
              ? "Không thể tự tìm địa chỉ. Bạn có thể nhập địa chỉ thủ công."
              : (data.message ?? "Không tìm thấy địa chỉ."),
          );
        }

        onAddressChange(data.address);
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          return;
        }

        setLookupError(
          error instanceof Error ? error.message : "Không thể tra địa chỉ.",
        );
      } finally {
        if (!controller.signal.aborted) {
          setLookingUp(false);
        }
      }
    }, 1000);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    apiFetch,
    latitude,
    longitude,
    onAddressChange,
    token,
    manualAddress,
    disabled,
    valid,
    geocodingEnabled,
  ]);

  const position: [number, number] = [latitude, longitude];
  // Keep camera inputs in pickup/dropoff order when the active marker changes.
  const swapCameraPoints = mode === "azure" && point === "dropoff" && validOther;

  return (
    <div className="location-picker">
      {providersEnabled && (valid ? <MapContainer
        center={position}
        zoom={15}
        {...(mode === "azure" ? { maxZoom: 18, zoomAnimation: false } : {})}
        scrollWheelZoom={false}
        className="location-picker-map"
      >
        <MapResize />
        <CenterPoint
          latitude={swapCameraPoints ? swapCameraPoints[0] : latitude}
          longitude={swapCameraPoints ? swapCameraPoints[1] : longitude}
          otherPosition={swapCameraPoints ? position : validOther}
        />
        <ProviderTileLayer token={token} onUnavailable={setTilesUnavailable} />

        {!disabled && <MapClickHandler onChange={onChange} />}

        <Marker
          position={position}
          icon={
            point === "pickup"
              ? pickupIcon
              : point === "dropoff"
                ? dropoffIcon
                : markerIcon
          }
          title={point === "dropoff" ? "Điểm giao hàng" : "Điểm lấy hàng"}
          draggable={!disabled}
          ref={markerRef}
          eventHandlers={{
            dragend: () => {
              const marker = markerRef.current;
              if (!marker) return;

              const point = marker.getLatLng();
              onChange(point.lat, point.lng);
            },
          }}
        />
        {validOther && (
          <Marker
            position={validOther}
            icon={point === "pickup" ? dropoffIcon : pickupIcon}
            draggable={false}
            title={point === "pickup" ? "Điểm giao hàng" : "Điểm lấy hàng"}
          />
        )}
      </MapContainer> : <p role="status">Nhập tọa độ hợp lệ để hiển thị ghim trên bản đồ.</p>)}
      {(!providersEnabled || tilesUnavailable) && <p className="session-notice" role="status">Không tải được nền bản đồ. Bạn vẫn có thể nhập địa chỉ và tọa độ thủ công bên dưới.</p>}

      {providersEnabled && <p className="location-picker-hint">
        Bấm lên bản đồ hoặc kéo ghim để chọn vị trí.
      </p>}

      <p className="location-picker-status" role="status">
        {!geocodingEnabled ? "Đang dùng địa chỉ nhập thủ công." : lookingUp && !manualAddress && !disabled && valid
          ? "Đang tìm địa chỉ..."
          : manualAddress ? "Đang dùng địa chỉ nhập thủ công." : lookupError || "Có thể nhập địa chỉ thủ công hoặc chọn vị trí trên bản đồ."}
      </p>
    </div>
  );
}
