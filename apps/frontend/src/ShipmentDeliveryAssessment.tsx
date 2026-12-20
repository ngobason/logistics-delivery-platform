import "./ShipmentDeliveryAssessment.css";
import { EtaDisplay } from "./EtaDisplay";
import { formatDeliveryDate, type EtaMetadata } from "./eta-presentation";

type Props = EtaMetadata & {
  promisedDeliveryAt: string | null;
  estimatedDeliveryAt: string | null;
  lateRisk: boolean;
  isOverdue: boolean;
  currentStatus?: string;
};

export function ShipmentDeliveryAssessment({
  promisedDeliveryAt,
  estimatedDeliveryAt,
  lateRisk,
  isOverdue,
  etaSource,
  etaObservedAt,
  currentStatus,
}: Props) {
  return (
    <section className="delivery-assessment" aria-label="Thời gian giao hàng">
      <h4>Thời gian giao hàng</h4>
      <dl>
        <div>
          <dt>Thời gian giao cam kết</dt>
          <dd>{formatDeliveryDate(promisedDeliveryAt)}</dd>
        </div>
        <div>
          <dt>Thời gian giao dự kiến (ETA)</dt>
          <dd><EtaDisplay estimatedDeliveryAt={estimatedDeliveryAt} etaSource={etaSource} etaObservedAt={etaObservedAt} currentStatus={currentStatus} /></dd>
        </div>
      </dl>
      <ul className="delivery-assessment-alerts" aria-label="Cảnh báo giao hàng">
        <li className={lateRisk ? "delivery-alert delivery-alert-active" : "delivery-alert"}>
          Nguy cơ giao trễ: {lateRisk ? "Có" : "Không"}
        </li>
        <li className={isOverdue ? "delivery-alert delivery-alert-active" : "delivery-alert"}>
          Đã quá hạn: {isOverdue ? "Có" : "Không"}
        </li>
      </ul>
    </section>
  );
}
