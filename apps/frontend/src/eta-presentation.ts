export type EtaMetadata = {
  etaSource?: "ai" | "rule" | "unavailable";
  etaObservedAt?: string | null;
};

export type EtaFields = EtaMetadata & { estimatedDeliveryAt: string | null; currentStatus?: string };

export function formatDeliveryDate(value: string | null): string {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toLocaleString("vi-VN") : "Chưa có dữ liệu";
}

/** Presentation/freshness only. Never derives a prediction, promise or business risk flag. */
export function etaPresentation(input: EtaFields, now: number) {
  const arrival = input.estimatedDeliveryAt ? Date.parse(input.estimatedDeliveryAt) : NaN;
  const known = input.etaSource === "ai" || input.etaSource === "rule" || input.etaSource === "unavailable";
  const observed = input.etaObservedAt ? Date.parse(input.etaObservedAt) : NaN;
  const terminal = input.currentStatus === "DELIVERED" || input.currentStatus === "FAILED_DELIVERY";
  const unavailable = terminal || !Number.isFinite(arrival) || (known && (input.etaSource === "unavailable" ||
    !Number.isFinite(observed) || observed > now || now - observed > 30_000 || arrival < now));
  return { text: formatDeliveryDate(unavailable ? null : input.estimatedDeliveryAt),
    label: unavailable ? (known || terminal ? "ETA chưa khả dụng" : null) :
      input.etaSource === "ai" ? "ETA do AI dự báo" : input.etaSource === "rule" ? "ETA theo quy tắc" : null };
}
