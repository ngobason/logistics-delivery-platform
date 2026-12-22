import { useEffect, useEffectEvent, useState } from "react";
import { useSessionFetch } from "./auth-session";
import type { AvailableDriver } from "./use-dispatch-data";
import type { ShipmentStatus } from "./shipment-status";

type DriverRow = AvailableDriver & {
  activeAssignmentCount?: number;
  latestAssignment?: { id: string; trackingCode: string; currentStatus: ShipmentStatus } | null;
};
type DriverPage = {
  data: DriverRow[];
  total: number;
  rosterTotal?: number;
  availabilityCounts?: Record<AvailableDriver["availabilityStatus"], number>;
};

export const DRIVER_PAGE_SIZE = 10;
export function useDriverDirectory(token: string, query: string, vehicleType: string, offset: number,
  enabled: boolean, revision: number, onOutOfRange: (offset: number) => void, roster: boolean,
  availability: string): DriverPage & { loading: boolean; error: string } {
  const apiFetch = useSessionFetch();
  const correctOffset = useEffectEvent((offset: number) => onOutOfRange?.(offset));
  const key = JSON.stringify([token, query, vehicleType, offset, revision, roster, availability]);
  const [state, setState] = useState<(DriverPage & { key: string; loading: boolean; error: string }) | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    async function load() {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      const params = new URLSearchParams({ limit: String(DRIVER_PAGE_SIZE), offset: String(offset) });
      if (query.trim()) params.set("q", query.trim());
      if (vehicleType) params.set("vehicleType", vehicleType);
      if (roster && availability) params.set("availability", availability);
      setState({ key, data: [], total: 0, loading: true, error: "" });
      try {
        const response = await apiFetch(`/api/v1/drivers${roster ? "" : "/available"}?${params}`, { signal: controller.signal, headers: { Authorization: `Bearer ${token.trim()}` } });
        const body = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok || !Array.isArray(body.data) || typeof body.total !== "number")
          throw new Error("Không tải được tài xế. Vui lòng thử lại.");
        if (offset > 0 && body.data.length === 0) {
          correctOffset(Math.max(0, Math.floor((body.total - 1) / DRIVER_PAGE_SIZE) * DRIVER_PAGE_SIZE));
        }
        setState({ ...body as DriverPage, key, loading: false, error: "" });
      } catch (error) {
        if (!controller.signal.aborted) setState({ key, data: [], total: 0, loading: false, error: error instanceof Error ? error.message : "Không tải được tài xế." });
      }
    }
    void load();
    return () => controller.abort();
  }, [apiFetch, token, query, vehicleType, offset, enabled, key, roster, availability]);
  return state?.key === key && enabled ? state : { data: [], total: 0, loading: true, error: "" };
}
