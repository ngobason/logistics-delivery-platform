import type { GpsJourneyPoint } from "./gps-journey";

export function GpsJourneyPanel({ points, loadedCount, hasMore, loading, error, onRetry, onRefresh, onLoadMore }: {
  points: GpsJourneyPoint[];
  loadedCount: number;
  hasMore: boolean;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onRefresh: () => void;
  onLoadMore: () => void;
}) {
  return <section className="gps-journey" aria-label="Lịch sử hành trình">
    <div className="gps-journey-heading">
      <h4>Lịch sử hành trình</h4>
      <span>{points.length.toLocaleString("vi-VN")} điểm hợp lệ · {loadedCount.toLocaleString("vi-VN")} điểm đã nhận</span>
    </div>
    {loading && <p role="status">Đang tải hành trình GPS…</p>}
    {error && <div className="gps-journey-error" role="alert">
      <span>{error}</span>
      <button className="secondary-button" onClick={onRetry}>Thử lại</button>
    </div>}
    {!loading && !error && loadedCount === 0 && <p>Chưa có dữ liệu hành trình GPS cho vận đơn này.</p>}
    {!loading && !error && loadedCount > 0 && points.length === 0 && <p>Không có điểm GPS hợp lệ để vẽ hành trình.</p>}
    {points.length > 0 && <p>Điểm mới nhất đã tải: {new Date(points.at(-1)!.recordedAt).toLocaleString("vi-VN")}</p>}
    <div className="gps-journey-actions">
      <button className="secondary-button" onClick={onRefresh} disabled={loading}>Làm mới lịch sử</button>
      {hasMore && <button className="secondary-button" onClick={onLoadMore} disabled={loading}>Tải thêm điểm</button>}
    </div>
    <div className="gps-journey-legend" aria-label="Chú giải bản đồ">
      <span><i className="journey-legend-actual" />Đã đi</span>
      <span><i className="journey-legend-planned" />Tuyến dự kiến</span>
      <span><i className="journey-legend-current" />Tài xế</span>
      <span><i className="journey-legend-destination" />Điểm giao</span>
    </div>
  </section>;
}
