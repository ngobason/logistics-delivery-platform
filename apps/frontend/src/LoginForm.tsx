import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { login, type Session } from "./auth-session";
import { Brand, Icon } from "./ui";

export function LoginForm({
  onLogin,
  notice,
}: {
  onLogin: (session: Session) => void;
  notice: string;
}) {
  const pendingRequest = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  useLayoutEffect(
    () => () => {
      pendingRequest.current?.abort();
      pendingRequest.current = null;
    },
    [],
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingRequest.current) return;
    const fields = new FormData(event.currentTarget);
    const password = fields.get("password");
    const email = fields.get("email");
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email.trim() ||
      !password ||
      [...password].length > 128
    ) {
      setError("Hãy nhập email hợp lệ và mật khẩu tối đa 128 ký tự.");
      return;
    }
    const controller = new AbortController();
    pendingRequest.current = controller;
    setPending(true);
    setError("");
    try {
      const session = await login(email.trim(), password, controller.signal);
      if (pendingRequest.current === controller && !controller.signal.aborted)
        onLogin(session);
    } catch (caught) {
      if (pendingRequest.current === controller)
        setError(
          caught instanceof Error ? caught.message : "Đăng nhập thất bại.",
        );
    } finally {
      if (pendingRequest.current === controller) {
        pendingRequest.current = null;
        setPending(false);
      }
    }
  }

  return (
    <main className="login-page">
      <section className="login-illustration" aria-label="Logistics & Delivery">
        <Brand />
        <svg
          className="parcel-illustration"
          viewBox="0 0 600 520"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <pattern
              id="dots"
              width="24"
              height="24"
              patternUnits="userSpaceOnUse"
            >
              <circle cx="2" cy="2" r="1" fill="white" opacity=".18" />
            </pattern>
            <linearGradient
              id="parcel"
              x1="200"
              y1="180"
              x2="380"
              y2="400"
              gradientUnits="userSpaceOnUse"
            >
              <stop stopColor="#F6DDB1" />
              <stop offset="1" stopColor="#C99A60" />
            </linearGradient>
          </defs>
          <rect
            x="32"
            y="32"
            width="536"
            height="456"
            rx="80"
            fill="url(#dots)"
          />
          <ellipse
            cx="307"
            cy="426"
            rx="146"
            ry="24"
            fill="#081A40"
            opacity=".22"
          />
          <path
            d="M95 350c-95-160 38-235 125-177s90-138 209-54 122 196 40 217"
            stroke="#9BBEFF"
            strokeWidth="2"
            strokeDasharray="7 9"
          />
          <circle
            cx="95"
            cy="350"
            r="16"
            fill="#2F69E9"
            stroke="#A9C6FF"
            strokeWidth="2"
          />
          <circle cx="95" cy="350" r="5" fill="white" />
          <path
            d="M469 358s-17-18-17-31a17 17 0 1 1 34 0c0 13-17 31-17 31Z"
            fill="#E1EDFF"
          />
          <circle cx="469" cy="327" r="5" fill="#275CD8" />
          <path
            d="m300 176 119 68v136l-119 68-119-68V244Z"
            fill="url(#parcel)"
          />
          <path d="m181 244 119 68 119-68-119-68Z" fill="#F6DDB1" />
          <path d="M300 312v136l119-68V244Z" fill="#BA8C56" />
          <path d="m227 218 119 68 26-15-119-68Z" fill="#FFF0D1" />
          <path d="m346 286 26-15v57l-26 15Z" fill="#E4C28D" />
          <path d="m207 334 48 28v34l-48-28Z" fill="#FFF5E7" />
          <path
            d="m216 350 28 16m-28-7 20 12"
            stroke="#9B7F60"
            strokeWidth="3"
          />
          <path
            d="M141 278h-34m34 22H82"
            stroke="#BBD3FF"
            strokeWidth="4"
            strokeLinecap="round"
          />
        </svg>
        <div className="illustration-copy">
          <span className="login-kicker">MỖI HÀNH TRÌNH, MỘT KẾT NỐI</span>
          <h1>
            Giao nhận nhịp nhàng.
            <br />
            Vận hành vững vàng.
          </h1>
          <p>Quản lý vận đơn và điều phối giao hàng</p>
        </div>
      </section>
      <section className="login-form-side">
        <div className="mobile-brand">
          <Brand />
        </div>
        <div className="login-form-wrap">
          <span className="login-kicker">CỔNG VẬN HÀNH</span>
          <h2 id="login-heading">Chào mừng trở lại</h2>
          <p className="login-intro">
            Đăng nhập để tiếp tục quản lý giao nhận.
          </p>
          {notice && !error && (
            <p className="session-notice" role="status">
              {notice}
            </p>
          )}
          <form
            onSubmit={submit}
            aria-busy={pending}
            aria-labelledby="login-heading"
          >
            <label className="form-field">
              Email
              <input
                name="email"
                type="email"
                autoComplete="username"
                placeholder="Nhập email của bạn"
                maxLength={255}
                required
                disabled={pending}
              />
            </label>
            <label className="form-field" htmlFor="login-password">
              Mật khẩu
            </label>
            <div className="password-input">
              <input
                id="login-password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                placeholder="Nhập mật khẩu"
                required
                disabled={pending}
              />
              <button
                type="button"
                className="icon-button"
                aria-label={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((value) => !value)}
              >
                <Icon name={showPassword ? "eyeOff" : "eye"} />
              </button>
            </div>
            {error && (
              <p className="error-message" role="alert">
                {error}
              </p>
            )}
            <button className="login-submit" type="submit" disabled={pending}>
              {pending ? "Đang đăng nhập…" : "Đăng nhập"}
              {!pending && <Icon name="arrow" />}
            </button>
          </form>
          <p className="login-footer">
            Logistics &amp; Delivery · Kết nối mọi hành trình
          </p>
        </div>
      </section>
    </main>
  );
}
