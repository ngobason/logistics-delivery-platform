# Live Tracking – Thiết kế kỹ thuật (UC05)

## 1. Ranh giới và trách nhiệm thành phần

Live Tracking là chức năng đọc vị trí/trạng thái từ Core API và đẩy dữ liệu đến trình duyệt qua SSE; không trực tiếp nhận GPS từ thiết bị và không ghi thay đổi vận đơn. GPS Ingestion/Processing dùng luồng RabbitMQ GPS riêng; tracking publisher gửi cập nhật qua RabbitMQ tới API subscriber, rồi SSE route dùng HTTP `res.write()` tới browser. RabbitMQ không trực tiếp truyền SSE hoặc xác nhận browser đã nhận dữ liệu.

| Thành phần | Trách nhiệm | Vị trí mã nguồn |
|---|---|---|
| Express Core API | Mount router, phục vụ REST/SSE | `apps/core-api/src/server.ts` |
| Tracking Router | Snapshot, SSE, heartbeat, polling, kết thúc luồng | `apps/core-api/src/tracking-routes.ts` |
| Authentication/Authorization | Xác thực JWT HS256, tra role người dùng từ DB, kiểm tra quyền trên vận đơn | `apps/core-api/src/tracking-auth.ts` |
| Redis Tracking Cache | Hash cache, Geo/time index do GPS Processing duy trì; Tracking Router đọc Hash cho snapshot | `apps/core-api/src/tracking-cache.ts` |
| Tracking Update Subscriber | Queue riêng mỗi API process; validate message RabbitMQ, EventEmitter theo shipment và manual ACK | `apps/core-api/src/tracking-updates.ts` |
| GPS Processing | Ghi GPS bền vững, đọc canonical latest, COMMIT, chiếu Redis rồi publish tracking update | `apps/core-api/src/gps-processor.ts` |
| GPS Contract | `LiveLocation`, `trackingUpdateSchema`, `isNewer` | `apps/core-api/src/gps-contract.ts` |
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
- Sau snapshot ban đầu, nếu chưa `complete`, route phải `await subscribeUpdates()` thành công trước khi đặt status/headers và `flushHeaders()`. Lỗi subscriber lúc này trả lỗi dịch vụ, không mở SSE. Snapshot đã complete không cần subscribe: gửi `snapshot`, `complete`, rồi đóng.
- `200 text/event-stream`; headers `Cache-Control: private, no-store, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
- Gửi `retry: 3000`, sự kiện `snapshot` đầu tiên, tiếp tục `snapshot` khi vị trí hợp lệ thay đổi hoặc server polling; khi terminal thêm `complete` và đóng.
- Khung SSE là `id: {version}:{eventId|none}`, `event: snapshot|complete`, `data: <TrackingSnapshot JSON>`. Heartbeat là `: heartbeat` mỗi 15 giây.
- Mốc polling Core API là 5 giây, không chạy chồng một lần poll còn dang dở; heartbeat riêng mỗi 15 giây. Hàm `send()` dùng `res.write()`; nếu response đã đóng thì bỏ gửi, buffer `res.writableLength > 64KiB` thì đóng kết nối. Expiry timer giữ mốc `min(JWT exp, thời điểm xác thực ban đầu + 15 phút)`; polling không gia hạn timer này.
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

### 2.4. RabbitMQ tracking subscriber

`tracking-updates.ts` tạo một `TrackingUpdateSubscriber` dùng chung trong mỗi API process. `subscribeUpdates()` dùng lại subscriber/subscription đang hoạt động; queue được tạo khi subscribe, không tạo một queue cho mỗi SSE connection.

| Thành phần | Cấu hình từ source |
|---|---|
| Exchange / routing key | `logistics.events`, type **topic**, durable; bind `tracking.location.updated` |
| Queue | Tên do broker cấp (`assertQueue("")`), `durable=false`, `exclusive=true`, `autoDelete=true` |
| TTL / giới hạn | Message TTL cấp queue `x-message-ttl=30000` ms; `x-max-length=1000`; không cấu hình queue expiration `x-expires`/`expires` |
| Consumer | `prefetch(50)`, `noAck=false`; JSON/schema sai thì `nack(message, false, false)` |
| Message schema | Strict `trackingUpdateSchema`: `eventId` UUID, `eventType=TRACKING_LOCATION_UPDATED`, `schemaVersion=1`, `occurredAt` ISO datetime, `data=LiveLocation`; bắt buộc `eventId === data.eventId` |
| Payload | `data` gồm event/driver/shipment identity, tọa độ, `recordedAt`, `receivedAt`, `sequenceNumber` và speed/heading tùy chọn hoặc null theo GPS schema |
| Publisher | Canonical location có shipment; persistent, confirm, `mandatory=false`, `expiration: "30000"` (TTL riêng từng message) |

Các API process/subscriber độc lập có queue riêng cùng bind topic key để nhận bản sao; không cạnh tranh queue GPS ingestion `tracking.locations` hoặc một queue tracking dùng chung. Đây là topic routing tới nhiều queue, không phải đổi exchange thành type fanout.

Consumer parse JSON và validate `trackingUpdateSchema`; nếu có `data.shipmentId`, gọi `updates.emit(shipmentId, data)` đồng bộ rồi `channel.ack(message)`. Listener route kiểm tra expiry, driver và `isNewer`, gọi `send()`/`res.write()` nếu hợp lệ rồi trả về; ACK không chờ browser xác nhận nhận SSE. Message hợp lệ không có shipment không emit nhưng vẫn ACK. Không có subscriber vẫn có thể broker confirm publish; confirm không bảo đảm giao tới API hoặc browser.

Khi connection/channel đóng hoặc consumer bị cancel, subscriber đóng connection, xóa active subscription và lên lịch reconnect sau khoảng 3 giây; reconnect tạo queue mới. `close()` chặn reconnect bằng stopped/generation guard. Queue non-durable/exclusive/autoDelete và TTL/backlog giới hạn không cung cấp durable replay. Stream đang mở vẫn polling snapshot nếu DB đáp ứng; client reconnect nhận snapshot hiện tại, không replay `Last-Event-ID`. Trạng thái hiện tại được phục hồi, không bảo đảm nhận đủ mọi tracking message trung gian.

## 3. Thiết kế dữ liệu và tính nhất quán

| Nguồn | Thực thể/key | Vai trò trong Tracking |
|---|---|---|
| PostgreSQL | `shipments`, `drivers`, `users` | Tra trạng thái, tài xế, quyền sở hữu, `version`, thông tin để tra ETA động |
| PostgreSQL/PostGIS | `driver_location_history` | Fallback snapshot và điểm cuối phù hợp với chuyến giao |
| PostgreSQL | `driver_latest_locations` | Projection bền vững do GPS Processing quản lý; không phải nguồn truy vấn fallback trực tiếp của Tracking Router |
| Redis Hash | `tracking:driver:{driverId}` (`payload`, `time`, `seq`) | Vị trí nóng, TTL 300 giây do GPS Processing duy trì |
| RabbitMQ | `logistics.events` / `tracking.location.updated` / queue riêng mỗi API subscriber | Truyền tracking update realtime; queue ephemeral, không phải nguồn replay bền vững |
| In-process | `updates` EventEmitter keyed by `shipmentId` | Chuyển dữ liệu RabbitMQ đã validate tới listener SSE cùng tiến trình |

Quy trình đọc `trackingSnapshot`:

1. `authorizedShipment(actor, shipmentId)` tra vận đơn và kiểm tra quyền.
2. Xác định `terminal` từ `current_status` (`DELIVERED`, `FAILED_DELIVERY`).
3. Nếu vận đơn còn hoạt động và có `driver_id`, thử `HGET tracking:driver:{driverId} payload`; chỉ nhận nếu `payload.shipmentId === shipmentId`.
4. Nếu chưa có điểm và có tài xế, đọc `driver_location_history` theo `shipment_id` + `driver_id`, `ORDER BY recorded_at DESC, sequence_number DESC LIMIT 1`. Với terminal, lọc `recorded_at <= delivered_at` hoặc `updated_at` tương ứng, để giữ điểm cuối của chuyến giao.
5. Trả snapshot và tính `stale` từ `location.recordedAt`. Redis lỗi được bắt và chuyển sang truy vấn DB; nếu DB cũng lỗi thì trả lỗi dịch vụ.

Core API chỉ đọc dữ liệu; không cập nhật GPS/Redis và không tạo transaction ghi. GPS Processing SELECT canonical latest trong transaction, COMMIT PostgreSQL, gọi `projectLocation` rồi `publishTrackingUpdate`. Lua so sánh `(time, seq)` và cập nhật Hash/Geo/time index nguyên tử, không publish. Tracking publisher vẫn gửi canonical location gắn vận đơn khi redelivery không đổi cache; RabbitMQ có thể có điểm lặp/sai thứ tự nên route lọc trước khi gửi SSE. PostgreSQL, Redis và RabbitMQ không nằm trong một distributed transaction; fallback DB/polling khôi phục snapshot khi bỏ lỡ cập nhật.

## 4. Luồng xử lý

### 4.1. Luồng snapshot và SSE

```mermaid
sequenceDiagram
    actor Client as Customer/Driver/Dispatcher/Admin
    participant API as Core API / Tracking Router
    participant Auth as Tracking Auth
    participant DB as PostgreSQL/PostGIS
    participant Redis as Redis Hash Cache
    participant Sub as TrackingUpdateSubscriber (API process)
    participant MQ as RabbitMQ logistics.events (topic)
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
    opt Snapshot chưa complete
        API->>Sub: await subscribeUpdates()
        Sub->>MQ: Bảo đảm queue riêng, binding và consume đã sẵn sàng
        Sub-->>API: Subscription ready
    end
    API-->>Client: SSE retry + snapshot
    alt Snapshot ban đầu đã complete
        API-->>Client: SSE complete
        API-->>Client: Đóng stream
    else Snapshot chưa complete
        Worker->>DB: Ghi GPS/latest; SELECT canonical latest; COMMIT
        Worker->>Redis: Lua compare và Hash/Geo/time index projection
        Worker->>MQ: Publish tracking.location.updated có confirm
        MQ-->>Worker: Publisher confirm, không chờ browser
        MQ-->>Sub: TRACKING_LOCATION_UPDATED qua queue riêng
        Sub->>Sub: Parse JSON và validate trackingUpdateSchema
        alt Message sai JSON/schema
            Sub->>MQ: NACK không requeue
        else Message hợp lệ
            Sub->>API: updates.emit theo data.shipmentId nếu có, listener đồng bộ
            API->>API: Kiểm tra expiry, driverId và isNewer
            API-->>Client: res.write SSE snapshot nếu hợp lệ, không chờ client nhận
            API-->>Sub: Listener trả về
            Sub->>MQ: ACK tracking message
        end
        loop Mỗi 5 giây khi stream còn mở
            API->>Auth: Xác thực lại tài khoản và token
            API->>API: trackingSnapshot kiểm tra quyền, đọc Redis Hash hoặc PostGIS
            API-->>Client: SSE snapshot mới nhất
        end
        Note over API,Client: Heartbeat riêng mỗi 15 giây; timer đóng theo expiry ban đầu
        opt Poll phát hiện DELIVERED hoặc FAILED_DELIVERY
            API-->>Client: SSE complete rồi đóng stream
        end
    end
```

`tracking-routes.ts` sử dụng snapshot đọc từ DB/Redis để định kỳ cập nhật cả trạng thái shipment. SSE nhận điểm qua `updates.on(shipmentId, onPoint)` và loại điểm khác tài xế hoặc không mới hơn `snapshot.location`; callback kiểm tra expiry nhưng không query DB cho từng message. Tài khoản/quyền được kiểm tra lại trong polling; lỗi xác thực, quyền hoặc snapshot làm đóng stream. Timer heartbeat/poll/expiry và listener được cleanup khi response đóng. ACK của subscriber sau emit không phụ thuộc browser nhận SSE thành công, kể cả khi không có listener SSE cho shipment đó.

### 4.2. Reconnect và hiển thị phía frontend

1. `TrackingMap.tsx` mở stream bằng `fetch()` có header `Authorization` và `Accept: text/event-stream`.
2. `readTrackingStream()` ghép các fragment `ReadableStream`, chuẩn hóa CRLF, bỏ comment heartbeat, parse `snapshot`/`complete`; luôn hủy reader khi kết thúc hoặc lỗi parse.
3. UI so `version` và `(recordedAt, sequenceNumber)` để không hiển thị snapshot/điểm cũ; đổi nhãn connection theo trạng thái nhận dữ liệu.
4. Nếu stream gián đoạn, client thử kết nối lại theo backoff `min(15_000, 1000 * 2 ** attempts++)` ms, reset số lượt khi callback nhận event. HTTP `401`, `403`, `404` làm dừng vòng reconnect trong component hiện có; cần cung cấp token hợp lệ để mở một phiên mới. Parser không dùng chỉ dẫn `retry:` để đặt timer và không gửi `Last-Event-ID` khi reconnect.
5. Nếu `complete`, frontend ngừng reconnect và ngừng vẽ tuyến đường đang di chuyển; bản đồ có thể giữ điểm cuối phù hợp.
6. Bản đồ Leaflet hiển thị driver marker, trạng thái stale và điểm giao; tuyến tham khảo lấy từ OSRM ở local, hoặc Azure Maps qua Core API ở Cloud. Đây là **đường đi tham khảo phía frontend**, không ghi hay thay đổi `shipments.estimated_delivery_at`.

## 5. Ngoại lệ, bảo mật và khả năng phục hồi

| Tình huống | Xử lý kỹ thuật | Bất biến | AC |
|---|---|---|---|
| JWT không hợp lệ, inactive, trái quyền | `401`/`403` trước SSE; kiểm tra lại quyền định kỳ, đóng stream khi lỗi | Không rò rỉ vị trí | `LT-AC-01`, `LT-AC-02`, `LT-AC-14` |
| Cache Redis thiếu hoặc lỗi | Fallback `driver_location_history` | Chỉ lấy điểm thuộc driver/shipment | `LT-AC-04` |
| Không có GPS, GPS cũ | `location=null`/`stale=true` tương ứng | Không gán vị trí giả | `LT-AC-05`, `LT-AC-06` |
| Tracking message sai JSON/schema, mất bản tin | Subscriber NACK payload lỗi không requeue; snapshot polling/reconnect bù cập nhật bị lỡ | Không phụ thuộc replay | `LT-AC-08`, `LT-AC-10`, `LT-AC-11` |
| Subscriber chưa sẵn sàng khi mở SSE chưa complete | `await subscribeUpdates()` thất bại: trả lỗi trước `flushHeaders`; snapshot đã complete không cần subscribe | Không mở SSE khi subscription ban đầu chưa sẵn sàng | `LT-AC-07` (điều kiện subscription sẵn sàng) |
| Subscriber disconnect khi SSE đã mở | Reconnect sau khoảng 3 giây, queue mới; polling snapshot vẫn chạy nếu DB đáp ứng | Không bảo đảm giao đủ message, không replay `Last-Event-ID` | `LT-AC-10`, `LT-AC-11` |
| Dữ liệu đến muộn, tài xế khác | So `driverId`, `isNewer`; khi polling đối chiếu nguồn bền vững | Không giật lùi marker | `LT-AC-08` |
| Token hết hạn, client quá chậm | Đóng kết nối; frontend mở phiên mới với thông tin xác thực hợp lệ | Không kéo dài stream trái quyền | `LT-AC-09`, `LT-AC-14` |
| Vận đơn terminal | Chọn điểm lịch sử trước thời điểm kết thúc, phát `complete`, dừng | Không lộ tọa độ chuyến sau | `LT-AC-12` |
| Route reference không tải được | Hiển thị lỗi riêng, giữ tracking | Routing không quyết định tính đúng của GPS | `LT-AC-15` |

## 6. Điểm triển khai và giới hạn thay đổi

| Mục tiêu | File | Giới hạn |
|---|---|---|
| Snapshot, SSE, polling, terminal | `apps/core-api/src/tracking-routes.ts` | Giữ REST/SSE contract, timeouts và quyền đã thống nhất |
| JWT/ownership | `apps/core-api/src/tracking-auth.ts` | Không đổi JWT algorithm/role hoặc nới quyền không được phê duyệt |
| Redis projection/cache | `apps/core-api/src/tracking-cache.ts` | Không đổi key hoặc Lua projection khi chưa phối hợp GPS Processing |
| RabbitMQ subscriber | `apps/core-api/src/tracking-updates.ts` | Giữ topic exchange/routing key, queue riêng mỗi process, validation và ACK; không gộp ACK với xác nhận browser nhận SSE |
| Data model/ordering | `apps/core-api/src/gps-contract.ts`, `gps-processor.ts` | Không đổi GPS event/DB schema ngoài phạm vi task |
| Stream parser/frontend | `apps/frontend/src/tracking-stream.ts`, `TrackingMap.tsx` | Không đưa JWT vào query string; không thay SLA ETA |
| Route reference | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts`, `apps/core-api/src/maps-render.ts` | OSRM/Azure chỉ cung cấp tuyến tham khảo; ETA backend dùng resolver nghiệp vụ |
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

`tracking-updates.integration.ts:21` kiểm tra publish không có subscriber, hai subscriber độc lập trong cùng tiến trình có queue khác nhau, message sai schema, reconnect tạo queue mới và shutdown không tự nối lại; không phải kiểm thử hai API container sau load balancer. `gps.integration.ts:167` kiểm tra SSE push/reconnect bằng snapshot, `:190` Redis fallback, `:280` tracking publish lại sau cache update, `:305` JWT expiry, `:311` account revocation và `:334` terminal snapshot/complete. Các test là căn cứ về kịch bản hiện có, không chứng minh đã chạy hoặc đạt NFR; assertion về initial subscriber failure, heartbeat/poll/backpressure cần được đối chiếu hoặc bổ sung riêng nếu còn thiếu.


## Journey / live Tracking ETA integration

The approved contract is defined in `docs/api/API-Documentation.md`, section “GPS Journey and live Tracking ETA integration”, and `docs/api/openapi.yaml`. It supersedes earlier restrictions on a public GPS journey endpoint and stored Tracking ETA.

Journey reads all shipment-scoped GPS history after existing object authorization, with a keyset cursor over recorded time (microsecond precision), sequence and event ID. It retains historical drivers and original GPS fields; earlier backfill requires restarting traversal. Worker event-ID deduplication and all GPS transaction/projection rules remain unchanged.

Tracking uses the existing `readLiveShipmentEtas()` helper after authorization for REST, initial SSE and five-second polls. Each accepted GPS point is pushed immediately with the last evaluated ETA. Active polls preserve newer positions for the same assignment. Terminal polls always send the frozen snapshot and complete event before closing. Errors close an opened SSE stream. Subscriber emit/ACK, expiry, heartbeat and completion remain under their existing lifecycle. No ETA or business data is persisted.

Integration verification: `test/journey-tracking.integration.ts` for production HTTP routes, permissions, cursor/backfill and shared ETA; `test/gps.integration.ts` for real Worker deduplication, ordering and SSE lifecycle.

## D2.5c.2 — Azure Maps presentation

See [API contract](../../api/openapi.yaml) and [system architecture §9.3](../../architecture/System-Architecture.md). Both Leaflet views share the provider layer. Cloud image selects `azure` at build time; Core runtime may enable or disable its Azure connection. Local retains OSM/OSRM and disabled build mode suppresses provider requests.

Azure route input consists of the two already available coordinates. Core validates the fixed request and adapts the road geometry to the existing `DeliveryRoute`. No new shipment access, database schema, history event or ETA calculation is involved. The Azure refresh interval is 60 seconds, with 100 m movement threshold, cancellation on destination/session/terminal changes and no unchanged-origin retry after a failed attempt. Actual journey continues to render the original GPS coordinates.

Viewport attribution is refreshed on pan/zoom/resize; tiles stay hidden while attribution for the new viewport is unavailable. Tile work is bounded and abortable, and object URLs are released after decode or cancellation. The tile client honors same-origin `Retry-After` cooldowns and pauses queued and new tile requests until they expire. Provider errors map to UI fallback without clearing authorized GPS state.
