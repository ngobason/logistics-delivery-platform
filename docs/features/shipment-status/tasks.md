# Shipment Status – Implementation Tasks

## 1. Nguyên tắc thực hiện

Đọc `AGENTS.md`, `requirements.md` và `design.md` trước khi làm việc. Mỗi task dưới đây là **đơn vị kiểm chứng yêu cầu**, không mặc định là công việc chưa được triển khai. AI Coding Agent phải đối chiếu source, test và migration trên nhánh đang checkout; chỉ sửa phần chưa đáp ứng Acceptance Criteria. Không tự đổi hợp đồng HTTP, event, database, state machine, quyền hoặc kiến trúc.

Trước khi sửa code, báo cáo task ID được giao, điểm đã đáp ứng, phần còn thiếu, phạm vi file dự kiến sửa và phép kiểm thử sẽ chạy. Không tự gộp nhiều task, tạo PR, commit hay push khi chưa được yêu cầu.

## 2. Quan hệ phụ thuộc

```mermaid
flowchart TD
    T01[SS-TASK-01 Contract & Validation] --> T02[SS-TASK-02 Authentication & Authorization]
    T02 --> T03[SS-TASK-03 State Machine & Version Locking]
    T03 --> T04[SS-TASK-04 Terminal State & Driver Release]
    T03 --> T05[SS-TASK-05 Idempotency]
    T04 --> T06[SS-TASK-06 Audit & Transactional Outbox]
    T05 --> T06
    T06 --> T07[SS-TASK-07 Failure Handling & Recovery]
    T07 --> T08[SS-TASK-08 Integration & Regression Tests]
```

Các bước có thể được kiểm tra độc lập khi mã nguồn tương ứng đã tồn tại; sơ đồ chỉ biểu diễn phụ thuộc khi cần bổ sung hoặc sửa chức năng.

## 3. Danh sách task

### SS-TASK-01 – Đầu vào và hợp đồng HTTP

**Yêu cầu:** `SS-REQ-02`.

**Acceptance Criteria:** `SS-AC-07`.

**Phụ thuộc:** Không.

**File liên quan:** `apps/core-api/src/status.ts`; đối chiếu `docs/api/openapi.yaml` (không tự sửa).

**Thực hiện:**

1. Kiểm tra route `PATCH /api/v1/shipments/:shipmentId/status` và response `200 Shipment` theo hợp đồng.
2. Xác nhận `shipmentId` là UUID; body JSON strict chỉ gồm `newStatus`, `expectedVersion`, `reason`.
3. Kiểm tra `newStatus` chỉ có bốn giá trị được phép, `expectedVersion` nguyên không âm; `reason` được trim, tối đa 1000 ký tự và bắt buộc đối với `FAILED_DELIVERY`.
4. Kiểm tra `Idempotency-Key` được trim, độ dài `1..128`, không được vắng mặt.
5. Nếu thiếu test, bổ sung test cho UUID sai, body không hợp lệ/thừa trường, key rỗng/dài và failure reason rỗng; xác nhận không có DB mutation.

**Kiểm thử:** `TC-UC03-05`, validation tests bao phủ `SS-AC-07`.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
```

**Giới hạn thay đổi:** Không đổi đường dẫn API, schema dùng chung, enum trạng thái hoặc ý nghĩa trường request.

**Hoàn thành khi:** Mọi payload hợp lệ/sai kiểu trả đúng response; `400 INVALID_REQUEST` không tạo side effect; không có hồi quy build/test.

### SS-TASK-02 – Xác thực và phân quyền đối tượng

**Yêu cầu:** `SS-REQ-01`, `SS-REQ-11`.

**Acceptance Criteria:** `SS-AC-06`.

**Phụ thuộc:** `SS-TASK-01`.

**File liên quan:** `apps/core-api/src/status.ts`, `apps/core-api/src/db.ts` (đọc để đối chiếu).

**Thực hiện:**

1. Xác minh Bearer JWT bằng `JWT_SECRET`, thuật toán `HS256`; `sub` phải là UUID.
2. Đọc `users.role`, `is_active` trong DB, không lấy role từ body/token claim tự khai báo.
3. Chỉ cho phép `DRIVER` và `ADMIN`; đối với `DRIVER`, tra `drivers.user_id` và bảo đảm `drivers.id === shipments.driver_id`.
4. Xác nhận `ADMIN` vẫn phải tuân thủ trạng thái và version, không được bỏ qua Business Rules.
5. Bổ sung test cho assigned Driver, Driver khác, Admin, Customer, Dispatcher, user inactive và JWT thiếu/hết hạn.

**Kiểm thử:** `TC-UC03-03`; role/ownership tests bổ sung.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
```

**Giới hạn thay đổi:** Không thêm endpoint login, không mở quyền cho Dispatcher/Customer; không đổi cơ chế role toàn hệ thống ngoài task.

**Hoàn thành khi:** Yêu cầu không hợp lệ trả `401` hoặc `403` phù hợp và không ghi shipment, driver, history hay Outbox.

### SS-TASK-03 – State Machine, khóa và kiểm soát phiên bản

**Yêu cầu:** `SS-REQ-03`, `SS-REQ-04`, `SS-REQ-06`, `SS-REQ-10`.

**Acceptance Criteria:** `SS-AC-01`, `SS-AC-02`, `SS-AC-05`, `SS-AC-08`.

**Phụ thuộc:** `SS-TASK-01`, `SS-TASK-02`.

**File liên quan:** `apps/core-api/src/status.ts`; `database/migrations/001_initial_schema.sql` chỉ đối chiếu constraint.

**Thực hiện:**

1. Đối chiếu danh sách `allowedNextStatuses` với State Machine: `ASSIGNED → PICKED_UP → IN_TRANSIT → {DELIVERED | FAILED_DELIVERY}`.
2. Trong transaction, dùng `SELECT ... FOR UPDATE` trên shipment để serialise các lệnh cạnh tranh với key khác nhau.
3. Kiểm tra `current.version === expectedVersion` trước khi ghi; từ chối stale update bằng `409 VERSION_CONFLICT`.
4. Chặn nhảy bước, chuyển ngược và mọi lần cập nhật mới từ trạng thái terminal bằng `409 INVALID_TRANSITION`.
5. Khi thành công, tăng `version` đúng 1 và cập nhật `current_status`, `updated_at` nhất quán.
6. Kiểm thử hai request tranh chấp cùng version và các chuyển trạng thái sai thứ tự; kiểm tra DB không có commit thứ hai.

**Kiểm thử:** `TC-UC03-01`, `TC-UC03-02`, `TC-UC03-04`, concurrency test.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
```

**Giới hạn thay đổi:** Không thêm trạng thái, không sửa migration/constraint, không dùng khóa phân tán Redis thay thế row lock.

**Hoàn thành khi:** Chuyển đúng bước thành công, các bước sai trả `409`, version tăng mỗi commit một lần và cạnh tranh không sinh double-commit.

### SS-TASK-04 – Hoàn tất giao hàng và giải phóng tài xế

**Yêu cầu:** `SS-REQ-05`, `SS-REQ-06`, `SS-REQ-07`.

**Acceptance Criteria:** `SS-AC-03`, `SS-AC-04`, `SS-AC-12`.

**Phụ thuộc:** `SS-TASK-03`.

**File liên quan:** `apps/core-api/src/status.ts`, `database/migrations/001_initial_schema.sql` (chỉ đọc).

**Thực hiện:**

1. Khi `newStatus = DELIVERED`, đặt `delivered_at = CURRENT_TIMESTAMP`; các trạng thái khác phải giữ `delivered_at = NULL`.
2. Khi `newStatus = FAILED_DELIVERY`, chỉ cho phép từ `IN_TRANSIT` và bắt buộc có `reason` đã được trim, khác rỗng.
3. Với cả hai trạng thái kết thúc, cập nhật `drivers.availability_status = AVAILABLE` chỉ khi tài xế được gán đang `BUSY`.
4. Không đổi `OFFLINE` sang `AVAILABLE`; cũng không tạo trạng thái terminal mới hay thay đổi `lateRisk` như một trạng thái.
5. Kiểm thử nhánh thành công, thất bại, Driver `BUSY` và Driver `OFFLINE`; xác nhận `deliveredAt`, version, khả năng phân công tiếp của tài xế được giải phóng.

**Kiểm thử:** `TC-UC03-05`, `TC-UC03-06`, `TC-UC07-01`, `TC-UC07-02`; OFFLINE-preservation test.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
```

**Giới hạn thay đổi:** Không tự triển khai lại logic cảnh báo trễ/ETA và không thêm cột lý do giao thất bại vào `shipments`.

**Hoàn thành khi:** `DELIVERED` có timestamp đúng; `FAILED_DELIVERY` có reason trong event; quy tắc giải phóng chỉ tác động tới Driver `BUSY`.

### SS-TASK-05 – Idempotency và retry an toàn

**Yêu cầu:** `SS-REQ-09`, `SS-REQ-10`.

**Acceptance Criteria:** `SS-AC-09`, `SS-AC-10`.

**Phụ thuộc:** `SS-TASK-03`.

**File liên quan:** `apps/core-api/src/status.ts`; `database/migrations/001_initial_schema.sql` (đối chiếu `idempotency_key UNIQUE`).

**Thực hiện:**

1. Chuẩn hóa key và tính SHA-256 `requestHash` gồm `actorId`, `shipmentId`, `newStatus`, `expectedVersion`, `reason ?? null`.
2. Tuần tự hóa các request dùng cùng key với PostgreSQL transaction advisory lock.
3. Trước khi thực thi trạng thái mới, tìm sự kiện trong `shipment_events` theo `idempotency_key`.
4. Nếu key đã tồn tại với cùng shipment, event type và request hash, trả `200` với `readShipment()` hiện tại, không tạo event, Outbox hay tăng version.
5. Nếu key đã tồn tại nhưng payload/actor/shipment/event khác, trả `409 IDEMPOTENCY_CONFLICT`.
6. Kiểm thử retry đồng thời cùng key; retry khi shipment đã chuyển thêm bước; reuse key với payload khác và key trùng thao tác khác.

**Kiểm thử:** `TC-UC03-07`; same-key concurrency test.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
```

**Giới hạn thay đổi:** Không dùng in-memory Set, không tạo event ID mới khi replay, không thay đổi unique constraint hoặc giả định response retry là snapshot của lần trước.

**Hoàn thành khi:** Retry hợp lệ không có side effect lặp; xung đột key bị chặn; hành vi ổn định dưới cạnh tranh.

### SS-TASK-06 – Ghi Audit Event và Transactional Outbox

**Yêu cầu:** `SS-REQ-08`, `SS-REQ-12`; liên quan `SS-REQ-05`.

**Acceptance Criteria:** `SS-AC-04`, `SS-AC-13`.

**Phụ thuộc:** `SS-TASK-03`, `SS-TASK-04`, `SS-TASK-05`.

**File liên quan:** `apps/core-api/src/status.ts`, `apps/core-api/src/shipments.ts` (`readShipment()`), `apps/core-api/src/outbox-publisher.ts` (đọc); `docs/api/event-contract.md` (đối chiếu).

**Thực hiện:**

1. Trong cùng PostgreSQL transaction với thay đổi shipment/driver, ghi một `shipment_events` cho mỗi chuyển trạng thái thực sự commit.
2. Ghi `event_type = SHIPMENT_STATUS_CHANGED`, `from_status`, `to_status`, `idempotency_key`, `event_id`, `occurred_at`; trong `payload` lưu `requestHash`, `actorId`, `reason`.
3. Tạo Outbox Message cùng `eventId`, envelope `schemaVersion = 1`, `shipmentVersion = expectedVersion + 1`, `data.fromStatus`, `data.toStatus`, `data.actorId`, `data.reason` và routing `shipment.status.changed`.
4. Không thực hiện `publish` RabbitMQ trực tiếp trong request. Outbox Publisher xử lý bất đồng bộ sau commit.
5. Với `FAILED_DELIVERY`, bảo đảm reason có thể đọc lại từ `shipment_events.payload.reason`; đối chiếu `GET history` mà không thay đổi phạm vi của feature `delivery-history`.
6. Kiểm tra số lượng event/Outbox và các field sau một lần cập nhật thành công và sau retry cùng key.

**Kiểm thử:** `TC-UC03-01`, `TC-UC03-05`, `TC-UC03-07`, `TC-UC07-01`; event-contract test.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
```

**Giới hạn thay đổi:** Không đổi Event Envelope, exchange/routing key, publisher confirm hoặc chính sách retry/DLQ trong task này.

**Hoàn thành khi:** Shipment, Driver (nếu có), history và Outbox nhất quán theo commit; event/Outbox có cùng `eventId` và dữ liệu hợp đồng chính xác.

### SS-TASK-07 – Xử lý lỗi và tính nguyên tử

**Yêu cầu:** `SS-REQ-11`, `SS-REQ-12`.

**Acceptance Criteria:** `SS-AC-05` đến `SS-AC-11`, `SS-AC-13`.

**Phụ thuộc:** `SS-TASK-02` đến `SS-TASK-06`.

**File liên quan:** `apps/core-api/src/status.ts`, `apps/core-api/src/db.ts`; quan sát `apps/core-api/src/outbox-publisher.ts`.

**Thực hiện:**

1. Xác minh phân loại lỗi HTTP theo `INVALID_REQUEST`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `VERSION_CONFLICT`, `INVALID_TRANSITION`, `IDEMPOTENCY_CONFLICT`, `DATABASE_UNAVAILABLE`, `INTERNAL_ERROR`.
2. Bảo đảm những nhánh lỗi trong transaction đều rollback và nhả client về pool.
3. Kiểm tra lỗi kết nối DB (`503`) và lỗi truy vấn/insertion trước commit (`500`) không để lại thay đổi một phần.
4. Mô phỏng RabbitMQ tạm ngừng **sau khi trạng thái đã commit**; xác minh Outbox giữ message đến khi Publisher có thể gửi lại, không buộc rollback trạng thái.
5. Không trả stack trace/SQL/secret trong JSON error.

**Kiểm thử:** `TC-UC03-02` đến `TC-UC03-07`; rollback, unavailable DB, broker outage tests bổ sung.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
```

**Giới hạn thay đổi:** Không tạo DLQ hoặc chỉnh sửa chính sách retry của consumer/notification ngoài feature; không bỏ transaction để tránh lỗi.

**Hoàn thành khi:** Mọi lỗi không làm dữ liệu nghiệp vụ phân kỳ, trạng thái đã commit không mất khi Broker gián đoạn, mã lỗi và cleanup đúng.

### SS-TASK-08 – Bộ kiểm thử tích hợp và chống hồi quy

**Yêu cầu:** `SS-REQ-01` đến `SS-REQ-12`.

**Acceptance Criteria:** `SS-AC-01` đến `SS-AC-13`.

**Phụ thuộc:** `SS-TASK-01` đến `SS-TASK-07`.

**File liên quan:** `apps/core-api/test/status.integration.ts` (**file đề xuất tạo cho kiểm thử tích hợp**), `apps/core-api/package.json` (chỉ sửa test script nếu được duyệt), `apps/core-api/src/status.ts`, `database/migrations/001_initial_schema.sql` (đọc).

**Thực hiện:**

1. Chuẩn bị PostgreSQL test riêng với migration, fixture cho `users`, `drivers`, `shipments` và JWT ký từ secret giả; không ghi vào DB thực tế.
2. Viết các request kiểm thử API theo `TC-UC03-01` đến `TC-UC03-07`, `TC-UC07-01` và `TC-UC07-02`; kiểm tra cả response, shipment, driver, history, Outbox.
3. Thêm ma trận kiểm thử các role, body sai, version cũ, các lệnh đồng thời, replay key và reuse key khác payload.
4. Thêm kiểm thử Driver `OFFLINE`, transaction rollback và Outbox khi RabbitMQ ngừng; giữ các case có thể chạy lặp lại và độc lập.
5. Chạy build, test có sẵn và suite tích hợp trong môi trường cho phép; ghi nhận chính xác lệnh và kết quả, không suy diễn PASS từ việc đọc code.
6. Kiểm tra không thay đổi API/Event/Schema ngoài phạm vi; tổng hợp mapping AC và test assertion cho người review.

**Kiểm thử:** Toàn bộ `SS-AC-*`, `TC-UC03-*`, `TC-UC07-01`, `TC-UC07-02`, cùng các trường hợp bổ sung ở trên.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm ci
npm run build
npm test
# Khi đã có file test và PostgreSQL test được chuẩn bị:
npx tsx --test test/status.integration.ts
```

**Giới hạn thay đổi:** Không dùng production DB, không `docker compose down -v`, không thay đổi contract cho hợp test; không đánh dấu kiểm thử hoàn thành nếu chưa chạy.

**Hoàn thành khi:** Mỗi `SS-AC` có assertion hoặc bằng chứng kiểm thử cụ thể; integration suite kiểm tra trạng thái DB và Outbox, build/test chạy đúng môi trường, không gây hồi quy.

## 4. Ma trận truy vết

| Task | Requirements | Acceptance Criteria | Test ID chính |
|---|---|---|---|
| `SS-TASK-01` | `SS-REQ-02` | `SS-AC-07` | `TC-UC03-05` + validation |
| `SS-TASK-02` | `SS-REQ-01`, `SS-REQ-11` | `SS-AC-06` | `TC-UC03-03` + role matrix |
| `SS-TASK-03` | `SS-REQ-03`, `SS-REQ-04`, `SS-REQ-06`, `SS-REQ-10` | `SS-AC-01`, `SS-AC-02`, `SS-AC-05`, `SS-AC-08` | `TC-UC03-01`, `TC-UC03-02`, `TC-UC03-04` |
| `SS-TASK-04` | `SS-REQ-05`, `SS-REQ-06`, `SS-REQ-07` | `SS-AC-03`, `SS-AC-04`, `SS-AC-12` | `TC-UC03-05`, `TC-UC03-06`, `TC-UC07-01`, `TC-UC07-02` |
| `SS-TASK-05` | `SS-REQ-09`, `SS-REQ-10` | `SS-AC-09`, `SS-AC-10` | `TC-UC03-07` |
| `SS-TASK-06` | `SS-REQ-08`, `SS-REQ-12` | `SS-AC-04`, `SS-AC-13` | `TC-UC03-01`, `TC-UC03-05`, `TC-UC03-07`, `TC-UC07-01` |
| `SS-TASK-07` | `SS-REQ-11`, `SS-REQ-12` | `SS-AC-05` đến `SS-AC-11`, `SS-AC-13` | `TC-UC03-02` đến `TC-UC03-07` + resilience |
| `SS-TASK-08` | `SS-REQ-01` đến `SS-REQ-12` | `SS-AC-01` đến `SS-AC-13` | `TC-UC03-01` đến `TC-UC03-07`, `TC-UC07-01`, `TC-UC07-02` + integration |

## 5. Điều kiện nghiệm thu feature

- Mọi `SS-AC-01` đến `SS-AC-13` đều có bằng chứng kiểm thử và có thể truy ngược về requirement, task, test.
- Transaction cập nhật shipment, giải phóng tài xế, lịch sử và Outbox là nguyên tử; concurrency/idempotency không tạo side effect lặp.
- Các test phân quyền, trạng thái, version, giao thất bại, rollback, offline Driver và lỗi hạ tầng trả kết quả đúng.
- Không có thay đổi không được duyệt đối với OpenAPI, Event Contract, migration và kiến trúc; không gây hồi quy chức năng Shipment Management hoặc Dispatch.
- AI báo cáo **lệnh thực sự chạy**, kết quả, file đã đổi, các sai khác/giới hạn còn lại để người dùng quyết định bước kế tiếp.
