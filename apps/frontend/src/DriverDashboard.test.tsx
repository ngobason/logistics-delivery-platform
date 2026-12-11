
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DriverDashboard from "./DriverDashboard";

const shipment = {
  id: "shipment-1",
  trackingCode: "TEST001",
  recipientName: "Nguyen Van A",
  recipientPhone: "0912345678",
  pickup: { address: "Hoàn Kiếm, Hà Nội" },
  dropoff: { address: "Ba Đình, Hà Nội" },
  weightKg: 2,
  currentStatus: "ASSIGNED",
  driverId: "driver-1",
  version: 4,
};

function response(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

describe("DriverDashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("confirm", vi.fn(() => true));

    let keyCount = 0;
    vi.stubGlobal("crypto", {
      randomUUID: () => `test-key-${++keyCount}`,
    });
  });

  it("hiển thị vận đơn được phân công cho tài xế", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response({
        data: [shipment],
        total: 1,
        limit: 20,
        offset: 0,
        role: "DRIVER",
      }),
    );

    vi.stubGlobal("fetch", fetchMock);

    render(<DriverDashboard token="test-token" />);

    expect(await screen.findByText("TEST001")).toBeInTheDocument();
    expect(screen.getByText("Nguyen Van A")).toBeInTheDocument();
  });

  it("gửi expectedVersion và Idempotency-Key khi cập nhật trạng thái", async () => {
    const fetchMock = vi.fn().mockImplementation(
    (_url: string, options?: RequestInit) => {
        if (options?.method === "PATCH") {
          return Promise.resolve(
            response({ ...shipment, currentStatus: "PICKED_UP" }),
          );
        }

        return Promise.resolve(
          response({
            data: [shipment],
            total: 1,
            limit: 20,
            offset: 0,
            role: "DRIVER",
          }),
        );
      },
    );

    vi.stubGlobal("fetch", fetchMock);

    render(<DriverDashboard token="test-token" />);

    await screen.findByText("TEST001");

    fireEvent.click(
      screen.getByRole("button", { name: "Đã lấy hàng" }),
    );

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, options]) =>
            String(url).includes("/status") &&
            options?.method === "PATCH",
        ),
      ).toBe(true);
    });

    const updateCall = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).includes("/status") &&
        options?.method === "PATCH",
    );

    expect(updateCall).toBeDefined();

    const request = updateCall![1];

    expect(request.headers["Idempotency-Key"]).toBeTruthy();

    expect(JSON.parse(request.body)).toMatchObject({
      newStatus: "PICKED_UP",
      expectedVersion: 4,
    });
  });

  it("cho phép nhập lý do khi giao hàng thất bại", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response({
        data: [{ ...shipment, currentStatus: "IN_TRANSIT" }],
        total: 1,
        limit: 20,
        offset: 0,
        role: "DRIVER",
      }),
    );

    vi.stubGlobal("fetch", fetchMock);

    render(<DriverDashboard token="test-token" />);

    await screen.findByText("TEST001");

    fireEvent.click(
      screen.getByRole("button", { name: "Giao thất bại" }),
    );

    const reasonInput = screen.getByLabelText(
      "Lý do giao hàng thất bại",
    );

    expect(reasonInput).toBeInTheDocument();

    fireEvent.change(reasonInput, {
      target: {
        value: "Không liên lạc được với người nhận",
      },
    });

    expect(reasonInput).toHaveValue(
      "Không liên lạc được với người nhận",
    );

    expect(
      screen.getByRole("button", {
        name: "Xác nhận giao thất bại",
      }),
    ).toBeEnabled();
  });

  it("hiển thị phân trang khi có nhiều vận đơn", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      const offset = Number(
        new URLSearchParams(
          String(url).split("?")[1],
        ).get("offset"),
      );

      return Promise.resolve(
        response({
          data: [shipment],
          total: 21,
          limit: 20,
          offset,
          role: "DRIVER",
        }),
      );
    });

    vi.stubGlobal("fetch", fetchMock);

    render(<DriverDashboard token="test-token" />);

    expect(await screen.findByText("TEST001")).toBeInTheDocument();
    expect(screen.getByText("Trang 1 / 2")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Trang sau" }),
    );

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes("offset=20"),
        ),
      ).toBe(true);
    });

    expect(await screen.findByText("Trang 2 / 2")).toBeInTheDocument();
  });

  it("giữ Idempotency-Key khi chuyển trang rồi quay lại thử lại thao tác", async () => {
    const secondShipment = {
      ...shipment,
      id: "shipment-2",
      trackingCode: "TEST002",
    };

    let patchAttempts = 0;

    const fetchMock = vi.fn().mockImplementation(
      (url: string, options?: RequestInit) => {
        if (options?.method === "PATCH") {
          patchAttempts += 1;

          if (patchAttempts === 1) {
            return Promise.reject(new Error("Network error"));
          }

          return Promise.resolve(
            response({
              ...shipment,
              currentStatus: "PICKED_UP",
            }),
          );
        }

        const params = new URLSearchParams(
          String(url).split("?")[1],
        );
        const offset = Number(params.get("offset"));

        return Promise.resolve(
          response({
            data: offset === 0 ? [shipment] : [secondShipment],
            total: 21,
            limit: 20,
            offset,
            role: "DRIVER",
          }),
        );
      },
    );

    vi.stubGlobal("fetch", fetchMock);

    render(<DriverDashboard token="test-token" />);

    await screen.findByText("TEST001");

    // Thử cập nhật trạng thái lần đầu.
    fireEvent.click(
      screen.getByRole("button", { name: "Đã lấy hàng" }),
    );

    await screen.findByText("Network error");

    const firstPatch = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).includes("/status") &&
        options?.method === "PATCH",
    );

    expect(firstPatch).toBeDefined();

    const firstKey = firstPatch![1].headers["Idempotency-Key"];

    // Chuyển sang trang 2.
    fireEvent.click(
      screen.getByRole("button", { name: "Trang sau" }),
    );

    expect(await screen.findByText("TEST002")).toBeInTheDocument();

    // Quay lại trang 1.
    fireEvent.click(
      screen.getByRole("button", { name: "Trang trước" }),
    );

    expect(await screen.findByText("TEST001")).toBeInTheDocument();

    // Thử lại cùng thao tác.
    fireEvent.click(
      screen.getByRole("button", { name: "Đã lấy hàng" }),
    );

    await waitFor(() => {
      expect(patchAttempts).toBe(2);
    });

    const patchCalls = fetchMock.mock.calls.filter(
      ([url, options]) =>
        String(url).includes("/status") &&
        options?.method === "PATCH",
    );

    expect(patchCalls).toHaveLength(2);

    expect(patchCalls[1][1].headers["Idempotency-Key"]).toBe(
      firstKey,
    );
  });
it("giới hạn lý do giao hàng thất bại tối đa 1000 ký tự", async () => {
  const fetchMock = vi.fn().mockResolvedValue(
    response({
      data: [{ ...shipment, currentStatus: "IN_TRANSIT" }],
      total: 1,
      limit: 20,
      offset: 0,
      role: "DRIVER",
    }),
  );

  vi.stubGlobal("fetch", fetchMock);

  render(<DriverDashboard token="test-token" />);

  await screen.findByText("TEST001");

  fireEvent.click(
    screen.getByRole("button", { name: "Giao thất bại" }),
  );

  const reasonInput = screen.getByLabelText(
    "Lý do giao hàng thất bại",
  );

  expect(reasonInput).toHaveAttribute("maxLength", "1000");

  const reason = "A".repeat(1000);

  fireEvent.change(reasonInput, {
    target: { value: reason },
  });

  expect(reasonInput).toHaveValue(reason);

  expect(
    screen.getByRole("button", {
      name: "Xác nhận giao thất bại",
    }),
  ).toBeEnabled();
});
});
