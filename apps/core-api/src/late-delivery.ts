const terminalStatuses = new Set(["DELIVERED", "FAILED_DELIVERY"]);

export type LateDeliveryInput = {
  currentStatus: string;
  estimatedDeliveryAt: Date | null;
  promisedDeliveryAt: Date | null;
};

export type LateDeliveryAssessment = {
  lateRisk: boolean;
  isOverdue: boolean;
};

export function evaluateLateDelivery(
  shipment: LateDeliveryInput,
  now: Date
): LateDeliveryAssessment {
  const isTerminal = terminalStatuses.has(shipment.currentStatus);
  const promisedDeliveryAt = shipment.promisedDeliveryAt;

  if (isTerminal || !promisedDeliveryAt) {
    return { lateRisk: false, isOverdue: false };
  }

  return {
    lateRisk:
      shipment.estimatedDeliveryAt !== null &&
      shipment.estimatedDeliveryAt > promisedDeliveryAt,
    isOverdue: now > promisedDeliveryAt,
  };
}
