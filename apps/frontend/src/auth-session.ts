import { createContext, useContext } from "react";
import type { ProtectedFetch } from "./protected-fetch";

export type { ProtectedFetch } from "./protected-fetch";

const roles = ["CUSTOMER", "DRIVER", "DISPATCHER", "ADMIN"] as const;
export type SessionUser = { id: string; fullName: string; role: typeof roles[number] };
export type Session = { accessToken: string; user: SessionUser; expiresAt: number; controller: AbortController };

export const SessionFetch = createContext<ProtectedFetch>((path, init) => fetch(path, init));
export function useSessionFetch() {
  return useContext(SessionFetch);
}

export function createSessionFetch(session: Session, invalidate: (session: Session) => void): ProtectedFetch {
  return async (path, init) => {
    if (!path.startsWith("/api/v1/")) throw new Error("Invalid protected API path");
    if (Date.now() >= session.expiresAt) invalidate(session);
    const sessionSignal = session.controller.signal;
    const signal = init?.signal ? AbortSignal.any([sessionSignal, init.signal]) : sessionSignal;
    signal.throwIfAborted();
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${session.accessToken}`);
    const response = await fetch(path, { ...init, headers, signal, redirect: "error", cache: "no-store" });
    signal.throwIfAborted();
    if (Date.now() >= session.expiresAt || response.status === 401) {
      invalidate(session);
      sessionSignal.throwIfAborted();
    }
    return response;
  };
}

export async function login(email: string, password: string, signal: AbortSignal): Promise<Session> {
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch("/api/v1/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Browser-Session": "1" },
      body: JSON.stringify({ email, password }), signal, redirect: "error", cache: "no-store",
    });
  } catch {
    throw new Error("Không thể kết nối. Vui lòng thử lại.");
  }
  if (response.status === 429) {
    const retry = response.headers.get("Retry-After");
    const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : 0;
    throw new Error(seconds > 0 && Number.isSafeInteger(seconds)
      ? `Quá nhiều lần đăng nhập. Thử lại sau ${seconds} giây.`
      : "Quá nhiều lần đăng nhập. Vui lòng thử lại sau.");
  }
  if (response.status === 401) throw new Error("Email hoặc mật khẩu không đúng.");
  if (response.status === 400 || response.status === 413) throw new Error("Email hoặc mật khẩu không hợp lệ.");
  if (response.status !== 200) throw new Error("Dịch vụ đăng nhập tạm thời không khả dụng.");

  return readSession(response, startedAt);
}

function browserSessionRequest(action: "session" | "logout", signal?: AbortSignal) {
  return fetch(`/api/v1/auth/${action}`, {
    method: "POST", headers: { "X-Browser-Session": "1" }, signal,
    credentials: "same-origin", redirect: "error", cache: "no-store",
  });
}

export async function restoreSession(signal: AbortSignal) {
  const startedAt = Date.now();
  const response = await browserSessionRequest("session", signal);
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("Không thể khôi phục phiên đăng nhập.");
  return readSession(response, startedAt);
}

export async function logoutBrowserSession() {
  const response = await browserSessionRequest("logout", AbortSignal.timeout(5000));
  if (response.status !== 204) throw new Error("Không thể đăng xuất.");
}

async function readSession(response: Response, startedAt: number): Promise<Session> {
  const body = await response.json().catch(() => null) as {
    accessToken?: unknown; tokenType?: unknown; expiresIn?: unknown; user?: Partial<SessionUser>;
  } | null;
  if (typeof body?.accessToken !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(body.accessToken) ||
      body.tokenType !== "Bearer" || typeof body.expiresIn !== "number" || !Number.isSafeInteger(body.expiresIn) ||
      body.expiresIn <= 0 || body.expiresIn > 1800 ||
      typeof body.user?.id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.user.id) ||
      typeof body.user.fullName !== "string" || !body.user.fullName.trim() ||
      !body.user.role || !roles.includes(body.user.role)) {
    throw new Error("Phản hồi đăng nhập không hợp lệ.");
  }
  const expiresAt = startedAt + body.expiresIn * 1000;
  if (Date.now() >= expiresAt) throw new Error("Phiên đăng nhập đã hết hạn. Vui lòng thử lại.");
  return { accessToken: body.accessToken, expiresAt, controller: new AbortController(),
    user: { id: body.user.id, fullName: body.user.fullName, role: body.user.role } };
}
