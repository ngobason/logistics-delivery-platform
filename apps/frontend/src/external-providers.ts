// Local development and manual demos retain the existing provider behavior.
export function externalProvidersEnabled(): boolean {
  return (import.meta.env.VITE_EXTERNAL_PROVIDERS ?? "enabled") === "enabled";
}
