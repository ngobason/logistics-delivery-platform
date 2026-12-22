import { useEffect, useEffectEvent, useState } from "react";
import { fetchDeliveryRoute, isCoordinates, type Coordinates, type DeliveryRoute } from "./delivery-route";
import { externalProvidersEnabled } from "./external-providers";

type RouteState = { key: string; route: DeliveryRoute | null; error: string };
const endpoint = import.meta.env.VITE_ROUTING_URL ?? "https://router.project-osrm.org/route/v1/driving";
const unavailableByPolicy = "Dịch vụ tìm đường không khả dụng theo chính sách truy cập hiện tại. GPS và ETA vẫn được cập nhật.";

export function useDeliveryRoute(origin: Coordinates | null | undefined,
  destination: Coordinates | null | undefined, complete: boolean) {
  const [state, setState] = useState<RouteState | null>(null);
  const canRoute = isCoordinates(origin) && isCoordinates(destination) && !complete;
  const providersEnabled = externalProvidersEnabled();
  const enabled = providersEnabled && canRoute;
  const latitude = destination?.latitude;
  const longitude = destination?.longitude;
  const key = `${latitude},${longitude}`;
  const latestOrigin = useEffectEvent(() => origin);

  useEffect(() => {
    if (!enabled || latitude === undefined || longitude === undefined) return;
    const target = { latitude, longitude };
    const controller = new AbortController();
    let inFlight = false;
    let blocked = false;
    let lastOrigin: Coordinates | undefined;

    async function refresh() {
      const current = latestOrigin();
      if (!isCoordinates(current) || inFlight || blocked || controller.signal.aborted) return;
      // Ignore GPS jitter. Recalculate at most once per 15 seconds after moving 30 m.
      if (lastOrigin && Math.hypot((current.latitude - lastOrigin.latitude) * 111_320,
        (current.longitude - lastOrigin.longitude) * 111_320 * Math.cos(current.latitude * Math.PI / 180)) < 30) return;
      inFlight = true;
      try {
        const route = await fetchDeliveryRoute(current, target, endpoint,
          AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]));
        if (!controller.signal.aborted && !blocked) {
          lastOrigin = { latitude: current.latitude, longitude: current.longitude };
          setState({ key, route, error: "" });
        }
      } catch (error) {
        if (!controller.signal.aborted && !blocked) {
          lastOrigin = undefined;
          setState({ key, route: null, error: error instanceof Error && error.name !== "TimeoutError"
            ? error.message : "Không tải được đường đi dự kiến. Hệ thống sẽ thử lại." });
        }
      } finally { inFlight = false; }
    }

    const policyBlocked = (event: SecurityPolicyViolationEvent) => {
      if (!event.effectiveDirective.startsWith("connect-src") || event.disposition === "report") return;
      let routeOrigin: string;
      try { routeOrigin = new URL(endpoint, location.href).origin; } catch { return; }
      if (!event.blockedURI.startsWith(routeOrigin)) return;
      blocked = true;
      setState({ key, route: null, error: unavailableByPolicy });
    };
    document.addEventListener("securitypolicyviolation", policyBlocked);

    // Defer the initial call so StrictMode's first effect can clean up without a duplicate request.
    const initial = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), 15_000);
    return () => { controller.abort(); clearTimeout(initial); clearInterval(timer); document.removeEventListener("securitypolicyviolation", policyBlocked); };
  }, [enabled, latitude, longitude, key]);

  return enabled ? { route: state?.key === key ? state.route : null,
    error: state?.key === key ? state.error : "", loading: state?.key !== key } :
    { route: null, error: canRoute && !providersEnabled ? unavailableByPolicy : "", loading: false };
}
