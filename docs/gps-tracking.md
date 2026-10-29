# GPS và tracking đến tuần 8

Nhánh làm việc xuyên suốt: `feat/gps-tracking`.

Phạm vi dựa trên phân công của Hoàng Linh trong tài liệu theo dõi tiến độ: tuần 6 tiếp nhận GPS và RabbitMQ; tuần 7 Redis Geo/PostGIS, lịch sử, chống trùng và sai thứ tự; tuần 8 Tracking API, SSE, tích hợp bản đồ và khôi phục kết nối cơ bản. Lịch phân công cụ thể này được dùng để xác định mốc tuần, vì kế hoạch PDF tổng thể có lịch giai đoạn khác.

## Chạy local

Yêu cầu Node.js 24, Docker Desktop đang chạy. Chạy lệnh hạ tầng và SQL từ thư mục gốc repository.

1. Sao chép `.env.example` thành `.env`, đặt mật khẩu PostgreSQL/RabbitMQ và `JWT_SECRET` riêng. Nếu đã có `.env`, bổ sung `REDIS_URL` khi cần; cổng mặc định PostgreSQL là 5433, Redis 6379, RabbitMQ 5672.
2. `docker compose up -d --wait`
3. Với database mới, chạy migration 001 trước. Với database đã có schema 001, chỉ chạy migration 002. Mỗi migration chạy một lần; không chạy lại 001 trên database đang dùng.

```powershell
# Chỉ cho database mới
Get-Content database/migrations/001_initial_schema.sql -Raw | docker compose exec -T postgres psql -U logistics_user -d logistics_db -v ON_ERROR_STOP=1

# Cho cả database mới và database đã có schema 001
Get-Content database/migrations/002_gps_tracking.sql -Raw | docker compose exec -T postgres psql -U logistics_user -d logistics_db -v ON_ERROR_STOP=1
```

4. Trong `apps/core-api`: `npm ci`, rồi `npm run dev`.
5. Mở terminal khác tại `apps/core-api`: `npm run worker:gps`.
6. Trong `apps/frontend`: `npm ci`, rồi `npm run dev`. Mở `http://localhost:5173`.

API và worker chạy riêng; khi triển khai có thể tăng số worker độc lập. Module ingestion hiện được gắn vào Core API để giữ cách chạy local thống nhất; chưa có gateway triển khai riêng.

## Demo từ đầu đến cuối

Trong `apps/core-api`, chạy `npm run demo:seed -- --local`. Lệnh thêm một bộ dữ liệu demo mới (Customer, Driver, Dispatcher, vận đơn đang giao), trả về `shipmentId`, `driverToken`, `customerToken`, `dispatcherToken`. Token hết hạn sau 2 giờ. Seed chỉ dùng cho database localhost, không sửa vận đơn hiện có.

Dán `customerToken` hoặc `dispatcherToken` vào giao diện, chọn **Tải vận đơn → Xem**. Bản đồ nằm dưới chi tiết vận đơn; bản đồ xuất hiện khi nhận được điểm GPS đầu tiên.

Trong PowerShell tại `apps/core-api`:

```powershell
$env:GPS_DRIVER_TOKEN = '<driverToken từ seed>'
npm run simulate:gps -- --shipment <shipmentId> --count 60 --interval 3000
```

Simulator mô phỏng tuyến Hoàn Kiếm → Ba Đình. Dùng `--offline 5 --reverse --duplicate` để giữ 5 điểm đầu trong bộ đệm, gửi bù đảo thứ tự và gửi trùng cùng ID. Các điểm đã tạo được ghi vào `<shipmentId>.gps-buffer.json` trước khi gửi; chạy lại cùng vận đơn sẽ gửi tiếp phần còn tồn. Mỗi HTTP batch tối đa 100 điểm; bộ đệm tối đa 5000 điểm. JWT chỉ nằm trong biến môi trường.

Thử dừng worker, tiếp tục gửi GPS, sau đó chạy lại worker: API vẫn nhận 202 khi RabbitMQ hoạt động, vị trí sẽ được xử lý sau. Nếu broker không xác nhận trong 5 giây, API trả 503; thiết bị phải gửi lại cùng `eventId` vì có thể một phần batch đã được broker nhận.

Khi vận đơn thành DELIVERED/FAILED_DELIVERY qua API trạng thái hiện có, SSE phát `complete` rồi đóng. Điểm GPS gửi bù được phép thuộc thời gian vận đơn còn tồn tại; điểm ghi sau khi đóng bị từ chối. Vị trí tài xế ở đơn tiếp theo không xuất hiện trong đơn đã hoàn tất.

## API

Các API dùng `Authorization: Bearer <JWT>`, kiểm tra người dùng đang hoạt động trong database. Không đưa JWT vào query string.

- `POST /api/v1/drivers/me/locations`: chỉ DRIVER; `driverId` suy ra từ JWT. Body `{ "events": [...] }`, 1–100 điểm; trả 202 sau publisher confirm, chưa có nghĩa đã lưu xong PostGIS. `shipmentId` có thể bỏ qua/null cho vị trí tài xế rảnh; để theo dõi vận đơn phải gửi đúng `shipmentId` đang được giao cho tài xế.
- `GET /api/v1/shipments/{shipmentId}/tracking`: snapshot trạng thái, ETA hiện có, vị trí và cờ `stale` (quá 30 giây). Customer chỉ đọc đơn của mình; Driver chỉ đọc đơn được giao; Dispatcher/Admin đọc được tất cả.
- `GET /api/v1/shipments/{shipmentId}/tracking/stream`: SSE `snapshot`, `complete`; heartbeat 15 giây, đối chiếu lại quyền/trạng thái và bù sự kiện bị lỡ mỗi 5 giây. Kết nối đóng khi JWT hết hạn hoặc sau tối đa 15 phút. Khi kết nối lại, luôn trả snapshot hiện tại; không replay toàn bộ lịch sử theo `Last-Event-ID`.
- `GET /api/v1/drivers/nearby?latitude=21.0285&longitude=105.8542&radiusKm=5`: Dispatcher/Admin; tối đa 100 ứng viên, lọc AVAILABLE, tài khoản đang hoạt động và GPS không quá 120 giây. Redis Geo giới hạn vĩ độ ±85.05112878; các điểm cực vẫn được lưu PostGIS nhưng không nằm trong Geo index.

Ví dụ điểm GPS:

```json
{
  "events": [{
    "eventId": "550e8400-e29b-41d4-a716-446655440001",
    "shipmentId": "550e8400-e29b-41d4-a716-446655440002",
    "latitude": 21.0285,
    "longitude": 105.8542,
    "speedKmh": 25,
    "heading": 278,
    "sequenceNumber": 1,
    "recordedAt": "2026-10-29T03:00:00Z"
  }]
}
```

Thiết bị tự sinh UUID và giữ nguyên ID/nội dung khi retry. `sequenceNumber` là số nguyên không âm an toàn JavaScript. `recordedAt` có múi giờ, chuẩn hóa UTC; thời gian vượt quá máy chủ 60 giây bị từ chối. GPS cũ vẫn được lưu lịch sử; chỉ điểm có `(recordedAt, sequenceNumber)` lớn hơn mới thay vị trí hiện tại. Khi khởi động lại thiết bị, sequence có thể bắt đầu lại nếu thời gian mới hơn.

## Xử lý và độ tin cậy

RabbitMQ dùng exchange topic `logistics.events`, routing key `driver.location.recorded`, queue durable `tracking.locations`, bản tin persistent và publisher confirms. Worker prefetch 50, gom tối đa 50 điểm hoặc 250 ms để ghi một lô. ACK sau khi transaction PostgreSQL commit và cập nhật Redis thành công. Lỗi phụ thuộc làm đóng kết nối, broker giao lại bản tin chưa ACK, worker kết nối lại sau 3 giây. Bản tin JSON/schema không hợp lệ đi vào `tracking.locations.dead`.

Migration 002 thêm ledger không phân vùng `gps_processed_events` với PK `event_id`, khắc phục giới hạn uniqueness theo tháng của bảng lịch sử. Ledger và lịch sử được ghi cùng transaction. ID trùng dùng nội dung đầu tiên đã được lưu; producer phải coi ID là bất biến. `driver_latest_locations` là projection bền vững để phục hồi Redis. Lịch sử và vị trí mới nhất ghi bằng SQL theo lô, không cập nhật trạng thái nghiệp vụ của vận đơn.

Redis Lua kiểm tra thứ tự và cập nhật Hash/Geo/publish nguyên tử. Cache Hash có TTL 300 giây. API đọc lịch sử PostGIS nếu cache thiếu hoặc Redis lỗi. Khi PostgreSQL đã commit nhưng Redis lỗi, retry đọc projection bền vững và sửa cache, không thêm lại lịch sử. SSE dùng Redis Pub/Sub giữa các process và đối chiếu snapshot định kỳ để bù khoảng trống pub/sub.

## Kiểm tra

```powershell
# Từ thư mục gốc: bộ hạ tầng test riêng, không dùng database .env
docker compose -f apps/core-api/test/compose.yaml up -d --wait

# Từ apps/core-api
npm run typecheck
npm run build
npm test
npm run test:integration

# Từ apps/frontend
npm run build
npm run lint

# Từ thư mục gốc, sau khi kiểm thử xong
docker compose -f apps/core-api/test/compose.yaml stop
```

Integration test cố định các cổng 55433/56379/55672 và database `logistics_gps_test`; tạo/xóa riêng fixture của bài test. Kiểm tra JWT/RBAC, broker khi worker offline, chống trùng/sai thứ tự, SSE/reconnect/JWT hết hạn, cache fallback/replay, Geo, worker restart, poison message, lỗi Redis sau commit, lô 100 điểm và đóng phiên theo dõi.

## Giới hạn của mốc tuần 8

Chưa đo NFR 1000 events/s hay p95 2 giây; build và test chức năng không chứng minh các chỉ tiêu tải. Chưa triển khai AWS, CI/CD triển khai, monitoring, notification, ETA prediction hoặc retry/DLQ có backoff giới hạn số lần. Những phần này thuộc các tuần và thành viên khác. CI của nhánh chỉ chạy build/lint/test phần tích hợp.

Bản đồ dùng tile OpenStreetMap qua Internet; simulator là công cụ CLI phục vụ tích hợp. Driver Web App thu GPS thật và Dashboard tổng nhiều tài xế vẫn thuộc phần frontend của nhóm. Ledger chưa có chính sách dọn dữ liệu; cần quyết định retention trước khi vận hành dài hạn. SSE chưa có giới hạn số kết nối theo người dùng; cần bổ sung cùng gateway/rate limit ở giai đoạn triển khai.
