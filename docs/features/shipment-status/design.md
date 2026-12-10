# Shipment Status – Technical Design

## 1. Ranh giới và trách nhiệm thành phần

Shipment Status là module HTTP của Core API, sử dụng Express/TypeScript và PostgreSQL làm nguồn dữ liệu chuẩn. Mọi cập nhật nghiệp vụ là transaction đồng bộ; việc phát sự kiện sang RabbitMQ là trách nhiệm của Outbox Publisher độc lập.

| Thành phần | Trách nhiệm | Vị trí code hoặc giao tiếp |
|---|---|---|
| Status Router | Validate, JWT/RBAC, version, state machine, transaction, event và response | `apps/core-api/src/status.ts` – `statusRouter` |
| Server | Đăng ký route | `apps/core-api/src/server.ts` |
| Database Pool | Cung cấp PostgreSQL client/transaction | `apps/core-api/src/db.ts` |
| Shipment Mapper | Truy vấn shipment và chuyển DB row thành JSON hợp đồng | `readShipment()` trong `apps/core-api/src/shipments.ts` |
| Shipment History | Truy vấn các event đã ghi, bao gồm reason của failure | `apps/core-api/src/shipments-history.ts` – thuộc `delivery-history` |
| Outbox Publisher | Đọc Outbox sau commit, gửi RabbitMQ theo routing key | `apps/core-api/src/outbox-publisher.ts` – thuộc `outbox-publishing` |
| PostgreSQL | Transaction, khóa, constraints, history, Outbox | `database/migrations/001_initial_schema.sql` |

Không thêm endpoint hoặc hệ thống định danh riêng trong feature này. Mã luồng `FAILED_DELIVERY` được dùng chung với `delivery-exceptions`; chức năng phát hiện nguy cơ giao trễ là luồng nghiệp vụ khác và không sửa `current_status`.

## 2. Hợp đồng HTTP và sự kiện

### 2.1. REST API

| Operation | Route | Input | Quyền | Thành công |
|---|---|---|---|---|
| Update Shipment Status | `PATCH /api/v1/shipments/{shipmentId}/status` | `newStatus`, `expectedVersion`, tùy chọn `reason`; Bearer JWT + `Idempotency-Key` | `ADMIN` hoặc `DRIVER` được gán | `200 Shipment` |

- Hợp đồng nguồn: `docs/api/openapi.yaml` (`updateShipmentStatus`), `docs/api/API-Documentation.md` và `FR-UC03`.
- `newStatus`: `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED_DELIVERY`.
- `expectedVersion`: số nguyên `>= 0`; body dùng Zod `strictObject`, từ chối trường thừa.
- `reason`: trim, không rỗng nếu được gửi, tối đa 1000 ký tự; bắt buộc khi failure.
- Header `Idempotency-Key`: trim, độ dài `1..128`; client giữ key khi retry cùng lệnh.
- Thành công: response là đối tượng `Shipment` từ `readShipment()`, không phải `{ data: ... }`. `deliveredAt` là chuỗi ISO 8601 hoặc `null`.

Ví dụ yêu cầu giao thành công khi version hiện tại là `3`:

```http
PATCH /api/v1/shipments/1fa85f64-5717-4562-b3fc-2c963f66afa6/status
Authorization: Bearer <JWT>
Idempotency-Key: 3dc85e43-7a8b-465d-a750-2556a6d98c71
Content-Type: application/json

{"newStatus":"DELIVERED","expectedVersion":3}
```

Ví dụ giao thất bại:

```json
{
  "newStatus": "FAILED_DELIVERY",
  "expectedVersion": 3,
  "reason": "Khách hàng không có mặt tại địa chỉ giao"
}
```

### 2.2. State Machine

```mermaid
stateDiagram-v2
    ASSIGNED --> PICKED_UP
    PICKED_UP --> IN_TRANSIT
    IN_TRANSIT --> DELIVERED
    IN_TRANSIT --> FAILED_DELIVERY
    DELIVERED --> [*]
    FAILED_DELIVERY --> [*]
```

`CREATED → ASSIGNED` thuộc Dispatch. Không có cạnh từ trạng thái terminal trở lại trạng thái đang giao. Các trạng thái không được liệt kê là giá trị `newStatus` bị từ chối trước khi kiểm tra chuyển đổi.

### 2.3. Event Contract

| Thuộc tính | Giá trị/nguồn |
|---|---|
| `eventType` | `SHIPMENT_STATUS_CHANGED` |
| `routing_key` | `shipment.status.changed` |
| `exchange` | `logistics.events`, topic (do Outbox Publisher xử lý) |
| `schemaVersion` | `1` |
| `eventId` | UUID mới cho mỗi lệnh thực sự commit; giữ nguyên nếu Outbox Publisher retry |
| `shipmentId` | UUID vận đơn |
| `shipmentVersion` | Version sau khi cập nhật (`expectedVersion + 1`) |
| `occurredAt` | Thời gian ISO UTC của event |
| `data` | `{ fromStatus, toStatus, actorId, reason }` (`reason` có thể `null`) |

Ví dụ envelope ghi trong `outbox_messages.payload`:

```json
{
  "eventId": "5fa85f64-5717-4562-b3fc-2c963f66afa6",
  "eventType": "SHIPMENT_STATUS_CHANGED",
  "schemaVersion": 1,
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "shipmentVersion": 4,
  "occurredAt": "2026-11-23T09:20:00.000Z",
  "data": {
    "fromStatus": "IN_TRANSIT",
    "toStatus": "DELIVERED",
    "actorId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
    "reason": null
  }
}
```

`shipment_events` lưu cùng `event_id`, `event_type`, `from_status`, `to_status`, `occurred_at`, `idempotency_key`. Cột `payload` của lịch sử gồm `requestHash` và các trường của `data`; **không** chứa toàn bộ envelope, còn `outbox_messages.payload` chứa envelope đầy đủ.

## 3. Thiết kế dữ liệu và tính nhất quán

| Bảng | Cột sử dụng | Quy tắc |
|---|---|---|
| `users` | `id`, `role`, `is_active` | Xác minh actor thực tế từ JWT `sub`, chỉ tài khoản đang hoạt động |
| `drivers` | `id`, `user_id`, `availability_status`, `updated_at` | Kiểm tra tài xế được gán; chỉ giải phóng Driver có status `BUSY` khi shipment kết thúc |
| `shipments` | `id`, `driver_id`, `current_status`, `version`, `updated_at`, `delivered_at` | Khóa dòng `FOR UPDATE`, kiểm tra chuyển đổi và version, tăng version 1 |
| `shipment_events` | `event_id`, `shipment_id`, `idempotency_key`, `event_type`, `from_status`, `to_status`, `payload`, `occurred_at` | Ghi audit sự kiện; `idempotency_key` unique trên toàn bảng |
| `outbox_messages` | `shipment_id`, `event_type`, `routing_key`, `payload` | Ghi envelope trong transaction, Publisher xử lý phát sau commit |

### 3.1. Thứ tự xử lý transaction

1. Kiểm tra UUID, body, key, JWT và JWT secret trước khi lấy DB client.
2. `BEGIN`, lấy `users.role` của tài khoản đang hoạt động và kiểm tra role `DRIVER`/`ADMIN`.
3. Tính `requestHash = SHA256(JSON.stringify({ actorId, shipmentId, newStatus, expectedVersion, reason: reason ?? null }))` từ body đã được Zod chuẩn hóa.
4. Dùng `pg_advisory_xact_lock(hashtext(key)::bigint)` để tuần tự hóa các request dùng cùng idempotency key.
5. Tra `shipment_events` theo key. Nếu đã có, so `shipment_id`, `event_type` và `requestHash`. So định danh UUID với `shipmentId.toLowerCase()` để hỗ trợ retry giữ nguyên UUID viết hoa. Hash tiếp tục dùng nguyên cách viết UUID trong request để tương thích với fingerprint đã lưu. Nếu khác lệnh, rollback và trả `409 IDEMPOTENCY_CONFLICT`.
6. Với key mới hoặc lệnh trùng khớp, chạy `SELECT current_status, version, driver_id FROM shipments WHERE id = $1 FOR UPDATE`. Không tồn tại → `404`.
7. Nếu actor là Driver, đối chiếu `drivers.user_id = actorId` với `shipments.driver_id`; Admin được miễn kiểm tra quan hệ phân công. Sai quyền → `403`.
8. Nếu lệnh trùng khớp và actor còn quyền trên vận đơn, đọc `Shipment` hiện tại, `COMMIT` và trả `200` trước khi kiểm tra version hoặc cạnh trạng thái. Trả kết quả kể cả khi vận đơn đã kết thúc. Không lặp lại cập nhật vận đơn, tài xế, lịch sử hoặc Outbox.
9. Với lệnh mới, kiểm tra `version === expectedVersion`, sau đó kiểm tra bảng `allowedNextStatuses`. Nếu lỗi → `409` và rollback.
10. `UPDATE shipments` thành `newStatus`, `version = version + 1`, `updated_at = CURRENT_TIMESTAMP`; đặt `delivered_at = CURRENT_TIMESTAMP` **chỉ** khi `newStatus = DELIVERED`, ngược lại `NULL`.
11. Nếu terminal và shipment có `driver_id`, cập nhật tài xế sang `AVAILABLE` chỉ khi `availability_status = BUSY`. Không cập nhật tài xế `OFFLINE` hoặc `AVAILABLE`.
12. Tạo `eventId` và `occurredAt`; ghi `shipment_events` và `outbox_messages` với cùng event; gọi `readShipment(client, shipmentId)`; `COMMIT` rồi trả `200`.
13. Khi có lỗi trước commit, thực hiện rollback và không để lại ghi dữ liệu một phần. Giải phóng client trong `finally`.

Response retry phản ánh dữ liệu hiện tại của vận đơn. Lệnh mới vẫn giữ cùng State Machine, ranh giới giao dịch, quy tắc rollback và hợp đồng sự kiện.

### 3.2. Xử lý đồng thời

- **Cùng key, cùng command:** advisory lock và unique idempotency key ngăn phát sinh thêm event/Outbox.
- **Cùng key, command khác:** so khớp request hash dẫn đến `409 IDEMPOTENCY_CONFLICT`.
- **Khác key, cùng shipment/version:** row lock `FOR UPDATE` khiến các lệnh lần lượt quan sát version sau commit; một lệnh đã lỗi thời sẽ nhận `409 VERSION_CONFLICT` và không ghi.
- PostgreSQL transaction là ranh giới nguyên tử cho shipment, driver, audit và Outbox; không dùng Redis làm nguồn xác thực trạng thái.

## 4. Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Actor as DRIVER/ADMIN
    participant API as Status Router
    participant DB as PostgreSQL
    participant Pub as Outbox Publisher
    participant MQ as RabbitMQ

    Actor->>API: PATCH status + JWT + Idempotency-Key
    API->>API: Validate UUID/body/key/JWT
    API->>DB: BEGIN; verify active user and role
    API->>DB: Advisory lock by key; lookup idempotency
    alt Key reused for another command
        API->>DB: ROLLBACK
        API-->>Actor: 409 IDEMPOTENCY_CONFLICT
    else New key or matching command
        API->>DB: SELECT shipment FOR UPDATE
        API->>DB: Check current shipment authorization
        alt Shipment missing or actor forbidden
            API->>DB: ROLLBACK
            API-->>Actor: 404 / 403
        else Authorized exact replay
            API->>DB: readShipment(); COMMIT
            API-->>Actor: 200 current Shipment (no writes)
        else New command with version or transition conflict
            API->>DB: ROLLBACK
            API-->>Actor: 409
        else Valid new command
            API->>DB: UPDATE shipment; optional release BUSY driver
            API->>DB: INSERT shipment_events + outbox_messages
            API->>DB: readShipment(); COMMIT
            API-->>Actor: 200 updated Shipment
            Pub->>DB: Read pending Outbox
            Pub->>MQ: Publish shipment.status.changed
            MQ-->>Pub: Publisher confirm
            Pub->>DB: Mark published
        end
    end
```

RabbitMQ hoặc consumer không đồng bộ xử lý không phải thành phần bắt buộc phải phản hồi xong mới trả HTTP `200` cho lệnh đã commit.

## 5. Ngoại lệ, bảo mật và phục hồi

| Tình huống | Response/xử lý | Bất biến | AC |
|---|---|---|---|
| Sai UUID, body, key hoặc thiếu failure reason | `400 INVALID_REQUEST` | Không ghi | `SS-AC-07` |
| Không có/không xác minh được JWT; user inactive | `401 UNAUTHORIZED` | Không ghi | `SS-AC-06` |
| Thiếu `JWT_SECRET` | `500 SERVER_CONFIG_ERROR` | Không ghi | `SS-AC-11` |
| Role sai; Driver không được gán | `403 FORBIDDEN` | Không ghi | `SS-AC-06` |
| Shipment không tồn tại | `404 NOT_FOUND` | Không ghi | `SS-AC-11` |
| Phiên bản cũ | `409 VERSION_CONFLICT` | Không ghi | `SS-AC-08` |
| Bỏ qua trạng thái, đổi từ terminal | `409 INVALID_TRANSITION` | Không ghi | `SS-AC-05` |
| Key trùng nhưng lệnh khác | `409 IDEMPOTENCY_CONFLICT` | Không ghi | `SS-AC-10` |
| DB connection unavailable | `503 DATABASE_UNAVAILABLE` | Không ghi | `SS-AC-11` |
| Câu lệnh DB lỗi trước commit | Rollback; `500 INTERNAL_ERROR` | Không ghi một phần | `SS-AC-11` |
| RabbitMQ tạm ngừng sau commit | Outbox giữ event để Publisher retry | Shipment đã commit không rollback | `SS-AC-13` |

Khi lỗi truy vấn, Status Router ghi thông điệp cố định `Update shipment status failed`. Log không kèm lỗi PostgreSQL gốc, stack trace, request body, lý do giao thất bại hoặc thông tin người nhận.

JWT được xác minh với `JWT_SECRET`, thuật toán `HS256`; claim `sub` phải là UUID. Role lấy từ bảng `users`, không lấy từ token claim tùy ý. API không tiết lộ nguyên văn lỗi SQL hoặc secret trong response. Việc bảo đảm idempotent ở consumer và chính sách retry/DLQ thuộc các feature Outbox/Notifications; không tạo quy trình DLQ mới trong Shipment Status.

## 6. Điểm triển khai và giới hạn thay đổi

| Mục tiêu | File/function | Phạm vi tác động |
|---|---|---|
| Validation, auth, state machine, idempotency, writes | `apps/core-api/src/status.ts` | File chính của feature; sửa tối thiểu theo task |
| Định dạng JSON Shipment | `apps/core-api/src/shipments.ts` – `readShipment()` | Dùng lại, không đổi cấu trúc response nếu chưa duyệt contract |
| PostgreSQL client | `apps/core-api/src/db.ts` | Dùng chung, không tạo transaction manager mới ngoài phạm vi |
| Đăng ký router | `apps/core-api/src/server.ts` | Chỉ rà soát routing, không đổi đường dẫn API |
| Event Publisher | `apps/core-api/src/outbox-publisher.ts` | Đọc để kiểm tra tích hợp, không sửa chính sách publish trong feature này |
| Schema/constraint | `database/migrations/001_initial_schema.sql` | Bảo toàn; mọi thay đổi phải được duyệt trước |
| API/Event contract | `docs/api/openapi.yaml`, `docs/api/event-contract.md` | Chỉ đối chiếu, không tự sửa |
| Automated tests | `apps/core-api/test/status.integration.ts` (file test dự kiến) | Kiểm thử với PostgreSQL test riêng, không tác động DB thật |

## 7. Thiết kế kiểm thử

| Acceptance Criteria | Cấp kiểm thử | Điều kiện/dữ liệu | Test case |
|---|---|---|---|
| `SS-AC-01` – `SS-AC-03` | API + DB integration | Shipment đã `ASSIGNED`, Driver `BUSY`, version tuần tự | `TC-UC03-01` |
| `SS-AC-04` | API + DB integration | `IN_TRANSIT`, reason hợp lệ; so `shipment_events.payload` | `TC-UC03-05`, `TC-UC07-01` |
| `SS-AC-05` | API + DB integration | Nhảy bước và terminal | `TC-UC03-02`, `TC-UC03-06` |
| `SS-AC-06` | API + auth integration | Driver khác, inactive, role Customer/Dispatcher, Admin | `TC-UC03-03` + role matrix |
| `SS-AC-07` | Request validation | Empty reason, extra keys, malformed UUID, key >128 | `TC-UC03-05` + schema tests |
| `SS-AC-08` | Concurrency integration | Hai PATCH cùng version, khác key | `TC-UC03-04` + concurrent requests |
| `SS-AC-09`, `SS-AC-10` | Idempotency integration | Retry key giống; reuse key khác payload/actor | `TC-UC03-07` |
| `SS-AC-11` | Resilience integration | Inject lỗi trước commit, pool không khả dụng | Rollback/DB-unavailable tests |
| `SS-AC-12` | DB integration | Driver `OFFLINE` khi shipment terminal | Offline-preservation test |
| `SS-AC-13` | DB/event contract | Row history + Outbox; event envelope và key | `TC-UC03-01` + event contract test |

### Kiểm thử hiệu năng (NFR04)

Kiểm thử tải API cập nhật trạng thái vận đơn ở mức 20–50 request/giây theo Test Plan. Đo độ trễ p95, throughput, tỷ lệ lỗi và xác minh dữ liệu sau ghi. Theo `NFR04` và `TC-NFR-04`, mục tiêu p95 là ≤ 250 ms.

Bài kiểm thử phải xác minh State Machine, `expectedVersion`, idempotency và tính nguyên tử giữa `shipments`, `drivers`, `shipment_events` và `outbox_messages` vẫn được duy trì khi có tải. Đây là tiêu chí nghiệm thu, không phải kết quả đo đã PASS.
Lệnh có thể chạy với source hiện có tại `apps/core-api`:

```powershell
npm ci
npm run build
npm test
```

`npm test` sử dụng `tsx --test test/*.test.ts`. **Chỉ coi Status API đã được kiểm chứng khi có assertion trực tiếp cho các Acceptance Criteria trong tài liệu này**. Nếu bổ sung file kiểm thử tích hợp riêng theo đề xuất `test/status.integration.ts`, cần chuẩn bị PostgreSQL test có migration và fixture, rồi chạy:

```powershell
npx tsx --test test/status.integration.ts
```

Lệnh cuối chỉ có thể chạy sau khi file test và môi trường kiểm thử đã được tạo; không được báo PASS khi chưa thực thi.
