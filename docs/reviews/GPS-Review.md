# Review GPS/Tracking — PR #15

Ngày kiểm tra: **07/12/2026** (Asia/Saigon).

## 1. Review và sửa `gps-routes.ts`, `gps.spec.ts`

### `apps/core-api/src/gps-routes.ts`

PR #15 thêm log trực tiếp `parsed.error.issues`. Zod issues có thể chứa key do client tự đặt và diagnostics không cần thiết trong log server. Đã bỏ log này, giữ nguyên HTTP `400 INVALID_REQUEST` với message `Expected 1–100 valid GPS events`.

Main vốn không ghi raw validation issues. Nhánh `feature/gps-update` lấy main làm nền, giữ cách xử lý đó và thêm ghi chú để tránh đưa diagnostics client vào log trở lại. Không đổi validation, quyền, event envelope hoặc Publisher Confirm.

### `apps/core-api/test/browser/gps.spec.ts`

Giữ thay đổi địa chỉ fixture từ `A`/`B` thành `Điểm lấy hàng E2E`/`Điểm giao hàng E2E`, chỉnh thụt lề. Tọa độ và các assertion GPS không thay đổi.

### Regression test

Đã bổ sung vào `apps/core-api/test/gps.integration.ts` ba trường hợp: key thừa ở root, key thừa trong point, batch trộn point hợp lệ với point sai kiểu. Cả ba phải trả lỗi cố định, không gọi `console.error`/`console.warn` và không tăng số message trong queue GPS khi Worker chưa chạy.

Test bắt đúng 3 lần log trên bản PR trước sửa và PASS sau sửa. Task liên quan: `GI-TASK-01/08`, `LT-TASK-07/08`; kiểm chứng validation `GI-AC-03/05` và hồi quy REST/SSE/E2E, không kết luận hoàn thành toàn bộ AC/NFR của các task.

## 2. Ảnh hưởng tới GPS Ingestion, Worker, Redis, PostGIS và SSE

Không phát hiện hồi quy trong các kịch bản đã chạy:

- **Ingestion:** giữ kiểm tra JWT/RBAC, driver identity, phân công và vòng đời shipment; validate toàn batch trước publish; HTTP `202` vẫn chỉ xác nhận broker đã nhận.
- **GPS Worker:** duplicate/out-of-order, micro-batch, restart, retry 2/4/8 giây và DLQ hoạt động; không đổi ACK/COMMIT hoặc cơ chế publish replacement.
- **PostGIS:** history không trùng, latest không lùi; GPS không tăng version shipment hoặc tạo thêm shipment event/Outbox.
- **Redis:** projection, cache fallback và khôi phục sau lỗi Redis sau DB COMMIT hoạt động.
- **SSE:** push/reconnect, token expiry, thu hồi quyền và kết thúc stream/freeze vị trí khi `DELIVERED`/`FAILED_DELIVERY` hoạt động.

Kết luận áp dụng cho các test đã thực thi; chưa thay thế phép đo tải/NFR hoặc kiểm chứng production.

## 3. Commit và kết quả kiểm thử

- Nhánh hiện tại: **`feature/gps-update`**.
- Commit code GPS và hiệu chỉnh mô tả transport trên nền main: **`21457b5a2e419fc66b20a4adbd38d086d7e7f69c`**.
- Commit sửa log trước đó, trên nhánh dựa vào PR #15: **`dfae37321f86c303672d1f0e38829d918b3e9ae3`**.
- Commit cập nhật báo cáo hiện tại xem bằng `git log -1 --oneline`.
- Cập nhật trạng thái Git ngày **08/12/2026**: nhánh `feature/gps-update` được push riêng; main đã hoàn tác ba commit bằng `3001c6e`. Các sửa đổi GPS nằm trên nhánh riêng, chưa merge lại vào main.

Kết quả mới nhất trên code GPS của nhánh hiện tại, ngày 07/12/2026:

- Core `npm run typecheck`, `npm run build`: **PASS**.
- Core `npm test`: **158/158 PASS**.
- Core `npm run test:integration:core`: **33/33 PASS**.
- Core `npm run test:integration:gps`: **19/19 PASS**, khoảng 41,6 giây. Tổng Node runner gồm 2 parent tests và 17 subtests GPS.
- Core `npm run test:e2e:gps`, API/Worker local + Vite: **8/8 PASS**, 38,8 giây.
- Core `npm run test:e2e:gps` với `GPS_E2E_CONTAINERS=1`, API/Worker + Nginx containers: **8/8 PASS**, 25,8 giây.
- Frontend `npm run lint`, `npm run build`: **PASS**.

Không có test fail/skip trong các lượt PASS trên. Mỗi lượt Browser E2E gồm 3 luồng GPS thực và 5 case bản đồ/SSE; OSRM/map tiles được intercept theo test hiện có. Dùng PostgreSQL/PostGIS, Redis và RabbitMQ test riêng. Lần rút gọn báo cáo chỉ đổi tài liệu và tên nhánh, không chạy lại các suite.

## 4. Mức độ hoàn thiện GPS/Tracking trên main

Main được đối chiếu tại **`16ca27faee6bc08a732cc776ad11256e4180a747`**. GPS đã merge qua [PR #8](https://github.com/ngobason/logistics-delivery-platform/pull/8), có:

- Ingestion batch 1–100 điểm, xác thực/phân quyền, kiểm tra shipment và Publisher Confirm.
- Worker lưu ledger chống trùng, history PostGIS và canonical latest; xử lý offline/replay, duplicate, thứ tự điểm, retry/DLQ.
- Redis Hash/Geo/time index và fallback về PostGIS.
- REST snapshot, SSE, reconnect, kiểm tra quyền theo shipment, terminal freeze và bản đồ React.

Chức năng cốt lõi có code và bằng chứng integration/E2E. Chưa đủ căn cứ kết luận hoàn thành 100% yêu cầu GPS: chưa đo NFR tải/latency/RPO/RTO định lượng; tích hợp Notification gần đích chưa có.

## 5. Commit, branch và PR GPS chưa merge

- `feature/gps-tracking`: **`a5b8ea2c52a7ee350d673e2aab9bd98b7bf2416e`**, đã là ancestor của main; không còn commit riêng chưa merge.
- [PR #7](https://github.com/ngobason/logistics-delivery-platform/pull/7): đã đóng, không merge; GPS sau đó đã merge qua PR #8.
- [PR #15](https://github.com/ngobason/logistics-delivery-platform/pull/15): còn mở tại thời điểm kiểm tra; tác giả GitHub `vtl13905`, nhánh `vtl13905-patch-1`, head **`a39736f4483c33e64206441451a0eec257cb1669`**. Các commit chạm đường dẫn GPS chưa trên main: `e68be31`, `823946f`, `a39736f`; diff cuối của hai file được review là thêm log validation và đổi fixture.
- `fix/pr15-gps-validation-logging`: `dfae373`, bản sửa dựa trên PR #15; ancestry chứa cả thay đổi ngoài GPS của PR.
- `feature/gps-update`: nhánh sửa GPS hiện tại, dựa trực tiếp trên main; các sửa đổi chưa merge.
- `feature/notification-worker-uc08-v2`: **`59031807d4a16fa6d72b36520c170c0ca9064aa1`**, có 7 commit riêng và chưa chứa 20 commit từ main; số đếm gồm merge commits.

CI GPS gần nhất đã đối chiếu:

- [Commit GPS đã merge vào main](https://github.com/ngobason/logistics-delivery-platform/actions/runs/45792520390), SHA `a5b8ea2`: **PASS**, 16:37:45 ngày 26/11/2026.
- [PR #15 trước sửa log](https://github.com/ngobason/logistics-delivery-platform/actions/runs/47622831279), SHA `a39736f`: **PASS**, 14:29:53 ngày 06/12/2026; gồm GPS Integration, E2E local và production containers.

Thời gian trên theo Asia/Saigon. Các kết quả ngày 07/12 tại Mục 3 là local; chưa có GitHub CI mới cho nhánh hiện tại.

## 6. Thay đổi API, migrations, dependencies, Docker Compose và CI

Các thành phần GPS đã có trên main, cần xét khi đồng bộ nhánh Notification:

- **API:** `POST /api/v1/drivers/me/locations`; `GET /api/v1/shipments/{shipmentId}/tracking`; `GET /api/v1/shipments/{shipmentId}/tracking/stream`; `GET /api/v1/drivers/nearby`.
- **Migrations:** `001_initial_schema.sql` đã có history GPS/PostGIS; `002_gps_tracking.sql` thêm `gps_processed_events`, `driver_latest_locations` và index theo shipment. Notification v2 có `003_notification_delivery.sql`, `004_notification_handoff.sql`, không trùng số migration GPS.
- **Dependencies:** Core nâng `amqplib ^0.10.9` lên `^2.2.0`, bỏ `@types/amqplib`, thêm `redis ^6.3.0`, `@playwright/test ^1.64.1`. Frontend thêm `leaflet ^1.9.4`, `react-leaflet ^5.0.0`, `@types/leaflet ^1.9.22`.
- **Docker Compose:** `compose.gps.yaml`; stack test `apps/core-api/test/compose.yaml`, `test/compose.containers.yaml`. Notification v2 có `compose.notification.yaml`.
- **CI:** `gps-checks.yml` chạy Core typecheck/build/unit, GPS Integration, E2E local/containers và frontend lint/build. Nhánh Notification có thêm job integration trong `ci.yml`. Push trigger GPS hiện giới hạn `feature/gps-tracking`; pull request trigger theo các đường dẫn đã cấu hình.

PR #15 và phần sửa GPS hiện tại không đổi migrations, package/lockfile, Compose hoặc CI. Ba đoạn mô tả Redis Pub/Sub cũ trong `docs/api/API-Documentation.md` đã được sửa thành RabbitMQ `tracking.location.updated`, khớp code và System Architecture. Không đổi endpoint, schema, event contract hoặc DBML.

Ngoài GPS, PR #15 thêm API drivers available/reverse geocode, mở danh sách shipment cho DRIVER, thêm `role` vào response và siết validation tạo shipment. Các phần này chưa đồng bộ OpenAPI, cần quyết định contract riêng; không được đưa vào nhánh GPS hiện tại.

## 7. Lỗi còn lại và lưu ý tích hợp Notification

- Không còn lỗi GPS chức năng mới đang FAIL trong các suite đã chạy. Lỗi log validation của PR #15 và mô tả transport cũ đã xử lý.
- Ghép tĩnh main với Notification v2 không có conflict văn bản, nhưng typecheck phát hiện **TS2322** tại `test/notification-runner.test.ts:244`: mock `assertQueue` có thể trả `queue: undefined` với kiểu amqplib 2.x. [Patch tương thích](notification-amqplib2-compat.patch) thêm giá trị mặc định cho mock; không đổi runner production. File này chưa có trên main nên patch chưa áp dụng vào nhánh GPS.
- Bản thử ghép main + GPS + Notification v2 sau patch: typecheck/build **PASS**, **218/218 unit PASS**, **55/55 Notification Integration/E2E/Recovery PASS**, gồm HTTP → Outbox → RabbitMQ → SENT, retry/DLQ và publisher/consumer recovery. Kết quả này thuộc snapshot thử ghép, không phải main hay một nhánh đã merge Notification.
- Notification không dùng chung queue `tracking.locations` với GPS Worker; sẽ cạnh tranh message. Queue tracking ephemeral cho SSE không bảo đảm phát Notification bền vững. Luồng realtime thực tế là RabbitMQ `tracking.location.updated`, không phải Redis Pub/Sub.
- GPS không dùng business-event envelope có `shipmentVersion` và không ghi Outbox/tăng version shipment. Giữ các ranh giới này khi tích hợp.
- Trigger gần điểm giao **`< 1000 m`** (`NT-T08`/`NT-AC-15`) chưa được triển khai trong main hoặc Notification v2. Cần chốt contract, xét shipment `IN_TRANSIT`, đúng driver, GPS hợp lệ/còn mới và chống lặp bền vững theo mốc shipment, không theo từng GPS event. Test yêu cầu: 1,2 km không gửi, 0,8 km gửi một lần, 0,7 km không gửi lại; thêm duplicate/out-of-order/restart.
- Chưa đo NFR tải/latency/RPO/RTO; chưa kiểm thử hai API containers sau load balancer. Broadcast test hiện dùng hai subscriber độc lập.

Căn cứ: feature specs `gps-ingestion`, `gps-processing`, `live-tracking`, `notifications`; System Architecture; OpenAPI; Event Contract; DBML; source code, migrations và các test đã thực thi tại các commit nêu trên.
