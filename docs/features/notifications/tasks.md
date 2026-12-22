# Notifications (UC08) – Implementation Tasks

## 1. Nguyên tắc thực hiện

Đọc `AGENTS.md`, `requirements.md`, `design.md`, `docs/requirements/FRD-Logistics-Delivery-Platform.md`, `docs/api/event-contract.md` và các test UC08; kiểm tra `git status --short`, nhánh hiện hành, source và migration **trước mỗi task**. Không coi feature được đặc tả là đã có code. Chỉ triển khai task được giao, giữ phạm vi nhỏ, kiểm thử và báo cáo chính xác kết quả; không tự commit/push/merge.

Ranh giới bảo vệ: không thay đổi `SHIPMENT_CREATED`, `DRIVER_ASSIGNED`, `SHIPMENT_STATUS_CHANGED`, exchange/routing hiện hành, REST API, Shipment State Machine hoặc transaction Outbox. **Mọi bảng/index mới, queue retry/dead, TTL, event/routing cảnh báo trễ và gần đích phải được đề xuất, đối chiếu và phê duyệt trước khi thay đổi contract hoặc migration.** Với file dự kiến, Codex phải kiểm tra nhánh hiện hành để tránh tạo trùng module đã có.

Thông báo được gửi theo mô hình at-least-once với consumer idempotent; không hứa exactly-once khi provider không hỗ trợ bảo đảm tương đương. Trong mọi kiểm thử dùng Mock Provider và cơ sở dữ liệu/broker thử nghiệm; không gửi thông báo tới khách hàng thật.

## 2. Phụ thuộc giữa các task

```mermaid
flowchart LR
    T01[NT-T01 Contract & policy] --> T02[NT-T02 Recipient & content]
    T02 --> T03[NT-T03 Provider adapter]
    T03 --> T04[NT-T04 Durable dedupe & ACK]
    T04 --> T05[NT-T05 Bounded retry]
    T05 --> T06[NT-T06 DLQ & failure]
    T04 --> T07[NT-T07 Late-risk integration]
    T04 --> T08[NT-T08 Near-destination integration]
    T06 --> T09[NT-T09 Runtime & E2E]
    T07 --> T09
    T08 --> T09
```

`NT-T04` phụ thuộc vào quyết định thiết kế lưu kết quả gửi bền vững; `NT-T05`/`NT-T06` còn cần thống nhất cơ chế retry/DLQ; `NT-T07`/`NT-T08` phụ thuộc hợp đồng tích hợp với UC07/ETA và nhóm phụ trách GPS/Tracking. Việc hoàn tất task nền không tự động cho phép Codex tự quyết các hợp đồng còn thiếu.

## 3. Danh sách task

### NT-T01 – Xác nhận Event Contract, validate envelope và chính sách mốc gửi

**Yêu cầu:** `NT-REQ-01`, `NT-REQ-02`, `NT-REQ-11`.

**Acceptance Criteria:** `NT-AC-01`, `NT-AC-02`, `NT-AC-03`, `NT-AC-12`.

**Phụ thuộc:** Không.

**File liên quan:** `docs/api/event-contract.md`; `apps/core-api/src/outbox-publisher.ts` (chỉ đối chiếu); `apps/core-api/src/notification-policy.ts` (dự kiến); `apps/core-api/test/notification-worker.test.ts` (dự kiến).

**Thực hiện:**

1. Đối chiếu ba business events, envelope v1 và queue/binding hiện có. Không đặt event/routing mới.
2. Cài validation theo contract; xác định lý do từ chối message sai version/payload và cách ghi nhận lỗi an toàn.
3. Tách policy khỏi consumer: `DRIVER_ASSIGNED`, `PICKED_UP`, `DELIVERED`, `FAILED_DELIVERY` được chọn; `SHIPMENT_CREATED` và status không thuộc danh sách không tự gửi.
4. Unit test từng loại event, thiếu trường, `schemaVersion` khác 1, status không yêu cầu thông báo, reason null/hợp lệ.

**Kiểm thử:** `TC-UC08-01`; negative tests cho message sai schema; policy tests cho các mốc.

**Lệnh kiểm tra (sau khi tạo test):**

```powershell
cd apps/core-api
npm run build
npx tsx --test test/notification-worker.test.ts
```

**Giới hạn:** Không sửa producer, routing key, Event Contract hoặc nội dung `toStatus` của Core.

**Hoàn thành khi:** Mapping và validation có test cho cả luồng gửi và luồng bỏ qua, không gọi provider khi message không hợp lệ hoặc không thuộc chính sách.

### NT-T02 – Xác định Customer nhận thông báo và xây dựng nội dung

**Yêu cầu:** `NT-REQ-03`, `NT-REQ-04`.

**Acceptance Criteria:** `NT-AC-02`, `NT-AC-04`, `NT-AC-05`.

**Phụ thuộc:** `NT-T01`.

**File liên quan:** `apps/core-api/src/db.ts`, `database/migrations/001_initial_schema.sql` (chỉ đọc); `apps/core-api/src/notification-policy.ts` hoặc module nội bộ được chọn; unit/integration tests dự kiến.

**Thực hiện:**

1. Đọc `shipments.customer_id`, `users` và payload từng event; xác định dữ liệu bắt buộc theo kênh Mock Provider.
2. Xác thực người nhận thực tế là Customer gắn với shipment; không dùng `actorId`, `driverId` hay `recipient_phone` làm người nhận mặc định.
3. Dựng nội dung cho phân công, đã lấy hàng, giao thành công và giao thất bại (có reason theo chính sách).
4. Xử lý Customer không tồn tại, không hoạt động hoặc thiếu kênh liên lạc mà không gửi nhầm; bổ sung test tránh lộ PII.

**Kiểm thử:** `TC-UC08-01`, `TC-E2E-02`; tests người nhận sai và dữ liệu thiếu.

**Lệnh kiểm tra:** `npm run build`; `npx tsx --test test/notification-worker.test.ts` khi file test đã được tạo.

**Giới hạn:** Không tự bổ sung kênh email/SMS thật, endpoint quản trị hoặc cột Customer preferences khi chưa có đặc tả.

**Hoàn thành khi:** Mock content đúng mốc, đúng Customer, lỗi người nhận không gây gửi nhầm; toàn bộ tình huống có test.

### NT-T03 – Thiết lập Provider adapter và bảo đảm cách ly nghiệp vụ

**Yêu cầu:** `NT-REQ-05`, `NT-REQ-06`.

**Acceptance Criteria:** `NT-AC-02`, `NT-AC-06`, `NT-AC-07`.

**Phụ thuộc:** `NT-T02`.

**File liên quan:** `apps/core-api/src/notification-provider.ts` (dự kiến); `apps/core-api/test/notification-worker.test.ts` (dự kiến); `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts` (chỉ đối chiếu).

**Thực hiện:**

1. Tạo interface provider nội bộ với kết quả success, transient failure, permanent failure và timeout/unknown.
2. Viết Mock Provider có thể giả lập số lần gửi, lỗi 503, timeout và thành công sau vài lần thử.
3. Kết nối chính sách thông báo với adapter trong môi trường thử nghiệm; không gọi provider từ HTTP request handler.
4. Test trạng thái vận đơn, history và Outbox đã commit không đổi khi provider lỗi.

**Kiểm thử:** `TC-UC08-01`, `TC-UC08-02`, `TC-FT-03`.

**Lệnh kiểm tra:** `npm run build`; `npx tsx --test test/notification-worker.test.ts` khi file test tồn tại.

**Giới hạn:** Không dùng SMTP/webhook production hoặc sửa transaction Core.

**Hoàn thành khi:** Mock Provider phản ánh chính xác gửi/lỗi; sự cố provider không rollback giao dịch nghiệp vụ.

### NT-T04 – Thiết kế được phê duyệt và triển khai deduplication bền vững, manual ACK

**Yêu cầu:** `NT-REQ-07`, `NT-REQ-08`.

**Acceptance Criteria:** `NT-AC-08`, `NT-AC-09`, `NT-AC-18`.

**Phụ thuộc:** `NT-T03` và phê duyệt phương án lưu trạng thái gửi.

**File liên quan:** `apps/core-api/src/notification-worker.ts` (dự kiến); module trạng thái/dedupe dự kiến; `database/migrations/` và `docs/database/schema.dbml` (**chỉ sửa sau khi có chấp thuận**); `apps/core-api/test/notifications.integration.ts` (dự kiến).

**Thực hiện:**

1. Trước khi viết migration, báo cáo lựa chọn cơ chế lưu bền vững, unique key, claim đồng thời, trạng thái gửi và xử lý crash window; chờ quyết định về thay đổi DB/contract.
2. Chỉ sau khi phương án được duyệt, triển khai dedupe theo định danh ổn định (event/type/Customer/kênh hoặc mốc cảnh báo), điều phối nhiều Worker và ghi nhận outcome.
3. Cài manual ACK sau xử lý thành công/bỏ qua đúng policy hoặc sau một chuyển giao bền vững; không ACK trước tác động có thể mất.
4. Test redelivery sau ACK lỗi, restart, concurrent Worker, provider timeout sau gửi và replay cùng eventId.

**Kiểm thử:** `TC-UC08-05`; restart/concurrency/timeout integration tests bổ sung.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npx tsx --test test/notification-worker.test.ts
# Chỉ khi đã tạo test và dựng Postgres/RabbitMQ/Mock Provider riêng:
npx tsx --test test/notifications.integration.ts
```

**Giới hạn:** Không tự định nghĩa bảng/index mới trong khi chưa phê duyệt; không hứa exactly-once provider side-effect hoặc thay ACK semantics của Outbox Publisher.

**Hoàn thành khi:** Gửi thành công không lặp khi message redeliver; crash/restart có đường phục hồi an toàn và được kiểm chứng.

### NT-T05 – Phân loại lỗi provider và retry/backoff hữu hạn

**Yêu cầu:** `NT-REQ-09`, `NT-REQ-08`.

**Acceptance Criteria:** `NT-AC-10`, `NT-AC-18`.

**Phụ thuộc:** `NT-T04`, thống nhất chính sách retry và cấu hình thời gian.

**File liên quan:** `notification-worker.ts`, provider adapter và module retry dự kiến; integration tests dự kiến.

**Thực hiện:**

1. Chốt giới hạn số lần thử, backoff, timeout và nơi lưu retry (queue/deadline store) trước khi đặt tên queue hoặc TTL.
2. Phân biệt lỗi tạm thời từ provider với lỗi dữ liệu sai/kênh không hợp lệ và trạng thái timeout không xác định.
3. Triển khai retry không bận vòng lặp, giữ định danh và dữ liệu cần thiết; ACK message nguồn chỉ khi handoff retry an toàn.
4. Test fail→fail→success, exhausted, broker ngắt giữa handoff, timeout và provider có/không có idempotency.

**Kiểm thử:** `TC-UC08-03`, `TC-FT-03`; timeout fault injection bổ sung.

**Lệnh kiểm tra:** `npm run build`; `npx tsx --test test/notification-worker.test.ts`; integration test nếu đã có và hạ tầng thử nghiệm sẵn sàng.

**Giới hạn:** Không sao chép retry queue GPS; không nhầm với retry của Outbox Publisher hoặc tự chọn số lần/backoff không có quyết định.

**Hoàn thành khi:** Retry hữu hạn, không làm mất message, dữ liệu truy vết không đổi qua các lần thử và test lỗi đạt.

### NT-T06 – Dead-Letter Queue, poison message và xử lý lỗi kéo dài

**Yêu cầu:** `NT-REQ-10`, `NT-REQ-11`.

**Acceptance Criteria:** `NT-AC-11`, `NT-AC-12`.

**Phụ thuộc:** `NT-T05` và thiết kế DLQ đã được phê duyệt.

**File liên quan:** `notification-worker.ts` và cơ chế broker topology/operational config dự kiến; integration tests dự kiến; `docs/api/event-contract.md` (**chỉ cập nhật qua quyết định thống nhất**).

**Thực hiện:**

1. Chốt tên queue/binding, cơ chế DLX/handoff, giới hạn retry, cách giữ headers truy vết, quyền xem và cách replay có kiểm soát.
2. Xử lý message sai cấu trúc, thiếu người nhận, lỗi provider vĩnh viễn và exhausted retries mà không lặp vô hạn.
3. Bảo đảm ACK bản gốc chỉ sau khi DLQ hoặc kho lỗi bền vững nhận an toàn; không rơi mất message nếu broker/handoff lỗi.
4. Test poison message, giới hạn retry, consumer restart và replay có kiểm soát.

**Kiểm thử:** `TC-UC08-04`, negative schema tests và tests DLQ bổ sung.

**Lệnh kiểm tra:** `npm run build`; `npx tsx --test test/notifications.integration.ts` khi file và hạ tầng phù hợp đã được tạo.

**Giới hạn:** Không dùng `outbox_messages.status='FAILED'` làm Notification DLQ; không đặt route mới ngoài quyết định chung.

**Hoàn thành khi:** Lỗi kéo dài có thể quan sát và xử lý lại theo chính sách; không chặn luồng thành công.

### NT-T07 – Tích hợp thông báo nguy cơ giao trễ theo UC07/ETA

**Yêu cầu:** `NT-REQ-12`.

**Acceptance Criteria:** `NT-AC-13`, `NT-AC-14`.

**Phụ thuộc:** `NT-T04`, quy tắc UC07 và phương án trigger tích hợp đã thống nhất với feature ETA/Delivery Exceptions.

**File liên quan** gồm `apps/core-api/src/late-delivery.ts`, `apps/core-api/src/notification-triggers.ts`, giao diện ETA được duyệt và `test/notification-triggers.integration.ts`.

**Thực hiện:**

1. Đối chiếu `evaluateLateDelivery()`: chỉ cảnh báo nếu vận đơn chưa terminal, có hạn cam kết và `estimatedDeliveryAt` vượt hạn.
2. Thống nhất nguồn ETA và thời điểm đánh giá với nhóm UC07. Dùng helper `enqueueLateRisk()` và hợp đồng UC08 nội bộ để ghi Outbox trong transaction của caller.
3. Sau quyết định, áp chính sách Customer, provider và dedupe đã dùng cho business event, không đổi `currentStatus` thành `LATE_RISK`.
4. Test lateRisk true, false, terminal, thiếu `promisedDeliveryAt`, đánh giá nhiều lần và trường hợp ETA cập nhật.

**Kiểm thử:** Test cảnh báo UC08 bổ sung; `apps/core-api/test/late-delivery.test.ts` kiểm tra rule nhưng không thay integration test gửi thông báo.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npx tsx --test test/late-delivery.test.ts
# Integration trigger test chỉ chạy sau khi tạo và chốt contract.
```

**Giới hạn:** Không thay đổi Shipment State Machine hoặc tự bổ sung thông báo realtime SSE thành business event.

**Hoàn thành khi:** Chỉ điều kiện lateRisk hợp lệ kích hoạt thông báo, không lặp cùng mốc và không ảnh hưởng nghiệp vụ vận đơn.

### NT-T08 – Tích hợp cảnh báo tài xế dưới 1 km từ GPS/Tracking

**Yêu cầu:** `NT-REQ-13`.

**Acceptance Criteria:** `NT-AC-15`.

**Phụ thuộc:** `NT-T04`, thống nhất giao diện GPS/Tracking và thiết kế mốc cảnh báo với nhóm phụ trách GPS/Tracking.

**File liên quan:** `apps/core-api/src/gps-processor.ts`, `tracking-cache.ts`, `tracking-routes.ts` (chỉ đối chiếu trước khi nhóm phụ trách GPS/Tracking review); module trigger thông báo dự kiến; tests GPS integration liên quan.

**Thực hiện:**

1. Xác định nguồn vị trí đã được GPS Processing chấp nhận, tài xế được phân công, trạng thái `IN_TRANSIT` và `dropoff_geom` của vận đơn.
2. Thống nhất với nhóm GPS/Tracking về điểm gọi `enqueueNearDestination()` trong transaction sau khi cập nhật vị trí chuẩn. Kiểm tra cả các điểm cũ, đến sai thứ tự và gửi bù.
3. Thực hiện điều kiện khoảng cách **< 1000 m**, chống lặp theo mốc vận đơn bền vững; không dùng từng event GPS làm notification ID.
4. Kiểm thử 1,2 km (không gửi), 0,8 km (gửi một lần), 0,7 km (không gửi thêm), GPS out-of-order/redelivery và restart.

**Kiểm thử:** `TC-UC08-06`, integration test GPS → Notification dự kiến.

**Lệnh kiểm tra:** `npm run build`; `npx tsx --test test/notifications.integration.ts` sau khi test, Broker, Redis và PostGIS đã sẵn sàng.

**Giới hạn:** Không tự đọc queue `tracking.locations` như consumer broadcast thứ hai; không thay đổi xử lý GPS của nhóm phụ trách GPS/Tracking khi chưa có thống nhất.

**Hoàn thành khi:** Ngưỡng và dedupe hoạt động với GPS hợp lệ; có bằng chứng test và nhóm phụ trách GPS/Tracking xác nhận contract tích hợp.

### NT-T09 – Vận hành, bảo mật, quan sát và kiểm thử toàn luồng

**Yêu cầu:** `NT-REQ-14`, `NT-REQ-15`.

**Acceptance Criteria:** `NT-AC-16`, `NT-AC-17`.

**Phụ thuộc:** `NT-T06`, `NT-T07`, `NT-T08` và những contract cần thiết đã được thông qua.

**File liên quan:** `compose.yaml`, `apps/core-api/package.json`, Dockerfile/CI nếu cần; Worker và Mock Provider; `apps/core-api/test/notifications.integration.ts` (dự kiến).

**Thực hiện:**

1. Bổ sung lệnh build/run Worker, Compose service và cấu hình provider/retry có giá trị giả khi các module đã tồn tại; không ghi secret vào repository.
2. Ghi log có `eventId`/`shipmentId`, phase, số lần retry và kết quả; không log email, số điện thoại, token hoặc payload nhạy cảm; thiết kế cách quan sát backlog/retry/DLQ.
3. Chạy test với RabbitMQ/PostgreSQL/Mock Provider: provider 503, Broker down/restart, duplicate, consumer crash, DLQ, late-risk và near-destination.
4. Kiểm tra Core HTTP và Outbox Publisher không hồi quy; mô tả lệnh chạy thực tế, bằng chứng và rủi ro chưa giải quyết.

**Kiểm thử:** `TC-UC08-01`–`TC-UC08-06`, `TC-FT-03`, `TC-E2E-02`, `TC-INT-02` khi phù hợp.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
# Chỉ sau khi file integration test và dịch vụ thử nghiệm được chuẩn bị:
npx tsx --test test/notifications.integration.ts
```

**Giới hạn:** Không tự đưa provider production, thêm public endpoint hay chạy lệnh phá hủy volume/test dữ liệu thật. Không tuyên bố test PASS nếu chưa chạy.

**Hoàn thành khi:** Build, unit/integration/E2E liên quan có kết quả kiểm chứng, logging không rò rỉ PII/secret và hướng dẫn vận hành phản ánh đúng code.

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Test Cases chính |
|---|---|---|---|
| `NT-T01` | `NT-REQ-01`, `02`, `11` | `NT-AC-01`, `02`, `03`, `12` | `TC-UC08-01`, unit validation |
| `NT-T02` | `NT-REQ-03`, `04` | `NT-AC-02`, `04`, `05` | `TC-UC08-01`, `TC-E2E-02` |
| `NT-T03` | `NT-REQ-05`, `06` | `NT-AC-02`, `06`, `07` | `TC-UC08-01`, `02`; `TC-FT-03` |
| `NT-T04` | `NT-REQ-07`, `08` | `NT-AC-08`, `09`, `18` | `TC-UC08-05`, crash tests |
| `NT-T05` | `NT-REQ-08`, `09` | `NT-AC-10`, `18` | `TC-UC08-03`, timeout tests |
| `NT-T06` | `NT-REQ-10`, `11` | `NT-AC-11`, `12` | `TC-UC08-04`, invalid event tests |
| `NT-T07` | `NT-REQ-12` | `NT-AC-13`, `14` | Late-risk integration tests |
| `NT-T08` | `NT-REQ-13` | `NT-AC-15` | `TC-UC08-06` |
| `NT-T09` | `NT-REQ-14`, `15` | `NT-AC-16`, `17` | `TC-FT-03`, `TC-E2E-02` |

## 5. Điều kiện nghiệm thu feature

1. Các mốc UC08 theo FRD gửi đến Customer qua Mock Provider, xác thực đúng người nhận và policy; không gửi tự động vì queue nhận mọi `shipment.#`.
2. Provider lỗi không rollback Core; retry hữu hạn, DLQ và manual ACK an toàn, có cơ chế bền vững chống gửi trùng khi redelivery/restart.
3. Hai luồng bổ sung late-risk và dưới 1 km dùng contract được nhóm phê duyệt, không tự phát minh routing/event mới hoặc sửa GPS của nhóm phụ trách GPS/Tracking.
4. Có đủ test nghiệp vụ, lỗi, recovery, GPS, logging và bảo mật; kết quả được ghi theo lệnh thực chạy, không suy diễn đã PASS từ tài liệu.
5. Không thay đổi ngoài phạm vi các hợp đồng Core/API/Event/Database chưa được duyệt; tài liệu `requirements.md`, `design.md`, `tasks.md` phải được rà soát đồng bộ sau mọi quyết định tích hợp.

## D2.5b.4h.5 · F05

Áp dụng migration `006` trước khi chạy Core và Worker mới. Kiểm thử nâng cấp bảo toàn dữ liệu, chống trùng, provider lỗi, tổng chưa đọc vượt trang gần đây, đánh dấu đọc bền vững và phân quyền.

Kiểm thử mốc gần điểm giao đã commit được Worker nhận sau khi giao hàng, Mock Provider bỏ qua lần gửi và replay giữ thời điểm đã đọc. Khi nghiệm thu demo, ghi nhận số chưa đọc ban đầu hoặc dùng thao tác đánh dấu tất cả đã đọc.
