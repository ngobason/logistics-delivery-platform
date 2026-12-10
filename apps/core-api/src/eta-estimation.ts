export const ETA_MAX_LOCATION_AGE_MS = 30_000;

const MIN_ETA_SPEED_KMH = 5;
const MAX_ETA_SPEED_KMH = 120;

export function estimateDeliveryAt(
  distanceMetres: number | null,
  speedKmh: number | null | undefined,
  now: Date,
): Date | null {
  const evaluatedAt = now.getTime();
  if (distanceMetres === null || !Number.isFinite(distanceMetres) || distanceMetres < 0 ||
      typeof speedKmh !== "number" || !Number.isFinite(speedKmh) ||
      speedKmh < MIN_ETA_SPEED_KMH || speedKmh > MAX_ETA_SPEED_KMH ||
      !Number.isFinite(evaluatedAt)) {
    return null;
  }

  const durationMs = Math.round((distanceMetres / 1000) / speedKmh * 3600 * 1000);
  if (!Number.isSafeInteger(durationMs)) return null;

  const eta = new Date(evaluatedAt + durationMs);
  return Number.isFinite(eta.getTime()) ? eta : null;
}
