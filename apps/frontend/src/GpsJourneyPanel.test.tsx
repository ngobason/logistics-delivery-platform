import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GpsJourneyPanel } from "./GpsJourneyPanel";

const props = { points: [], total: 0, loadedCount: 0, loading: false, error: "", unstable: false, onRetry: vi.fn(), onLoadMore: vi.fn() };

describe("GpsJourneyPanel", () => {
  it("shows loading and empty states", () => {
    const { rerender } = render(<GpsJourneyPanel {...props} loading />);
    expect(screen.getByRole("status")).toHaveTextContent("Đang tải");
    rerender(<GpsJourneyPanel {...props} />);
    expect(screen.getByText("Chưa có dữ liệu hành trình GPS cho vận đơn này.")).toBeInTheDocument();
  });

  it("shows retry on errors without hiding the map legend", () => {
    render(<GpsJourneyPanel {...props} error="Không được phép" />);
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(props.onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("Không được phép");
    expect(screen.getByText("Tuyến đường đề xuất")).toBeInTheDocument();
  });

  it("shows loaded count, latest timestamp and pagination action", () => {
    render(<GpsJourneyPanel {...props} points={[{ latitude: 10, longitude: 106, recordedAt: "2026-12-16T04:00:00Z", sequenceNumber: 1 }]} total={1200} loadedCount={1000} />);
    fireEvent.click(screen.getByRole("button", { name: "Tải thêm điểm" }));
    expect(props.onLoadMore).toHaveBeenCalledOnce();
    expect(screen.getByText("1.000/1.200 sự kiện đã tải · 1 điểm hợp lệ")).toBeInTheDocument();
    expect(screen.getByText(/Điểm mới nhất đã tải/)).toBeInTheDocument();
  });
});
