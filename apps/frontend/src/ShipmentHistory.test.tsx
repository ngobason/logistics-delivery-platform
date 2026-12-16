import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ShipmentHistory } from "./ShipmentHistory";

function response(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  } as Response;
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    eventId: "event-1",
    eventType: "SHIPMENT_STATUS_CHANGED",
    fromStatus: "IN_TRANSIT",
    toStatus: "FAILED_DELIVERY",
    occurredAt: "2026-12-01T10:00:00Z",
    reason: "Recipient unavailable",
    ...overrides,
  };
}

function page(events: unknown[], total = events.length, offset = 0) {
  return { shipmentId: "shipment-1", events, total, limit: 20, offset };
}

function transition(text: string) {
  return screen.getByText((_, element) =>
    Boolean(element?.classList.contains("shipment-history-transition")) &&
    Boolean(element?.textContent?.includes(text)),
  );
}

describe("ShipmentHistory", () => {
  it("loads history with the API contract and displays timestamp, transition, reason, and total", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(page([event()], 3)));
    vi.stubGlobal("fetch", fetchMock);

    render(<ShipmentHistory shipmentId="shipment-1" token="test-token" />);

    expect(await screen.findByText("Lý do giao thất bại: Recipient unavailable")).toBeInTheDocument();
    expect(screen.getByText(/Đang vận chuyển.*Giao thất bại/)).toBeInTheDocument();
    expect(screen.getByText("3 sự kiện")).toBeInTheDocument();
    expect(screen.getByRole("time")).toHaveAttribute("dateTime", "2026-12-01T10:00:00Z");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/shipments/shipment-1/history?limit=20&offset=0",
      expect.objectContaining({
        headers: { Authorization: "Bearer test-token" },
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("orders equal-timestamp transitions by their status chain", async () => {
    const sameTime = "2026-12-01T10:00:00.000Z";
    const events = [
      event({ eventId: "a", fromStatus: "PICKED_UP", toStatus: "IN_TRANSIT", occurredAt: sameTime, reason: null }),
      event({ eventId: "b", fromStatus: null, toStatus: "CREATED", occurredAt: sameTime, reason: null }),
      event({ eventId: "c", fromStatus: "ASSIGNED", toStatus: "PICKED_UP", occurredAt: sameTime, reason: null }),
      event({ eventId: "d", fromStatus: "CREATED", toStatus: "ASSIGNED", occurredAt: sameTime, reason: null }),
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(page(events))));

    const { container } = render(
      <ShipmentHistory shipmentId="shipment-1" token="test-token" />,
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".shipment-history-transition")).toHaveLength(4);
    });
    expect(
      [...container.querySelectorAll(".shipment-history-transition")].map((node) => node.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual([
      "— → Mới tạo",
      "Mới tạo → Đã phân công",
      "Đã phân công → Đã lấy hàng",
      "Đã lấy hàng → Đang vận chuyển",
    ]);
  });

  it("shows loading while the request is pending", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

    render(<ShipmentHistory shipmentId="shipment-1" token="test-token" />);

    expect(screen.getByRole("status")).toHaveTextContent("Đang tải lịch sử");
  });

  it("shows an empty state for an empty event list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(page([]))));

    render(<ShipmentHistory shipmentId="shipment-1" token="test-token" />);

    expect(await screen.findByText("Chưa có sự kiện lịch sử.")).toBeInTheDocument();
    expect(screen.getByText("0 sự kiện")).toBeInTheDocument();
  });

  it("shows the API error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ message: "Access denied" }, 403)));

    render(<ShipmentHistory shipmentId="shipment-1" token="test-token" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Access denied");
  });

  it("requests the next page with the contract limit and offset", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(page([event()], 21, 0)))
      .mockResolvedValueOnce(response(page([event({ eventId: "event-21", reason: null })], 21, 20)));
    vi.stubGlobal("fetch", fetchMock);

    render(<ShipmentHistory shipmentId="shipment-1" token="test-token" />);
    await waitFor(() => expect(transition("Đang vận chuyển → Giao thất bại")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Sau" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/v1/shipments/shipment-1/history?limit=20&offset=20",
    );
    expect(await screen.findByText("21–21 / 21")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sau" })).toBeDisabled();
  });

  it("does not let an older shipment/session response replace current history", async () => {
    let resolveOld!: (value: Response) => void;
    const oldResponse = new Promise<Response>((resolve) => { resolveOld = resolve; });
    const fetchMock = vi.fn()
      .mockReturnValueOnce(oldResponse)
      .mockResolvedValueOnce(response(page([event({
        eventId: "new-event",
        fromStatus: "CREATED",
        toStatus: "ASSIGNED",
        reason: null,
      })])));
    vi.stubGlobal("fetch", fetchMock);

    const view = render(<ShipmentHistory shipmentId="shipment-old" token="old-session" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    view.rerender(<ShipmentHistory shipmentId="shipment-new" token="new-session" />);

    await waitFor(() => expect(transition("Mới tạo → Đã phân công")).toBeInTheDocument());
    resolveOld(response(page([event({
      eventId: "old-event",
      fromStatus: "IN_TRANSIT",
      toStatus: "FAILED_DELIVERY",
    })])));

    await waitFor(() => {
      expect(screen.queryByText((_, element) =>
        Boolean(element?.classList.contains("shipment-history-transition")) &&
        Boolean(element?.textContent?.includes("Đang vận chuyển → Giao thất bại")),
      )).not.toBeInTheDocument();
      expect(transition("Mới tạo → Đã phân công")).toBeInTheDocument();
    });
    expect(fetchMock.mock.calls[1][0]).toContain("shipment-new/history");
    expect(fetchMock.mock.calls[1][1].headers).toEqual({ Authorization: "Bearer new-session" });
  });
});
