import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShipmentStatusActions } from "./ShipmentStatusActions";
import type { Shipment } from "./shipment-data";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const shipment = { id: "s1", currentStatus: "IN_TRANSIT", version: 4 } as Shipment;

it("requires a failure reason and preserves payload/key on uncertain retry", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const fetchMock = vi.fn().mockRejectedValueOnce(new Error("Mạng gián đoạn"))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", fetchMock);
  const refresh = vi.fn();
  render(<ShipmentStatusActions shipment={shipment} onRefresh={refresh} onAccessLost={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Giao thất bại" }));
  expect(fetchMock).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("Nhập lý do");
  fireEvent.change(screen.getByLabelText("Lý do giao thất bại"), { target: { value: " Không liên lạc được " } });
  fireEvent.click(screen.getByRole("button", { name: "Giao thất bại" }));
  await screen.findByText("Mạng gián đoạn");
  fireEvent.click(screen.getByRole("button", { name: "Giao thất bại" }));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  const first = fetchMock.mock.calls[0][1], retry = fetchMock.mock.calls[1][1];
  expect(retry.headers["Idempotency-Key"]).toBe(first.headers["Idempotency-Key"]);
  expect(retry.body).toBe(first.body);
  expect(JSON.parse(first.body)).toEqual({ newStatus: "FAILED_DELIVERY", expectedVersion: 4, reason: "Không liên lạc được" });
});

it.each([403, 404, 409])("handles HTTP %s through authorized refresh or removal", async status => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, { status })));
  const refresh = vi.fn(), lost = vi.fn();
  render(<ShipmentStatusActions shipment={shipment} onRefresh={refresh} onAccessLost={lost} />);
  fireEvent.click(screen.getByRole("button", { name: "Đã giao" }));
  await waitFor(() => expect(status === 409 ? refresh : lost).toHaveBeenCalledTimes(1));
});

it.each(["CREATED", "DELIVERED", "FAILED_DELIVERY"] as const)("offers no transition from %s", currentStatus => {
  render(<ShipmentStatusActions shipment={{ ...shipment, currentStatus }} onRefresh={vi.fn()} onAccessLost={vi.fn()} />);
  expect(screen.queryByRole("button")).toBeNull();
});
