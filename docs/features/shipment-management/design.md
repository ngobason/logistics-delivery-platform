# Shipment Management – Technical Design

## 1. Kiến trúc chức năng

Shipment Management là một phần của Core API (Node.js, Express, TypeScript). Chức năng sử dụng PostgreSQL/PostGIS làm nguồn dữ liệu chuẩn và PostgreSQL transaction để bảo toàn tính nhất quán giữa vận đơn, lịch sử sự kiện và Outbox. Giao tiếp REST sử dụng JSON và JWT Bearer.

| Thành phần | Trách nhiệm | Mã nguồn |
|---|---|---|
| Shipment Create Router | Xác thực, kiểm tra yêu cầu, phân quyền và tạo vận đơn | `apps/core-api/src/shipments.ts` |
| Shipment List Router | Lọc, phân trang và truy vấn danh sách theo quyền | `apps/core-api/src/shipments-list.ts` |
| Shipment Read Router | Kiểm tra quyền đối tượng, trả chi tiết | `apps/core-api/src/shipments-read.ts` |
| Shipment Mapper | Truy vấn và chuyển dữ liệu DB thành đối tượng `Shipment` | `readShipment()` trong `shipments.ts` |
| Database Pool | Quản lý kết nối PostgreSQL | `apps/core-api/src/db.ts` |
| HTTP Server | Đăng ký các router | `apps/core-api/src/server.ts` |
| Outbox Publisher | Phát sự kiện sau khi transaction đã commit | `apps/core-api/src/outbox-publisher.ts` |

Chức năng ghi và tra cứu vận đơn không thực hiện trực tiếp publish RabbitMQ trong vòng đời HTTP request. Outbox Publisher xử lý phát sự kiện độc lập.

## 2. REST API

| Operation | Endpoint | Quyền | Thành công |
|---|---|---|---|
| Create Shipment | `POST /api/v1/shipments` | `CUSTOMER`, `DISPATCHER` | `201 Shipment` |
| List Shipments | `GET /api/v1/shipments` | `CUSTOMER`, `DRIVER` có hồ sơ, `DISPATCHER`, `ADMIN` | `200 {data,total,limit,offset,role}` |
| Reverse Geocoding | `GET /api/v1/geocode/reverse` | `CUSTOMER`, `DISPATCHER` | `200 {address}` hoặc lỗi theo [OpenAPI](../../api/openapi.yaml) |
| Get Shipment | `GET /api/v1/shipments/{shipmentId}` | Chủ vận đơn, tài xế được gán, `DISPATCHER`, `ADMIN` | `200 Shipment` |

Tất cả các operation yêu cầu `Authorization: Bearer <JWT>`. Tạo vận đơn yêu cầu thêm `Idempotency-Key` và body `CreateShipmentRequest`. Response tạo dùng `ShipmentCreateOrListResult`, dựa trên schema `Shipment`. Response chi tiết dùng `ShipmentRead`. Phần tử danh sách dùng `ShipmentRead` và giữ các trường bắt buộc của danh sách.

[Reverse Geocoding trong OpenAPI](../../api/openapi.yaml#L598) nhận query `lat` và `lon`, trả `{address}` khi thành công hoặc `{code,message}` khi có lỗi.

### 2.1. Cấu trúc đối tượng Shipment

Các thuộc tính API chính:

```text
id, trackingCode, customerId, driverId,
recipientName, recipientPhone,
pickup: { address, coordinates: { latitude, longitude } },
dropoff: { address, coordinates: { latitude, longitude } },
weightKg, currentStatus,
estimatedDeliveryAt, promisedDeliveryAt, lateRisk, version,
createdAt, updatedAt, deliveredAt
```

Các trường thời gian được xuất thành chuỗi ISO 8601 khi có giá trị, nếu không có thì trả `null` theo schema. Trọng lượng từ PostgreSQL `NUMERIC` được chuyển thành number. Tọa độ được lấy bằng `ST_X/ST_Y` trên hình học PostGIS.

## 3. Xác thực và phân quyền

1. Đọc `JWT_SECRET` từ cấu hình môi trường; xác minh JWT bằng thuật toán `HS256`.
2. Kiểm tra claim `sub` có định dạng UUID.
3. Đối chiếu `sub` với bảng `users`, yêu cầu `is_active = true`.
4. Áp dụng quyền theo endpoint:
   - Create: `CUSTOMER` tạo cho mình; `DISPATCHER` chỉ định `customerId`.
   - List: `CUSTOMER` lọc theo `shipments.customer_id = sub`. `DRIVER` lọc theo driver profile của `sub`. `DISPATCHER` và `ADMIN` có phạm vi toàn hệ thống.
   - Read: `ADMIN`/`DISPATCHER` được xem; `CUSTOMER` có `customer_id = sub`; `DRIVER` có `drivers.user_id = sub` và `drivers.id = shipments.driver_id`.

JWT được **xác minh**, không được cấp phát bởi Shipment Management. Tài khoản không hoạt động bị từ chối tại backend.

## 4. Kiểm tra dữ liệu đầu vào

Sử dụng Zod `strictObject` cho request tạo vận đơn và các đối tượng địa điểm/tọa độ. Các chuỗi người nhận và địa chỉ được trim; kiểm tra chiều dài, latitude [-90, 90], longitude [-180, 180], `weightKg > 0`. `promisedDeliveryAt` tùy chọn, cho phép `null` hoặc chuỗi ISO datetime có offset. Các thuộc tính không khai báo bị loại bỏ bằng lỗi validation, không được âm thầm ghi vào database.

`shipmentId` của GET chi tiết phải là UUID. Tham số `status` của danh sách thuộc một trong sáu trạng thái. `limit` và `offset` chỉ nhận chuỗi chữ số nguyên không âm dạng chuẩn; `limit` từ 1 đến 100 (mặc định 20), `offset` từ 0 đến 2147483647 (mặc định 0).

Trọng lượng được lưu bằng `NUMERIC(10,2)`. Giá trị dương làm tròn về 0 vi phạm constraint hiện hữu, trả `500 INTERNAL_ERROR` và rollback thay đổi của request. Validation HTTP vẫn yêu cầu số dương.

## 5. Thiết kế dữ liệu

### 5.1. Bảng `shipments`

Các cột được thao tác trực tiếp trong luồng tạo:

| Nhóm dữ liệu | Cột |
|---|---|
| Định danh | `id` UUID, `tracking_code` UNIQUE |
| Quan hệ | `customer_id` → `users.id`, `driver_id` → `drivers.id` (nullable) |
| Thông tin người nhận | `recipient_name`, `recipient_phone`, `weight_kg` |
| Điểm lấy/giao | `pickup_address`, `dropoff_address`, `pickup_geom`, `dropoff_geom` (`GEOGRAPHY(POINT,4326)`) |
| Vòng đời | `current_status`, `version`, `late_risk`, `estimated_delivery_at`, `promised_delivery_at`, `delivered_at` |
| Thời điểm | `created_at`, `updated_at` |

Khi tạo, PostgreSQL tự cấp UUID và giá trị mặc định `CREATED`, `version=0`, `late_risk=false`; `driver_id` và `delivered_at` chưa có giá trị. Mã tracking có dạng `LGS-<milliseconds>-<8 hexadecimal uppercase>`; ràng buộc UNIQUE là lớp bảo vệ cuối cùng.

Tọa độ được ghi bằng `ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography`. Thứ tự `longitude, latitude` tại `ST_MakePoint` khác thứ tự trường JSON `latitude, longitude`.

### 5.2. Bảng `shipment_events`

Ghi một bản ghi khi tạo vận đơn: `event_id` UUID, `shipment_id`, `idempotency_key` UNIQUE, `event_type='SHIPMENT_CREATED'`, `from_status=NULL`, `to_status='CREATED'`, `occurred_at`, `payload` JSONB. `payload` chứa `requestHash` và dữ liệu nghiệp vụ của sự kiện.

### 5.3. Bảng `outbox_messages`

Ghi một bản ghi Outbox với `shipment_id`, `event_type='SHIPMENT_CREATED'`, `routing_key='shipment.created'` và `payload` JSONB theo event envelope:

```json
{
  "eventId": "550e8400-e29b-41d4-a716-446655440001",
  "eventType": "SHIPMENT_CREATED",
  "schemaVersion": 1,
  "shipmentId": "550e8400-e29b-41d4-a716-446655440002",
  "shipmentVersion": 0,
  "occurredAt": "2026-10-22T10:00:00Z",
  "data": {
    "trackingCode": "LGS-1790000000000-AC24E3F1",
    "customerId": "550e8400-e29b-41d4-a716-446655440003",
    "status": "CREATED"
  }
}
```

Dữ liệu và kiểu cột dựa trên `database/migrations/001_initial_schema.sql`. Event envelope được quy định chung bởi hợp đồng sự kiện nghiệp vụ.

## 6. Transaction tạo vận đơn và Idempotency

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant API as Shipment Create Router
    participant DB as PostgreSQL
    participant Outbox as Outbox Publisher
    participant MQ as RabbitMQ
    Client->>API: POST /api/v1/shipments + JWT + Idempotency-Key
    API->>API: Kiểm tra schema và JWT
    API->>DB: BEGIN transaction
    API->>DB: Kiểm tra user, role và Customer
    API->>DB: Advisory lock theo Idempotency-Key
    API->>DB: Tra cứu shipment_events.idempotency_key
    alt Khóa đã tồn tại, cùng requestHash
        DB-->>API: shipment_id
        API->>DB: Đọc Shipment và COMMIT
        API-->>Client: 201 Shipment đã tạo trước đó
    else Khóa đã tồn tại, khác requestHash
        API->>DB: ROLLBACK
        API-->>Client: 409 IDEMPOTENCY_CONFLICT
    else Lệnh mới
        API->>DB: INSERT shipments
        API->>DB: INSERT shipment_events
        API->>DB: INSERT outbox_messages
        API->>DB: COMMIT
        API-->>Client: 201 Shipment mới
    end
    Note over DB,Outbox: Sau khi transaction đã commit
    Outbox->>DB: Đọc Outbox cần phát
    Outbox->>MQ: Publish shipment.created
```

**Cơ chế chống trùng:**

- `Idempotency-Key` được trim và giới hạn tối đa 128 ký tự.
- `requestHash` là SHA-256 của JSON gồm `actorId`, `customerId` đã xác định và `body` đã qua Zod parsing.
- `pg_advisory_xact_lock(hashtext(key)::bigint)` tuần tự hóa các request đồng thời dùng cùng khóa.
- `shipment_events.idempotency_key` có UNIQUE để đảm bảo tính toàn vẹn ở tầng lưu trữ.
- Nếu trùng khóa và cùng requestHash, đọc lại vận đơn và trả `201` mà không phát sinh bản ghi mới.
- Nếu trùng khóa nhưng requestHash khác, rollback và trả `409 IDEMPOTENCY_CONFLICT`.
- Khóa idempotency là duy nhất trên bảng sự kiện chung; client phải tạo khóa mới cho từng lệnh nghiệp vụ khác nhau, kể cả khi gửi tới endpoint khác.

Nếu bất cứ câu lệnh ghi nào thất bại trước COMMIT, transaction được rollback; HTTP thành công chỉ trả sau khi COMMIT hoàn tất. Outbox Publisher không nằm trong transaction của request HTTP và có thể phát lại sự kiện theo cơ chế at-least-once.

## 7. Truy vấn danh sách và chi tiết

### 7.1. Danh sách

- Truy vấn `COUNT(*)` với cùng bộ lọc dùng để truy xuất trang dữ liệu.
- Với `CUSTOMER`, luôn thêm `s.customer_id = <actorId>` vào WHERE.
- Với `DRIVER`, lấy `drivers.id` qua `drivers.user_id = sub`. Thiếu profile trả `403`. Có profile thì dùng `s.driver_id` trong cả hai truy vấn.
- Nếu có `status`, thêm `s.current_status = <status>`.
- Trả dữ liệu theo `ORDER BY s.created_at DESC, s.id DESC`, `LIMIT` và `OFFSET`.
- Chuyển từng hàng thành kết quả đọc vận đơn, bổ sung tọa độ qua `ST_X/ST_Y`. Trả `role` từ DB kể cả khi `data` rỗng.

`COUNT` và truy vấn trang là hai câu SELECT riêng, sử dụng kết nối từ pool. Nếu có cập nhật đồng thời giữa hai truy vấn, tổng số và dữ liệu trang có thể phản ánh hai thời điểm khác nhau trong mức cô lập mặc định của PostgreSQL.

### 7.2. Chi tiết

- Kiểm tra UUID và JWT; lấy vai trò của `users`.
- Tra cứu `shipments.customer_id`, `shipments.driver_id` và `drivers.user_id` để quyết định quyền truy cập đối tượng.
- Không có bản ghi → `404 NOT_FOUND`; có bản ghi nhưng không có quyền → `403 FORBIDDEN`.
- Nếu có quyền, dùng `readShipment(client, shipmentId)` lấy dữ liệu vận đơn rồi bổ sung ETA và đánh giá trễ để trả `ShipmentRead`.

Danh sách và chi tiết dùng một thời điểm đánh giá của server cho mỗi phản hồi. Chỉ tính ETA cho vận đơn `IN_TRANSIT` có dữ liệu GPS đủ điều kiện. Danh sách tra GPS tối đa một lần theo lô cho trang đã phân quyền. Khi ETA không khả dụng, trả `null`. `lateRisk` sử dụng ETA trong phản hồi, còn `isOverdue` chỉ dựa vào thời điểm đánh giá và hạn cam kết theo điều kiện UC07. Hai API đọc không ghi DB hoặc tạo History/Outbox. Phản hồi lệnh giữ ngữ nghĩa trường đã lưu.

### 7.3. Tra cứu gợi ý địa chỉ

`geocoding.ts` xác thực và kiểm tra query trước khi giao tọa độ đã chuẩn hóa cho runtime, nếu provider có cấu hình hợp lệ và được bật. Trả gợi ý địa chỉ và không ghi dữ liệu vận đơn. [System Architecture](../../architecture/System-Architecture.md) mô tả ownership, timeout và cancellation. POST tạo vận đơn sử dụng địa chỉ và tọa độ do client gửi, độc lập với kết quả tra cứu.

## 8. Xử lý lỗi

| HTTP | Mã lỗi ứng dụng thường gặp | Điều kiện |
|---|---|---|
| `400` | `INVALID_REQUEST` | Dữ liệu, `Idempotency-Key`, `shipmentId` hoặc query parameter không hợp lệ |
| `400` | `INVALID_CUSTOMER` | Khách hàng được chỉ định không tồn tại, không thuộc vai trò Customer hoặc không hoạt động |
| `401` | `UNAUTHORIZED` | Thiếu/sai token, tài khoản không hoạt động |
| `403` | `FORBIDDEN` | Không đủ quyền tạo, liệt kê hoặc đọc vận đơn |
| `404` | `NOT_FOUND` | Không có vận đơn khi truy vấn chi tiết |
| `409` | `IDEMPOTENCY_CONFLICT`, `CONFLICT` | Khóa dùng sai hoặc vi phạm ràng buộc duy nhất khi tạo |
| `500` | `SERVER_CONFIG_ERROR`, `INTERNAL_ERROR` | Thiếu cấu hình JWT hoặc lỗi server |
| `503` | `DATABASE_UNAVAILABLE` | Không lấy được kết nối PostgreSQL |

Response lỗi theo cấu trúc `{ "code": "...", "message": "..." }`. Thông tin lỗi nội bộ được ghi log server, không trả chi tiết SQL hoặc stack trace cho client.

## 9. Thiết kế kiểm thử

| Mục tiêu | Phương pháp | Yêu cầu |
|---|---|---|
| Quyền tạo vận đơn | API integration test với JWT và users trong DB | `SM-REQ-01`, `SM-REQ-02` |
| Validation | Thử thiếu trường, kiểu dữ liệu sai, tọa độ ngoài miền, thuộc tính lạ | `SM-REQ-03` |
| Mã tracking và giá trị khởi tạo | Đọc response và `shipments` | `SM-REQ-04` |
| Atomicity và Outbox | Kiểm tra ba bảng và rollback khi có lỗi ghi | `SM-REQ-05` |
| Retry/Idempotency | Gửi lặp đồng thời, thử đổi payload cùng khóa | `SM-REQ-06` |
| Quyền danh sách | Tạo hai Customer, Driver gán cho các đơn khác nhau, Driver chưa có đơn và Driver thiếu profile. Đối chiếu với Dispatcher/Admin | `SM-REQ-07` |
| Filter/pagination | Thử status, limit, offset, thứ tự và tổng số | `SM-REQ-08` |
| Tra cứu địa chỉ | Mock provider và DB test. Kiểm chứng POST vẫn commit khi geocoding tắt, lỗi hoặc timeout | `SM-REQ-11`, `SM-AC-11` |
| Quyền chi tiết | Thử chủ vận đơn, tài xế được gán, Dispatcher/Admin và người ngoài | `SM-REQ-09` |
| Mapping response | Đối chiếu hình dạng JSON, thời gian, PostGIS latitude/longitude | `SM-REQ-10` |
| Hiệu năng tạo vận đơn | Kiểm thử tải API tạo vận đơn trong kịch bản 20–50 request/giây theo Test Plan; đo p95, throughput, tỷ lệ lỗi và kiểm tra dữ liệu sau ghi | `NFR04`, `TC-NFR-04`; p95 ≤ 250 ms |

Kiểm thử tích hợp phải sử dụng PostgreSQL có PostGIS và migration thực tế. Việc giả lập một vài query không thay thế các kiểm tra ràng buộc dữ liệu, transaction và PostGIS.

## 10. Ranh giới thay đổi và truy vết yêu cầu

| Điểm thiết kế | File xử lý | Bất biến bảo toàn | Yêu cầu |
|---|---|---|---|
| Tạo vận đơn và xác thực | `apps/core-api/src/shipments.ts` | JWT HS256; Customer chỉ tạo cho mình; schema Zod nghiêm ngặt | `SM-REQ-01`–`SM-REQ-03` |
| Transaction tạo vận đơn | `apps/core-api/src/shipments.ts` | `shipments` + `shipment_events` + `outbox_messages` commit/rollback cùng nhau | `SM-REQ-04`, `SM-REQ-05` |
| Chống lặp lệnh | `apps/core-api/src/shipments.ts` | `Idempotency-Key`, SHA-256 request hash và advisory transaction lock | `SM-REQ-06` |
| Danh sách theo quyền | `apps/core-api/src/shipments-list.ts` | Customer không xem vận đơn người khác; pagination/filter nhất quán | `SM-REQ-07`, `SM-REQ-08` |
| Chi tiết theo quyền đối tượng | `apps/core-api/src/shipments-read.ts` | Chỉ chủ vận đơn, tài xế được gán, Dispatcher, Admin được phép | `SM-REQ-09` |
| Chuẩn hóa đối tượng `Shipment` | `apps/core-api/src/shipments.ts` (`readShipment`) | Tọa độ latitude/longitude đúng; nullable và datetime nhất quán | `SM-REQ-10` |

Kiểm thử HTTP có DB thật cần môi trường test độc lập. `npm test` tại `apps/core-api` hiện chỉ chạy các file `test/*.test.ts`, vì vậy không được dùng kết quả của lệnh này để suy ra các yêu cầu tạo/đọc vận đơn đã được kiểm thử tích hợp nếu chưa có test tương ứng. Các bài kiểm thử tích hợp có thể nằm ở `apps/core-api/test/shipments.integration.ts` và chạy riêng bằng `npx tsx --test test/shipments.integration.ts` khi đã tạo test và chuẩn bị test DB.


## Thiết kế bổ sung: tìm kiếm danh sách được duyệt

Áp dụng `SM-SEARCH-REQ-01/02` và AC tương ứng. Thêm query `q` cho API đọc danh sách hiện có; giữ nguyên response, auth, RBAC, object scope và tất cả lệnh ghi. Dùng `list-search.ts` để chuẩn hóa Unicode, bỏ dấu tiếng Việt và escape LIKE literal; SQL sử dụng parameter binding. Không thêm extension, schema hoặc migration. Count/page cùng áp dụng điều kiện tìm kiếm; Shipment List áp dụng lại `q` ở final read trong mode AI-first, không thay quy tắc tính/chọn ETA.

UI tìm phía server, 10 tài xế hoặc trang vận đơn theo limit hiện hành. Không quét/tải toàn bộ các trang tài xế khi mở màn; debounce tìm tên/biển số 300ms, hủy và bỏ kết quả cũ, reset offset khi đổi query. Hộp chọn ghi rõ vận đơn, chọn ứng viên chỉ cập nhật lựa chọn của đúng đơn; lệnh phân công vẫn phải bấm xác nhận với body/key/version như cũ.

Ranh giới hiệu năng: response và DOM có phân trang hữu hạn; tìm substring hiện quét các dòng đủ quyền bằng SQL, chưa thêm index tìm kiếm hoặc cam kết p95 ở quy mô chưa đo. Nếu cần index/extension sau đo tải, phải có quyết định dữ liệu riêng.

## D2.5b.4h.5 · F03

`sort=latest-status-event` dùng thời gian mới nhất của `SHIPMENT_CREATED`, `DRIVER_ASSIGNED`, `SHIPMENT_STATUS_CHANGED`. Dùng `created_at` khi thiếu mốc, thêm ID giảm dần khi trùng giờ. Rule và bước xác nhận trang AI-first dùng cùng biểu thức sắp xếp sau lọc và kiểm tra phạm vi.

## D2.5c.2 — Azure Maps location selection

`LocationPicker` dùng shared Leaflet provider layer theo [System Architecture §9.3](../../architecture/System-Architecture.md). Cloud `azure` mode gọi same-origin tile/attribution APIs bằng JWT, giữ click/drag/zoom và tọa độ nhập thủ công. Cặp latitude/longitude hợp lệ chỉ cập nhật bản đồ khi trường mất focus (blur); bản nháp không hợp lệ giữ nguyên trạng thái bản đồ hợp lệ gần nhất. Cloud không gọi reverse geocoding. Local `enabled` vẫn dùng reverse geocoding hiện có; `disabled` không tải provider. Hợp đồng POST Shipment, address/coordinate validation, RBAC, idempotency và transaction không phụ thuộc vào Maps.
