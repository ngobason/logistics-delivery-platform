# SRS GPS Tracking

## Tài liệu đặc tả yêu cầu phần mềm

**Dự án:** Logistics & Delivery Platform

**Phân hệ:** GPS Tracking

**Người thực hiện:** Hoàng Linh

**Phiên bản:** 1.2

**Ngày:** 26/11/2026

**Tài liệu yêu cầu đầu vào:** [URD GPS Tracking](URD_GPS_Tracking_Hoang_Linh.md)

## 1 Phạm vi đặc tả

Tài liệu quy định hành vi của phần mềm GPS Tracking: hợp đồng dữ liệu, kiểm soát truy cập, tiếp nhận GPS, xử lý bất đồng bộ, lưu trữ, cung cấp snapshot và SSE, hiển thị bản đồ, tính đường đi dự kiến, kết thúc tracking và truy vấn tài xế gần vị trí.

Từ **phải** biểu thị yêu cầu bắt buộc trong phạm vi phiên bản này. Mã **FR** định danh yêu cầu chức năng; **NFR** định danh yêu cầu chất lượng; **AT** định danh tình huống nghiệm thu. Yêu cầu hỗ trợ chỉ có API hoặc công cụ mô phỏng được ghi rõ tại từng mục.

UC01 tạo vận đơn, UC02 phân công, UC03 đổi trạng thái, UC06 xem lịch sử giao hàng tổng thể, UC07 xử lý sự cố giao hàng và UC08 gửi thông báo không được đặc tả lại ở đây. Phân hệ chỉ tích hợp thông tin cần thiết từ nghiệp vụ vận đơn.

## 2 Bối cảnh và thành phần

### 2.1 Luồng xử lý

```text
Nguồn GPS hoặc Simulator
  → REST API xác thực và kiểm tra dữ liệu
  → RabbitMQ xác nhận tiếp nhận
  → GPS Worker
  → PostgreSQL và PostGIS ghi ledger, lịch sử và upsert latest trong transaction
  → SELECT latest chuẩn trong cùng transaction
  → COMMIT PostgreSQL
  → Redis lưu vị trí nóng
  → RabbitMQ phát tracking update tới queue riêng của từng API instance
  → Tracking API và SSE
  → Web React và Leaflet

Web → OSRM → hình học tuyến đường dự kiến
Web → OpenStreetMap → nền bản đồ
```

Worker phát cập nhật qua RabbitMQ sau khi ghi dữ liệu và cập nhật cache. Mỗi API instance nhận một bản sao qua queue riêng rồi chuyển tới các kết nối SSE có quyền của vận đơn tương ứng. Queue này tách biệt với queue GPS ingestion; Redis chỉ giữ cache và chỉ mục địa lý, không chuyển tiếp sự kiện SSE.

### 2.2 Thành phần và trách nhiệm

- **Location Ingestion API:** xác thực tài xế, kiểm tra schema, phân công và thời gian thuộc vận đơn; publish sự kiện GPS.
- **RabbitMQ:** đệm sự kiện GPS, chuyển tới worker, giữ các queue retry và dead letter; phân phối tracking update tới queue riêng của từng API instance.
- **GPS Worker:** chống trùng, lưu lịch sử, duy trì vị trí mới nhất và cập nhật Redis; xác nhận xử lý sau các bước bắt buộc.
- **PostgreSQL và PostGIS:** giữ ledger sự kiện, lịch sử không gian và vị trí mới nhất bền vững.
- **Redis:** giữ dữ liệu vị trí nóng, chỉ mục địa lý và thời gian cập nhật.
- **Tracking API:** kiểm tra quyền trên vận đơn, đọc snapshot, cung cấp SSE và tìm tài xế gần vị trí.
- **Web:** hiển thị dữ liệu, cảnh báo độ cũ, phục hồi kết nối, vẽ tuyến và đồng bộ thông tin vận đơn theo phiên bản.
- **Simulator:** sinh tọa độ và gửi bù để kiểm thử; chưa phải bộ thu GPS trên thiết bị di động.

### 2.3 Thông tin tích hợp từ vận đơn

Phân hệ sử dụng `shipmentId`, `trackingCode`, `driver_id`, `customer_id`, `current_status`, `version`, `created_at`, `updated_at`, `delivered_at`, `estimated_delivery_at` và tọa độ điểm giao. Trạng thái vận đơn do Core API quản lý; GPS không tự chuyển trạng thái.

## 3 Mô hình dữ liệu và hợp đồng

### 3.1 Dữ liệu một điểm GPS do tài xế gửi

- **eventId:** UUID bắt buộc; định danh một lần ghi nhận; phải giữ nguyên khi gửi lại cùng điểm.
- **shipmentId:** UUID tùy chọn hoặc `null`; nếu có thì phải thuộc tài xế gửi. Không truyền hoặc `null` biểu thị vị trí tài xế không gắn một vận đơn cụ thể.
- **latitude:** số bắt buộc, từ −90 đến 90 độ.
- **longitude:** số bắt buộc, từ −180 đến 180 độ.
- **recordedAt:** thời gian bắt buộc, ISO 8601 có múi giờ; được chuẩn hóa thành UTC. Không được lớn hơn thời gian server quá 60 giây.
- **sequenceNumber:** số nguyên bắt buộc, từ 0 đến 9.007.199.254.740.991; dùng phân thứ tự khi các điểm có cùng `recordedAt`.
- **speedKmh:** số tùy chọn hoặc `null`, từ 0 đến 9.999,99 km/h. Đây là giới hạn hợp đồng dữ liệu, không phải ngưỡng vận tốc giao hàng được xác nhận hợp lý ngoài thực tế.
- **heading:** số nguyên tùy chọn hoặc `null`, từ 0 đến 359 độ. Dữ liệu được lưu; marker hiện chưa xoay theo hướng này.

Đối tượng điểm và đối tượng request phải kiểm tra schema chặt. Trường lạ, bao gồm `driverId` do client tự gửi, bị từ chối.

### 3.2 Dữ liệu do server bổ sung

- **driverId:** UUID lấy từ hồ sơ tài xế liên kết với tài khoản đã xác thực.
- **receivedAt:** thời gian UTC lúc server tiếp nhận; khác với thời điểm thiết bị ghi nhận.
- **eventType:** `DRIVER_LOCATION_RECORDED`.
- **schemaVersion:** `1`.

Envelope nội bộ gồm `eventId`, `eventType`, `schemaVersion`, `driverId`, `shipmentId`, `receivedAt`, `data`. Trường `data` chứa tọa độ, thời điểm ghi nhận, số thứ tự và thông tin tốc độ, hướng nếu có.

### 3.3 Tracking snapshot

- **shipmentId, trackingCode:** nhận diện vận đơn đang được phép xem.
- **currentStatus:** một trạng thái trong `CREATED`, `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED_DELIVERY`.
- **version:** phiên bản nghiệp vụ vận đơn; không phải số đếm GPS.
- **driverId:** tài xế được phân công, có thể `null`.
- **estimatedDeliveryAt:** thời điểm dự kiến do Core cung cấp, có thể `null`; GPS Tracking chỉ đọc và hiển thị.
- **location:** điểm vị trí gồm `eventId`, `driverId`, `shipmentId`, tọa độ, `recordedAt`, `receivedAt`, `sequenceNumber`, tốc độ và hướng nếu có; có thể `null`.
- **stale:** `true` nếu không có vị trí hoặc thời điểm ghi nhận cách thời gian hiện tại hơn 30.000 ms.
- **complete:** `true` khi trạng thái là `DELIVERED` hoặc `FAILED_DELIVERY`.

Tọa độ điểm giao được web lấy từ chi tiết vận đơn, không nằm trong hợp đồng snapshot hiện tại.

### 3.4 Quy tắc xác định điểm mới hơn

Điểm B mới hơn điểm A khi:

1. `B.recordedAt > A.recordedAt`; hoặc
2. Hai thời điểm bằng nhau và `B.sequenceNumber > A.sequenceNumber`.

Nếu cả hai giá trị bằng nhau thì không thay vị trí hiện tại. `receivedAt` không tham gia so sánh độ mới. Số thứ tự được phép bắt đầu lại ở giá trị thấp hơn khi thời điểm ghi nhận đã mới hơn; phiên bản này chưa sử dụng `sessionId`.

### 3.5 Lưu trữ

- **gps_processed_events:** `event_id` là khóa chính toàn cục; giữ danh tính sự kiện, tài xế, payload và thời gian xử lý. Ledger này thực thi chống trùng độc lập với phân vùng lịch sử.
- **driver_location_history:** lưu sự kiện GPS, tài xế, vận đơn tùy chọn, `GEOGRAPHY(POINT, 4326)`, tốc độ, hướng, số thứ tự và hai thời điểm. Lịch sử phân vùng theo `recorded_at`; có phân vùng mặc định cho dữ liệu ngoài các tháng đã cấu hình.
- **driver_latest_locations:** một bản ghi cho mỗi tài xế; giữ vị trí mới nhất bền vững và payload để khôi phục projection Redis.
- **Redis `tracking:driver:{driverId}`:** hash giữ `time`, `seq`, `payload`; TTL 300 giây, được làm mới khi cập nhật bằng điểm mới hơn.
- **Redis `drivers:active_locations`:** chỉ mục địa lý cho tìm tài xế.
- **Redis `drivers:location_times`:** sorted set giữ mốc thời gian vị trí. Việc có chỉ mục này không đồng nghĩa đã có tác vụ tự dọn dữ liệu theo thời gian.
- **RabbitMQ `logistics.events` / `tracking.location.updated`:** exchange topic bền vững và routing key riêng để đưa cập nhật từ worker tới API/SSE.
- **Queue cập nhật của mỗi API instance:** tên do broker cấp, non-durable, exclusive và auto-delete; TTL message 30 giây, tối đa 1.000 message chờ, prefetch 50. Các API instance không dùng chung queue và không consume `tracking.locations` để phát SSE.

Tracking update có envelope `{ eventId, eventType: "TRACKING_LOCATION_UPDATED", schemaVersion: 1, occurredAt, data }`. `eventId` trùng với sự kiện GPS của vị trí chuẩn; `data` là vị trí tại mục 3.3, gồm cả `driverId`, `shipmentId` và `receivedAt`. API phải kiểm tra schema và sự khớp mã sự kiện trước khi phát SSE; bản tin không hợp lệ bị loại, không giao lại vô hạn. Vị trí tài xế không gắn vận đơn không được phát qua kênh này.

Đây là kênh cập nhật trực tiếp, không phải kho lịch sử hoặc log replay bền vững. Khi không có người xem, không yêu cầu tồn tại queue nhận tracking update. Snapshot ban đầu và kiểm tra định kỳ khôi phục vị trí hiện tại khi API mất kết nối, queue bị tạo lại, message hết TTL hoặc backlog vượt giới hạn.

Vĩ độ vượt phạm vi hỗ trợ của Redis GEO, tức ngoài ±85,05112878 độ, vẫn có thể được nhận và lưu lịch sử theo hợp đồng GPS, nhưng không được thêm vào chỉ mục tìm gần. Chưa đặc tả một chính sách tự động xóa lịch sử hoặc lịch lưu trữ dài hạn chưa triển khai.

## 4 Yêu cầu chức năng phần mềm

### FR-GPS-01 Xác thực và phân quyền

- **FR-GPS-01.1:** Các endpoint GPS và tracking phải lấy JWT từ `Authorization: Bearer <token>`, kiểm tra chữ ký HS256 và `sub` dạng UUID. Token ở query string không thay thế header.
- **FR-GPS-01.2:** Backend phải kiểm tra tài khoản tồn tại và `is_active = TRUE`, đồng thời lấy vai trò từ database.
- **FR-GPS-01.3:** Gửi GPS chỉ cho phép vai trò `DRIVER` có hồ sơ tài xế. ADMIN và DISPATCHER không được gửi GPS thay tài xế qua endpoint này.
- **FR-GPS-01.4:** Đọc một vận đơn được phép đối với ADMIN, DISPATCHER; CUSTOMER sở hữu vận đơn; DRIVER là tài xế được phân công.
- **FR-GPS-01.5:** Tìm tài xế gần vị trí chỉ cho phép ADMIN và DISPATCHER.
- **FR-GPS-01.6:** Tracking response phải có `Cache-Control: private, no-store`; SSE bổ sung `no-transform`.

**Kiểm chứng:** AT-GPS-01, AT-GPS-08, AT-GPS-12.

### FR-GPS-02 Tiếp nhận GPS

- **FR-GPS-02.1:** Cung cấp `POST /api/v1/drivers/me/locations` nhận JSON `{ "events": [...] }`, tối thiểu 1 và tối đa 100 điểm trong một request.
- **FR-GPS-02.2:** Phải kiểm tra toàn bộ schema và giới hạn dữ liệu tại mục 3.1 trước khi bắt đầu publish lô.
- **FR-GPS-02.3:** Phải xác định tài xế từ tài khoản; mọi `shipmentId` khác `null` phải tồn tại trong tập vận đơn được phân công cho tài xế đó.
- **FR-GPS-02.4:** Với GPS gắn vận đơn, `recordedAt` không được trước `created_at`. Nếu đơn kết thúc, thời điểm ghi nhận không được sau mốc kết thúc: `delivered_at` đối với DELIVERED; `updated_at` đối với FAILED_DELIVERY.
- **FR-GPS-02.5:** Phải gắn thông tin server tại mục 3.2 và publish tới topic exchange bền vững `logistics.events`, routing key `driver.location.recorded`, queue bền vững `tracking.locations`.
- **FR-GPS-02.6:** Mỗi message phải persistent và publish với `mandatory`. Chỉ trả 202 sau khi các publish được xác nhận thành công và không bị trả về do không có tuyến vào queue.
- **FR-GPS-02.7:** Phản hồi thành công gồm `accepted` là số phần tử được xác nhận tiếp nhận và `eventIds` là danh sách mã sự kiện. `accepted` không phải số bản ghi lịch sử duy nhất đã ghi xong.
- **FR-GPS-02.8:** Nếu publish lỗi hoặc không được xác nhận trong 5 giây, không trả 202 cho cả lô. Trả 503; client phải có thể gửi lại cùng `eventId` vì một phần message có thể đã được broker tiếp nhận trước khi lô báo lỗi.
- **FR-GPS-02.9:** Tiếp nhận GPS không được tăng `shipments.version` hoặc tạo thêm `shipment_events` và Outbox nghiệp vụ vận đơn.

API chỉ kiểm tra quan hệ phân công và khoảng thời gian hợp lệ của vận đơn; không áp đặt thêm điều kiện trạng thái phải là IN_TRANSIT khi code hiện tại không có điều kiện đó.

**Kiểm chứng:** AT-GPS-01, AT-GPS-02, AT-GPS-03, AT-GPS-07.

### FR-GPS-03 Bộ đệm gửi bù trong Simulator

- **FR-GPS-03.1:** Công cụ phải nhận mã vận đơn, token tài xế, địa chỉ API, số điểm và chu kỳ phát; mặc định 60 điểm, chu kỳ 3.000 ms. Chu kỳ cấu hình tối thiểu 100 ms.
- **FR-GPS-03.2:** Điểm mới phải được ghi vào tệp bộ đệm trước khi gửi; việc ghi tệp dùng tệp tạm và đổi tên để thay thế bộ đệm.
- **FR-GPS-03.3:** Khi chạy lại, công cụ phải đọc và kiểm tra schema của dữ liệu đang chờ; không sử dụng bộ đệm chứa dữ liệu vận đơn khác.
- **FR-GPS-03.4:** Phải gửi bù theo các lô tối đa 100 điểm, giữ nguyên mã sự kiện, thời điểm và số thứ tự của điểm đã ghi nhận.
- **FR-GPS-03.5:** Chỉ loại lô khỏi bộ đệm sau phản hồi HTTP thành công; lỗi gửi phải giữ dữ liệu đang chờ để thử lại.
- **FR-GPS-03.6:** Bộ đệm giới hạn 5.000 điểm chờ; khi đầy phải dừng báo lỗi, không tự xóa điểm cũ.
- **FR-GPS-03.7:** Công cụ phải hỗ trợ các tùy chọn mô phỏng offline, gửi trùng và đảo thứ tự để kiểm thử.

Đây là tiện ích kiểm thử dòng lệnh, không phải chức năng lấy vị trí nền hoặc đồng bộ offline trên điện thoại.

**Kiểm chứng:** AT-GPS-03, AT-GPS-04.

### FR-GPS-04 Xử lý và bảo vệ tính đúng của vị trí

- **FR-GPS-04.1:** Worker phải kiểm tra JSON, loại sự kiện và `schemaVersion = 1` trước khi xử lý.
- **FR-GPS-04.2:** Worker phải dùng manual ACK, prefetch 50 và cơ chế micro batch: đạt 50 message thì yêu cầu flush, hoặc lên lịch flush sau 250 ms. Đây là ngưỡng gom lô, không phải cam kết độ trễ toàn tuyến 250 ms.
- **FR-GPS-04.3:** Phải chống trùng theo `eventId` toàn cục. Trong cùng lô, lần xuất hiện đầu tiên được chọn; sau khi một sự kiện đã được lưu thành công, payload gửi lại không được sửa dữ liệu đã lưu.
- **FR-GPS-04.4:** Việc ghi ledger, lịch sử và vị trí mới nhất bền vững phải nằm trong cùng transaction PostgreSQL; lỗi trước commit phải rollback.
- **FR-GPS-04.5:** Mỗi sự kiện mới hợp lệ được ghi lịch sử một lần, kể cả khi cũ hơn vị trí hiện tại. Điểm có mã sự kiện khác vẫn có thể là một bản ghi lịch sử khác dù tọa độ giống nhau.
- **FR-GPS-04.6:** Upsert `driver_latest_locations` chỉ được thay bằng điểm mới hơn theo mục 3.4.
- **FR-GPS-04.7:** Worker phải thực hiện đúng thứ tự `SELECT latest → COMMIT → cập nhật Redis`: đọc payload từ `driver_latest_locations` của các tài xế liên quan trong cùng transaction sau bước upsert, commit PostgreSQL thành công rồi mới dùng các payload đã đọc để cập nhật Redis. Khi xử lý giao lại cũng phải SELECT latest chuẩn, không dùng payload của message cũ để ghi lùi Redis. Nếu SELECT hoặc COMMIT lỗi thì không cập nhật Redis.
- **FR-GPS-04.8:** Redis phải so sánh mốc thời gian và số thứ tự, cập nhật vị trí và chỉ mục bằng một thao tác Lua nguyên tử. Sau đó worker phải publish vị trí chuẩn tới RabbitMQ bằng hợp đồng tracking update tại mục 3.5 và chờ publisher confirm tối đa 5 giây. Publish không yêu cầu `mandatory` cho kênh live update vì không có queue SSE đang nghe là tình huống hợp lệ; hợp đồng `mandatory` của GPS ingestion vẫn giữ nguyên.
- **FR-GPS-04.9:** Worker chỉ ACK sau khi xử lý bắt buộc, gồm cập nhật Redis và broker xác nhận tracking update nếu vị trí gắn vận đơn, thành công. PostgreSQL, Redis và RabbitMQ không nằm trong một distributed transaction; tính nhất quán sau lỗi được bảo đảm bằng giao lại và projection idempotent.
- **FR-GPS-04.10:** Khi PostgreSQL đã commit nhưng Redis lỗi, lần xử lý lại phải có thể phục hồi Redis từ vị trí chuẩn mà không ghi trùng lịch sử.
- **FR-GPS-04.11:** Khi Redis đã cập nhật nhưng publish tracking update lỗi hoặc mất confirm, worker phải xử lý lại theo retry hiện có. Lần xử lý lại vẫn phải publish vị trí chuẩn dù cache không đổi; API/SSE phải bỏ cập nhật trùng hoặc cũ. Publisher confirm không chứng minh trình duyệt đã nhận hoặc hiển thị cập nhật.

**Kiểm chứng:** AT-GPS-03, AT-GPS-05, AT-GPS-06.

### FR-GPS-05 Retry và cô lập lỗi

- **FR-GPS-05.1:** Message sai JSON hoặc không tương thích schema phải bị từ chối và chuyển tới dead letter queue bền vững `tracking.locations.dead` qua exchange `tracking.dead`.
- **FR-GPS-05.2:** Lỗi xử lý hợp lệ phải được thử lại tối đa ba lần qua các queue `tracking.locations.retry.1`, `.2`, `.3`, với thời gian chờ lần lượt 2, 4 và 8 giây; tổng cộng tối đa bốn lần xử lý gồm lần đầu.
- **FR-GPS-05.3:** Thời gian retry phải do TTL queue của broker thực hiện, không giữ worker ngủ chờ cho từng điểm lỗi.
- **FR-GPS-05.4:** Message chuyển retry hoặc DLQ phải giữ nội dung và `messageId`, bổ sung thông tin số lần thử; phải được publish bền vững và nhận confirm trước khi ACK message gốc.
- **FR-GPS-05.5:** Nếu không xác nhận được message thay thế, worker phải đóng kết nối để message gốc chưa ACK được giao lại.
- **FR-GPS-05.6:** Khi một lô lỗi do nhóm lỗi dữ liệu hoặc ràng buộc PostgreSQL 22/23, worker phải tách lô để cô lập điểm lỗi và cho điểm lành xử lý tiếp. Lỗi phụ thuộc diện rộng không bắt buộc tách thành nhiều lần gọi database riêng lẻ.
- **FR-GPS-05.7:** Sau khi mất kênh hoặc kết nối, worker phải thử kết nối lại sau khoảng chờ 3 giây nếu chưa được yêu cầu dừng.

Không có màn hình quản trị DLQ hoặc chức năng tự động sửa và phát lại toàn bộ DLQ trong phạm vi này.

**Kiểm chứng:** AT-GPS-05, AT-GPS-06, AT-GPS-07.

### FR-GPS-06 Đọc tracking snapshot

- **FR-GPS-06.1:** Cung cấp `GET /api/v1/shipments/:shipmentId/tracking`; phải kiểm tra UUID, sự tồn tại vận đơn và quyền xem trước khi trả dữ liệu.
- **FR-GPS-06.2:** Với đơn chưa kết thúc, ưu tiên vị trí trong Redis chỉ khi payload thuộc đúng `shipmentId` và tài xế đang được phân công.
- **FR-GPS-06.3:** Nếu không có vị trí cache phù hợp hoặc cache lỗi, phải truy vấn lịch sử PostGIS theo đúng vận đơn và tài xế, chọn `recorded_at` giảm dần rồi `sequence_number` giảm dần.
- **FR-GPS-06.4:** Nếu không có điểm phù hợp, trả `location = null`, không lấy tùy ý vị trí hiện tại của tài xế ở nhiệm vụ khác.
- **FR-GPS-06.5:** Phải tính `stale` và `complete` theo mục 3.3, trả phiên bản và trạng thái chuẩn của vận đơn.
- **FR-GPS-06.6:** Đơn đã kết thúc phải chọn vị trí từ lịch sử và áp dụng mốc kết thúc tại FR-GPS-10; không đọc vị trí nóng hiện tại của tài xế để thay vị trí cuối của đơn.

Fallback snapshot khi Redis lỗi vẫn sử dụng PostGIS. SSE mới của đơn chưa kết thúc cần mở được subscription RabbitMQ; không phụ thuộc Redis Pub/Sub.

**Kiểm chứng:** AT-GPS-04, AT-GPS-06, AT-GPS-10.

### FR-GPS-07 Kết nối cập nhật SSE

- **FR-GPS-07.1:** Cung cấp `GET /api/v1/shipments/:shipmentId/tracking/stream`, phản hồi `text/event-stream`; xác thực và phân quyền trước khi mở stream.
- **FR-GPS-07.2:** Phải gửi một sự kiện `snapshot` ban đầu. Nếu đơn đã kết thúc, gửi tiếp `complete` rồi đóng kết nối.
- **FR-GPS-07.3:** Khi đơn đang mở, phải nhận cập nhật qua RabbitMQ với queue riêng của API instance tại mục 3.5, chuyển tới đúng stream vận đơn, kiểm tra tài xế và chỉ chấp nhận điểm mới hơn. Consumer ACK sau khi chuyển cập nhật tới các listener cục bộ. Khi mất kết nối hoặc bị broker hủy consumer, API phải thử tạo lại subscription sau 3 giây; shutdown phải hủy chu kỳ thử lại và đóng kết nối.
- **FR-GPS-07.4:** Server phải kiểm tra lại xác thực, quyền sở hữu, trạng thái và snapshot mỗi 5 giây để khôi phục dữ liệu lỡ và phát hiện thay đổi quyền hoặc nghiệp vụ. Không chạy chồng các lần kiểm tra chưa hoàn thành.
- **FR-GPS-07.5:** Phải phát heartbeat dạng comment mỗi 15 giây. Heartbeat không phải điểm GPS mới.
- **FR-GPS-07.6:** Sự kiện mang `id` theo `version:eventId`, với `none` khi chưa có vị trí. Khi nối lại, server trả snapshot hiện tại; không cam kết phát lại mọi sự kiện dựa trên `Last-Event-ID`.
- **FR-GPS-07.7:** Kết nối phải đóng khi đến thời hạn hiệu lực của phiên: thời điểm sớm hơn giữa hạn JWT và 15 phút tính từ lúc mở phiên. Khi kiểm tra định kỳ thất bại hoặc quyền bị thu hồi, stream cũng phải đóng.
- **FR-GPS-07.8:** Header phải có `X-Accel-Buffering: no`; nếu bộ đệm ghi vượt 64 KiB, server đóng stream để tránh tích dữ liệu cho client quá chậm.
- **FR-GPS-07.9:** Khi stream đóng phải hủy listener, bộ định thời và tài nguyên liên quan.
- **FR-GPS-07.10:** Web phải dùng fetch streaming để gửi Authorization header; phải xử lý được frame UTF-8 bị chia nhỏ, nhiều event trong một khối, CRLF và heartbeat.
- **FR-GPS-07.11:** Web phải bỏ snapshot có phiên bản nhỏ hơn hiện tại; trong cùng phiên bản, bỏ điểm có `recordedAt` cũ hơn hoặc cùng thời gian nhưng số thứ tự thấp hơn.
- **FR-GPS-07.12:** Khi stream lỗi hoặc kết thúc bất thường, web phải thử lại sau 1, 2, 4, 8 giây rồi tối đa 15 giây cho các lần tiếp; sau khi nhận event, bộ đếm thử lại được đặt lại.
- **FR-GPS-07.13:** HTTP 401, 403, 404 phải dừng tự thử lại và hiển thị thông báo. Khi đổi vận đơn, đổi token hoặc đóng màn hình, phải hủy request và timer cũ; reader lỗi phải được hủy trước lần nối lại.

**Kiểm chứng:** AT-GPS-04, AT-GPS-08, AT-GPS-09, AT-GPS-10.

### FR-GPS-08 Giao diện tracking và đồng bộ vận đơn

- **FR-GPS-08.1:** Khi chưa có GPS, web phải hiển thị thông báo chưa nhận được vị trí và chưa tạo bản đồ tại tọa độ mặc định giả.
- **FR-GPS-08.2:** Khi có GPS, phải hiển thị Leaflet với nền OpenStreetMap và biểu tượng shipper đi xe máy tại tọa độ tương ứng.
- **FR-GPS-08.3:** Marker tài xế phải mở được popup bằng chuột hoặc bàn phím, hiển thị tốc độ theo km/h; thiếu tốc độ hiển thị dấu chưa có dữ liệu.
- **FR-GPS-08.4:** Marker tài xế phải có ưu tiên lớp hiển thị đủ để ghim điểm giao không chặn thao tác bấm khi hai vị trí trùng nhau.
- **FR-GPS-08.5:** Khi điểm giao có tọa độ hợp lệ, phải hiển thị ghim riêng và popup địa chỉ.
- **FR-GPS-08.6:** Web phải hiển thị `recordedAt` theo định dạng thời gian tiếng Việt. Bộ đếm thời gian mỗi giây chỉ đánh giá độ cũ, không phải cơ chế tải lại toàn bộ bản đồ hoặc gọi GPS API mỗi giây.
- **FR-GPS-08.7:** Vị trí quá 30 giây phải chuyển marker sang màu cam; với đơn chưa kết thúc, phải hiển thị cảnh báo chờ tín hiệu mới. GPS mới đủ gần hiện tại phải bỏ trạng thái cũ.
- **FR-GPS-08.8:** Khi nhận tọa độ mới, phải cập nhật vị trí marker trên map đang tồn tại. Không yêu cầu nội suy animation di chuyển giữa hai điểm trong phiên bản này.
- **FR-GPS-08.9:** Khi có tuyến mới hoặc map resize, phải căn phạm vi để bao gồm tuyến, vị trí tài xế và điểm giao. Khi tài xế ra khỏi vùng nhìn theo dõi, map có thể pan theo.
- **FR-GPS-08.10:** Khi SSE báo phiên bản vận đơn cao hơn chi tiết đang giữ, web phải đọc lại chi tiết vận đơn bằng token hiện tại, rồi cập nhật chi tiết và dòng tương ứng trong danh sách nếu dữ liệu mới có phiên bản cao hơn.
- **FR-GPS-08.11:** Việc làm mới phải hủy khi đổi ngữ cảnh hoặc đóng màn hình; phản hồi cũ không được thay thế dữ liệu phiên bản mới hơn hoặc dữ liệu của vận đơn khác. Lỗi đọc lại chi tiết không được làm ngắt stream GPS đang hoạt động.
- **FR-GPS-08.12:** Nếu `estimatedDeliveryAt` có giá trị, web phải hiển thị thời điểm do Core cung cấp, tách ý nghĩa với số phút của tuyến dự kiến.

Yêu cầu đồng bộ liên quan các thông tin của vận đơn đang theo dõi, không đặc tả lại toàn bộ chức năng lọc và phân trang danh sách vận đơn.

**Kiểm chứng:** AT-GPS-04, AT-GPS-09, AT-GPS-11, AT-GPS-13.

### FR-GPS-09 Tính và vẽ tuyến dự kiến

- **FR-GPS-09.1:** Chỉ kích hoạt tìm đường khi có vị trí tài xế, điểm giao hợp lệ và `complete = false`.
- **FR-GPS-09.2:** Phải dùng endpoint OSRM tương thích, cấu hình bằng `VITE_ROUTING_URL`; mặc định `https://router.project-osrm.org/route/v1/driving`.
- **FR-GPS-09.3:** Request phải truyền tọa độ theo thứ tự `longitude,latitude`, điểm tài xế trước và điểm giao sau; yêu cầu `overview=full`, `geometries=geojson`, `steps=false`, `alternatives=false`.
- **FR-GPS-09.4:** Request tìm đường từ web không được mang thông tin Authorization của hệ thống; cấu hình không gửi credentials và không gửi referrer.
- **FR-GPS-09.5:** Chỉ nhận kết quả `code = Ok`, hình học `LineString` có ít nhất hai tọa độ hợp lệ, khoảng cách và thời lượng là số hữu hạn không âm. Phải đổi thứ tự tọa độ sang `latitude,longitude` khi vẽ Leaflet.
- **FR-GPS-09.6:** Phải vẽ đường màu xanh có viền sáng; không nối trực tiếp hai điểm để thay thế một tuyến không lấy được.
- **FR-GPS-09.7:** Phải hiển thị khoảng cách mét đổi sang km, tối đa một chữ số thập phân theo định dạng Việt Nam. Thời gian hiển thị bằng `max(1, ceil(durationSeconds / 60))` phút.
- **FR-GPS-09.8:** Phải yêu cầu tuyến lần đầu khi đủ dữ liệu, rồi kiểm tra lại theo nhịp 15 giây. Sau một lần tính thành công, chỉ gọi lại khi vị trí mới cách vị trí đã dùng ít nhất khoảng 30 mét; không chạy hai yêu cầu đồng thời.
- **FR-GPS-09.9:** Mỗi request phải có thời hạn 8 giây và bị hủy khi ngữ cảnh tính tuyến kết thúc hoặc điểm giao thay đổi.
- **FR-GPS-09.10:** Trong lúc tính lại có thể giữ tuyến trước cho tới khi có kết quả; nếu lần gọi lỗi hoặc dữ liệu không hợp lệ, phải bỏ tuyến lỗi, hiển thị thông báo và cho phép thử lại theo nhịp kiểm tra tiếp theo, kể cả tài xế chưa di chuyển thêm.
- **FR-GPS-09.11:** Trường hợp thiếu điểm giao phải có thông báo riêng; `NoRoute`, `NoSegment`, lỗi mạng, HTTP lỗi và JSON sai phải được xử lý mà không làm hỏng giao diện tracking.
- **FR-GPS-09.12:** Khi vận đơn kết thúc phải ngừng tìm đường, hủy request đang chờ và ẩn tuyến dự kiến.
- **FR-GPS-09.13:** Giao diện phải ghi rõ tuyến tham khảo theo đường ô tô, chưa tính giao thông trực tiếp. Không mô tả tuyến này là vệt GPS đã đi hoặc chỉ dẫn xe máy đã được xác thực.

Máy chủ OSRM công cộng mặc định phục vụ thử nghiệm; phiên bản này chưa bao gồm việc vận hành một dịch vụ định tuyến production riêng. Dịch vụ bên ngoài nhận tọa độ tài xế và điểm giao để tính tuyến; không nhận JWT của ứng dụng.

**Kiểm chứng:** AT-GPS-11, AT-GPS-13.

### FR-GPS-10 Đóng vận đơn và giới hạn vị trí cuối

- **FR-GPS-10.1:** `DELIVERED` và `FAILED_DELIVERY` phải được coi là trạng thái kết thúc tracking, không phụ thuộc người dùng đang mở màn hình hay không.
- **FR-GPS-10.2:** Khi phát hiện đơn kết thúc, server phải gửi snapshot tương ứng, phát `complete` và đóng stream; web không được coi lần đóng đúng này là lỗi để nối lại tự động.
- **FR-GPS-10.3:** Snapshot của đơn kết thúc phải đọc điểm mới nhất trong lịch sử thuộc đúng đơn và tài xế, có `recordedAt` không lớn hơn thời điểm đóng; nếu không có, trả `location = null`.
- **FR-GPS-10.4:** Điểm đang nằm trong queue có thời gian vượt mốc đóng không được trở thành vị trí cuối khi truy vấn đơn kết thúc, kể cả đã được chấp nhận trước đó do dung sai đồng hồ.
- **FR-GPS-10.5:** GPS mới gửi với `shipmentId` của đơn đóng và thời điểm ghi nhận sau mốc đóng phải bị từ chối 409. GPS không gắn đơn hoặc thuộc nhiệm vụ sau không được thay vị trí của đơn đã đóng.
- **FR-GPS-10.6:** GPS gửi bù nhưng thực sự ghi nhận trong khoảng thời gian hợp lệ của vận đơn vẫn có thể được nhận và lưu lịch sử. Nếu mở lại đơn, snapshot được chọn lại theo lịch sử hợp lệ lúc truy vấn; không hứa vị trí cuối bất biến trước mọi bản tin gửi bù đến muộn.
- **FR-GPS-10.7:** Web phải hiển thị nhãn kết thúc, ngừng nhận trực tiếp và ngừng tuyến dự kiến; vẫn cho xem vị trí cuối và popup nếu có.

**Kiểm chứng:** AT-GPS-10, AT-GPS-13.

### FR-GPS-11 Tìm tài xế gần vị trí

- **FR-GPS-11.1:** Cung cấp `GET /api/v1/drivers/nearby` với query `latitude`, `longitude`, `radiusKm`.
- **FR-GPS-11.2:** Vĩ độ phải trong ±85,05112878; kinh độ trong ±180; bán kính mặc định 5 km, phải lớn hơn 0 và tối đa 50 km.
- **FR-GPS-11.3:** Phải dùng Redis GEO tìm tối đa 100 ứng viên theo khoảng cách tăng dần trong bán kính, sau đó lọc lại bằng dữ liệu tài khoản, hồ sơ và payload vị trí.
- **FR-GPS-11.4:** Chỉ trả tài xế có `availability_status = AVAILABLE`, tài khoản hoạt động, payload vị trí còn tồn tại và `recordedAt` không cũ hơn 120 giây.
- **FR-GPS-11.5:** Kết quả phải giữ thứ tự khoảng cách của các ứng viên còn lại, gồm `id`, `fullName`, `vehicleType`, `location`. Hợp đồng hiện tại không trả thêm trường khoảng cách hoặc ETA.
- **FR-GPS-11.6:** Không có kết quả phù hợp phải trả 200 với `{ "data": [] }`. Đây là khoảng cách địa lý, không phải chiều dài tuyến đường hoặc thời gian chạy xe.
- **FR-GPS-11.7:** Không được suy diễn kết quả thành thao tác phân công tự động. Chưa có UI riêng cho chức năng này.

Giới hạn 100 được áp dụng trước khi lọc tài xế khả dụng; vì vậy không cam kết trả đủ 100 tài xế AVAILABLE hoặc toàn bộ tài xế phù hợp trong bán kính nếu số ứng viên ban đầu vượt giới hạn.

**Kiểm chứng:** AT-GPS-12.

### FR-GPS-12 Hỗ trợ vận hành GPS Worker

- **FR-GPS-12.1:** Khi cấu hình `GPS_WORKER_HEALTH_PORT`, worker phải mở `GET /health` trên địa chỉ loopback của process hoặc container.
- **FR-GPS-12.2:** Phải trả 200 khi worker đang consume và chưa dừng; trả 503 khi chưa consume hoặc đang dừng. Đường dẫn hay phương thức khác trả 404.
- **FR-GPS-12.3:** Phải từ chối cấu hình cổng không phải số nguyên trong khoảng 1–65535.
- **FR-GPS-12.4:** Khi nhận tín hiệu dừng, worker phải ngừng chu kỳ kết nối lại và đóng tài nguyên; message chưa ACK được broker xử lý theo cơ chế giao lại.

Health này phản ánh trạng thái consume của worker, không phải kết luận rằng mọi thao tác database, Redis hoặc toàn bộ hệ thống đều đang khỏe. Không có dashboard giám sát hoặc giao diện vận hành riêng trong phạm vi.

**Kiểm chứng:** Cấu hình health và kiểm thử readiness, restart worker trong AT-GPS-05.

## 5 Giao diện API và mã lỗi

### 5.1 API tiếp nhận GPS

**Phương thức và đường dẫn:** `POST /api/v1/drivers/me/locations`

**Header:** `Authorization: Bearer <token>`; `Content-Type: application/json`.

Ví dụ payload đúng hợp đồng:

```json
{
  "events": [
    {
      "eventId": "f15b430b-b9e6-4c16-8c2e-1e78584eb4ba",
      "shipmentId": "d43d7e51-d922-41e6-8baa-436e41dd05ec",
      "latitude": 21.0285,
      "longitude": 105.8542,
      "recordedAt": "2026-11-16T13:00:00.000Z",
      "sequenceNumber": 1,
      "speedKmh": 25,
      "heading": 278
    }
  ]
}
```

Các UUID và thời gian trên chỉ minh họa cấu trúc; khi thực thi phải dùng dữ liệu tồn tại và đúng khoảng thời gian của vận đơn.

**202 Accepted:**

```json
{
  "accepted": 1,
  "eventIds": ["f15b430b-b9e6-4c16-8c2e-1e78584eb4ba"]
}
```

### 5.2 API đọc và stream

- `GET /api/v1/shipments/:shipmentId/tracking`: trả 200 và snapshot tại mục 3.3.
- `GET /api/v1/shipments/:shipmentId/tracking/stream`: trả SSE; request sử dụng Authorization header, có thể đặt `Accept: text/event-stream`.
- `GET /api/v1/drivers/nearby?latitude=21.03&longitude=105.83&radiusKm=5`: trả `{ "data": [...] }` với điều kiện tại FR-GPS-11.

Mỗi sự kiện SSE dùng dạng:

```text
id: <shipmentVersion>:<gpsEventId hoặc none>
event: snapshot
data: <JSON TrackingSnapshot>

```

Sự kiện kết thúc đổi `event` thành `complete`, dùng cùng cấu trúc dữ liệu. Server gửi `retry: 3000` như chỉ dẫn SSE; web fetch streaming hiện dùng lịch retry riêng tại FR-GPS-07.12, không tự áp dụng lịch native EventSource.

### 5.3 Hợp đồng lỗi chung

Body lỗi trước khi mở stream có dạng `{ "code": "...", "message": "..." }`.

- **400 INVALID_REQUEST:** UUID, schema, batch, tọa độ, thời gian hoặc tham số tìm gần sai; bao gồm thời điểm GPS vượt dung sai tương lai.
- **401 UNAUTHORIZED:** thiếu hoặc sai token, token hết hạn, tài khoản không tồn tại hoặc không hoạt động.
- **403 FORBIDDEN:** sai vai trò, không có quyền xem, không có hồ sơ tài xế hoặc gửi GPS cho vận đơn không được phân công.
- **404 NOT_FOUND:** vận đơn cần theo dõi không tồn tại.
- **409 SHIPMENT_CLOSED:** thời điểm GPS gắn đơn nằm ngoài vòng đời hợp lệ; mã hiện tại cũng được dùng khi điểm trước thời điểm tạo đơn.
- **500 SERVER_CONFIG_ERROR:** thiếu cấu hình JWT của server.
- **503 SERVICE_UNAVAILABLE:** phụ thuộc không truy cập được, publish không được xác nhận hoặc không định tuyến được vào queue.

Sau khi SSE đã mở, lỗi không thể đổi thành một response JSON mới; server đóng stream để client xử lý việc nối lại hoặc nhận lỗi quyền ở lần kết nối sau.

## 6 Yêu cầu chất lượng và giới hạn kiểm chứng

### NFR-GPS-01 Tính toàn vẹn dữ liệu

Một `eventId` đã xử lý thành công không được có nhiều bản ghi lịch sử do retry; latest trong database và Redis không được giảm thứ tự theo mục 3.4. Có thể kiểm chứng bằng gửi trùng, đảo thứ tự, restart worker và lỗi Redis sau commit.

### NFR-GPS-02 Độ bền và khả năng phục hồi

202 chỉ xác nhận broker đã tiếp nhận theo hợp đồng publish, không xác nhận toàn bộ pipeline đã hoàn tất. Worker phải xử lý giao lại an toàn, retry có giới hạn và đưa lỗi không xử lý được vào DLQ. Không diễn giải persistent message hoặc durable queue thành bảo đảm không mất dữ liệu khi mất toàn bộ máy, ổ đĩa hoặc hạ tầng.

### NFR-GPS-03 Bảo mật và riêng tư

Thực thi JWT, tài khoản hoạt động, RBAC và quyền ở mức vận đơn tại backend. Stream phải tái kiểm tra quyền định kỳ và giới hạn thời hạn phiên. Request tới dịch vụ tìm đường không mang JWT. Việc dùng dịch vụ định tuyến bên ngoài đồng nghĩa có truyền cặp tọa độ cần tính tuyến cho dịch vụ đó.

### NFR-GPS-04 Tài nguyên và giới hạn xử lý

Phải giữ các giới hạn batch, prefetch, bộ đệm, retry, timeout tìm đường và bộ đệm SSE đã quy định. Lỗi tìm đường không chặn GPS; lỗi đọc lại chi tiết không chặn SSE. Hủy tài nguyên khi màn hình hoặc phiên kết thúc.

### NFR-GPS-05 Khả năng sử dụng

Thông tin tracking sử dụng nhãn tiếng Việt, thể hiện rõ trạng thái kết nối và độ cũ; thao tác được với marker bằng chuột hoặc bàn phím. Desktop và mobile phải không tràn ngang tại các kích thước đã kiểm thử; khi map đổi kích thước, cả tuyến và các điểm cần xem vẫn được căn phù hợp. Không coi đây là chứng nhận đầy đủ mọi trình duyệt hoặc tiêu chuẩn accessibility.

### NFR-GPS-06 Phân biệt cấu hình và kết quả hiệu năng

Nhịp kiểm tra 5 giây, heartbeat 15 giây, gom lô 250 ms và cảnh báo 30 giây là các thông số hành vi, không phải số đo p95. Những mục tiêu tải và độ trễ chung của dự án chưa được chứng minh chỉ bằng kiểm thử chức năng hoặc video, nên không được đánh dấu đạt trong tài liệu này. Phạm vi này cũng không có cam kết SLA cho OSRM hoặc OpenStreetMap công cộng.

## 7 Tình huống và tiêu chí nghiệm thu

Các mục AT dưới đây mô tả tiêu chí và mã nguồn kiểm thử liên quan, không phải bảng kết quả PASS. Tham chiếu video là bằng chứng lịch sử có giới hạn ở mục 9.2; trạng thái chạy lại trên code sau đồng bộ main được ghi riêng tại mục 9.3.

### AT-GPS-01 Xác thực và tiếp nhận

Gửi request hợp lệ bằng tài xế được phân công: nhận 202 và danh sách eventId. Gửi thiếu token, token giả/hết hạn, tài khoản bị khóa, vai trò khách hàng, thêm `driverId` trong body, tọa độ sai hoặc vận đơn không được phân công: nhận mã từ chối đúng; dữ liệu sai không được xuất hiện như GPS đã xử lý hợp lệ.

**Căn cứ:** `gps-contract.test.ts`, `gps.integration.ts`.

### AT-GPS-02 Giới hạn lô và vòng đời

Thử lô 0, 1, 100 và 101 điểm; thử thời gian trước lúc tạo, lớn hơn server trên 60 giây và sau thời điểm kết thúc. Các trường hợp hợp lệ được nhận; các trường hợp ngoài giới hạn bị từ chối đúng hợp đồng. 202 không được hiểu là số điểm đã lưu lịch sử xong.

**Căn cứ:** schema, API và kiểm thử hợp đồng/tích hợp; kiểm tra bổ sung các biên chưa có ca tự động độc lập khi nghiệm thu.

### AT-GPS-03 Chống trùng và sai thứ tự

Gửi một điểm mới, một điểm cũ và gửi lại cùng các eventId theo thứ tự đảo. Lịch sử giữ mỗi eventId một lần; latest giữ điểm có thời gian/số thứ tự lớn nhất. Gửi cùng eventId với payload khác không được sửa bản ghi đầu tiên đã lưu. Thử số thứ tự giảm nhưng thời điểm mới hơn để xác nhận quy tắc ưu tiên timestamp.

**Căn cứ:** `gps-contract.test.ts`, `gps.integration.ts`, `gps.spec.ts`.

### AT-GPS-04 Theo dõi và đồng bộ gửi bù

Mở vận đơn bằng tài khoản được phép, gửi điểm mới và chạy Simulator với offline, duplicate, reverse. Web phải nhận được vị trí và tốc độ cuối qua SSE; bộ đệm Simulator hết sau đồng bộ; GPS không tăng version hoặc số sự kiện nghiệp vụ của vận đơn.

**Căn cứ:** `gps.spec.ts`, kịch bản video thực tế.

### AT-GPS-05 Worker và retry

Dừng worker, đưa dữ liệu vào queue, khởi động lại: dữ liệu phải được xử lý. Message sai schema vào DLQ; message gây lỗi dữ liệu đi qua retry 2/4/8 giây rồi DLQ với số lần thử đúng. Điểm lành trong lô có điểm lỗi vẫn được xử lý; restart không làm mất lịch retry do broker giữ.

**Căn cứ:** `gps.integration.ts`.

### AT-GPS-06 Fallback và phục hồi projection

Xóa cache: REST snapshot vẫn trả được điểm lịch sử đúng. Gây lỗi Redis ngay sau commit PostgreSQL rồi xử lý lại cùng sự kiện: lịch sử vẫn một lần, Redis được khôi phục bằng latest chuẩn. Gây lỗi publish RabbitMQ sau khi cache đã ghi: xử lý lại vẫn phát được tracking update và không ghi trùng lịch sử. Không yêu cầu SSE mới mở thành công khi RabbitMQ chưa khả dụng; Redis lỗi không tự ngăn mở SSE nếu snapshot PostGIS và RabbitMQ vẫn hoạt động.

**Căn cứ:** `gps.integration.ts`.

### AT-GPS-07 Publish không định tuyến được

Gỡ binding GPS trong môi trường kiểm thử hoặc publish tới queue không tồn tại: không được coi broker ACK đơn thuần là tiếp nhận đúng queue; API không được trả 202 cho lô lỗi. Khôi phục binding và gửi lại cùng eventId phải xử lý được.

**Căn cứ:** `gps.integration.ts`.

### AT-GPS-08 Thu hồi quyền và hạn phiên

Khách khác đọc vận đơn bị 403. Stream đang mở phải kết thúc khi token hết hạn hoặc tài khoản bị khóa được phát hiện qua kiểm tra định kỳ; request tiếp theo không có quyền không được mở lại tracking. Token truyền bằng query string không được chấp nhận thay header.

**Căn cứ:** `gps.integration.ts` và kiểm thử giao diện quyền trong `gps.spec.ts`.

### AT-GPS-09 Mất mạng và phân tích SSE

Kiểm tra frame bị chia nhỏ, tiếng Việt UTF-8, CRLF, heartbeat và nhiều event trong cùng khối. Tắt mạng trình duyệt, tiếp tục gửi GPS ở backend rồi bật mạng: web tự kết nối và nhận snapshot hiện tại; không cần phát lại mọi điểm đã bỏ lỡ và không để stream cũ tồn tại sau lỗi reader.

**Căn cứ:** `gps-contract.test.ts`, `gps.spec.ts`, video thực tế.

Mở hai subscriber đại diện cho hai API instance: cùng một tracking update phải đến cả hai queue, không cạnh tranh với queue GPS. Ngắt một kết nối rồi khôi phục: subscriber phải tự tạo lại queue/binding và nhận cập nhật tiếp theo. Kiểm tra riêng message sai schema, eventId không khớp và shutdown không tự kết nối lại. **Căn cứ bổ sung:** `tracking-updates.integration.ts`; các kiểm tra mới không được suy diễn từ video cũ.

### AT-GPS-10 Đơn kết thúc

Thực hiện riêng cho DELIVERED và FAILED_DELIVERY. Web nhận complete, ngừng stream và tuyến; GPS của nhiệm vụ sau không thay vị trí đơn đã đóng. GPS ghi sau mốc đóng bị 409. Điểm đã nhận trước nhưng timestamp vượt thời điểm đóng không được chọn làm vị trí cuối. Trường hợp gửi bù timestamp nằm trong vòng đời phải được diễn giải theo FR-GPS-10.6.

**Căn cứ:** `gps.integration.ts`, `gps.spec.ts`, video thực tế với DELIVERED.

### AT-GPS-11 Tuyến đường dự kiến

Cung cấp hình học đường nhiều điểm hợp lệ: vẽ đúng thứ tự tọa độ, hiện km và phút, có ghim điểm giao. Phát GPS liên tiếp: không gửi tìm đường mỗi lần nhận GPS; sau nhịp 15 giây và di chuyển đủ 30 mét mới tính lại. Không di chuyển đủ thì không tính lại sau lần thành công. Lỗi mạng, NoRoute, hình học sai hoặc thiếu tọa độ phải có thông báo và không tạo đường thẳng giả. Lần lỗi được phép phục hồi ở nhịp thử tiếp theo.

**Căn cứ:** `delivery-route.test.ts`, `delivery-route.spec.ts`; video có gọi OSRM thật. Cần kiểm tra riêng ngưỡng thời gian và khoảng cách sát biên khi nghiệm thu cấu hình.

### AT-GPS-12 Tìm tài xế gần vị trí

Khách hàng gọi API bị 403. Điều phối viên truy vấn thấy tài xế AVAILABLE với tài khoản hoạt động và GPS đủ mới; khi chuyển BUSY thì không thấy. Bổ sung kiểm tra biên bán kính, vị trí quá 120 giây, tài khoản bị khóa và cache thiếu; kết quả không phù hợp phải bị loại và danh sách rỗng vẫn trả 200.

**Căn cứ:** `gps.integration.ts` đã có ca quyền và trạng thái khả dụng; các biên còn lại là tiêu chí nghiệm thu theo logic hiện có, không mặc định đều đã có một ca tự động riêng.

### AT-GPS-13 Hiển thị và đồng bộ trạng thái

GPS mới/cũ phải đổi màu và cảnh báo tương ứng; popup tài xế dùng được khi đứng trùng điểm giao. Khi SSE báo phiên bản cao hơn, chi tiết và dòng danh sách phải nhận trạng thái mới; không ghi đè bằng phiên bản cũ. Thử desktop và mobile, gồm thay đổi kích thước map: tuyến và các marker được căn lại, trang không tràn ngang. Khi đóng đơn, thời điểm giao và phiên bản trong chi tiết được cập nhật từ Core, không tự dựng ở client.

**Căn cứ:** `delivery-route.spec.ts` và artifact video lịch sử tại mục 9.2. Chưa chạy lại kiểm tra giao diện và smoke về độ cũ trong lần rà soát này; không đánh đồng với phép đo độ trễ hệ thống.

## 8 Truy vết URD sang SRS

- **URD-GPS-01:** FR-GPS-01, 02, 04, 05; AT-GPS-01, 02, 03, 05, 07.
- **URD-GPS-02:** FR-GPS-03, 04, 05; AT-GPS-03, 04, 05, 06.
- **URD-GPS-03:** FR-GPS-01, 06, 07, 08; AT-GPS-04, 06, 08, 13.
- **URD-GPS-04:** FR-GPS-08; AT-GPS-13.
- **URD-GPS-05:** FR-GPS-09; AT-GPS-11, 13.
- **URD-GPS-06:** FR-GPS-01, 07; AT-GPS-08, 09.
- **URD-GPS-07:** FR-GPS-06, 07, 09, 10; AT-GPS-10, 13.
- **URD-GPS-08:** FR-GPS-01, 11; AT-GPS-12.
- **Yêu cầu vận hành hỗ trợ:** FR-GPS-12, NFR-GPS-02 và 04; kiểm tra health, đóng tài nguyên và restart worker.

## 9 Căn cứ hiện thực và kiểm chứng

### 9.1 Mã nguồn chính

- [Hợp đồng GPS](../../apps/core-api/src/gps-contract.ts), [API nhận GPS](../../apps/core-api/src/gps-routes.ts), [Simulator](../../apps/core-api/scripts/gps-simulator.ts).
- [Publish vào broker](../../apps/core-api/src/gps-broker.ts), [Publisher confirm](../../apps/core-api/src/gps-publish.ts), [Retry](../../apps/core-api/src/gps-retry.ts).
- [GPS Worker](../../apps/core-api/src/gps-worker.ts), [Xử lý dữ liệu](../../apps/core-api/src/gps-processor.ts), [Worker health](../../apps/core-api/src/gps-worker-health.ts).
- [Xác thực tracking](../../apps/core-api/src/tracking-auth.ts), [Snapshot SSE và tìm tài xế](../../apps/core-api/src/tracking-routes.ts), [Redis projection](../../apps/core-api/src/tracking-cache.ts), [RabbitMQ tracking updates](../../apps/core-api/src/tracking-updates.ts).
- [Giao diện bản đồ](../../apps/frontend/src/TrackingMap.tsx), [Bộ đọc SSE](../../apps/frontend/src/tracking-stream.ts), [Tính tuyến](../../apps/frontend/src/delivery-route.ts), [Lịch cập nhật tuyến](../../apps/frontend/src/use-delivery-route.ts), [Đồng bộ thông tin vận đơn](../../apps/frontend/src/App.tsx).
- [Schema ban đầu](../../database/migrations/001_initial_schema.sql), [Ledger GPS và latest bền vững](../../database/migrations/002_gps_tracking.sql).

### 9.2 Kiểm thử và bằng chứng

- [Kiểm thử hợp đồng GPS và SSE](../../apps/core-api/test/gps-contract.test.ts).
- [Kiểm thử tích hợp GPS](../../apps/core-api/test/gps.integration.ts).
- [Kiểm thử phân phối và khôi phục RabbitMQ tracking](../../apps/core-api/test/tracking-updates.integration.ts).
- [Kiểm thử trình duyệt qua backend thật](../../apps/core-api/test/browser/gps.spec.ts).
- [Kiểm thử dữ liệu tuyến đường](../../apps/core-api/test/delivery-route.test.ts).
- [Kiểm thử giao diện tuyến và đồng bộ](../../apps/core-api/test/browser/delivery-route.spec.ts).
- Kết quả và video local: `reports/gps-flow-video/result.json`, `reports/gps-flow-video/luong-gps-thuc-te.webm` (đường dẫn từ gốc repository). Hai tệp nằm trong `reports/` bị ignore, không được commit và không có trong bản clone Git. Chưa có URL chia sẻ video hoặc artifact CI để người review truy cập; không dùng đường dẫn local làm liên kết bằng chứng trên GitHub.

Ngày 26/11/2026 đã kiểm tra tệp JSON đọc được và video tồn tại (22.143.793 byte). JSON của lần chạy ngày 16/11/2026 ghi `result = PASS`, `gpsCount = 15`, `outboxCount = 5`, năm trạng thái CREATED → ASSIGNED → PICKED_UP → IN_TRANSIT → DELIVERED, `duplicateHandled = true`, `reconnectPassed = true`, `frozenAfterDelivery = true`, `browserErrors = []` và bốn response OSRM HTTP 200. Đây là nội dung do artifact cũ ghi lại, chưa phải kết quả chạy lại code hiện tại. Chưa xem lại nội dung video trong lần rà soát này; chưa xác minh độc lập toàn bộ pipeline hoặc việc tải nền OpenStreetMap. GPS trong kịch bản được mô phỏng và hành trình được rút ngắn; kiểm thử giao diện có thể dùng fixture cho dịch vụ bên ngoài.

Định danh SHA-256 của artifact local đã kiểm tra:

- `result.json`: `29a0b19da3892efa8c0c3f5ac99557658b39b6b2b3daadc5c217f98ab0cb446c`.
- `luong-gps-thuc-te.webm`: `391f209214a1d5e30066c3491da5fc69bfe5a59ef8d71e92dc0ad4d35facc645`.

Sự tồn tại của một ca kiểm thử không được dùng thay cho log chạy thành công của từng lần nghiệm thu; video cũng không thay cho kiểm thử tải, kiểm thử bảo mật toàn diện hoặc chứng nhận vận hành production.

### 9.3 Kết quả rà soát ngày 26/11/2026

Kiểm tra trên code nhánh GPS sau khi tích hợp `origin/main` tại `6297584`, gồm cả bộ kiểm thử Core mới. Thay đổi của lần rà soát này sửa tài liệu, chính sách ignore và kết hợp các npm script khi merge; không thay đổi logic GPS.

- `apps/core-api`: `npm run typecheck`, `npm run typecheck:integration:core`, `npm run build` đều exit 0; `npm test` đạt **33/33**, không fail hoặc skip. Node test runner ban đầu lỗi môi trường sandbox Windows tại `uv_os_get_passwd`; chạy lại ngoài sandbox đạt kết quả trên.
- `apps/frontend`: `npm run lint` và `npm run build` đều exit 0.
- **Chưa xác minh lại:** GPS integration, Core HTTP/DB integration, browser E2E và E2E container production. Docker daemon trả HTTP 500 khi truy vấn `docker ps`, nên chưa có hạ tầng test để chạy các bộ này. Kết quả unit, typecheck và build không thay thế kết quả integration/E2E.
- Log của lần rà soát được giữ local tại `reports/pre-merge-review-20261126/`, không đưa vào Git. Trước khi nghiệm thu, cần kiểm tra CI trên đúng commit được push, chạy integration/E2E và cung cấp URL artifact nếu dùng chúng làm bằng chứng chia sẻ.
