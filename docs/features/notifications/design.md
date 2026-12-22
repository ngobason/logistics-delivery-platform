# Notifications (UC08) – Technical Design

## 1. Ranh giới thành phần và trách nhiệm

Notifications là consumer của business events do Core API ghi trong Transactional Outbox và Outbox Publisher phát qua RabbitMQ. Consumer áp dụng chính sách UC08, tìm Customer, gửi bằng provider và xử lý kết quả. Thiết kế không chuyển quyền gửi thông báo về request handler của Core API và không dùng các queue RabbitMQ tracking realtime phục vụ API/SSE như một hàng đợi thông báo bền vững.

| Thành phần | Trách nhiệm | Vị trí / giao tiếp |
|---|---|---|
| Shipment / Dispatch / Status | Commit nghiệp vụ, lịch sử và Outbox | `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts` |
| Outbox Publisher | Phát business event đáng tin cậy, không gọi provider | `apps/core-api/src/outbox-publisher.ts` |
| RabbitMQ | Topic exchange/queue business events; delivery/redelivery | `logistics.events` → `logistics.notifications`, binding `shipment.#` |
| Notification Worker | Validate, áp chính sách, deduplicate, quyết định ACK/retry/DLQ | Thành phần của kiến trúc UC08; triển khai và kiểm chứng theo `tasks.md` |
| Notification Policy / Composer | Ánh xạ event tới mốc/thông điệp và người nhận | Thành phần thiết kế; xác định module thực thi sau khi đối chiếu source |
| Notification Provider Adapter | Interface gửi qua Mock Provider; cho phép mở rộng kênh được chốt | Thiết kế Mock Provider; không mặc định bổ sung SMTP/webhook thật |
| PostgreSQL | Đọc shipment/customer, lưu trạng thái idempotency bền vững khi có thiết kế được phê duyệt | Yêu cầu thiết kế lưu deduplication phải được phê duyệt trước khi bổ sung migration |
| UC07 / ETA | Đánh giá `lateRisk` theo quy tắc | `apps/core-api/src/late-delivery.ts`; chưa có trigger notification riêng |
| GPS Processing / Tracking | Cung cấp vị trí tài xế hợp lệ và điểm giao để đánh giá khoảng cách | `gps-processor.ts`, `tracking-cache.ts`; giao diện tích hợp cần thống nhất với nhóm phụ trách GPS/Tracking |
| Operator | Giám sát log, số lần retry/DLQ, vận hành restart và xử lý message lỗi | Compose và quy trình vận hành cần bổ sung trong phạm vi đã phê duyệt |

### Ranh giới hợp đồng và các thành phần triển khai

Outbox Publisher và Notification Worker dùng exchange `logistics.events` và queue durable `logistics.notifications`. Queue nhận ba business event qua `shipment.#` và hai yêu cầu nội bộ qua các binding chính xác tại [Event Contract Mục 7.1](../../api/event-contract.md#71-yêu-cầu-thông-báo-nội-bộ-uc08-v1). Worker tái sử dụng provider giả lập, lưu kết quả bền vững và cơ chế retry/DLQ cho cả hai nhóm.

## 2. Hợp đồng giao tiếp

### 2.1. Đầu vào business event hiện hành

| Event | Routing key | Chính sách thông báo Customer |
|---|---|---|
| `SHIPMENT_CREATED` | `shipment.created` | Queue nhận được nhưng **không phải mốc gửi bắt buộc** theo bảng trigger UC08; không gửi tự động nếu chưa bổ sung chính sách |
| `DRIVER_ASSIGNED` | `shipment.assigned` | Thông báo đã phân công tài xế |
| `SHIPMENT_STATUS_CHANGED`, `toStatus=PICKED_UP` | `shipment.status.changed` | Thông báo đã lấy hàng |
| `SHIPMENT_STATUS_CHANGED`, `toStatus=DELIVERED` | `shipment.status.changed` | Thông báo giao thành công |
| `SHIPMENT_STATUS_CHANGED`, `toStatus=FAILED_DELIVERY` | `shipment.status.changed` | Thông báo giao thất bại; lý do theo dữ liệu được phép |
| `SHIPMENT_STATUS_CHANGED` ở các chuyển đổi khác | `shipment.status.changed` | Không gửi chỉ vì event thuộc cùng routing key, trừ khi chính sách UC08 được mở rộng và duyệt |

Message envelope v1 gồm `eventId`, `eventType`, `schemaVersion=1`, `shipmentId`, `shipmentVersion`, `occurredAt`, `data`. `DRIVER_ASSIGNED.data` có `driverId`, `previousStatus`, `newStatus`; `SHIPMENT_STATUS_CHANGED.data` có `fromStatus`, `toStatus`, `actorId`, `reason`. Kiểm tra schema và loại event trước khi truy vấn hoặc dựng nội dung.

Không phát minh routing key/bảng payload cho cảnh báo trễ và gần đích. `LATE_RISK` không thuộc danh sách trạng thái. Các nhóm cảnh báo này có nhu cầu theo FRD, nhưng phải hoàn thiện **hợp đồng tích hợp của nguồn trigger** trước khi Worker triển khai consumption.

### 2.2. Đầu ra tới provider

Một interface nội bộ có trách nhiệm nhận một yêu cầu gửi gồm định danh truy vết, loại thông báo, người nhận/kênh đã kiểm tra và nội dung phù hợp; trả kết quả thành công, thất bại tạm thời, thất bại vĩnh viễn hoặc không chắc chắn do timeout. Đây là **đặc tả interface nội bộ**, không phải API HTTP công khai và không phải Event Contract mới.

Mock Provider dùng cấu hình test để ghi nhận calls, trả success, 5xx/timeout hoặc lỗi xác định. Kênh production (email/webhook) chỉ được bổ sung khi lựa chọn provider và chính sách lưu dữ liệu đã được chốt. Không đưa địa chỉ thật hoặc secret vào fixture.

### 2.3. Trạng thái nhận message

- **Thành công / bỏ qua đúng chính sách:** ACK sau khi xử lý hoàn tất và trạng thái liên quan đã được lưu bền vững nếu có tác động gửi.
- **Lỗi tạm thời:** không ACK rồi làm mất message. Chỉ ACK message nguồn sau khi việc retry đã được broker hoặc kho bền vững chấp nhận theo cơ chế được duyệt; nếu không, giữ điều kiện để message có thể redeliver.
- **Lỗi vĩnh viễn / quá retry:** chuyển sang luồng lỗi/DLQ có truy vết theo chính sách trước khi ACK message gốc; tránh vòng lặp vô hạn.
- **Worker crash trước ACK:** RabbitMQ có thể giao lại message; Worker phải tra trạng thái chống trùng bền vững.

Không sử dụng ACK Publisher Confirm như ACK của consumer và không nhầm `outbox_messages.FAILED` với Notification DLQ.

## 3. Thiết kế dữ liệu và tính nhất quán

### 3.1. Dữ liệu đã có

| Bảng / trường | Mục đích |
|---|---|
| `shipments.id`, `customer_id`, `current_status`, `driver_id`, `dropoff_geom` | Xác định vận đơn/Customer và điều kiện liên quan |
| `users.id`, `email`, `phone`, `is_active`, `role` | Truy xuất người nhận hợp lệ theo kênh và chính sách |
| `shipment_events` | Lịch sử nghiệp vụ và định danh event của Core |
| `outbox_messages` | Bản tin chờ phát và trạng thái Publisher; **không phải** bảng delivery status |
| `driver_latest_locations`, `driver_location_history` | Dữ liệu GPS bền vững do phần GPS xử lý; không chứa kết quả gửi thông báo |

Nguồn danh tính nhận thông báo là Customer gắn với vận đơn. `recipient_phone` của người nhận hàng **không mặc nhiên** thay thế tài khoản Customer. Truy vấn lấy dữ liệu tối thiểu cần thiết, không trộn dữ liệu của vận đơn khác và không log thông tin liên hệ.

### 3.2. Dedupe và ghi nhận kết quả

Cơ chế chống gửi trùng phải có định danh ổn định trên một tổ hợp **sự kiện/điều kiện + loại thông báo + người nhận/kênh theo chính sách**. Trong trường hợp business event, `eventId` là nguồn định danh sự kiện. Cần ghi nhận trạng thái xử lý sau khi thành công và kiểm soát nhiều consumer chạy đồng thời; kiểm tra bộ nhớ của một process là không đủ. Với near-destination, khóa phải nhận diện **mốc cảnh báo của vận đơn**, không lấy từng `gps_event_id` làm khóa để tránh gửi ở mọi điểm GPS.

Hai migration hiện tại **không có** bảng dành cho Notification delivery/deduplication. Không tự coi bảng `outbox_messages` là kho trạng thái gửi và không tự thêm bảng/index vào tài liệu DB chung. Lựa chọn cơ chế lưu bền vững (schema tối thiểu, uniqueness, concurrent claim, trạng thái và cơ chế recovery) là hạng mục thiết kế bắt buộc **cần phê duyệt trước khi sửa migration**. Tương tự, tên queue retry/dead, TTL và headers cần được chốt cùng Event Contract/kiến trúc trước khi khai báo chính thức.

Với provider có idempotency key, dùng cùng định danh ổn định để giảm lặp. Nếu provider đã gửi nhưng response timeout hoặc Worker crash trước khi ghi trạng thái, hệ thống không thể mặc nhiên bảo đảm không gửi lặp bằng DB cục bộ; phải có chính sách xử lý trạng thái không chắc chắn và kiểm thử riêng. Mức bảo đảm tổng thể vẫn là at-least-once, không tuyên bố exactly-once.

### 3.3. Transaction và ranh giới thất bại

1. Core `COMMIT` (`shipments`, `shipment_events`, `outbox_messages`) trước khi event được phát.
2. Outbox Publisher dùng Publisher Confirm với Broker, rồi cập nhật `outbox_messages` theo cơ chế riêng.
3. Notification Worker chỉ tác động tới dữ liệu liên quan notification và provider, **không sửa** transaction vận đơn đã commit.
4. Provider thất bại không được thực hiện rollback hoặc gọi lại API cập nhật trạng thái vận đơn.
5. Khi replay event, một quyết định gửi/bỏ qua được xác lập bằng chính sách và trạng thái bền vững, không dựa vào thứ tự RabbitMQ được suy đoán từ `occurredAt`.

## 4. Luồng xử lý

### 4.1. Thông báo nghiệp vụ bình thường

```mermaid
sequenceDiagram
    autonumber
    participant API as Core Shipment API
    participant DB as PostgreSQL
    participant PUB as Outbox Publisher
    participant MQ as RabbitMQ
    participant NW as Notification Worker
    participant NP as Mock Provider
    API->>DB: BEGIN - Update shipment, history, Outbox
    API->>DB: COMMIT
    PUB->>DB: Read due Outbox event
    PUB->>MQ: Publish event (publisher confirm)
    MQ-->>NW: Deliver event via logistics.notifications
    NW->>NW: Validate envelope & UC08 trigger policy
    alt Not a notification milestone
        NW-->>MQ: ACK after policy processing
    else Eligible milestone
        NW->>DB: Load shipment & Customer, check durable dedupe
        NW->>NP: Send via provider interface
        NP-->>NW: Result
        NW->>DB: Persist successful outcome
        NW-->>MQ: ACK after durable outcome
    end
```

Sơ đồ thể hiện luồng danh nghĩa; việc lưu trạng thái delivery cần cơ chế đã được phê duyệt. Không suy diễn là DB hiện đã có bảng tương ứng.

### 4.2. Retry, DLQ và redelivery

```mermaid
sequenceDiagram
    autonumber
    participant MQ as RabbitMQ
    participant NW as Notification Worker
    participant DB as Durable dedupe state
    participant NP as Mock Provider
    MQ-->>NW: Deliver event E
    NW->>DB: Check event E / notification type
    alt Previously confirmed success
        NW-->>MQ: ACK without a new provider call
    else Needs send
        NW->>NP: Send notification
        alt Temporary error
            NP--xNW: Timeout / 5xx
            NW->>MQ: Durable retry handoff with bounded backoff
            NW-->>MQ: ACK original only after safe handoff
        else Exhausted / permanent error
            NP--xNW: Failure
            NW->>MQ: Durable error/DLQ handoff
            NW-->>MQ: ACK original only after safe handoff
        else Success
            NP-->>NW: Confirm success
            NW->>DB: Persist successful outcome
            NW-->>MQ: ACK
        end
    end
```

Các tên queue retry, lịch backoff và cơ chế lưu dedupe **chưa được chuẩn hóa** trong source/hợp đồng chung; không sử dụng tên cụ thể ở sơ đồ này.

### 4.3. Cảnh báo nguy cơ trễ và gần điểm giao

- **Nguy cơ giao trễ.** `enqueueLateRisk()` nhận ETA trực tiếp từ caller UC07, khóa vận đơn theo phiên bản đã đánh giá và dùng `evaluateLateDelivery()` trên trạng thái và hạn cam kết hiện tại. Giá trị `isOverdue` không tạo yêu cầu thông báo. GPS Worker gọi chung `readLiveShipmentEtas()` với UC07 và dùng cùng transaction và thời điểm đánh giá để ghi yêu cầu.
- **Gần điểm giao.** `enqueueNearDestination()` khóa điểm chuẩn trong `driver_latest_locations`, đối chiếu lịch sử theo event, tài xế, vận đơn và thời điểm, rồi khóa vận đơn `IN_TRANSIT` của đúng tài xế. Tính `ST_Distance` theo geography. Cửa sổ GPS là 0–30 giây theo `recordedAt`, với ngưỡng nghiêm ngặt dưới 1.000 m. GPS Worker gọi helper sau khi upsert thực sự tiến vị trí chuẩn và trước commit. GPS giao lại vẫn có thể phục hồi projection, còn yêu cầu thông báo đã được giữ trong Outbox.
- **Transaction và giao trễ.** Caller giữ quyền commit/rollback. Migration `005_notification_triggers.sql` thêm hai mốc, kết quả `SUPPRESSED` và unique index cho cả Outbox lẫn delivery. Worker kiểm tra trạng thái ngay trước khi ghi nhận bắt đầu gọi provider, kể cả khi retry. Nếu không còn đủ điều kiện, Worker lưu kết quả bỏ qua và ACK mà không dùng thêm lượt gửi. Thay đổi vị trí, tài xế hoặc ETA sau khi enqueue không được đánh giá lại ở bước này. Vẫn có khoảng thời gian sau commit kiểm tra trạng thái và trước tác động từ provider.

## 5. Ngoại lệ, bảo mật và phục hồi

| Tình huống | Xử lý | Bất biến / AC |
|---|---|---|
| RabbitMQ redelivery hoặc replay Outbox | Kiểm tra trạng thái gửi bền vững; không cấp eventId mới | `NT-AC-08`, `NT-AC-09` |
| Provider 503/timeout | Retry hữu hạn; bảo toàn định danh, quản lý trạng thái không chắc chắn | `NT-AC-07`, `NT-AC-10`, `NT-AC-18` |
| Provider lỗi vĩnh viễn hoặc hết retry | Luồng lỗi/DLQ có eventId/shipmentId, không kẹt queue | `NT-AC-11` |
| Envelope sai schema/version | Không gửi; xử lý lỗi có truy vết | `NT-AC-12` |
| Thiếu Customer/kênh hợp lệ | Không dùng fallback sang người nhận sai | `NT-AC-05` |
| Worker crash trước ACK | Redelivery an toàn, trạng thái bền vững | `NT-AC-09`, `NT-AC-17` |
| Cảnh báo trễ nhưng vận đơn terminal | Không tạo late-risk ngoài điều kiện UC07 | `NT-AC-14` |
| GPS stale/duplicate hoặc nhiều điểm dưới ngưỡng | Chỉ xét dữ liệu hợp lệ và mốc chưa thông báo | `NT-AC-15` |
| Cấu hình sai hoặc secret lộ trong log | Fail-safe và không log secret/PII | `NT-AC-16`, `NT-AC-17` |

Thông báo chỉ được gửi tới đối tượng có quan hệ nghiệp vụ với `shipmentId`. Worker dùng tài khoản/kết nối dịch vụ tối thiểu, bảo vệ thông tin liên hệ, loại bỏ dữ liệu không cần thiết khỏi log, Mock Provider và DLQ nơi có quyền truy cập rộng.

## 6. Điểm triển khai và giới hạn thay đổi

| Mục đích | File hiện có / file dự kiến | Giới hạn |
|---|---|---|
| Event source / RabbitMQ topology | `apps/core-api/src/outbox-publisher.ts`; `docs/api/event-contract.md` | Không đổi ba business events, exchange/routing/binding khi chưa phê duyệt |
| Customer lookup | `apps/core-api/src/db.ts`; migration `database/migrations/001_initial_schema.sql` | Không giả định có notification table |
| Worker lifecycle/consumer | `apps/core-api/src/notification-worker.ts` (dự kiến) | Không chỉnh sửa API handlers để gọi provider đồng bộ |
| Policy và validation | `apps/core-api/src/notification-policy.ts` (dự kiến) | Không phát sinh status mới hoặc business event mới |
| Provider adapter / Mock | `apps/core-api/src/notification-provider.ts` (dự kiến) | Không mặc định có email/webhook production |
| Dedupe/Retry/DLQ | Module và migration **chỉ sau quyết định thiết kế** | Không tự đặt bảng, unique index, queue/TTL/routing |
| Late-risk integration | `apps/core-api/src/late-delivery.ts`, module xử lý trigger dự kiến | Không biến `lateRisk` thành trạng thái hoặc routing mới không được duyệt |
| Near-destination integration | `gps-processor.ts`, `tracking-cache.ts`, `docs/features/gps-processing/` | Không sửa pipeline GPS Processing khi chưa thống nhất hợp đồng tích hợp |
| Runtime / CI | `compose.yaml`, `apps/core-api/package.json`, `.github/workflows/` | Không tự bật service nếu dependencies/cấu hình chưa hoàn chỉnh |

## 7. Thiết kế kiểm thử

| AC | Phương pháp | Trường hợp / file kiểm thử |
|---|---|---|
| `NT-AC-01`–`NT-AC-06` (gồm `NT-AC-02`, `NT-AC-03`, `NT-AC-04`) | Unit policy + integration queue, mock provider và DB người nhận | `TC-UC08-01`; `test/notification-worker.test.ts` (dự kiến) |
| `NT-AC-07` | Integration DB commit + provider 503 | `TC-UC08-02`, `TC-FT-03` |
| `NT-AC-08`–`NT-AC-09` | Redelivery/crash/restart, kết quả gửi bền vững | `TC-UC08-05`; integration test dự kiến |
| `NT-AC-10` | Provider lỗi tạm thời rồi thành công, quan sát ACK/retry | `TC-UC08-03` |
| `NT-AC-11` | Provider lỗi vượt giới hạn, xem DLQ | `TC-UC08-04` |
| `NT-AC-12` | Message sai schema/eventType/version, xử lý an toàn | Unit negative tests dự kiến |
| `NT-AC-13`–`NT-AC-14` | Late-risk hợp lệ và terminal/missing ETA | Test rule/trigger dự kiến; `late-delivery.test.ts` hiện chỉ kiểm tra rule |
| `NT-AC-15` | GPS ở 1,2 km, 0,8 km, 0,7 km, duplicate/restart | `TC-UC08-06`; integration test GPS-Notification dự kiến |
| `NT-AC-16`–`NT-AC-18` | Scrub logs, invalid config, restart/timeout ambiguity | Unit/integration và fault injection dự kiến |

Các bài `TC-UC08-*` trong `docs/testing/Test-Cases.md` là đặc tả kiểm thử; các test `test/notifications.integration.ts` và `test/notification-worker.test.ts` phải được bổ sung theo task, sau khi các contract thiết yếu được chốt. Kiểm thử Worker dùng môi trường RabbitMQ/PostgreSQL/Mock Provider tách biệt, không gửi tới địa chỉ thật.

## D2.5b.4h.5 · F05

Migration `006` tạo `customer_notification_inbox` rỗng. Worker dùng envelope đã validate và lưu mốc inbox trước khi gọi provider hoặc ACK. `IN_TRANSIT` chỉ ghi inbox. Mốc gần điểm giao đối chiếu envelope với Outbox row đã commit và có thể được ghi sau khi vận đơn đã giao. Mock Provider vẫn kiểm tra trạng thái `IN_TRANSIT` tại thời điểm gửi. Khóa event ID và shipment/mốc chống trùng và giữ `read_at` khi nhận lại. Khi ghi lỗi, Worker dùng cơ chế DEFER. Retry provider dùng định danh đã lưu.

API yêu cầu role Customer, khớp recipient và quyền sở hữu vận đơn hiện tại. `read_at` giữ lần đọc đầu tiên. Chuông tải khi mở và làm mới mỗi 30 giây khi trang hiển thị.
