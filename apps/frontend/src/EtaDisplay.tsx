import { useEffect, useState } from "react";
import {
  etaPresentation,
  formatDeliveryDate,
  type EtaFields,
} from "./eta-presentation";

export function EtaDisplay({
  now,
  showObservation = false,
  ...eta
}: EtaFields & { now?: number; showObservation?: boolean }) {
  const [clock, setClock] = useState(Date.now);
  const needsClock =
    now === undefined &&
    eta.etaSource !== undefined &&
    eta.estimatedDeliveryAt !== null &&
    eta.currentStatus !== "DELIVERED" &&
    eta.currentStatus !== "FAILED_DELIVERY";
  useEffect(() => {
    if (!needsClock) return;
    const immediate = setTimeout(() => setClock(Date.now()), 0);
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => {
      clearTimeout(immediate);
      clearInterval(timer);
    };
  }, [needsClock, eta.etaObservedAt]);
  const display = etaPresentation(eta, now ?? clock);
  if (display.label === "ETA chưa khả dụng")
    return <span className="route-note">ETA chưa khả dụng</span>;
  return (
    <span>
      <span>{display.text}</span>
      {display.label && (
        <>
          {" "}
          · <span className="route-note">{display.label}</span>
        </>
      )}
      {showObservation &&
        display.label &&
        display.label !== "ETA chưa khả dụng" &&
        eta.etaObservedAt && (
          <span className="route-note">
            {" "}
            (GPS lúc {formatDeliveryDate(eta.etaObservedAt)})
          </span>
        )}
    </span>
  );
}
