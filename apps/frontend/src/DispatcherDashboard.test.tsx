
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DispatcherDashboard from "./DispatcherDashboard";

const onRefresh = vi.fn();

const shipment = {
  id: "shipment-1",
  trackingCode: "TEST001",
  recipientName: "Nguyen Van A",
  recipientPhone: "0912345678",
  pickup: { address: "Hoàn Kiếm, Hà Nội" },
  dropoff: { address: "Ba Đình, Hà Nội" },
  weightKg: 2,
  currentStatus: "CREATED",
  driverId: null,
  version: 3,
};

const driver = {
  driverId: "driver-1",
  fullName: "Tran Van B",
  phone: null,
  vehicleType: "MOTORBIKE",
  licensePlate: "29A-12345",
  availabilityStatus: "AVAILABLE",
};

function response(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function setupFetch(total = 1) {
  const fetchMock = vi.fn().mockImplementation((url: string) => {
    if (url.includes("/drivers/available")) {
      return Promise.resolve(
        response({ data: [driver], total: 1, limit: 20, offset: 0 }),
      );
    }

    if (url.includes("/shipments?")) {
      return Promise.resolve(
        response({
          data: total > 0 ? [shipment] : [],
          total,
          limit: 20,
          offset: Number(new URLSearchParams(url.split("?")[1]).get("offset")),
        }),
      );
    }

    return Promise.resolve(response({}));
  });

  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("DispatcherDashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    onRefresh.mockClear();

    let keyCount = 0;
    vi.stubGlobal("crypto", {
      randomUUID: () => `test-key-${++keyCount}`,
    });
  });

  it("ADMIN không được hiển thị nút phân công", async () => {
    setupFetch();

    render(
      <DispatcherDashboard
        token="test-token"
        role="ADMIN"
        onRefresh={onRefresh}
        refreshKey={0}
      />,
    );

    expect(await screen.findByText("TEST001")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Phân công" })).toBeNull();
  });

  it("DISPATCHER có thể phân công và gửi expectedVersion cùng Idempotency-Key", async () => {
    const fetchMock = setupFetch();

    render(
      <DispatcherDashboard
        token="test-token"
        role="DISPATCHER"
        onRefresh={onRefresh}
        refreshKey={0}
      />,
    );

    await screen.findByText("TEST001");

    fireEvent.change(screen.getByLabelText("Chọn tài xế"), {
      target: { value: "driver-1" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Phân công" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url, options]) =>
          String(url).includes("/shipments/shipment-1/assignment") &&
          options?.method === "PATCH",
        ),
      ).toBe(true);
    });

    const assignmentCall = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).includes("/shipments/shipment-1/assignment") &&
        options?.method === "PATCH",
    );

    expect(assignmentCall).toBeDefined();

    const request = assignmentCall![1];

    expect(request.headers["Idempotency-Key"]).toBeTruthy();
    expect(JSON.parse(request.body)).toEqual({
      driverId: "driver-1",
      expectedVersion: 3,
    });

    await waitFor(() => {
      expect(onRefresh).toHaveBeenCalled();
    });
  });

  it("hiển thị phân trang và tải trang tiếp theo", async () => {
    const fetchMock = setupFetch(21);

    render(
      <DispatcherDashboard
        token="test-token"
        role="DISPATCHER"
        onRefresh={onRefresh}
        refreshKey={0}
      />,
    );

    expect(await screen.findByText("TEST001")).toBeInTheDocument();
    expect(screen.getByText("Trang 1 / 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Trang sau" }));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).includes("offset=20"),
        ),
      ).toBe(true);
    });

    expect(await screen.findByText("Trang 2 / 2")).toBeInTheDocument();
  });
    it("tải đầy đủ tài xế từ nhiều trang API", async () => {
    const drivers = Array.from({ length: 101 }, (_, index) => ({
      driverId: `driver-${index + 1}`,
      fullName: `Driver ${index + 1}`,
      vehicleType: "MOTORBIKE",
      licensePlate: `29A-${index + 1}`,
      availabilityStatus: "AVAILABLE",
    }));

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/drivers/available")) {
        const params = new URLSearchParams(url.split("?")[1]);
        const offset = Number(params.get("offset"));

        return Promise.resolve(
          response({
            data: drivers.slice(offset, offset + 100),
            total: 101,
            limit: 100,
            offset,
          }),
        );
      }

      if (url.includes("/shipments?")) {
        return Promise.resolve(
          response({
            data: [shipment],
            total: 1,
            limit: 20,
            offset: 0,
          }),
        );
      }

      return Promise.resolve(response({}));
    });

    vi.stubGlobal("fetch", fetchMock);

    render(
      <DispatcherDashboard
        token="test-token"
        role="DISPATCHER"
        onRefresh={onRefresh}
        refreshKey={0}
      />,
    );

    expect(
      await screen.findByRole("option", {
        name: /Driver 101/,
      }),
    ).toBeInTheDocument();

    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("/drivers/available?limit=100&offset=100"),
      ),
    ).toBe(true);
  });
});
