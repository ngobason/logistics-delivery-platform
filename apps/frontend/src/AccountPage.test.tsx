import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountPage } from "./AccountPage";
import { createSessionFetch, SessionFetch, type Session } from "./auth-session";

const profile = {
  id: "00000000-0000-4000-8000-000000000001",
  fullName: "Người dùng thử nghiệm",
  email: "fixture@example.invalid",
  phone: null,
  role: "CUSTOMER",
};
const onUpdated = vi.fn();
const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(body, { status, headers });
const fill = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
function passwordForm() {
  return screen.getByRole("form", { name: "Đổi mật khẩu" });
}
function enterPassword() {
  fill("Mật khẩu hiện tại *", " old fixture password ");
  fill("Mật khẩu mới *", " new fixture password 🧪 ");
  fill("Xác nhận mật khẩu mới *", " new fixture password 🧪 ");
}
describe("AccountPage", () => {
  let save: (url: string, init?: RequestInit) => Promise<Response>;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    init?.method === "PATCH" ? save(url, init) : json(profile),
  );
  beforeEach(() => {
    onUpdated.mockClear();
    fetchMock.mockClear();
    save = async (url) =>
      url.endsWith("/password")
        ? new Response(null, { status: 204 })
        : json({ ...profile, fullName: "Tên mới", phone: "0900000000" });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it("shows readonly email/role and saves only editable fields using a protected request", async () => {
    const session = {
      accessToken: "fixture.customer.token",
      user: profile,
      expiresAt: Date.now() + 60000,
      controller: new AbortController(),
    } as Session;
    const expired = vi.fn();
    render(
      <SessionFetch.Provider value={createSessionFetch(session, expired)}>
        <AccountPage onUpdated={onUpdated} />
      </SessionFetch.Provider>,
    );
    await screen.findByDisplayValue(profile.fullName);
    expect(screen.getByLabelText(/Email đăng nhập/)).toHaveAttribute(
      "readonly",
    );
    expect(screen.getByLabelText("Vai trò")).toHaveValue("Khách hàng");
    fill("Họ và tên *", " Tên mới ");
    fill("Số điện thoại", " 0900000000 ");
    fireEvent.click(screen.getByRole("button", { name: "Lưu thay đổi" }));
    await screen.findByText("Đã lưu thông tin tài khoản.");
    const call = fetchMock.mock.calls.find(
      ([, init]) => init?.method === "PATCH",
    )!;
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      fullName: "Tên mới",
      phone: "0900000000",
    });
    expect(new Headers(call[1]?.headers).get("Authorization")).toBe(
      "Bearer fixture.customer.token",
    );
    expect(onUpdated).toHaveBeenCalledExactlyOnceWith({
      id: profile.id,
      fullName: "Tên mới",
      role: "CUSTOMER",
    });
    expect(expired).not.toHaveBeenCalled();
  });
  it("focuses invalid fields and keeps profile/password forms independent", async () => {
    render(<AccountPage onUpdated={onUpdated} />);
    await screen.findByDisplayValue(profile.fullName);
    fill("Họ và tên *", " ");
    fireEvent.click(screen.getByRole("button", { name: "Lưu thay đổi" }));
    expect(screen.getByLabelText("Họ và tên *")).toHaveFocus();
    expect(await screen.findByRole("alert")).toHaveTextContent("Họ tên phải");
    fill("Họ và tên *", "Tên mới");
    enterPassword();
    fill("Xác nhận mật khẩu mới *", "different fixture");
    fireEvent.submit(passwordForm());
    expect(screen.getByLabelText("Xác nhận mật khẩu mới *")).toHaveFocus();
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH"),
    ).toHaveLength(0);
  });
  it("sends exact password bytes without confirmation and clears password fields on success", async () => {
    render(<AccountPage onUpdated={onUpdated} />);
    await screen.findByDisplayValue(profile.fullName);
    enterPassword();
    fireEvent.click(
      within(passwordForm()).getByRole("button", { name: "Đổi mật khẩu" }),
    );
    await screen.findByText(/Đã đổi mật khẩu/);
    const call = fetchMock.mock.calls.find(([url]) =>
      url.endsWith("/password"),
    )!;
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      currentPassword: " old fixture password ",
      newPassword: " new fixture password 🧪 ",
    });
    expect(screen.getByLabelText("Mật khẩu hiện tại *")).toHaveValue("");
    expect(screen.getByLabelText("Mật khẩu mới *")).toHaveValue("");
    expect(onUpdated).not.toHaveBeenCalled();
  });
  it.each(["profile", "password"])(
    "prevents duplicate %s requests and aborts on leaving",
    async (kind) => {
      let resolve!: (response: Response) => void;
      save = () =>
        new Promise((accept) => {
          resolve = accept;
        });
      const view = render(<AccountPage onUpdated={onUpdated} />);
      await screen.findByDisplayValue(profile.fullName);
      if (kind === "password") enterPassword();
      const form = screen.getByRole("form", {
        name: kind === "profile" ? "Cập nhật hồ sơ" : "Đổi mật khẩu",
      });
      fireEvent.submit(form);
      fireEvent.submit(form);
      const calls = fetchMock.mock.calls.filter(
        ([, init]) => init?.method === "PATCH",
      );
      expect(calls).toHaveLength(1);
      view.unmount();
      expect(calls[0][1]?.signal?.aborted).toBe(true);
      await act(async () =>
        resolve(
          kind === "profile"
            ? json({ ...profile, fullName: "Tên đến muộn" })
            : new Response(null, { status: 204 }),
        ),
      );
      expect(onUpdated).not.toHaveBeenCalled();
    },
  );
  it("shows incorrect current password inline and preserves the valid session", async () => {
    save = async () => json({ code: "CURRENT_PASSWORD_INVALID" }, 400);
    render(<AccountPage onUpdated={onUpdated} />);
    await screen.findByDisplayValue(profile.fullName);
    enterPassword();
    fireEvent.submit(passwordForm());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Mật khẩu hiện tại không đúng.",
    );
    await waitFor(() => expect(screen.getByLabelText("Mật khẩu hiện tại *")).toHaveFocus());
  });
  it.each([
    [403, "không có quyền"],
    [409, "vừa thay đổi"],
    [429, "37 giây"],
    [503, "tạm thời không khả dụng"],
  ])(
    "handles password HTTP %s without displaying server details",
    async (status, message) => {
      save = async () =>
        json({ message: "private server detail" }, Number(status), {
          "Retry-After": "37",
        });
      render(<AccountPage onUpdated={onUpdated} />);
      await screen.findByDisplayValue(profile.fullName);
      enterPassword();
      fireEvent.submit(passwordForm());
      expect(await screen.findByRole("alert")).toHaveTextContent(
        String(message),
      );
      expect(screen.queryByText("private server detail")).toBeNull();
    },
  );
  it("does not retry an uncertain password change and does not persist credentials", async () => {
    const persist = vi.spyOn(Storage.prototype, "setItem");
    save = async () => {
      throw new TypeError("Network error");
    };
    render(<AccountPage onUpdated={onUpdated} />);
    await screen.findByDisplayValue(profile.fullName);
    enterPassword();
    fireEvent.submit(passwordForm());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Mật khẩu có thể đã đổi",
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([url]) => url.endsWith("/password")),
      ).toHaveLength(1),
    );
    expect(persist).not.toHaveBeenCalled();
  });
});
