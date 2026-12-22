# Notifications (UC08) – Functional Requirements

## 1. Mục đích và phạm vi

Notifications gửi thông tin tới Customer khi vận đơn đạt những mốc nghiệp vụ hoặc điều kiện ngoại lệ được quy định trong UC08. Việc tạo và xử lý yêu cầu thông báo diễn ra bất đồng bộ, tách khỏi giao dịch cập nhật vận đơn. Phạm vi MVP cho phép sử dụng Mock Notification Provider; việc tích hợp email hoặc webhook thực phải tuân theo cấu hình và chính sách đã thống nhất.

Feature bao gồm nhận sự kiện nghiệp vụ từ RabbitMQ, xác định trường hợp cần thông báo, truy xuất người nhận, tạo nội dung, gửi qua provider, chống gửi trùng, retry có giới hạn, Dead-Letter Queue (DLQ), truy vết và xử lý khi provider gặp sự cố. Hai nguồn cảnh báo bổ sung gồm nguy cơ giao trễ (UC07/ETA) và tài xế ở cách điểm giao **dưới 1 km** (GPS/Tracking). Hai yêu cầu thông báo nội bộ có hợp đồng riêng tại [Event Contract Mục 7.1](../../api/event-contract.md#71-yêu-cầu-thông-báo-nội-bộ-uc08-v1). Việc nối nguồn sống vào các helper phải thống nhất với nhóm UC07 và GPS/Tracking.

Thông báo không thay đổi Shipment State Machine, không thay thế Outbox Publisher, không xử lý bản tin GPS thay GPS Worker và không tạo REST API gửi/quản lý thông báo nếu chưa có hợp đồng API.

## 2. Actor, thành phần và điều kiện tiên quyết

| Actor / thành phần | Vai trò | Điều kiện |
|---|---|---|
| Customer | Nhận thông báo gắn với vận đơn của mình | Có người dùng gắn với `shipments.customer_id` và kênh gửi hợp lệ |
| Core Shipment / Dispatch / Status | Ghi thay đổi vận đơn, lịch sử và Outbox trong một transaction | Thao tác đã được kiểm tra và commit thành công |
| Outbox Publisher | Publish business event sau commit | Exchange `logistics.events` và routing đã được cấu hình |
| RabbitMQ | Định tuyến, lưu và giao lại thông điệp cho Notification Worker | Queue `logistics.notifications`, binding `shipment.#` |
| Notification Worker | Kiểm tra event, áp chính sách, gọi provider và ACK/retry/DLQ | Có cấu hình kết nối, quyền đọc dữ liệu cần thiết và chính sách xử lý lỗi |
| Mock Notification Provider | Ghi nhận lần gọi gửi và mô phỏng thành công, timeout hoặc lỗi | Không sử dụng khóa hoặc người nhận thật trong kiểm thử |
| GPS/Tracking & Late Assessment | Cung cấp điều kiện cảnh báo cho hai nhóm thông báo mở rộng | Có hợp đồng tích hợp và chính sách chống lặp được xác nhận |

## 3. Dữ liệu đầu vào và kết quả

| Dữ liệu | Nguồn / kiểu | Quy tắc |
|---|---|---|
| `eventId` | UUID từ Event Envelope v1 | Ổn định khi retry/redelivery; dùng để truy vết và chống trùng |
| `eventType` | `SHIPMENT_CREATED`, `DRIVER_ASSIGNED`, `SHIPMENT_STATUS_CHANGED` | Chỉ ba loại thuộc business-event contract hiện hành |
| `schemaVersion` | Integer `1` | Phải được xác minh trước khi đọc payload |
| `shipmentId`, `shipmentVersion`, `occurredAt` | UUID, integer, ISO 8601 UTC | Định danh vận đơn, phiên bản và thời điểm phát sinh |
| `data` | JSON object | Payload theo từng event, không suy diễn trường chưa có |
| `shipments.customer_id` | PostgreSQL UUID | Customer gắn với vận đơn; không dùng `actorId` hoặc `driverId` làm người nhận |
| `users.id`, `users.email`, `users.phone`, `users.is_active` | PostgreSQL | Chỉ sử dụng trường liên lạc hợp lệ theo kênh/chính sách đã chọn |
| `FAILED_DELIVERY` reason | `SHIPMENT_STATUS_CHANGED.data.reason` | Ghi nhận nội dung phù hợp; không lộ dữ liệu nhạy cảm trong logs |
| Kết quả thông báo | Provider success / transient failure / permanent failure / unknown | Kèm thông tin truy vết và quyết định ACK/retry/DLQ |
| Dữ liệu late risk / vị trí | Kết quả UC07/ETA, GPS/Tracking | Chỉ tiêu thụ qua giao diện tích hợp được xác nhận; không tự áp dụng Event Envelope vận đơn |

Nhóm sự kiện `SHIPMENT_CREATED` có thể tới queue do binding `shipment.#`, nhưng việc nhận event không đồng nghĩa phải gửi thông báo khởi tạo vận đơn; chính sách UC08 quyết định. Đầu ra của feature là kết quả gửi/ghi nhận xử lý và các thông tin phục vụ vận hành, không phải thay đổi HTTP response của Core API.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu kiểm thử được | Truy vết |
|---|---|---|
| `NT-REQ-01` | Worker phải tiêu thụ business event từ `logistics.notifications`, kiểm tra `schemaVersion`, `eventType`, `eventId` và các trường cần thiết theo Event Contract trước khi xử lý. | `FR-UC08-01`, Event Contract §2–3 |
| `NT-REQ-02` | Worker phải áp dụng chính sách kích hoạt: `DRIVER_ASSIGNED`; `SHIPMENT_STATUS_CHANGED` sang `PICKED_UP`, `DELIVERED`, `FAILED_DELIVERY`; không gửi theo mọi message nhận từ queue một cách mặc định. | `FR-UC08-01`, `BREQ-10` |
| `NT-REQ-03` | Worker phải xác định đúng Customer thuộc `shipmentId`; người nhận và kênh được xác thực theo dữ liệu lưu trữ/chính sách, không tin giá trị khai báo tùy ý trong message. | `FR-UC08-02`, `BREQ-12` |
| `NT-REQ-04` | Worker phải tạo nội dung theo loại mốc; thông báo giao thất bại có thể kèm lý do hợp lệ mà không lộ dữ liệu riêng tư cho sai người nhận. | `FR-UC08-01`, `FR-UC08-02` |
| `NT-REQ-05` | Worker phải gửi qua giao diện provider tách biệt, hỗ trợ Mock Provider dùng cho MVP và kiểm thử lỗi; không mặc định đã có tích hợp email/webhook thực. | `FR-UC08-01`, `FR-UC08-03` |
| `NT-REQ-06` | Lỗi gửi thông báo, timeout hoặc Worker dừng không được rollback `shipments`, `shipment_events` và `outbox_messages` đã commit. | `FR-UC08-03`, `NFR12`, `NFR16` |
| `NT-REQ-07` | Cùng yêu cầu thông báo khi bị redelivery/replay phải được nhận diện bằng định danh ổn định và trạng thái xử lý bền vững; một kết quả gửi thành công đã xác nhận không bị gửi lại chỉ vì message lặp. | `FR-UC08-02`, `FR-UC08-06`, `BREQ-13` |
| `NT-REQ-08` | Worker phải thực hiện manual ACK sau khi kết quả đã được xử lý bền vững, hoặc sau khi chuyển giao an toàn sang cơ chế retry/DLQ; không ACK sớm rồi làm mất message. | `FR-UC08-03`–`FR-UC08-05`, Event Contract §6 |
| `NT-REQ-09` | Lỗi provider tạm thời phải được retry theo backoff có giới hạn, phân biệt với lỗi dữ liệu không thể khắc phục chỉ bằng gửi lại. | `FR-UC08-04`, `NFR16` |
| `NT-REQ-10` | Message hết giới hạn retry hoặc không xử lý được theo chính sách phải có luồng lỗi/DLQ bảo toàn định danh truy vết, không retry vô hạn. | `FR-UC08-05`, `NFR16` |
| `NT-REQ-11` | Worker phải xử lý an toàn message sai JSON, sai schema/version, thiếu đối tượng liên quan hoặc thiếu người nhận: không gửi sai người và không làm consumer ngừng vô hạn. | `FR-UC08-01`, `FR-UC08-02`, Event Contract §7 |
| `NT-REQ-12` | Khi có kết quả `lateRisk` hợp lệ từ UC07/ETA, hệ thống phải hỗ trợ thông báo nguy cơ giao trễ theo chính sách; không xem `LATE_RISK` là một `currentStatus` hoặc tự tạo business event chưa phê duyệt. | `FR-UC08-01`, `FR-UC07-03`–`FR-UC07-06` |
| `NT-REQ-13` | Với vận đơn đang vận chuyển và vị trí hợp lệ, điều kiện khoảng cách từ tài xế tới dropoff **< 1 km** phải hỗ trợ gửi cảnh báo một lần cho cùng mốc; các điểm GPS tiếp theo không gây gửi lặp. | `FR-UC08-07`, `AC-UC08-05` |
| `NT-REQ-14` | Hệ thống phải ghi log/truy vết đủ nhận diện event, shipment, lần retry, trạng thái gửi và DLQ, đồng thời không xuất token, secret, địa chỉ liên hệ hoặc dữ liệu vị trí nhạy cảm. | `FR-UC08-02`, `NFR26`, `NFR27` |
| `NT-REQ-15` | Cấu hình kết nối, provider, timeout và chính sách retry phải được quản lý phù hợp môi trường, hỗ trợ dừng/khởi động lại worker không làm mất các message chưa hoàn tất. | `FR-UC08-04`–`FR-UC08-06`, `NFR16` |

## 5. Quy tắc nghiệp vụ và giới hạn

1. Event nghiệp vụ chỉ có hiệu lực sau commit Core; lỗi provider không ảnh hưởng transaction nguồn.
2. Queue `logistics.notifications` nhận các event `shipment.#`, nhưng chỉ những mốc được liệt kê ở `NT-REQ-02` mới bắt buộc tạo thông báo theo chính sách hiện tại. Không tự bổ sung thông báo “vừa tạo vận đơn”.
3. Customer của vận đơn không đồng nghĩa người nhận hàng `recipient_name`/`recipient_phone`; không tự đổi đối tượng nhận thông báo.
4. `LATE_RISK` chỉ là cờ/ngữ nghĩa cảnh báo, không phải trạng thái vận đơn. Điều kiện kích hoạt độc lập cần được thống nhất trước khi triển khai.
5. “Trong bán kính dưới 1 km” sử dụng so sánh **nghiêm ngặt `< 1 km`**, không phải `<= 1 km`; chỉ xét điểm GPS đã qua xử lý/được phép và không gửi lặp cho các điểm tiếp theo của cùng mốc.
6. RabbitMQ giao nhận theo **at-least-once**. Chống trùng tác động gửi là trách nhiệm consumer; không tuyên bố exactly-once giao nhận. Với provider không hỗ trợ idempotency, timeout sau khi provider đã gửi có thể gây kết quả không chắc chắn; cơ chế đối soát phải được thiết kế riêng.
7. `outbox_messages.status='FAILED'` là trạng thái Publisher, **không phải** DLQ của Notification Worker. Cũng không tái sử dụng queue retry của GPS Worker.
8. Không tự tạo queue/routing cho late-risk, near-destination hoặc trường mới trong Database/OpenAPI khi chưa có quyết định contract.

## 6. Luồng xử lý chính và ngoại lệ

1. Core commit thay đổi vận đơn, `shipment_events`, `outbox_messages`; Outbox Publisher phát event tới RabbitMQ.
2. RabbitMQ định tuyến event tới `logistics.notifications`. Worker kiểm tra envelope và chính sách mốc cần gửi.
3. Với mốc cần thông báo, Worker xác định Customer, xây dựng nội dung và kiểm tra trạng thái chống gửi trùng bền vững.
4. Worker gửi bằng provider được cấu hình, ghi nhận kết quả, ACK sau khi xử lý bền vững.
5. Với lỗi tạm thời, Worker chuyển message vào cơ chế retry có giới hạn; khi vượt giới hạn hoặc bị từ chối vĩnh viễn, chuyển tới luồng lỗi/DLQ theo chính sách; không rollback Core.
6. Với late-risk và vị trí gần đích, bộ đánh giá điều kiện bên nguồn cung cấp trigger qua **hợp đồng tích hợp riêng đã được phê duyệt**, sau đó áp dụng cùng chính sách người nhận, chống lặp và provider.

| Ngoại lệ | Hành vi bắt buộc | Bất biến |
|---|---|---|
| `SHIPMENT_CREATED` không thuộc danh sách mốc gửi | Bỏ qua có chủ đích và ACK sau khi xử lý policy | Không tạo thông báo không được yêu cầu |
| Envelope sai / version không hỗ trợ | Không gọi provider; ghi nhận và xử lý bằng luồng lỗi có truy vết | Không tạo thông báo sai |
| Customer / địa chỉ liên hệ không hợp lệ | Không gửi tới người nhận dự đoán; lưu lỗi theo chính sách | Không lộ thông tin |
| Provider timeout / HTTP 5xx | Retry có giới hạn, bảo toàn định danh | Không rollback vận đơn |
| Provider báo lỗi không thể khắc phục | Kết thúc theo chính sách lỗi/DLQ | Không retry vô hạn |
| Redelivery sau worker crash | Kiểm tra kết quả đã lưu, xử lý lại an toàn | Không gửi lại thành công đã xác nhận |
| GPS đến muộn / điểm liên tiếp dưới 1 km | Kiểm tra điều kiện hợp lệ và mốc đã thông báo | Không gửi lặp / không dùng GPS lỗi |

## 7. Acceptance Criteria

| Mã | Given | When | Then | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `NT-AC-01` | Event `DRIVER_ASSIGNED` v1 hợp lệ | Worker nhận từ queue | Đúng Customer nhận một thông báo phân công theo chính sách | `NT-REQ-01`, `NT-REQ-02` | `TC-UC08-01` |
| `NT-AC-02` | Event status đổi sang `PICKED_UP`, `DELIVERED` hoặc `FAILED_DELIVERY` | Worker xử lý từng event | Đúng template/mốc được chọn; reason của giao thất bại chỉ hiển thị trong phạm vi hợp lệ | `NT-REQ-02`, `NT-REQ-04` | `TC-UC08-01`, `TC-E2E-02` |
| `NT-AC-03` | Queue nhận `SHIPMENT_CREATED` hoặc mốc không thuộc chính sách | Worker áp policy | Không gọi provider chỉ vì đã nhận message | `NT-REQ-02` | Test policy bổ sung |
| `NT-AC-04` | Shipment có `customer_id` của C1 | Worker xác định người nhận | Gửi cho C1, không gửi tới Driver/Dispatcher hoặc số người nhận hàng mặc định | `NT-REQ-03` | `TC-UC08-01` |
| `NT-AC-05` | Không tìm thấy Customer/kênh gửi hợp lệ | Worker xử lý yêu cầu | Không gửi nhầm; ghi nhận lỗi và xử lý theo chính sách | `NT-REQ-03`, `NT-REQ-11` | Test dữ liệu lỗi bổ sung |
| `NT-AC-06` | Mock Provider được cấu hình | Worker gửi thông báo | Mock nhận payload có mốc, shipmentId/eventId và chỉ một lượt gửi thành công | `NT-REQ-04`, `NT-REQ-05` | `TC-UC08-01` |
| `NT-AC-07` | Shipment đã commit; Mock Provider trả lỗi 503 | Worker thử gửi | Trạng thái/version/history/outbox của shipment không bị rollback | `NT-REQ-06` | `TC-UC08-02`, `TC-FT-03` |
| `NT-AC-08` | Event đã được ghi nhận gửi thành công | RabbitMQ redeliver cùng định danh | Provider không bị gọi lại cho cùng thông báo thành công | `NT-REQ-07` | `TC-UC08-05` |
| `NT-AC-09` | Worker dừng trước ACK ở một message chưa xử lý xong | Worker khởi động lại | Message được xử lý an toàn; trạng thái chống trùng tồn tại qua restart | `NT-REQ-07`, `NT-REQ-08`, `NT-REQ-15` | Test restart bổ sung |
| `NT-AC-10` | Provider tạm lỗi rồi phục hồi | Worker xử lý event | Có retry/backoff hữu hạn, sau đó gửi thành công và ACK đúng giai đoạn | `NT-REQ-08`, `NT-REQ-09` | `TC-UC08-03` |
| `NT-AC-11` | Provider liên tục lỗi tới giới hạn retry | Worker xử lý event | Message đến luồng lỗi/DLQ với eventId/shipmentId, không retry vô hạn | `NT-REQ-09`, `NT-REQ-10` | `TC-UC08-04` |
| `NT-AC-12` | Event sai schema/version hoặc dữ liệu thiếu | Worker tiêu thụ | Không gửi provider, không làm consumer treo vô hạn; lỗi có thể truy vết | `NT-REQ-01`, `NT-REQ-11` | Test validation bổ sung |
| `NT-AC-13` | UC07 đánh giá `lateRisk=true` hợp lệ qua giao diện được thống nhất | Trigger thông báo được đưa vào worker | Customer được thông báo nguy cơ trễ mà không đổi `currentStatus` | `NT-REQ-12` | Test late-risk bổ sung |
| `NT-AC-14` | Vận đơn terminal hoặc không có `promisedDeliveryAt` | Đánh giá late-risk | Không tạo thông báo nguy cơ trễ từ dữ liệu không đủ điều kiện | `NT-REQ-12` | Test late-risk bổ sung |
| `NT-AC-15` | GPS hợp lệ lần lượt cách dropoff 1,2 km, 0,8 km và 0,7 km | Điều kiện gần đích được đánh giá | Không gửi ở 1,2 km; một thông báo tại 0,8 km; không gửi lặp ở 0,7 km | `NT-REQ-13` | `TC-UC08-06` |
| `NT-AC-16` | Event thành công, retry và DLQ đều xuất hiện | Hệ thống ghi log/truy vết | Có định danh và trạng thái xử lý, không có token/secret/PII trong log | `NT-REQ-14` | Test logging bổ sung |
| `NT-AC-17` | Cấu hình provider hoặc broker lỗi và worker được restart | Worker khởi động/chạy lại | Lỗi có thể quan sát, không mất message chưa ACK, không rò rỉ cấu hình bí mật | `NT-REQ-15` | `TC-FT-03`, test restart bổ sung |
| `NT-AC-18` | Provider timeout nhưng không xác định chắc gửi thành công hay chưa | Worker phục hồi và quyết định retry | Không tuyên bố exactly-once; cơ chế đối soát/idempotency xử lý trạng thái không chắc chắn theo chính sách được chốt | `NT-REQ-07`, `NT-REQ-09` | Test timeout bổ sung |

## 8. Yêu cầu phi chức năng và liên kết

- `NFR12`: Outbox và nghiệp vụ có transaction nguyên tử; gửi thông báo xảy ra độc lập sau commit.
- `NFR16`: Retry có giới hạn, DLQ và không làm thất bại giao dịch vận đơn.
- `NFR26`, `NFR27`: quan sát backlog, lỗi xử lý và truy vết mà không làm lộ dữ liệu nhạy cảm.
- Kiểm chứng nghiệp vụ theo `TC-UC08-01` đến `TC-UC08-06`, `TC-FT-03`, `TC-E2E-02`. Các test được nêu trong Test Cases là **kịch bản nghiệm thu**, không đồng nghĩa đã có file automated test hoặc kết quả PASS.

## D2.5b.4h.5 · F05

`NT-AC-INBOX` (`FR-UC08-01`–`FR-UC08-05`, `FR-UC08-07`). Customer đang hoạt động thấy mốc lấy hàng, bắt đầu vận chuyển, gần điểm giao và giao thành công của vận đơn mình sở hữu, kể cả khi provider lỗi. Mốc gần điểm giao đã commit vẫn hiển thị khi Worker nhận muộn sau lúc giao hàng. Customer xem tổng chưa đọc, 20 mục gần đây, mở vận đơn liên quan và đánh dấu từng mục hoặc toàn bộ đã đọc.

Migration `006` tạo inbox rỗng và không nạp lại sự kiện lịch sử đã xử lý. Worker ghi các sự kiện hợp lệ được xử lý sau khi nâng cấp, kể cả sự kiện nghiệp vụ sinh ra khi seed demo. Nghiệm thu demo đo phần tăng so với số chưa đọc ban đầu hoặc dùng nút đánh dấu tất cả đã đọc trước khi tạo sự kiện kiểm thử mới.
