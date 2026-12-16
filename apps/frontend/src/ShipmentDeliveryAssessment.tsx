import "./ShipmentDeliveryAssessment.css";

type Props = {
  promisedDeliveryAt: string | null;
  estimatedDeliveryAt: string | null;
  lateRisk: boolean;
  isOverdue: boolean;
};

function formatDate(value: string | null): string {
  if (!value) return "Chưa có dữ liệu";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Chưa có dữ liệu" : date.toLocaleString("vi-VN");
}

export function ShipmentDeliveryAssessment({
  promisedDeliveryAt,
  estimatedDeliveryAt,
  lateRisk,
  isOverdue,
}: Props) {
  return (
    <section className="delivery-assessment" aria-label="Thời gian giao hàng">
      <h4>Thời gian giao hàng</h4>
      <dl>
        <div>
          <dt>Thời gian giao cam kết</dt>
          <dd>{formatDate(promisedDeliveryAt)}</dd>
        </div>
        <div>
          <dt>Thời gian giao dự kiến (ETA)</dt>
          <dd>{formatDate(estimatedDeliveryAt)}</dd>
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
