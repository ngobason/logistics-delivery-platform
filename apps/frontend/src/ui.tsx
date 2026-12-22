import type { ReactNode } from "react";
import { statusLabels, type ShipmentStatus } from "./shipment-status";

const paths: Record<string, ReactNode> = {
  bell: <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0" />,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></>,
  overview: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </>
  ),
  box: (
    <>
      <path d="m12 3 9 5v9l-9 5-9-5V8Z" />
      <path d="m3 8 9 5 9-5M12 13v9M7.5 5.5l9 5" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  dispatch: <path d="M4 6h12m-4-4 4 4-4 4M20 18H8m4-4-4 4 4 4" />,
  drivers: (
    <>
      <circle cx="9" cy="7" r="3" />
      <path d="M3 20v-2a6 6 0 0 1 12 0v2M16 4a3 3 0 0 1 0 6m2 4a5 5 0 0 1 3 5" />
    </>
  ),
  truck: (
    <>
      <path d="M2 5h12v12H2ZM14 10h4l4 4v3h-8" />
      <circle cx="6" cy="18" r="2" />
      <circle cx="18" cy="18" r="2" />
    </>
  ),
  check: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8 12 3 3 5-6" />
    </>
  ),
  failed: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m9 9 6 6m0-6-6 6" />
    </>
  ),
  logout: (
    <>
      <path d="M9 3H4v18h5M10 12h11m-4-4 4 4-4 4" />
    </>
  ),
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  arrow: <path d="m9 5 7 7-7 7" />,
  back: <path d="m10 5-7 7 7 7M3 12h18" />,
  refresh: (
    <>
      <path d="M20 7v5h-5M4 17v-5h5" />
      <path d="M6 6a8 8 0 0 1 13 3M5 15a8 8 0 0 0 13 3" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: (
    <>
      <path d="m3 3 18 18M9 5a11 11 0 0 1 13 7 17 17 0 0 1-3 4M6 6a17 17 0 0 0-4 6s3 7 10 7a12 12 0 0 0 4-1" />
      <path d="M10 10a3 3 0 0 0 4 4" />
    </>
  ),
};
export function Icon({
  name,
  className = "",
}: {
  name: string;
  className?: string;
}) {
  return (
    <svg
      className={`icon ${className}`}
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] ?? paths.box}
    </svg>
  );
}
export function Logo() {
  return (
    <svg
      className="logo"
      width="38"
      height="38"
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="m23 5 13 7.5v15L23 35 10 27.5v-15L23 5Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="m10 12.5 13 7.7 13-7.7M23 20.2V35M16.5 8.8l13 7.5v7"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M2 17h5M0 23h7"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
export function Brand() {
  return (
    <span className="brand">
      <Logo />
      <span className="brand-name">
        Logistics <span>&amp; Delivery</span>
      </span>
    </span>
  );
}
export function StatusTag({ status }: { status: ShipmentStatus }) {
  return (
    <span className={`status-tag status-${status.toLowerCase()}`}>
      {statusLabels[status]}
    </span>
  );
}
export function Initials({ name }: { name: string }) {
  return (
    <span className="avatar" aria-hidden="true">
      {name
        .trim()
        .split(/\s+/)
        .slice(-2)
        .map((part) => part[0])
        .join("")}
    </span>
  );
}
export function Journey({
  pickup,
  dropoff,
}: {
  pickup: string;
  dropoff: string;
}) {
  return (
    <div className="journey-addresses">
      <div>
        <i aria-hidden="true" />
        <span>
          <small>Lấy hàng</small>
          {pickup}
        </span>
      </div>
      <div>
        <i aria-hidden="true" />
        <span>
          <small>Giao hàng</small>
          {dropoff}
        </span>
      </div>
    </div>
  );
}
