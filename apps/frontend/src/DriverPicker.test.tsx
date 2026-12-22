import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DriverDirectory, DriverPicker } from "./DriverPicker";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps the picker open when its detail dialog closes", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => Promise.resolve(Response.json(url.includes("/available?") ? { data: [driver], total: 1 } : {
    ...driver, updatedAt: "2026-12-21T10:00:00Z", shipmentCounts: { total: 0, active: 0, delivered: 0, failedDelivery: 0 }, activeShipments: [],
  }))));
  const change = vi.fn();
  render(<DriverPicker id="picker" token="fixture" value="" drivers={[]} onChange={change} disabled={false} shipmentCode="FIXTURE-001" />);
  fireEvent.click(screen.getByRole("button", { name: /Tìm và chọn tài xế/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Xem chi tiết Đặng An" }));
  await screen.findByRole("region", { name: "Hồ sơ tài xế" });
  const detail = screen.getByRole("dialog", { name: "Chi tiết tài xế" });
  fireEvent(detail, new Event("close", { bubbles: true }));
  expect(screen.getByRole("dialog", { name: "Chọn tài xế" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Đóng chi tiết" }));
  expect(screen.getByRole("dialog", { name: "Chọn tài xế" })).toBeVisible();
  expect(change).not.toHaveBeenCalled();
});
const driver = { driverId: "d1", fullName: "Đặng An", licensePlate: "DEMO-001", vehicleType: "MOTORBIKE", availabilityStatus: "AVAILABLE" as const };
const page = () => Response.json({ data: [driver], total: 1, limit: 10, offset: 0 });

it("opens with shipment context, restores focus on cancel, and does not select automatically", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(page()));
  const change = vi.fn();
  render(<><label htmlFor="picker">Chọn tài xế</label><DriverPicker id="picker" token="fixture" value="" drivers={[]} onChange={change} disabled={false} shipmentCode="FIXTURE-001" /></>);
  const opener = screen.getByLabelText("Chọn tài xế");
  fireEvent.click(opener);
  expect(screen.getByRole("dialog")).toHaveTextContent("FIXTURE-001");
  expect(screen.getByLabelText("Tìm tài xế")).toHaveFocus();
  await screen.findByRole("button", { name: /^Chọn Đặng An/ });
  expect(change).not.toHaveBeenCalled();
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(opener).toHaveFocus();
});

it("aborts outdated searches and ignores responses that arrive after a newer query", async () => {
  let resolveOld!: (response: Response) => void;
  const fetchMock = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { resolveOld = resolve; }))
    .mockResolvedValue(page());
  vi.stubGlobal("fetch", fetchMock);
  render(<DriverDirectory token="fixture" />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByLabelText("Tìm tài xế"), { target: { value: "DEMO-001" } });
  expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  await screen.findByText("Đặng An");
  await act(async () => resolveOld(Response.json({ data: [], total: 0, limit: 10, offset: 0 })));
  expect(screen.getByText("Đặng An")).toBeVisible();
  expect(fetchMock.mock.calls[1][0]).toContain("q=DEMO-001");
});

it("filters and pages on the server instead of appending thousands of driver rows", async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [driver], total: 2500, limit: 10, offset: 0 }));
  vi.stubGlobal("fetch", fetchMock);
  render(<DriverDirectory token="fixture" />);
  await screen.findByText("Đặng An");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Sau" }));
  await waitFor(() => expect(fetchMock.mock.calls[1][0]).toContain("offset=10"));
  fireEvent.change(screen.getByLabelText("Loại xe"), { target: { value: "VAN" } });
  await waitFor(() => expect(fetchMock.mock.calls[2][0]).toContain("offset=0&vehicleType=VAN"));
});
