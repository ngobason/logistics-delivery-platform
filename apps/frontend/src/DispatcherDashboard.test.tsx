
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
    if (url.startsWith("/api/v1/drivers?")) {
      return response({
        data: [{ ...driver, availabilityStatus: "OFFLINE", activeAssignmentCount: 1,
          latestAssignment: { id: "assigned", trackingCode: "ON-ROUTE", currentStatus: "IN_TRANSIT" } }],
        total: 1, rosterTotal: 3, availabilityCounts: { AVAILABLE: 1, BUSY: 1, OFFLINE: 1 },
      });
    }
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

    fireEvent.click(screen.getByLabelText("Chọn tài xế"));
    fireEvent.click(await screen.findByRole("button", { name: /^Chọn Tran Van B/ }));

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
  it("loads only the requested server page and searches beyond the initial page", async () => {
    const drivers = Array.from({ length: 2000 }, (_, i) => ({ ...driver, driverId: `driver-${i + 1}`, fullName: `Driver ${i + 1}`, licensePlate: `DEMO-${i + 1}` }));
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes("/drivers/available")) {
        const params = new URLSearchParams(url.split("?")[1]);
        const filtered = params.get("q") ? drivers.filter(item => item.licensePlate === params.get("q")) : drivers;
        const offset = Number(params.get("offset")), limit = Number(params.get("limit"));
        return Promise.resolve(response({ data: filtered.slice(offset, offset + limit), total: filtered.length, limit, offset }));
      }
      return Promise.resolve(response({ data: [shipment], total: 1, limit: 20, offset: 0 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<DispatcherDashboard token="fixture" role="DISPATCHER" onRefresh={onRefresh} refreshKey={0} />);
    await screen.findByText("TEST001");
    expect(fetchMock.mock.calls.filter(([url]) => url.includes("/drivers/available"))).toHaveLength(1);
    fireEvent.click(screen.getByLabelText("Chọn tài xế"));
    await screen.findByRole("button", { name: /^Chọn Driver 1 ·/ });
    expect(screen.getAllByRole("button", { name: /^Chọn Driver/ })).toHaveLength(10);
    fireEvent.change(screen.getByLabelText("Tìm tài xế"), { target: { value: "DEMO-2000" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Chọn Driver 2000 ·/ }));
    expect(screen.getByLabelText("Chọn tài xế")).toHaveTextContent("Driver 2000");
    fireEvent.click(screen.getByRole("tab", { name: "Danh sách tài xế" }));
    fireEvent.click(screen.getByRole("tab", { name: /Chờ phân công/ }));
    expect(screen.getByLabelText("Chọn tài xế")).toHaveTextContent("Driver 2000");
    expect(fetchMock.mock.calls.some(([url]) => url.includes("offset=100"))).toBe(false);
  });
  it("keeps each shipment selection independent, including after viewing the driver list", async () => {
    const second = { ...shipment, id: "shipment-2", trackingCode: "TEST002" };
    const fetchMock = vi.fn().mockImplementation((url: string) => Promise.resolve(
      url.includes("/drivers/available") ? response({ data: [driver], total: 1, limit: 100, offset: 0 })
      : url.includes("/shipments?") ? response({ data: [shipment, second], total: 2, limit: 20, offset: 0 })
      : response({})
    ));
    vi.stubGlobal("fetch", fetchMock);
    render(<DispatcherDashboard token="fixture" role="DISPATCHER" onRefresh={onRefresh} refreshKey={0} />);
    await screen.findByText("TEST002");
    const choices = screen.getAllByLabelText("Chọn tài xế");
    fireEvent.click(choices[0]);
    fireEvent.click(await screen.findByRole("button", { name: /^Chọn Tran Van B/ }));
    expect(choices[1]).toHaveTextContent("Tìm và chọn tài xế");
    expect(screen.getAllByRole("button", { name: "Phân công" })[1]).toBeDisabled();
    fireEvent.click(screen.getByRole("tab", { name: "Danh sách tài xế" }));
    expect(screen.queryByRole("button", { name: /để phân công/ })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Chờ phân công/ }));
    expect(screen.getAllByLabelText("Chọn tài xế")[0]).toHaveTextContent("Tran Van B");
    expect(screen.getAllByLabelText("Chọn tài xế")[1]).toHaveTextContent("Tìm và chọn tài xế");
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/assignment"))).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Phân công" })[0]);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes("/assignment"))).toBe(true));
    const call = fetchMock.mock.calls.find(([url]) => url.includes("/assignment"));
    expect(call![0]).toBe("/api/v1/shipments/shipment-1/assignment");
    expect(JSON.parse(call![1].body)).toEqual({ driverId: "driver-1", expectedVersion: 3 });
  });
  it("does not expose driver selection to Admin", async () => {
    const fetchMock = setupFetch();
    render(<DispatcherDashboard token="fixture" role="ADMIN" onRefresh={onRefresh} refreshKey={0} />);
    await screen.findByText("TEST001");
    fireEvent.click(screen.getByRole("tab", { name: "Danh sách tài xế" }));
    expect(await screen.findByText("Tran Van B")).toBeVisible();
    expect(screen.getByText(/Tổng số tài xế 3/)).toBeVisible();
    expect(screen.getByText("Nhận đơn · Không nhận phân công")).toBeVisible();
    expect(screen.getByText("ON-ROUTE")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Trạng thái nhận đơn"), { target: { value: "OFFLINE" } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
      url.startsWith("/api/v1/drivers?") && url.includes("availability=OFFLINE"))).toBe(true));
    expect(screen.queryByRole("button", { name: /để phân công/ })).toBeNull();
  });

});
