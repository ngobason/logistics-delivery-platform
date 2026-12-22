import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EtaDisplay } from "./EtaDisplay";
import { ShipmentDeliveryAssessment } from "./ShipmentDeliveryAssessment";

const instant = Date.parse("2026-12-20T10:00:00Z");
const eta = {
  estimatedDeliveryAt: new Date(instant + 300_000).toISOString(),
  etaObservedAt: new Date(instant - 1000).toISOString(),
  currentStatus: "IN_TRANSIT",
};
describe("ETA presentation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(instant);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });
  it("shows textual AI/rule attribution and switches the entire metadata tuple", () => {
    const view = render(<EtaDisplay {...eta} etaSource="ai" />);
    expect(screen.getByText("ETA do AI dự báo")).toBeVisible();
    view.rerender(<EtaDisplay {...eta} etaSource="rule" />);
    expect(screen.queryByText("ETA do AI dự báo")).toBeNull();
    expect(screen.getByText("ETA theo quy tắc")).toBeVisible();
    view.rerender(
      <EtaDisplay
        {...eta}
        estimatedDeliveryAt={null}
        etaSource="unavailable"
        etaObservedAt={null}
      />,
    );
    expect(screen.getByText("ETA chưa khả dụng")).toBeVisible();
    expect(screen.queryByText("ETA theo quy tắc")).toBeNull();
  });
  it("keeps old-server ETA neutral and never attributes null/invalid timestamps to AI", () => {
    const view = render(
      <EtaDisplay estimatedDeliveryAt={eta.estimatedDeliveryAt} />,
    );
    expect(
      screen.queryByText(/ETA do AI|ETA theo quy tắc|ETA chưa khả dụng/),
    ).toBeNull();
    for (const value of [null, "not-a-date"]) {
      view.rerender(
        <EtaDisplay {...eta} estimatedDeliveryAt={value} etaSource="ai" />,
      );
      expect(screen.queryByText("ETA do AI dự báo")).toBeNull();
      expect(screen.getByText("ETA chưa khả dụng")).toBeVisible();
      expect(screen.queryByText("Chưa có dữ liệu")).toBeNull();
    }
  });
  it("ages ETA by its observation, not a newer GPS position, and clears terminal/future/past estimates", () => {
    const view = render(<EtaDisplay {...eta} etaSource="ai" />);
    act(() => {
      vi.advanceTimersByTime(30_001);
    });
    expect(screen.queryByText("ETA do AI dự báo")).toBeNull();
    expect(screen.getByText("ETA chưa khả dụng")).toBeVisible();
    view.rerender(
      <EtaDisplay {...eta} etaSource="ai" currentStatus="DELIVERED" />,
    );
    expect(screen.queryByText("ETA do AI dự báo")).toBeNull();
    view.rerender(
      <EtaDisplay {...eta} etaSource="ai" currentStatus="FAILED_DELIVERY" />,
    );
    expect(screen.queryByText("ETA do AI dự báo")).toBeNull();
    view.rerender(
      <EtaDisplay
        {...eta}
        etaSource="ai"
        etaObservedAt={new Date(instant + 100_000).toISOString()}
      />,
    );
    expect(screen.queryByText("ETA do AI dự báo")).toBeNull();
    view.rerender(
      <EtaDisplay
        {...eta}
        etaSource="ai"
        estimatedDeliveryAt={new Date(instant - 1).toISOString()}
      />,
    );
    expect(screen.queryByText("ETA do AI dự báo")).toBeNull();
  });
  it("keeps independent risk/overdue flags supplied by the API while source changes", () => {
    const view = render(
      <ShipmentDeliveryAssessment
        {...eta}
        etaSource="ai"
        promisedDeliveryAt={null}
        lateRisk={true}
        isOverdue={true}
      />,
    );
    view.rerender(
      <ShipmentDeliveryAssessment
        {...eta}
        estimatedDeliveryAt={null}
        etaSource="unavailable"
        etaObservedAt={null}
        promisedDeliveryAt={null}
        lateRisk={true}
        isOverdue={true}
      />,
    );
    expect(screen.getByText("Nguy cơ giao trễ: Có")).toBeVisible();
    expect(screen.getByText("Đã quá hạn: Có")).toBeVisible();
  });
});
