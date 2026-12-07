# Bàn giao GPS/Tracking trên nền main và tương thích Notification

Ngày đối chiếu: **07/12/2026**, múi giờ **Asia/Saigon**.

## 1. Kết luận để người nhận tiếp tục công việc

Nhánh bàn giao GPS là **`integration/gps-main-handoff`**, được tạo trực tiếp từ `origin/main`, không tạo từ toàn bộ PR #15. Commit code GPS và hiệu chỉnh mô tả transport: **`21457b5a2e419fc66b20a4adbd38d086d7e7f69c`**.

GPS trên nhánh này có Ingestion, GPS Worker, PostgreSQL/PostGIS, Redis, REST snapshot, SSE và bản đồ React từ main. Đã bổ sung kiểm thử chống log dữ liệu validation do client cung cấp và nhận phần địa chỉ fixture E2E phù hợp từ PR #15. Không mang theo thay đổi Shipment/UI/API ngoài GPS của PR đó.

Nhánh này **chỉ bàn giao phần GPS**. Code Notification Worker v2 được đối chiếu và kiểm thử trên snapshot ghép riêng, chưa merge vào main hoặc nhánh bàn giao. Có một patch tương thích test Notification với amqplib 2.x ở cùng thư mục; chi tiết tại Mục 6.

Phần GPS đã kiểm chứng có thể dùng làm nền cho người làm tiếp Notification. Điều này không có nghĩa toàn bộ dự án đã hoàn tất: trigger gần đích, trigger nguy cơ trễ, provider production và các chỉ tiêu NFR chưa được nghiệm thu trong đợt này.

## 2. Branch, commit và PR đã kiểm tra

- `origin/main`: `16ca27faee6bc08a732cc776ad11256e4180a747`, merge PR #14 về đồng bộ tài liệu GPS sau merge.
- `origin/feature/gps-tracking`: `a5b8ea2c52a7ee350d673e2aab9bd98b7bf2416e`. Commit này đã là ancestor của main; không còn commit riêng chưa merge trên nhánh GPS này.
- [PR #8](https://github.com/ngobason/logistics-delivery-platform/pull/8): GPS/Tracking đã merge vào main. [PR #7](https://github.com/ngobason/logistics-delivery-platform/pull/7) đã đóng, không merge; không cần lấy lại như một nguồn GPS độc lập.
- [PR #15](https://github.com/ngobason/logistics-delivery-platform/pull/15): còn mở tại thời điểm đối chiếu, tác giả GitHub `vtl13905`, nhánh `vtl13905-patch-1`, head `a39736f4483c33e64206441451a0eec257cb1669`.
- `origin/feature/notification-worker-uc08-v2`: `59031807d4a16fa6d72b36520c170c0ca9064aa1`. So với main có 7 commit riêng và chưa chứa 20 commit từ main; số đếm gồm cả merge commits.
- `fix/pr15-gps-validation-logging`: `dfae37321f86c303672d1f0e38829d918b3e9ae3`, là bản sửa trước dựa trên PR #15. Không dùng toàn nhánh này để lấy riêng GPS, vì ancestry của nó mang cả PR #15.
- `integration/gps-main-handoff`: nhánh bàn giao hiện tại; lấy main làm nền và chỉ nhận phần GPS cần thiết đã đối chiếu.

Các commit của PR #15 chạm đường dẫn GPS chưa nằm trên main gồm `e68be31`, `823946f`, `a39736f`. Đây là lịch sử xóa/thêm lại source và sửa fixture; phải xét diff cuối cùng của PR, không cherry-pick lần lượt các commit đó.

## 3. Review GPS của PR #15 và phần đã đồng bộ

### 3.1. `apps/core-api/src/gps-routes.ts`

Main vốn đã trả lỗi validation cố định mà không ghi raw Zod issues. PR #15 thêm `console.error("GPS validation errors:", parsed.error.issues)`. Diagnostics này có thể chứa tên key do client tự đặt và nội dung không cần thiết cho log server.

Bản sửa trên PR đã bỏ log đó. Nhánh bàn giao giữ cách xử lý an toàn sẵn có của main, thêm ghi chú để tránh đưa diagnostics client vào log trở lại. Vẫn giữ nguyên:

- HTTP `400 INVALID_REQUEST` và message `Expected 1–100 valid GPS events` khi schema sai.
- Validation toàn bộ batch trước publish; role và driver identity lấy từ DB.
- Kiểm tra phân công và vòng đời shipment.
- Event envelope, Publisher Confirm và HTTP `202` sau khi broker chấp nhận.

### 3.2. `apps/core-api/test/browser/gps.spec.ts`

Nhận địa chỉ fixture `Điểm lấy hàng E2E` và `Điểm giao hàng E2E` từ PR #15, giữ tọa độ và luồng test hiện có. Địa chỉ này hợp lệ với main và tránh fixture một ký tự nếu sau này thay đổi validation được phê duyệt. Việc đổi fixture không phê duyệt validation mới của Shipment trong PR #15.

### 3.3. Regression test mới

`apps/core-api/test/gps.integration.ts` kiểm tra ba kiểu request: key thừa ở root, key thừa trong point, và batch trộn point hợp lệ với point sai kiểu. Với cả ba, API phải trả đúng lỗi cố định, không gọi `console.error`/`console.warn`, và không tăng số message trong queue GPS khi Worker chưa chạy.

Test mới đã bắt đúng 3 lần log trên bản PR trước sửa, rồi PASS sau sửa. Lượt chạy mới trên nhánh bàn giao từ main cũng PASS.

### 3.4. Tài liệu transport đã sửa

Ba đoạn cũ trong [`API-Documentation.md`](../api/API-Documentation.md), Mục 5.3, 6.2 và 7.1, mô tả Redis Pub/Sub đã được hiệu chỉnh thành RabbitMQ `tracking.location.updated`, khớp với code trên main, [`System-Architecture.md`](../architecture/System-Architecture.md) và các feature specs GPS/Live Tracking.

Đây là sửa mô tả luồng đã tồn tại; không đổi transport thực thi, endpoint, schema, routing key hoặc quyền. `openapi.yaml`, `event-contract.md`, DBML và migrations không bị sửa trong nhánh bàn giao GPS.

### 3.5. Truy vết phạm vi task

- `GI-TASK-01`, `GI-TASK-08`: kiểm chứng batch validation, `GI-AC-03`/`GI-AC-05`, không publish request sai và bảo vệ log theo thiết kế Ingestion.
- `LT-TASK-07`, `LT-TASK-08`: chạy lại REST/SSE và Browser E2E.
- GPS Processing chỉ được kiểm chứng hồi quy qua integration; không thay Worker, Redis projection, ACK/COMMIT hoặc retry/DLQ.

Các task ID này chỉ mô tả phạm vi review/kiểm chứng của lần bàn giao, không đánh dấu hoàn thành toàn bộ AC hoặc NFR trong spec.

## 4. Mức độ hoàn thiện GPS trên main

### Ingestion

- `POST /api/v1/drivers/me/locations`, chỉ DRIVER đã xác thực; map user sang `drivers.id` từ DB.
- Nhận batch 1–100 points; schema nghiêm ngặt, UUID/tọa độ/sequence/timestamp được kiểm tra; `recordedAt` chuẩn UTC và không vượt quá 60 giây tương lai.
- Có kiểm tra shipment được phân công và timestamp trong vòng đời shipment, kể cả điểm offline gửi bù hợp lệ.
- Publish `DRIVER_LOCATION_RECORDED` v1 tới topic exchange `logistics.events`, key `driver.location.recorded`, queue durable `tracking.locations`.
- HTTP `202` xác nhận broker đã nhận, không có nghĩa Worker đã lưu DB/Redis hoặc browser đã nhận SSE. GPS không dùng HTTP `Idempotency-Key` của Shipment; retry giữ nguyên `eventId`.

### Worker, PostGIS và Redis

- Micro-batch tối đa 50 message, flush theo timer khoảng 250 ms.
- Ledger `gps_processed_events` chống trùng toàn cục; history và latest được ghi trong transaction PostgreSQL/PostGIS.
- Vị trí mới nhất so sánh `(recordedAt, sequenceNumber)`; điểm đến muộn vẫn lưu lịch sử nhưng không làm lùi latest.
- Sau DB COMMIT, Worker cập nhật Redis và publish tracking update, rồi ACK khi xử lý thành công. Replay sau lỗi Redis/tracking publish đọc lại canonical latest và không nhân đôi history.
- Retry 2/4/8 giây rồi DLQ; poison JSON/schema đi thẳng DLQ. Replacement publish chưa confirm thì không ACK message gốc.
- Redis Hash `tracking:driver:{driverId}` có TTL 300 giây; Geo `drivers:active_locations` và Sorted Set `drivers:location_times` không tự có TTL theo Hash. Bên đọc phải xét freshness.

### Tracking REST/SSE và frontend

- `GET /api/v1/shipments/{shipmentId}/tracking`: snapshot có kiểm tra quyền theo shipment; Redis fallback về history PostGIS khi cần.
- `GET /api/v1/shipments/{shipmentId}/tracking/stream`: Bearer header, snapshot, heartbeat khoảng 15 giây, polling khoảng 5 giây, đóng khi token hết hiệu lực hoặc quyền bị thu hồi.
- Worker phát `TRACKING_LOCATION_UPDATED` v1 qua key `tracking.location.updated`. Mỗi API process có queue ephemeral riêng, message TTL 30 giây, max length 1000; đây không phải durable replay log.
- UI chống lùi marker, reconnect bằng snapshot, kết thúc/freeze đúng shipment ở `DELIVERED`/`FAILED_DELIVERY`.
- `GET /api/v1/drivers/nearby` phục vụ DISPATCHER/ADMIN qua Redis Geo và kiểm tra availability/freshness.
- Route OSRM trên frontend là tuyến tham khảo, không phải ETA nghiệp vụ ghi vào shipment.

Chức năng cốt lõi đã có code và bằng chứng integration/E2E. Chưa kết luận đạt 100% yêu cầu GPS vì chưa chạy các phép đo NFR tải, latency và RPO/RTO định lượng.

## 5. API, database, dependencies, Docker Compose và CI

### GPS đã có trên main, cần giữ khi đồng bộ Notification

- API GPS/Tracking: bốn endpoint tại Mục 4; không thêm endpoint gửi Notification.
- `database/migrations/001_initial_schema.sql` đã có `driver_location_history`, PostGIS và partitions/default partition.
- `database/migrations/002_gps_tracking.sql` thêm `gps_processed_events`, `driver_latest_locations` và index phục vụ latest theo shipment.
- Core: `amqplib` từ `^0.10.9` lên `^2.2.0`, bỏ `@types/amqplib`, thêm `redis ^6.3.0`, `@playwright/test ^1.64.1` và các scripts GPS/typecheck.
- Frontend: `leaflet ^1.9.4`, `react-leaflet ^5.0.0`, `@types/leaflet ^1.9.22`.
- Runtime GPS: `compose.gps.yaml`; môi trường test: `apps/core-api/test/compose.yaml`, `test/compose.containers.yaml`; không dùng DB ứng dụng để fault-injection.
- `.github/workflows/gps-checks.yml`: typecheck/build/unit, GPS Integration, Browser E2E local và containers, frontend lint/build. Push trigger riêng hiện giới hạn nhánh `feature/gps-tracking`; nhánh bàn giao chưa được push và chưa có CI run mới.

### Notification v2 có nhưng chưa merge vào main

- `003_notification_delivery.sql`, `004_notification_handoff.sql`; không trùng số migration `002` của GPS. Phải giữ cả hai nhóm khi tích hợp.
- Worker runner, durable delivery/attempt/handoff store, retry/DLQ và HTTP E2E/Recovery tests.
- `compose.notification.yaml`, scripts `notification`, `notification:dev`, `test:integration:notification`, và job `notification-integration` trong `.github/workflows/ci.yml`.
- Nhánh Notification dùng manifest cũ với amqplib 0.10.x; khi lấy main phải giữ amqplib 2.x và xử lý test mock tại Mục 6, không hạ dependency GPS để che lỗi.

### Các thay đổi ngoài GPS trong PR #15

PR còn thêm `GET /api/v1/drivers/available`, `GET /api/v1/geocode/reverse`, cho DRIVER xem danh sách shipment được gán và thêm `role` vào response; đồng thời siết địa chỉ/tên/số điện thoại/cân nặng khi tạo shipment. Những thay đổi này chưa đồng bộ với OpenAPI hiện hành, nên cần quyết định contract trước khi nhập cả PR.

Nhánh bàn giao không nhận các phần đó. PR #15 và phần sửa GPS không có thay đổi package/lockfile, migrations, Compose hoặc CI.

## 6. Đối chiếu tương thích với Notification Worker v2

### Phương pháp

Đã tạo snapshot tạm của kết quả ghép main với `feature/notification-worker-uc08-v2` bằng `git merge-tree`/`git archive`, đưa vào ba file GPS đã đồng bộ và chạy kiểm chứng. Không merge vào nhánh main hoặc sửa branch nguồn Notification.

Ghép tĩnh không có conflict văn bản, nhưng typecheck phát hiện lỗi thật tại `test/notification-runner.test.ts:244`: amqplib 2.x cho phép tham số queue name bị bỏ qua, trong khi mock trả `queue: name` có thể là `undefined`; reply yêu cầu `queue` luôn là `string`.

### Bản sửa tương thích đã chuẩn bị

[notification-amqplib2-compat.patch](notification-amqplib2-compat.patch) chỉ đổi mock thành `async (name = "notification-test-queue")`. Không đổi runner production, queue topology, ACK, dedupe hoặc nghiệp vụ Notification. Bản sửa đã được áp dụng vào snapshot để kiểm thử.

Patch được giao riêng vì file test này chưa tồn tại trên main. Chỉ apply sau khi nhánh Notification đã được đưa vào cây tích hợp:

```powershell
git apply --check docs/handoffs/notification-amqplib2-compat.patch
git apply docs/handoffs/notification-amqplib2-compat.patch
```

Không apply lại nếu dòng mock đã có giá trị mặc định. Kết quả cụ thể của snapshot tại Mục 7 chỉ có hiệu lực cho tổ hợp commit đã nêu và patch này; không thay thế test lại nếu code nguồn đổi sau đó.

### Ranh giới GPS và Notification cần giữ

- Notification dùng business events do Outbox phát và queue `logistics.notifications`, cùng retry/DLQ riêng của Notification. Không dùng queue `tracking.locations` như một consumer broadcast thứ hai: làm vậy sẽ cạnh tranh message với GPS Worker.
- Không dùng các queue ephemeral của SSE để bảo đảm phát thông báo bền vững.
- GPS envelope không có `shipmentVersion` như business event; không chuyển thẳng GPS event vào policy business event hiện có.
- GPS không ghi Outbox hoặc tăng version shipment. E2E đã kiểm tra các bất biến này.
- Overlay GPS và Notification cần cùng DB/broker/vhost cho pipeline muốn kết nối; bản overlay Notification hiện là local/test và dùng Mock Provider. Không bật production bằng cách đổi tên môi trường để vượt guard.

## 7. Kết quả kiểm thử

### Lượt mới trên `integration/gps-main-handoff`

- Core `npm run typecheck`: **PASS**.
- Core `npm run build`: **PASS**.
- Core `npm test`: **158/158 PASS**, không fail/skip.
- Core `npm run test:integration:core`: **33/33 PASS**, không fail/skip.
- Core `npm run test:integration:gps`: **19/19 PASS**, khoảng 41,6 giây. Tổng Node runner gồm hai parent tests và 17 subtests GPS.
- Frontend `npm run lint`, `npm run build`: **PASS**.
- Core `npm run test:e2e:gps`, local API/Worker + Vite: **8/8 PASS**, 38,8 giây.
- Core `npm run test:e2e:gps` với `GPS_E2E_CONTAINERS=1`, API/Worker + Nginx containers: **8/8 PASS**, 25,8 giây.
- Build production images và readiness sáu services GPS test: **PASS**.

Mỗi lượt browser có 3 luồng GPS end-to-end và 5 case bản đồ/SSE. OSRM và map tiles được intercept theo test hiện có, không coi kết quả này là kiểm thử dịch vụ map bên ngoài.

### Snapshot main + GPS + Notification v2, kèm patch mock

- Typecheck trước sửa mock: **FAIL TS2322** tại `notification-runner.test.ts:244`.
- `npm run typecheck`, `npm run typecheck:integration:core`, `npm run build` sau sửa mock: **PASS**.
- `npm test` sau build: **218/218 PASS**, không fail/skip.
- `npm run test:integration:notification`: **55/55 PASS**, không fail/skip, 206,8 giây; gồm HTTP → Outbox → RabbitMQ → SENT, publisher/consumer recovery, retry/DLQ, lease/claim, duplicate và lỗi người nhận.

Một lượt unit thử ban đầu chạy trước build bị thiếu `dist/notification-runner.js`; đã chạy lại đúng thứ tự build rồi unit và đạt 218/218. Không ghi lượt thiếu build đó là lỗi nghiệp vụ Notification.

Các test dùng PostgreSQL/PostGIS và RabbitMQ/Redis test riêng. Notification có broker riêng trên loopback cổng 55673 và bốn vhost đúng cấu hình CI; Core harness tạo/xóa riêng DB có tên ngẫu nhiên do chính test tạo. Không dùng dữ liệu ứng dụng thật.

Log local nằm tại `reports/gps-main-handoff/`, được Git ignore. Người chỉ checkout branch sẽ có báo cáo kết quả và các liên kết CI, không mặc định có raw logs local.

### Bằng chứng CI trước đợt đồng bộ

- [GPS CI của commit đã merge vào main](https://github.com/ngobason/logistics-delivery-platform/actions/runs/45792520390): SHA `a5b8ea2`, PASS, hoàn tất **16:37:45 ngày 26/11/2026** (Asia/Saigon).
- [GPS CI PR #15 trước sửa log](https://github.com/ngobason/logistics-delivery-platform/actions/runs/47622831279): SHA `a39736f`, PASS, hoàn tất **14:29:53 ngày 06/12/2026** (Asia/Saigon); đã đối chiếu steps Integration, local E2E và production-container E2E.
- Các lượt PASS ngày 07/12 ở trên là kiểm thử local; chưa push branch và chưa có GitHub CI cho commit bàn giao.

## 8. Phần còn lại và điều kiện tích hợp

### GPS không có lỗi chức năng mới còn FAIL trong các suite đã chạy

Lỗi raw validation log của PR #15 đã được xử lý. Mô tả Redis Pub/Sub cũ đã sửa. Lỗi type mock Notification khi ghép amqplib 2.x đã có patch kiểm chứng; cần áp dụng khi tích hợp nhánh Notification.

Chưa đo các chỉ tiêu tải và latency GPS/Tracking hoặc RPO/RTO định lượng. Không suy PASS NFR từ integration/E2E. Chưa kiểm thử mô hình hai API containers sau load balancer; test broadcast hiện dùng hai subscriber độc lập.

### Trigger gần điểm giao là phần công việc tiếp theo

`NT-T08` / `NT-AC-15` chưa có đường truyền kích hoạt GPS → Notification được triển khai trong main hay Notification v2. Nguồn dữ liệu đã có: GPS đã xử lý, canonical latest/history và `shipments.dropoff_geom`.

Trước khi triển khai phải thống nhất contract và nơi đánh giá điều kiện theo spec:

1. Shipment đang `IN_TRANSIT`, đúng tài xế được phân công, GPS hợp lệ và còn mới.
2. Khoảng cách địa lý theo mét, điều kiện **`distance < 1000`**, không phải `<= 1000`.
3. Chống lặp bền vững theo mốc cảnh báo của shipment, không dùng từng GPS `eventId` để tạo một thông báo mới.
4. Không làm đổi GPS Worker ACK/COMMIT hoặc State Machine khi bổ sung trigger.
5. Test 1,2 km không gửi, 0,8 km gửi một lần, 0,7 km không gửi lại; thêm biên 1 km, stale/null, terminal, driver sai, out-of-order, duplicate và restart.

Không tự thêm routing key, event hoặc migration cho trigger trong đợt đồng bộ này. Trigger nguy cơ trễ `NT-T07`, provider production và nghiệm thu NFR cũng cần được chốt theo phần việc riêng.

### Khác biệt contract của toàn PR #15

Nếu sau này muốn nhập toàn PR #15, phải quyết định thay đổi OpenAPI/nghiệp vụ cho các endpoint, response, RBAC và validation Shipment đã nêu ở Mục 5. Test GPS PASS không phê duyệt thay các thay đổi đó. Không cần lấy toàn PR #15 để có phần GPS hiện tại.

### Dependencies đã quan sát

Lượt `npm ci`/audit frontend ngày 07/12 báo 10 findings hiện hữu (9 moderate, 1 critical thuộc `cross-spawn`); không phát sinh do patch GPS và không tự chạy `npm audit fix`. Có thể kiểm tra lại từ lockfile khi lên kế hoạch cập nhật dependencies.

## 9. Trình tự người nhận tiếp tục

1. Lấy `integration/gps-main-handoff` làm nền GPS hoặc đưa commit GPS `21457b5` vào nhánh tích hợp dựa trên main; không lấy toàn nhánh `fix/pr15-gps-validation-logging` để chỉ nhận GPS.
2. Đưa `feature/notification-worker-uc08-v2` vào nhánh tích hợp theo quy trình review của nhóm, giữ scripts/dependencies GPS và CI của cả hai phần. Áp dụng patch mock tại Mục 6.
3. Với DB test mới, giữ migrations `001`, `002`, `003`, `004`; không sửa lại migration cũ hoặc dùng DB thật để chạy recovery.
4. Chạy lại typecheck/build/unit, Core/GPS/Notification integration và Browser E2E trên chính cây tích hợp; kiểm tra cấu hình Compose bằng fixture. Snapshot trong báo cáo là bằng chứng tương thích cho phiên bản hiện tại, không thay thế kiểm thử bản tích hợp mới nếu có thêm thay đổi.
5. Chốt contract `NT-T08` trước khi viết trigger gần đích; hoàn thành `NT-T07`, cấu hình provider và các phép đo NFR còn thiếu để nghiệm thu phần còn lại của dự án.

Ví dụ các lệnh kiểm tra đã có sẵn trong repository sau khi đồng bộ code và chuẩn bị đúng test services:

```powershell
cd apps/core-api
npm ci
npm run typecheck
npm run typecheck:integration:core
npm run build
npm test
npm run test:integration:core
npm run test:integration:gps
npm run test:integration:notification
npm run test:e2e:gps
```

Browser E2E production cần `test/compose.containers.yaml` và biến `GPS_E2E_CONTAINERS=1`. Notification integration cần các vhost test theo job CI của nhánh Notification. Không chạy lệnh xóa volumes; khi xong chỉ dừng đúng các services test đã khởi động.

## 10. Tài liệu căn cứ

- [`gps-ingestion`](../features/gps-ingestion/requirements.md), [design](../features/gps-ingestion/design.md), [tasks](../features/gps-ingestion/tasks.md).
- [`gps-processing`](../features/gps-processing/requirements.md), [design](../features/gps-processing/design.md), [tasks](../features/gps-processing/tasks.md).
- [`live-tracking`](../features/live-tracking/requirements.md), [design](../features/live-tracking/design.md), [tasks](../features/live-tracking/tasks.md).
- [`notifications`](../features/notifications/requirements.md), [design](../features/notifications/design.md), [tasks](../features/notifications/tasks.md).
- [System Architecture](../architecture/System-Architecture.md), [OpenAPI](../api/openapi.yaml), [Event Contract](../api/event-contract.md), [Database Schema](../database/schema.dbml).

Báo cáo này là tài liệu bàn giao/kết quả kiểm chứng, không thay thế requirements/design và không đánh dấu tiến độ vào các spec đó.
