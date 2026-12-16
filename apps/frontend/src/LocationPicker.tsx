import { useSessionFetch } from "./auth-session";
import { useEffect, useRef, useState } from "react";
import { divIcon, type Marker as LeafletMarker } from "leaflet";
import {
  MapContainer,
  Marker,
  TileLayer,
  useMapEvents,
} from "react-leaflet";
import "leaflet/dist/leaflet.css";

type Props = {
  latitude: number;
  longitude: number;
  onChange: (latitude: number, longitude: number) => void;
  onAddressChange: (address: string) => void;
  token: string;
  disabled?: boolean;
  manualAddress: boolean;
};
const markerIcon = divIcon({
  className: "location-picker-marker",
  html: '<div class="location-picker-pin"></div>',
  iconSize: [24, 24],
  iconAnchor: [12, 12],
});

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
}: Props) {
  const apiFetch = useSessionFetch();
  const markerRef = useRef<LeafletMarker>(null);
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState("");

useEffect(() => {
  if (manualAddress) return;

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

      const response = await apiFetch(
        `/api/v1/geocode/reverse?${params}`,
        {
          headers: {
            Authorization: `Bearer ${token.trim()}`,
          },
          signal: controller.signal,
        },
      );

      const data = (await response.json()) as {
        address?: string;
        message?: string;
      };

      if (controller.signal.aborted) return;

      if (!response.ok || !data.address) {
        throw new Error(data.message ?? "Không tìm thấy địa chỉ.");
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
        error instanceof Error
          ? error.message
          : "Không thể tra địa chỉ.",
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
}, [apiFetch, latitude, longitude, onAddressChange, token, manualAddress]);

  const position: [number, number] = [latitude, longitude];

  return (
    <div className="location-picker">
      <MapContainer
        center={position}
        zoom={15}
        scrollWheelZoom={false}
        className="location-picker-map"
      >
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

        {!disabled && <MapClickHandler onChange={onChange} />}

        <Marker
          position={position}
          icon={markerIcon}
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
      </MapContainer>

      <p className="location-picker-hint">
        Bấm lên bản đồ hoặc kéo ghim để chọn vị trí.
      </p>

      <p className="location-picker-status" role="status">
        {lookingUp
          ? "Đang tìm địa chỉ..."
          : lookupError || "Đã cập nhật vị trí."}
      </p>
    </div>
  );
}