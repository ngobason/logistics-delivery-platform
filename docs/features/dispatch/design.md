# Dispatch – Thiết kế kỹ thuật

## 1. Kiến trúc chức năng

Dispatch là module nghiệp vụ thuộc Core API, thực hiện phân công tài xế bằng REST và PostgreSQL transaction. Dữ liệu vị trí phục vụ việc lựa chọn ứng viên được truy vấn qua Redis Geo kết hợp trạng thái tài xế trong PostgreSQL.

| Thành phần | Trách nhiệm |
|---|---|
| Client điều phối (REST client hoặc giao diện Dispatcher) | Tra cứu vận đơn, chọn ứng viên và gửi lệnh phân công đã xác nhận |
| Core API – `shipments-list.ts` | Danh sách vận đơn và bộ lọc `CREATED` |
| Core API – `tracking-routes.ts` | API tìm tài xế gần tọa độ bằng Redis Geo và PostgreSQL |
| Core API – `dispatch.ts` | Xác thực, phân quyền, idempotency, khóa bản ghi, kiểm tra trạng thái, ghi transaction |
| Core API – `shipments.ts` | Hàm `readShipment` chuẩn hóa dữ liệu phản hồi |
| PostgreSQL/PostGIS | Dữ liệu vận đơn, tài xế, lịch sử, Outbox và ràng buộc phân công hoạt động |
| Redis Geo | Chỉ mục vị trí mới nhất phục vụ truy vấn tài xế theo bán kính |
| Outbox Publisher | Phát sự kiện `DRIVER_ASSIGNED` từ Outbox lên RabbitMQ |

## 2. Hợp đồng giao tiếp

### 2.1. Danh sách vận đơn chờ phân công

```http
GET /api/v1/shipments?status=CREATED&limit=20&offset=0
Authorization: Bearer <jwt>
```

Trả về `data`, `total`, `limit`, `offset` và `role` từ DB. Truy vấn do `shipments-list.ts` xử lý. DISPATCHER và ADMIN có phạm vi toàn hệ thống. Quyền đọc của Customer và Driver trên endpoint chung được mô tả trong [Shipment Management](../shipment-management/design.md).

### 2.2. Tra cứu tài xế gần vị trí

```http
GET /api/v1/drivers/nearby?latitude=21.0285&longitude=105.8542&radiusKm=5
Authorization: Bearer <jwt>
```

Quy trình xử lý:

1. `tracking-auth.ts` xác minh JWT bằng HS256, kiểm tra tài khoản đang hoạt động và đọc vai trò từ bảng `users`.
2. Cho phép `DISPATCHER` hoặc `ADMIN` truy vấn.
3. Zod kiểm tra `latitude` trong `[-85.05112878, 85.05112878]`, `longitude` trong `[-180,180]`, `radiusKm` trong `(0,50]` (mặc định 5).
4. `GEOSEARCH` trên Redis key `drivers:active_locations` lấy tối đa 100 ID theo khoảng cách tăng dần.
5. Truy vấn PostgreSQL bảng `drivers` liên kết `users`, chỉ lấy `availability_status = 'AVAILABLE'` và `users.is_active = TRUE`.
6. Đọc `payload` từ Redis Hash `tracking:driver:<driverId>`; loại vị trí có `recordedAt` cũ hơn 120 giây.
7. Trả về `{ "data": [...] }`, giữ thứ tự ứng viên theo kết quả Redis sau lọc.

API này cung cấp thông tin ứng viên, không tạo phân công hoặc cập nhật trạng thái tài xế. Response không có trường khoảng cách đã được tính sẵn.

### 2.3. Phân công tài xế

```http
PATCH /api/v1/shipments/1fa85f64-5717-4562-b3fc-2c963f66afa6/assignment
Authorization: Bearer <jwt>
Content-Type: application/json
Idempotency-Key: 14e216f1-bca2-4738-9ae5-150165c868c5

{
  "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
  "expectedVersion": 0
}
```

Body được kiểm tra bằng `z.strictObject` với hai trường bắt buộc. Trường thừa hoặc kiểu dữ liệu không hợp lệ bị từ chối. Trả về `200 OK` với đối tượng `Shipment` đã cập nhật.

### 2.4. Danh sách tài xế khả dụng

`dispatch.ts` xác minh Bearer JWT HS256 và UUID subject, sau đó kiểm tra tài khoản active cùng role DISPATCHER hoặc ADMIN trong PostgreSQL. Một câu SQL lọc tài khoản active có role DRIVER và driver profile `AVAILABLE`, lấy cả trang lẫn tổng số trên cùng snapshot. Sort tăng dần theo họ tên rồi ID hồ sơ. Các trường công khai và nullable theo [OpenAPI](../../api/openapi.yaml). Không trả phone. Truy vấn không dùng GPS. PATCH assignment vẫn phải kiểm tra quyền Dispatcher và các điều kiện hiện hành khi ghi.

## 3. Luồng phân công và transaction

```mermaid
sequenceDiagram
    actor Dispatcher
    participant API as Core API - Dispatch
    participant DB as PostgreSQL
    participant OP as Outbox Publisher
    participant MQ as RabbitMQ

    Dispatcher->>API: PATCH assignment + JWT + Idempotency-Key
    API->>API: Kiểm tra input, JWT HS256
    API->>DB: BEGIN
    API->>DB: Kiểm tra tài khoản và vai trò DISPATCHER
    API->>DB: Advisory lock theo Idempotency-Key
    API->>DB: Tra cứu sự kiện với khóa idempotency
    alt Yêu cầu lặp hợp lệ
        API->>DB: Đọc Shipment và COMMIT
        API-->>Dispatcher: 200 Shipment hiện tại
    else Lệnh chưa được xử lý
        API->>DB: SELECT shipment FOR UPDATE
        API->>DB: Kiểm tra version và trạng thái CREATED
        API->>DB: SELECT driver FOR UPDATE
        API->>DB: Kiểm tra trạng thái AVAILABLE
        API->>DB: UPDATE shipment ASSIGNED, tăng version
        API->>DB: UPDATE driver BUSY
        API->>DB: INSERT shipment_events DRIVER_ASSIGNED
        API->>DB: INSERT outbox_messages shipment.assigned
        API->>DB: Đọc Shipment và COMMIT
        API-->>Dispatcher: 200 Shipment sau phân công
        OP->>DB: Đọc Outbox PENDING
        OP->>MQ: Publish DRIVER_ASSIGNED
    end
```

Tất cả thao tác ghi của một lệnh phân công thành công đều nằm trong cùng PostgreSQL transaction. Outbox Publisher là tiến trình độc lập, chỉ phát sự kiện sau khi transaction đã commit; HTTP response không chờ consumer xử lý sự kiện.

### 3.1. Kiểm tra danh tính và phân quyền

- Lấy token từ header `Authorization: Bearer <token>`.
- Xác minh chữ ký JWT bằng `JWT_SECRET` và thuật toán HS256, kiểm tra `sub` là UUID.
- Đọc `users.role` với điều kiện `is_active = TRUE`; chỉ `DISPATCHER` được phân công.
- Không sử dụng thông tin vai trò hay actorId lấy trực tiếp từ request body.

### 3.2. Kiểm soát idempotency

- Khóa `Idempotency-Key` được trim và giới hạn 128 ký tự.
- Tạo `requestHash = SHA256(JSON.stringify({ actorId, shipmentId, driverId, expectedVersion }))`.
- Dùng `pg_advisory_xact_lock(hashtext(key)::bigint)` để tuần tự hóa các request dùng chung khóa trong transaction.
- Kiểm tra `shipment_events.idempotency_key` trước khi kiểm tra trạng thái/vòng đời của lệnh mới.
- Nếu đã có `DRIVER_ASSIGNED` cho cùng vận đơn và cùng `requestHash`, trả `200` với **trạng thái Shipment hiện tại**, không chèn lại event hoặc Outbox.
- Nếu cùng key nhưng khác nội dung, trả `409 IDEMPOTENCY_CONFLICT`.

### 3.3. Kiểm soát cập nhật đồng thời

1. `SELECT current_status, version FROM shipments WHERE id = $1 FOR UPDATE` khóa vận đơn.
2. So sánh `version` với `expectedVersion`; sai trả `409 VERSION_CONFLICT`.
3. Yêu cầu vận đơn ở `CREATED`; sai trả `409 INVALID_TRANSITION`.
4. `SELECT availability_status FROM drivers WHERE id = $1 FOR UPDATE` khóa tài xế.
5. Yêu cầu tài xế ở `AVAILABLE`; sai trả `409 DRIVER_UNAVAILABLE`.
6. Cập nhật vận đơn và tài xế trong cùng giao dịch.
7. Chỉ mục PostgreSQL `ux_shipments_active_driver` bổ sung lớp bảo vệ trước phân công đồng thời trên các vận đơn khác nhau.

Các bản ghi bị khóa theo thứ tự **vận đơn rồi đến tài xế** trong luồng phân công. Khi gặp lỗi ràng buộc duy nhất của PostgreSQL (`23505`), API trả `409 DRIVER_CONFLICT`.

## 4. Thiết kế dữ liệu

| Bảng | Trường tham gia | Vai trò |
|---|---|---|
| `users` | `id`, `role`, `is_active` | Xác thực quyền thao tác |
| `shipments` | `id`, `driver_id`, `current_status`, `version`, `updated_at` | Lưu kết quả phân công và kiểm soát concurrency |
| `drivers` | `id`, `user_id`, `availability_status`, `updated_at` | Kiểm tra và thay đổi khả dụng của tài xế |
| `shipment_events` | `event_id`, `shipment_id`, `idempotency_key`, `event_type`, `from_status`, `to_status`, `payload`, `occurred_at` | Nhật ký phân công, khóa idempotency duy nhất |
| `outbox_messages` | `shipment_id`, `event_type`, `routing_key`, `payload` | Thông điệp cần phát tới Broker |

Các ràng buộc quan trọng:

- `shipments.driver_id` tham chiếu `drivers.id`.
- `shipments.current_status` chỉ nhận trạng thái hợp lệ.
- `shipments.version >= 0`.
- `shipment_events.idempotency_key` là `UNIQUE`.
- `ux_shipments_active_driver` là partial unique index trên `shipments(driver_id)` với trạng thái `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`.

`shipments.driver_id` và `drivers.availability_status` được cập nhật nhất quán. Việc giải phóng tài xế khi vận đơn kết thúc thuộc luồng cập nhật trạng thái vận đơn.

## 5. Sự kiện phân công

Một lần phân công thành công ghi `DRIVER_ASSIGNED` vào `shipment_events` và thêm bản ghi Outbox với routing key `shipment.assigned`.

```json
{
  "eventId": "5fa85f64-5717-4562-b3fc-2c963f66afa6",
  "eventType": "DRIVER_ASSIGNED",
  "schemaVersion": 1,
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "shipmentVersion": 1,
  "occurredAt": "2026-11-23T09:00:00.000Z",
  "data": {
    "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
    "previousStatus": "CREATED",
    "newStatus": "ASSIGNED"
  }
}
```

- Exchange cho nghiệp vụ vận đơn: `logistics.events` (topic exchange).
- Routing key: `shipment.assigned`.
- Phát qua Outbox Publisher, không gọi RabbitMQ trực tiếp trong HTTP handler.
- Consumer cần xử lý trường hợp RabbitMQ giao lại message; event dùng `eventId` để nhận dạng.

## 6. Xử lý lỗi

| HTTP | `code` | Điều kiện |
|---|---|---|
| 400 | `INVALID_REQUEST` | UUID, body hoặc khóa idempotency sai |
| 401 | `UNAUTHORIZED` | Thiếu/sai JWT, user không tồn tại hoặc bị vô hiệu hóa |
| 403 | `FORBIDDEN` | Vai trò không có quyền phân công |
| 404 | `NOT_FOUND` | Không tìm thấy shipment hoặc driver |
| 409 | `VERSION_CONFLICT` | Phiên bản vận đơn không khớp |
| 409 | `INVALID_TRANSITION` | Vận đơn không còn ở `CREATED` |
| 409 | `DRIVER_UNAVAILABLE` | Tài xế không ở `AVAILABLE` |
| 409 | `DRIVER_CONFLICT` | Ràng buộc duy nhất ngăn phân công hoạt động trùng |
| 409 | `IDEMPOTENCY_CONFLICT` | Khóa từng dùng cho lệnh khác |
| 500 | `SERVER_CONFIG_ERROR`, `INTERNAL_ERROR` | Thiếu cấu hình JWT hoặc lỗi xử lý không dự kiến |
| 503 | `DATABASE_UNAVAILABLE` | Không kết nối được PostgreSQL |

Phản hồi lỗi có dạng `{ "code": "...", "message": "..." }`. Lệnh bị từ chối phải rollback transaction, không ghi một phần thay đổi vào database.

## 7. Tổ chức mã nguồn

```text
apps/core-api/src/
├── server.ts            # Gắn Router
├── dispatch.ts          # PATCH assignment và transaction
├── shipments-list.ts    # GET shipments với status=CREATED
├── shipments.ts         # readShipment dùng chung
├── tracking-routes.ts   # GET drivers/nearby
├── tracking-auth.ts     # JWT/RBAC hỗ trợ tracking routes
└── tracking-cache.ts    # Redis Geo keys và kết nối

database/migrations/
└── 001_initial_schema.sql
```

Các route Dispatch được đăng ký trong Core API. Truy vấn nearby phụ thuộc luồng xử lý GPS để có dữ liệu Redis Geo mới và chính xác; không sử dụng vị trí cũ để thực hiện phân công tự động. Truy vấn ứng viên là API độc lập, không giả định Frontend đã có màn hình phân công chuyên biệt.

## 8. Kiểm thử thiết kế

Các tình huống kiểm thử trực tiếp gồm: phân công hợp lệ, tài xế bận, vận đơn đã phân công, sai phiên bản, sai vai trò, retry cùng idempotency key, hai request đồng thời và nearby search. Ngoài phản hồi HTTP, kiểm tra trạng thái của `shipments`, `drivers`, số bản ghi `shipment_events` và `outbox_messages` để phát hiện cập nhật không nguyên tử.

### Kiểm thử hiệu năng

Kiểm thử tải API phân công tài xế trong kịch bản 20–50 request/giây theo Test Plan. Đo độ trễ p95, throughput, tỷ lệ lỗi và kiểm tra tính nhất quán dữ liệu sau các thao tác phân công. Yêu cầu `NFR04`: p95 ≤ 250 ms, được đánh giá theo `TC-NFR-04`.

Kiểm thử phải xác nhận các ràng buộc transaction, kiểm soát cập nhật đồng thời và tính nhất quán giữa `shipments`, `drivers`, `shipment_events` và `outbox_messages` vẫn được duy trì khi có tải.

## 9. Ranh giới thay đổi và truy vết yêu cầu

| Điểm thiết kế | File xử lý | Bất biến bảo toàn | Yêu cầu |
|---|---|---|---|
| Kiểm tra role và dữ liệu lệnh | `apps/core-api/src/dispatch.ts` | Chỉ Dispatcher, `driverId` UUID, `expectedVersion` nguyên không âm | `DP-REQ-03`, `DP-REQ-10` |
| Khóa và phân công | `apps/core-api/src/dispatch.ts` | Shipment CREATED; driver AVAILABLE; `FOR UPDATE`, `expectedVersion`, index phân công duy nhất | `DP-REQ-04`–`DP-REQ-07` |
| Lịch sử và Outbox | `apps/core-api/src/dispatch.ts` | `DRIVER_ASSIGNED` và `shipment.assigned` được ghi cùng transaction | `DP-REQ-08` |
| Idempotency | `apps/core-api/src/dispatch.ts` | Cùng khóa/cùng lệnh không tạo sự kiện thứ hai; xung đột khóa trả 409 | `DP-REQ-09` |
| Danh sách vận đơn chờ phân công | `apps/core-api/src/shipments-list.ts` | Chỉ lọc `status=CREATED`, không tạo endpoint mới | `DP-REQ-01` |
| Danh sách tài xế khả dụng | `apps/core-api/src/dispatch.ts`, `apps/core-api/test/dispatch.integration.ts` | Page và total cùng snapshot. Kiểm tra ID hồ sơ bằng PATCH assignment | `DP-REQ-11`, `DP-AC-11` |
| Tìm tài xế gần điểm lấy | `apps/core-api/src/tracking-routes.ts`, `tracking-auth.ts`, `tracking-cache.ts` | Redis Geo chỉ tìm ứng viên, không tự gán tài xế | `DP-REQ-02` |

Các file Tracking và API nearby phụ thuộc mã nguồn GPS tương ứng; trước khi triển khai phải kiểm tra nhánh làm việc và hợp đồng hiện có. Không tự tạo lại module Tracking khi chưa có trong checkout. `npm test` tại Core API không phải bằng chứng đầy đủ cho UC02; kiểm thử DB/Redis thực tế cần bài integration riêng như `apps/core-api/test/dispatch.integration.ts` và `npx tsx --test test/dispatch.integration.ts` sau khi tạo file và cấu hình môi trường test.


## Thiết kế bổ sung phục vụ UI được duyệt

### Chi tiết vận hành được duyệt — DP-DETAIL

`driver-detail.ts` gắn vào router Dispatch sau route tĩnh available; bỏ qua tên nearby để giữ GPS router hiện hành. `GET /api/v1/drivers/{driverId}` dùng auth HS256 và role active từ DB, chỉ Dispatcher/Admin; target active DRIVER, sai UUID 400, target không hợp lệ 404. CTE profile/work/active đọc cùng snapshot. Work dùng shipments.driver_id hiện tại; active là ASSIGNED/PICKED_UP/IN_TRANSIT, tối đa 10 theo createdAt giảm dần rồi id tăng dần. Counts gồm total/active/delivered/failedDelivery. drivers.updated_at chỉ là thời điểm cập nhật hồ sơ. Response no-store, không trả thông tin tài khoản riêng, không gọi provider, không thêm schema/index hoặc ghi dữ liệu. Hợp đồng tại OpenAPI.

Frontend mở modal riêng từ danh sách/hộp chọn/preview tổng quan. Abort khi đổi identity/đóng, key theo session/id/retry để không render response cũ. Modal chi tiết không gọi callback chọn/phân công. Các section chính xếp dọc theo DOM, giữ component Tracking/History và SSE.

### Tìm kiếm danh sách

Áp dụng `DP-SEARCH-REQ-01/02` và AC tương ứng. Thêm query `q` cho API đọc danh sách hiện có; giữ nguyên response, auth, RBAC, object scope và tất cả lệnh ghi. Dùng `list-search.ts` để chuẩn hóa Unicode, bỏ dấu tiếng Việt và escape LIKE literal; SQL sử dụng parameter binding. Không thêm extension, schema hoặc migration. Count/page cùng áp dụng điều kiện tìm kiếm; Shipment List áp dụng lại `q` ở final read trong mode AI-first, không thay quy tắc tính/chọn ETA.

UI tìm phía server, 10 tài xế hoặc trang vận đơn theo limit hiện hành. Không quét/tải toàn bộ các trang tài xế khi mở màn; debounce tìm tên/biển số 300ms, hủy và bỏ kết quả cũ, reset offset khi đổi query. Hộp chọn ghi rõ vận đơn, chọn ứng viên chỉ cập nhật lựa chọn của đúng đơn; lệnh phân công vẫn phải bấm xác nhận với body/key/version như cũ.

Ranh giới hiệu năng: response và DOM có phân trang hữu hạn; tìm substring hiện quét các dòng đủ quyền bằng SQL, chưa thêm index tìm kiếm hoặc cam kết p95 ở quy mô chưa đo. Nếu cần index/extension sau đo tải, phải có quyết định dữ liệu riêng.

Available Drivers hỗ trợ thêm `vehicleType` exact-match, áp dụng trong CTE eligible cùng q và điều kiện active/AVAILABLE; total và page dùng cùng statement snapshot.

## D2.5b.4h.5 · F04

`GET /drivers` trả tổng roster, các tổng theo availability, tổng phù hợp và trang trong một truy vấn. Mỗi hàng có loại xe, biển số, số vận đơn đang xử lý và vận đơn đang xử lý mới nhất. UI tái sử dụng danh sách và modal hồ sơ. Bộ chọn phân công gọi `/drivers/available`.
