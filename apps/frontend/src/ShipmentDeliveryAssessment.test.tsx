import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ShipmentDeliveryAssessment } from "./ShipmentDeliveryAssessment";

const promisedDeliveryAt = "2026-12-20T10:00:00Z";

describe("ShipmentDeliveryAssessment", () => {
  it("shows promised delivery and a clear missing ETA state", () => {
    render(
      <ShipmentDeliveryAssessment
        promisedDeliveryAt={promisedDeliveryAt}
        estimatedDeliveryAt={null}
        lateRisk={false}
        isOverdue={false}
      />,
    );

    expect(screen.getByText("Thời gian giao cam kết")).toBeInTheDocument();
    expect(screen.getByText("Thời gian giao dự kiến (ETA)")).toBeInTheDocument();
    expect(screen.getAllByText("Chưa có dữ liệu")).toHaveLength(1);
    expect(screen.getByText("Nguy cơ giao trễ: Không")).toBeInTheDocument();
    expect(screen.getByText("Đã quá hạn: Không")).toBeInTheDocument();
  });

  it("shows late risk when supplied by the API", () => {
    render(
      <ShipmentDeliveryAssessment
        promisedDeliveryAt={promisedDeliveryAt}
        estimatedDeliveryAt="2026-12-21T10:00:00Z"
        lateRisk={true}
        isOverdue={false}
      />,
    );

    expect(screen.getByText("Nguy cơ giao trễ: Có")).toBeInTheDocument();
    expect(screen.getByText("Đã quá hạn: Không")).toBeInTheDocument();
  });

  it("shows overdue independently of ETA and late risk", () => {
    render(
      <ShipmentDeliveryAssessment
        promisedDeliveryAt={promisedDeliveryAt}
        estimatedDeliveryAt={null}
        lateRisk={false}
        isOverdue={true}
      />,
    );

    expect(screen.getByText("Nguy cơ giao trễ: Không")).toBeInTheDocument();
    expect(screen.getByText("Đã quá hạn: Có")).toBeInTheDocument();
  });

  it("shows both API warnings when both flags are true", () => {
    render(
      <ShipmentDeliveryAssessment
        promisedDeliveryAt={promisedDeliveryAt}
        estimatedDeliveryAt="2026-12-21T10:00:00Z"
        lateRisk={true}
        isOverdue={true}
      />,
    );

    expect(screen.getByText("Nguy cơ giao trễ: Có")).toBeInTheDocument();
    expect(screen.getByText("Đã quá hạn: Có")).toBeInTheDocument();
  });
});
