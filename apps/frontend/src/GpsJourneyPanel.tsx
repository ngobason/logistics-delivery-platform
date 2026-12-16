import type { GpsJourneyPoint } from "./gps-journey";

export function GpsJourneyPanel({ points, total, loadedCount, loading, error, unstable, onRetry, onLoadMore }: {
  points: GpsJourneyPoint[]; total: number; loadedCount: number; loading: boolean; error: string; unstable: boolean;
  onRetry: () => void; onLoadMore: () => void;
}) {
  return <section className="gps-journey" aria-label="Hành trình GPS thực tế">
    <div className="gps-journey-heading"><h4>Hành trình GPS thực tế</h4><span>{loadedCount.toLocaleString("vi-VN")}/{total.toLocaleString("vi-VN")} sự kiện đã tải · {points.length.toLocaleString("vi-VN")} điểm hợp lệ</span></div>
    {loading && <p role="status">Đang tải hành trình GPS…</p>}
    {error && <div className="gps-journey-error" role="alert"><span>{error}</span><button className="secondary-button" onClick={onRetry}>Thử lại</button></div>}
    {!loading && !error && total === 0 && <p>Chưa có dữ liệu hành trình GPS cho vận đơn này.</p>}
    {!loading && !error && total > 0 && points.length === 0 && <p>Không có điểm GPS hợp lệ để vẽ hành trình.</p>}
    {unstable && <p className="tracking-stale">Dữ liệu thay đổi trong lúc tải; danh sách có thể chưa đầy đủ. Hãy tải lại.</p>}
    {points.length > 0 && <p>Điểm mới nhất đã tải: {new Date(points.at(-1)!.recordedAt).toLocaleString("vi-VN")}</p>}
    {loadedCount < total && !loading && !error && <button className="secondary-button" onClick={onLoadMore}>Tải thêm điểm</button>}
    <div className="gps-journey-legend" aria-label="Chú giải bản đồ">
      <span><i className="journey-legend-actual" />Hành trình GPS thực tế</span>
      <span><i className="journey-legend-planned" />Tuyến đường đề xuất</span>
      <span><i className="journey-legend-current" />Vị trí GPS hiện tại</span>
      <span><i className="journey-legend-destination" />Điểm giao hàng</span>
    </div>
  </section>;
}
