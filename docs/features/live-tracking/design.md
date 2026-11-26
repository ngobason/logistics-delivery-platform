# Live Tracking – Thiết kế kỹ thuật (UC05)

## 1. Ranh giới và trách nhiệm thành phần

Live Tracking là chức năng đọc vị trí/trạng thái từ Core API và đẩy dữ liệu đến trình duyệt qua SSE; không trực tiếp nhận GPS từ thiết bị và không ghi thay đổi vận đơn. Cơ chế phát bản tin GPS bền vững vẫn thuộc GPS Ingestion/Processing; RabbitMQ **không** phải kênh truyền SSE.

| Thành phần | Trách nhiệm | Vị trí mã nguồn |
|---|---|---|
| Express Core API | Mount router, phục vụ REST/SSE | `apps/core-api/src/server.ts` |
| Tracking Router | Snapshot, SSE, heartbeat, polling, kết thúc luồng | `apps/core-api/src/tracking-routes.ts` |
| Authentication/Authorization | Xác thực JWT HS256, tra role người dùng từ DB, kiểm tra quyền trên vận đơn | `apps/core-api/src/tracking-auth.ts` |
| Redis Tracking Cache | Vị trí nóng, `tracking:updates`, EventEmitter; đăng ký nhận Pub/Sub | `apps/core-api/src/tracking-cache.ts` |
| GPS Processing | Ghi GPS bền vững, cập nhật vị trí mới nhất, gọi Redis projection | `apps/core-api/src/gps-processor.ts` |
| GPS Contract | `LiveLocation`, `isNewer` | `apps/core-api/src/gps-contract.ts` |
| PostgreSQL/PostGIS | Metadata vận đơn và lịch sử vị trí GPS | `database/migrations/001_initial_schema.sql`, `002_gps_tracking.sql` |
| Frontend Stream Parser | Đọc SSE qua `fetch` streaming, ghép frame, xử lý complete | `apps/frontend/src/tracking-stream.ts` |
| Frontend Tracking | Reconnect, chống lùi dữ liệu, marker/status, bản đồ | `apps/frontend/src/TrackingMap.tsx` |
| Route Reference | Tìm tuyến đường tham khảo phía client, độc lập với ETA nghiệp vụ | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts` |

## 2. Hợp đồng giao tiếp

### 2.1. REST Tracking Snapshot

**Endpoint:** `GET /api/v1/shipments/:shipmentId/tracking`.

- Header: `Authorization: Bearer <JWT>`; `shipmentId`: UUID.
- Thành công `200 application/json`, `Cache-Control: private, no-store`.
- Các trường bắt buộc: `shipmentId`, `trackingCode`, `currentStatus`, `version`, `driverId`, `estimatedDeliveryAt`, `location`, `stale`, `complete`.
- `location` là `null` hoặc object có `eventId`, `driverId`, `shipmentId`, `latitude`, `longitude`, `speedKmh`, `heading`, `sequenceNumber`, `recordedAt`, `receivedAt` (một số thuộc tính tùy chọn/nullable theo GPS contract).
- `stale=true` nếu thiếu điểm hoặc `now - recordedAt > 30_000ms`; `complete=true` với `DELIVERED` hoặc `FAILED_DELIVERY`.
- Mã lỗi thông thường: `400 INVALID_REQUEST`, `401 UNAUTHORIZED`, `403 FORBIDDEN`, `404 NOT_FOUND`; lỗi phụ thuộc không phục vụ được trả `503 SERVICE_UNAVAILABLE`.

Ví dụ rút gọn, không phải schema thay thế OpenAPI:

```json
{
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "trackingCode": "LGS-1790000000000-AC24E3F1",
  "currentStatus": "IN_TRANSIT",
  "version": 3,
  "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
  "estimatedDeliveryAt": null,
  "location": null,
  "stale": true,
  "complete": false
}
```

### 2.2. SSE Tracking Stream

**Endpoint:** `GET /api/v1/shipments/:shipmentId/tracking/stream`.

- Xác thực/phân quyền **trước** `flushHeaders`, tránh lộ SSE cho người không có quyền.
- `200 text/event-stream`; headers `Cache-Control: private, no-store, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
- Gửi `retry: 3000`, sự kiện `snapshot` đầu tiên, tiếp tục `snapshot` khi vị trí hợp lệ thay đổi hoặc server polling; khi terminal thêm `complete` và đóng.
- Khung SSE là `id: {version}:{eventId|none}`, `event: snapshot|complete`, `data: <TrackingSnapshot JSON>`. Heartbeat là `: heartbeat` mỗi 15 giây.
- Mốc polling Core API là 5 giây; backpressure khi buffer `res.writableLength > 64KiB` dẫn đến đóng kết nối; thời gian kết nối giới hạn bởi JWT `exp` và tối đa 15 phút tại thời điểm xác thực trong code hiện có.
- Không định nghĩa replay dựa trên `Last-Event-ID`. `id` phục vụ định danh SSE; khôi phục dùng snapshot mới khi reconnect/poll.

Ví dụ wire format:

```text
retry: 3000

id: 3:none
event: snapshot
data: {"shipmentId":"1fa85f64-5717-4562-b3fc-2c963f66afa6","trackingCode":"LGS-1790000000000-AC24E3F1","currentStatus":"IN_TRANSIT","version":3,"driverId":null,"estimatedDeliveryAt":null,"location":null,"stale":true,"complete":false}

: heartbeat

```

### 2.3. Quyền truy cập và lỗi

`tracking-auth.ts` xác minh chữ ký HS256 và `sub` UUID, tra `users` với `is_active=TRUE`; role có hiệu lực lấy từ DB. Quyền đọc gồm `ADMIN`, `DISPATCHER`, Customer sở hữu shipment và Driver có `drivers.user_id` trùng người dùng. Không nhận token trên URL query string.

Lỗi trước khi gửi headers trả JSON `{code, message}`. Lỗi xảy ra khi stream đã bắt đầu sẽ đóng stream, không đổi sang HTTP JSON sau đó. Không nhúng dữ liệu cá nhân/GPS của vận đơn khác vào thông báo lỗi.

## 3. Thiết kế dữ liệu và tính nhất quán

| Nguồn | Thực thể/key | Vai trò trong Tracking |
|---|---|---|
| PostgreSQL | `shipments`, `drivers`, `users` | Tra trạng thái, tài xế, quyền sở hữu, `version`, ETA đã lưu |
| PostgreSQL/PostGIS | `driver_location_history` | Fallback snapshot và điểm cuối phù hợp với chuyến giao |
| PostgreSQL | `driver_latest_locations` | Projection bền vững do GPS Processing quản lý; không phải nguồn truy vấn fallback trực tiếp của Tracking Router |
| Redis Hash | `tracking:driver:{driverId}` (`payload`, `time`, `seq`) | Vị trí nóng, TTL 300 giây do GPS Processing duy trì |
| Redis Pub/Sub | `tracking:updates` | Phát điểm GPS mới đến các Core API instance đã subscribe |
| In-process | `updates` EventEmitter keyed by `shipmentId` | Chuyển thông báo Redis tới từng kết nối SSE cùng tiến trình |

Quy trình đọc `trackingSnapshot`:

1. `authorizedShipment(actor, shipmentId)` tra vận đơn và kiểm tra quyền.
2. Xác định `terminal` từ `current_status` (`DELIVERED`, `FAILED_DELIVERY`).
3. Nếu vận đơn còn hoạt động và có `driver_id`, thử `HGET tracking:driver:{driverId} payload`; chỉ nhận nếu `payload.shipmentId === shipmentId`.
4. Nếu chưa có điểm và có tài xế, đọc `driver_location_history` theo `shipment_id` + `driver_id`, `ORDER BY recorded_at DESC, sequence_number DESC LIMIT 1`. Với terminal, lọc `recorded_at <= delivered_at` hoặc `updated_at` tương ứng, để giữ điểm cuối của chuyến giao.
5. Trả snapshot và tính `stale` từ `location.recordedAt`. Redis lỗi được bắt và chuyển sang truy vấn DB; nếu DB cũng lỗi thì trả lỗi dịch vụ.

Core API chỉ đọc dữ liệu; không cập nhật GPS/Redis và không tạo transaction ghi. GPS Processing thực hiện commit PostgreSQL trước, sau đó gọi `projectLocation`; Lua script so sánh `(time, seq)` nguyên tử trước khi HSET/GEOADD/PUBLISH. Pub/Sub không giữ lịch sử; fallback DB và polling giảm tác động của việc bỏ lỡ thông báo.

## 4. Luồng xử lý

### 4.1. Luồng snapshot và SSE

```mermaid
sequenceDiagram
    actor Client as Customer/Driver/Dispatcher/Admin
    participant API as Core API / Tracking Router
    participant Auth as Tracking Auth
    participant DB as PostgreSQL/PostGIS
    participant Redis as Redis Cache / PubSub
    participant Worker as GPS Processing Worker

    Client->>API: GET /shipments/{id}/tracking/stream (Bearer)
    API->>Auth: authenticate + authorizedShipment
    Auth->>DB: users + shipments + drivers
    DB-->>Auth: active actor + shipment
    Auth-->>API: authorized
    API->>Redis: HGET tracking:driver:{driverId} (nếu chưa terminal)
    alt Cache thiếu/không phù hợp hoặc vận đơn terminal
        API->>DB: SELECT driver_location_history
        DB-->>API: Điểm GPS hợp lệ hoặc null
    end
    API->>Redis: subscribe tracking:updates (nếu chưa complete)
    API-->>Client: SSE retry + snapshot
    Worker->>DB: Ghi GPS và latest projection
    Worker->>Redis: So sánh & publish tracking:updates
    Redis-->>API: LiveLocation (shipmentId)
    API->>API: Kiểm tra driverId và isNewer
    API-->>Client: SSE snapshot mới
    loop Mỗi 5 giây
        API->>Auth: Xác thực lại
        API->>DB: Đọc snapshot/kiểm tra quyền
        API-->>Client: SSE snapshot mới nhất
    end
    alt DELIVERED hoặc FAILED_DELIVERY
        API-->>Client: SSE complete
        API-->>Client: Đóng stream
    end
```

`tracking-routes.ts` sử dụng snapshot đọc từ DB/Redis để định kỳ cập nhật cả trạng thái shipment. SSE nhận điểm qua `updates.on(shipmentId, callback)` và loại điểm khác tài xế hoặc không mới hơn `snapshot.location`; quyền được kiểm tra lại trong chu kỳ polling. Timer heartbeat/poll/expiry và listener phải được cleanup khi response đóng.

### 4.2. Reconnect và hiển thị phía frontend

1. `TrackingMap.tsx` mở stream bằng `fetch()` có header `Authorization` và `Accept: text/event-stream`.
2. `readTrackingStream()` ghép các fragment `ReadableStream`, chuẩn hóa CRLF, bỏ comment heartbeat, parse `snapshot`/`complete`; luôn hủy reader khi kết thúc hoặc lỗi parse.
3. UI so `version` và `(recordedAt, sequenceNumber)` để không hiển thị snapshot/điểm cũ; đổi nhãn connection theo trạng thái nhận dữ liệu.
4. Nếu stream gián đoạn, client thử kết nối lại theo backoff tăng dần (mức trần 15 giây). HTTP `401`, `403`, `404` làm dừng vòng reconnect trong component hiện có; cần cung cấp token hợp lệ để mở một phiên mới.
5. Nếu `complete`, frontend ngừng reconnect và ngừng vẽ tuyến đường đang di chuyển; bản đồ có thể giữ điểm cuối phù hợp.
6. Bản đồ Leaflet hiển thị driver marker, trạng thái stale và điểm giao; tuyến tham khảo có thể lấy từ OSRM qua `fetchDeliveryRoute`. Đây là **đường đi tham khảo phía frontend**, không ghi hay thay đổi `shipments.estimated_delivery_at`.

## 5. Ngoại lệ, bảo mật và khả năng phục hồi

| Tình huống | Xử lý kỹ thuật | Bất biến | AC |
|---|---|---|---|
| JWT không hợp lệ, inactive, trái quyền | `401`/`403` trước SSE; kiểm tra lại quyền định kỳ, đóng stream khi lỗi | Không rò rỉ vị trí | `LT-AC-01`, `LT-AC-02`, `LT-AC-14` |
| Cache Redis thiếu hoặc lỗi | Fallback `driver_location_history` | Chỉ lấy điểm thuộc driver/shipment | `LT-AC-04` |
| Không có GPS, GPS cũ | `location=null`/`stale=true` tương ứng | Không gán vị trí giả | `LT-AC-05`, `LT-AC-06` |
| Pub/Sub sai payload, mất bản tin | Bỏ payload parse lỗi; polling và reconnect từ snapshot | Không phụ thuộc replay | `LT-AC-08`, `LT-AC-10`, `LT-AC-11` |
| Dữ liệu đến muộn, tài xế khác | So `driverId`, `isNewer`; khi polling đối chiếu nguồn bền vững | Không giật lùi marker | `LT-AC-08` |
| Token hết hạn, client quá chậm | Đóng kết nối; frontend mở phiên mới với thông tin xác thực hợp lệ | Không kéo dài stream trái quyền | `LT-AC-09`, `LT-AC-14` |
| Vận đơn terminal | Chọn điểm lịch sử trước thời điểm kết thúc, phát `complete`, dừng | Không lộ tọa độ chuyến sau | `LT-AC-12` |
| Route reference không tải được | Hiển thị lỗi riêng, giữ tracking | Routing không quyết định tính đúng của GPS | `LT-AC-15` |

## 6. Điểm triển khai và giới hạn thay đổi

| Mục tiêu | File | Giới hạn |
|---|---|---|
| Snapshot, SSE, polling, terminal | `apps/core-api/src/tracking-routes.ts` | Giữ REST/SSE contract, timeouts và quyền đã thống nhất |
| JWT/ownership | `apps/core-api/src/tracking-auth.ts` | Không đổi JWT algorithm/role hoặc nới quyền không được phê duyệt |
| Redis projection/subscription | `apps/core-api/src/tracking-cache.ts` | Không đổi key, channel hoặc Lua projection khi chưa phối hợp GPS Processing |
| Data model/ordering | `apps/core-api/src/gps-contract.ts`, `gps-processor.ts` | Không đổi GPS event/DB schema ngoài phạm vi task |
| Stream parser/frontend | `apps/frontend/src/tracking-stream.ts`, `TrackingMap.tsx` | Không đưa JWT vào query string; không thay SLA ETA |
| Route reference | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts` | Không coi OSRM ETA là ETA backend, không thay API ngoài phạm vi |
| Contracts | `docs/api/API-Documentation.md`, `docs/api/openapi.yaml`, `docs/api/event-contract.md` | Chỉ đề xuất sai lệch; sửa contract sau khi được duyệt |

`docs/api/openapi.yaml` đặc tả các endpoint GPS/Tracking của UC04–UC05. Khi triển khai hoặc điều chỉnh API, cần đối chiếu hợp đồng với source code và tests trên nhánh làm việc. Mọi thay đổi API Contract, Database Schema hoặc Event Contract phải được phê duyệt theo `AGENTS.md`.

## 7. Thiết kế kiểm thử

| AC | Kiểu test | Test/đường dẫn liên quan | Test ID |
|---|---|---|---|
| `LT-AC-01`, `LT-AC-02`, `LT-AC-14` | Integration JWT/ownership/expiry | `apps/core-api/test/gps.integration.ts` | `TC-UC05-02`, `TC-SEC-04`, `LT-TC-EXP-01` |
| `LT-AC-03`, `LT-AC-04` | Integration snapshot, Redis cache eviction | `apps/core-api/test/gps.integration.ts` | `TC-UC05-01`, `TC-UC05-04` |
| `LT-AC-05`, `LT-AC-06` | REST integration stale/null | Có thể bổ sung case trong `gps.integration.ts` | `TC-UC05-03` |
| `LT-AC-07`, `LT-AC-08`, `LT-AC-11` | Integration SSE/reconnect, ordering | `gps.integration.ts`, `gps-contract.test.ts` | `TC-UC05-05`–`TC-UC05-07` |
| `LT-AC-09`, `LT-AC-10` | Integration SSE protocol/heartbeat/poll | Bổ sung kiểm thử chuyên biệt nếu thiếu assertion | `TC-UC05-09`, `LT-TC-POLL-01` |
| `LT-AC-12` | Integration & Playwright terminal | `gps.integration.ts`, `test/browser/gps.spec.ts` | `TC-UC05-08` |
| `LT-AC-13`, `LT-AC-15` | UI/Playwright route fallback, stale indicator | `test/browser/gps.spec.ts`, `delivery-route.test.ts` | `LT-TC-UI-01`, `LT-TC-ROUTE-01` |

Kiểm thử hiệu năng `NFR03` và `NFR05` đo riêng trong môi trường tải xác định; `npm test` không chứng minh hai ngưỡng p95. `gps.integration.ts` cần PostgreSQL/PostGIS, Redis, RabbitMQ và test DB riêng. Không dùng thông tin kết quả PASS/FAIL vào tài liệu đặc tả.
