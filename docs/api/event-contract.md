# Event Contract – Logistics & Delivery Platform

## 1. Tổng quan

**Message Broker:** RabbitMQ

**Exchange:** `logistics.events`

**Exchange Type:** `topic`

**Định dạng dữ liệu:** JSON

**Mục đích:** Chuẩn hóa dữ liệu trao đổi bất đồng bộ giữa Core Backend và các Event Consumers.

## 2. Event Envelope

Tất cả sự kiện nghiệp vụ sử dụng cấu trúc chung:

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440001",
  "eventType": "SHIPMENT_CREATED",
  "schemaVersion": 1,
  "shipmentId": "550e8400-e29b-41d4-a716-446655440002",
  "shipmentVersion": 0,
  "occurredAt": "2026-10-22T10:00:00Z",
  "data": {}
}
```

| Trường | Kiểu dữ liệu | Ý nghĩa |
|---|---|---|
| `eventId` | UUID | Định danh sự kiện duy nhất |
| `eventType` | String | Loại sự kiện nghiệp vụ |
| `schemaVersion` | Integer | Phiên bản cấu trúc Event Contract |
| `shipmentId` | UUID | Vận đơn liên quan |
| `shipmentVersion` | Integer | Phiên bản vận đơn sau thao tác |
| `occurredAt` | ISO 8601 | Thời điểm xảy ra sự kiện, UTC |
| `data` | Object | Dữ liệu riêng của từng loại sự kiện |

## 3. Event Definitions

### 3.1. SHIPMENT_CREATED

**Routing Key:** `shipment.created`

**Trigger:** Tạo vận đơn thành công.

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440001",
  "eventType": "SHIPMENT_CREATED",
  "schemaVersion": 1,
  "shipmentId": "550e8400-e29b-41d4-a716-446655440002",
  "shipmentVersion": 0,
  "occurredAt": "2026-10-22T10:00:00Z",
  "data": {
    "trackingCode": "SHP-000001",
    "customerId": "550e8400-e29b-41d4-a716-446655440003",
    "status": "CREATED"
  }
}
```

### 3.2. DRIVER_ASSIGNED

**Routing Key:** `shipment.assigned`

**Trigger:** Dispatcher phân công tài xế thành công.

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440004",
  "eventType": "DRIVER_ASSIGNED",
  "schemaVersion": 1,
  "shipmentId": "550e8400-e29b-41d4-a716-446655440002",
  "shipmentVersion": 1,
  "occurredAt": "2026-10-22T10:05:00Z",
  "data": {
    "driverId": "550e8400-e29b-41d4-a716-446655440005",
    "previousStatus": "CREATED",
    "newStatus": "ASSIGNED"
  }
}
```

### 3.3. SHIPMENT_STATUS_CHANGED

**Routing Key:** `shipment.status.changed`

**Trigger:** Trạng thái vận đơn được cập nhật hợp lệ.

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440006",
  "eventType": "SHIPMENT_STATUS_CHANGED",
  "schemaVersion": 1,
  "shipmentId": "550e8400-e29b-41d4-a716-446655440002",
  "shipmentVersion": 2,
  "occurredAt": "2026-10-22T10:15:00Z",
  "data": {
    "fromStatus": "ASSIGNED",
    "toStatus": "PICKED_UP",
    "actorId": "550e8400-e29b-41d4-a716-446655440005",
    "reason": null
  }
}
```

Trường `reason` được sử dụng khi cần ghi nhận nguyên nhân thay đổi trạng thái, đặc biệt với `FAILED_DELIVERY`.

## 4. RabbitMQ Routing

### GPS telemetry extension (UC04–05)

GPS uses a separate envelope because unassigned drivers have no shipment version.
Exchange `logistics.events`, routing key `driver.location.recorded`, queue `tracking.locations`.

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440001",
  "eventType": "DRIVER_LOCATION_RECORDED",
  "schemaVersion": 1,
  "driverId": "550e8400-e29b-41d4-a716-446655440005",
  "shipmentId": "550e8400-e29b-41d4-a716-446655440002",
  "receivedAt": "2026-10-29T03:00:01.000Z",
  "data": {
    "latitude": 21.0285,
    "longitude": 105.8542,
    "speedKmh": 25,
    "heading": 278,
    "sequenceNumber": 1,
    "recordedAt": "2026-10-29T03:00:00.000Z"
  }
}
```

`shipmentId` is nullable. Device-generated `eventId` is immutable across retries;
`receivedAt` is assigned by the API. Events are persistent and publisher confirmed.
The worker batches up to 50 events/250ms, commits global deduplication + PostGIS
history + durable latest state in one transaction, then projects to Redis with an
atomic timestamp/sequence check. Manual ACK follows both stores. Schema-invalid
messages are dead-lettered immediately to `tracking.locations.dead`. Processing
failures use durable retry queues with 2s/4s/8s TTLs, returning each message to the
GPS queue. After four failed deliveries the original payload goes to the DLQ.
Each replacement is publisher-confirmed before ACK of the original. If the broker
cannot confirm it, the channel closes for redelivery and reconnects after 3 seconds.
See [GPS reliability notes](../gps-reliability.md) for recovery and batch behavior.

See [GPS runbook](../gps-reliability.md) and [Tracking OpenAPI](tracking-openapi.yaml).

| Event Type | Exchange | Routing Key |
|---|---|---|
| `SHIPMENT_CREATED` | `logistics.events` | `shipment.created` |
| `DRIVER_ASSIGNED` | `logistics.events` | `shipment.assigned` |
| `SHIPMENT_STATUS_CHANGED` | `logistics.events` | `shipment.status.changed` |

Các Consumers đăng ký nhận sự kiện thông qua Queue và Binding Key phù hợp.

## 5. Quy tắc xử lý sự kiện

### 5.1. Transactional Outbox

- Core Backend cập nhật dữ liệu `shipments`, ghi `shipment_events` và tạo `outbox_messages` trong cùng Database Transaction.
- Sau khi transaction commit, Outbox Publisher phát sự kiện tới RabbitMQ.
- `outbox_messages.payload` chứa Event Envelope.
- `outbox_messages.event_type` và `routing_key` tương ứng với loại sự kiện.
- Publisher sử dụng Publisher Confirm và chỉ đánh dấu `PUBLISHED` khi RabbitMQ xác nhận.

### 5.2. Idempotency

- Mỗi sự kiện có `eventId` duy nhất.
- Sự kiện được gửi lại phải giữ nguyên `eventId`.
- Consumers phải nhận biết và xử lý an toàn các sự kiện trùng.
- `Idempotency-Key` từ REST API dùng để chống thực thi lại cùng một yêu cầu nghiệp vụ; `eventId` dùng để định danh sự kiện được phát.

### 5.3. Message Acknowledgement

- RabbitMQ sử dụng Manual ACK.
- Consumer chỉ gửi ACK sau khi hoàn thành các thao tác xử lý bắt buộc.
- Nếu Consumer bị dừng trước ACK, RabbitMQ có thể giao lại message.
- Việc xử lý lại không được tạo tác động nghiệp vụ trùng lặp.

### 5.4. Event Ordering

- `shipmentVersion` hỗ trợ nhận biết thứ tự thay đổi của cùng một vận đơn.
- Consumer không giả định các sự kiện luôn đến đúng thứ tự.
- Khi cập nhật trạng thái được lưu cục bộ, Consumer phải kiểm tra phiên bản để tránh sự kiện cũ ghi đè dữ liệu mới.

### 5.5. Schema Versioning

- Mọi sự kiện có `schemaVersion`.
- Phiên bản ban đầu là `1`.
- Consumer kiểm tra phiên bản trước khi xử lý.
- Các thay đổi không tương thích phải được quản lý bằng phiên bản contract mới.
