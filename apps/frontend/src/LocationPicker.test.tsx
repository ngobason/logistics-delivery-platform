import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import LocationPicker from "./LocationPicker";
import { mountAzureMapLayer } from "./azure-map-layer";

vi.mock("./azure-map-layer", () => ({
  mountAzureMapLayer: vi.fn((_map: unknown, _fetch: unknown, _token: string, unavailable: (value: boolean) => void) => {
    unavailable(true);
    return () => {};
  }),
}));

vi.mock("react-leaflet", async () => {
  const React = await import("react");

  return {
    MapContainer: ({ children }: { children?: ReactNode }) =>
      React.createElement("div", null, children),
    Marker: () => null,
    TileLayer: ({ eventHandlers }: { eventHandlers: { tileerror: () => void } }) => React.createElement("button", { onClick: eventHandlers.tileerror }, "Fail tiles"),
    useMapEvents: () => null,
    useMap: () => ({
      invalidateSize() {},
      fitBounds() {},
      setView() {},
      getZoom: () => 15,
      getContainer: () => document.createElement("div"),
    }),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function mockResponse(address: string) {
  return {
    ok: true,
    json: async () => ({ address }),
  } as Response;
}

describe("LocationPicker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("không cho kết quả geocoding cũ ghi đè địa chỉ mới", async () => {
    const firstRequest = deferred<Response>();
    const secondRequest = deferred<Response>();

    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(firstRequest.promise)
      .mockReturnValueOnce(secondRequest.promise);

    vi.stubGlobal("fetch", fetchMock);

    const onAddressChange = vi.fn();
    const onChange = vi.fn();

    const props = {
      latitude: 10,
      longitude: 106,
      onChange,
      onAddressChange,
      token: "test-token",
      manualAddress: false,
    };

    const { rerender } = render(<LocationPicker {...props} />);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(<LocationPicker {...props} latitude={11} longitude={107} />);

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      secondRequest.resolve(mockResponse("Địa chỉ B"));
      await secondRequest.promise;
    });

    await act(async () => {
      firstRequest.resolve(mockResponse("Địa chỉ A"));
      await firstRequest.promise;
    });

    expect(onAddressChange).toHaveBeenCalledTimes(1);
    expect(onAddressChange).toHaveBeenCalledWith("Địa chỉ B");
  });

  it("không gọi reverse geocoding khi người dùng nhập địa chỉ thủ công", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(
      <LocationPicker
        latitude={10}
        longitude={106}
        onChange={vi.fn()}
        onAddressChange={vi.fn()}
        token="test-token"
        manualAddress={true}
      />,
    );

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hủy tra cứu của ghim cũ khi đổi nhanh sang điểm khác", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.stubGlobal("fetch", fetchMock);
    const pickup = vi.fn();
    const dropoff = vi.fn();
    const props = {
      token: "fixture-token",
      manualAddress: false,
      onChange: vi.fn(),
    };
    const view = render(
      <LocationPicker
        {...props}
        latitude={10}
        longitude={106}
        point="pickup"
        onAddressChange={pickup}
      />,
    );
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    view.rerender(
      <LocationPicker
        {...props}
        latitude={11}
        longitude={107}
        point="dropoff"
        onAddressChange={dropoff}
      />,
    );
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    await act(async () => {
      second.resolve(mockResponse("Địa chỉ giao mới"));
      first.resolve(mockResponse("Địa chỉ lấy cũ"));
    });
    expect(pickup).not.toHaveBeenCalled();
    expect(dropoff).toHaveBeenCalledExactlyOnceWith("Địa chỉ giao mới");
  });
  it("reports blocked tiles and geocoding 503 without replacing a manual address", async () => {
    const changed = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ code: "GEOCODE_UNAVAILABLE" }, { status: 503 })));
    render(<LocationPicker latitude={10} longitude={106} token="fixture" manualAddress={false} onChange={vi.fn()} onAddressChange={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Fail tiles" }));
    expect(screen.getByText(/Không tải được nền bản đồ/)).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText(/Không thể tự tìm địa chỉ/)).toBeVisible();
    expect(changed).not.toHaveBeenCalled();
  });

  it("skips tiles and reverse geocoding in the restricted build", async () => {
    vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "disabled");
    const fetchMock = vi.fn();
    const changed = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<LocationPicker latitude={10} longitude={106} token="fixture" manualAddress={false}
      onChange={vi.fn()} onAddressChange={changed} />);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(screen.queryByRole("button", { name: "Fail tiles" })).toBeNull();
    expect(screen.getByText(/nhập địa chỉ và tọa độ thủ công/)).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("uses the Azure map layer with manual addresses and no reverse-geocoding request", async () => {
    vi.stubEnv("VITE_EXTERNAL_PROVIDERS", "azure");
    const fetchMock = vi.fn();
    const changed = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<LocationPicker latitude={10} longitude={106} token="fixture" manualAddress={false}
      onChange={vi.fn()} onAddressChange={changed} />);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(mountAzureMapLayer).toHaveBeenCalledWith(expect.anything(), expect.any(Function), "fixture", expect.any(Function));
    expect(screen.queryByRole("button", { name: "Fail tiles" })).toBeNull();
    expect(screen.getByText(/nhập địa chỉ và tọa độ thủ công/)).toBeVisible();
    expect(screen.getByText("Đang dùng địa chỉ nhập thủ công.")).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

});
