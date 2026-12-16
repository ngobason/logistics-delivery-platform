import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";

vi.mock("./DriverDashboard", () => ({ default: () => null }));
vi.mock("./DispatcherDashboard", () => ({ default: () => null }));
vi.mock("./TrackingMap", () => ({ TrackingMap: () => null }));
vi.mock("./CreateShipmentForm", () => ({
  CreateShipmentForm: ({ role }: { role: string }) => (
    <section aria-label="Tạo vận đơn">
      <h3>Tạo vận đơn mới</h3>
      <p>{role}</p>
    </section>
  ),
}));

function response(data: unknown) {
  return { ok: true, status: 200, json: async () => data } as Response;
}

describe("App shipment creation session", () => {
  beforeEach(() => {
    const rolesByToken: Record<string, string> = {
      "customer-token": "CUSTOMER",
      "dispatcher-token": "DISPATCHER",
      "driver-token": "DRIVER",
    };

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/v1/health") return Promise.resolve(response({ status: "ok" }));
      const authorization = new Headers(init?.headers).get("Authorization") ?? "";
      const token = authorization.replace(/^Bearer\s+/, "");
      return Promise.resolve(response({
        data: [], total: 0, limit: 10, offset: 0,
        role: rolesByToken[token] ?? "DRIVER",
      }));
    }));
  });

  it("replaces the creation form when the token changes and hides it for drivers", async () => {
    render(<App />);
    const tokenInput = screen.getByLabelText("JWT thử nghiệm");

    fireEvent.change(tokenInput, { target: { value: "customer-token" } });
    const form = await screen.findByRole("region", { name: "Tạo vận đơn" });
    expect(within(form).getByText("CUSTOMER")).toBeInTheDocument();
    expect(screen.getAllByRole("region", { name: "Tạo vận đơn" })).toHaveLength(1);

    fireEvent.change(tokenInput, { target: { value: "dispatcher-token" } });
    await waitFor(() => {
      const forms = screen.getAllByRole("region", { name: "Tạo vận đơn" });
      expect(forms).toHaveLength(1);
      expect(within(forms[0]).getByText("DISPATCHER")).toBeInTheDocument();
    });

    fireEvent.change(tokenInput, { target: { value: "driver-token" } });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Tạo vận đơn" })).not.toBeInTheDocument();
    });
  });
});
