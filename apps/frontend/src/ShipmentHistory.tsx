import { useSessionFetch } from "./auth-session";
import { useEffect, useRef, useState } from "react";
import { statusLabels, type ShipmentStatus } from "./shipment-status";

const PAGE_SIZE = 20;

type HistoryEvent = {
  eventId: string;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  occurredAt: string;
  reason: string | null;
};

type ShipmentHistoryPage = {
  shipmentId: string;
  events: HistoryEvent[];
  total: number;
  limit: number;
  offset: number;
};

type Props = {
  shipmentId: string;
  shipmentVersion?: number;
  token: string;
  onAccessLost?: () => void;
};

function orderSameTimestamp(events: HistoryEvent[]): HistoryEvent[] {
  const pending = [...events];
  const ordered: HistoryEvent[] = [];

  while (pending.length > 0) {
    const nextIndex = pending.findIndex((candidate) =>
      candidate.fromStatus === null || !pending.some((previous) =>
        previous !== candidate &&
        previous.toStatus !== null &&
        previous.toStatus === candidate.fromStatus,
      ),
    );

    // If transitions form an ambiguous cycle, retain the API's stable order.
    if (nextIndex < 0) return [...ordered, ...pending];
    ordered.push(pending.splice(nextIndex, 1)[0]);
  }

  return ordered;
}

function orderHistoryEvents(events: HistoryEvent[]): HistoryEvent[] {
  const chronological = [...events].sort(
    (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
  );
  const ordered: HistoryEvent[] = [];

  for (let start = 0; start < chronological.length;) {
    const timestamp = Date.parse(chronological[start].occurredAt);
    let end = start + 1;
    while (
      end < chronological.length &&
      Date.parse(chronological[end].occurredAt) === timestamp
    ) end += 1;

    ordered.push(...orderSameTimestamp(chronological.slice(start, end)));
    start = end;
  }

  return ordered;
}

const eventLabels: Record<string, string> = {
  SHIPMENT_CREATED: "Đã tạo vận đơn",
  DRIVER_ASSIGNED: "Đã phân công tài xế",
  SHIPMENT_STATUS_CHANGED: "Thiếu thông tin thay đổi trạng thái",
  SHIPMENT_ETA_UPDATED: "Cập nhật thời gian giao dự kiến",
  SHIPMENT_LATE_RISK: "Cảnh báo nguy cơ giao trễ",
  DRIVER_APPROACHING: "Tài xế đang đến gần điểm giao",
  NOTIFICATION_NEAR_DESTINATION: "Thông báo tài xế đến gần điểm giao",
  NOTIFICATION_LATE_RISK: "Thông báo nguy cơ giao trễ",
};

function formatStatus(value: string): string {
  return statusLabels[value as ShipmentStatus] ?? "Chưa xác định";
}

function describeEvent(event: HistoryEvent): string {
  if (event.fromStatus && event.toStatus && event.fromStatus !== event.toStatus) {
    return `${formatStatus(event.fromStatus)} → ${formatStatus(event.toStatus)}`;
  }
  if (event.toStatus) {
    return event.eventType === "SHIPMENT_CREATED" && !event.fromStatus
      ? eventLabels.SHIPMENT_CREATED
      : `Trạng thái: ${formatStatus(event.toStatus)}`;
  }
  if (event.fromStatus) return `Trạng thái trước đó: ${formatStatus(event.fromStatus)}`;
  return Object.hasOwn(eventLabels, event.eventType)
    ? eventLabels[event.eventType]
    : "Sự kiện chưa có mô tả";
}

async function readError(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as {
    message?: string;
  };
  return body.message || `Không thể tải lịch sử (HTTP ${response.status})`;
}

export function ShipmentHistory({ shipmentId, shipmentVersion, token, onAccessLost }: Props) {
  const apiFetch = useSessionFetch();
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<ShipmentHistoryPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const accessLostCallback = useRef(onAccessLost);
  useEffect(() => { accessLostCallback.current = onAccessLost; }, [onAccessLost]);
  const requestIdRef = useRef(0);

  useEffect(() => {
    const requestId = ++requestIdRef.current;
    const controller = new AbortController();
    const isCurrent = () => requestId === requestIdRef.current;

    const params = new URLSearchParams({
      limit: String(PAGE_SIZE),
      offset: String(offset),
    });

    void (async () => {
      await Promise.resolve();
      if (!isCurrent()) return;
      setLoading(true);
      setError("");
      setPage(null);

      try {
        const response = await apiFetch(
          `/api/v1/shipments/${encodeURIComponent(shipmentId)}/history?${params}`,
          {
            headers: { Authorization: `Bearer ${token.trim()}` },
            signal: controller.signal,
          },
        );

        if (!isCurrent() || controller.signal.aborted) return;
        if ([401, 403, 404].includes(response.status)) accessLostCallback.current?.();
        if (!response.ok) throw new Error(await readError(response));
        const result = (await response.json()) as ShipmentHistoryPage;
        if (!isCurrent()) return;
        setPage(result);
      } catch (caught) {
        if (!isCurrent() || controller.signal.aborted) return;
        setError(
          caught instanceof Error ? caught.message : "Không thể tải lịch sử.",
        );
      } finally {
        if (isCurrent()) setLoading(false);
      }
    })();

    return () => {
      controller.abort();
      requestIdRef.current += 1;
    };
  }, [apiFetch, shipmentId, shipmentVersion, token, offset, revision]);

  const total = page?.total ?? 0;
  const hasPrevious = offset > 0;
  const hasNext = offset + PAGE_SIZE < total;

  return (
    <section className="shipment-history" aria-label="Lịch sử vận đơn">
      <div className="shipment-history-heading">
        <h4>Lịch sử vận đơn</h4>
        {!loading && !error && <span>{total} sự kiện</span>}
      </div>

      {loading && <p role="status">Đang tải lịch sử...</p>}
      {!loading && error && (
        <p className="error-message" role="alert">{error}<button className="text-button" onClick={() => setRevision(value => value + 1)}>Thử lại</button></p>
      )}
      {!loading && !error && page?.events.length === 0 && (
        <p className="shipment-history-empty">Chưa có sự kiện lịch sử.</p>
      )}
      {!loading && !error && page && page.events.length > 0 && (
        <>
          <ol className="shipment-history-timeline">
            {orderHistoryEvents(page.events).map((event) => (
              <li key={event.eventId}>
                <time dateTime={event.occurredAt}>
                  {new Date(event.occurredAt).toLocaleString("vi-VN")}
                </time>
                <p className="shipment-history-transition">
                  {describeEvent(event)}
                </p>
                {event.reason && (
                  <p className="shipment-history-reason">
                    Lý do giao thất bại: {event.reason}
                  </p>
                )}
              </li>
            ))}
          </ol>
          <nav className="shipment-history-pagination" aria-label="Phân trang lịch sử">
            <span>
              {offset + 1}–{Math.min(offset + page.events.length, total)} / {total}
            </span>
            <div>
              <button
                type="button"
                className="secondary-button"
                disabled={loading || !hasPrevious}
                onClick={() => setOffset((current) => Math.max(0, current - PAGE_SIZE))}
              >
                Trước
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={loading || !hasNext}
                onClick={() => setOffset((current) => current + PAGE_SIZE)}
              >
                Sau
              </button>
            </div>
          </nav>
        </>
      )}
    </section>
  );
}
