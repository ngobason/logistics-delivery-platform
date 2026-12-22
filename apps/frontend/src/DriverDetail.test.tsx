import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DriverDetail } from "./DriverDetail";
import { DriverDirectory } from "./DriverPicker";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const data = {
  driverId: "d1", fullName: "Tài xế thử nghiệm", licensePlate: "DEMO-001", vehicleType: "MOTORBIKE", availabilityStatus: "BUSY", updatedAt: "2026-12-21T10:00:00Z",
  shipmentCounts: { total: 8, active: 1, delivered: 6, failedDelivery: 1 },
  activeShipments: [{ id: "s1", trackingCode: "DEMO-ACTIVE", currentStatus: "IN_TRANSIT", pickupAddress: "Điểm lấy thử nghiệm", dropoffAddress: "Điểm giao thử nghiệm" }],
};
it("opens operational detail without choosing a driver or sending a write", async () => {
  const fetchMock = vi.fn().mockImplementation((url: string) => Promise.resolve(Response.json(url.includes("/available?") ? { data: [data], total: 1 } : data)));
  vi.stubGlobal("fetch", fetchMock);
  const choose = vi.fn();
  render(<DriverDirectory token="fixture" onChoose={choose} />);
  fireEvent.click(await screen.findByRole("button", { name: "Xem chi tiết Tài xế thử nghiệm" }));
  expect(await screen.findByText("DEMO-ACTIVE")).toBeVisible();
  expect(screen.getByText("Đang bận")).toBeVisible();
  expect(choose).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls.every(([, options]) => !options.method || options.method === "GET")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Đóng chi tiết" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("hides old detail immediately on identity change, aborts the old read and ignores its late response", async () => {
  let resolveOld!: (value: Response) => void;
  const fetchMock = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockResolvedValue(Response.json({ ...data, fullName: "Tài xế mới" }));
  vi.stubGlobal("fetch", fetchMock);
  const { rerender } = render(<DriverDetail token="fixture" driverId="old" onClose={vi.fn()} />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  rerender(<DriverDetail token="fixture" driverId="new" onClose={vi.fn()} />);
  expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  await screen.findByText("Tài xế mới");
  await act(async () => resolveOld(Response.json(data)));
  expect(screen.queryByText(data.fullName)).toBeNull();
});
it("clears old facts on refresh and renders a denied read without stale work", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json({}, { status: 403 })));
  render(<DriverDetail token="one" driverId="d1" onClose={vi.fn()} />);
  await screen.findByText("DEMO-ACTIVE");
  fireEvent.click(screen.getByRole("button", { name: "Làm mới hồ sơ" }));
  expect(screen.queryByText("DEMO-ACTIVE")).toBeNull();
  expect(await screen.findByRole("alert")).toHaveTextContent("không còn quyền");
  expect(screen.queryByText("DEMO-ACTIVE")).toBeNull();
});
