type AiEtaConfigField = "AI_ETA_MODE" | "AI_ETA_ENABLED" | "AI_ETA_URL" | "AI_ETA_TIMEZONE" | "AI_ETA_TIMEOUT_MS" | "AI_ETA_MAX_IN_FLIGHT";

export type AiEtaMode = "rule" | "shadow" | "ai-first";

export type AiEtaConfig =
  | { readonly kind: "disabled" }
  | { readonly kind: "invalid"; readonly field: AiEtaConfigField }
  | { readonly kind: "enabled"; readonly mode: "shadow" | "ai-first"; readonly origin: string; readonly timezone: string;
      readonly timeoutMs: number; readonly maxInFlight: number };

function readOrigin(value: string | undefined): string | undefined {
  if (!value || value.length > 2048 || /[\s\\?#*\x00-\x1f\x7f]/.test(value)) return;
  const authority = /^https?:\/\/([^/@%]+)\/?$/i.exec(value)?.[1];
  if (!authority || authority.endsWith(":")) return;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function readTimezone(value: string | undefined): string | undefined {
  // Intl also accepts raw offsets on modern Node. Only named IANA zones belong here.
  if (!value || value.length > 128 || value.trim() !== value || !/^[a-z][a-z0-9_+./-]*$/i.test(value)) return;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

function readPositiveInteger(value: string | undefined, fallback: number, maximum: number): number | undefined {
  if (value === undefined) return fallback;
  if (value.length > String(maximum).length || value.trim() !== value || !/^[1-9][0-9]*$/.test(value)) return;
  const number = Number(value);
  return number <= maximum ? number : undefined;
}

export function readAiEtaConfig(env: Readonly<Record<string, string | undefined>>): AiEtaConfig {
  let mode: "shadow" | "ai-first";
  const explicitMode = env.AI_ETA_MODE;
  if (explicitMode !== undefined) {
    if (explicitMode === "rule") return { kind: "disabled" };
    if (explicitMode !== "shadow" && explicitMode !== "ai-first") return { kind: "invalid", field: "AI_ETA_MODE" };
    mode = explicitMode;
  } else {
    const enabled = env.AI_ETA_ENABLED ?? "false";
    if (enabled === "false") return { kind: "disabled" };
    if (enabled !== "true") return { kind: "invalid", field: "AI_ETA_ENABLED" };
    mode = "shadow";
  }

  const origin = readOrigin(env.AI_ETA_URL);
  if (!origin) return { kind: "invalid", field: "AI_ETA_URL" };
  const timezone = readTimezone(env.AI_ETA_TIMEZONE);
  if (!timezone) return { kind: "invalid", field: "AI_ETA_TIMEZONE" };
  const timeoutMs = readPositiveInteger(env.AI_ETA_TIMEOUT_MS, 50, 1000);
  if (timeoutMs === undefined) return { kind: "invalid", field: "AI_ETA_TIMEOUT_MS" };
  const maxInFlight = readPositiveInteger(env.AI_ETA_MAX_IN_FLIGHT, 1, 16);
  if (maxInFlight === undefined) return { kind: "invalid", field: "AI_ETA_MAX_IN_FLIGHT" };
  return { kind: "enabled", mode, origin, timezone, timeoutMs, maxInFlight };
}

export function effectiveAiEtaMode(config: AiEtaConfig): AiEtaMode {
  return config.kind === "enabled" ? config.mode : "rule";
}
