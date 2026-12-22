import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { NotificationBell } from "./NotificationBell";

it("shows the global unread total, reads an item and all items, and links to the shipment", async () => {
  const item = {
    id: "event-1", kind: "PICKED_UP", shipmentId: "shipment-1", trackingCode: "TEST-001",
    occurredAt: "2026-12-20T10:00:00Z", readAt: null as string | null,
  };
  let unread = 23;
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") { item.readAt = item.occurredAt; unread--; }
    if (init?.method === "POST") unread = 0;
    return init?.method ? new Response(null, { status: 204 }) : Response.json({ data: [item], unreadCount: unread });
  });
  vi.stubGlobal("fetch", fetchMock);
  const navigate = vi.fn();
  render(<NotificationBell onNavigate={navigate} />);
  fireEvent.click(await screen.findByRole("button", { name: "Thông báo (23 chưa đọc)" }));
  const panel = screen.getByRole("region", { name: "Thông báo gần đây" });
  expect(within(panel).getByText("Đã lấy hàng")).toBeVisible();
  expect(panel.querySelector("time")).toHaveAttribute("datetime", item.occurredAt);
  fireEvent.click(within(panel).getByRole("button", { name: "Đánh dấu đã đọc" }));
  await screen.findByRole("button", { name: "Thông báo (22 chưa đọc)" });
  fireEvent.click(within(panel).getByRole("button", { name: "Đánh dấu tất cả đã đọc" }));
  await screen.findByRole("button", { name: "Thông báo" });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v1/notifications/read-all", expect.objectContaining({ method: "POST" })));
  expect(fetchMock).toHaveBeenCalledWith("/api/v1/notifications/event-1/read", expect.objectContaining({ method: "PATCH" }));
  fireEvent.click(within(panel).getByRole("link", { name: "TEST-001" }));
  expect(navigate).toHaveBeenCalledWith("/shipments/shipment-1");
});
