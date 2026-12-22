# Delivery History – Thiết kế kỹ thuật (UC06)

## 1. Ranh giới và trách nhiệm thành phần

Delivery History là chức năng đọc dữ liệu bền vững của vận đơn. REST API lịch sử nghiệp vụ truy vấn `shipment_events` trong PostgreSQL và không tham gia luồng publish sự kiện. Lịch sử hành trình GPS là một nhánh dữ liệu tách biệt, dựa trên `driver_location_history` do GPS Processing quản lý. Phần Live Tracking chỉ cung cấp vị trí hiện tại/snapshot và SSE, không thay thế lịch sử hành trình đã ghi.

| Thành phần | Trách nhiệm | Mã nguồn/giao diện |
|---|---|---|
| Core API – History Router | Xác thực, kiểm tra quyền, phân trang, đọc sự kiện, tạo response | `apps/core-api/src/shipments-history.ts` |
| Core API – Server | Đăng ký Router cho `/api/v1/shipments/{shipmentId}/history` | `apps/core-api/src/server.ts` |
| PostgreSQL Pool | Kết nối dữ liệu với `pool.connect()` và giải phóng client | `apps/core-api/src/db.ts` |
| Shipment/Dispatch/Status | Ghi các sự kiện lịch sử và Outbox nguyên tử cùng lệnh nghiệp vụ | `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts` |
| Database | Lưu `users`, `drivers`, `shipments`, `shipment_events` | `database/migrations/001_initial_schema.sql` |
| GPS Processing | Ghi lịch sử GPS, chống trùng, giữ dữ liệu đến muộn hợp lệ | `apps/core-api/src/gps-processor.ts`, `database/migrations/001_initial_schema.sql`, `002_gps_tracking.sql` |
| Feature Live Tracking | Đọc snapshot/SSE và GPS fallback cho vận đơn, không phải REST History | `apps/core-api/src/tracking-routes.ts`, `tracking-cache.ts` |
| Frontend | Hiển thị lịch sử theo dữ liệu được cấp quyền và giao diện tích hợp đã duyệt | `apps/frontend/src/` (điểm tích hợp theo ứng dụng) |

Mọi thay đổi đến hợp đồng công khai phải đối chiếu `docs/api/openapi.yaml`, `docs/api/API-Documentation.md` và được phê duyệt trước khi sửa. Không coi việc tồn tại dữ liệu GPS trong DB là bằng chứng có API công khai trả toàn bộ tuyến đường.

## 2. Hợp đồng REST lịch sử nghiệp vụ

### 2.1. Đường dẫn và tham số

`GET /api/v1/shipments/{shipmentId}/history`

- Header: `Authorization: Bearer <JWT>`.
- Path: `shipmentId` là UUID.
- Query: `limit` mặc định 20, 1–100; `offset` mặc định 0, 0–2147483647.
- Quyền: `ADMIN` và `DISPATCHER` xem mọi vận đơn; `CUSTOMER` xem vận đơn sở hữu; `DRIVER` xem vận đơn có `drivers.user_id` trùng tài khoản hiện hành.
- Response: `200 OK`, JSON với `{ shipmentId, events, total, limit, offset }`.

Ví dụ response theo hợp đồng:

```json
{
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "events": [
    {
      "eventId": "5fa85f64-5717-4562-b3fc-2c963f66afa6",
      "eventType": "SHIPMENT_CREATED",
      "fromStatus": null,
      "toStatus": "CREATED",
      "occurredAt": "2026-10-22T11:00:00.000Z",
      "reason": null
    }
  ],
  "total": 1,
  "limit": 20,
  "offset": 0
}
```

### 2.2. Xác thực và quyền

1. Đọc `JWT_SECRET`; nếu thiếu, trả `500 SERVER_CONFIG_ERROR`.
2. Kiểm tra header Bearer; dùng `jwt.verify(..., { algorithms: ["HS256"] })`, `sub` phải là UUID.
3. Kiểm tra `shipmentId` UUID, `limit`, `offset` trước khi truy vấn.
4. Lấy kết nối; không kết nối được trả `503 DATABASE_UNAVAILABLE`.
5. Tra `SELECT role FROM users WHERE id = $1 AND is_active = TRUE`; không có user hoạt động trả `401 UNAUTHORIZED`.
6. Tra quan hệ đối tượng bằng `shipments s LEFT JOIN drivers d ON d.id = s.driver_id`; không có shipment trả `404 NOT_FOUND`.
7. Kiểm tra quyền: `ADMIN`/`DISPATCHER`, hoặc `CUSTOMER` trùng `s.customer_id`, hoặc `DRIVER` trùng `d.user_id`; nếu sai, trả `403 FORBIDDEN`.

Quyền được xác định từ DB tại thời điểm yêu cầu; không sử dụng role do client đưa lên. Không đưa sự kiện/địa chỉ/điểm GPS vào response khi từ chối truy cập.

### 2.3. Truy vấn và ánh xạ lịch sử

Hai truy vấn cốt lõi đối với cùng `shipmentId`:

```sql
SELECT COUNT(*) AS total
FROM shipment_events
WHERE shipment_id = $1;

SELECT event_id, event_type, from_status, to_status, occurred_at,
       CASE
         WHEN event_type = 'SHIPMENT_STATUS_CHANGED'
          AND to_status = 'FAILED_DELIVERY'
         THEN payload->>'reason'
         ELSE NULL
       END AS reason
FROM shipment_events
WHERE shipment_id = $1
ORDER BY occurred_at ASC, event_id ASC
LIMIT $2 OFFSET $3;
```

`total` phải đại diện tất cả các sự kiện của vận đơn; `ORDER BY occurred_at, event_id` đảm bảo thứ tự xác định giữa các sự kiện cùng thời điểm. Chỉ chuyển các trường sau ra JSON: `event_id → eventId`, `event_type → eventType`, `from_status → fromStatus`, `to_status → toStatus`, `occurred_at.toISOString() → occurredAt`, `reason → reason`. Không expose `idempotency_key`, `payload` thô hay thông tin nội bộ của Outbox.

API hiện sử dụng truy vấn COUNT và SELECT riêng không có transaction snapshot nhất quán giữa hai statement. `total` có thể khác dữ liệu trang nếu có lệnh ghi commit xen giữa; không tự hứa tính nhất quán snapshot tuyệt đối khi hợp đồng chưa quy định điều đó. Các bài test phân trang ổn định cần dữ liệu không đổi trong thời gian kiểm thử.

### 2.4. Mã lỗi

| Điều kiện | HTTP | `code` |
|---|---|---|
| Input UUID, `limit`/`offset` không hợp lệ | 400 | `INVALID_REQUEST` |
| Thiếu/sai/hết hạn token hoặc user inactive | 401 | `UNAUTHORIZED` |
| Không có quyền với vận đơn | 403 | `FORBIDDEN` |
| Không có vận đơn | 404 | `NOT_FOUND` |
| Không có `JWT_SECRET` | 500 | `SERVER_CONFIG_ERROR` |
| Không kết nối được PostgreSQL | 503 | `DATABASE_UNAVAILABLE` |
| Lỗi truy vấn/logic nội bộ | 500 | `INTERNAL_ERROR` |

Lỗi trả JSON `{ "code": "...", "message": "..." }`. Luôn giải phóng kết nối đã lấy, kể cả khi trả lỗi trong khối `try`.

## 3. Thiết kế dữ liệu và tính nhất quán

### 3.1. Lịch sử nghiệp vụ

| Bảng | Trường liên quan | Vai trò |
|---|---|---|
| `users` | `id`, `role`, `is_active` | Xác định actor và vai trò có hiệu lực |
| `drivers` | `id`, `user_id` | Gắn actor DRIVER với vận đơn |
| `shipments` | `id`, `customer_id`, `driver_id` | Sở hữu, phân công và đối tượng truy vấn |
| `shipment_events` | `event_id`, `shipment_id`, `event_type`, `from_status`, `to_status`, `payload`, `occurred_at` | Nguồn lịch sử nghiệp vụ |
| `outbox_messages` | `shipment_id`, `event_type`, `routing_key`, `payload` | Được ghi bởi thao tác nghiệp vụ; API History không truy vấn hoặc ghi |

`shipment_events.event_id` là khóa chính; `shipment_id` là FK tới `shipments.id`. Index `idx_events_shipment_time` hỗ trợ truy vấn theo vận đơn/thời gian (index hiện có theo `occurred_at DESC`; truy vấn lịch sử dùng ASC cùng tie-break `event_id`). Không tự đổi index hoặc migration chỉ để phù hợp thứ tự hiển thị.

Những thao tác tạo vận đơn, phân công hoặc cập nhật trạng thái ghi `shipment_events` và `outbox_messages` trong cùng transaction với dữ liệu nghiệp vụ. Lịch sử đọc không mở transaction ghi; các yêu cầu lặp không tạo thêm sự kiện và không làm thay đổi dữ liệu gốc.

### 3.2. Lịch sử GPS liên quan UC06

| Bảng | Trường | Vai trò |
|---|---|---|
| `driver_location_history` | `shipment_id`, `driver_id`, `gps_event_id`, `location`, `recorded_at`, `received_at`, `sequence_number` | Dữ liệu bền vững để dựng lại hành trình |
| `gps_processed_events` | `event_id`, `driver_id`, `payload` | Chống xử lý trùng sự kiện GPS |
| `driver_latest_locations` | `driver_id`, `shipment_id`, `recorded_at`, `sequence_number`, `payload` | Vị trí mới nhất bền vững; không thay thế toàn bộ lịch sử |

Truy vấn dữ liệu lịch sử GPS nội bộ theo đúng vận đơn/tài xế có thể sử dụng thứ tự và phép chiếu sau (mang tính dữ liệu, **không định nghĩa thêm REST API**):

```sql
SELECT gps_event_id, driver_id, shipment_id,
       ST_Y(location::geometry) AS latitude,
       ST_X(location::geometry) AS longitude,
       recorded_at, received_at, sequence_number,
       speed_kmh, heading
FROM driver_location_history
WHERE shipment_id = $1 AND driver_id = $2
ORDER BY recorded_at ASC, sequence_number ASC;
```

Nếu có nhiều tài xế được ghi nhận trong lịch sử theo từng giai đoạn, tầng đọc cần quyết định rõ cách thể hiện trước khi cung cấp công khai; không suy diễn một `driver_id` duy nhất cho mọi giai đoạn khi dữ liệu không đảm bảo. Điểm GPS hợp lệ đến muộn vẫn có thể xuất hiện ở giữa lịch sử theo `recorded_at` mà không làm lùi vị trí realtime.

`GET /api/v1/shipments/{shipmentId}/history` chỉ trả lịch sử `shipment_events`. Việc bổ sung một giao diện hành trình công khai hoặc màn hình lịch sử cần được duyệt theo hợp đồng và quy tắc quyền của UC06, không tự thêm schema/API vào thiết kế hiện hành.

## 4. Luồng xử lý

### 4.1. Đọc lịch sử nghiệp vụ

```mermaid
sequenceDiagram
    actor User as Customer / Driver / Dispatcher / Admin
    participant API as Core API History Router
    participant DB as PostgreSQL
    User->>API: GET /shipments/{id}/history (Bearer, limit, offset)
    API->>API: Verify JWT and input
    API->>DB: SELECT active user role
    DB-->>API: Role / inactive
    API->>DB: SELECT shipment and assigned driver
    DB-->>API: Ownership / assignment
    alt Not authorized or invalid
        API-->>User: 400 / 401 / 403 / 404 JSON
    else Authorized
        API->>DB: COUNT(*) shipment_events WHERE shipment_id
        API->>DB: SELECT events ORDER BY occurred_at, event_id LIMIT/OFFSET
        DB-->>API: Total and event rows
        API-->>User: 200 {shipmentId, events, total, limit, offset}
    end
```

### 4.2. Ghi sự kiện và đọc lại

```mermaid
sequenceDiagram
    participant Command as Shipment / Dispatch / Status
    participant DB as PostgreSQL
    participant History as History Router
    Command->>DB: BEGIN, update shipment, INSERT shipment_events, INSERT outbox_messages
    DB-->>Command: COMMIT
    History->>DB: SELECT shipment_events for authorized shipment
    DB-->>History: Committed events only
```

### 4.3. Truy vết hành trình GPS

```mermaid
sequenceDiagram
    participant Worker as GPS Processing
    participant DB as PostgreSQL/PostGIS
    participant Reader as Authorized history reader
    Worker->>DB: COMMIT gps_processed_events + driver_location_history
    Reader->>DB: Read shipment/driver-scoped GPS history
    DB-->>Reader: Recorded points ordered by recorded_at/sequence_number
```

## 5. Ngoại lệ, bảo mật và khả năng phục hồi

| Tình huống | Hành vi cần bảo toàn | Yêu cầu / AC |
|---|---|---|
| JWT lỗi, user inactive | Không truy vấn/trả lịch sử cho client; 401 | `DH-REQ-01`, `DH-AC-02` |
| Không có quyền với vận đơn | 403; không tiết lộ sự kiện hoặc tọa độ | `DH-REQ-02`, `DH-AC-03` |
| UUID/query sai | 400; không sửa dữ liệu | `DH-REQ-03`, `DH-REQ-04`, `DH-AC-04`, `DH-AC-06` |
| Offset vượt số sự kiện | 200; `events=[]`, `total` vẫn phản ánh số bản ghi | `DH-REQ-06`, `DH-AC-08` |
| Database không kết nối được | 503; tránh tiết lộ connection string/credentials | `DH-REQ-11`, `DH-AC-13` |
| SQL/runtime lỗi | 500; log server có thể truy vết nhưng không lộ payload bí mật | `DH-REQ-11`, `DH-AC-13` |
| GPS có bản ghi đến muộn | Đọc lịch sử theo recorded_at, không sửa latest projection | `DH-REQ-09`, `DH-AC-11` |
| Thiếu dữ liệu GPS | Không dựng điểm giả hoặc lấy realtime của vận đơn khác | `DH-REQ-09`, `DH-AC-12` |

Lịch sử nghiệp vụ có thể được đọc từ PostgreSQL mà không phụ thuộc tình trạng RabbitMQ, Redis hoặc SSE. Chính sách backup/retention phải bảo toàn dữ liệu theo NFR; tác vụ tra cứu không tự dọn hay thay đổi các bảng lịch sử.

## 6. Điểm triển khai và giới hạn thay đổi

| Mục đích | File / function | Giới hạn |
|---|---|---|
| API History, quyền và response | `apps/core-api/src/shipments-history.ts` | Giữ nguyên route, role matrix, JSON/error contract; tránh nới quyền |
| Đăng ký API | `apps/core-api/src/server.ts` | Không chuyển route sang module khác nếu không có task refactor |
| Pool database | `apps/core-api/src/db.ts` | Giữ cấu hình tập trung, giải phóng client |
| Dữ liệu nghiệp vụ | `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts` | Chỉ đối chiếu hành vi tạo lịch sử; không thay đổi transaction/Outbox ngoài task |
| Lịch sử và index DB | `database/migrations/001_initial_schema.sql` | Chỉ đọc; thay đổi schema cần phê duyệt |
| GPS Processing | `apps/core-api/src/gps-processor.ts`, `database/migrations/002_gps_tracking.sql` | Không thay đổi dedup, ack, retry, thứ tự commit hoặc projection của GPS Processing |
| Contract dùng chung | `docs/api/openapi.yaml`, `docs/api/API-Documentation.md` | Không tự bổ sung GPS History endpoint hoặc sửa hợp đồng |
| Kiểm thử History | `apps/core-api/test/delivery-history.integration.ts` (đường dẫn đề xuất) | Chỉ tạo khi chọn task tương ứng; test trên DB riêng |

## 7. Thiết kế kiểm thử

| Acceptance Criteria | Loại kiểm thử / điều kiện | Test ID |
|---|---|---|
| `DH-AC-01`, `DH-AC-07` | API/DB với chuỗi sự kiện đã commit; đối chiếu thứ tự | `TC-UC06-01`, `DH-TC-ORDER-01` |
| `DH-AC-02`, `DH-AC-03` | JWT hợp lệ/sai và RBAC theo object | `DH-TC-AUTH-01`, `TC-UC06-04` |
| `DH-AC-04` | Path UUID sai và shipment không tồn tại | `DH-TC-ID-01` |
| `DH-AC-05`, `DH-AC-06`, `DH-AC-08` | Dữ liệu >=5 event, phân trang, mặc định, rỗng | `TC-UC06-02`, `DH-TC-PAGE-01`, `DH-TC-EMPTY-01` |
| `DH-AC-09` | Event FAILED_DELIVERY có reason trong JSONB | `TC-UC06-03` |
| `DH-AC-10` | Chụp dữ liệu DB trước/sau nhiều GET | `DH-TC-READONLY-01` |
| `DH-AC-11` | Đối chiếu SQL `driver_location_history` trước/sau GPS gửi bù | `TC-UC06-05` |
| `DH-AC-12` | Kiểm tra phạm vi shipment/driver và quyền theo giao diện lịch sử đã duyệt | `DH-TC-GPS-AUTH-01` |
| `DH-AC-13` | DB down/SQL error, giả lập trên test DB | `DH-TC-DB-01` |

`apps/core-api/package.json` có `npm run build`, `npm test`, `npm run test:integration`. `npm test` chỉ chạy `test/*.test.ts`; không đủ để xác nhận API `/history` đã có integration test. Test file `delivery-history.integration.ts` là **đề xuất**, không được coi là file đã tồn tại hay bài test đã PASS. Để chạy integration, cần PostgreSQL/PostGIS thử nghiệm và dữ liệu fixtures tách biệt.


## Journey / live Tracking ETA integration

The approved contract is defined in `docs/api/API-Documentation.md`, section “GPS Journey and live Tracking ETA integration”, and `docs/api/openapi.yaml`. It supersedes earlier restrictions on a public GPS journey endpoint and stored Tracking ETA.

Journey reads all shipment-scoped GPS history after existing object authorization, with a keyset cursor over recorded time (microsecond precision), sequence and event ID. It retains historical drivers and original GPS fields; earlier backfill requires restarting traversal. Worker event-ID deduplication and all GPS transaction/projection rules remain unchanged.

Tracking uses the existing `readLiveShipmentEtas()` helper after authorization for REST, initial SSE and five-second polls. Each accepted GPS point is pushed immediately with the last evaluated ETA. Active polls preserve newer positions for the same assignment. Terminal polls always send the frozen snapshot and complete event before closing. Errors close an opened SSE stream. Subscriber emit/ACK, expiry, heartbeat and completion remain under their existing lifecycle. No ETA or business data is persisted.

Integration verification: `test/journey-tracking.integration.ts` for production HTTP routes, permissions, cursor/backfill and shared ETA; `test/gps.integration.ts` for real Worker deduplication, ordering and SSE lifecycle.

## D2.5b.4h.5 · F02

`App.tsx` truyền `shipment.version` đã đối chiếu cho `ShipmentHistory`. Hook giữ offset, hủy yêu cầu trước và dùng cơ chế phân quyền khi đọc hiện có.

Khi SSE báo trạng thái kết thúc, chi tiết giữ phiên bản mục tiêu qua lỗi mạng, HTTP 5xx và phản hồi còn cũ. Mỗi lượt có tối đa ba lần đọc với thời hạn riêng. Sau khi hết lượt, nút thử đồng bộ lại giữ nguyên mục tiêu và trang lịch sử. Đổi vận đơn, kết thúc phiên hoặc mất quyền hủy đồng bộ. HTTP 401, 403 và 404 kết thúc lượt đọc.
