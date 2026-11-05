# GPS Retry và DLQ Tuần 9

Phạm vi Hoàng Linh: củng cố RabbitMQ Producer/Consumer của UC04–UC05. Phần này không thêm nghiệp vụ lịch sử giao hàng UC06, xử lý ngoại lệ UC07 hoặc Notification Worker UC08.

## Cách chạy

Khởi động hạ tầng bằng `docker compose up -d` ở gốc repository. Cấu hình `.env` theo `.env.example`, chạy migration 001 và 002 nếu database chưa có schema. Không cần migration mới cho thay đổi retry GPS.

Trong `apps/core-api`, chạy API bằng `npm run dev` và mở terminal khác chạy `npm run worker:gps`. Sau build dùng `npm start` và `npm run worker:gps:prod`.

Topology mới được khai báo tự động khi API/worker kết nối RabbitMQ. Queue GPS hiện có được giữ nguyên, không cần xóa queue hoặc volume.

Ở `apps/frontend`, chạy `npm ci` và `npm run dev`; trong `apps/core-api` chạy `npm ci` trước khi khởi động lần đầu. Để tạo fixture local phục vụ demo, chạy `npm run demo:seed -- --local`. Lệnh in JWT Customer/Driver/Dispatcher dùng thử; không đưa token vào Git hoặc URL trình duyệt. Giao diện nhận JWT Customer/Dispatcher để mở danh sách, chi tiết và bản đồ.

Để thử mất mạng và gửi lại, đặt biến môi trường `GPS_DRIVER_TOKEN` bằng JWT Driver của fixture rồi chạy:

```powershell
npm run simulate:gps -- --shipment <shipmentId> --count 10 --interval 1000 --offline 3 --duplicate --reverse
```

Simulator giữ buffer trên đĩa, phát lại cùng `eventId` khi gặp lỗi HTTP/mạng và xóa các điểm đã được API chấp nhận. `--reverse` thử điểm đến sai thứ tự; `--duplicate` gửi lại cùng các định danh. Không coi `202` là đã hiển thị trên bản đồ: client cần chờ worker cập nhật Tracking API/SSE.

## Xử lý lỗi

- Thành công: worker commit chống trùng, lịch sử PostGIS và vị trí chuẩn; cập nhật Redis rồi mới ACK.
- JSON/schema không hợp lệ: nack không requeue, vào `tracking.locations.dead` ngay.
- Lỗi xử lý PostgreSQL/Redis: publish bản sao persistent vào `tracking.locations.retry.1`, `.2`, `.3`; các queue có TTL tương ứng 2, 4, 8 giây rồi dead-letter về routing key `driver.location.recorded` trên `logistics.events`.
- Sau bốn lượt xử lý thất bại: publish persistent sang `tracking.dead`, được bind tới `tracking.locations.dead`.
- Producer và retry publisher dùng `mandatory` cùng publisher confirm; message bị trả lại do không route được được coi là thất bại. API trả 503 để thiết bị phát lại cùng `eventId`.
- Chỉ ACK bản gốc sau publisher confirm của bản thay thế đã được route. Nếu publish/confirm lỗi hoặc mất kết nối, giữ nguyên bản gốc chưa ACK và đóng kết nối để broker giao lại.

Giữ nguyên payload và `eventId` ở mọi lần thử. Header `x-gps-retry` đếm các lần retry, `x-gps-attempts` ghi số lượt thất bại; lỗi cuối cùng có giá trị lần lượt 3 và 4. Việc dừng worker không xóa lịch chờ vì TTL do broker quản lý. Worker vẫn xử lý sự kiện khác trong lúc sự kiện lỗi đang chờ.

Batch xử lý tối đa 50 điểm/250 ms. Lỗi dữ liệu PostgreSQL (SQLSTATE lớp 22/23) khiến worker chia nhỏ batch để cô lập điểm lỗi; điểm hợp lệ vẫn được commit và ACK. Lỗi dependency giữ retry theo batch để tránh tăng số truy vấn khi dịch vụ đang gián đoạn. Chống trùng toàn cục trong PostgreSQL và so sánh timestamp/sequence ở Redis cho phép phát lại an toàn, kể cả khi DB đã commit nhưng Redis lỗi.

Khi Core API đánh dấu `DELIVERED` hoặc `FAILED_DELIVERY`, Tracking API kết thúc SSE và chỉ chọn vị trí ghi nhận trong thời gian tồn tại của vận đơn. Điểm có đồng hồ thiết bị chạy trước hoặc vị trí của nhiệm vụ tiếp theo không thay vị trí cuối cùng của đơn đã đóng. Nếu parser SSE lỗi, client đóng response cũ trước khi kết nối lại.

## Kiểm tra và phục hồi

```powershell
docker compose -f apps/core-api/test/compose.yaml up -d --wait
cd apps/core-api
npm run typecheck
npm run build
npm test
npm run test:integration:gps
```

E2E trình duyệt dùng Chromium riêng do Playwright quản lý. Cài dependencies của cả backend/frontend, rồi chạy tại `apps/core-api`:

```powershell
npx playwright install chromium
npm run test:e2e:gps
```

Suite GPS dùng database/cache/broker kiểm thử riêng, kiểm tra schema, quyền truy cập, offline batch, chống trùng/sai thứ tự, SSE reconnect, phục hồi cache, worker restart, retry queue và DLQ. Ca retry trộn sự kiện tham chiếu tài xế không tồn tại với sự kiện tốt trong cùng batch; xác nhận điểm tốt được xử lý, sự kiện lỗi giữ nguyên định danh và consumer restart không làm mất lịch chờ. Ca lỗi routing kiểm tra API trả 503 rồi chấp nhận retry cùng ID sau khi binding được phục hồi.

Ba ca Chromium đi qua Core API thật: tạo vận đơn → phân công → lấy hàng → đang giao → GPS → React TrackingMap. Simulator thực được chạy với buffer offline, duplicate và reverse; kiểm tra chỉ lưu mỗi điểm một lần, bản đồ nhận thay đổi qua SSE và GPS không tăng version hoặc ghi sự kiện/outbox nghiệp vụ. Hai ca còn lại kiểm tra browser mất mạng/kết nối lại, kết thúc `DELIVERED` và `FAILED_DELIVERY`, không rò vị trí của nhiệm vụ tiếp theo, và từ chối Customer khác. Chỉ nền bản đồ OpenStreetMap được thay bằng ảnh local trong test để không phụ thuộc dịch vụ tile bên ngoài; API, broker, worker, Redis, PostgreSQL và React chạy thật.

E2E tự mở API ở cổng 3101 và Vite ở 5175, không reuse server đang chạy của người dùng; database/broker/cache ở 55433/55672/56379. Không chạy integration và browser E2E song song vì chúng dùng chung queue kiểm thử. Báo cáo/trace/ảnh chỉ nằm ở `apps/core-api/test-results`, đã được Git ignore. CI chạy kiểm thử GPS và browser E2E tuần tự.

## Ranh giới tích hợp khi merge

- Core Shipment/Dispatch sở hữu `shipments`, state machine, phân quyền thao tác trạng thái, `shipment_events` và transactional outbox. GPS chỉ đọc thông tin cần xác thực theo hợp đồng hiện có; không phát Notification hoặc chỉnh luồng UC06–UC08.
- GPS sở hữu migration `002_gps_tracking.sql`, ledger `gps_processed_events`, projection `driver_latest_locations`, luồng ghi `driver_location_history` và các key Redis `tracking:*`, `drivers:active_locations`, `drivers:location_times`.
- Giữ exchange dùng chung `logistics.events`; chỉ bind routing key riêng `driver.location.recorded` vào `tracking.locations`. Notification Worker của nhóm dùng queue/binding riêng, không consume queue GPS.
- Giao diện chung chỉ cần mount component `TrackingMap` với `shipmentId` và JWT. Không đưa `JWT_SECRET` xuống frontend; SSE dùng Authorization header qua fetch, không đưa JWT vào query string. Giữ route/proxy `/api` và cấu hình tắt proxy buffering khi triển khai SSE.
- Migration 002 chỉ tạo hai bảng GPS bổ sung; không đổi schema nghiệp vụ của main. Khi nhóm bổ sung migration tiếp theo, thống nhất thứ tự tên file trước khi merge. Không commit `.env`, buffer simulator, dữ liệu/tokens demo hoặc test artifacts.
- Các thay đổi workflow chỉ thêm kiểm tra cho GPS. `test:integration:gps` chạy đúng suite module; `test:integration` dùng chung của dự án vẫn được giữ để các module khác thêm suite của họ.

## Giới hạn cần phối hợp ở tuần sau

Kiểm thử chức năng local không xác nhận NFR tải 1.000 GPS/s, p95 freshness/latency hay khả năng chịu lỗi cả broker node; phần load test, Cloud, quan sát và network/secrets cần phối hợp với Đạt. Retry TTL hiện dùng classic durable queue; chuyển tiếp qua DLX mặc định chưa phải at-least-once trong mọi tình huống broker/target queue hỏng. Trước khi cam kết RPO, cần thống nhất với DevOps việc dùng quorum retry queue với at-least-once dead-lettering hoặc cơ chế lưu retry bền vững khác, kèm kế hoạch nâng topology để không xung đột queue đang có. Xem [RabbitMQ publisher confirms](https://www.rabbitmq.com/docs/confirms) và [dead-letter safety](https://www.rabbitmq.com/docs/dlx).

Khi điều tra DLQ, giữ nguyên bản tin và `eventId`; sau khi sửa dependency hoặc dữ liệu tham chiếu, người vận hành có thể phát lại payload vào `driver.location.recorded`, bỏ các header retry cũ để bắt đầu lượt xử lý mới. Không tự động xóa hoặc phát lại toàn bộ DLQ. Cần giám sát số bản tin DLQ; dịch vụ gián đoạn lâu hơn thời gian retry có thể khiến nhiều sự kiện chuyển sang DLQ chờ phục hồi thủ công.
