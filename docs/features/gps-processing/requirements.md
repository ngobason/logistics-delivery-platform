# GPS Processing – Yêu cầu chức năng

## 1. Mục đích và phạm vi

GPS Processing là thành phần Consumer thực hiện phần xử lý bất đồng bộ của **UC04 – Submit Driver Location**. Sau khi GPS Ingestion chuyển thông điệp `DRIVER_LOCATION_RECORDED` vào RabbitMQ, GPS Worker phải kiểm tra hợp đồng sự kiện, chống trùng, lưu lịch sử vị trí bền vững, xác lập vị trí mới nhất, đồng bộ bản chiếu vị trí sang Redis và publish tracking update qua RabbitMQ để phục vụ Live Tracking.

Ranh giới chức năng:

- **GPS Ingestion (feature riêng):** xác thực HTTP/JWT, kiểm tra quyền gửi GPS và vòng đời vận đơn, định dạng sự kiện, publish có xác nhận; HTTP `202` không phụ thuộc vào việc Worker đã xử lý xong.
- **GPS Processing:** tiêu thụ `tracking.locations`, kiểm tra message, ghi PostgreSQL/PostGIS, xử lý sự kiện trùng/đến muộn, cập nhật Redis Hash/Geo/time index, publish tracking update qua RabbitMQ, ACK, retry và DLQ, sẵn sàng/khôi phục Consumer.
- **Live Tracking (feature riêng):** đọc vị trí, phân quyền truy cập theo vận đơn, nhận tracking update RabbitMQ, trả snapshot/SSE và xử lý mất kết nối client. GPS Processing duy trì bản chiếu Redis và publish tracking update, không phục vụ API/SSE.
- **Shipment Status/Dispatch (feature riêng):** điều chỉnh trạng thái vận đơn hoặc khả dụng của tài xế. GPS Processing không được tự chuyển trạng thái vận đơn hay tự phân công tài xế.

Không sử dụng `shipment_events` hoặc `outbox_messages` để lưu lịch sử GPS. Không thay thế `tracking.locations` bằng queue `logistics.notifications`.

## 2. Tác nhân, điều kiện tiên quyết và đầu ra

| Tác nhân/thành phần | Trách nhiệm | Điều kiện |
|---|---|---|
| RabbitMQ | Chuyển message GPS tới Consumer và lưu các message chưa hoàn tất | Queue bền vững, routing/binding theo hợp đồng GPS |
| GPS Worker | Parse, xử lý batch, ACK hoặc điều phối retry/DLQ | Có kết nối RabbitMQ, PostgreSQL/PostGIS và Redis theo từng công đoạn |
| PostgreSQL/PostGIS | Lưu ledger chống trùng, lịch sử GPS và vị trí mới nhất bền vững | Migration `001_initial_schema.sql` và `002_gps_tracking.sql` đã áp dụng |
| Redis | Lưu bản chiếu Hash/Geo/time index cho truy vấn vị trí | Kết nối nội bộ; không đóng vai trò nguồn dữ liệu bền vững duy nhất hoặc transport tracking update |
| Live Tracking / Dispatch | Đọc dữ liệu do GPS Processing xuất bản | Áp dụng xác thực/phân quyền ở API tương ứng; không cấp quyền thông qua Worker |

GPS Worker là tiến trình nội bộ, **không có endpoint nghiệp vụ nhận trực tiếp từ người dùng** và không tự xác minh Bearer JWT trên từng RabbitMQ message. Danh tính tài xế trong sự kiện phải phù hợp với ràng buộc dữ liệu; phía HTTP chịu trách nhiệm xác thực người gửi trước khi publish.

**Đầu ra thành công:** một message được ACK sau khi dữ liệu tương ứng đã được ghi bền vững, bản chiếu Redis được xử lý và tracking publish được broker confirm nếu canonical location gắn với vận đơn; lịch sử có tối đa một lần ghi cho `eventId`, vị trí mới nhất chỉ tiến về trước. Không có vận đơn thì bỏ qua tracking publish. Không trả HTTP response từ Worker; confirm không xác nhận browser đã nhận SSE.

**Đầu ra lỗi:** message chưa xử lý xong được giao lại hoặc đưa vào retry/DLQ theo loại lỗi. ACK bản gốc chỉ diễn ra khi xử lý đã hoàn thành hoặc bản thay thế đã được RabbitMQ xác nhận nhận thành công.

## 3. Hợp đồng dữ liệu và giao tiếp

**Message đầu vào:** JSON theo `gpsEventSchema` (schema version `1`), được định tuyến bởi topic exchange `logistics.events`, routing key `driver.location.recorded`, queue `tracking.locations`.

| Trường | Kiểu | Ràng buộc | Vai trò |
|---|---|---|---|
| `eventId` | UUID | Bắt buộc, định danh toàn cục | Khóa chống trùng của một lần ghi nhận GPS |
| `eventType` | String | Bằng `DRIVER_LOCATION_RECORDED` | Phân loại sự kiện |
| `schemaVersion` | Integer | Bằng `1` | Phiên bản thông điệp |
| `driverId` | UUID | Bắt buộc; phải thỏa FK tại DB | Liên kết tới tài xế |
| `shipmentId` | UUID hoặc `null` | Bắt buộc trong envelope; FK nếu khác `null` | Liên kết vị trí với vận đơn khi có |
| `receivedAt` | ISO datetime | Bắt buộc | Thời điểm API nhận, không phải khóa sắp thứ tự vị trí |
| `data.latitude` | Number | `-90..90` | Vĩ độ WGS84 |
| `data.longitude` | Number | `-180..180` | Kinh độ WGS84 |
| `data.speedKmh` | Number/`null` | Tùy chọn; `0..9999.99` khi có số | Tốc độ |
| `data.heading` | Integer/`null` | Tùy chọn; `0..359` khi có số | Hướng chuyển động |
| `data.sequenceNumber` | Integer | `0..Number.MAX_SAFE_INTEGER` | Phân xử khi `recordedAt` bằng nhau |
| `data.recordedAt` | ISO datetime UTC | Bắt buộc | Thời điểm thiết bị ghi nhận, khóa thứ tự chính |

**Dữ liệu bền vững:**

- `gps_processed_events(event_id, driver_id, payload, processed_at)`: ledger **không phân vùng**; `event_id` là khóa chính duy nhất toàn cục, kể cả khi lịch sử thuộc các tháng khác nhau.
- `driver_location_history`: lưu từng GPS mới hợp lệ với `gps_event_id`, `driver_id`, `shipment_id`, `location GEOGRAPHY(POINT,4326)`, `speed_kmh`, `heading`, `sequence_number`, `recorded_at`, `received_at`; lịch sử phân vùng theo `recorded_at`.
- `driver_latest_locations(driver_id, event_id, shipment_id, recorded_at, sequence_number, payload)`: mỗi tài xế một bản ghi vị trí mới nhất bền vững.

**Bản chiếu Redis:** `tracking:driver:{driverId}` (Hash có `time`, `seq`, `payload` và TTL 300 giây), `drivers:active_locations` (Geo), `drivers:location_times` (Sorted Set). Redis Geo chỉ lưu tọa độ trong giới hạn vĩ độ Web Mercator `±85.05112878`; Lua chỉ so sánh/cập nhật cache nguyên tử, không publish tracking update.

**Tracking update đầu ra:** `TRACKING_LOCATION_UPDATED` version `1`, routing key `tracking.location.updated` trên topic exchange durable `logistics.events`; `data` là canonical `LiveLocation`. Publisher dùng message persistent, confirm, expiration 30 giây và `mandatory: false`, nên không có subscriber không làm lỗi processing. Luồng này tới các queue ephemeral riêng của API subscriber, tách khỏi queue ingestion `tracking.locations`; không bảo đảm lưu/replay đủ từng cập nhật realtime.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu kiểm thử được | Nguồn yêu cầu |
|---|---|---|
| `GP-REQ-01` | Worker phải tiêu thụ đúng queue `tracking.locations` bằng manual ACK, sử dụng cấu hình queue durable và tối đa 50 message chưa ACK tại một Consumer. | `FR-UC04-04`, `FR-UC04-08`, `NFR13` |
| `GP-REQ-02` | Worker phải parse/validate toàn bộ event theo `gpsEventSchema` phiên bản 1; JSON sai hoặc không đúng schema phải bị loại khỏi xử lý thường và chuyển DLQ, không ghi DB. | `FR-UC04-02`, `FR-UC04-08` |
| `GP-REQ-03` | Worker phải gom message thành micro-batch tối đa 50 sự kiện hoặc flush khi chờ 250 ms; batch nhỏ tới sau batch lớn vẫn phải được xử lý. | `FR-UC04-04`, `NFR13` |
| `GP-REQ-04` | Với cùng `eventId`, chỉ lần xuất hiện đầu tiên được dùng để ghi bền vững; gửi lại cùng ID không được ghi thêm GPS history hay thay đổi payload ledger ban đầu. | `FR-UC04-05`, `NFR14` |
| `GP-REQ-05` | Việc ghi ledger, lịch sử GPS mới và vị trí mới nhất phải nằm trong cùng transaction PostgreSQL; khi có lỗi trước COMMIT, không được để lại ghi nhận một phần. | `FR-UC04-05`, `NFR14`, `NFR20` |
| `GP-REQ-06` | Mọi GPS mới thỏa ràng buộc DB, kể cả đến muộn, phải được lưu vào lịch sử với tọa độ PostGIS và `recordedAt`/`receivedAt` gốc; FK và CHECK phải được tôn trọng. | `FR-UC04-04`, `FR-UC04-06`, `NFR20` |
| `GP-REQ-07` | Bản ghi vị trí mới nhất cho mỗi tài xế chỉ được thay khi cặp `(recordedAt, sequenceNumber)` mới lớn hơn cặp đã lưu; điểm cũ hoặc bằng nhau không được ghi đè. | `FR-UC04-06`, `NFR14` |
| `GP-REQ-08` | Đọc canonical latest từ `driver_latest_locations` trong transaction, rồi COMMIT trước Redis projection; khi event được giao lại sau lỗi Redis hoặc tracking publish, phải dùng vị trí chuẩn thay vì payload cũ của event redelivery. | `FR-UC04-05`, `FR-UC04-06`, `NFR20` |
| `GP-REQ-09` | Cập nhật Hash/Geo/Sorted Set phải nguyên tử theo phép so sánh timestamp/sequence tại Redis, không làm lùi cache hoặc đưa tọa độ ngoài giới hạn vào Geo. Sau projection, publish riêng canonical location gắn vận đơn qua RabbitMQ, kể cả khi redelivery không đổi cache; không coi cache và publish là một thao tác nguyên tử. | `FR-UC04-06`, `FR-UC05-04`, `NFR14`, `NFR20` |
| `GP-REQ-10` | Worker chỉ ACK message khi PostgreSQL COMMIT, Redis projection và tracking publish có confirm (nếu có vận đơn) hoàn tất, hoặc sau khi broker xác nhận message thay thế đã được publish tới retry/DLQ; lỗi chưa được xác nhận phải còn đường redelivery. | `FR-UC04-08`, `NFR13`, `NFR14` |
| `GP-REQ-11` | Khi batch chứa lỗi dữ liệu SQLSTATE nhóm `22` hoặc `23`, Worker phải cô lập message lỗi để các event khỏe trong cùng batch vẫn được xử lý; lỗi phụ thuộc tạm thời không được tạo nhiều lượt thử DB theo từng phần tử nếu không cần. | `FR-UC04-08`, `NFR13` |
| `GP-REQ-12` | Lỗi xử lý có thể thử lại phải được điều phối qua các retry queue bền vững với độ trễ 2s, 4s, 8s; sau ba lần retry không thành công, chuyển message sang DLQ cùng định danh và thông tin số lượt thử. | `FR-UC04-08`, `NFR13`, `NFR14` |
| `GP-REQ-13` | Worker phải kết nối lại sau lỗi kết nối Broker, không tự ACK message chưa hoàn tất khi tiến trình đóng, hỗ trợ health readiness cho Consumer và có khả năng phục hồi sau restart. | `FR-UC04-08`, `NFR10`, `NFR13`, `NFR25` |
| `GP-REQ-14` | Quá trình xử lý phải cho phép quan sát lỗi, số lượng message chờ, retry/DLQ và độ trễ bằng logs/health/broker metrics, không ghi bí mật kết nối hoặc token. | `NFR26`, `NFR27`, `NFR23` |
| `GP-REQ-15` | Luồng xử lý phải được kiểm chứng dưới workload GPS quy định, bảo toàn event được tiếp nhận khi Worker gián đoạn và góp phần đáp ứng freshness p95 ≤ 2 giây, GPS RPO ≤ 5 giây, RTO ≤ 5 phút trong điều kiện NFR nêu. | `NFR01`, `NFR05`, `NFR09`, `NFR10` |

## 5. Quy tắc nghiệp vụ và bất biến

1. **At-least-once, idempotent effect:** hệ thống có thể nhận lại message; không tuyên bố exactly-once delivery. `gps_processed_events.event_id` xác lập duy nhất nội dung của một event; `ON CONFLICT DO NOTHING` giữ bản đã ghi trước đó.
2. **Không mất lịch sử do đến muộn:** một event mới nhưng có `recordedAt` cũ vẫn thuộc history nếu hợp lệ; chỉ `driver_latest_locations` và Redis projection bị chặn cập nhật ngược.
3. **Thứ tự tuyệt đối:** so sánh `recordedAt` trước, `sequenceNumber` sau; không lấy `receivedAt`, thứ tự nhận message hoặc sequence đơn lẻ để thay thế.
4. **Không có distributed transaction:** SELECT canonical latest trong transaction → PostgreSQL COMMIT → Redis projection → RabbitMQ tracking publish → ACK. Nếu Redis hoặc tracking publish lỗi sau COMMIT, bản ghi bền vững giữ nguyên; redelivery dựng lại projection và publish lại canonical location gắn vận đơn, kể cả khi cache không đổi. Tracking update có thể trùng hoặc đến sai thứ tự; Live Tracking lọc theo tài xế và `(recordedAt, sequenceNumber)` trước khi cập nhật SSE.
5. **Không ACK sớm:** ACK một message chỉ khi thành công hoặc có replacement message đã được Publisher Confirm xác nhận. Nếu publish replacement lỗi, để Broker giao lại bản gốc.
6. **Poison không làm nghẽn toàn batch:** sự kiện không giải mã/không đúng schema đi thẳng DLQ; lỗi FK/ràng buộc của một message phải được phân lập khỏi thông điệp hợp lệ.
7. **Giới hạn dữ liệu:** GPS Processing không tự suy trạng thái vận đơn, không kiểm tra lại quyền HTTP, không viết lịch sử business event và không tự xóa dữ liệu history/ledger.
8. **Khả năng truy vết:** event lỗi và số lần retry phải đủ nhận diện bằng event/message ID khi có thể; không ghi credential hoặc bản sao JWT vào log.

## 6. Luồng chính và luồng ngoại lệ

**Luồng chính**

1. RabbitMQ giao các message đã được Ingestion phát tới Consumer của `tracking.locations`.
2. Worker xác thực JSON/schema, xếp message hợp lệ vào micro-batch; message sai được NACK không requeue để đi vào DLQ.
3. Worker loại ID trùng trong batch, mở PostgreSQL transaction, ghi ledger với chống trùng toàn cục.
4. Chỉ các event mới được ghi vào `driver_location_history` và xét cập nhật `driver_latest_locations` theo `(recordedAt, sequenceNumber)`.
5. Worker SELECT canonical latest của các tài xế trong batch trong transaction, rồi COMMIT. Với từng vị trí trả về, thực hiện Redis projection nguyên tử rồi publish tracking update qua RabbitMQ nếu có vận đơn; redelivery vẫn publish kể cả cache không đổi.
6. Nếu tất cả bước trên thành công và channel còn mở, Worker ACK các message gốc; không chờ API subscriber hoặc browser xác nhận nhận tracking update.

| Ngoại lệ | Phản ứng bắt buộc | Bất biến |
|---|---|---|
| JSON hoặc schema message không hợp lệ | `nack(requeue=false)` để dead-letter | Không ghi DB, không phát tracking update |
| Cùng `eventId` giao lại | Không ghi lại ledger/history; đồng bộ projection và publish lại canonical location gắn vận đơn dù cache không đổi | Không trùng history; không dùng payload redelivery cũ thay canonical latest |
| Sự kiện đến muộn | Vẫn lưu history nếu ID mới; giữ latest | Không lùi vị trí |
| Một message vi phạm FK/SQLSTATE 22/23 | Chia batch để cô lập, xử lý được phần khỏe | Không làm lỗi đơn lẻ mất event hợp lệ |
| PostgreSQL lỗi tạm thời | Rollback phần chưa commit; retry theo cấu hình | Không ACK sai và không ghi nửa vời |
| Redis lỗi sau COMMIT | Giữ bản DB; retry để dựng lại projection | Không nhân đôi history |
| Tracking publish lỗi sau Redis projection | Không ACK thành công; retry và publish lại canonical location dù cache đã được ghi | Không rollback DB đã commit, không nhân đôi history; tracking update có thể lặp |
| Publish retry/DLQ không được confirm | Không ACK message gốc, đóng kết nối/channel cần thiết cho redelivery | Không làm rơi message |
| Worker/Broker restart | Kết nối/consume lại message còn pending | Không mất dữ liệu đã được Broker tiếp nhận |

## 7. Acceptance Criteria

Các mã `GP-TC-*` là phép thử **đặc thù cần thiết kế/bổ sung nếu chưa có**, không phải khẳng định file test đã tồn tại. Các `TC-*` là mã trong `docs/testing/Test-Cases.md`.

| Mã | Given | When | Then (quan sát được) | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `GP-AC-01` | Queue GPS bền vững và Worker hoạt động | Publish GPS event hợp lệ | Message được tiêu thụ bằng manual ACK; sau xử lý có ledger, history và vị trí mới nhất | `GP-REQ-01`, `GP-REQ-05` | `TC-UC04-01` |
| `GP-AC-02` | Queue GPS có message JSON lỗi hoặc sai version | Worker tiêu thụ message | Message vào `tracking.locations.dead`; không có dòng GPS tương ứng | `GP-REQ-02` | `TC-UC04-11` |
| `GP-AC-03` | Có 50 message hợp lệ, rồi một batch nhỏ | Worker chạy và flush | Batch đầu được xử lý không mất ID; batch nhỏ sau vẫn được kích hoạt flush bằng timer 250 ms | `GP-REQ-03` | `TC-INT-06` |
| `GP-AC-04` | Cùng eventId xuất hiện nhiều lần trong một batch và lần gửi lại | Worker xử lý hai lượt | Ledger có 1 dòng, history có 1 dòng, không nhân đôi tác động | `GP-REQ-04`, `GP-REQ-05` | `TC-UC04-07` |
| `GP-AC-05` | Một ID được gửi lại với payload khác | Worker đã xử lý payload đầu, nhận payload sau | Ledger/history giữ payload của lần đầu; dữ liệu cũ không bị ghi đè | `GP-REQ-04` | `GP-TC-01` |
| `GP-AC-06` | Lịch sử của tài xế có điểm A tại t2 | Điểm B mới có t1 nhỏ hơn t2 đến sau | B được lưu history; latest DB và Redis vẫn là A | `GP-REQ-06`, `GP-REQ-07`, `GP-REQ-09` | `TC-UC04-08` |
| `GP-AC-07` | A tại t2/sequence 20 | Đến C tại cùng t2/sequence 21 | Latest chuyển sang C; sequence bằng hoặc nhỏ hơn không thay C | `GP-REQ-07` | `TC-UC04-08` |
| `GP-AC-08` | Có eventId giống nhau trong các phân vùng tháng khác nhau | Message cũ được gửi lại ở thời điểm khác | Ledger toàn cục vẫn chỉ có một ID; không nhân đôi history | `GP-REQ-04`, `GP-REQ-05` | `GP-TC-02` |
| `GP-AC-09` | Batch có một event sai FK và event hợp lệ | Worker xử lý | Event khỏe được ghi và ACK; event lỗi được phân lập/retry/DLQ; không commit nửa transaction lỗi | `GP-REQ-05`, `GP-REQ-11` | `GP-TC-03` |
| `GP-AC-10` | PostgreSQL lỗi trước COMMIT | Worker đang xử lý | Không có bản ghi một phần; message không bị ACK như đã xử lý thành công | `GP-REQ-05`, `GP-REQ-10` | `TC-UC04-12` |
| `GP-AC-11` | PostgreSQL đã commit nhưng Redis lỗi | Worker nhận lại event sau khi Redis phục hồi | History/ledger vẫn một dòng; Redis phản ánh canonical latest từ DB | `GP-REQ-08`, `GP-REQ-09`, `GP-REQ-10` | `TC-INT-05` |
| `GP-AC-12` | Có cập nhật GPS mới, Redis khả dụng | Worker thực hiện projection và tracking publish | Hash có TTL 300 giây, Geo/time index đúng; tracking update canonical gắn vận đơn được publish riêng qua RabbitMQ có confirm, không nằm trong Lua | `GP-REQ-09` | `TC-UC05-06`, `GP-TC-04` |
| `GP-AC-13` | Message hợp lệ nhưng lỗi dependency lặp lại | Worker thử xử lý và retry | Retry theo 2s/4s/8s; hết lượt vào DLQ với `messageId` gốc, `x-gps-retry=3`, `x-gps-attempts=4` | `GP-REQ-12` | `TC-UC04-12`, `GP-TC-05` |
| `GP-AC-14` | Broker không xác nhận publish bản thay thế | Worker gặp lỗi xử lý | Message gốc không ACK; kết nối đóng/redelivery khi khôi phục | `GP-REQ-10`, `GP-REQ-12` | `GP-TC-06` |
| `GP-AC-15` | Worker bị dừng khi còn unacked/pending, sau đó chạy lại | Kết nối lại Broker và Consumer | Message được giao lại và xử lý idempotent; readiness phản ánh trạng thái tiêu thụ | `GP-REQ-13`, `GP-REQ-14` | `TC-UC04-10`, `GP-TC-07` |
| `GP-AC-16` | Môi trường tải/quan sát theo NFR đã chuẩn bị | Gửi burst GPS và mô phỏng Worker crash | Đo được message backlog/retry, kết quả RPO/RTO và freshness theo ngưỡng NFR; không ghi nhận PASS nếu chưa đo | `GP-REQ-14`, `GP-REQ-15` | `TC-NFR-01`, `TC-NFR-05`, `TC-NFR-09`, `TC-NFR-10` |