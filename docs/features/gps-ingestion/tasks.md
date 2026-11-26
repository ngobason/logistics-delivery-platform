# GPS Ingestion – Implementation Tasks

## 1. Nguyên tắc thực hiện

Đọc `AGENTS.md`, `requirements.md` và `design.md` của feature trước khi thực hiện task. AI Coding Agent phải đối chiếu các file đó với mã nguồn, tests, migration và tài liệu hợp đồng của **nhánh đang checkout**, sau đó mới xác định phần đã đáp ứng hoặc còn thiếu. Task là đơn vị kiểm chứng yêu cầu, **không mặc định** là công việc phải viết mới hoặc viết lại.

Trước khi sửa, báo cáo: task ID, các AC liên quan, hành vi đã có, điểm thiếu, các file dự kiến sửa và phép kiểm thử. Mỗi lần chỉ làm task được giao. Không tự thêm/sửa OpenAPI, event contract, migration, quyền hay kiến trúc; không tự merge/cherry-pick nhánh GPS nếu module chưa hiện diện. Không tự commit/push. Mọi lệnh kiểm thử phải sử dụng hạ tầng test riêng, không truy cập database/Redis/RabbitMQ chứa dữ liệu thật.

**Phân tách trách nhiệm:** Task Ingestion chỉ sửa endpoint, validation, publishing, Simulator hoặc kiểm thử tuyến tiếp nhận. Deduplication trong DB, ACK, retry/DLQ của Consumer và cập nhật Redis là công việc của `gps-processing`; SSE thuộc `live-tracking`. Chỉ kiểm tra chúng ở cấp integration để xác nhận hợp đồng, không tự mở rộng phạm vi sửa.

## 2. Phụ thuộc giữa các task

```mermaid
flowchart TD
    T01[GI-TASK-01 Batch Schema] --> T02[GI-TASK-02 JWT & Driver Identity]
    T02 --> T03[GI-TASK-03 Shipment Authorization & Lifetime]
    T03 --> T04[GI-TASK-04 GPS Event Envelope]
    T04 --> T05[GI-TASK-05 RabbitMQ Publisher Confirm]
    T05 --> T06[GI-TASK-06 HTTP Acceptance & Failure Semantics]
    T01 --> T07[GI-TASK-07 Offline Simulator]
    T06 --> T08[GI-TASK-08 Integration & Regression Tests]
    T07 --> T08
    T08 --> T09[GI-TASK-09 NFR Load Verification]
```

Phụ thuộc chỉ thể hiện thứ tự hợp lý khi cần bổ sung hoặc sửa hành vi; các phần đã đáp ứng được kiểm tra và giữ nguyên. Không sửa Consumer chỉ để hoàn thành dependency của Ingestion.

## 3. Danh sách task

### GI-TASK-01 – Schema GPS và xác thực batch

**Yêu cầu:** `GI-REQ-03`, `GI-REQ-04`.

**Acceptance Criteria:** `GI-AC-04`, `GI-AC-05`.

**Phụ thuộc:** Không.

**File liên quan:** `apps/core-api/src/gps-contract.ts`, `apps/core-api/src/gps-routes.ts`, `apps/core-api/test/gps-contract.test.ts`; `apps/core-api/test/gps.integration.ts` để xác nhận lỗi HTTP.

**Thực hiện:**

1. Đối chiếu `locationSchema` và `locationBatchSchema` với yêu cầu 1–100 điểm và `z.strictObject`; xác định có bị thiếu/bỏ sót `eventId`, `shipmentId`, tọa độ, speed, heading, sequence, timezone không.
2. Chỉ sửa schema khi phát hiện sai khác: UUID, tọa độ `[-90,90]`/`[-180,180]`, speed `[0,9999.99]`, heading nguyên `[0,359]`, sequence không âm trong giới hạn safe integer.
3. Kiểm tra timestamp `recordedAt` được chuẩn hóa UTC và giới hạn không quá 60 giây tương lai tại route; bảo đảm toàn bộ batch hợp lệ trước khi publish.
4. Bổ sung test cho batch 0/1/100/101, trường thừa, thiếu trường, UUID sai, timestamp không timezone, heading/speed/sequence sai; kiểm chứng `400 INVALID_REQUEST` và không phát message từ request lỗi.

**Kiểm thử:** `TC-UC04-02`, `TC-UC04-03`, `TC-UC04-04`; unit schema trong `gps-contract.test.ts`.

**Lệnh kiểm tra (từ thư mục gốc repository):**

```powershell
cd apps/core-api
npm run typecheck
npm test
```

**Giới hạn thay đổi:** Không đổi field, giới hạn hoặc loại sự kiện ngoài hợp đồng; không bổ sung `driverId` vào body hoặc thay đổi REST endpoint.

**Hoàn thành khi:** Các trường hợp biên cho schema và HTTP đều đúng, request lỗi không publish; typecheck và unit tests tương ứng đạt.

### GI-TASK-02 – JWT, RBAC và định danh tài xế

**Yêu cầu:** `GI-REQ-01`, `GI-REQ-02`.

**Acceptance Criteria:** `GI-AC-02`, `GI-AC-03`.

**Phụ thuộc:** `GI-TASK-01`.

**File liên quan:** `apps/core-api/src/tracking-auth.ts`, `apps/core-api/src/gps-routes.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Kiểm tra JWT chỉ được đọc từ header Bearer; chữ ký HS256, subject UUID, token expiry và trạng thái tài khoản được kiểm tra; role được đọc từ `users`, không dùng claims client tự điền.
2. Xác nhận `gpsRouter` chỉ cho `DRIVER` gửi GPS; truy vấn `drivers.id` bằng `users.id` từ JWT; thiếu hồ sơ tài xế hoặc role khác phải trả `403`.
3. Không cho payload ghi `driverId` hoặc `receivedAt` do client cung cấp; không sử dụng `shipmentId` làm phương tiện suy danh tính.
4. Test đủ các trường hợp thiếu JWT, JWT giả/hết hạn, tài khoản bị vô hiệu, `ADMIN`/`CUSTOMER`/`DISPATCHER`, DRIVER không có hồ sơ, forged `driverId`; xác nhận không message nào được publish.

**Kiểm thử:** `TC-UC04-03`, `TC-UC04-05`, `TC-SEC-01`, `TC-SEC-03`; integration auth cases.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm test
# Với hạ tầng test GPS đã chạy: npm run test:integration:gps
```

**Giới hạn thay đổi:** Không thêm endpoint cấp token/login hoặc thay đổi RBAC của Shipment Management, Dispatch và Live Tracking.

**Hoàn thành khi:** Chỉ DRIVER đúng danh tính gửi được GPS; các trường hợp khác nhận đúng `401`/`403`/`400`, không publish và không rò rỉ danh tính tài xế khác.

### GI-TASK-03 – Ràng buộc phân công và vòng đời vận đơn

**Yêu cầu:** `GI-REQ-05`, `GI-REQ-06`.

**Acceptance Criteria:** `GI-AC-06`, `GI-AC-07`.

**Phụ thuộc:** `GI-TASK-02`.

**File liên quan:** `apps/core-api/src/gps-routes.ts`, `apps/core-api/test/gps.integration.ts`; đối chiếu `database/migrations/001_initial_schema.sql` (không sửa).

**Thực hiện:**

1. Từ batch đã validate, trích tập `shipmentId` khác `null` và đọc bằng truy vấn tham số hóa, ràng buộc `driver_id` là tài xế xác thực.
2. Với bất kỳ điểm gắn shipment không thuộc driver, từ chối **cả request** bằng `403`, trước khi gọi publisher. Điểm `shipmentId=null` không phải tra cứu shipment.
3. So sánh `recordedAt` với `created_at`; với đơn `DELIVERED` đối chiếu `delivered_at`, với `FAILED_DELIVERY` đối chiếu `updated_at`. Điểm ngoài khoảng nhận `409 SHIPMENT_CLOSED`.
4. Kiểm tra tình huống gửi bù sau khi đơn kết thúc: điểm có thời điểm *ghi nhận* trong vòng đời được chấp nhận nếu các ràng buộc khác đúng. Không dùng `receivedAt` để loại oan điểm hợp lệ.
5. Thêm test một batch trộn điểm hợp lệ và shipment không được phân công; điểm trước tạo/sau kết thúc; shipment null; điểm trước khi kết thúc được gửi sau khi kết thúc.

**Kiểm thử:** `TC-UC04-05`, `TC-UC04-06`, `TC-UC04-09`.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
# Khi hạ tầng test GPS sẵn sàng: npm run test:integration:gps
```

**Giới hạn thay đổi:** Không tự đổi trạng thái vận đơn, bảng DB hoặc làm GPS Ingestion chịu trách nhiệm điều phối tài xế.

**Hoàn thành khi:** Phân quyền theo phân công và ranh giới thời gian đúng; không publish request lỗi; không từ chối điểm offline hợp lệ chỉ vì đến muộn.

### GI-TASK-04 – Event envelope và bảo toàn định danh

**Yêu cầu:** `GI-REQ-07`, `GI-REQ-12`, `GI-REQ-13`.

**Acceptance Criteria:** `GI-AC-08`, `GI-AC-12`.

**Phụ thuộc:** `GI-TASK-03`.

**File liên quan:** `apps/core-api/src/gps-contract.ts`, `apps/core-api/src/gps-routes.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Đối chiếu `gpsEventSchema` với envelope `eventId`, `eventType=DRIVER_LOCATION_RECORDED`, `schemaVersion=1`, `driverId`, `shipmentId`, `receivedAt`, `data`.
2. Xác nhận `driverId` lấy từ DB, `receivedAt` do server tạo, `eventId` và dữ liệu GPS được giữ nguyên; `recordedAt` chuẩn ISO UTC từ payload.
3. Kiểm tra mỗi điểm tạo một message riêng và message ID là `eventId`; không tự gộp nhiều điểm thành một message hoặc thêm `shipmentVersion`.
4. Đảm bảo API không sửa bảng trạng thái, lịch sử và Outbox vận đơn, không trực tiếp ghi `driver_location_history` hoặc Redis. Thêm test đọc message thực tế kiểm tra envelope, thứ tự các event và hành vi với `shipmentId=null`.

**Kiểm thử:** `TC-UC04-01`; `GI-TC-02` (test event envelope bổ sung nếu cần); `TC-UC04-10` (xác nhận bất đồng bộ).

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm test
# Khi hạ tầng test GPS sẵn sàng: npm run test:integration:gps
```

**Giới hạn thay đổi:** Không dùng envelope của business event (`shipmentVersion`, `occurredAt`); không thêm event routing mới hoặc sửa Consumer.

**Hoàn thành khi:** Message đúng JSON schema và property; payload xác lập đúng danh tính, không có cập nhật DB/Redis đồng bộ từ API.

### GI-TASK-05 – RabbitMQ topology và Publisher Confirm

**Yêu cầu:** `GI-REQ-08`, `GI-REQ-10`.

**Acceptance Criteria:** `GI-AC-08`, `GI-AC-09`.

**Phụ thuộc:** `GI-TASK-04`.

**File liên quan:** `apps/core-api/src/gps-broker.ts`, `apps/core-api/src/gps-publish.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Kiểm tra topic exchange `logistics.events`, routing key `driver.location.recorded`, durable queue `tracking.locations` và binding tương ứng; không tái sử dụng queue thông báo nghiệp vụ.
2. Xác nhận publish `persistent=true`, `mandatory=true`, `contentType=application/json`, `messageId=eventId`, đồng thời dùng `ConfirmChannel` chứ không coi `channel.publish()` trả true là broker đã nhận.
3. Kiểm tra `basic.return` trên message không routable, correlation `x-gps-publish-id`, timeout 5 giây và channel close; không resolve promise thành công nếu message bị return/timeout.
4. Kiểm tra publisher giải phóng kết nối bị lỗi và có khả năng nối lại ở request sau; không che giấu tình huống chỉ một phần batch đã được Broker nhận.
5. Bổ sung integration test cho message unroutable, broker down/restore, callback confirm lỗi, timeout (nếu test harness cho phép mock), đồng thời tránh tạo test làm ảnh hưởng queue ngoài môi trường cô lập.

**Kiểm thử:** `GI-TC-01` (kiểm thử lỗi Publisher bổ sung nếu thiếu); test failure path trong `test/gps.integration.ts`.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
# Khi hạ tầng test GPS sẵn sàng: npm run test:integration:gps
```

**Giới hạn thay đổi:** Không bỏ `mandatory`/`persistent`/Publisher Confirm; không tự thay Exchange/Queue hoặc sửa chính sách retry/ACK của GPS Worker.

**Hoàn thành khi:** Publisher chỉ xác nhận thành công đối với message được Broker ACK và route đúng; các lỗi phải được báo để HTTP không trả sai `202`.

### GI-TASK-06 – HTTP 202, phản hồi lỗi và retry semantics

**Yêu cầu:** `GI-REQ-09`, `GI-REQ-10`, `GI-REQ-13`.

**Acceptance Criteria:** `GI-AC-01`, `GI-AC-09`, `GI-AC-12`.

**Phụ thuộc:** `GI-TASK-05`.

**File liên quan:** `apps/core-api/src/gps-routes.ts` (`sendTrackingError`, `gpsRouter`), `apps/core-api/src/gps-broker.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Xác nhận route đợi `publishLocations(events)` hoàn tất trước khi gửi `202 {accepted: events.length, eventIds: ...}`; giữ nguyên thứ tự ID trong request.
2. Xác nhận validate toàn bộ batch, kiểm tra quyền và vòng đời xong trước khi publish; lỗi trước publish không gửi message.
3. Broker thất bại/không route/timeout phải trả `503 SERVICE_UNAVAILABLE` kèm chỉ dẫn retry **cùng** event ID, không trả `202` hoặc dữ liệu giả.
4. Phân biệt rõ `202` là xác nhận Broker, không phải Worker đã ghi DB. Kiểm tra khi Worker tắt, API vẫn trả `202` nếu Broker hoạt động và message được nhận vào queue.
5. Bổ sung test retry cả batch sau trường hợp đã publish một phần (mô phỏng được trong môi trường test) nhằm xác nhận không mất event và không tạo lịch sử trùng sau khi Worker xử lý.

**Kiểm thử:** `TC-UC04-01`, `TC-UC04-07`, `TC-UC04-10`, `GI-TC-01` (nếu bổ sung).

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm test
# Khi hạ tầng test GPS sẵn sàng: npm run test:integration:gps
```

**Giới hạn thay đổi:** Không thêm HTTP Idempotency-Key cho GPS; không thay `202` thành `200`, không tạo transaction PostgreSQL để bao bọc Broker.

**Hoàn thành khi:** Mọi response phản ánh đúng kết quả kiểm tra và publisher confirm; retry có bảo toàn `eventId` và consumer idempotency không bị phá vỡ.

### GI-TASK-07 – GPS Simulator và đồng bộ bù khi offline

**Yêu cầu:** `GI-REQ-11`, `GI-REQ-12`.

**Acceptance Criteria:** `GI-AC-10`, `GI-AC-11`.

**Phụ thuộc:** `GI-TASK-01`.

**File liên quan:** `apps/core-api/scripts/gps-simulator.ts`; `apps/core-api/test/gps.integration.ts` hoặc test Simulator riêng **chỉ tạo khi cần**.

**Thực hiện:**

1. Kiểm tra Simulator nhận `GPS_DRIVER_TOKEN`, `--shipment`, `--url`, `--count`, `--interval`, `--offline`, `--buffer`, và các cờ `--duplicate`, `--reverse`; kiểm tra cấu hình không hợp lệ bị từ chối.
2. Xác nhận điểm được sinh kèm UUID, timestamp và sequence ổn định; buffer tệp được ghi qua tệp tạm rồi rename **trước** khi gửi HTTP.
3. Kiểm tra bộ đệm khi khởi động lại được validate theo batch, đúng shipment; không tái tạo `eventId` cho điểm chưa được chấp nhận; tối đa 5.000 điểm pending.
4. Xác nhận flush theo batch tối đa 100, chỉ xóa sau HTTP thành công, giữ nguyên event IDs khi mạng hoặc Broker lỗi; chạy thử offline/replay, duplicate, reverse trong test environment.
5. Thêm test đối với buffer còn nguyên khi HTTP lỗi và khôi phục được sau restart; không in JWT hay nội dung nhạy cảm vào log.

**Kiểm thử:** `TC-UC04-09`, `TC-UC04-07`, `TC-UC04-08`; kiểm thử Simulator bổ sung khi cần.

**Test Case hệ thống:** `TC-FT-01`.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm test
# Chỉ chạy simulator với GPS_DRIVER_TOKEN và shipment của môi trường test:
# npm run simulate:gps -- --shipment <UUID-test> --count 10 --interval 100 --offline 5
```

**Giới hạn thay đổi:** Không xây thêm mobile app, không tự bổ sung endpoint offline, không xóa buffer hoặc sinh ID mới khi timeout chưa được xác nhận.

**Hoàn thành khi:** Gửi bù được lô offline sau phục hồi, giữ nguyên metadata, buffer không mất dữ liệu do lỗi HTTP và test không tác động môi trường thật.

### GI-TASK-08 – Integration, contract và regression test

**Yêu cầu:** `GI-REQ-01` đến `GI-REQ-13`.

**Acceptance Criteria:** `GI-AC-01` đến `GI-AC-12`.

**Phụ thuộc:** `GI-TASK-06`, `GI-TASK-07`.

**File liên quan:** `apps/core-api/test/gps-contract.test.ts`, `apps/core-api/test/gps.integration.ts`, `apps/core-api/test/compose.yaml`; đối chiếu `apps/core-api/src/gps-worker.ts` và các migrations chỉ để thiết lập/kiểm tra môi trường.

**Thực hiện:**

1. Kiểm tra bộ unit và integration hiện có, lập bảng bao phủ `GI-AC-01..12`; chỉ bổ sung trường hợp thiếu (broker unroutable, partial publish retry, hồ sơ DRIVER vắng, giới hạn batch, mốc vòng đời, offline buffer, envelope).
2. Dùng Compose test riêng `apps/core-api/test/compose.yaml` (PostGIS test, Redis test, RabbitMQ test), không dùng các secret hoặc volume của môi trường thực; chạy `001_initial_schema.sql` và `002_gps_tracking.sql` trên database test theo harness.
3. Kiểm tra `202` khi Worker chưa chạy, sau đó Worker xử lý; chứng minh event ID trùng không nhân bản lịch sử và điểm cũ không ghi lùi vị trí. Đây là **kiểm chứng giao diện với GPS Processing**, không phải cho phép sửa Consumer tùy ý.
4. Chạy typecheck, build, unit và integration. Khi test sai, tách lỗi Ingestion khỏi lỗi thuộc Processing/Tracking; báo cáo ranh giới trước khi đề xuất thay đổi ngoài task.
5. Tổng hợp kết quả theo Test ID, câu lệnh và bằng chứng; không đánh dấu PASS với test chưa chạy.

**Kiểm thử:** `TC-UC04-01` đến `TC-UC04-10`, `TC-SEC-01`, `TC-SEC-03`, `GI-TC-01/02` nếu được tạo.

**Lệnh kiểm tra (từ thư mục gốc repository; PowerShell):**

```powershell
cd apps/core-api
npm ci
npm run typecheck
npm run build
npm test
docker compose -f test/compose.yaml up -d --wait
npm run test:integration:gps
docker compose -f test/compose.yaml down
```

**Giới hạn thay đổi:** Chỉ sử dụng Compose test; không dùng `down -v`; không sửa schema hoặc code GPS Worker chỉ để test Ingestion xanh khi lỗi thuộc feature khác. Lệnh cần Docker Desktop đang chạy.

**Hoàn thành khi:** Các AC Ingestion được chứng minh bằng unit/integration; mọi FAIL được phân loại đúng nguồn và không có hồi quy với Core API.

### GI-TASK-09 – Xác minh tải và hiệu năng Location Ingestion

**Yêu cầu:** `GI-REQ-14`.

**Acceptance Criteria:** `GI-AC-13`.

**Phụ thuộc:** `GI-TASK-08`.

**File liên quan:** `apps/core-api/src/gps-routes.ts`, `apps/core-api/src/gps-broker.ts`, `apps/core-api/src/gps-publish.ts` để xác định điểm đo; kịch bản load-test và báo cáo chỉ tạo theo kế hoạch `docs/testing/Test-Plan.md`, không coi là script đã tồn tại.

**Thực hiện:**

1. Xác định môi trường thử tải cô lập, số DRIVER và shipment fixture hợp lệ, phương pháp cấp JWT test; không dùng dữ liệu tài xế thật.
2. Tạo hoặc cấu hình load generator phát GPS theo lô 1–100 điểm, tạo UUID hợp lệ; đo *events/giây* (không nhầm request/giây) và thời gian HTTP từ lúc gửi đến lúc nhận `202` sau Broker Confirm.
3. Thử tải cơ sở 100 sự kiện/giây và đỉnh ít nhất 1.000 sự kiện/giây; ghi nhận thông lượng đạt, p95 HTTP, tỷ lệ lỗi trên yêu cầu hợp lệ, RabbitMQ ready/unacked và tài nguyên máy.
4. So sánh với NFR01 `>=1000` events/s, NFR02 p95 `<=80ms`, NFR07 tỷ lệ lỗi `<0,1%`; tách 4xx do dữ liệu test không hợp lệ ra khỏi lỗi dịch vụ.
5. Nếu không đạt, chỉ phân tích bottleneck và đề xuất tối ưu có bằng chứng; không tự thay cơ chế publish hay giới hạn hợp đồng để làm đẹp số đo.

**Kiểm thử:** `TC-NFR-01`, `TC-NFR-02`, `TC-NFR-07`.

**Lệnh kiểm tra:** Chạy chương trình load-test được lựa chọn và chuẩn bị riêng trong môi trường test; **không giả định** repository có sẵn script benchmark. Kiểm tra an toàn trước khi chạy tải; chạy `npm run build` và `npm test` sau mọi sửa đổi được duyệt.

**Giới hạn thay đổi:** Không giảm độ bền message, không bỏ Publisher Confirm/mandatory routing, không hạ ngưỡng validation hoặc bỏ phân quyền để đạt chỉ tiêu tải.

**Hoàn thành khi:** Có báo cáo đo đủ 3 chỉ tiêu và điều kiện thử; kết quả được so với NFR có số đo thực, không giả định đạt nếu chưa chạy.

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Test ID |
|---|---|---|---|
| `GI-TASK-01` | `GI-REQ-03`, `GI-REQ-04` | `GI-AC-04`, `GI-AC-05` | `TC-UC04-02/03/04` |
| `GI-TASK-02` | `GI-REQ-01`, `GI-REQ-02` | `GI-AC-02`, `GI-AC-03` | `TC-UC04-03/05`, `TC-SEC-01/03` |
| `GI-TASK-03` | `GI-REQ-05`, `GI-REQ-06` | `GI-AC-06`, `GI-AC-07` | `TC-UC04-05/06/09` |
| `GI-TASK-04` | `GI-REQ-07`, `GI-REQ-12`, `GI-REQ-13` | `GI-AC-08`, `GI-AC-12` | `TC-UC04-01/10`, `GI-TC-02` |
| `GI-TASK-05` | `GI-REQ-08`, `GI-REQ-10` | `GI-AC-08`, `GI-AC-09` | `GI-TC-01` |
| `GI-TASK-06` | `GI-REQ-09`, `GI-REQ-10`, `GI-REQ-13` | `GI-AC-01`, `GI-AC-09`, `GI-AC-12` | `TC-UC04-01/07/10`, `GI-TC-01` |
| `GI-TASK-07` | `GI-REQ-11`, `GI-REQ-12` | `GI-AC-10`, `GI-AC-11` | `TC-UC04-07/08/09` |
| `GI-TASK-08` | `GI-REQ-01..13` | `GI-AC-01..12` | `TC-UC04-01..10`, `TC-SEC-01/03` |
| `GI-TASK-09` | `GI-REQ-14` | `GI-AC-13` | `TC-NFR-01/02/07` |

## 5. Điều kiện nghiệm thu feature

- Các yêu cầu `GI-REQ-01..14` và tiêu chí `GI-AC-01..13` đều được đối chiếu với code/test ở nhánh đang làm việc; không đánh giá hoàn thành dựa vào sự có mặt của file hoặc sự mô tả trong spec.
- HTTP chỉ trả `202` sau tất cả Broker Confirms, không có message unroutable; các lỗi validation/auth không publish; lỗi Broker phải bảo đảm client có thể retry an toàn với ID ổn định.
- Việc gửi lại sự kiện và gửi bù offline không làm hỏng tính đúng cuối cùng của GPS Processing; Ingestion không tự tạo thay đổi ở PostGIS, Redis, trạng thái hoặc Outbox của vận đơn.
- Chạy thành công lệnh typecheck, build, unit và integration liên quan trên **môi trường kiểm thử cô lập**, đồng thời xác nhận toàn bộ AC được bao phủ; load test có số đo thực và được so sánh với NFR khi thực hiện.
- Không có thay đổi trái phép đối với schema database, hợp đồng API/event, queue topology, quyền, dữ liệu thật hoặc module feature khác. Mọi rủi ro/chênh lệch ngoài phạm vi phải được báo cáo trước khi triển khai thêm.
