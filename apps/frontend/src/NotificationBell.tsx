import { useEffect, useId, useRef, useState } from "react";
import { useSessionFetch } from "./auth-session";
import { formatDate } from "./ui-format";
import { Icon } from "./ui";

const PATH = "/api/v1/notifications";
const REFRESH_MS = 30_000;
const labels = {
  PICKED_UP: "Đã lấy hàng",
  IN_TRANSIT: "Đã bắt đầu vận chuyển",
  NEAR_DESTINATION: "Tài xế đang đến gần điểm giao",
  DELIVERED: "Đã giao hàng thành công",
};
type InboxItem = {
  id: string;
  kind: keyof typeof labels;
  shipmentId: string;
  trackingCode: string;
  occurredAt: string;
  readAt: string | null;
};
type Inbox = { data: InboxItem[]; unreadCount: number };

export function NotificationBell({ onNavigate }: { onNavigate: (route: string) => void }) {
  const apiFetch = useSessionFetch();
  const panelId = useId();
  const container = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [inbox, setInbox] = useState<Inbox>();
  const [loadError, setLoadError] = useState(false);
  const [writeError, setWriteError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (busy) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      await Promise.resolve();
      if (request.signal.aborted) return;
      try {
        if (document.visibilityState !== "hidden") {
          const response = await apiFetch(PATH, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]) });
          if (!response.ok) throw new Error();
          const inbox: Inbox = await response.json();
          if (!Array.isArray(inbox.data) || !Number.isInteger(inbox.unreadCount)) throw new Error();
          if (!request.signal.aborted) {
            setInbox(inbox);
            setLoadError(false);
          }
        }
      } catch {
        if (!request.signal.aborted) setLoadError(true);
      } finally {
        if (!request.signal.aborted) timer = setTimeout(() => void load(), REFRESH_MS);
      }
    }
    void load();
    return () => { request.abort(); clearTimeout(timer); };
  }, [apiFetch, busy, open, revision]);

  useEffect(() => {
    if (!open) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") { setOpen(false); button.current?.focus(); }
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  async function markRead(item?: InboxItem) {
    if (busy) return;
    setBusy(true);
    setWriteError(false);
    try {
      const response = await apiFetch(item ? `${PATH}/${item.id}/read` : `${PATH}/read-all`, {
        method: item ? "PATCH" : "POST", signal: AbortSignal.timeout(8000),
      });
      if (response.status !== 204) throw new Error();
      setInbox(current => current && ({
        data: current.data.map(row => !row.readAt && (!item || item.id === row.id)
          ? { ...row, readAt: new Date().toISOString() } : row),
        unreadCount: item ? Math.max(0, current.unreadCount - 1) : 0,
      }));
    } catch {
      setWriteError(true);
    } finally {
      setBusy(false);
    }
  }

  const unread = inbox?.unreadCount ?? 0;
  return <div className="notification-bell" ref={container}>
    <button type="button" ref={button} className="icon-button" aria-label={unread ? `Thông báo (${unread} chưa đọc)` : "Thông báo"}
      aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => setOpen(value => !value)}>
      <Icon name="bell" />
      {unread > 0 && <span className="notification-badge" aria-hidden="true">{unread > 99 ? "99+" : unread}</span>}
    </button>
    {open && <section className="notification-panel" id={panelId} aria-label="Thông báo gần đây">
      <div className="notification-heading">
        <strong>Thông báo</strong>
        <button type="button" className="text-button" disabled={!unread || busy} onClick={() => void markRead()}>
          Đánh dấu tất cả đã đọc
        </button>
      </div>
      {loadError && <p role="alert">Chưa thể tải thông báo. <button className="text-button" onClick={() => setRevision(v => v + 1)}>Thử lại</button></p>}
      {writeError && <p role="alert">Chưa thể cập nhật trạng thái đã đọc. Vui lòng thử lại.</p>}
      {!inbox && !loadError && <p role="status">Đang tải thông báo…</p>}
      {inbox && !inbox.data.length && <p>Chưa có thông báo.</p>}
      <ul>
        {inbox?.data.map(item => <li key={item.id} className={item.readAt ? "" : "notification-unread"}>
          <div>
            <strong>{labels[item.kind]}</strong>
            <a href={`#/shipments/${item.shipmentId}`} onClick={event => {
              event.preventDefault();
              setOpen(false);
              onNavigate(`/shipments/${item.shipmentId}`);
            }}>{item.trackingCode}</a>
            <time dateTime={item.occurredAt}>{formatDate(item.occurredAt)}</time>
          </div>
          {!item.readAt && <button type="button" className="text-button" disabled={busy} onClick={() => void markRead(item)}>Đánh dấu đã đọc</button>}
        </li>)}
      </ul>
    </section>}
  </div>;
}
