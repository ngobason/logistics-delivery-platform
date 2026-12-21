import { useEffect, useRef, useState, type ReactNode } from "react";
import { Brand, Icon, Initials } from "./ui";
import { roleLabels } from "./ui-format";
import type { SessionUser } from "./auth-session";

export type NavigationItem = {
  label: string;
  icon: string;
  href: string;
  group: string;
  badge?: number | null;
  selected: boolean;
};
export function WorkspaceShell({
  user,
  items,
  title,
  detailCode,
  onNavigate,
  onLogout,
  children,
}: {
  user: SessionUser;
  items: NavigationItem[];
  title: string;
  detailCode?: string;
  onNavigate: (href: string) => void;
  onLogout: () => void;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(
    () => window.innerWidth >= 768 && window.innerWidth < 1024,
  );
  const [drawer, setDrawer] = useState(false);
  const sidebar = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const resize = () => {
      if (window.innerWidth >= 768) setDrawer(false);
      setCollapsed(window.innerWidth >= 768 && window.innerWidth < 1024);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useEffect(() => {
    if (!drawer) return;
    const previous = document.body.style.overflow;
    const openerElement = opener.current;
    document.body.style.overflow = "hidden";
    const links = () =>
      Array.from(
        sidebar.current?.querySelectorAll<HTMLElement>(
          "a[href], button:not([disabled])",
        ) ?? [],
      ).filter((el) => !el.hidden);
    links()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setDrawer(false);
      }
      if (event.key !== "Tab") return;
      const elements = links();
      const first = elements[0];
      const last = elements.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", trap);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", trap);
      openerElement?.focus();
    };
  }, [drawer]);
  useEffect(() => {
    const observer = new ResizeObserver(() =>
      window.dispatchEvent(new Event("workspace-resize")),
    );
    if (workspace.current) observer.observe(workspace.current);
    return () => observer.disconnect();
  }, []);
  const groups = [...new Set(items.map((item) => item.group))];
  return (
    <div
      className={`workspace-shell ${collapsed ? "sidebar-collapsed" : ""} ${drawer ? "drawer-open" : ""}`}
    >
      <a
        className="skip-link"
        href="#workspace-content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("workspace-content")?.focus();
        }}
      >
        Đến nội dung chính
      </a>
      {drawer && (
        <div
          className="drawer-backdrop"
          aria-hidden="true"
          onClick={() => setDrawer(false)}
        />
      )}
      <aside
        ref={sidebar}
        className="sidebar"
        id="workspace-menu"
        role={drawer ? "dialog" : undefined}
        aria-modal={drawer || undefined}
        aria-label="Điều hướng chính"
      >
        <div className="sidebar-brand">
          <Brand />
          <button
            className="icon-button drawer-close"
            aria-label="Đóng menu"
            onClick={() => setDrawer(false)}
          >
            <Icon name="close" />
          </button>
        </div>
        <nav>
          {groups.map((group) => (
            <div className="nav-group" key={group}>
              <p className="nav-group-label">{group}</p>
              {items
                .filter((item) => item.group === group)
                .map((item) => (
                  <a
                    key={item.label}
                    href={`#${item.href}`}
                    className={`nav-item ${item.selected ? "selected" : ""}`}
                    aria-current={item.selected ? "page" : undefined}
                    aria-label={item.label}
                    title={item.label}
                    onClick={(event) => {
                      event.preventDefault();
                      onNavigate(item.href);
                      setDrawer(false);
                    }}
                  >
                    <Icon name={item.icon} />
                    <span className="nav-label">{item.label}</span>
                    {item.badge != null && (
                      <span
                        className="nav-badge"
                        aria-label={`${item.badge} vận đơn chờ`}
                      >
                        {item.badge}
                      </span>
                    )}
                  </a>
                ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <a
            className={`nav-item ${title === "Tài khoản của tôi" ? "selected" : ""}`}
            href="#/account"
            aria-label="Tài khoản của tôi"
            aria-current={title === "Tài khoản của tôi" ? "page" : undefined}
            title="Tài khoản của tôi"
            onClick={(event) => {
              event.preventDefault();
              onNavigate("/account");
              setDrawer(false);
            }}
          >
            <Icon name="drivers" />
            <span className="nav-label">Tài khoản của tôi</span>
          </a>
          <button
            className="nav-item"
            onClick={onLogout}
            title="Đăng xuất"
            aria-label="Đăng xuất"
          >
            <Icon name="logout" />
            <span className="nav-label">Đăng xuất</span>
          </button>
          <span className="sidebar-caption">Logistics &amp; Delivery</span>
        </div>
      </aside>
      <div
        className="workspace-main"
        ref={workspace}
        inert={drawer || undefined}
      >
        <header className="topbar">
          <div className="topbar-start">
            <button
              ref={opener}
              type="button"
              className="icon-button"
              aria-label={
                drawer ? "Đóng menu điều hướng" : "Thu mở menu điều hướng"
              }
              aria-expanded={window.innerWidth < 768 ? drawer : !collapsed}
              aria-controls="workspace-menu"
              onClick={() => {
                if (window.innerWidth < 768) setDrawer((value) => !value);
                else setCollapsed((value) => !value);
              }}
            >
              <Icon name="menu" />
            </button>
            <nav className="breadcrumb" aria-label="Đường dẫn">
              <span>Vận hành</span>
              <Icon name="arrow" />
              <span>{title}</span>
              {detailCode && (
                <>
                  <Icon name="arrow" />
                  <strong>{detailCode}</strong>
                </>
              )}
            </nav>
          </div>
          <button
            type="button"
            className="user-profile"
            aria-label="Mở tài khoản của tôi"
            title="Tài khoản của tôi"
            onClick={() => onNavigate("/account")}
          >
            <Initials name={user.fullName} />
            <div>
              <strong>{user.fullName}</strong>
              <span>{roleLabels[user.role]}</span>
            </div>
          </button>
        </header>
        <main
          className="workspace-content"
          id="workspace-content"
          tabIndex={-1}
        >
          {children}
        </main>
        <footer className="workspace-footer">
          Logistics &amp; Delivery{" "}
          <span>Vận hành thông suốt, kết nối mọi hành trình.</span>
        </footer>
      </div>
    </div>
  );
}
