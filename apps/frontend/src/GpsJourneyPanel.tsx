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
  return <section className="gps-journey" aria-label="Hành trình GPS thực tế">
    <div className="gps-journey-heading">
      <h4>Hành trình GPS thực tế</h4>
      <span>{points.length.toLocaleString("vi-VN")} điểm hợp lệ đã tải · {loadedCount.toLocaleString("vi-VN")} điểm từ server</span>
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
      <span><i className="journey-legend-actual" />Hành trình GPS thực tế</span>
      <span><i className="journey-legend-planned" />Tuyến đường đề xuất</span>
      <span><i className="journey-legend-current" />Vị trí GPS hiện tại</span>
      <span><i className="journey-legend-destination" />Điểm giao hàng</span>
    </div>
  </section>;
}
