import { useEffect, useRef, useState, type FormEvent } from "react";
import { login, type Session } from "./auth-session";

export function LoginForm({ onLogin, notice }: { onLogin: (session: Session) => void; notice: string }) {
  const pendingRequest = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => () => {
    pendingRequest.current?.abort();
    pendingRequest.current = null;
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingRequest.current) return;
    const fields = new FormData(event.currentTarget);
    const password = fields.get("password");
    const email = fields.get("email");
    if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password || [...password].length > 128) {
      setError("Hãy nhập email hợp lệ và mật khẩu tối đa 128 ký tự.");
      return;
    }
    const controller = new AbortController();
    pendingRequest.current = controller;
    setPending(true);
    setError("");
    try {
      const session = await login(email.trim(), password, controller.signal);
      if (pendingRequest.current === controller && !controller.signal.aborted) onLogin(session);
    } catch (caught) {
      if (pendingRequest.current === controller) setError(caught instanceof Error ? caught.message : "Đăng nhập thất bại.");
    } finally {
      if (pendingRequest.current === controller) {
        pendingRequest.current = null;
        setPending(false);
      }
    }
  }

  return <section className="auth-panel" aria-labelledby="login-heading">
    <h2 id="login-heading">Đăng nhập</h2>
    {notice && !error && <p role="status">{notice}</p>}
    <form onSubmit={submit} aria-busy={pending}>
      <div className="auth-controls login-fields">
        <label>Email<input name="email" type="email" autoComplete="username" maxLength={255} required disabled={pending} /></label>
        <label>Mật khẩu<input name="password" type="password" autoComplete="current-password" required disabled={pending} /></label>
        <button type="submit" disabled={pending}>{pending ? "Đang đăng nhập…" : "Đăng nhập"}</button>
      </div>
      {error && <p className="error-message" role="alert">{error}</p>}
    </form>
  </section>;
}
