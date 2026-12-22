import { useEffect } from "react";
import { TileLayer, useMap } from "react-leaflet";
import { useSessionFetch } from "./auth-session";
import { externalProviderMode } from "./external-providers";
import { mountAzureMapLayer } from "./azure-map-layer";

type Props = { token: string; onUnavailable: (value: boolean) => void };

function AzureMapLayer({ token, onUnavailable }: Props) {
  const map = useMap();
  const apiFetch = useSessionFetch();
  useEffect(() => mountAzureMapLayer(map, apiFetch, token, onUnavailable),
    [map, apiFetch, token, onUnavailable]);
  return null;
}

export function ProviderTileLayer(props: Props) {
  const mode = externalProviderMode();
  if (mode === "azure") return <AzureMapLayer {...props} />;
  if (mode === "enabled") return <TileLayer
    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
    eventHandlers={{ tileerror: () => props.onUnavailable(true) }} />;
  return null;
}
