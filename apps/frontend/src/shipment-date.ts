export function normalizePromisedDeliveryAt(
  value: string,
  createdAt: Date = new Date(),
): {
  valid: boolean;
  value: string | null;
  error?: "invalid" | "not-after-creation";
} {
  if (!value.trim()) return { valid: true, value: null };
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime())) {
    return { valid: false, value: null, error: "invalid" };
  }
  if (timestamp.getTime() <= createdAt.getTime()) {
    return { valid: false, value: null, error: "not-after-creation" };
  }
  return { valid: true, value: timestamp.toISOString() };
}
