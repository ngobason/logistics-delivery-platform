import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GpsJourneyPanel } from "./GpsJourneyPanel";

const props = {
  points: [], loadedCount: 0, hasMore: false, loading: false, error: "",
  onRetry: vi.fn(), onRefresh: vi.fn(), onLoadMore: vi.fn(),
};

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

  it("shows cursor page progress, refresh and load-more actions", () => {
    render(<GpsJourneyPanel
      {...props}
      points={[{ eventId: "e1", driverId: "d1", shipmentId: "s1", latitude: 10, longitude: 106,
        recordedAt: "2026-12-16T04:00:00Z", receivedAt: "2026-12-16T04:00:01Z", sequenceNumber: 1 }]}
      loadedCount={100}
      hasMore
    />);
    fireEvent.click(screen.getByRole("button", { name: "Tải thêm điểm" }));
    fireEvent.click(screen.getByRole("button", { name: "Làm mới lịch sử" }));
    expect(props.onLoadMore).toHaveBeenCalledOnce();
    expect(props.onRefresh).toHaveBeenCalledOnce();
    expect(screen.getByText("1 điểm hợp lệ đã tải · 100 điểm từ server")).toBeInTheDocument();
    expect(screen.getByText(/Điểm mới nhất đã tải/)).toBeInTheDocument();
  });

  it("does not offer another cursor page when nextCursor is null", () => {
    render(<GpsJourneyPanel {...props} loadedCount={100} />);
    expect(screen.queryByRole("button", { name: "Tải thêm điểm" })).not.toBeInTheDocument();
  });
});
