# Delivery Exceptions – Công việc triển khai và kiểm thử (UC07)

## 1. Nguyên tắc triển khai

Trước khi nhận một task, AI Coding Agent phải đọc `AGENTS.md`, `requirements.md`, `design.md`, `docs/requirements/FRD-Logistics-Delivery-Platform.md`, `docs/api/openapi.yaml`, `docs/api/event-contract.md` và **code/test trên nhánh hiện hành**. Chỉ sửa phần thiếu hoặc sai đã được xác định; không viết lại code đang đáp ứng đặc tả. Nếu chỉ được yêu cầu audit, không thay đổi file.

- Failed Delivery dùng **Status API của UC03**, không tạo route UC07 mới. Khóa idempotency, `expectedVersion`, transaction, sự kiện và quyền được bảo toàn.
- Hàm `evaluateLateDelivery` là phép đánh giá độc lập; không mặc định tính toán tự động đồng bộ với `shipments.late_risk`, không tạo `isOverdue` trong API response và không phát cảnh báo sự kiện mới nếu chưa duyệt contract.
- Bộ test nghiệp vụ hiện có cho late assessment là `apps/core-api/test/late-delivery.test.ts`. Các file `test/delivery-exceptions.integration.ts` / test tích hợp khác nêu bên dưới là **file dự kiến**, không được gọi là test đã chạy hoặc đã PASS.
- Trước khi chạy test có ghi, chuẩn bị PostgreSQL test riêng với dữ liệu giả; không dùng database thật và không dùng `docker compose down -v`/`git reset --hard`.
- Không sửa `docs/api/openapi.yaml`, `docs/api/event-contract.md`, migration hoặc hợp đồng dùng chung nếu chưa được nhóm chấp thuận. Không tự commit/push/merge.

## 2. Quan hệ phụ thuộc

```mermaid
flowchart TD
    T1[DE-TASK-01 Input và contract] --> T2[DE-TASK-02 JWT và phân quyền]
    T2 --> T3[DE-TASK-03 State/version]
    T3 --> T4[DE-TASK-04 Idempotency]
    T4 --> T5[DE-TASK-05 Transaction/Outbox/Driver]
    T5 --> T6[DE-TASK-06 Lịch sử và Dispatcher]
    T1 --> T7[DE-TASK-07 Đánh giá trễ]
    T6 --> T8[DE-TASK-08 Tích hợp và nghiệm thu]
    T7 --> T8
    T8 --> T9[DE-TASK-09 Truy vết và review]
```

## 3. Danh sách task

### DE-TASK-01 – Hợp đồng PATCH status và validation giao thất bại

**Yêu cầu:** `DE-REQ-02`, `DE-REQ-03`, `DE-REQ-14`.

**Acceptance Criteria:** `DE-AC-02`, `DE-AC-03`.

**Phụ thuộc:** Không.

**File liên quan:** `apps/core-api/src/status.ts`; `docs/api/openapi.yaml`, `docs/api/API-Documentation.md` (chỉ đối chiếu); `apps/core-api/test/delivery-exceptions.integration.ts` (dự kiến).

**Thực hiện:**

1. Kiểm tra route `PATCH /api/v1/shipments/:shipmentId/status` đã được đăng ký một lần, không tạo route báo thất bại riêng.
2. Đối chiếu UUID path, Zod strict body, `newStatus='FAILED_DELIVERY'`, integer `expectedVersion ≥ 0`, `Idempotency-Key` không rỗng/tối đa 128 và `reason` trim 1–1000 ký tự.
3. Kiểm tra payload `reason` thiếu/rỗng/quá dài và status request không hợp lệ bị trả `400 INVALID_REQUEST` trước khi ghi sự kiện.
4. Kiểm tra `FAILED_DELIVERY` từ trạng thái khác `IN_TRANSIT` bị từ chối `409 INVALID_TRANSITION` sau bước kiểm tra quyền và version hợp lệ.
5. Tạo test HTTP cho các điều kiện trên khi chưa có; không tự sửa schema request/response đã công bố.

**Kiểm thử:** `TC-UC07-02`, `DE-TC-REASON-01`.

**Lệnh kiểm tra (tại `apps/core-api`):** `npm run build`; `npm test`; chỉ khi test integration mới được tạo và có DB test: `npx tsx --test test/delivery-exceptions.integration.ts`.

**Giới hạn:** Không đổi validation của các trạng thái khác hoặc thêm API mới.

**Hoàn thành khi:** Request hợp lệ/không hợp lệ trả đúng HTTP và mã lỗi, không sinh event thất bại từ request bị từ chối.

### DE-TASK-02 – JWT, vai trò và quyền tài xế được phân công

**Yêu cầu:** `DE-REQ-01`, `DE-REQ-12`, `DE-REQ-14`.

**Acceptance Criteria:** `DE-AC-04`, `DE-AC-17`.

**Phụ thuộc:** `DE-TASK-01`.

**File liên quan:** `apps/core-api/src/status.ts`; `apps/core-api/src/shipments-read.ts` và `shipments-history.ts` (chỉ đối chiếu quyền đọc); `apps/core-api/test/delivery-exceptions.integration.ts` (dự kiến).

**Thực hiện:**

1. Xác minh JWT `HS256`, claim `sub` UUID và role của user đang hoạt động lấy từ bảng `users`.
2. Kiểm tra Driver chỉ PATCH được shipment mà `drivers.user_id` tương ứng với `shipments.driver_id`; Admin có quyền theo API.
3. Kiểm tra Customer/Dispatcher không thể PATCH status, tài khoản inactive và JWT thiếu/sai bị từ chối.
4. Tạo tình huống Driver A và Driver B, Shipment S1 gán cho A; kiểm tra không lộ/không sửa dữ liệu khi B gọi PATCH.
5. Đối chiếu quyền đọc của Dispatcher với UC06/Shipment Reader; không gán thêm quyền PATCH cho Dispatcher.

**Kiểm thử:** `DE-TC-AUTH-01`, `DE-TC-DISPATCHER-01`.

**Lệnh kiểm tra:** `npm run build`, `npm test`; chạy integration test riêng chỉ sau khi chuẩn bị.

**Giới hạn:** Không thay đổi role matrix, JWT secret model hoặc object-level authorization của module khác.

**Hoàn thành khi:** Chỉ actor được phép có thể ghi giao thất bại; Dispatcher đọc được thông tin theo quyền nhưng không cập nhật status.

### DE-TASK-03 – State Machine và kiểm soát phiên bản

**Yêu cầu:** `DE-REQ-02`, `DE-REQ-05`, `DE-REQ-14`.

**Acceptance Criteria:** `DE-AC-01`, `DE-AC-03`, `DE-AC-05`.

**Phụ thuộc:** `DE-TASK-02`.

**File liên quan:** `apps/core-api/src/status.ts`; `apps/core-api/src/shipments.ts`; `database/migrations/001_initial_schema.sql` (chỉ đọc); integration test dự kiến.

**Thực hiện:**

1. Đối chiếu `allowedNextStatuses`: chỉ `IN_TRANSIT → FAILED_DELIVERY`; trạng thái terminal không có cạnh ra.
2. Xác nhận `SELECT ... FOR UPDATE` trước khi thay đổi shipment; so `expectedVersion` với phiên bản lưu trữ.
3. Kiểm tra version sai trả `409 VERSION_CONFLICT`, trạng thái không hợp lệ trả `409 INVALID_TRANSITION`, không thay đổi version hay event.
4. Dùng hai request đồng thời với `expectedVersion` giống nhau nhưng key khác nhau; chỉ một request được commit, request còn lại không được ghi thành công lần nữa.
5. Kiểm tra `delivered_at` của `FAILED_DELIVERY` là `NULL`, version tăng một lần trên lệnh mới hợp lệ.

**Kiểm thử:** `TC-UC07-01`, `TC-UC07-02`, `DE-TC-VERSION-01`, `DE-TC-CONCURRENT-01`.

**Lệnh kiểm tra:** `npm run build`; integration test riêng trên PostgreSQL test sau khi chuẩn bị.

**Giới hạn:** Không thêm enum `LATE_RISK`, không đổi State Machine và ràng buộc migration.

**Hoàn thành khi:** Lệnh hợp lệ cập nhật đúng một lần, các lệnh sai phiên bản/trạng thái không ghi dữ liệu.

### DE-TASK-04 – Idempotency của lệnh giao thất bại

**Yêu cầu:** `DE-REQ-04`, `DE-REQ-06`, `DE-REQ-14`.

**Acceptance Criteria:** `DE-AC-06`, `DE-AC-07`.

**Phụ thuộc:** `DE-TASK-03`.

**File liên quan:** `apps/core-api/src/status.ts`; `database/migrations/001_initial_schema.sql` (chỉ đọc); integration test dự kiến.

**Thực hiện:**

1. Đối chiếu tạo SHA-256 request hash từ actor/ship/status/version/reason và khóa advisory transaction theo `Idempotency-Key`.
2. Gửi lại cùng key/cùng payload sau lần thành công; kiểm tra response, trạng thái, số lượng `shipment_events` và `outbox_messages` không tăng.
3. Gửi key cũ với reason hoặc payload khác; xác minh `409 IDEMPOTENCY_CONFLICT`.
4. Gửi đồng thời cùng key; kiểm tra tuần tự hóa và không nhân đôi sự kiện.
5. Kiểm tra không bỏ qua quyền xác thực/user hoạt động khi lệnh được gửi lại.

**Kiểm thử:** `DE-TC-IDEMP-01`, `DE-TC-IDEMP-02`, `DE-TC-CONCURRENT-01`.

**Lệnh kiểm tra:** `npm run build`; integration test DB thử nghiệm khi có file và fixtures.

**Giới hạn:** Không thay đổi nghĩa `Idempotency-Key` hay cấu trúc event payload/DB cho tiện kiểm thử.

**Hoàn thành khi:** Không có thao tác ghi lặp hoặc chấp nhận lại key khác nội dung.

### DE-TASK-05 – Transaction, lịch sử, Outbox và giải phóng tài xế

**Yêu cầu:** `DE-REQ-06`, `DE-REQ-07`, `DE-REQ-14`.

**Acceptance Criteria:** `DE-AC-08`, `DE-AC-09`, `DE-AC-18`.

**Phụ thuộc:** `DE-TASK-04`.

**File liên quan:** `apps/core-api/src/status.ts`, `outbox-publisher.ts`; `database/migrations/001_initial_schema.sql` (chỉ đọc); integration test dự kiến.

**Thực hiện:**

1. Đối chiếu `BEGIN → UPDATE shipments → UPDATE drivers (chỉ BUSY) → INSERT shipment_events → INSERT outbox_messages → COMMIT`.
2. Tạo dữ liệu S1/Driver BUSY và S2/Driver OFFLINE; với mỗi trường hợp, cập nhật giao thất bại hợp lệ và xác minh availability.
3. Kiểm tra event `SHIPMENT_STATUS_CHANGED`, `routing_key='shipment.status.changed'`, `data.fromStatus/toStatus/actorId/reason`, `schemaVersion=1`, shipmentVersion đúng.
4. Tạo lỗi có kiểm soát trước Outbox INSERT/COMMIT trong DB test; so dữ liệu trước/sau để bảo đảm rollback cả trạng thái, lịch sử, Outbox, availability.
5. Giả lập RabbitMQ/notification tạm lỗi sau commit; bảo đảm giao thất bại vẫn được ghi ở DB và Outbox còn khả năng được publish lại.
6. Kiểm tra return code và client.release() cho lỗi DB/cấu hình.

**Kiểm thử:** `TC-UC07-01`, `DE-TC-DRIVER-01`, `DE-TC-TXN-01`, `DE-TC-ERROR-01`, `TC-INT-01`, `TC-INT-02`.

**Lệnh kiểm tra:** `npm run build`, `npm test`; integration test DB/Broker riêng nếu đã triển khai và có môi trường thử nghiệm.

**Giới hạn:** Không sửa routing key, Outbox confirm/retry policy hay worker của UC08 khi task chỉ kiểm tra transaction status.

**Hoàn thành khi:** Trạng thái, lịch sử, Outbox và availability nhất quán nguyên tử; lỗi phụ thuộc hậu commit không rollback nghiệp vụ.

### DE-TASK-06 – Lịch sử giao thất bại và quyền đọc của Dispatcher

**Yêu cầu:** `DE-REQ-08`, `DE-REQ-12`, `DE-REQ-01`.

**Acceptance Criteria:** `DE-AC-10`, `DE-AC-17`.

**Phụ thuộc:** `DE-TASK-05`.

**File liên quan:** `apps/core-api/src/shipments-history.ts`, `shipments-read.ts`, `shipments-list.ts` (chỉ đối chiếu); `apps/core-api/src/status.ts`; `apps/core-api/test/delivery-history.integration.ts` hoặc `delivery-exceptions.integration.ts` (dự kiến).

**Thực hiện:**

1. Dùng lệnh thất bại hợp lệ tạo event có `reason`, sau đó gọi `/api/v1/shipments/{shipmentId}/history` bằng Dispatcher/Admin/Customer sở hữu/Driver được gán.
2. Xác minh response chỉ hiển thị `reason` của event `SHIPMENT_STATUS_CHANGED` chuyển sang `FAILED_DELIVERY`, không trả `payload.requestHash` và thông tin nội bộ.
3. Kiểm tra người không có quyền không đọc được lịch sử của shipment khác.
4. Đối chiếu khả năng xem `currentStatus`, `lateRisk`, `estimatedDeliveryAt`, `promisedDeliveryAt` qua API Shipment đã duyệt; **không** giả định `isOverdue` tồn tại trong response.
5. Bảo đảm dùng các route đọc hiện có, không thêm endpoint ngoại lệ riêng nếu chưa có hợp đồng.

**Kiểm thử:** `TC-UC06-03`, `DE-TC-HISTORY-01`, `DE-TC-DISPATCHER-01`.

**Lệnh kiểm tra:** `npm run build`; integration test HTTP với PostgreSQL test riêng.

**Giới hạn:** Không thay đổi contract History hoặc nới quyền Driver/Dispatcher; không đưa nội dung nội bộ vào JSON response.

**Hoàn thành khi:** Lý do giao thất bại được cung cấp đúng theo quyền và dữ liệu nguồn, không lộ thông tin của shipment khác.

### DE-TASK-07 – Quy tắc đánh giá nguy cơ và quá hạn

**Yêu cầu:** `DE-REQ-09`, `DE-REQ-10`, `DE-REQ-11`, `DE-REQ-13`.

**Acceptance Criteria:** `DE-AC-11`, `DE-AC-12`, `DE-AC-13`, `DE-AC-14`, `DE-AC-15`, `DE-AC-16`.

**Phụ thuộc:** `DE-TASK-01` (xác định ranh giới hợp đồng; không phụ thuộc lệnh cập nhật thất bại).

**File liên quan:** `apps/core-api/src/late-delivery.ts`; `apps/core-api/test/late-delivery.test.ts` (kiểm thử unit của logic giao trễ); `apps/core-api/src/shipments.ts` (đối chiếu).

**Thực hiện:**

1. Đối chiếu trường hợp chưa kết thúc, ETA muộn hơn promised: `lateRisk=true`; thời điểm chưa quá hạn: `isOverdue=false`.
2. Kiểm tra `now > promisedDeliveryAt` nhưng ETA không vượt hạn hoặc null: `isOverdue=true`, `lateRisk=false`.
3. Kiểm tra ranh giới `now == promisedDeliveryAt`, `estimatedDeliveryAt == promisedDeliveryAt`: không coi là trễ.
4. Kiểm tra terminal `DELIVERED`, `FAILED_DELIVERY`, thiếu `promisedDeliveryAt` và thiếu ETA.
5. Bổ sung unit tests cho các kết hợp còn thiếu; không thay đổi trạng thái hoặc ghi DB từ hàm thuần.
6. Kiểm tra `LATE_RISK` không thuộc tập trạng thái và không tự phát event cảnh báo trễ.

**Kiểm thử:** `TC-UC07-03`, `TC-UC07-04`, `TC-UC07-05`, `DE-TC-MISSING-01`, `DE-TC-STATE-01`.

**Lệnh kiểm tra (tại `apps/core-api`):**

```powershell
npm run build
npm test
npx tsx --test test/late-delivery.test.ts
```

**Giới hạn:** Không tự đưa công thức ML, phụ thuộc GPS trực tiếp, trường API mới hoặc persistence cho `isOverdue` vào hàm thuần.

**Hoàn thành khi:** Mọi tổ hợp trường hợp thông thường/biên cho kết quả chính xác, độc lập, không phát sinh side effect.

### DE-TASK-08 – Kiểm chứng tích hợp với ETA, Dispatcher và UC08

**Yêu cầu:** `DE-REQ-09`, `DE-REQ-10`, `DE-REQ-12`, `DE-REQ-13`.

**Acceptance Criteria:** `DE-AC-11`, `DE-AC-12`, `DE-AC-16`, `DE-AC-17`.

**Phụ thuộc:** `DE-TASK-06`, `DE-TASK-07`.

**File liên quan:** `apps/core-api/src/late-delivery.ts`, `shipments.ts`, `shipments-read.ts`, `shipments-list.ts` (đối chiếu); feature `eta-estimation`, `notifications`; `docs/api/openapi.yaml`, `docs/api/event-contract.md`, `docs/database/schema.dbml` (chỉ đọc).

**Thực hiện:**

1. Xác định nguồn ETA hợp lệ và điểm sử dụng `evaluateLateDelivery` theo thiết kế tổng thể, không suy diễn là đã có luồng background job/HTTP endpoint.
2. Đối chiếu `Shipment` contract với `shipments.late_risk` và kết quả thuần; ghi nhận rõ nếu dữ liệu phản hồi hiện chưa được cập nhật từ đánh giá mới.
3. Kiểm tra quyền của Dispatcher khi đọc trạng thái/lịch sử và cách cung cấp kết quả đánh giá qua **giao diện đã phê duyệt**; nếu thiếu contract, chỉ lập đề xuất thay đổi với phạm vi/tác động/test, chưa tự sửa.
4. Đối chiếu UC08 với `SHIPMENT_STATUS_CHANGED` đã có; nếu muốn thông báo `lateRisk/isOverdue`, cần quyết định rõ trigger, schema, người nhận, chống gửi lặp và test trước khi triển khai.
5. Kiểm tra mất GPS/RabbitMQ/notification không tự chuyển `FAILED_DELIVERY` và không làm giảm tính nhất quán vận đơn.

**Kiểm thử:** `DE-TC-DISPATCHER-01`, `DE-TC-STATE-01`, `TC-UC07-03`, `TC-UC07-04`; các test tích hợp ETA/Notification chỉ thực hiện sau khi giao diện đã được phê duyệt và test được tạo.

**Lệnh kiểm tra:** `npm run build`, `npm test`; chạy test tích hợp mục tiêu theo file thật hiện có, không dùng lệnh giả định.

**Giới hạn:** Không tự thêm HTTP path, response field `isOverdue`, event `LATE_RISK`, routing key hoặc DB column; phối hợp với nhóm phụ trách GPS/Tracking nếu tích hợp ETA dựa GPS.

**Hoàn thành khi:** Ranh giới tích hợp và quyền được kiểm chứng; mọi yêu cầu thay đổi contract được đề xuất và thống nhất trước khi sửa.

### DE-TASK-09 – Tổng hợp truy vết và nghiệm thu UC07

**Yêu cầu:** `DE-REQ-01`–`DE-REQ-14`.

**Acceptance Criteria:** `DE-AC-01`–`DE-AC-18`.

**Phụ thuộc:** `DE-TASK-05`, `DE-TASK-06`, `DE-TASK-07`, `DE-TASK-08`.

**File liên quan:** `docs/features/delivery-exceptions/{requirements,design,tasks}.md`; FRD, API Documentation, Event Contract, Test Cases; source/test UC03, UC06, UC07, UC08 và ETA (chỉ đọc khi review).

**Thực hiện:**

1. Kiểm tra mọi `FR-UC07-01`–`06` và `AC-UC07-01`–`06` có liên kết với DE-REQ, DE-AC, task và test; kiểm tra mã có duy nhất.
2. Đối chiếu lệnh giao thất bại với contract Status API và event, quyền actor, transaction, idempotency, trạng thái kết thúc và reason lịch sử.
3. Đối chiếu `lateRisk/isOverdue` với hàm thuần và các trường dữ liệu có thật; nêu riêng các khác biệt giữa logic thuần và phần tích hợp tự động.
4. Chạy build/unit tests phù hợp; chạy các integration tests chỉ khi đã có file, DB test và phụ thuộc cần thiết; ghi nhận PASS/FAIL/chưa chạy trung thực trong báo cáo nghiệm thu **ngoài ba file spec**.
5. Tổ chức review các giao diện tích hợp liên quan GPS/ETA/Notifications theo quy trình nhóm, không tự commit/push hoặc đổi contract.

**Kiểm thử:** `TC-UC07-01`–`TC-UC07-05`, `TC-UC06-03`, `TC-INT-01`, `DE-TC-*` được liệt kê trong ma trận.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
# Khi đã có file integration và DB test:
# npx tsx --test test/delivery-exceptions.integration.ts
```

**Giới hạn:** Không thay báo cáo nghiệm thu bằng nội dung tiến độ trong spec; không tự merge/phát hành/thay đổi hợp đồng.

**Hoàn thành khi:** Các test theo AC được thực thi và đánh giá theo môi trường thực; các thay đổi được giới hạn theo task, mọi sai lệch hợp đồng đã có quyết định xử lý.

## 4. Ma trận truy vết

| Task | Requirements | Acceptance Criteria | Test ID |
|---|---|---|---|
| `DE-TASK-01` | `DE-REQ-02`, `03`, `14` | `DE-AC-02`, `03` | `TC-UC07-02`, `DE-TC-REASON-01` |
| `DE-TASK-02` | `DE-REQ-01`, `12`, `14` | `DE-AC-04`, `17` | `DE-TC-AUTH-01`, `DE-TC-DISPATCHER-01` |
| `DE-TASK-03` | `DE-REQ-02`, `05`, `14` | `DE-AC-01`, `03`, `05` | `TC-UC07-01`, `02`, `DE-TC-VERSION-01` |
| `DE-TASK-04` | `DE-REQ-04`, `06`, `14` | `DE-AC-06`, `07` | `DE-TC-IDEMP-01`, `02` |
| `DE-TASK-05` | `DE-REQ-06`, `07`, `14` | `DE-AC-08`, `09`, `18` | `TC-INT-01`, `DE-TC-TXN-01`, `DE-TC-ERROR-01` |
| `DE-TASK-06` | `DE-REQ-01`, `08`, `12` | `DE-AC-10`, `17` | `TC-UC06-03`, `DE-TC-HISTORY-01` |
| `DE-TASK-07` | `DE-REQ-09`, `10`, `11`, `13` | `DE-AC-11`, `12`, `13`, `14`, `15`, `16` | `TC-UC07-03`–`05`, `DE-TC-MISSING-01` |
| `DE-TASK-08` | `DE-REQ-09`, `10`, `12`, `13` | `DE-AC-11`, `12`, `16`, `17` | `DE-TC-DISPATCHER-01`, `DE-TC-STATE-01` |
| `DE-TASK-09` | `DE-REQ-01`–`14` | `DE-AC-01`–`18` | `TC-UC07-01`–`05`, `DE-TC-*` |

`TC-UC07-01`–`TC-UC07-05` là các test case đã được đặc tả tại `docs/testing/Test-Cases.md`. Các mã `DE-TC-*` là kịch bản kiểm thử chi tiết đề xuất cho feature, không đồng nghĩa đã có file test tự động hoặc đã PASS.

## 5. Điều kiện nghiệm thu feature

1. `FAILED_DELIVERY` chỉ từ `IN_TRANSIT`, có reason hợp lệ, actor hợp lệ, version đúng; không tái thực thi do retry request.
2. Cập nhật trạng thái, lịch sử, Outbox và availability nguyên tử; lý do có thể truy vết qua UC06, không lộ cho đối tượng không có quyền.
3. `lateRisk` và `isOverdue` có kết quả độc lập, chính xác ở ranh giới thời gian, null và trạng thái kết thúc.
4. Không bổ sung trạng thái, endpoint, event/routing key, database hoặc quyền mới khi chưa có quyết định tích hợp.
5. Tất cả test liên quan có kết quả thực tế được ghi nhận; test dự kiến/chưa chạy không được báo PASS.
