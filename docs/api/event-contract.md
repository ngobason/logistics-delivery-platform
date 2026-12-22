# Event Contract – Logistics & Delivery Platform

> **Phạm vi:** Hợp đồng sự kiện nghiệp vụ của **Core Shipment & Dispatch** được phát qua **Transactional Outbox → RabbitMQ**.
> **Định dạng:** JSON, `schemaVersion = 1`.
> **Tài liệu liên quan:** [System Architecture](../architecture/System-Architecture.md) · [Functional Requirements](../requirements/FRD-Logistics-Delivery-Platform.md) · [REST API (OpenAPI)](openapi.yaml).

## 1. Mục đích và ranh giới

Tài liệu quy định hợp đồng giao tiếp bất đồng bộ giữa **Core Backend**, **Outbox Publisher** và các **consumer của sự kiện nghiệp vụ vận đơn**:

- Các loại sự kiện, thời điểm phát sinh, cấu trúc và ý nghĩa dữ liệu.
- Exchange, routing key, queue/binding liên quan đến sự kiện vận đơn.
- Quy tắc bảo đảm tính nhất quán, phát lại, chống xử lý trùng và tương thích phiên bản.

**Giới hạn phạm vi:** Hợp đồng này định nghĩa **ba loại sự kiện nghiệp vụ của Core**: `SHIPMENT_CREATED`, `DRIVER_ASSIGNED` và `SHIPMENT_STATUS_CHANGED`. Các sự kiện tọa độ GPS và tracking update tuân theo hợp đồng riêng. Hai yêu cầu thông báo nội bộ UC08 dùng hợp đồng tại Mục 7.1.

## 2. RabbitMQ topology và routing

| Thành phần | Giá trị / trách nhiệm |
|---|---|
| Message Broker | RabbitMQ |
| Business-event exchange | `logistics.events` |
| Exchange type | `topic` |
| Nội dung message | JSON theo Event Envelope ở Mục 3 |
| Producer | Outbox Publisher của Core Backend |
| Notification input queue | `logistics.notifications` |
| Binding từ exchange tới notification queue | `shipment.#` |

`shipment.#` là mẫu binding của topic exchange, nhận các routing key có tiền tố `shipment.` (bao gồm `shipment.created`, `shipment.assigned`, `shipment.status.changed`). Việc queue nhận một event **không có nghĩa** event đó chắc chắn phải tạo một thông báo gửi khách hàng; consumer phải áp dụng nghiệp vụ UC08.

| Event type | Routing key | Điều kiện phát sinh |
|---|---|---|
| `SHIPMENT_CREATED` | `shipment.created` | Tạo vận đơn thành công |
| `DRIVER_ASSIGNED` | `shipment.assigned` | Phân công tài xế hợp lệ |
| `SHIPMENT_STATUS_CHANGED` | `shipment.status.changed` | Chuyển trạng thái vận đơn hợp lệ |

Hộp thông báo Customer dùng các envelope hiện có của `SHIPMENT_STATUS_CHANGED` cho `PICKED_UP`, `IN_TRANSIT`, `DELIVERED` và envelope `NOTIFICATION_NEAR_DESTINATION` ở mục 7.1. Worker dùng event ID và mốc trên vận đơn để ghi inbox idempotent. Việc xử lý `IN_TRANSIT` chỉ tạo mục inbox.

**Quy tắc phân phối:** Producer publish vào exchange kèm routing key; exchange chuyển tới các queue dựa trên binding. Những nhóm consumer cần nhận độc lập cùng một event phải sử dụng queue/binding phù hợp, không cùng đọc một queue với kỳ vọng mỗi consumer đều nhận đủ các message.

## 3. Event Envelope – Cấu trúc chung

Mỗi **business event** có một JSON object theo cấu trúc:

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

| Trường | Kiểu dữ liệu | Ý nghĩa và nguyên tắc |
|---|---|---|
| `eventId` | UUID string | ID duy nhất của **lần phát sinh nghiệp vụ**, giữ nguyên khi retry/redelivery |
| `eventType` | String | Một trong ba loại event được định nghĩa ở Mục 4 |
| `schemaVersion` | Integer | Phiên bản cấu trúc contract; phiên bản hiện tại là `1` |
| `shipmentId` | UUID string | ID vận đơn liên quan |
| `shipmentVersion` | Integer | Phiên bản vận đơn **sau** thao tác nghiệp vụ; hỗ trợ kiểm tra thứ tự |
| `occurredAt` | ISO 8601 string | Thời điểm phát sinh sự kiện, sử dụng UTC |
| `data` | JSON object | Payload riêng của từng loại event |

**Phân biệt định danh:** `eventId` dùng để nhận diện bản thân sự kiện; `shipmentId` xác định vận đơn; `shipmentVersion` biểu diễn phiên bản trạng thái. `Idempotency-Key` của REST request là khái niệm khác, dùng để chống thực thi lặp thao tác HTTP.

## 4. Danh mục và payload sự kiện

### 4.1. `SHIPMENT_CREATED`

- **Routing key:** `shipment.created`
- **Trigger:** Một vận đơn mới đã được tạo và giao dịch đã commit thành công.
- **Ý nghĩa:** Thông báo sự tồn tại của vận đơn mới và trạng thái ban đầu.

| Trường trong `data` | Kiểu | Ý nghĩa |
|---|---|---|
| `trackingCode` | String | Mã theo dõi duy nhất của vận đơn |
| `customerId` | UUID string | ID của khách hàng tạo/sở hữu vận đơn |
| `status` | String | `CREATED` |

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

### 4.2. `DRIVER_ASSIGNED`

- **Routing key:** `shipment.assigned`
- **Trigger:** Dispatcher phân công tài xế hợp lệ và giao dịch đã commit.
- **Ý nghĩa:** Ghi nhận tài xế được gán và lần chuyển trạng thái sang `ASSIGNED`.

| Trường trong `data` | Kiểu | Ý nghĩa |
|---|---|---|
| `driverId` | UUID string | ID tài xế được phân công |
| `previousStatus` | String | `CREATED` |
| `newStatus` | String | `ASSIGNED` |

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

### 4.3. `SHIPMENT_STATUS_CHANGED`

- **Routing key:** `shipment.status.changed`
- **Trigger:** Một chuyển trạng thái hợp lệ của vận đơn đã được commit.
- **Ý nghĩa:** Cung cấp trạng thái trước/sau để các consumer xử lý theo nhu cầu riêng.

| Trường trong `data` | Kiểu | Ý nghĩa |
|---|---|---|
| `fromStatus` | String | Trạng thái trước chuyển đổi |
| `toStatus` | String | Trạng thái sau chuyển đổi |
| `actorId` | UUID string | ID tác nhân thực hiện thao tác |
| `reason` | String hoặc `null` | Lý do thay đổi nếu có; đặc biệt hữu ích khi giao thất bại |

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

Trường `reason` được dùng để ghi nhận nguyên nhân khi có, đặc biệt ở `FAILED_DELIVERY`. **`LATE_RISK` là cảnh báo, không phải một trạng thái mới của Shipment State Machine.** Việc phát sự kiện cảnh báo trễ riêng, nếu cần, phải có hợp đồng và routing được xác định rõ trước khi sử dụng.

## 5. Nguyên tắc phát sự kiện – Transactional Outbox

1. Core Backend kiểm tra quyền, dữ liệu và Business Rules.
2. Trong **cùng PostgreSQL transaction**, Core cập nhật `shipments`, ghi `shipment_events` và tạo bản ghi `outbox_messages` với `payload` là Event Envelope.
3. Khi transaction commit thành công, Outbox Publisher mới có dữ liệu hợp lệ để phát sang RabbitMQ.
4. Publisher đọc các bản ghi Outbox đến hạn và publish theo `routing_key` tương ứng tới `logistics.events`.
5. Publisher sử dụng **Publisher Confirm** và chỉ ghi nhận bản tin đã phát (`PUBLISHED`) sau khi Broker xác nhận phù hợp.
6. Nếu publish không thành công hoặc mất kết nối, bản ghi Outbox cho phép thử lại theo chính sách. Một event retry phải **giữ nguyên `eventId`**.

**Giới hạn bảo đảm:** Publisher Confirm chứng minh Broker đã xác nhận publish, **không** chứng minh consumer đã xử lý xong. Nếu Broker nhận message nhưng bước cập nhật Outbox thất bại, cùng một event có thể được phát lại. Do đó, downstream consumer **phải xử lý idempotent**.

## 6. Nguyên tắc tiêu thụ sự kiện

### 6.1. Idempotency và redelivery

- RabbitMQ có thể giao lại message khi consumer dừng trước ACK hoặc đường truyền gặp sự cố.
- Mỗi consumer dùng `eventId` để nhận biết event đã xử lý và tránh thực hiện tác động nghiệp vụ lặp lại.
- Cơ chế chống trùng phải phù hợp với tác động của consumer và đủ bền vững khi tiến trình khởi động lại; chỉ dựa vào bộ nhớ trong một tiến trình không đủ cho trường hợp phục hồi.
- Một event được phát lại **không được cấp `eventId` mới**.

### 6.2. Manual ACK và xử lý lỗi

- Consumer ACK chỉ sau khi đã hoàn tất các thao tác xử lý bắt buộc theo trách nhiệm của mình.
- Nếu consumer crash trước ACK, message có thể được redeliver; consumer phải xử lý an toàn.
- **Consumer crash không tự đồng nghĩa message phải vào DLQ.** Retry/backoff và DLQ là chính sách riêng dành cho lỗi xử lý cần được xác định trong thiết kế consumer (đặc biệt đối với Notification Worker).
- Lỗi gửi thông báo không được rollback một transaction vận đơn đã commit.

### 6.3. Thứ tự và phiên bản vận đơn

- `shipmentVersion` giúp nhận biết phiên bản của cùng một vận đơn, nhưng **không bảo đảm RabbitMQ luôn giao message theo thứ tự nghiệp vụ** khi có retry hoặc nhiều consumer.
- Consumer lưu hoặc cập nhật trạng thái của vận đơn phải kiểm tra phiên bản để tránh event cũ ghi đè trạng thái mới.
- Không suy diễn thứ tự giữa các vận đơn khác nhau chỉ từ `occurredAt`.

### 6.4. Mức bảo đảm giao nhận

Hợp đồng được thiết kế để hỗ trợ xử lý **at-least-once**: một event có thể được phát/giao nhiều lần; consumer phải làm cho **tác động nghiệp vụ** không bị lặp. Không mặc định tuyên bố *exactly-once delivery*.

## 7. Schema Versioning và mở rộng contract

- Consumer cần kiểm tra `schemaVersion` và `eventType` trước khi xử lý.
- Phiên bản hiện tại: `schemaVersion = 1`.
- Trường bổ sung theo hướng tương thích phải được mô tả và không phá vỡ các consumer hiện hữu.
- Khi thay đổi không tương thích, cần định nghĩa version mới và kế hoạch tương thích producer–consumer; không đổi âm thầm ý nghĩa của trường cũ.
- Khi thêm loại event, phải bổ sung: **trigger**, **routing key**, **envelope/payload**, **ngữ nghĩa**, **consumer liên quan**, và **quy tắc idempotency/ordering**.

### Các hợp đồng liên quan cần được quản lý riêng

| Luồng | Phạm vi hợp đồng cần mô tả | Lưu ý |
|---|---|---|
| **GPS ingestion** | Định danh sự kiện GPS, driver/session, tọa độ, thời gian, sequence, các routing/queue | Không mặc định dùng `shipmentVersion` như business event |
| **Tracking update** | Vị trí mới hợp lệ, thông tin định tuyến tới SSE, quy tắc quyền truy cập | Không dùng chung queue GPS consumer để kỳ vọng broadcast |
| **Customer notifications** | Điều kiện kích hoạt, lựa chọn kênh, chống gửi trùng, retry/backoff, DLQ | Queue nhận business event khác với kết quả gửi thông báo |
| **Late-risk notification** | Điều kiện phát cảnh báo, event/payload hoặc cách tiêu thụ sự kiện nguồn | `LATE_RISK` không phải `current_status` của vận đơn |

Các bảng trên xác định **phạm vi cần đặc tả**, không tự đặt tên exchange, routing key hay schema mới khi chưa có contract tương ứng.

### 7.1. Yêu cầu thông báo nội bộ UC08 v1

Outbox Publisher dùng exchange `logistics.events` và khai báo các binding chính xác dưới đây cho queue durable `logistics.notifications`. Ba routing key nghiệp vụ và binding `shipment.#` giữ nguyên.

| `eventType` | Routing key | Điều kiện ghi Outbox |
|---|---|---|
| `NOTIFICATION_NEAR_DESTINATION` | `notification.trigger.near_destination` | Vận đơn `IN_TRANSIT`, tài xế đang được phân công, điểm GPS hiện tại khớp định danh và lịch sử bền vững, tuổi điểm từ 0 đến 30 giây, khoảng cách địa lý đến điểm giao dưới 1.000 m |
| `NOTIFICATION_LATE_RISK` | `notification.trigger.late_risk` | ETA hợp lệ từ giao diện UC07 cho phiên bản vận đơn được đánh giá. Vận đơn chưa kết thúc, có hạn cam kết và `evaluateLateDelivery()` trả `lateRisk=true` |

Envelope gồm UUID `eventId`, `eventType`, `schemaVersion: 1`, UUID `shipmentId`, `shipmentVersion` nguyên không âm của snapshot quan sát, `occurredAt` là thời điểm đánh giá UTC và `data: {}`. Consumer từ chối trường ngoài envelope hoặc ngoài object `data`; thông tin liên hệ, lý do tự do và tọa độ không đi qua message. `shipmentVersion` phục vụ truy vết và không phải điều kiện so sánh ở lúc giao message.

Mỗi loại có tối đa một yêu cầu và một delivery trên một vận đơn. Helper ghi Outbox trong transaction của caller; ràng buộc duy nhất chặn đánh giá đồng thời hoặc đánh giá lại. Giữ các Outbox row của trigger trong suốt vòng đời chống trùng của vận đơn. Publisher phát lại cùng payload và `eventId`; Worker tái sử dụng xác định Customer, retry/DLQ, đối soát kết quả không chắc chắn và manual ACK. Worker ghi `SUPPRESSED` trước khi ACK khi trạng thái vận đơn không còn đủ điều kiện ngay trước lượt gọi provider, kể cả lượt retry. GPS/ETA chỉ là bằng chứng tại thời điểm đánh giá, không được tính lại lúc gửi.

Triển khai migration và consumer hỗ trợ v1 trước khi nối producer. Giao diện này dành cho caller nội bộ; các luồng đọc Shipment và Tracking không ghi Outbox.

## 8. Kiểm chứng hợp đồng

| Tiêu chí | Cách kiểm chứng |
|---|---|
| Event Envelope đúng trường và kiểu | Validate ba mẫu JSON, kiểm tra `schemaVersion`, UUID, UTC timestamp |
| Mapping sự kiện đúng | Đối chiếu `eventType`, `routing_key` và dữ liệu ghi trong `outbox_messages` |
| Transaction và Outbox nhất quán | Thử commit/rollback và kiểm tra bản ghi nghiệp vụ – lịch sử – Outbox |
| Broker xác nhận publish | Kiểm tra publisher confirm và trạng thái Outbox |
| Routing đúng | Publish từng event, kiểm tra queue có binding phù hợp nhận đúng message |
| Consumer xử lý trùng | Phát lại cùng `eventId`, kiểm tra không có tác động nghiệp vụ lặp |
| Consumer phục hồi | Dừng consumer trước ACK, khởi động lại và kiểm tra redelivery |
| Event đến sai thứ tự | Gửi phiên bản cũ sau phiên bản mới, kiểm tra không ghi đè trạng thái mới |
| Sai/không hỗ trợ schemaVersion | Consumer từ chối/xử lý an toàn theo chính sách rõ ràng, không đọc nhầm payload |
