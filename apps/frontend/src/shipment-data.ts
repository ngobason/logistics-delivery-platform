import { useEffect, useState } from "react";
import { useSessionFetch } from "./auth-session";
import type { Coordinates } from "./delivery-route";
import type { DispatchShipment } from "./use-dispatch-data";
export type Shipment = DispatchShipment & {
  customerId: string;
  pickup: { address: string; coordinates: Coordinates };
  dropoff: { address: string; coordinates: Coordinates };
  createdAt: string;
  deliveredAt: string | null;
};
export type ShipmentPage = {
  data: Shipment[];
  total: number;
  offset: number;
  limit: number;
};
export const PAGE_SIZE = 10;
export async function getApiError(response: Response) {
  const data = await response.json().catch(() => ({}));
  return data.message || `Yêu cầu thất bại (HTTP ${response.status})`;
}
export function useShipmentPage(
  query: string,
  enabled: boolean,
  revision: number,
) {
  const apiFetch = useSessionFetch();
  const [state, setState] = useState<{
    page: ShipmentPage | null;
    loading: boolean;
    error: string;
  }>({ page: null, loading: true, error: "" });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    async function load() {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      setState((current) => ({ ...current, loading: true, error: "" }));
      try {
        const response = await apiFetch(`/api/v1/shipments?${query}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(await getApiError(response));
        const page = (await response.json()) as ShipmentPage;
        if (!controller.signal.aborted)
          setState({ page, loading: false, error: "" });
      } catch (error) {
        if (!controller.signal.aborted)
          setState({
            page: null,
            loading: false,
            error:
              error instanceof Error ? error.message : "Không thể tải dữ liệu.",
          });
      }
    }
    void load();
    return () => controller.abort();
  }, [apiFetch, query, enabled, revision]);
  return state;
}
