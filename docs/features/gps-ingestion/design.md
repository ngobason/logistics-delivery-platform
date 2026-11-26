# GPS Ingestion – Technical Design

## 1. Ranh giới và trách nhiệm thành phần

GPS Ingestion được đặt tại Core API (Express/TypeScript). Endpoint xử lý yêu cầu đồng bộ cho đến khi nhận Publisher Confirm từ RabbitMQ; GPS Worker tiêu thụ sự kiện qua queue riêng ở bước bất đồng bộ. Thiết kế này tách lưu lượng GPS khỏi giao dịch trạng thái vận đơn và tránh khiến HTTP request phải chờ PostGIS/Redis.

| Thành phần | Trách nhiệm | Vị trí mã nguồn / giao tiếp |
|---|---|---|
| Core API Server | Khởi tạo JSON middleware và gắn GPS router | `apps/core-api/src/server.ts` |
| GPS Router | Xác thực, kiểm tra batch, hồ sơ tài xế, phân công và thời gian vận đơn; trả `202` hoặc lỗi | `apps/core-api/src/gps-routes.ts` – `gpsRouter` |
| GPS Contract | Zod strict schema, kiểu `GpsEvent`; chuẩn hóa timestamp | `apps/core-api/src/gps-contract.ts` |
| Tracking Authentication | Xác minh Bearer JWT, user đang hoạt động, role từ DB, lớp `ApiError` | `apps/core-api/src/tracking-auth.ts` – `authenticate()` |
| PostgreSQL Pool | Chỉ **đọc** `users`, `drivers`, `shipments` trong luồng Ingestion | `apps/core-api/src/db.ts`, `database/migrations/001_initial_schema.sql` |
| GPS Broker Adapter | Tạo kết nối, khai báo exchange/queue/binding, publish batch | `apps/core-api/src/gps-broker.ts` |
| Confirmed Publisher | Gắn `mandatory`, `persistent`, correlation header; chờ Confirm hoặc phát hiện `basic.return` | `apps/core-api/src/gps-publish.ts` – `publishGpsConfirmed()` |
| GPS Simulator | Sinh điểm, ghi buffer tệp, mô phỏng offline, duplicate, reverse và gửi lại | `apps/core-api/scripts/gps-simulator.ts` |
| GPS Worker | Xử lý dữ liệu và ACK, deduplication, lưu PostGIS/Redis, retry/DLQ | `apps/core-api/src/gps-worker.ts`, `gps-processor.ts`, `gps-retry.ts` – feature `gps-processing` |
| Tracking API | Đọc snapshot và phát SSE sau khi dữ liệu được xử lý | `apps/core-api/src/tracking-routes.ts` – feature `live-tracking` |

Không chuyển trực tiếp vị trí từ API đến Redis Pub/Sub hoặc SSE. Event GPS đi theo tuyến **HTTP → RabbitMQ → GPS Worker → PostgreSQL/Redis → Tracking**. Luồng này không dùng Transactional Outbox của Shipment Management.

## 2. Hợp đồng giao tiếp

### 2.1. HTTP Request/Response

| Operation | Route | Đầu vào | Quyền | Thành công |
|---|---|---|---|---|
| Submit Driver Locations | `POST /api/v1/drivers/me/locations` | Bearer JWT, JSON `{events: Point[1..100]}` | `DRIVER` có hồ sơ `drivers` và quyền gắn vận đơn | `202 {accepted, eventIds}` |

- `locationBatchSchema` là `z.strictObject({ events: z.array(locationSchema).min(1).max(100) })`; `locationSchema` cũng là `z.strictObject`.
- `eventId` và `shipmentId` là UUID; `shipmentId` được phép `null` hoặc không cung cấp.
- `latitude` `[-90,90]`; `longitude` `[-180,180]`; `speedKmh` (nếu khác `null`) `[0,9999.99]`; `heading` (nếu khác `null`) nguyên `[0,359]`; `sequenceNumber` nguyên `[0,Number.MAX_SAFE_INTEGER]`.
- `recordedAt` là ISO datetime có timezone, được chuẩn UTC bằng `new Date(value).toISOString()`, và không được vượt `Date.now() + 60_000` tại thời điểm kiểm tra.
- Payload không nhận các trường tùy tiện, đặc biệt `driverId`, `eventType`, `schemaVersion`, `receivedAt` từ phía client.
- Hợp đồng HTTP được mô tả trong `docs/api/API-Documentation.md`, phần GPS; schema thực thi tại `gps-contract.ts`. Nếu đồng bộ thêm vào `docs/api/openapi.yaml`, phải được duyệt như một công việc cập nhật hợp đồng riêng, không tự đổi endpoint hoặc payload trong task Ingestion.

Ví dụ yêu cầu:

```http
POST /api/v1/drivers/me/locations HTTP/1.1
Authorization: Bearer <JWT>
Content-Type: application/json

{"events":[{"eventId":"6fa85f64-5717-4562-b3fc-2c963f66afa6","shipmentId":null,"latitude":21.0285,"longitude":105.8542,"sequenceNumber":101,"recordedAt":"2026-11-30T09:20:00+07:00"}]}
```

Kết quả khi được Broker xác nhận:

```json
{
  "accepted": 1,
  "eventIds": ["6fa85f64-5717-4562-b3fc-2c963f66afa6"]
}
```

Các lỗi nghiệp vụ dùng `{code, message}`: `401 UNAUTHORIZED`, `403 FORBIDDEN`, `400 INVALID_REQUEST`, `409 SHIPMENT_CLOSED`; lỗi broker/dependency chưa xác nhận được publish dùng `503 SERVICE_UNAVAILABLE`. `202` không đợi Worker commit.

### 2.2. Sự kiện RabbitMQ

Một điểm GPS tạo **một message** `DRIVER_LOCATION_RECORDED`, schema version `1`:

```json
{
  "eventId": "6fa85f64-5717-4562-b3fc-2c963f66afa6",
  "eventType": "DRIVER_LOCATION_RECORDED",
  "schemaVersion": 1,
  "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
  "shipmentId": null,
  "receivedAt": "2026-11-30T02:20:01.000Z",
  "data": {
    "latitude": 21.0285,
    "longitude": 105.8542,
    "sequenceNumber": 101,
    "recordedAt": "2026-11-30T02:20:00.000Z"
  }
}
```

| Thành phần | Giá trị / quy tắc |
|---|---|
| Exchange | `logistics.events` – `topic`, durable |
| Routing key | `driver.location.recorded` |
| Queue Consumer | `tracking.locations` – durable, binding cùng routing key |
| Message properties | `contentType=application/json`, `messageId=eventId`, `persistent=true`, `mandatory=true` |
| Publisher channel | RabbitMQ `ConfirmChannel`; xác nhận thành công khi Broker ACK và message không bị `basic.return` |
| Correlation nội bộ | Header `x-gps-publish-id` do publisher sinh cho mỗi lần publish để ghép returned message với Promise đang chờ |
| Timeout confirm | 5 giây cho mỗi publish; lỗi confirm, return, channel close đều không được phát `202` |
| Message envelope | `eventId`, `eventType`, `schemaVersion`, `driverId`, `shipmentId`, `receivedAt`, `data` |

`driverId` xuất phát từ `drivers.id` đã xác minh qua `users.id`; `shipmentId` không có giá trị thì được ghi `null`; `receivedAt` là timestamp server của request; `data` chỉ chứa các trường tọa độ, vận tốc, hướng, sequence, thời điểm ghi nhận (các trường tùy chọn chỉ có mặt khi client cung cấp). **Không** thêm `shipmentVersion` hoặc `occurredAt` vốn thuộc business event của vận đơn.

Queue `tracking.locations.retry.1/.2/.3` và `tracking.locations.dead` được khai báo trong adapter để GPS Processing dùng, nhưng logic tiêu thụ/retry/ACK thuộc feature GPS Processing. Không sử dụng `logistics.notifications` cho điểm GPS.

## 3. Dữ liệu, truy vấn và tính nhất quán

### 3.1. Truy vấn phía Ingestion

1. `authenticate(req)` xác minh JWT và đọc vai trò từ `users` với `is_active = TRUE`.
2. Tra cứu `SELECT id FROM drivers WHERE user_id = $1` bằng `actor.id`; không chấp nhận driver profile vắng mặt.
3. Từ toàn bộ batch, lấy **tập** `shipmentId` khác `null`; truy vấn `shipments` theo các ID và `driver_id` bằng driver vừa xác lập.
4. Với từng điểm đã gắn vận đơn, xác nhận tồn tại trong tập hợp trả về và kiểm tra timestamp trong vòng đời.

| Trạng thái / điều kiện | Giới hạn thời gian `recordedAt` |
|---|---|
| Mọi vận đơn được gán | Không được trước `shipments.created_at` |
| `DELIVERED` | Không được sau `shipments.delivered_at` |
| `FAILED_DELIVERY` | Không được sau `shipments.updated_at` |
| Các trạng thái chưa kết thúc | Không có giới hạn trên riêng theo vòng đời ngoài quy tắc tối đa +60 giây tương lai |

Khi `shipmentId` vắng mặt hoặc `null`, không kiểm tra quan hệ với vận đơn; điểm vẫn được gắn `driverId` của người gửi. Không có quy tắc bắt `availability_status=BUSY` đối với việc gửi điểm không gắn vận đơn.

### 3.2. Ghi nhận dữ liệu và ranh giới giao dịch

- GPS Router không mở transaction cập nhật và không ghi `shipments`, `shipment_events`, `outbox_messages`, `driver_location_history`, `gps_processed_events`, `driver_latest_locations` hoặc Redis.
- RabbitMQ publish được xác nhận độc lập với PostgreSQL. Không có distributed transaction giữa Broker và DB; không có rollback toàn batch khi một số publish đã nhận confirm.
- Một request hợp lệ có thể chứa lại cùng `eventId` trong hoặc giữa nhiều lần gửi. Ingestion không loại trùng ở HTTP; GPS Processing dùng `gps_processed_events.event_id` duy nhất toàn cục để chống ghi trùng; `driver_latest_locations` chỉ nhận điểm mới hơn theo `recordedAt`, sau đó `sequenceNumber`.
- Khi API nhận được `202`, các message được Broker nhận cho xử lý bất đồng bộ; thời điểm có dữ liệu trong lịch sử phụ thuộc Worker. Khi API nhận `503`, client giữ nguyên toàn bộ lô chưa được xác nhận ở cấp HTTP và retry với chính các ID cũ.
- `receivedAt` do server gán không dùng thay `recordedAt` để so sánh thứ tự hành trình.

### 3.3. Tính nhất quán của bộ đệm offline

Simulator dùng JSON buffer cục bộ, ghi ra tệp `.tmp` rồi `rename` để thay thế. Mỗi điểm được lưu **trước** khi gửi, một batch gửi tối đa 100 điểm; chỉ sau `response.ok` mới xóa các điểm vừa gửi và lưu buffer mới. Khi khởi động lại, đọc buffer và validate từng khối để không mất dữ liệu. Bộ đệm của một vận đơn không được dùng cho vận đơn khác; giới hạn 5.000 điểm chờ. Có thể mô phỏng gửi trùng (`--duplicate`) và đảo thứ tự (`--reverse`) để kiểm chứng khả năng phục hồi.

Lưu buffer trên thiết bị/Simulator không thay thế trách nhiệm của ứng dụng mobile thực tế nếu sau này có client riêng. Không mô tả tính năng offline cho frontend web chưa được đặc tả như một điểm triển khai Ingestion.

## 4. Luồng xử lý

```mermaid
sequenceDiagram
    actor Driver as Driver / GPS Simulator
    participant API as GPS Router (Core API)
    participant Auth as JWT + PostgreSQL
    participant Broker as RabbitMQ ConfirmChannel
    participant Worker as GPS Worker (async)

    Driver->>API: POST /api/v1/drivers/me/locations + JWT + events
    API->>Auth: authenticate; map user -> driver
    Auth-->>API: role DRIVER, driverId
    API->>API: validate toàn bộ batch và future timestamp
    API->>Auth: đối chiếu shipmentId, driverId, lifecycle
    Auth-->>API: các vận đơn được gán và mốc thời gian
    alt Yêu cầu không hợp lệ
        API-->>Driver: 400 / 401 / 403 / 409
    else Dữ liệu hợp lệ
        API->>API: tạo event envelope + receivedAt
        loop Mỗi điểm (publish có thể song song)
            API->>Broker: persistent + mandatory + messageId
            Broker-->>API: publisher confirm hoặc return/error
        end
        alt Tất cả publish được xác nhận
            API-->>Driver: 202 {accepted, eventIds}
            Broker-->>Worker: giao message bất đồng bộ
        else Có publish không được xác nhận
            API-->>Driver: 503 SERVICE_UNAVAILABLE
            Note over Driver,Broker: Có thể Broker đã nhận một phần message; retry cùng eventId
        end
    end
```

### Chi tiết Publisher Confirm

- Adapter `connectGpsBroker()` thiết lập Exchange, Queue, DLQ và retry queues; quản lý kết nối ConfirmChannel dùng chung.
- `publishLocations(events)` phát từng sự kiện bằng `Promise.all()`. Mỗi `publishGpsConfirmed()` đăng ký một ID publish và Promise chờ callback confirm; có listener `return` chung cho channel, timeout 5 giây và xử lý channel close.
- Nếu `basic.return` xảy ra do mandatory route không tồn tại, publish không được coi là thành công dù Broker có ACK.
- Lỗi publish làm hủy publisher dùng chung để lần yêu cầu sau thiết lập kết nối mới. Message đã được broker nhận có thể vẫn tồn tại; client bắt buộc giữ nguyên ID khi retry.

## 5. Ngoại lệ, bảo mật và khả năng phục hồi

| Tình huống | Xử lý | Bất biến | Yêu cầu / AC |
|---|---|---|---|
| JWT thiếu/sai/hết hạn hoặc user không hoạt động | `401 UNAUTHORIZED`, không publish | Không suy danh tính từ body | `GI-REQ-01` / `GI-AC-02` |
| Role sai hoặc không có driver profile | `403 FORBIDDEN` | Không gửi thay tài xế khác | `GI-REQ-01`, `GI-REQ-02` / `GI-AC-02` |
| Point sai schema, batch sai kích thước, timestamp vượt +60s | `400 INVALID_REQUEST`; validate trước publish | Không publish một phần do validation | `GI-REQ-03`, `GI-REQ-04` / `GI-AC-04`, `GI-AC-05` |
| Gắn với shipment không được phân công | `403 FORBIDDEN` | `driverId` xác lập từ DB | `GI-REQ-05` / `GI-AC-06` |
| Điểm ngoài vòng đời shipment | `409 SHIPMENT_CLOSED` | Không sửa lịch sử của đơn bằng điểm sai khoảng thời gian | `GI-REQ-06` / `GI-AC-07` |
| Broker unavailable/confirm timeout/unroutable | `503 SERVICE_UNAVAILABLE`; client retry cùng ID | Không trả `202` khi thiếu confirm; Consumer dedup sau retry | `GI-REQ-08`, `GI-REQ-10` / `GI-AC-09` |
| Mất kết nối phía client | Buffer cục bộ, gửi bù từng batch | Không tái tạo ID hoặc thời gian cho điểm đã ghi nhận | `GI-REQ-11` / `GI-AC-10` |
| Consumer crash/redelivery/đến muộn | GPS Processing retry/dedup/check newer | Không nhân đôi history; Redis không lùi thời gian | `GI-REQ-12` / `GI-AC-11` |

Bảo mật: không nhận Bearer token qua query string, không ghi token vào log/test fixture, không dựa vào role/driver ID từ client. Thông điệp nội bộ phải có trường định danh đầy đủ; không ghi tọa độ hoặc payload cá nhân vào log công khai ngoài yêu cầu chẩn đoán được phê duyệt.

## 6. Điểm triển khai và giới hạn thay đổi

| Mục đích | File / Function | Giới hạn |
|---|---|---|
| Schema input/event | `src/gps-contract.ts` – `locationSchema`, `locationBatchSchema`, `gpsEventSchema` | Không tự đổi giới hạn, field hoặc schemaVersion |
| JWT/RBAC | `src/tracking-auth.ts` – `authenticate()` | Không tạo auth endpoint/token issuance mới; không nới vai trò |
| HTTP và kiểm tra quyền gắn vận đơn | `src/gps-routes.ts` – `gpsRouter.post()` | Không ghi dữ liệu GPS hay chạm các route Shipment Status |
| Broker topology và batch publisher | `src/gps-broker.ts` – `connectGpsBroker()`, `publishLocations()` | Không thay exchange, routing key, queue, retry topology |
| Publisher Confirm | `src/gps-publish.ts` – `publishGpsConfirmed()` | Không bỏ mandatory/persistent/timeout hoặc chấp nhận unroutable ACK |
| Simulator offline | `scripts/gps-simulator.ts` | Không xóa buffer trước khi HTTP thành công; không sinh ID mới cho retry |
| Server route registration | `src/server.ts` | Không tạo API trùng hoặc đổi đường dẫn |
| Test contract | `test/gps-contract.test.ts` | Bổ sung test schema, không thay định nghĩa hợp đồng |
| Test môi trường thật | `test/gps.integration.ts`, `test/compose.yaml` | Dùng DB/Broker/Redis kiểm thử tách biệt; không đụng volume môi trường phát triển |

Các đường dẫn `src/...`, `test/...`, `scripts/...` ở bảng trên nằm dưới `apps/core-api/`. Luồng Consumer được đặc tả và kiểm thử đầy đủ trong feature `gps-processing`; thay đổi consumer không được gộp vào task sửa HTTP Ingestion nếu không được giao.

## 7. Thiết kế kiểm thử

| Acceptance Criteria | Kỹ thuật | Dữ liệu / môi trường | Test ID |
|---|---|---|---|
| `GI-AC-01`, `GI-AC-08` | Integration HTTP → RabbitMQ, kiểm tra envelope và response | Driver + shipment test, RabbitMQ thật | `TC-UC04-01`, `GI-TC-02` (bổ sung nếu thiếu) |
| `GI-AC-02`, `GI-AC-03`, `GI-AC-06` | Security/validation integration | JWT thiếu/sai/role khác, profile khác; forged field, shipment khác | `TC-UC04-03`, `TC-UC04-05`, `TC-SEC-01`, `TC-SEC-03` |
| `GI-AC-04`, `GI-AC-05` | Unit schema và HTTP boundary | Batch 0/1/100/101; sai tọa độ, sequence, thời gian | `TC-UC04-02`, `TC-UC04-03`, `TC-UC04-04` |
| `GI-AC-07` | Integration với mốc vòng đời | Shipment trước tạo/đã kết thúc; event ghi nhận hợp lệ trước kết thúc | `TC-UC04-06` |
| `GI-AC-09` | Integration Broker failure / unroutable | Broker bị dừng, queue unbind, confirm timeout | `GI-TC-01` (bổ sung nếu thiếu) |
| `GI-AC-10` | Simulator offline/restart | Buffer tệp thử nghiệm, duplicate/reverse | `TC-UC04-09` |
| `GI-AC-11`, `GI-AC-12` | Integration giữa Broker/Worker/DB/Redis | Event trùng/sai thứ tự, Worker tắt khi API trả 202 | `TC-UC04-07`, `TC-UC04-08`, `TC-UC04-10` |
| `GI-AC-13` | Load test không pha trộn lỗi 4xx do payload | Tải 1.000 event/s, đo p95, tỷ lệ lỗi | `TC-NFR-01`, `TC-NFR-02`, `TC-NFR-07` |

Các bài test được phân loại theo kỹ thuật và yêu cầu, **không tự suy ra PASS** từ việc source có test. `GI-TC-01/02` là tên kiểm thử bổ sung cục bộ khi kiểm tra thấy chưa được bao phủ; không phải mã Test Case đã có trong `docs/testing/Test-Cases.md`.
