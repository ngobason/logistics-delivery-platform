# Outbox Publishing – Technical Design

## 1. Ranh giới và trách nhiệm thành phần

| Thành phần | Trách nhiệm | Vị trí / giao tiếp |
|---|---|---|
| Core API – Shipment | Tạo `SHIPMENT_CREATED` sau nghiệp vụ tạo vận đơn trong transaction | `apps/core-api/src/shipments.ts` |
| Core API – Dispatch | Tạo `DRIVER_ASSIGNED` trong transaction phân công | `apps/core-api/src/dispatch.ts` |
| Core API – Shipment Status | Tạo `SHIPMENT_STATUS_CHANGED` trong transaction cập nhật trạng thái | `apps/core-api/src/status.ts` |
| PostgreSQL | Lưu `shipment_events`, `outbox_messages`, transaction và row-level locking | `database/migrations/001_initial_schema.sql` |
| Outbox Publisher | Poll, claim, validate, publish, retry, cập nhật trạng thái và phục hồi kết nối | `apps/core-api/src/outbox-publisher.ts` |
| RabbitMQ | Topic exchange, Publisher Confirm và định tuyến business events | `logistics.events`, `logistics.notifications` |
| Notification Worker | Tiêu thụ sự kiện và gửi thông báo; retry/ACK/DLQ riêng | Feature `docs/features/notifications/` |
| GPS pipeline | Tiếp nhận/xử lý dữ liệu vị trí, pipeline và queues riêng | Feature `gps-ingestion/`, `gps-processing/` |

Outbox Publisher là **một tiến trình nền** dùng cùng codebase của Core API, không phải một REST controller và không phải Notification Worker. `apps/core-api/package.json` khai báo `outbox` và `outbox:dev`; `compose.yaml` có service `outbox-publisher` với command `node dist/outbox-publisher.js`.

## 2. Hợp đồng sự kiện và RabbitMQ topology

### 2.1. Hợp đồng publish

| Event type | Routing key | Trigger nguồn |
|---|---|---|
| `SHIPMENT_CREATED` | `shipment.created` | Tạo vận đơn commit |
| `DRIVER_ASSIGNED` | `shipment.assigned` | Phân công tài xế commit |
| `SHIPMENT_STATUS_CHANGED` | `shipment.status.changed` | Chuyển trạng thái commit |

- Exchange: `logistics.events`, loại `topic`, durable.
- Queue: `logistics.notifications`, durable; binding `shipment.#`.
- Message body: JSON Event Envelope theo `docs/api/event-contract.md`.
- Publish options: `contentType=application/json`, `deliveryMode=2`, `persistent=true`, `mandatory=true`, `messageId=payload.eventId`.
- Kết quả xác nhận: `ConfirmChannel` callback được xem xét cùng với sự kiện `return`, `error`, `close` và confirm timeout.

**Envelope bắt buộc để publish:** `eventId` nonempty string; `eventType` bằng `outbox_messages.event_type`; `schemaVersion=1`; `shipmentId` nonempty string; `shipmentVersion` integer; `occurredAt` nonempty string; `data` là JSON object. Cơ chế `validateEnvelope()` kiểm tra các điều kiện đó; việc kiểm tra UUID và định dạng UTC sâu hơn thuộc validation của hợp đồng/producer và test tích hợp, không được mô tả nhầm là đã được hàm này thực hiện.

RabbitMQ Publisher Confirm không đồng nghĩa xác nhận xử lý của consumer. `mandatory=true` phát hiện trường hợp không định tuyến được, kể cả khi Broker vẫn ACK publish. Consumer cần idempotency theo `eventId`.

### 2.2. Tách biệt các luồng event

Business event của Core đi qua `outbox_messages` → Outbox Publisher → `logistics.events` → `logistics.notifications`. GPS Ingestion gửi GPS event theo luồng RabbitMQ của GPS, không ghi thành business event Outbox. Tracking realtime dùng topic exchange `logistics.events`, routing key `tracking.location.updated` tới queue riêng của API subscriber; API phát SSE qua HTTP, còn Redis giữ cache/Geo/time index. Luồng tracking này tách khỏi business Outbox và Notification Worker. Retry/DLQ của Notification Worker bắt đầu **sau khi consumer nhận event** và không sử dụng `outbox_messages.status='FAILED'` như RabbitMQ DLQ.

## 3. Thiết kế dữ liệu và transaction

### 3.1. PostgreSQL `outbox_messages`

| Trường | Kiểu / mặc định | Vai trò |
|---|---|---|
| `id` | UUID PK; mặc định `gen_random_uuid()` | Định danh bản ghi lưu trữ |
| `shipment_id` | UUID NOT NULL; FK `shipments.id` | Vận đơn nguồn |
| `event_type` | VARCHAR(60) NOT NULL | Dùng kiểm tra envelope |
| `routing_key` | VARCHAR(120) NOT NULL | Định tuyến Broker |
| `payload` | JSONB NOT NULL | Envelope bất biến trên các lần retry |
| `status` | VARCHAR(20), mặc định `PENDING` | `PENDING`, `PUBLISHED`, `FAILED` |
| `retry_count` | INTEGER NOT NULL, mặc định 0 | Số lần ghi nhận thất bại |
| `next_attempt_at` | TIMESTAMPTZ nullable | Thời điểm đủ điều kiện thử lại |
| `last_error` | TEXT nullable | Mô tả lỗi gần nhất |
| `created_at` | TIMESTAMPTZ, mặc định now | Sắp xếp các bản ghi chờ |
| `published_at` | TIMESTAMPTZ nullable | Dấu thời gian sau confirm |

Constraints quan trọng: `status` thuộc ba giá trị trên, `retry_count>=0`, `event_type` và `routing_key` không rỗng; `published_at` **không NULL khi và chỉ khi** `status='PUBLISHED'`. Chỉ mục `idx_outbox_pending(next_attempt_at, created_at)` có điều kiện `WHERE status='PENDING'`; `idx_outbox_shipment(shipment_id, created_at DESC)` hỗ trợ truy vết.

### 3.2. Ghi Outbox cùng dữ liệu nghiệp vụ

Ba module `shipments.ts`, `dispatch.ts` và `status.ts` tạo `eventId` một lần, ghi tương ứng `shipment_events` và `outbox_messages`, rồi commit cùng thay đổi `shipments`. Các thao tác ghi có cơ chế idempotency và kiểm soát version theo feature nguồn. Outbox Publisher chỉ đọc bản ghi đã commit; không gọi lại HTTP operation và không thay thế transaction của producer.

### 3.3. Claim và cập nhật trạng thái

Publisher dùng transaction và query:

```sql
SELECT id, event_type, routing_key, payload, retry_count
FROM outbox_messages
WHERE status = 'PENDING'
  AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP)
ORDER BY created_at, id
LIMIT 1
FOR UPDATE SKIP LOCKED;
```

Vòng `publishBatch()` lặp tối đa `batchSize`, lấy **một row có khóa mỗi transaction**, giữ khóa trong khi chờ broker confirm rồi commit và giải phóng client. Cách này giảm khả năng hai instance phát cùng lúc một bản ghi, nhưng có đánh đổi về thời gian giữ khóa DB trong lúc chờ network. Không thêm lease/claim table hoặc thay đổi mô hình khóa nếu chưa phê duyệt thiết kế mới.

| Kết quả xử lý | Cập nhật bản ghi trong transaction |
|---|---|
| Broker confirm hợp lệ | `status='PUBLISHED'`, `published_at=CURRENT_TIMESTAMP`, xóa `last_error`, `next_attempt_at` |
| `EnvelopeValidationError` | `status='FAILED'`, `retry_count=retry_count+1`, `last_error` chứa lý do, `next_attempt_at=NULL` |
| `BrokerPublishError`, vẫn còn lượt | Giữ `PENDING`, tăng `retry_count`, ghi `last_error`, hẹn `next_attempt_at` |
| `BrokerPublishError`, đã đạt ngưỡng | `status='FAILED'`, tăng `retry_count`, `next_attempt_at=NULL` |
| Lỗi DB/không thể commit | `ROLLBACK` và release client; có thể phát lại nếu Broker đã confirm |

`publishBatch()` sau lỗi broker sẽ commit thông tin thử lại hoặc `FAILED` rồi ném lỗi để vòng ngoài tái kết nối. Envelope hỏng được ghi `FAILED` và tiếp tục xử lý các bản ghi khác trong batch. `PUBLISHED` chỉ sau confirmation; bản ghi `FAILED` không được polling tự động.

## 4. Cấu hình và vận hành

`getPublisherConfig()` nhận các biến số nguyên dương; giá trị hiện có trong source/Compose:

| Biến | Mặc định | Ý nghĩa |
|---|---:|---|
| `OUTBOX_BATCH_SIZE` | `10` | Số bản ghi tối đa/lượt `publishBatch()` |
| `OUTBOX_MAX_RETRIES` | `5` | Ngưỡng thất bại publish trước khi đánh dấu `FAILED` |
| `OUTBOX_BASE_BACKOFF_MS` | `1000` | Backoff khởi điểm |
| `OUTBOX_MAX_BACKOFF_MS` | `60000` | Trần backoff |
| `OUTBOX_POLL_INTERVAL_MS` | `1000` | Thời gian quét khi rỗng và chờ sau lỗi |
| `OUTBOX_PUBLISH_TIMEOUT_MS` | `10000` | Giới hạn chờ Publisher Confirm |

Công thức dùng cho lỗi publish sau lần thất bại thứ `retryCount`:

\[
\operatorname{backoffMs}=\min(\operatorname{maxBackoffMs},\operatorname{baseBackoffMs}\times 2^{\max(0,\operatorname{retryCount}-1)})
\]

`getRabbitUrl()` ưu tiên `RABBITMQ_URL`; nếu không có sẽ xây từ `RABBITMQ_USER`, `RABBITMQ_PASSWORD`, `RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_VHOST`. Mật khẩu là cấu hình nhạy cảm, không lưu trong Git hay logs.

`Broker.connect()` tạo ConfirmChannel, assert exchange/queue/binding và vô hiệu hóa channel khi đóng/lỗi. `runPublisher()` poll theo chu kỳ, disconnect khi gặp lỗi, retry ở chu kỳ sau; SIGINT/SIGTERM yêu cầu dừng và đóng kết nối. Source có log lỗi chu kỳ cơ bản; những chỉ số như backlog, tuổi event, tỷ lệ FAILED hay alert/metrics tập trung là yêu cầu giám sát vận hành cần xác minh hoặc bổ sung riêng, không được tuyên bố đã có hệ thống metrics hoàn chỉnh.

## 5. Sequence Diagrams

### 5.1. Transactional Outbox và broker confirm

```mermaid
sequenceDiagram
    autonumber
    participant API as Core API
    participant DB as PostgreSQL
    participant PUB as Outbox Publisher
    participant MQ as RabbitMQ
    participant CON as Downstream Consumer
    API->>DB: BEGIN
    API->>DB: Update shipments + insert shipment_events
    API->>DB: Insert outbox_messages(PENDING)
    API->>DB: COMMIT
    PUB->>DB: BEGIN, SELECT PENDING due FOR UPDATE SKIP LOCKED
    DB-->>PUB: Event envelope + routing key
    PUB->>PUB: Validate envelope
    PUB->>MQ: Publish persistent JSON, mandatory=true
    MQ-->>PUB: Publisher Confirm (and no return)
    PUB->>DB: UPDATE status=PUBLISHED, published_at=NOW()
    PUB->>DB: COMMIT
    MQ-->>CON: Business event
    Note over CON: Consumer deduplicates by eventId and ACKs separately
```

### 5.2. Retry và khả năng phát lại

```mermaid
sequenceDiagram
    autonumber
    participant PUB as Outbox Publisher
    participant DB as PostgreSQL
    participant MQ as RabbitMQ
    participant CON as Consumer
    PUB->>DB: Lock due PENDING event
    PUB->>MQ: Publish eventId=E
    alt Broker lỗi / NACK / return / timeout
        MQ--xPUB: Publish không được xác nhận hợp lệ
        PUB->>DB: retry_count++, next_attempt_at / FAILED
        PUB->>DB: COMMIT
    else Broker đã confirm
        MQ-->>PUB: Confirm success
        PUB->>DB: UPDATE PUBLISHED
        alt DB update / commit thất bại
            PUB->>DB: ROLLBACK
            Note over PUB,DB: Outbox vẫn có thể là PENDING
            PUB->>MQ: Publish lại eventId=E sau phục hồi
            MQ-->>CON: Event E có thể bị nhận lặp
        else DB commit thành công
            PUB->>DB: COMMIT
        end
    end
```

## 6. Ngoại lệ, bảo mật và giới hạn thay đổi

| Tình huống | Xử lý thiết kế | Bất biến / AC |
|---|---|---|
| Broker down sau commit nghiệp vụ | Outbox giữ event; Publisher ghi retry và quét lại sau phục hồi | `OP-AC-01`, `OP-AC-10`, `OP-AC-13` |
| Publish return khi routing không có binding | Không tính publish thành công, ghi lỗi | `OP-AC-08` |
| Confirm timeout / channel close trước confirm | `BrokerPublishError`, retry theo giới hạn; khả năng redelivery vẫn tồn tại | `OP-AC-08`, `OP-AC-12` |
| Envelope hỏng / loại event không khớp | Không publish, `FAILED` trong DB | `OP-AC-05`, `OP-AC-11` |
| Nhiều Publisher | `FOR UPDATE SKIP LOCKED` và transaction theo từng row (giữ khóa đến confirm) | `OP-AC-04` |
| DB lỗi sau broker confirm | Rollback, retry eventId cũ, downstream idempotency | `OP-AC-12` |
| Consumer/provider không phản hồi | Không rollback Core/Outbox `PUBLISHED`; do consumer chịu trách nhiệm | `OP-AC-16` |
| Config hoặc secret không hợp lệ | Từ chối khởi tạo, không ghi thông tin xác thực vào log | `OP-AC-14` |

Không tự sửa `docs/api/event-contract.md`, migration hay topology khi triển khai chỉ một task Outbox. Không thêm API quản trị, thay đổi semantic `PUBLISHED`, phát trực tiếp GPS qua Outbox hoặc coi `FAILED` là RabbitMQ DLQ.

## 7. Thiết kế kiểm thử và truy vết

| AC | Phương pháp | File test / Test Cases |
|---|---|---|
| `OP-AC-01`–`OP-AC-02` | DB integration với commit/rollback producer | `TC-INT-01`; integration test bổ sung nếu thiếu |
| `OP-AC-03`–`OP-AC-04` | Poll/filter/batch và hai process đồng thời trên DB thật | `TC-INT-03`, `TC-INT-04`; test bổ sung |
| `OP-AC-05` | Unit invalid envelope và mismatch eventType | `apps/core-api/test/outbox-publisher.test.ts` |
| `OP-AC-06` | RabbitMQ integration assert topology và routing | `TC-INT-03`; test bổ sung |
| `OP-AC-07`–`OP-AC-09` | Unit broker confirm/return/error và update DB | `outbox-publisher.test.ts`, `TC-INT-03` |
| `OP-AC-10`–`OP-AC-11` | Unit retry delay/FAILED; integration với broker fault | `outbox-publisher.test.ts`, `TC-INT-02` |
| `OP-AC-12` | Unit rollback + eventId giữ nguyên; integration consumer idempotency | `outbox-publisher.test.ts`, `TC-INT-04` |
| `OP-AC-13`–`OP-AC-15` | Unit reconnect/config; vận hành Compose, restart SIGTERM | `outbox-publisher.test.ts`; kiểm thử vận hành bổ sung |
| `OP-AC-16` | Integration downstream mock/notification | `TC-UC08-02`; Feature Notifications |

**Lệnh kiểm tra:** Tại `apps/core-api`: `npm run build` và `npm test` chạy unit test (bao gồm `test/outbox-publisher.test.ts`). Các test PostgreSQL/RabbitMQ thực tế và nhiều publisher không được suy ra từ kết quả unit; cần test database/broker riêng và theo `docs/testing/Test-Plan.md`.
