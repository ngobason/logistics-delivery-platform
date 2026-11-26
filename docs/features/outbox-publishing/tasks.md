# Outbox Publishing – Implementation Tasks

## 1. Nguyên tắc thực hiện

Trước khi thực hiện task, đọc `AGENTS.md`, `requirements.md`, `design.md`, `docs/api/event-contract.md`, migration và source/test tại **nhánh đang làm việc**. Xác nhận chính xác phần đã có, phần chưa được test và lỗi cụ thể; chỉ thay đổi phần có căn cứ. Danh sách task là đặc tả công việc có thể giao cho Codex, không phải lệnh viết lại toàn bộ Outbox Publisher hoặc báo cáo tiến độ.

Không tự sửa Event Contract, topology, API, migration, schema, transaction và quy tắc retry khi chưa có quyết định. Đặc biệt không dùng test giả lập làm bằng chứng rằng cơ chế đa tiến trình/broker thật đã PASS; không thay đổi pipeline GPS hay Notification Worker trong task của Outbox Publisher.

## 2. Phụ thuộc giữa các task

- `OP-TASK-01`: Kiểm tra producer + Transactional Outbox; độc lập, cung cấp dữ liệu nguồn cho integration test.
- `OP-TASK-02`: DB selection, row lock và batch; dựa trên bảng và bản ghi của `OP-TASK-01`.
- `OP-TASK-03`: Contract/event envelope và RabbitMQ topology; phụ thuộc `OP-TASK-01` để có event mẫu.
- `OP-TASK-04`: Publisher Confirm và chuyển `PUBLISHED`; phụ thuộc `OP-TASK-02`, `OP-TASK-03`.
- `OP-TASK-05`: Lỗi envelope, backoff, giới hạn retry; phụ thuộc `OP-TASK-04`.
- `OP-TASK-06`: Redelivery, reconnect và xử lý multi-instance; phụ thuộc `OP-TASK-02`, `OP-TASK-04`, `OP-TASK-05`.
- `OP-TASK-07`: Cấu hình và ranh giới deployment/consumer; phụ thuộc `OP-TASK-03`, `OP-TASK-06`.
- `OP-TASK-08`: Kiểm chứng tích hợp/hồi quy; phụ thuộc `OP-TASK-01`–`OP-TASK-07`.

## 3. Danh sách task

### OP-TASK-01 – Ghi event và Outbox nguyên tử từ nghiệp vụ nguồn

**Yêu cầu:** `OP-REQ-01`.

**Acceptance Criteria:** `OP-AC-01`, `OP-AC-02`.

**Phụ thuộc:** Không.

**File liên quan:** `apps/core-api/src/shipments.ts`, `apps/core-api/src/dispatch.ts`, `apps/core-api/src/status.ts`; `database/migrations/001_initial_schema.sql` (chỉ đọc); `apps/core-api/test/outbox-transaction.integration.ts` (dự kiến nếu chưa có).

**Thực hiện:**
1. Đối chiếu ba luồng nghiệp vụ với `BEGIN/COMMIT/ROLLBACK`, `shipment_events` và `outbox_messages`; xác nhận `eventId`, event type, routing key, shipment version và idempotency liên quan.
2. Dùng database test riêng, kiểm tra thao tác thành công tạo đúng các bản ghi; gây lỗi tại bước ghi history/Outbox để xác nhận rollback toàn bộ.
3. Chỉ sửa lỗi được xác nhận; không viết lại thao tác nghiệp vụ đã hoạt động và không thay đổi State Machine.

**Kiểm thử:** `TC-INT-01`; `TC-UC01-06`, `TC-UC02-01`, `TC-UC03-01` khi đối chiếu nghiệp vụ nguồn.

**Lệnh kiểm tra** (trong `apps/core-api`):

```powershell
npm run build
npm test
# Khi đã bổ sung test và chuẩn bị DB test:
npx tsx --test test/outbox-transaction.integration.ts
```

**Giới hạn thay đổi:** Không sửa migration, `Idempotency-Key`, API request/response hoặc `expectedVersion` mà chưa được chấp thuận.

**Hoàn thành khi:** Commit có đúng bản ghi nghiệp vụ + history + Outbox; rollback không để dữ liệu nửa chừng; có bằng chứng DB/test.

### OP-TASK-02 – Chọn bản ghi đủ điều kiện và khóa đồng thời

**Yêu cầu:** `OP-REQ-02`, `OP-REQ-03`.

**Acceptance Criteria:** `OP-AC-03`, `OP-AC-04`.

**Phụ thuộc:** `OP-TASK-01`.

**File liên quan:** `apps/core-api/src/outbox-publisher.ts` (`publishBatch`), `apps/core-api/test/outbox-publisher.test.ts`; `test/outbox-publisher.integration.ts` (dự kiến nếu cần); migration (chỉ đọc).

**Thực hiện:**
1. Kiểm tra query lọc `PENDING` và `next_attempt_at`, thứ tự `(created_at, id)`, `LIMIT 1`, `FOR UPDATE SKIP LOCKED`, giới hạn `batchSize`.
2. Thêm/điều chỉnh test để loại bản ghi `FAILED`, `PUBLISHED`, chưa đến hạn, xác nhận không vượt batch và client được release trong mọi nhánh.
3. Kiểm tra hai instance trên PostgreSQL test thật, giữ transaction/row lock để chứng minh không claim cùng row trong cùng thời điểm. Phân biệt locking với at-least-once redelivery sau sự cố.

**Kiểm thử:** `TC-INT-04`; ca filter/batch bổ sung; `TC-INT-03` cho bản ghi đủ điều kiện.

**Lệnh kiểm tra:** `npm run build`, `npm test`; chạy `npx tsx --test test/outbox-publisher.integration.ts` **chỉ sau khi** file test được tạo và có DB/Broker test.

**Giới hạn thay đổi:** Không tự thêm lease table, claim status hay xóa row khóa; không thay đổi schema/transaction hoặc kết luận exactly-once.

**Hoàn thành khi:** Selection và khóa đồng thời được xác nhận bằng assertions và/hoặc integration evidence; không giữ DB client ngoài ý muốn.

### OP-TASK-03 – Kiểm tra Event Envelope và RabbitMQ topology

**Yêu cầu:** `OP-REQ-04`, `OP-REQ-05`.

**Acceptance Criteria:** `OP-AC-05`, `OP-AC-06`.

**Phụ thuộc:** `OP-TASK-01`.

**File liên quan:** `apps/core-api/src/outbox-publisher.ts` (`validateEnvelope`, `Broker.connect`), `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts`, `apps/core-api/test/outbox-publisher.test.ts`, `docs/api/event-contract.md` (chỉ đọc).

**Thực hiện:**
1. Đối chiếu ba event types/routing keys với Event Contract, kiểm tra `schemaVersion`, `eventType`, `shipmentId`, `shipmentVersion`, `occurredAt`, `data` của envelope và định dạng từng producer.
2. Test payload lỗi thiếu trường, `data` không phải object, `eventType` khác row và schema version không hỗ trợ; không phát bản tin sai.
3. Tại Broker test, xác nhận `logistics.events` dạng topic durable; queue `logistics.notifications` durable và binding `shipment.#`. Định tuyến đúng từng business event.

**Kiểm thử:** `TC-INT-03`; unit `outbox-publisher.test.ts` và RabbitMQ integration test bổ sung.

**Lệnh kiểm tra:** `npm run build`, `npm test`; integration RabbitMQ khi có môi trường test độc lập.

**Giới hạn thay đổi:** Không thêm event type, routing key, queue mới; không tự mở rộng hàm validate thành định nghĩa contract khác nếu chưa xét tương thích.

**Hoàn thành khi:** Event hợp lệ đến queue theo hợp đồng; event sai bị từ chối trước publish và có test chứng minh.

### OP-TASK-04 – Publish Confirm và cập nhật trạng thái sau confirm

**Yêu cầu:** `OP-REQ-06`, `OP-REQ-07`.

**Acceptance Criteria:** `OP-AC-07`, `OP-AC-08`, `OP-AC-09`.

**Phụ thuộc:** `OP-TASK-02`, `OP-TASK-03`.

**File liên quan:** `apps/core-api/src/outbox-publisher.ts` (`publishWithConfirm`, `publishBatch`), `apps/core-api/test/outbox-publisher.test.ts`.

**Thực hiện:**
1. Kiểm tra JSON body, `persistent`, `mandatory`, `messageId=eventId`, callback confirm, `return/error/close` và timeout handling.
2. Test cả broker confirm thành công và trường hợp `mandatory return` trước callback confirm; xác nhận timeout/NACK/close không chuyển thành publish thành công.
3. Xác minh SQL chỉ cập nhật `PUBLISHED`, `published_at` và xóa các trường lỗi/lịch thử sau confirm; commit/rollback và release DB client đúng.

**Kiểm thử:** `TC-INT-03`, `outbox-publisher.test.ts` (confirm, return, timeout, channel close, DB update).

**Lệnh kiểm tra:** `npm run build`, `npm test`; integration RabbitMQ để kiểm chứng routing/confirm thực.

**Giới hạn thay đổi:** Không đánh dấu `PUBLISHED` ngay sau gọi `channel.publish()`; không coi Publisher Confirm là consumer ACK.

**Hoàn thành khi:** Tất cả nhánh confirm success/error được test; PostgreSQL chỉ thể hiện `PUBLISHED` sau xác nhận hợp lệ.

### OP-TASK-05 – Backoff có giới hạn và xử lý event lỗi

**Yêu cầu:** `OP-REQ-08`, `OP-REQ-09`.

**Acceptance Criteria:** `OP-AC-08`, `OP-AC-10`, `OP-AC-11`.

**Phụ thuộc:** `OP-TASK-04`.

**File liên quan:** `apps/core-api/src/outbox-publisher.ts` (`calculateBackoffMs`, `publishBatch`), `apps/core-api/test/outbox-publisher.test.ts`; test integration lỗi broker (dự kiến).

**Thực hiện:**
1. Kiểm tra backoff `min(maxBackoffMs, baseBackoffMs * 2^(retryCount-1))`, số lần thử thất bại và thời điểm tới hạn theo config.
2. Kiểm tra broker failure dưới ngưỡng vẫn `PENDING` với `next_attempt_at`; bằng hoặc vượt ngưỡng chuyển `FAILED`, không chọn tự động.
3. Xác minh envelope hỏng được đánh dấu `FAILED` ngay, không publish; kiểm tra `last_error` và không ảnh hưởng các row đã xử lý thành công trong batch trước đó.

**Kiểm thử:** `outbox-publisher.test.ts` (backoff, retries, invalid payload), `TC-INT-02` cho Broker down/recovery; bổ sung test lựa chọn row `FAILED` nếu thiếu.

**Lệnh kiểm tra:** `npm run build`, `npm test`; fault injection trong môi trường RabbitMQ test riêng.

**Giới hạn thay đổi:** Không tạo RabbitMQ DLQ cho bản ghi Outbox `FAILED`; không biến retry của Notification Worker thành retry của Publisher.

**Hoàn thành khi:** Retry/count/điều kiện dừng có kết quả kiểm thử tái lập được, giữ bất biến status và published_at.

### OP-TASK-06 – Phục hồi Broker, rollback DB và at-least-once

**Yêu cầu:** `OP-REQ-03`, `OP-REQ-10`, `OP-REQ-11`.

**Acceptance Criteria:** `OP-AC-04`, `OP-AC-12`, `OP-AC-13`.

**Phụ thuộc:** `OP-TASK-02`, `OP-TASK-04`, `OP-TASK-05`.

**File liên quan:** `apps/core-api/src/outbox-publisher.ts` (`Broker`, `runPublisher`), `apps/core-api/test/outbox-publisher.test.ts`, `test/outbox-publisher.integration.ts` (dự kiến); `compose.yaml` (chỉ đọc nếu không có quyết định sửa).

**Thực hiện:**
1. Test reconnect sau channel close/error, thông điệp giữ `PENDING` sau lỗi DB và xử lý lại khi Broker hoạt động.
2. Gây lỗi DB sau broker confirm: chứng minh lần publish tiếp theo giữ nguyên `payload.eventId`; không tuyên bố exactly-once.
3. Thử hai Publisher đồng thời, restart một instance và so sánh `eventId`, outbox status, số lần consumer nhận; nếu kiểm tra tác động nghiệp vụ lặp, dùng consumer idempotent riêng.

**Kiểm thử:** `TC-INT-02`, `TC-INT-04`; unit reconnect và redelivery hiện có; integration test thêm khi có DB/RabbitMQ test.

**Lệnh kiểm tra:** `npm run build`, `npm test`; chạy integration khi đã bổ sung script/file và môi trường riêng; không tắt container/volume demo.

**Giới hạn thay đổi:** Không sửa logic Consumer/Notification Worker chỉ để chứng minh Publisher; không dùng `docker compose down -v` hoặc xóa dữ liệu thật.

**Hoàn thành khi:** Bằng chứng cho recover, eventId ổn định và trạng thái Outbox; không có khẳng định exactly-once.

### OP-TASK-07 – Cấu hình tiến trình và ranh giới consumer

**Yêu cầu:** `OP-REQ-11`, `OP-REQ-12`, `OP-REQ-13`.

**Acceptance Criteria:** `OP-AC-13`, `OP-AC-14`, `OP-AC-15`, `OP-AC-16`.

**Phụ thuộc:** `OP-TASK-03`, `OP-TASK-06`.

**File liên quan:** `apps/core-api/src/outbox-publisher.ts` (`getPublisherConfig`, `getRabbitUrl`, `runPublisher`), `apps/core-api/package.json`, `compose.yaml`, `apps/core-api/test/outbox-publisher.test.ts`; `docs/features/notifications/` (chỉ đọc khi đã có).

**Thực hiện:**
1. Rà soát `OUTBOX_*` và `RABBITMQ_*` trong code/Compose, giá trị mặc định, từ chối số âm/0/không phải integer và URL vhost được encode.
2. Kiểm tra process start/stop, SIGTERM, vòng polling và reconnect. Trường hợp thiếu metrics/alert được báo cáo như nhu cầu vận hành, không mô tả thành chức năng đã triển khai.
3. Xác nhận queue `logistics.notifications` chỉ là đầu vào consumer; Publisher không ACK incoming message, gọi provider hoặc xử lý retry/DLQ gửi thông báo.

**Kiểm thử:** `outbox-publisher.test.ts` (config, URL, connection), vận hành Compose và `TC-UC08-02` đối chiếu ranh giới.

**Lệnh kiểm tra (từ root repo, trên môi trường test):**

```powershell
docker compose -f compose.yaml config
# Tại apps/core-api:
npm run build
npm test
```

**Giới hạn thay đổi:** Không commit `.env`, mật khẩu hoặc token; không thêm Notification Worker hay queue mới trong task này.

**Hoàn thành khi:** Tiến trình chạy/dừng với cấu hình hợp lệ, các lỗi config bị phát hiện, ranh giới Publisher/consumer rõ ràng.

### OP-TASK-08 – Tích hợp và nghiệm thu toàn bộ Outbox Publishing

**Yêu cầu:** `OP-REQ-01`–`OP-REQ-13` (kiểm chứng xuyên suốt).

**Acceptance Criteria:** `OP-AC-01`–`OP-AC-16`.

**Phụ thuộc:** `OP-TASK-01`–`OP-TASK-07`.

**File liên quan:** `apps/core-api/test/outbox-publisher.test.ts` (hiện có), `apps/core-api/test/outbox-transaction.integration.ts`, `apps/core-api/test/outbox-publisher.integration.ts` (dự kiến nếu cần); `database/migrations/001_initial_schema.sql` (chỉ đọc); `docs/testing/Test-Cases.md` (chỉ đọc).

**Thực hiện:**
1. Dựng PostgreSQL/RabbitMQ độc lập, apply migration, seed ít nhất ba loại business event; không dùng dữ liệu thật.
2. Chạy unit tests, DB/Broker integration cho commit/rollback, publish/confirm/routing, hai Publisher, Broker down/recover, invalid payload, retry limit, crash/redelivery và ranh giới Notification Worker.
3. Ghi bằng chứng: row trạng thái, retry_count, eventId, binding/queue, timestamps, lệnh chạy PASS/FAIL/chưa chạy, log phù hợp. So khớp yêu cầu và AC, báo các sai lệch để review trước khi sửa contract.

**Kiểm thử:** `TC-INT-01`–`TC-INT-04`, `TC-FT-05`, `TC-UC08-02`; `outbox-publisher.test.ts`; kiểm thử bổ sung theo ma trận AC.

**Lệnh kiểm tra:**

```powershell
# Trong apps/core-api
npm ci
npm run build
npm test
# Chỉ sau khi test integrations đã được tạo và test infra hoạt động:
npx tsx --test test/outbox-transaction.integration.ts
npx tsx --test test/outbox-publisher.integration.ts
```

**Giới hạn thay đổi:** Không tự thay đổi API/Event Contract/DB; không tự commit, push hoặc merge; giữ nguyên mã nguồn đúng và chỉ bổ sung tests/bugfix có căn cứ.

**Hoàn thành khi:** 16 AC có bằng chứng phù hợp (hoặc ghi rõ những mục chưa kiểm tra); không có regression của các feature nguồn; phần kiểm thử cần môi trường thực không được gắn nhãn PASS khi chỉ chạy unit.

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Test ID |
|---|---|---|---|
| `OP-TASK-01` | `OP-REQ-01` | `OP-AC-01`, `OP-AC-02` | `TC-INT-01` |
| `OP-TASK-02` | `OP-REQ-02`, `OP-REQ-03` | `OP-AC-03`, `OP-AC-04` | `TC-INT-03`, `TC-INT-04` |
| `OP-TASK-03` | `OP-REQ-04`, `OP-REQ-05` | `OP-AC-05`, `OP-AC-06` | Unit, `TC-INT-03` |
| `OP-TASK-04` | `OP-REQ-06`, `OP-REQ-07` | `OP-AC-07`–`OP-AC-09` | Unit, `TC-INT-03` |
| `OP-TASK-05` | `OP-REQ-08`, `OP-REQ-09` | `OP-AC-08`, `OP-AC-10`, `OP-AC-11` | Unit, `TC-INT-02` |
| `OP-TASK-06` | `OP-REQ-03`, `OP-REQ-10`, `OP-REQ-11` | `OP-AC-04`, `OP-AC-12`, `OP-AC-13` | `TC-INT-02`, `TC-INT-04` |
| `OP-TASK-07` | `OP-REQ-11`, `OP-REQ-12`, `OP-REQ-13` | `OP-AC-13`–`OP-AC-16` | Unit, Operations, `TC-UC08-02` |
| `OP-TASK-08` | `OP-REQ-01`–`OP-REQ-13` | `OP-AC-01`–`OP-AC-16` | `TC-INT-01`–`TC-INT-04`, `TC-FT-05`, `TC-UC08-02` |

## 5. Điều kiện nghiệm thu feature

Outbox Publisher thực hiện đúng ba sự kiện nghiệp vụ theo contract; chỉ phát từ dữ liệu giao dịch đã commit; quản lý `PENDING/PUBLISHED/FAILED`, backoff, confirm và phục hồi an toàn; không đồng nhất xác nhận Broker với xử lý Consumer. Các AC được kiểm tra bằng bài test thích hợp; kết quả chạy build/unit/integration và rủi ro còn lại phải được báo cáo riêng, không đưa tiến độ vào đặc tả.
