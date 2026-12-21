import { useEffect, useRef, useState } from "react";
import { useSessionFetch, type SessionUser } from "./auth-session";
import { Initials, Icon } from "./ui";
import { roleLabels } from "./ui-format";
import "./AccountPage.css";

type Profile = SessionUser & { email: string; phone: string | null };
function readProfile(value: unknown): Profile {
  const p = value as Partial<Profile> | null;
  if (
    !p ||
    typeof p.id !== "string" ||
    typeof p.fullName !== "string" ||
    !p.fullName.trim() ||
    typeof p.email !== "string" ||
    !(p.phone === null || typeof p.phone === "string") ||
    typeof p.role !== "string" ||
    !Object.hasOwn(roleLabels, p.role)
  )
    throw new Error("Phản hồi tài khoản không hợp lệ.");
  return p as Profile;
}
async function requestError(response: Response) {
  if (response.status === 429) {
    const retry = response.headers.get("Retry-After");
    return retry && /^\d+$/.test(retry)
      ? `Bạn đã thử quá nhiều lần. Hãy thử lại sau ${retry} giây.`
      : "Bạn đã thử quá nhiều lần. Vui lòng thử lại sau.";
  }
  if (response.status === 403)
    return "Bạn không có quyền thực hiện thao tác này.";
  if (response.status === 409)
    return "Tài khoản vừa thay đổi. Hãy tải lại thông tin trước khi thử lại.";
  if (response.status >= 500)
    return "Dịch vụ tài khoản tạm thời không khả dụng. Vui lòng thử lại sau.";
  return "Thông tin chưa hợp lệ. Vui lòng kiểm tra và thử lại.";
}
export function AccountPage({
  onUpdated,
}: {
  onUpdated: (user: SessionUser) => void;
}) {
  const apiFetch = useSessionFetch();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState<"profile" | "password" | null>(null);
  const [profileError, setProfileError] = useState("");
  const [profileSuccess, setProfileSuccess] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [passwordSuccess, setPasswordSuccess] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [passwords, setPasswords] = useState({
    currentPassword: "",
    newPassword: "",
    confirmPassword: "",
  });
  const [visible, setVisible] = useState(false);
  const active = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const profileForm = useRef<HTMLFormElement>(null);
  const passwordForm = useRef<HTMLFormElement>(null);
  const focusOnIdle = useRef<string | null>(null);
  useEffect(() => {
    if (busy === null && focusOnIdle.current) {
      passwordForm.current
        ?.querySelector<HTMLInputElement>(`[name="${focusOnIdle.current}"]`)
        ?.focus();
      focusOnIdle.current = null;
    }
  }, [busy, fields]);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setLoadError("");
      try {
        const response = await apiFetch("/api/v1/users/me", {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(await requestError(response));
        const user = readProfile(await response.json());
        if (controller.signal.aborted) return;
        setProfile(user);
        setFullName(user.fullName);
        setPhone(user.phone ?? "");
      } catch (error) {
        if (!controller.signal.aborted)
          setLoadError(
            error instanceof Error
              ? error.message
              : "Không thể tải thông tin tài khoản.",
          );
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [apiFetch, revision]);
  function invalid(
    errors: Record<string, string>,
    form: HTMLFormElement | null,
  ) {
    setFields(errors);
    const first = Object.keys(errors)[0];
    if (first)
      form?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
    return Boolean(first);
  }
  async function saveProfile(event: React.FormEvent) {
    event.preventDefault();
    if (locked.current) return;
    const errors: Record<string, string> = {};
    if (!fullName.trim() || [...fullName.trim()].length > 150)
      errors.fullName = "Họ tên phải có từ 1 đến 150 ký tự.";
    if ([...phone.trim()].length > 20)
      errors.phone = "Số điện thoại không được quá 20 ký tự.";
    setProfileSuccess("");
    setProfileError("");
    if (invalid(errors, profileForm.current)) return;
    const controller = new AbortController();
    active.current = controller;
    locked.current = true;
    setBusy("profile");
    try {
      const response = await apiFetch("/api/v1/users/me", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fullName: fullName.trim(),
          phone: phone.trim() || null,
        }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(await requestError(response));
      const user = readProfile(await response.json());
      if (controller.signal.aborted) return;
      setProfile(user);
      setFullName(user.fullName);
      setPhone(user.phone ?? "");
      onUpdated({ id: user.id, fullName: user.fullName, role: user.role });
      setProfileSuccess("Đã lưu thông tin tài khoản.");
    } catch (error) {
      if (!controller.signal.aborted)
        setProfileError(
          error instanceof TypeError
            ? "Không thể kết nối. Bạn có thể thử lưu lại."
            : error instanceof Error
              ? error.message
              : "Không thể lưu thông tin.",
        );
    } finally {
      locked.current = false;
      if (!controller.signal.aborted) setBusy(null);
    }
  }
  async function changePassword(event: React.FormEvent) {
    event.preventDefault();
    if (locked.current) return;
    const errors: Record<string, string> = {};
    if (
      !passwords.currentPassword ||
      [...passwords.currentPassword].length > 128
    )
      errors.currentPassword = "Nhập mật khẩu hiện tại, tối đa 128 ký tự.";
    if (
      [...passwords.newPassword].length < 12 ||
      [...passwords.newPassword].length > 128
    )
      errors.newPassword = "Mật khẩu mới phải có từ 12 đến 128 ký tự.";
    if (passwords.confirmPassword !== passwords.newPassword)
      errors.confirmPassword = "Mật khẩu xác nhận chưa khớp.";
    setPasswordSuccess("");
    setPasswordError("");
    if (invalid(errors, passwordForm.current)) return;
    const controller = new AbortController();
    active.current = controller;
    locked.current = true;
    setBusy("password");
    try {
      const response = await apiFetch("/api/v1/users/me/password", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          currentPassword: passwords.currentPassword,
          newPassword: passwords.newPassword,
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.status === 400) {
        const body = await response.json().catch(() => ({}));
        if (body.code === "CURRENT_PASSWORD_INVALID") {
          focusOnIdle.current = "currentPassword";
          invalid(
            { currentPassword: "Mật khẩu hiện tại không đúng." },
            passwordForm.current,
          );
          return;
        }
      }
      if (response.status !== 204)
        throw new Error(await requestError(response));
      setPasswords({
        currentPassword: "",
        newPassword: "",
        confirmPassword: "",
      });
      setVisible(false);
      setPasswordSuccess(
        "Đã đổi mật khẩu. Dùng mật khẩu mới ở lần đăng nhập tiếp theo.",
      );
    } catch (error) {
      if (!controller.signal.aborted)
        setPasswordError(
          error instanceof TypeError
            ? "Chưa xác nhận được kết quả. Mật khẩu có thể đã đổi; hãy kiểm tra khi đăng nhập trước khi thử lại."
            : error instanceof Error
              ? error.message
              : "Không thể đổi mật khẩu.",
        );
    } finally {
      locked.current = false;
      if (!controller.signal.aborted) setBusy(null);
    }
  }
  const errorProps = (name: string) => ({
    "aria-invalid": Boolean(fields[name]),
    "aria-describedby": fields[name] ? `account-error-${name}` : undefined,
  });
  const errorText = (name: string) =>
    fields[name] && (
      <small id={`account-error-${name}`} className="field-error" role="alert">
        {fields[name]}
      </small>
    );
  return (
    <section className="account-page" aria-label="Tài khoản của tôi">
      <div className="page-heading">
        <h2>Tài khoản của tôi</h2>
        <p>Quản lý thông tin cá nhân và bảo mật đăng nhập.</p>
      </div>
      {loading ? (
        <p className="shipment-panel empty-state" role="status">
          Đang tải thông tin tài khoản…
        </p>
      ) : loadError ? (
        <p className="error-message" role="alert">
          {loadError}
          <button
            className="text-button"
            onClick={() => setRevision((value) => value + 1)}
          >
            Thử lại
          </button>
        </p>
      ) : (
        profile && (
          <>
            <div className="account-identity shipment-panel">
              <Initials name={profile.fullName} />
              <div>
                <h3>{profile.fullName}</h3>
                <p>{profile.email}</p>
              </div>
              <span className="account-role">{roleLabels[profile.role]}</span>
            </div>
            <div className="account-columns">
              <section className="shipment-panel">
                <div className="panel-heading">
                  <h3>Thông tin cá nhân</h3>
                  <p>Cập nhật thông tin để mọi người dễ liên hệ.</p>
                </div>
                <form
                  ref={profileForm}
                  onSubmit={saveProfile}
                  noValidate
                  className="account-form"
                  aria-label="Cập nhật hồ sơ"
                >
                  <label className="form-field">
                    <span id="account-label-fullName">Họ và tên *</span>
                    <input
                      name="fullName"
                      aria-labelledby="account-label-fullName"
                      value={fullName}
                      onChange={(event) => {
                        setFullName(event.target.value);
                        setFields((current) => ({ ...current, fullName: "" }));
                        setProfileSuccess("");
                      }}
                      autoComplete="name"
                      required
                      disabled={busy !== null}
                      {...errorProps("fullName")}
                    />
                    {errorText("fullName")}
                  </label>
                  <label className="form-field">
                    <span id="account-label-phone">Số điện thoại</span>
                    <input
                      name="phone"
                      aria-labelledby="account-label-phone"
                      type="tel"
                      value={phone}
                      onChange={(event) => {
                        setPhone(event.target.value);
                        setFields((current) => ({ ...current, phone: "" }));
                        setProfileSuccess("");
                      }}
                      autoComplete="tel"
                      disabled={busy !== null}
                      {...errorProps("phone")}
                    />
                    {errorText("phone")}
                  </label>
                  <label className="form-field">
                    <span id="account-label-email">Email đăng nhập</span>
                    <input
                      value={profile.email}
                      aria-labelledby="account-label-email"
                      aria-describedby="account-email-hint"
                      readOnly
                      autoComplete="username"
                    />
                    <small id="account-email-hint">
                      Email đăng nhập hiện chỉ dùng để xem.
                    </small>
                  </label>
                  <label className="form-field">
                    Vai trò
                    <input value={roleLabels[profile.role]} readOnly />
                  </label>
                  {profileError && (
                    <p className="error-message" role="alert">
                      {profileError}
                    </p>
                  )}
                  {profileSuccess && (
                    <p className="success-message" role="status">
                      {profileSuccess}
                    </p>
                  )}
                  <div className="account-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={busy !== null}
                      onClick={() => {
                        setFullName(profile.fullName);
                        setPhone(profile.phone ?? "");
                        setFields({});
                        setProfileError("");
                        setProfileSuccess("");
                      }}
                    >
                      Hủy thay đổi
                    </button>
                    <button type="submit" disabled={busy !== null}>
                      {busy === "profile" ? "Đang lưu…" : "Lưu thay đổi"}
                    </button>
                  </div>
                </form>
              </section>
              <section className="shipment-panel">
                <div className="panel-heading">
                  <h3>Đổi mật khẩu</h3>
                  <p>Xác nhận mật khẩu hiện tại trước khi thay đổi.</p>
                </div>
                <form
                  ref={passwordForm}
                  onSubmit={changePassword}
                  noValidate
                  className="account-form"
                  aria-label="Đổi mật khẩu"
                >
                  <input
                    type="hidden"
                    name="username"
                    autoComplete="username"
                    value={profile.email}
                  />
                  {(
                    [
                      [
                        "currentPassword",
                        "Mật khẩu hiện tại",
                        "current-password",
                      ],
                      ["newPassword", "Mật khẩu mới", "new-password"],
                      [
                        "confirmPassword",
                        "Xác nhận mật khẩu mới",
                        "new-password",
                      ],
                    ] as const
                  ).map(([name, label, complete]) => (
                    <label className="form-field" key={name}>
                      <span id={`account-label-${name}`}>{label} *</span>
                      <input
                        name={name}
                        aria-labelledby={`account-label-${name}`}
                        type={visible ? "text" : "password"}
                        value={passwords[name]}
                        autoComplete={complete}
                        required
                        disabled={busy !== null}
                        onChange={(event) => {
                          setPasswords((current) => ({
                            ...current,
                            [name]: event.target.value,
                          }));
                          setFields((current) => ({ ...current, [name]: "" }));
                          setPasswordSuccess("");
                        }}
                        {...errorProps(name)}
                      />
                      {errorText(name)}
                    </label>
                  ))}
                  <div className="password-guidance">
                    <span>Mật khẩu mới có từ 12 đến 128 ký tự.</span>
                    <button
                      className="text-button"
                      type="button"
                      onClick={() => setVisible((value) => !value)}
                      aria-pressed={visible}
                    >
                      <Icon name={visible ? "eyeOff" : "eye"} />
                      {visible ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                    </button>
                  </div>
                  {passwordError && (
                    <p className="error-message" role="alert">
                      {passwordError}
                    </p>
                  )}
                  {passwordSuccess && (
                    <p className="success-message" role="status">
                      {passwordSuccess}
                    </p>
                  )}
                  <div className="account-actions">
                    <button type="submit" disabled={busy !== null}>
                      {busy === "password"
                        ? "Đang đổi mật khẩu…"
                        : "Đổi mật khẩu"}
                    </button>
                  </div>
                </form>
              </section>
            </div>
          </>
        )
      )}
    </section>
  );
}
