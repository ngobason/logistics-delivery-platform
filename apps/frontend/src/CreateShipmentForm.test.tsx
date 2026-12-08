
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreateShipmentForm } from "./CreateShipmentForm";

vi.mock("./LocationPicker", () => ({
  default: () => <div data-testid="location-picker" />,
}));

describe("CreateShipmentForm", () => {
  const onCreated = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();

    let keyCount = 0;
    vi.stubGlobal("crypto", {
      randomUUID: () => `test-key-${++keyCount}`,
    });
  });

  it("gửi vận đơn với payload và Idempotency-Key hợp lệ", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ trackingCode: "TEST001" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <CreateShipmentForm
        token="test-token"
        role="CUSTOMER"
        onCreated={onCreated}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Tên người nhận/), {
      target: { value: "Nguyen Van A" },
    });
    fireEvent.change(screen.getByLabelText(/Số điện thoại/), {
      target: { value: "0912345678" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [, request] = fetchMock.mock.calls[0];
    const body = JSON.parse(request.body);

    expect(request.method).toBe("POST");
    expect(request.headers.Authorization).toBe("Bearer test-token");
    expect(request.headers["Idempotency-Key"]).toBeTruthy();
    expect(body).toMatchObject({
      recipientName: "Nguyen Van A",
      recipientPhone: "0912345678",
      weightKg: 1,
      pickup: {
        address: "Hoàn Kiếm, Hà Nội",
      },
      dropoff: {
        address: "Ba Đình, Hà Nội",
      },
    });
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("giữ nguyên payload và Idempotency-Key khi retry sau lỗi mạng", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({ trackingCode: "TEST002" }),
      });

    vi.stubGlobal("fetch", fetchMock);

    render(
      <CreateShipmentForm
        token="test-token"
        role="CUSTOMER"
        onCreated={onCreated}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Tên người nhận/), {
      target: { value: "Nguyen Van B" },
    });
    fireEvent.change(screen.getByLabelText(/Số điện thoại/), {
      target: { value: "0987654321" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));

    expect(
      await screen.findByRole("button", { name: "Gửi lại vận đơn" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Gửi lại vận đơn" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    const firstRequest = fetchMock.mock.calls[0][1];
    const secondRequest = fetchMock.mock.calls[1][1];

    expect(secondRequest.headers["Idempotency-Key"]).toBe(
      firstRequest.headers["Idempotency-Key"],
    );
    expect(secondRequest.body).toBe(firstRequest.body);
    expect(JSON.parse(secondRequest.body).recipientName).toBe("Nguyen Van B");
    expect(onCreated).toHaveBeenCalledTimes(1);
  });
});
