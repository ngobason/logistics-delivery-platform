import type { Shipment } from "./shipment-data";
import { EtaDisplay } from "./EtaDisplay";
import { Icon, StatusTag } from "./ui";
import { formatDate } from "./ui-format";
export function ShipmentTable({
  shipments,
  onOpen,
  compact = false,
}: {
  shipments: Shipment[];
  onOpen: (id: string) => void;
  compact?: boolean;
}) {
  return (
    <div className={`table-container ${compact ? "recent-table" : ""}`}>
      <table className="shipment-table">
        <thead>
          <tr>
            <th>Mã vận đơn</th>
            <th>Người nhận</th>
            <th>Trạng thái</th>
            {!compact && <th>Tài xế</th>}
            <th>Ngày tạo</th>
            <th>
              <span className="sr-only">Chi tiết</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {shipments.map((shipment) => (
            <tr key={shipment.id}>
              <td data-label="Mã vận đơn">
                <button
                  className="tracking-code text-button"
                  onClick={() => onOpen(shipment.id)}
                >
                  {shipment.trackingCode}
                </button>
              </td>
              <td data-label="Người nhận">
                {shipment.recipientName}
                {!compact && (
                  <small className="cell-note">{shipment.recipientPhone}</small>
                )}
              </td>
              <td data-label="Trạng thái">
                <StatusTag status={shipment.currentStatus} />
                {!compact &&
                  (shipment.estimatedDeliveryAt ||
                    shipment.etaSource !== undefined) && (
                    <div className="route-note">
                      <EtaDisplay {...shipment} />
                    </div>
                  )}
              </td>
              {!compact && (
                <td data-label="Tài xế">
                  {shipment.driverId ? "Đã phân công" : "Chưa phân công"}
                </td>
              )}
              <td data-label="Ngày tạo">
                <time>{formatDate(shipment.createdAt)}</time>
              </td>
              <td>
                <button
                  className="text-button view-button"
                  onClick={() => onOpen(shipment.id)}
                >
                  Xem
                  <Icon name="arrow" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
