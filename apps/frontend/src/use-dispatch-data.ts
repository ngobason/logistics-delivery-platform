import { useCallback, useEffect, useRef, useState } from "react";
import { useSessionFetch } from "./auth-session";
import type { EtaMetadata } from "./eta-presentation";
import type { ShipmentStatus } from "./shipment-status";

export type DispatchShipment = EtaMetadata & {
  id: string;
  trackingCode: string;
  recipientName: string;
  recipientPhone: string;
  pickup: { address: string };
  dropoff: { address: string };
  weightKg: number;
  currentStatus: ShipmentStatus;
  driverId: string | null;
  version: number;
  createdAt?: string;
  promisedDeliveryAt: string | null;
  estimatedDeliveryAt: string | null;
  lateRisk: boolean;
  isOverdue: boolean;
};
export type AvailableDriver = {
  driverId: string;
  fullName: string;
  vehicleType: string | null;
  licensePlate: string | null;
  availabilityStatus: "AVAILABLE" | "BUSY" | "OFFLINE";
};
export const DISPATCH_LIMIT = 20;
export function useDispatchData(
  token: string,
  enabled: boolean,
  refreshKey = 0,
) {
  const apiFetch = useSessionFetch();
  const [shipments, setShipments] = useState<DispatchShipment[]>([]);
  const [drivers, setDrivers] = useState<AvailableDriver[]>([]);
  const [shipmentTotal, setShipmentTotal] = useState<number | null>(null);
  const [shipmentOffset, setShipmentOffset] = useState(0);
  const [queueLoading, setQueueLoading] = useState(true);
  const [driversLoading, setDriversLoading] = useState(true);
  const [queueError, setQueueError] = useState("");
  const [driversError, setDriversError] = useState("");
  const [revision, setRevision] = useState(0);
  const queueRequest = useRef(0);
  const driverRequest = useRef(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!enabled || !token.trim()) return;
    const controller = new AbortController();
    const request = ++queueRequest.current;
    const current = () =>
      !controller.signal.aborted && request === queueRequest.current;
    async function load() {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      setQueueLoading(true);
      setQueueError("");
      try {
        const response = await apiFetch(
          `/api/v1/shipments?limit=${DISPATCH_LIMIT}&offset=${shipmentOffset}&status=CREATED`,
          {
            signal: controller.signal,
            headers: { Authorization: `Bearer ${token.trim()}` },
          },
        );
        const page = await response.json();
        if (!current()) return;
        if (!response.ok)
          throw new Error(page.message || "Không thể tải hàng chờ.");
        setShipmentTotal(page.total ?? 0);
        if (page.data.length === 0 && shipmentOffset > 0)
          setShipmentOffset(
            Math.max(
              0,
              Math.floor(((page.total ?? 0) - 1) / DISPATCH_LIMIT) *
                DISPATCH_LIMIT,
            ),
          );
        else setShipments(page.data);
      } catch (error) {
        if (current()) {
          setShipments([]);
          setShipmentTotal(null);
          setQueueError(
            error instanceof Error ? error.message : "Không thể tải hàng chờ.",
          );
        }
      } finally {
        if (current()) setQueueLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [apiFetch, token, enabled, shipmentOffset, refreshKey, revision]);
  useEffect(() => {
    if (!enabled || !token.trim()) return;
    const controller = new AbortController();
    const request = ++driverRequest.current;
    const current = () =>
      !controller.signal.aborted && request === driverRequest.current;
    async function load() {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      setDriversLoading(true);
      setDriversError("");
      try {
        const all: AvailableDriver[] = [];
        let offset = 0;
        let total = 1;
        while (offset < total) {
          const response = await apiFetch(
            `/api/v1/drivers/available?limit=100&offset=${offset}`,
            {
              signal: controller.signal,
              headers: { Authorization: `Bearer ${token.trim()}` },
            },
          );
          const page = await response.json();
          if (!current()) return;
          if (!response.ok)
            throw new Error(page.message || "Không thể tải danh sách tài xế.");
          all.push(...page.data);
          total = page.total;
          offset +=
            Number.isInteger(page.limit) && page.limit > 0 && page.limit <= 100
              ? page.limit
              : 100;
        }
        setDrivers(all);
      } catch (error) {
        if (current()) {
          setDrivers([]);
          setDriversError(
            error instanceof Error
              ? error.message
              : "Không thể tải danh sách tài xế.",
          );
        }
      } finally {
        if (current()) setDriversLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [apiFetch, token, enabled, refreshKey, revision]);
  return {
    shipments,
    drivers,
    shipmentTotal,
    shipmentOffset,
    setShipmentOffset,
    queueLoading,
    driversLoading,
    queueError,
    driversError,
    reload,
  };
}
export type DispatchData = ReturnType<typeof useDispatchData>;
