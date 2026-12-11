
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreateShipmentForm } from "./CreateShipmentForm";

vi.mock("react-leaflet", async () => {
  const React = await import("react");

  return {
    MapContainer: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", null, children),
    Marker: () => null,
    TileLayer: () => null,
    useMapEvents: () => null,
  };
});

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
  it("giữ nguyên payload và Idempotency-Key khi retry sau lỗi HTTP 5xx", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ message: "Internal Server Error" }),
    })
    .mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({ trackingCode: "TEST003" }),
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
    target: { value: "Nguyen Van C" },
  });
  fireEvent.change(screen.getByLabelText(/Số điện thoại/), {
    target: { value: "0909123456" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));

  expect(
    await screen.findByRole("button", { name: "Gửi lại vận đơn" }),
  ).toBeInTheDocument();

  const firstRequest = fetchMock.mock.calls[0][1];

  fireEvent.click(
    screen.getByRole("button", { name: "Gửi lại vận đơn" }),
  );

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const secondRequest = fetchMock.mock.calls[1][1];

  expect(secondRequest.headers["Idempotency-Key"]).toBe(
    firstRequest.headers["Idempotency-Key"],
  );
  expect(secondRequest.body).toBe(firstRequest.body);
  expect(JSON.parse(secondRequest.body).recipientName).toBe("Nguyen Van C");

  await waitFor(() => {
    expect(onCreated).toHaveBeenCalledTimes(1);
  });
});

it("cho phép nhập địa chỉ thủ công và tạo vận đơn khi reverse geocoding trả HTTP 503", async () => {
const fetchMock = vi.fn((url: string, request?: RequestInit) => {
  void request;
    if (url.startsWith("/api/v1/geocode/reverse")) {
      return Promise.resolve({
        ok: false,
        status: 503,
        json: async () => ({ message: "Geocoding unavailable" }),
      } as Response);
    }

    return Promise.resolve({
      ok: true,
      status: 201,
      json: async () => ({ trackingCode: "TEST503" }),
    } as Response);
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers();

  render(
    <CreateShipmentForm
      token="test-token"
      role="CUSTOMER"
      onCreated={onCreated}
    />,
  );

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });

  expect(
    fetchMock.mock.calls.filter(([url]) =>
      url.startsWith("/api/v1/geocode/reverse"),
    ),
  ).toHaveLength(2);

  vi.useRealTimers();

  fireEvent.change(screen.getByLabelText(/Tên người nhận/), {
    target: { value: "Nguyen Van D" },
  });

  fireEvent.change(screen.getByLabelText(/Số điện thoại/), {
    target: { value: "0912345678" },
  });

  fireEvent.change(screen.getByLabelText(/Địa chỉ lấy hàng/), {
    target: { value: "Địa chỉ lấy thủ công" },
  });

  fireEvent.change(screen.getByLabelText(/Địa chỉ giao hàng/), {
    target: { value: "Địa chỉ giao thủ công" },
  });

  fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));

  await waitFor(() => {
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  const postCall = fetchMock.mock.calls.find(
    ([, request]) => request?.method === "POST",
  );

  expect(postCall).toBeDefined();

  const body = JSON.parse(postCall![1]!.body as string);

  expect(body.pickup.address).toBe("Địa chỉ lấy thủ công");
  expect(body.dropoff.address).toBe("Địa chỉ giao thủ công");
});

});
