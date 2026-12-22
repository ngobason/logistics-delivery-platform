
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreateShipmentForm } from "./CreateShipmentForm";
import { normalizePromisedDeliveryAt } from "./shipment-date";
import { mountAzureMapLayer } from "./azure-map-layer";

const camera = vi.hoisted(() => ({ fitBounds: vi.fn(), setView: vi.fn() }));

vi.mock("./azure-map-layer", () => ({
  mountAzureMapLayer: vi.fn(() => () => {}),
}));

vi.mock("react-leaflet", async () => {
  const React = await import("react");

  const map = { ...camera, invalidateSize() {}, getZoom: () => 15, getContainer: () => document.createElement("div") };
  return {
    MapContainer: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", null, children),
    Marker: () => null,
    TileLayer: () => null,
    useMapEvents: () => null,
    useMap: () => map,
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

  it("requires promised delivery time to be after creation time", () => {
    const createdAt = new Date("2026-12-20T15:30:00Z");
    expect(normalizePromisedDeliveryAt("2026-12-20T15:31:00Z", createdAt)).toEqual({
      valid: true,
      value: "2026-12-20T15:31:00.000Z",
    });
    expect(normalizePromisedDeliveryAt("2026-12-20T15:30:00Z", createdAt)).toMatchObject({
      valid: false,
      error: "not-after-creation",
    });
    expect(normalizePromisedDeliveryAt("2026-12-20T15:29:59Z", createdAt)).toMatchObject({
      valid: false,
      error: "not-after-creation",
    });
    expect(normalizePromisedDeliveryAt("not-a-date", createdAt)).toEqual({
      valid: false,
      value: null,
      error: "invalid",
    });
    expect(normalizePromisedDeliveryAt("", createdAt)).toEqual({ valid: true, value: null });
  });

  it("blocks shipment creation when promised delivery is in the past", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({}),
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <CreateShipmentForm token="test-token" role="CUSTOMER" onCreated={onCreated} />,
    );
    fireEvent.change(screen.getByLabelText(/T\u00ean ng\u01b0\u1eddi nh\u1eadn/), {
      target: { value: "Nguyen Van E" },
    });
    fireEvent.change(screen.getByLabelText(/S\u1ed1 \u0111i\u1ec7n tho\u1ea1i/), {
      target: { value: "0912345678" },
    });

    const past = new Date(Date.now() - 60 * 60 * 1000);
    const pastDateTimeLocal = [
      past.getFullYear(),
      String(past.getMonth() + 1).padStart(2, "0"),
      String(past.getDate()).padStart(2, "0"),
    ].join("-") + `T${String(past.getHours()).padStart(2, "0")}:${String(past.getMinutes()).padStart(2, "0")}`;
    fireEvent.change(screen.getByLabelText(/Th\u1eddi gian giao cam k\u1ebft/), {
      target: { value: pastDateTimeLocal },
    });
    fireEvent.click(screen.getByRole("button", { name: "T\u1ea1o v\u1eadn \u0111\u01a1n" }));

    expect(await screen.findByText(
      "Th\u1eddi gian cam k\u1ebft ph\u1ea3i sau th\u1eddi \u0111i\u1ec3m t\u1ea1o \u0111\u01a1n.",
    )).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/v1/shipments")).toBe(false);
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
    const promisedAt = new Date(Date.now() + 60 * 60 * 1000);
    const dateTimeLocal = [
      promisedAt.getFullYear(),
      String(promisedAt.getMonth() + 1).padStart(2, "0"),
      String(promisedAt.getDate()).padStart(2, "0"),
    ].join("-") + `T${String(promisedAt.getHours()).padStart(2, "0")}:${String(promisedAt.getMinutes()).padStart(2, "0")}`;
    fireEvent.change(screen.getByLabelText(/Thời gian giao cam kết/), {
      target: { value: dateTimeLocal },
    });

    fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));

    expect(
      await screen.findByRole("button", { name: "Gửi lại vận đơn" }),
    ).toBeInTheDocument();

    vi.useFakeTimers();
    vi.setSystemTime(new Date(new Date(dateTimeLocal).getTime() + 60_000));
    fireEvent.click(screen.getByRole("button", { name: "Gửi lại vận đơn" }));
    vi.useRealTimers();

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
    expect(JSON.parse(secondRequest.body).promisedDeliveryAt).toBe(new Date(dateTimeLocal).toISOString());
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
  const futureTime = new Date(Date.now() + 60 * 60 * 1000);
  const dateTimeLocal = [
    futureTime.getFullYear(),
    String(futureTime.getMonth() + 1).padStart(2, "0"),
    String(futureTime.getDate()).padStart(2, "0"),
  ].join("-") + `T${String(futureTime.getHours()).padStart(2, "0")}:${String(futureTime.getMinutes()).padStart(2, "0")}`;
  fireEvent.change(screen.getByLabelText(/Th\u1eddi gian giao cam k\u1ebft/), {
    target: { value: dateTimeLocal },
  });

  fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));

  expect(
    await screen.findByRole("button", { name: "Gửi lại vận đơn" }),
  ).toBeInTheDocument();

  const firstRequest = fetchMock.mock.calls[0][1];

  vi.useFakeTimers();
  vi.setSystemTime(new Date(new Date(dateTimeLocal).getTime() + 60_000));
  fireEvent.click(
    screen.getByRole("button", { name: "Gửi lại vận đơn" }),
  );
  vi.useRealTimers();

  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const secondRequest = fetchMock.mock.calls[1][1];

  expect(secondRequest.headers["Idempotency-Key"]).toBe(
    firstRequest.headers["Idempotency-Key"],
  );
  expect(secondRequest.body).toBe(firstRequest.body);
  expect(JSON.parse(secondRequest.body).recipientName).toBe("Nguyen Van C");
  expect(JSON.parse(secondRequest.body).promisedDeliveryAt).toBe(
    new Date(dateTimeLocal).toISOString(),
  );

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
  ).toHaveLength(1);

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


afterEach(() => vi.unstubAllEnvs());

it("commits valid Azure picker coordinates on blur without remounting the map or fitting when switching pins", () => {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "azure");
  render(<CreateShipmentForm token="fixture" role="CUSTOMER" onCreated={vi.fn()} />);
  fireEvent.click(screen.getByText("Nhập hoặc xem tọa độ hai điểm"));
  const pickup = screen.getByLabelText(/Vĩ độ điểm lấy/);
  const dropoff = screen.getByLabelText(/Kinh độ điểm giao/);
  expect(camera.fitBounds).toHaveBeenCalledTimes(1);
  for (const value of ["", "1", "10", "10.7", "10.77"]) {
    fireEvent.change(pickup, { target: { value } });
  }
  expect(camera.fitBounds).toHaveBeenCalledTimes(1);
  expect(mountAzureMapLayer).toHaveBeenCalledTimes(1);
  fireEvent.blur(pickup);
  expect(camera.fitBounds).toHaveBeenCalledTimes(2);
  fireEvent.change(dropoff, { target: { value: "181" } });
  fireEvent.blur(dropoff);
  expect(camera.fitBounds).toHaveBeenCalledTimes(2);
  fireEvent.change(dropoff, { target: { value: "106.7" } });
  fireEvent.blur(dropoff);
  expect(camera.fitBounds).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole("button", { name: /Ghim điểm giao/ }));
  expect(camera.fitBounds).toHaveBeenCalledTimes(3);
  expect(mountAzureMapLayer).toHaveBeenCalledTimes(1);
});

it.each(["enabled", "disabled", "azure"])("accepts manual coordinates and addresses, rejects invalid coordinates (%s)", async mode => {
  vi.stubEnv("VITE_EXTERNAL_PROVIDERS", mode);
  const fetchMock = vi.fn().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", fetchMock);
  render(<CreateShipmentForm token="fixture" role="CUSTOMER" onCreated={vi.fn()} />);
  fireEvent.change(screen.getByLabelText(/Tên người nhận/), { target: { value: "Người nhận mẫu" } });
  fireEvent.change(screen.getByLabelText(/Số điện thoại/), { target: { value: "0900000000" } });
  fireEvent.change(screen.getByLabelText(/Địa chỉ lấy hàng/), { target: { value: "Địa chỉ lấy thủ công" } });
  fireEvent.change(screen.getByLabelText(/Địa chỉ giao hàng/), { target: { value: "Địa chỉ giao thủ công" } });
  const lat = screen.getByLabelText(/Vĩ độ điểm lấy/);
  expect(lat).not.toHaveAttribute("readonly");
  fireEvent.change(lat, { target: { value: "91" } });
  fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));
  expect(screen.getByText("Giá trị phải nằm trong khoảng -90 đến 90.")).toBeVisible();
  fireEvent.change(lat, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));
  expect(fetchMock.mock.calls.filter(([path]) => path === "/api/v1/shipments")).toHaveLength(0);
  fireEvent.change(lat, { target: { value: "10.123456" } });
  fireEvent.click(screen.getByRole("button", { name: "Tạo vận đơn" }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([path]) => path === "/api/v1/shipments")).toBe(true));
  const call = fetchMock.mock.calls.find(([path]) => path === "/api/v1/shipments");
  expect(JSON.parse(call![1].body).pickup.coordinates.latitude).toBe(10.123456);
  expect(JSON.parse(call![1].body).pickup.address).toBe("Địa chỉ lấy thủ công");
  expect(JSON.parse(call![1].body).dropoff.address).toBe("Địa chỉ giao thủ công");
  if (mode === "disabled") expect(fetchMock.mock.calls.map(([path]) => path)).toEqual(["/api/v1/shipments"]);
});
