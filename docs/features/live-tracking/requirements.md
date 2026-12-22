# Live Tracking – Yêu cầu chức năng (UC05)

## 1. Mục đích và phạm vi

Live Tracking cho phép người dùng có quyền theo dõi trạng thái và vị trí liên quan đến một vận đơn qua REST snapshot và Server-Sent Events (SSE). Giao diện hiển thị trạng thái giao hàng, vị trí mới nhất của tài xế, độ mới của dữ liệu và bản đồ theo dõi. Khi kết nối bị gián đoạn, client kết nối lại và đồng bộ từ snapshot hiện hành.

Feature này tiêu thụ dữ liệu được **GPS Ingestion** tiếp nhận và **GPS Processing** ghi bền vững vào PostgreSQL/PostGIS, đồng thời cập nhật Redis và publish tracking update qua RabbitMQ tới API subscriber. Live Tracking không phát sinh sự kiện GPS, không thay đổi trạng thái vận đơn, không tự phân công tài xế và không tính hoặc ghi `estimatedDeliveryAt`. Việc tìm tài xế gần nhất thuộc chức năng hỗ trợ Dispatch; việc ước lượng ETA nghiệp vụ thuộc feature ETA Estimation.

Phạm vi áp dụng: UC05 theo `FRD-Logistics-Delivery-Platform.md`; các yêu cầu `FR-UC05-01`–`FR-UC05-07` và NFR03, NFR05, NFR17, NFR20–NFR22.

## 2. Actor, quyền truy cập và điều kiện tiên quyết

| Actor | Quyền | Điều kiện |
|---|---|---|
| CUSTOMER | Đọc snapshot và SSE của vận đơn mình sở hữu | JWT hợp lệ; `shipments.customer_id` trùng `users.id` |
| DRIVER | Đọc snapshot và SSE của vận đơn được phân công | JWT hợp lệ; `drivers.user_id` trùng `users.id` của tài xế được gán |
| DISPATCHER | Đọc tracking của vận đơn | JWT hợp lệ; tài khoản đang hoạt động |
| ADMIN | Đọc tracking của vận đơn | JWT hợp lệ; tài khoản đang hoạt động |

Các API yêu cầu `Authorization: Bearer <JWT>`; quyền lấy từ bảng `users`, không tin vào role tự khai trong token hay query string. `shipmentId` phải là UUID và phải tham chiếu đến vận đơn tồn tại. Dữ liệu vị trí chỉ có thể hiển thị khi có điểm GPS phù hợp với vận đơn/tài xế tương ứng; thiếu dữ liệu không phải lỗi nghiệp vụ.

## 3. Dữ liệu đầu vào và đầu ra

### 3.1. REST snapshot

`GET /api/v1/shipments/{shipmentId}/tracking`

| Đầu vào | Kiểu/định dạng | Quy tắc |
|---|---|---|
| `shipmentId` | UUID trong path | Bắt buộc, hợp lệ |
| `Authorization` | Bearer JWT trong header | Bắt buộc; kiểm tra quyền theo đối tượng |

Trả `200 OK`, `Content-Type: application/json` và `Cache-Control: private, no-store` với cấu trúc:

| Thuộc tính | Kiểu | Ý nghĩa |
|---|---|---|
| `shipmentId` | UUID | Vận đơn đang được theo dõi |
| `trackingCode` | string | Mã theo dõi vận đơn |
| `currentStatus` | ShipmentStatus | Trạng thái nghiệp vụ hiện tại |
| `version` | integer | Phiên bản vận đơn |
| `driverId` | UUID hoặc `null` | Tài xế được phân công |
| `estimatedDeliveryAt` | timestamp hoặc `null` | Tính khi đọc REST, mở SSE và poll mỗi 5 giây. Push GPS giữ ETA của lần tính gần nhất |
| `location` | LiveLocation hoặc `null` | Điểm GPS phù hợp với vận đơn/tài xế |
| `stale` | boolean | `true` nếu thiếu GPS hoặc `recordedAt` quá 30 giây so với thời điểm xử lý |
| `complete` | boolean | `true` khi `DELIVERED` hoặc `FAILED_DELIVERY` |

`LiveLocation` gồm `eventId`, `driverId`, `shipmentId`, `latitude`, `longitude`, `recordedAt`, `receivedAt`, `sequenceNumber`; `speedKmh`, `heading` có thể nhận `null`/không có theo nguồn dữ liệu. Timestamp hiển thị dạng ISO 8601. Các trường không được tùy tiện thêm vào hợp đồng công khai.

### 3.2. SSE

`GET /api/v1/shipments/{shipmentId}/tracking/stream`

- Xác thực/phân quyền và lấy snapshot như REST; với vận đơn chưa complete, phải chờ `subscribeUpdates()` thành công trước `flushHeaders()`. Thành công trả `200` và `Content-Type: text/event-stream`; subscriber chưa sẵn sàng thì trả lỗi dịch vụ trước khi mở SSE.
- Phát chỉ dẫn `retry: 3000`, sau đó sự kiện `snapshot` đầu tiên; cập nhật vị trí hợp lệ tiếp tục phát `snapshot` với cùng cấu trúc dữ liệu.
- `id` của event có dạng `{version}:{eventId}`, dùng `none` nếu snapshot không có GPS.
- Duy trì heartbeat dạng comment `: heartbeat` khoảng 15 giây/lần; server đọc lại snapshot khoảng 5 giây/lần để khôi phục cập nhật đã lỡ và cập nhật trạng thái.
- Với vận đơn kết thúc, phát `snapshot` với `complete=true`, tiếp đó `complete`, rồi đóng stream.
- `retry: 3000` là chỉ dẫn SSE của server; cơ chế reconnect thực tế của frontend được quy định riêng ở Mục 5.

### 3.3. Tracking update nội bộ

API nhận `TRACKING_LOCATION_UPDATED` version `1` qua topic exchange durable `logistics.events`, routing key `tracking.location.updated`. Envelope gồm `eventId`, `eventType`, `schemaVersion`, `occurredAt`, `data=LiveLocation`; `eventId` phải trùng `data.eventId`. Mỗi API process dùng chung một `TrackingUpdateSubscriber`; khi subscribe, tạo queue riêng tên do broker cấp, non-durable, exclusive, autoDelete, với message TTL cấp queue `x-message-ttl=30000` ms, `x-max-length=1000`, prefetch 50. `assertQueue` không cấu hình queue expiration (`x-expires`/`expires`); TTL message không phải thời gian sống của queue.

Subscriber xác thực JSON/schema, emit theo `data.shipmentId` tới listener nội bộ rồi ACK RabbitMQ. Listener SSE gọi đồng bộ, lọc tài xế/thứ tự và dùng `res.write()`; ACK không chờ browser xác nhận đã nhận SSE. Payload sai bị NACK không requeue. Queue ephemeral không phải durable replay log; snapshot Redis/PostgreSQL phục hồi trạng thái hiện tại khi bỏ lỡ cập nhật.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu có thể kiểm thử | Nguồn FRD |
|---|---|---|
| `LT-REQ-01` | Xác minh Bearer JWT, người dùng đang hoạt động và hiệu lực phiên trước khi trả dữ liệu hoặc mở SSE. | `FR-UC05-01` |
| `LT-REQ-02` | Kiểm tra quyền sở hữu/phân công theo vận đơn; từ chối truy cập trái quyền, không rò rỉ GPS. | `FR-UC05-01` |
| `LT-REQ-03` | Cung cấp REST snapshot gồm metadata vận đơn, trạng thái, driver, version, ETA động và điểm GPS tương ứng khi có. | `FR-UC05-02` |
| `LT-REQ-04` | Ưu tiên vị trí phù hợp từ Redis; khi cache thiếu/không dùng được hoặc không đúng vận đơn, lấy điểm liên quan từ lịch sử PostgreSQL/PostGIS. | `FR-UC05-02`, `FR-UC05-05` |
| `LT-REQ-05` | Phản ánh thiếu GPS bằng `location=null`, `stale=true`; điểm cũ hơn 30 giây phải được đánh dấu stale, không ngụy tạo vị trí mới. | `FR-UC05-05` |
| `LT-REQ-06` | Mở SSE với snapshot đầu tiên; với vận đơn chưa complete, chờ RabbitMQ tracking subscriber sẵn sàng trước khi mở response. Nhận cập nhật qua subscriber rồi gửi SSE bằng HTTP, không coi ACK RabbitMQ là xác nhận browser đã nhận dữ liệu. | `FR-UC05-03` |
| `LT-REQ-07` | Chỉ áp dụng điểm thuộc tài xế được gán và mới hơn vị trí đang hiển thị theo `(recordedAt, sequenceNumber)`. | `FR-UC05-04` |
| `LT-REQ-08` | Sử dụng các chỉ dẫn/protocol SSE, heartbeat và giới hạn thời hạn kết nối; kết nối không được tiếp tục vượt hiệu lực xác thực. | `FR-UC05-03`, `FR-UC05-06` |
| `LT-REQ-09` | Đọc lại snapshot định kỳ để cập nhật trạng thái/quyền và khôi phục tracking update bỏ lỡ qua RabbitMQ; không phụ thuộc durable replay của queue hoặc `Last-Event-ID`. | `FR-UC05-06` |
| `LT-REQ-10` | Khi vận đơn `DELIVERED`/`FAILED_DELIVERY`, phát `complete`, đóng stream và không làm lộ vị trí của nhiệm vụ tiếp theo. | `FR-UC05-07` |
| `LT-REQ-11` | Frontend hiển thị trạng thái, marker tài xế, thời điểm GPS, tình trạng vị trí cũ/chưa có và thời gian giao dự kiến nếu tồn tại. | `FR-UC05-02`, `FR-UC05-05` |
| `LT-REQ-12` | Frontend xử lý stream với Bearer header, reconnect khi gián đoạn, nhận snapshot mới và không ghi đè giao diện bằng dữ liệu/vận đơn phiên bản cũ. | `FR-UC05-06`, `FR-UC05-04`, `FR-COM-13` |
| `LT-REQ-13` | Frontend có thể vẽ tuyến đường tham khảo từ vị trí tài xế đến điểm giao nếu có tọa độ hợp lệ; lỗi dịch vụ tìm đường không làm mất tracking. | `FR-UC05-02` |

## 5. Quy tắc nghiệp vụ và ràng buộc

1. `DELIVERED` và `FAILED_DELIVERY` là hai trạng thái kết thúc tracking theo State Machine của hệ thống; không tạo thêm trạng thái Shipment trong feature này.
2. Điểm vị trí có `driverId` hoặc `shipmentId` không phù hợp không được gắn vào snapshot của vận đơn. Cập nhật đến muộn không thay thế điểm mới hơn; so sánh `recordedAt` trước, `sequenceNumber` nếu cùng thời gian.
3. Redis giữ cache Hash/Geo/time index do GPS Processing duy trì; Live Tracking đọc Hash cho snapshot. PostgreSQL/PostGIS giữ lịch sử bền vững; RabbitMQ tracking subscriber nhận cập nhật realtime cho API phát SSE. Các API subscriber có queue riêng cùng bind topic key để nhận bản sao, không cạnh tranh một queue chung. Queue có thể mất khi disconnect, message có thể hết TTL hoặc vượt backlog; khôi phục bằng snapshot hiện hành, không replay `Last-Event-ID`.
4. Với vận đơn kết thúc, điểm lịch sử chỉ được lấy trong khoảng thời gian hợp lệ của chuyến giao, không lấy tọa độ mới của tài xế sau khi hoàn tất.
5. Bảo vệ quyền truy cập dựa trên người dùng thật trong DB, không dựa vào shipment ID, tracking code hoặc token trong query string.
6. Các API không ghi thay đổi nghiệp vụ hay trạng thái shipment; việc cập nhật vị trí là trách nhiệm GPS Processing.
7. Giao diện không diễn giải tuyến OSRM tham khảo thành ETA nghiệp vụ có cam kết hoặc thông tin giao thông trực tiếp.
8. Chỉ tiêu định lượng của Tracking Read API và cập nhật GPS end-to-end tuân theo NFR03 (p95 ≤ 150 ms), NFR05 (p95 ≤ 2 giây); khả năng reconnect theo NFR17. Đây là tiêu chí cần đo, không được suy ra từ unit test.

Subscriber reconnect sau khoảng 3 giây khi mất kết nối; stream đã mở vẫn polling snapshot khoảng 5 giây/lần nếu DB còn đáp ứng. Frontend dùng backoff 1/2/4/8/15 giây, reset khi nhận event, dừng reconnect khi HTTP 401/403/404 hoặc stream kết thúc sau khi nhận `complete`. Server đặt expiry theo `min(JWT exp, thời điểm xác thực ban đầu + 15 phút)`; polling xác thực lại tài khoản/quyền, đóng stream nếu lỗi. Thu hồi quyền được phát hiện qua polling, không phải kiểm tra DB trên từng tracking message.

## 6. Luồng chính và luồng ngoại lệ

### 6.1. Luồng chính

1. Actor mở trang chi tiết vận đơn; frontend gửi Bearer JWT đến `.../tracking/stream`.
2. Core API xác thực JWT, tra quyền theo `users`, `shipments`, `drivers`; truy vấn snapshot của vận đơn.
3. Core API ưu tiên payload Redis khớp vận đơn; nếu thiếu thì đọc `driver_location_history` trong PostgreSQL; tính `stale` và `complete`.
4. Nếu snapshot chưa complete, Core API chờ RabbitMQ subscriber sẵn sàng rồi mở SSE; snapshot đã complete không cần subscribe. Core API phát `snapshot` đầu tiên. Frontend cập nhật trạng thái, marker, bản đồ, thời gian và mức độ mới của vị trí.
5. GPS Worker COMMIT PostgreSQL, chiếu Redis rồi publish canonical location gắn vận đơn qua RabbitMQ, kể cả redelivery không đổi cache. Subscriber validate, emit nội bộ theo shipment rồi ACK; SSE route lọc tài xế và điểm mới hơn trước `res.write()`, không chờ browser nhận SSE để ACK.
6. Core API kiểm tra lại snapshot định kỳ; frontend đồng bộ bản mới hơn, tự nối lại stream nếu kết nối bị gián đoạn.
7. Khi vận đơn kết thúc, Core API phát `complete` và đóng stream; frontend ngừng vẽ vị trí trực tiếp cho vận đơn đó.

### 6.2. Ngoại lệ

| Tình huống | Phản ứng | Ghi dữ liệu nghiệp vụ |
|---|---|---|
| JWT thiếu, sai hoặc hết hạn | `401 UNAUTHORIZED` trước khi mở SSE; stream đang mở đóng khi hết hiệu lực | Không |
| Không có quyền với vận đơn | `403 FORBIDDEN`, không lộ vị trí | Không |
| `shipmentId` sai định dạng | `400 INVALID_REQUEST` | Không |
| Vận đơn không tồn tại | `404 NOT_FOUND` | Không |
| Không có GPS | Snapshot `location=null`, `stale=true` | Không |
| GPS quá cũ | Giữ thời điểm GPS thực, `stale=true` | Không |
| Redis cache thiếu/hỏng | Đọc lịch sử PostgreSQL khi có; không gán GPS của vận đơn khác | Không |
| RabbitMQ tracking subscriber chưa sẵn sàng khi mở stream chưa complete | Trả lỗi dịch vụ trước khi mở SSE | Không |
| Tracking update RabbitMQ bị lỡ hoặc subscriber mất kết nối | Subscriber thử nối lại sau khoảng 3 giây; stream đã mở polling snapshot, client reconnect lấy snapshot hiện tại, không replay message | Không |
| Tracking message sai JSON/schema | Subscriber NACK không requeue, không emit tới SSE | Không |
| GPS sai tài xế/đến muộn | Không cập nhật marker bằng dữ liệu sai | Không |
| Lỗi dependency không thể đáp ứng snapshot | Trả lỗi dịch vụ trước SSE hoặc đóng stream nếu headers đã gửi | Không |
| Vận đơn kết thúc | Gửi `complete`, ngừng luồng; chỉ hiển thị điểm cuối phù hợp với chuyến | Không |

## 7. Acceptance Criteria

| Mã | Given | When | Then | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `LT-AC-01` | Token thiếu/sai, account inactive | GET tracking hoặc stream | `401`, không có dữ liệu GPS/SSE | `LT-REQ-01` | `TC-SEC-01`, `TC-SEC-04` |
| `LT-AC-02` | Customer không sở hữu vận đơn hoặc Driver không được gán | GET tracking/stream | `403`, không đọc được vị trí | `LT-REQ-02` | `TC-UC05-02` |
| `LT-AC-03` | Vận đơn hợp lệ có tài xế và GPS mới | GET tracking | `200`, đủ metadata, điểm đúng driver/shipment, `stale=false`, `complete=false` | `LT-REQ-03` | `TC-UC05-01` |
| `LT-AC-04` | Cache Redis thiếu dữ liệu, PostgreSQL có điểm đúng vận đơn | GET tracking | Lấy `location` từ lịch sử bền vững, giữ `recordedAt` thực | `LT-REQ-04` | `TC-UC05-04` |
| `LT-AC-05` | Vận đơn chưa có GPS | GET tracking | `location=null`, `stale=true` | `LT-REQ-05` | `TC-UC05-03` |
| `LT-AC-06` | Có GPS với `recordedAt` quá 30 giây | GET tracking | Trả điểm đã có nhưng `stale=true` | `LT-REQ-05` | `TC-UC05-03` |
| `LT-AC-07` | Actor hợp lệ, đơn chưa kết thúc, RabbitMQ tracking subscriber sẵn sàng | Mở SSE | `200 text/event-stream`, nhận sự kiện `snapshot` đầu tiên | `LT-REQ-06` | `TC-UC05-05` |
| `LT-AC-08` | Stream đang mở, có GPS mới, sai driver và đến muộn | Phát lần lượt các điểm | Chỉ điểm đúng tài xế và mới hơn được đưa vào snapshot | `LT-REQ-07` | `TC-UC05-06` |
| `LT-AC-09` | SSE hoạt động, chưa có GPS mới | Quan sát stream ≥ 20 giây | Có `retry: 3000`, event ID và heartbeat khoảng 15 giây | `LT-REQ-08` | `TC-UC05-09` |
| `LT-AC-10` | Stream đang mở, trạng thái shipment thay đổi hoặc tracking update RabbitMQ bị bỏ lỡ | Đợi lần đọc snapshot tiếp theo | Stream phục hồi snapshot mới; quyền được kiểm tra lại | `LT-REQ-09` | `TC-UC05-07`, `LT-TC-POLL-01` |
| `LT-AC-11` | Client mất SSE rồi GPS tiếp tục thay đổi | Kết nối lại bằng JWT hợp lệ | Nhận snapshot hiện hành, UI không lùi về điểm cũ | `LT-REQ-12` | `TC-UC05-07` |
| `LT-AC-12` | Vận đơn chuyển `DELIVERED`/`FAILED_DELIVERY` | Duy trì hoặc mở SSE | Phát `snapshot complete=true`, `complete`, đóng; không phát điểm chuyến sau | `LT-REQ-10` | `TC-UC05-08` |
| `LT-AC-13` | Có dữ liệu GPS mới/cũ hoặc thiếu | Mở giao diện tracking | Hiển thị marker/thời điểm/trạng thái hoặc thông báo tương ứng, không gọi điểm cũ là live | `LT-REQ-11` | `TC-UC05-03`, `LT-TC-UI-01` |
| `LT-AC-14` | Stream đang mở với JWT sắp hết hạn | Đợi token hết hiệu lực | Kết nối đóng và truy cập mới phải xác thực lại | `LT-REQ-01`, `LT-REQ-08` | `TC-SEC-04`, `LT-TC-EXP-01` |
| `LT-AC-15` | Có điểm tài xế và tọa độ giao hợp lệ; sau đó dịch vụ routing lỗi | Hiển thị bản đồ | Tuyến tham khảo hiện nếu có; khi lỗi vẫn giữ snapshot/marker và hiển thị thông báo riêng | `LT-REQ-13` | `LT-TC-ROUTE-01` |

Các mã `LT-TC-*` là test bổ sung theo spec; `TC-UC05-*`/`TC-SEC-*` tham chiếu bộ Test Cases chung. Không coi việc có tên test là bằng chứng đã chạy hoặc PASS.

## Journey / Tracking integration acceptance

- `LT-AC-INTEGRATION-01` (FR-UC06-01/05/06): Given committed online and offline GPS, when an authorized actor reads Journey, then points retain their measured time and are ordered by recordedAt/sequenceNumber/eventId, with no page shifting from earlier backfill.
- `LT-AC-INTEGRATION-02` (FR-ETA-03/05, FR-UC05-02/04): Given the same eligible committed GPS and evaluation time, when Shipment and Tracking are read, then estimatedDeliveryAt uses the same calculator; missing/stale GPS returns null.
- `LT-AC-INTEGRATION-03` (FR-UC05-03/06/07): Given an open SSE stream, when GPS refreshes overlap or shipment becomes terminal, then older refreshes cannot replace newer snapshots and terminal handling remains effective.

The approved Journey/live ETA integration in design.md supersedes earlier statements restricting GPS to internal reads or Tracking ETA to stored values.

## D2.5c.2 — Azure Maps presentation provider

- `LT-AC-MAPS-01` (LT-REQ-11/13, FR-UC05-02): Given Cloud Azure mode and a valid session, when the tracking map opens or the viewport changes, then Leaflet displays the authenticated road tiles and matching attribution; the actual GPS line, driver marker and destination retain their existing positions.
- `LT-AC-MAPS-02` (LT-REQ-01/02/13, FR-UC05-01/02): Given a valid route input, when the actor uses the reference route API, then the returned route remains presentation-only. Invalid authentication, unsupported parameters and exhausted quota result in bounded failure without upstream access.
- `LT-AC-MAPS-03` (LT-REQ-10/11/13): Given unchanged GPS, provider outage or terminal shipment, when the map refreshes, then Azure routing avoids repeated unchanged-coordinate requests and stops on completion; tracking, actual journey, Rule ETA and status remain available. Local and disabled build modes keep their existing behavior.
