// Local development retains the existing OSM, OSRM and reverse-geocoding behavior.
export function externalProviderMode(): "enabled" | "azure" | "disabled" {
  const mode = import.meta.env.VITE_EXTERNAL_PROVIDERS ?? "enabled";
  return mode === "enabled" || mode === "azure" ? mode : "disabled";
}
