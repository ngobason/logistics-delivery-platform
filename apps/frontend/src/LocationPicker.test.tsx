
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import LocationPicker from "./LocationPicker";

vi.mock("react-leaflet", async () => {
  const React = await import("react");

  return {
    MapContainer: ({ children }: { children?: ReactNode }) =>
      React.createElement("div", null, children),
    Marker: () => null,
    TileLayer: () => null,
    useMapEvents: () => null,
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

    rerender(
      <LocationPicker
        {...props}
        latitude={11}
        longitude={107}
      />,
    );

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
});
