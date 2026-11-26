# GPS Processing – Technical Design

## 1. Ranh giới và trách nhiệm thành phần

GPS Processing vận hành như Worker bất đồng bộ bên cạnh Core API trong mô hình Modular Monolith + Event-Driven Workers. RabbitMQ lưu/điều phối message GPS ingestion và truyền tracking update tới API subscriber qua luồng riêng; PostgreSQL/PostGIS giữ dữ liệu xác thực bền vững; Redis là bản chiếu Hash/Geo/time index để đọc nhanh.

| Thành phần | Trách nhiệm | Vị trí mã nguồn hoặc giao tiếp |
|---|---|---|
| GPS Worker | Vòng đời kết nối, consume, gom batch, điều phối ACK/retry/DLQ, xử lý tín hiệu dừng | `apps/core-api/src/gps-worker.ts` |
| GPS Event Contract | Parse/validate event version 1, chuẩn hóa kiểu và kiểm tra dữ liệu | `apps/core-api/src/gps-contract.ts` |
| GPS Processor | Chống trùng và ghi transaction Postgres; đọc canonical latest, COMMIT, rồi gọi Redis projection và tracking publisher | `apps/core-api/src/gps-processor.ts` |
| GPS Retry | Quyết định retry queue, publish replacement có Confirm, ACK bản gốc | `apps/core-api/src/gps-retry.ts` |
| GPS Broker Adapter | Khai báo queue/exchange/binding và ConfirmChannel | `apps/core-api/src/gps-broker.ts` |
| Publisher Confirm Utility | Publish persistent, mặc định mandatory; xử lý `basic.return`, timeout và channel close; tracking publisher đặt mandatory=false | `apps/core-api/src/gps-publish.ts` |
| Tracking Cache | Redis Lua compare-and-update nguyên tử cho Hash/Geo/time index | `apps/core-api/src/tracking-cache.ts` |
| Tracking Publisher | Publish canonical location gắn vận đơn qua RabbitMQ có confirm, độc lập với kết quả cache có thay đổi hay không | `apps/core-api/src/tracking-updates.ts::publishTrackingUpdate` |
| Worker Health | Readiness HTTP nội bộ khi cấu hình | `apps/core-api/src/gps-worker-health.ts` |
| PostgreSQL Pool | Kết nối DB cho GPS Processor | `apps/core-api/src/db.ts` |
| GPS Schema | Các bảng GPS, FK, index và partition | `database/migrations/001_initial_schema.sql`, `database/migrations/002_gps_tracking.sql` |

GPS Ingestion, các REST tracking route và frontend không thuộc phạm vi chỉnh sửa của feature này, trừ các test tích hợp cần xác minh hợp đồng. Worker không thay đổi `shipments.current_status`, `drivers.availability_status`, `shipment_events` hoặc `outbox_messages`.

## 2. Hợp đồng giao tiếp

### 2.1. RabbitMQ

| Thành phần | Giá trị / điều kiện |
|---|---|
| Topic exchange chính | `logistics.events`, durable |
| Routing key GPS | `driver.location.recorded` |
| Queue Consumer | `tracking.locations`, durable, binding với exchange/routing key trên |
| Queue dead-letter | `tracking.locations.dead`, durable |
| Dead-letter exchange | `tracking.dead`, fanout, durable |
| Retry queue 1 | `tracking.locations.retry.1`, message TTL cấp queue `x-message-ttl=2000` ms |
| Retry queue 2 | `tracking.locations.retry.2`, message TTL cấp queue `x-message-ttl=4000` ms |
| Retry queue 3 | `tracking.locations.retry.3`, message TTL cấp queue `x-message-ttl=8000` ms |
| Message TTL expiry | Message hết TTL trong retry queue được dead-letter trở lại `logistics.events` với routing key `driver.location.recorded` |
| Prefetch | `50` message tại một Consumer |
| Consume mode | `noAck: false`, manual ACK/NACK |
| Publish replacement | `persistent=true`, `mandatory=true`, ConfirmChannel; lỗi khi `basic.return`, timeout 5 giây hoặc channel đóng |
| Message identity | `messageId` giữ `eventId`, nội dung gốc không thay đổi khi retry |
| Retry headers | `x-gps-retry`, `x-gps-attempts`, `x-gps-error=PROCESSING_FAILED` |

Thứ tự retry: lần lỗi đầu chuyển `.retry.1` (2 giây), lần lỗi tiếp theo chuyển `.retry.2` (4 giây), sau đó `.retry.3` (8 giây). Nếu lần xử lý sau ba lần retry vẫn không thành công, phát tới exchange `tracking.dead`. Khi kết thúc, `x-gps-retry=3`, `x-gps-attempts=4`. Message sai JSON/schema không đi qua các lần thử này: `nack(message, false, false)` để chuyển thẳng sang DLQ bằng DLX của queue chính.

Nếu không thể confirm message replacement, **không ACK** message gốc. Đóng kết nối khi cần để Broker redeliver; không được xem việc gọi hàm publish là bằng chứng message đã được nhận.

### 2.2. Event version 1

```json
{
  "eventId": "a13713d6-c112-40e4-b13c-f03e1936ec17",
  "eventType": "DRIVER_LOCATION_RECORDED",
  "schemaVersion": 1,
  "driverId": "55182b91-7285-49a7-992b-e8e42f627626",
  "shipmentId": null,
  "receivedAt": "2026-11-23T08:00:01.000Z",
  "data": {
    "latitude": 21.023,
    "longitude": 105.812,
    "speedKmh": 24,
    "heading": 90,
    "sequenceNumber": 102,
    "recordedAt": "2026-11-23T08:00:00.000Z"
  }
}
```

Đây là **ví dụ định dạng**, không phải bản ghi có thật. `gpsEventSchema` kiểm tra object nghiêm ngặt, `eventType` cố định và `schemaVersion=1`; `driverId` là UUID tài xế (khác với `users.id`). Nếu `shipmentId=null`, vị trí thuộc tài xế nhưng không gắn với vận đơn; vẫn xử lý dữ liệu GPS/Redis nhưng `publishTrackingUpdate()` bỏ qua publish.

### 2.3. Giao tiếp Redis

| Khóa | Kiểu | Nội dung / chính sách |
|---|---|---|
| `tracking:driver:{driverId}` | Hash | `time` = millis của `recordedAt`, `seq`, `payload` JSON của canonical latest; TTL `300s` sau cập nhật mới |
| `drivers:active_locations` | Geo Set | Tọa độ `(longitude,latitude)` theo `driverId`, chỉ khi vĩ độ nằm trong giới hạn Web Mercator |
| `drivers:location_times` | Sorted Set | `driverId` với score = millis `recordedAt` |

Hash có TTL 300 giây, **không đồng nghĩa** tự động TTL cho hai Sorted Set/Geo Set. Consumer của dữ liệu gần tài xế phải xét thời gian cập nhật và trạng thái tài xế theo thiết kế API, không suy rằng mọi Geo member luôn còn mới.

### 2.4. RabbitMQ tracking update đầu ra

`tracking-updates.ts::publishTrackingUpdate(location)` gửi event `TRACKING_LOCATION_UPDATED` với `eventId` của canonical location, `schemaVersion=1`, `occurredAt` tại thời điểm publish và `data=location`; `trackingUpdateSchema` xác thực envelope, gồm `eventId === data.eventId`.

| Thành phần | Giá trị / điều kiện |
|---|---|
| Exchange / routing key | `logistics.events`, type **topic**, durable; `tracking.location.updated` |
| Publish | ConfirmChannel qua `publishGpsConfirmed`, persistent, `mandatory=false`, `expiration: "30000"` (TTL riêng từng message, 30 giây) |
| Đích nhận | Queue riêng mỗi API subscriber: tên do broker cấp, non-durable, exclusive, autoDelete; message TTL cấp queue `x-message-ttl=30000` ms, `x-max-length=1000`; `assertQueue` không cấu hình queue expiration (`x-expires`/`expires`). Không dùng queue `tracking.locations` |
| Điều kiện publish | Canonical location có `shipmentId`; publish cả khi Redis projection không đổi cache |
| Giới hạn | Không có subscriber vẫn có thể confirm; confirm không xác nhận API/browser nhận dữ liệu, queue ephemeral không bảo đảm replay |

Redis Lua không phát tracking update. Tracking broadcast dùng các binding riêng trên topic exchange, không phải fanout exchange `tracking.dead` của DLQ GPS. API subscriber/SSE và snapshot recovery thuộc Live Tracking, không được gộp vào điều kiện ACK của Worker.

## 3. Thiết kế dữ liệu và tính nhất quán

### 3.1. Cấu trúc lưu trữ

**`gps_processed_events`** là ledger không phân vùng, `event_id UUID PRIMARY KEY`. Việc partition `driver_location_history` theo `recorded_at` không được dùng thay khóa duy nhất toàn cục này. Ledger lưu payload gốc (JSONB) và `processed_at` để bảo đảm replay cùng ID không ghi thêm lịch sử dù các lần gửi nằm ở những thời điểm/partition khác nhau.

**`driver_location_history`** ghi từng event mới với FK tới `drivers` và `shipments` (nếu có), geography `POINT` SRID 4326, speed/heading/sequence và timestamps. Tạo geography bằng `ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography`, không hoán đổi kinh độ/vĩ độ. Lịch sử có các phân vùng tháng được khai báo và partition default; không được tùy ý xóa/sửa migration hoặc chính sách partition khi triển khai task Worker.

**`driver_latest_locations`** dùng `driver_id` làm khóa chính, tham chiếu `gps_processed_events.event_id`, chứa `shipment_id`, `recorded_at`, `sequence_number` và payload vị trí hiện hành. Bảng này là **canonical durable projection** để tái tạo Redis sau khi Redis khởi động lại hoặc mất cache.

### 3.2. Transaction ghi batch

`processGpsBatch(events)` thực hiện theo thứ tự:

1. Với các message đã parse, giữ **lần xuất hiện đầu tiên** của mỗi `eventId` trong batch (`Map`). Việc trùng trong batch không được thay payload từ event đến sau.
2. Mượn một PostgreSQL client, `BEGIN`.
3. `INSERT INTO gps_processed_events ... ON CONFLICT (event_id) DO NOTHING RETURNING payload`. Chỉ các payload được `RETURNING` là **fresh events** cần ghi lịch sử/lựa chọn latest.
4. Nếu có fresh events, `INSERT INTO driver_location_history ... FROM jsonb_array_elements(...)`, bảo toàn `recordedAt`, `receivedAt`, `gps_event_id`, `driverId`, `shipmentId` và các trường tùy chọn.
5. `INSERT ... SELECT DISTINCT ON (driver_id)` vào `driver_latest_locations`, lấy điểm lớn nhất trong batch theo `recorded_at DESC, sequence_number DESC` cho mỗi driver; khi đã tồn tại, `ON CONFLICT (driver_id) DO UPDATE ... WHERE (EXCLUDED.recorded_at, EXCLUDED.sequence_number) > (current.recorded_at, current.sequence_number)`.
6. Dù batch chỉ chứa event gửi lại, `SELECT payload FROM driver_latest_locations WHERE driver_id = ANY(...)` với tập driver trong **toàn bộ** batch; giá trị trả về dùng cho Redis projection và tracking publish từ trạng thái chuẩn.
7. `COMMIT`. Nếu bất kỳ truy vấn nào lỗi trước COMMIT thì `ROLLBACK`, giải phóng client và chuyển lỗi lên Worker.
8. **Sau COMMIT**, với từng payload canonical latest trả về, `await projectLocation(location)` rồi `await publishTrackingUpdate(location)`. Không dùng việc cache có thay đổi hay không để quyết định publish; `shipmentId=null` được publisher bỏ qua. Redis hoặc tracking publish lỗi đều làm processor báo thất bại để Worker điều phối retry; lần xử lý lại không insert thêm history cho ID đã có.

Không được nới transaction sang Redis/RabbitMQ hoặc coi COMMIT là điều kiện đủ để ACK khi projection/tracking publish còn lỗi. `settle()` chỉ ACK sau khi toàn bộ `processGpsBatch()` thành công và channel còn mở, hoặc ACK sau confirm replacement theo nhánh lỗi. PostgreSQL COMMIT → Redis projection → tracking publish → ACK là các bước riêng, không phải distributed transaction; độ tin cậy của xử lý GPS dựa trên ledger + redelivery + idempotent projection, không bảo đảm giao đủ mọi tracking update realtime.

### 3.3. Quy tắc thứ tự của vị trí

So sánh sử dụng cặp:

\[(\text{recordedAt},\ \text{sequenceNumber})\]

- Timestamp lớn hơn luôn thắng, kể cả sequence mới nhỏ hơn do thiết bị khởi động lại.
- Timestamp bằng nhau thì sequence lớn hơn thắng.
- Timestamp nhỏ hơn hoặc cặp bằng nhau không được ghi đè `driver_latest_locations`.
- Event đến muộn có ID mới vẫn lưu history để tái dựng hành trình.
- `receivedAt` chỉ biểu diễn thời điểm hệ thống nhận; không dùng thay `recordedAt` để chọn latest.

### 3.4. Redis projection nguyên tử

`projectLocation` chuyển `recordedAt` sang milliseconds và chạy **một** Redis Lua script `PROJECT_LOCATION`. Script đọc Hash hiện hành rồi:

1. Trả `0` nếu timestamp mới nhỏ hơn, hoặc bằng nhau nhưng sequence không lớn hơn.
2. Nếu mới hơn, ghi `time`, `seq`, `payload` vào Hash và đặt `EXPIRE 300`.
3. `GEOADD drivers:active_locations` nếu `abs(latitude) <= 85.05112878`; nếu không, loại member khỏi Geo Set để tránh tọa độ không biểu diễn được.
4. `ZADD drivers:location_times` theo timestamp mới.
5. Trả `1` sau cập nhật cache; không có lệnh publish trong Lua.

Lua ngăn hai Worker song song làm lùi Redis cache, không bảo đảm thứ tự publish RabbitMQ. Sau Lua, processor vẫn publish canonical location gắn vận đơn kể cả khi cache không đổi, để phục hồi lỗi tracking publish sau một lần ghi cache thành công. Tracking update có thể trùng hoặc đến sai thứ tự; route SSE lọc theo tài xế và `isNewer`. TTL Hash là chính sách cache; lịch sử và canonical latest nằm ở PostgreSQL. Live Tracking khôi phục trạng thái bằng snapshot Redis/PostgreSQL, không replay đầy đủ từ queue tracking ephemeral.

## 4. Luồng xử lý

### 4.1. Message hợp lệ và bản ghi mới

```mermaid
sequenceDiagram
    participant MQ as RabbitMQ
    participant W as GPS Worker
    participant PG as PostgreSQL/PostGIS
    participant R as Redis
    MQ->>W: Deliver driver.location.recorded từ tracking.locations (manual ack)
    W->>W: gpsEventSchema.parse, buffer max 50/250 ms
    W->>PG: BEGIN; INSERT ledger ON CONFLICT DO NOTHING
    PG-->>W: Fresh event payloads
    W->>PG: INSERT history, conditional UPSERT latest
    W->>PG: SELECT canonical latest; COMMIT
    PG-->>W: Latest LiveLocation per driver
    W->>R: Lua compare + Hash/Geo/Sorted Set
    R-->>W: Projection complete, có thể không đổi cache
    opt Canonical location gắn vận đơn
        W->>MQ: Publish tracking.location.updated tới logistics.events (topic)
        MQ-->>W: Publisher confirm
        Note over W,MQ: mandatory=false; publish cả khi cache không đổi, không chờ SSE
    end
    W->>MQ: ACK original messages
```

### 4.2. PostgreSQL COMMIT thành công, Redis lỗi

```mermaid
sequenceDiagram
    participant MQ as RabbitMQ
    participant W as GPS Worker
    participant PG as PostgreSQL
    participant R as Redis
    MQ->>W: Deliver event E
    W->>PG: BEGIN; INSERT ledger/history/latest; SELECT canonical latest; COMMIT
    PG-->>W: Committed
    W-xR: projectLocation(canonical latest) fails
    W->>MQ: Publish E to retry.1 (ConfirmChannel)
    MQ-->>W: Publisher Confirm
    W->>MQ: ACK original E
    MQ->>W: Redeliver E after retry message TTL
    W->>PG: BEGIN; INSERT ledger ON CONFLICT DO NOTHING; SELECT canonical latest; COMMIT
    PG-->>W: No fresh history row; canonical latest
    W->>R: projectLocation(canonical latest)
    R-->>W: OK
    opt Canonical location gắn vận đơn
        W->>MQ: Publish tracking.location.updated tới logistics.events (topic)
        MQ-->>W: Publisher confirm
    end
    W->>MQ: ACK retried E
```

Nếu publish replacement không được confirm, Worker phải đóng kết nối để Broker redeliver message gốc. Sơ đồ không hàm ý transaction xuyên PostgreSQL, Redis và RabbitMQ. Nếu Redis đã cập nhật nhưng tracking publish lỗi, Worker cũng điều phối retry; lần xử lý lại vẫn publish canonical location dù Lua không đổi cache. Lỗi Redis được kiểm tra bằng fault injection tại `gps.integration.ts:265`; lỗi tracking publish sau cache và publish lại được kiểm tra tại `gps.integration.ts:280`. Sự tồn tại của các test này không phải kết quả PASS trong lượt alignment tài liệu.

### 4.3. Poison message và phân lập lỗi batch

- Sai JSON, sai schema version hoặc trường bắt buộc: `channel.nack(message, false, false)` từ Consumer; RabbitMQ dead-letter theo queue config.
- Event đúng schema nhưng `driver_id`/`shipment_id` vi phạm FK hoặc gây SQLSTATE nhóm `22`/`23`: với batch nhiều message, chia đôi và xử lý từng nửa đến khi cô lập; phần hợp lệ có thể COMMIT/ACK; event đơn lẻ lỗi tiếp tục qua retry/DLQ.
- Lỗi phụ thuộc DB/Redis hoặc tracking publish không có SQLSTATE nhóm `22`/`23`: giữ batch để retry, tránh phân đôi thành nhiều lượt xử lý cơ sở dữ liệu gây thêm áp lực trong lúc dịch vụ đang ngừng.
- Bất kỳ lỗi khi publish replacement không được confirm: ngừng settling, đóng connection để original unacked được Broker phát lại.

## 5. Ngoại lệ, bảo mật và khả năng phục hồi

| Tình huống | Hành vi | Bất biến phải giữ | AC |
|---|---|---|---|
| JSON/schema poison | NACK không requeue; DLX | Không ghi payload không hợp lệ | `GP-AC-02` |
| Duplicate ID, kể cả khác payload | Giữ payload đã commit đầu tiên; không tạo history mới | Global ID duy nhất | `GP-AC-04`, `GP-AC-05`, `GP-AC-08` |
| Sự kiện đến muộn | Lưu history, không thay latest | Vị trí không lùi | `GP-AC-06`, `GP-AC-07` |
| SQLSTATE 22/23 một phần batch | Chia đôi để cô lập message | Event hợp lệ được xử lý, transaction lỗi rollback | `GP-AC-09` |
| PostgreSQL timeout/down | Rollback rồi chuyển retry | Không ACK thành công giả | `GP-AC-10` |
| Redis down sau DB commit | Retry và dựng lại từ latest bền vững | Không ghi history lặp | `GP-AC-11` |
| Redis GEO không hỗ trợ vĩ độ | Loại member khỏi Geo; giữ Hash/time index, rồi publish riêng qua RabbitMQ nếu có vận đơn | Không vi phạm giới hạn Redis Geo | `GP-AC-12` |
| Hết retry | Publish sang `tracking.dead` có Confirm, rồi ACK original | Không âm thầm làm mất message | `GP-AC-13` |
| Retry publish failure | Không ACK, connection close/redelivery | Message còn đường xử lý lại | `GP-AC-14` |
| Consumer restart | Kết nối lại; ledger và Redis guard chống trùng | At-least-once an toàn | `GP-AC-15` |

**Health và vòng đời:** `gps-worker.ts` thử kết nối lại sau khoảng `3000ms` khi vòng consume dừng lỗi; `SIGINT`/`SIGTERM` đánh dấu stopping và đóng Broker connection. Khi `GPS_WORKER_HEALTH_PORT` được cấu hình, `gps-worker-health.ts` phục vụ `GET /health` trên `127.0.0.1`, trả `200 {status:"ok",service:"gps-worker"}` khi đang consume và không dừng; ngược lại `503`. Đây là readiness **nội bộ container**, không phải API công khai hay metric endpoint.

**Bảo mật vận hành:** RabbitMQ, Redis, PostgreSQL dùng thông tin kết nối từ biến môi trường; chỉ đưa secret qua cơ chế cấu hình an toàn. Không ghi JWT, password, URL chứa mật khẩu vào log. Không tự mở port Worker health ra Internet.

## 6. Điểm triển khai và giới hạn thay đổi

| Mục đích | File/hàm | Giới hạn |
|---|---|---|
| Topology queue và ConfirmChannel | `gps-broker.ts` – `connectGpsBroker` | Không đổi tên exchange/queue/routing key đã chốt |
| Parse, buffer, settle, reconnect | `gps-worker.ts` – `consume`, `settle`, `flush`, `main` | Không tạo HTTP endpoint, không ACK thành công trước COMMIT/projection/tracking confirm |
| Idempotency, transaction, latest | `gps-processor.ts` – `processGpsBatch` | Không thay migration, giữ `event_id` global unique và PostGIS POINT 4326 |
| Retry và DLQ | `gps-retry.ts` – `retryGpsMessage`, `GPS_RETRY_DELAYS` | Không đổi retry policy hay message ID khi chưa có quyết định |
| RabbitMQ confirmed publication | `gps-publish.ts` – `publishGpsConfirmed` | GPS ingestion/replacement dùng mandatory=true, tracking dùng mandatory=false; không ACK trước confirm theo từng luồng |
| Cache projection | `tracking-cache.ts` – `PROJECT_LOCATION`, `projectLocation` | Không làm lùi cache, không dùng Redis làm nguồn bền vững duy nhất |
| Tracking publication | `tracking-updates.ts` – `publishTrackingUpdate` | Giữ topic exchange/routing key, canonical identity và publish trên redelivery dù cache không đổi; không triển khai SSE ở Worker |
| Worker readiness | `gps-worker-health.ts`, `compose.gps.yaml` | Không public health port, không tuyên bố readiness nếu chưa consume |
| Kiểm thử | `apps/core-api/test/gps.integration.ts`, `tracking-updates.integration.ts`, `gps-contract.test.ts` | Chỉ dùng các service của `apps/core-api/test/compose.yaml` |

Không tự sửa `docs/api/openapi.yaml`, event contract, schema/migrations, endpoint Ingestion, chức năng SSE hoặc workflow CI ngoài phạm vi task đã được giao. Nếu đặc tả và source hiện tại khác nhau, báo cáo sai khác và chỉ sửa khi có task/yêu cầu phù hợp; không coi spec là bằng chứng code đã có.

## 7. Thiết kế kiểm thử

| AC | Kỹ thuật kiểm thử | Dữ liệu và điều kiện | Test ID |
|---|---|---|---|
| `GP-AC-01` | Integration | RabbitMQ/Postgres/Redis test; GPS event hợp lệ | `TC-UC04-01` |
| `GP-AC-02` | Integration | JSON lỗi, schema version không tương thích, queue DLQ | `TC-UC04-11` |
| `GP-AC-03` | Integration | 50 message và batch nhỏ đến sau | `TC-INT-06` |
| `GP-AC-04` | Integration | Event lặp trong batch và sau redelivery | `TC-UC04-07` |
| `GP-AC-05` | Integration **cần bổ sung nếu thiếu** | Cùng eventId nhưng payload khác, so ledger/history | `GP-TC-01` |
| `GP-AC-06`, `GP-AC-07` | Integration | Timestamps đảo thứ tự; bằng thời gian khác sequence | `TC-UC04-08` |
| `GP-AC-08` | Integration **cần bổ sung nếu thiếu** | Event quanh ranh giới tháng/partition và replay ID | `GP-TC-02` |
| `GP-AC-09` | Integration | Batch gồm FK sai và event khỏe | `GP-TC-03` |
| `GP-AC-10` | Failure injection | Lỗi DB trước COMMIT | `TC-UC04-12` |
| `GP-AC-11` | Integration + fault injection | Redis lỗi sau DB COMMIT, cùng event được chạy lại | `TC-INT-05` |
| `GP-AC-12` | Integration **cần bổ sung nếu thiếu** | Redis Hash/TTL/Geo/time index, biên latitude và tracking publish riêng qua RabbitMQ | `GP-TC-04` |
| `GP-AC-13` | Integration | 3 retry TTL và DLQ, header attempts | `TC-UC04-12`, `GP-TC-05` |
| `GP-AC-14` | Integration **cần bổ sung nếu thiếu** | Giả lập replacement publish fail/broker close | `GP-TC-06` |
| `GP-AC-15` | Process/Integration | Worker kill/restart, health 200/503 khi đổi trạng thái | `TC-UC04-10`, `GP-TC-07` |
| `GP-AC-16` | Load + recovery | Môi trường đo độc lập; queue depth, tốc độ ingest/process, latency và RPO/RTO | `TC-NFR-01`, `TC-NFR-05`, `TC-NFR-09`, `TC-NFR-10` |

`apps/core-api/test/gps.integration.ts` là nơi có kiểm thử tích hợp dùng **PostgreSQL/PostGIS, RabbitMQ, Redis thật nhưng tách biệt**, gồm Redis fault sau COMMIT và tracking publish failure sau cache update. `tracking-updates.integration.ts` kiểm tra publish không có subscriber, hai subscriber độc lập có queue riêng và reconnect; không chứng minh hai API container sau load balancer. Tài liệu kiểm thử cấp hệ thống `docs/testing/Test-Cases.md` chứa các mã `TC-*`; `GP-TC-*` dành cho những phép thử đặc thù chưa có mã cấp hệ thống. Việc có tên test trong tài liệu không có nghĩa là đã chạy PASS.

**Lệnh kiểm tra từ thư mục gốc repository (PowerShell):**

```powershell
cd apps/core-api
npm ci
npm run typecheck
npm run build
npm test
# Chạy bộ infrastructure test riêng trước integration:
docker compose -f test/compose.yaml up -d --wait
npm run test:integration:gps
# Sau khi kiểm thử:
docker compose -f test/compose.yaml down
```

Không chạy integration/fault-injection hoặc `docker compose down -v` lên môi trường có dữ liệu phát triển/production. Kiểm thử tải đo riêng với môi trường và phương pháp trong NFR; không suy ra đạt thông lượng/latency chỉ từ unit/integration test.

## 8. Truy vết yêu cầu vào thiết kế

| Yêu cầu | Thiết kế áp dụng | Task kiểm chứng |
|---|---|---|
| `GP-REQ-01` | RabbitMQ topology, manual ACK, prefetch | `GP-TASK-01` |
| `GP-REQ-02` | `gpsEventSchema` và NACK poison | `GP-TASK-01`, `GP-TASK-07` |
| `GP-REQ-03` | Micro-batch 50 message/250 ms | `GP-TASK-02` |
| `GP-REQ-04` | Dedup in-batch và ledger `event_id` | `GP-TASK-03` |
| `GP-REQ-05` | PostgreSQL transaction cho ledger/history/latest | `GP-TASK-03`, `GP-TASK-04`, `GP-TASK-06` |
| `GP-REQ-06` | PostGIS history, timestamp, FK/CHECK | `GP-TASK-04` |
| `GP-REQ-07` | Conditional latest UPSERT theo timestamp/sequence | `GP-TASK-04` |
| `GP-REQ-08` | Read canonical latest và Redis replay projection | `GP-TASK-05`, `GP-TASK-06` |
| `GP-REQ-09` | Redis Lua atomic compare Hash/Geo/time index; RabbitMQ tracking publish riêng, kể cả redelivery không đổi cache | `GP-TASK-05` |
| `GP-REQ-10` | ACK sau xử lý hoặc replacement Confirm | `GP-TASK-06`, `GP-TASK-07` |
| `GP-REQ-11` | SQLSTATE 22/23 binary isolation | `GP-TASK-07` |
| `GP-REQ-12` | RabbitMQ durable retry TTL, DLQ, retry metadata | `GP-TASK-07` |
| `GP-REQ-13` | Reconnect, tín hiệu dừng, readiness nội bộ | `GP-TASK-08` |
| `GP-REQ-14` | Health, error logs, broker metrics và bảo vệ secret | `GP-TASK-08`, `GP-TASK-09` |
| `GP-REQ-15` | Kịch bản kiểm thử tải, freshness, RPO/RTO | `GP-TASK-09` |
