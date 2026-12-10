# Delivery Exceptions – Thiết kế kỹ thuật (UC07)

## 1. Thành phần và ranh giới

Delivery Exceptions phối hợp **cập nhật trạng thái nghiệp vụ** thuộc Core API với **đánh giá nguy cơ trễ** dưới dạng logic thuần. Hai luồng dùng chung đối tượng vận đơn nhưng không mặc định dùng chung tác nhân kích hoạt hoặc cơ chế phát thông báo.

| Thành phần | Trách nhiệm | Nguồn mã/hợp đồng |
|---|---|---|
| Status Router | JWT/RBAC, xác thực payload, idempotency, version/state, transaction giao thất bại | `apps/core-api/src/status.ts` |
| Shipment Reader | Ánh xạ trạng thái, ETA, hạn cam kết, cờ `lateRisk` của Shipment | `apps/core-api/src/shipments.ts` (`readShipment`) |
| Late Assessment | Tính `{ lateRisk, isOverdue }` theo mốc thời gian mà không ghi DB | `apps/core-api/src/late-delivery.ts` |
| History Router | Đọc `shipment_events`, bao gồm `reason` của `FAILED_DELIVERY` | `apps/core-api/src/shipments-history.ts` |
| PostgreSQL | Dữ liệu vận đơn, users/drivers, sự kiện và Outbox | `database/migrations/001_initial_schema.sql` |
| Outbox Publisher | Phát business event đã commit sang RabbitMQ theo contract | `apps/core-api/src/outbox-publisher.ts` |
| Dispatcher/Notification | Tiêu thụ thông tin ngoại lệ theo quyền và hợp đồng riêng đã duyệt | UC06, UC08, `docs/api/event-contract.md` |
| ETA Estimation | Cung cấp `estimatedDeliveryAt` khi được tích hợp hợp lệ | Feature `eta-estimation` |

Không thêm route `late-delivery`, loại sự kiện `LATE_RISK`, cột database, trạng thái, JWT scope hoặc routing key từ riêng feature này.

## 2. Hợp đồng chuyển trạng thái giao thất bại

### 2.1. REST API

`PATCH /api/v1/shipments/{shipmentId}/status`

Headers:

```http
Authorization: Bearer <access_token>
Idempotency-Key: 1fa85f64-5717-4562-b3fc-2c963f66afa6
Content-Type: application/json
```

Ví dụ body:

```json
{
  "newStatus": "FAILED_DELIVERY",
  "expectedVersion": 3,
  "reason": "Khách không có mặt tại địa chỉ giao"
}
```

- `shipmentId` phải là UUID.
- Body được kiểm tra bằng Zod strict object, `newStatus` nằm trong tập status API cho phép; khi là `FAILED_DELIVERY`, yêu cầu `reason` không rỗng sau trim và tối đa 1000 ký tự.
- `expectedVersion` phải là integer ≥ 0; `Idempotency-Key` bắt buộc, không rỗng sau trim, dài tối đa 128.
- Response thành công `200 OK` là đối tượng `Shipment` từ `readShipment()`. API không trả object riêng cho lỗi giao hàng và không trả `isOverdue`.

### 2.2. Xác thực và quyền

1. Xác minh JWT bằng `JWT_SECRET` và thuật toán `HS256`, kiểm tra `sub` là UUID hợp lệ.
2. Kiểm tra user đang hoạt động (`users.is_active = TRUE`) và lấy `role` từ DB.
3. Chỉ `DRIVER` hoặc `ADMIN` được cập nhật trạng thái. Với `DRIVER`, đối chiếu `drivers.user_id` với `shipments.driver_id`; `ADMIN` được phép theo quy tắc route.
4. `DISPATCHER` không được tự gọi PATCH status mặc dù được xem lịch sử, trạng thái và thông tin ngoại lệ theo quyền đọc.

### 2.3. State Machine và phiên bản

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> ASSIGNED: Assignment
    ASSIGNED --> PICKED_UP: Status update
    PICKED_UP --> IN_TRANSIT: Status update
    IN_TRANSIT --> DELIVERED: Status update
    IN_TRANSIT --> FAILED_DELIVERY: reason required
    DELIVERED --> [*]
    FAILED_DELIVERY --> [*]
```

`FAILED_DELIVERY` chỉ chấp nhận từ `IN_TRANSIT`, không thể kích hoạt từ `ASSIGNED`, `PICKED_UP` hoặc trạng thái kết thúc. Status Router khóa dòng vận đơn bằng `SELECT ... FOR UPDATE`, so `expectedVersion`, kiểm tra `allowedNextStatuses`. Mỗi chuyển hợp lệ tăng `version` đúng một lần. Cảnh báo trễ không tác động State Machine.

## 3. Thiết kế transaction, idempotency và dữ liệu

### 3.1. Các bảng liên quan

| Bảng | Các trường/điều kiện thiết yếu | Vai trò |
|---|---|---|
| `users` | `id`, `role`, `is_active` | Xác định tác nhân hợp lệ |
| `drivers` | `id`, `user_id`, `availability_status` | Kiểm tra quan hệ phân công, giải phóng tài xế `BUSY` |
| `shipments` | `id`, `driver_id`, `current_status`, `version`, `promised_delivery_at`, `estimated_delivery_at`, `late_risk`, `delivered_at` | Trạng thái và thời gian nghiệp vụ |
| `shipment_events` | `event_id`, `shipment_id`, `idempotency_key`, `event_type`, `from_status`, `to_status`, `payload`, `occurred_at` | Lịch sử và xử lý retry |
| `outbox_messages` | `shipment_id`, `event_type`, `routing_key`, `payload` | Phát sự kiện sau commit |

Các bảng/constraints được xác định trong `001_initial_schema.sql`. Trường `late_risk` có mặc định `FALSE`; trường `estimated_delivery_at` nullable. `delivered_at` chỉ có giá trị khi `DELIVERED`, nên `FAILED_DELIVERY` không được tự ghi thời điểm giao thành công.

### 3.2. Trình tự giao dịch

1. Validate UUID, body, `Idempotency-Key`, JWT; lấy PostgreSQL client.
2. `BEGIN`, truy vấn user còn hoạt động và xác minh role.
3. Tạo `requestHash = SHA-256(JSON.stringify({ actorId, shipmentId, newStatus, expectedVersion, reason }))` với `reason` rỗng được chuẩn về `null` nếu không có; với lệnh giao thất bại hợp lệ, reason đã được trim.
4. Lấy `pg_advisory_xact_lock(hashtext(key)::bigint)` để tuần tự hóa request cùng key; tra `shipment_events.idempotency_key` và `payload.requestHash`.
5. Nếu key đã dùng cho lệnh khác, `ROLLBACK` và trả `409 IDEMPOTENCY_CONFLICT`. Khi so định danh vận đơn với PostgreSQL, chuyển UUID hợp lệ từ path về chữ thường. Fingerprint giữ nguyên cách viết UUID của request để retry chính xác với UUID viết hoa vẫn khớp hash đã lưu.
6. Với lệnh mới hoặc lệnh trùng khớp, khóa hàng bằng `SELECT current_status, version, driver_id FROM shipments WHERE id=$1 FOR UPDATE` và kiểm tra quyền hiện tại trên vận đơn. Nếu actor mất quyền, rollback và trả `403`. Nếu lệnh trùng khớp và actor còn quyền, đọc vận đơn hiện tại, `COMMIT` và trả `200` trước khi kiểm tra `expectedVersion` hoặc cạnh trạng thái. Replay không lặp lại bất kỳ thao tác ghi nào. Lệnh mới vẫn phải qua cả hai kiểm tra trước khi ghi.
7. Cập nhật `current_status='FAILED_DELIVERY'`, `version=version+1`, `updated_at`, `delivered_at=NULL`.
8. Nếu tài xế hiện `BUSY`, cập nhật `availability_status='AVAILABLE'`; giữ nguyên `OFFLINE`.
9. Ghi event vào `shipment_events` với `event_type='SHIPMENT_STATUS_CHANGED'`, `to_status='FAILED_DELIVERY'`, `payload` gồm `requestHash`, `actorId`, `reason` và metadata; tạo `outbox_messages` tương ứng.
10. Đọc lại Shipment, `COMMIT`, trả `200`. Nếu lỗi sau `BEGIN`, `ROLLBACK`; giải phóng client trong `finally`.

Phải duy trì cùng transaction cho trạng thái, lịch sử, Outbox và thay đổi availability; không publish trực tiếp RabbitMQ bên trong PATCH. Outbox Publisher xử lý gửi sự kiện bất đồng bộ sau commit, sử dụng Publisher Confirm theo hợp đồng.

### 3.3. Event nghiệp vụ và lịch sử

Business event được phát theo hợp đồng:

- `eventType = SHIPMENT_STATUS_CHANGED`.
- `routingKey = shipment.status.changed` tới exchange `logistics.events`.
- Envelope `schemaVersion = 1`, có `eventId`, `shipmentId`, `shipmentVersion`, `occurredAt`.
- `data = { fromStatus: "IN_TRANSIT", toStatus: "FAILED_DELIVERY", actorId, reason }`.

Ví dụ payload của Outbox:

```json
{
  "eventId": "5fa85f64-5717-4562-b3fc-2c963f66afa6",
  "eventType": "SHIPMENT_STATUS_CHANGED",
  "schemaVersion": 1,
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "shipmentVersion": 4,
  "occurredAt": "2026-11-23T10:15:00.000Z",
  "data": {
    "fromStatus": "IN_TRANSIT",
    "toStatus": "FAILED_DELIVERY",
    "actorId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "reason": "Khách không có mặt tại địa chỉ giao"
  }
}
```

API `GET /api/v1/shipments/{shipmentId}/history` chọn `payload->>'reason'` **chỉ** khi `event_type='SHIPMENT_STATUS_CHANGED'` và `to_status='FAILED_DELIVERY'`. Phân quyền lịch sử thuộc UC06, không được trả raw payload chứa `requestHash`, key hay dữ liệu nội bộ.

## 4. Thiết kế đánh giá giao trễ

### 4.1. Quy tắc thuần

`evaluateLateDelivery(input, now)` trong `apps/core-api/src/late-delivery.ts` nhận:

```ts
type LateDeliveryInput = {
  currentStatus: string;
  estimatedDeliveryAt: Date | null;
  promisedDeliveryAt: Date | null;
};

type LateDeliveryAssessment = { lateRisk: boolean; isOverdue: boolean };
```

Quy tắc:

```text
if currentStatus ∈ { DELIVERED, FAILED_DELIVERY } or promisedDeliveryAt == null:
    lateRisk = false
    isOverdue = false
else:
    lateRisk = (estimatedDeliveryAt != null) AND (estimatedDeliveryAt > promisedDeliveryAt)
    isOverdue = (now > promisedDeliveryAt)
```

- Nếu `estimatedDeliveryAt` thiếu nhưng có `promisedDeliveryAt`, `lateRisk=false` trong khi `isOverdue` vẫn có thể đúng.
- Nếu `now` bằng hạn cam kết, `isOverdue=false`; nếu ETA bằng hạn, `lateRisk=false`.
- Cờ `lateRisk` và `isOverdue` không ngụ ý `FAILED_DELIVERY` hoặc phát một sự kiện mới.
- Hàm thuần không sửa DB, không set `shipments.late_risk`, không phát RabbitMQ, không đòi GPS để tự đánh giá nếu đã có các mốc thời gian.

### 4.2. Ranh giới với ETA và thông báo

- `estimatedDeliveryAt` có thể do feature ETA Estimation cung cấp. Không đưa thuật toán định tuyến/GPS vào UC07; khi ETA chưa có, phép đánh giá vẫn hỗ trợ nhận biết `isOverdue` bằng hạn cam kết.
- `shipments.late_risk` là giá trị được đọc qua `readShipment`; để phản ánh đánh giá mới một cách tự động cần một **quyết định tích hợp** về thời điểm đánh giá, nơi cập nhật DB, cách xử lý cạnh tranh và giao diện hiển thị. Không mặc định phép gọi hàm thuần tự lưu cờ.
- `isOverdue` là kết quả của logic đánh giá, không phải trường đã được khai báo trong Shipment response. Nếu cần công khai nó, phải thống nhất với hợp đồng API và quyền đọc trước khi thay đổi response.
- UC08 nhận business event qua Outbox/Notification Worker theo hợp đồng đã chốt; cảnh báo trễ riêng không được tự đặt routing key, message schema, ngưỡng gửi lặp hoặc provider.
- Dispatcher tra cứu lý do qua `/history` và trạng thái qua các API đọc vận đơn. Việc hiển thị kết quả đánh giá trễ phải sử dụng giao diện tích hợp đã được duyệt, có kiểm tra quyền theo đối tượng.

## 5. Sơ đồ tuần tự

### 5.1. Giao thất bại và ghi sự kiện

```mermaid
sequenceDiagram
    actor Driver
    participant API as Core API Status Router
    participant DB as PostgreSQL
    participant Publisher as Outbox Publisher
    participant MQ as RabbitMQ
    Driver->>API: PATCH /shipments/{id}/status (JWT, key, FAILED_DELIVERY, reason, expectedVersion)
    API->>API: Validate request and JWT
    API->>DB: BEGIN; check active actor and role
    API->>DB: Advisory lock key; check idempotency
    alt Key reused for another command
        API->>DB: ROLLBACK
        API-->>Driver: 409 IDEMPOTENCY_CONFLICT
    else New command or matching replay
        API->>DB: SELECT shipment FOR UPDATE; check current shipment access
        alt Shipment missing or actor forbidden
            API->>DB: ROLLBACK
            API-->>Driver: 404 / 403
        else Authorized exact replay
            API->>DB: Read current Shipment; COMMIT
            API-->>Driver: 200 current Shipment (no writes)
        else New command with version or transition conflict
            API->>DB: ROLLBACK
            API-->>Driver: 409
        else Valid new command
            API->>DB: UPDATE shipment, release BUSY driver
            API->>DB: INSERT shipment_events + outbox_messages
            API->>DB: COMMIT
            API-->>Driver: 200 Shipment FAILED_DELIVERY
            Publisher->>DB: Read committed outbox
            Publisher->>MQ: Publish shipment.status.changed
            MQ-->>Publisher: Publisher Confirm
        end
    end
```

### 5.2. Đánh giá giao trễ

```mermaid
sequenceDiagram
    participant Source as Authorized shipment/ETA source
    participant Assessment as LateDeliveryAssessment
    participant Consumer as Approved dashboard/notification integration
    Source->>Assessment: currentStatus, estimatedDeliveryAt, promisedDeliveryAt, now
    Assessment->>Assessment: terminal/deadline check
    Assessment->>Assessment: ETA > deadline; now > deadline
    Assessment-->>Consumer: {lateRisk, isOverdue}
    Note over Assessment,Consumer: No DB mutation, state change or new event in evaluation function
```

## 6. Xử lý lỗi và bảo vệ dữ liệu

| Tình huống | Hành vi của Status API | Ghi chú |
|---|---|---|
| `shipmentId`, body, reason/key không hợp lệ | 400 `INVALID_REQUEST` | Không mở giao dịch ghi nghiệp vụ |
| JWT không có/không hợp lệ, user không còn hoạt động | 401 `UNAUTHORIZED` | Không tiết lộ vận đơn |
| Actor không phải Driver/Admin, hoặc Driver không được gán | 403 `FORBIDDEN` | Không thay đổi trạng thái |
| Không tồn tại vận đơn | 404 `NOT_FOUND` | Không ghi sự kiện |
| `expectedVersion` không khớp | 409 `VERSION_CONFLICT` | Bảo vệ cập nhật cạnh tranh |
| Chuyển trạng thái sai | 409 `INVALID_TRANSITION` | Không thêm trạng thái mới |
| Key dùng cho request khác | 409 `IDEMPOTENCY_CONFLICT` | Giữ nguyên các bản ghi cũ |
| Thiếu JWT_SECRET | 500 `SERVER_CONFIG_ERROR` | Cấu hình không hợp lệ |
| Không lấy được DB client | 503 `DATABASE_UNAVAILABLE` | Không sửa dữ liệu |
| Lỗi DB sau BEGIN | 500 `INTERNAL_ERROR` | ROLLBACK, release client |
| RabbitMQ/Notification Provider tạm lỗi sau commit | Không rollback lệnh `FAILED_DELIVERY` | Outbox/UC08 chịu trách nhiệm phục hồi theo hợp đồng |

- Khi lỗi truy vấn, Status Router chỉ ghi thông điệp cố định `Update shipment status failed`. Log không kèm lỗi PostgreSQL gốc, stack trace, request body, JWT, key, lý do giao thất bại hoặc thông tin người nhận.
- Transaction rollback phải không để lại `shipment_events`, `outbox_messages` hoặc availability bị đổi dở.
- Giao hàng thất bại và nguy cơ giao trễ phải giữ nguyên ý nghĩa dù dữ liệu GPS gián đoạn; không chuyển trạng thái vì mất mạng.

## 7. Kiểm thử và truy vết

| Nhóm | Các phép kiểm chứng | Nguồn |
|---|---|---|
| Status API | Lý do, trạng thái, JWT/RBAC, phiên bản, idempotency, atomicity, driver availability | `status.ts`; `TC-UC07-01`, `TC-UC07-02`, `TC-INT-01` |
| History | `reason` chỉ ở sự kiện `FAILED_DELIVERY`, phân quyền và không lộ payload | `shipments-history.ts`; `TC-UC06-03` |
| Late rules | ETA > hạn, now > hạn, null, terminal, equality, kết quả độc lập | `late-delivery.test.ts`; `TC-UC07-03`–`05` |
| Contract | `SHIPMENT_STATUS_CHANGED`, routing key `shipment.status.changed`, không thêm `LATE_RISK` | `docs/api/event-contract.md`, `openapi.yaml` |
| Dispatcher/UC08 | Đọc đúng quyền; không tự phát late-risk notification ngoài hợp đồng | UC06, UC08 và test tích hợp tương ứng |

`npm test` trong `apps/core-api` chạy `test/*.test.ts`, bao gồm unit test về giao trễ. API tích hợp cần test có fixtures PostgreSQL riêng; không kết luận PATCH status đã được integration-test đầy đủ chỉ từ unit test hàm đánh giá.

## 8. Giới hạn thay đổi

1. Không sửa schema migration, Shipment enum, Event Contract, OpenAPI hoặc RBAC mà không có quyết định thay đổi hợp đồng.
2. Không tự di chuyển Status Router hoặc tách microservice chỉ để triển khai UC07.
3. Không áp dụng logic GPS/ETA không được chốt; mọi tích hợp GPS/ETA phải giữ ranh giới dữ liệu và trách nhiệm giữa các feature.
4. Không thay `Idempotency-Key`, transaction order, Outbox, `shipmentVersion` hay chính sách cập nhật version.
5. Sửa test và code theo task được giao, không thực thi mọi task từ đầu khi source đã đáp ứng.
