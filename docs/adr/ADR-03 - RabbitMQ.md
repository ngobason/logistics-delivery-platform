# ADR-03 – RabbitMQ as Message Broker

> **Trạng thái quyết định:** Accepted
> **Phạm vi:** Giao tiếp bất đồng bộ, phân phối sự kiện và xử lý lỗi trong Logistics & Delivery Platform
> **Quyết định:** Chọn **RabbitMQ** làm Message Broker chính cho kiến trúc **Hybrid Modular Monolith + Event-Driven Workers**.

**Tài liệu liên quan:** [ADR-01 – Hybrid Architecture](<ADR-01 - Hybrid Architecture.md>) · [ADR-02 – Data Storage](<ADR-02 - Data Storage.md>) · [ADR-04 – Cloud Deployment](<ADR-04 - Cloud Deployment.md>) · [Container Architecture](<../architecture/Container Architecture.md>) · [Workload & NFR](<../requirements/Workload & NFR.md>) · [Event Contract](../api/event-contract.md).

## 1. Context – Bối cảnh

Hệ thống có nhiều hoạt động bất đồng bộ với đặc điểm khác nhau:

| Nhóm sự kiện | Nguồn phát | Nhu cầu xử lý |
|---|---|---|
| **GPS location events** | Driver App / Simulator thông qua Location Ingestion API | Tiếp nhận nhiều sự kiện, chống trùng/đến muộn, cập nhật vị trí hiện tại và lưu lịch sử |
| **Shipment business events** | Core API thông qua Transactional Outbox | Gửi sự kiện sau khi giao dịch nghiệp vụ đã commit; không để mất sự kiện chỉ vì Broker tạm thời lỗi |
| **Tracking updates** | Luồng xử lý vị trí | Chuyển cập nhật mới tới thành phần cung cấp SSE cho người theo dõi |
| **Customer notifications** | Sự kiện nghiệp vụ hoặc sự kiện vị trí phù hợp | Xử lý gửi thông báo độc lập, thử lại khi nhà cung cấp không khả dụng |

## 2. Decision – Quyết định lựa chọn RabbitMQ

Chọn **RabbitMQ** làm Message Broker chính trong MVP vì hỗ trợ phù hợp với luồng công việc bất đồng bộ và độ phức tạp triển khai có thể kiểm soát.

Các cơ chế sử dụng trong thiết kế:

- **Exchange, routing key, queue và binding:** phân loại sự kiện, đưa bản tin tới đúng nhóm consumer.
- **Durable queues/exchanges và persistent messages:** tăng khả năng tồn tại của bản tin qua các lần khởi động lại Broker theo cấu hình lưu trữ.
- **Publisher Confirms:** cho producer biết Broker đã xác nhận publish, thay vì chỉ dựa vào thao tác gửi qua kết nối TCP.
- **Manual Acknowledgement (ACK):** consumer chỉ xác nhận bản tin sau khi hoàn tất xử lý bắt buộc.
- **Redelivery và idempotent processing:** hỗ trợ xử lý lại mà không tạo tác động nghiệp vụ trùng.
- **Retry có giới hạn và Dead-Letter Queue (DLQ):** xử lý các lỗi không thể hoàn tất ngay, đặc biệt ở luồng gửi thông báo.

### 2.1. Mô hình phân phối sự kiện

**Producer** gửi message đến **exchange** với **routing key**. Exchange sử dụng các **binding** để chuyển message đến một hoặc nhiều **queue**. Mỗi nhóm consumer có mục đích độc lập cần queue/binding phù hợp.

- Nhiều consumer cùng đọc **một queue** thường được phân chia các message để xử lý, **không** tự động nhận bản sao mỗi message.
- Nếu Tracking Worker, bộ phận SSE và Notification Worker đều cần một sự kiện, phải thiết kế **các queue/binding riêng phù hợp với từng chức năng**, thay vì cho tất cả đọc chung một queue.
- Routing key và tên queue là **hợp đồng giao tiếp kỹ thuật**: các giá trị cụ thể thuộc [Event Contract](../api/event-contract.md) hoặc contract của luồng liên quan, không được tự suy diễn từ tên nghiệp vụ.

### 2.2. Exchange và routing cho sự kiện vận đơn

Theo **Event Contract của Core**, các sự kiện nghiệp vụ sử dụng **topic exchange** `logistics.events` và định dạng JSON với envelope có các trường `eventId`, `eventType`, `schemaVersion`, `shipmentId`, `shipmentVersion`, `occurredAt`, `data`.

| Event type | Routing key | Ý nghĩa |
|---|---|---|
| `SHIPMENT_CREATED` | `shipment.created` | Tạo vận đơn thành công |
| `DRIVER_ASSIGNED` | `shipment.assigned` | Phân công tài xế thành công |
| `SHIPMENT_STATUS_CHANGED` | `shipment.status.changed` | Thay đổi trạng thái vận đơn hợp lệ |


### 2.3. Các hàng đợi theo mục đích

| Kênh logic | Producer → Consumer | Yêu cầu thiết kế |
|---|---|---|
| **GPS ingestion** | Ingestion API → Tracking Worker | Queue đủ bền vững, consumer chống trùng và bảo vệ thứ tự vị trí |
| **Shipment events / notifications** | Outbox Publisher → Notification Worker | Routing sự kiện nghiệp vụ; queue `logistics.notifications` nhận những bản tin phù hợp binding |
| **Tracking updates** | Tracking Worker → bộ phận cung cấp SSE | Kênh riêng để cập nhật người xem; không cạnh tranh tiêu thụ với GPS Worker |
| **Notification retry / DLQ** | Notification Worker → retry và dead-letter handling | Thử lại có giới hạn; giữ bản tin không xử lý được để kiểm tra hoặc xử lý lại có kiểm soát |


## 3. Alternatives – Phương án thay thế

| Phương án | Ưu điểm | Hạn chế đối với MVP |
|---|---|---|
| **Kafka / Redpanda** | Event streaming, retention và replay theo offset; partitioning hỗ trợ xử lý khối lượng lớn | Đòi hỏi mô hình consumer, vận hành và chiến lược lưu trữ phức tạp hơn cho phạm vi demo hiện tại |
| **AWS SQS + SNS** | Dịch vụ Managed, giảm công việc vận hành Broker, có khả năng tích hợp với hạ tầng AWS | Tăng phụ thuộc dịch vụ Cloud, chính sách routing/retry và chi phí cần phân tích riêng; trải nghiệm kiểm thử local khác với môi trường AWS |
| **RabbitMQ** | Hỗ trợ queue, routing, ACK, redelivery và DLQ; dễ thử nghiệm trên Docker Compose | Không có cơ chế replay lịch sử dài hạn theo log/offset mặc định như Kafka; cần quản lý queue backlog và độ bền của Broker |

**Lựa chọn:** RabbitMQ vì phù hợp với **tác vụ bất đồng bộ và kịch bản xử lý lỗi của MVP**.

## 4. Consequences – Hệ quả và đánh đổi

### 4.1. Lợi ích

- Tách luồng GPS khỏi xử lý giao dịch nghiệp vụ cần nhất quán mạnh.
- Hấp thụ đột biến trong khoảng thời gian hữu hạn khi producer tạo sự kiện nhanh hơn consumer xử lý.
- Tách xử lý thông báo khỏi transaction Core; provider lỗi không làm thao tác nghiệp vụ đã commit bị rollback.
- Cho phép triển khai nhiều consumer của **cùng nhóm công việc** để chia sẻ tải, đồng thời dùng queue riêng cho các nhóm chức năng khác nhau.
- Hỗ trợ kiểm chứng consumer crash/restart, xử lý lại bản tin và các chính sách retry/DLQ.

### 4.2. Chi phí và giới hạn

- Phải vận hành thêm Broker, giám sát queue depth, consumer count, lỗi publish và dung lượng lưu trữ.
- **Publisher Confirm không bảo đảm consumer đã xử lý thành công**; consumer ACK cũng không thay thế việc lưu dữ liệu lịch sử bền vững.
- Khi publisher bị ngắt kết nối vào thời điểm chưa nhận được confirm, cùng một event có thể được publish lại; vì vậy cần xử lý idempotent.
- RabbitMQ có thể giao lại message chưa ACK. Mức bảo đảm thiết kế là **at-least-once** cho các luồng có cơ chế publish/consume đáng tin cậy, không tự cam kết exactly-once.
- Message đã ACK thường không còn trong queue; lịch sử nghiệp vụ và GPS quan trọng phải được lưu trong PostgreSQL/PostGIS.
- Backlog tăng kéo dài có thể làm cạn RAM/disk; cấu hình durable và persistent **không tự tạo High Availability**. Một Broker đơn lẻ có thể là điểm lỗi hạ tầng.

## 5. Reliability Design – Thiết kế độ tin cậy

### 5.1. Producer và Publisher Confirm

1. Producer gửi message tới exchange và routing được cấu hình đúng; các message quan trọng sử dụng cơ chế bền vững theo yêu cầu của luồng.
2. Khi API GPS trả `202 Accepted` với ý nghĩa Broker đã tiếp nhận bền vững, việc xác nhận chỉ được thực hiện **sau khi có bằng chứng publish thành công theo hợp đồng**, không chỉ sau lời gọi gửi dữ liệu.
3. **Publisher Confirm xác nhận ở phía Broker, không tự xác nhận message đã được định tuyến vào queue mong muốn.** Producer cần xem xét cơ chế phát hiện message không có route (ví dụ `mandatory`/returned message) và xác minh topology/binding phù hợp.
4. Producer phải xử lý timeout, mất kết nối và khả năng phải publish lại, có cơ chế định danh sự kiện ổn định khi retry.

### 5.2. Shipment events và Transactional Outbox

- Core API ghi thay đổi vận đơn, `shipment_events` và `outbox_messages` **trong cùng PostgreSQL transaction**.
- Sau commit, **Outbox Publisher** đọc message đến hạn, publish sang `logistics.events`, chờ Publisher Confirm rồi cập nhật trạng thái bản ghi Outbox.
- Nếu RabbitMQ tạm thời lỗi, bản ghi Outbox vẫn là căn cứ để thử publish lại; nghiệp vụ chính không phụ thuộc đồng bộ vào Notification Provider.
- **Nếu Broker đã nhận message nhưng việc cập nhật Outbox thất bại**, publisher có thể phát lại cùng event. Consumer vì vậy phải chống trùng theo `eventId`.
- Retry **Outbox → RabbitMQ** là cơ chế khác với retry **Notification Worker → Provider**.

### 5.3. Consumer ACK, redelivery và idempotency

- Consumer sử dụng **Manual ACK**. Chỉ ACK sau khi các thao tác bắt buộc theo hợp đồng xử lý đã hoàn tất.
- Nếu consumer bị dừng trước ACK hoặc mất kết nối, message chưa ACK có thể được RabbitMQ giao lại cho một consumer hoạt động.
- Consumer phải có cách phát hiện sự kiện đã xử lý (`eventId` hoặc khóa idempotency phù hợp), tránh ghi lịch sử hoặc gửi tác động bên ngoài hai lần.
- Dữ liệu vị trí GPS còn cần `recorded_at`, `session_id` và `sequence_number` để xử lý **out-of-order**: GPS gửi bù có thể được lưu vào lịch sử nhưng không làm ghi đè vị trí mới nhất.
- Với sự kiện vận đơn, `shipmentVersion` giúp phát hiện thứ tự logic, nhưng consumer **không được giả định RabbitMQ luôn giao sự kiện đúng thứ tự** trong mọi cấu hình và tình huống redelivery.


### 5.4. Retry, backoff và DLQ

- Phân loại lỗi tạm thời (timeout, provider trả 5xx) với lỗi không thể xử lý hoặc dữ liệu không hợp lệ.
- **Notification Worker** thử lại theo chính sách có giới hạn, có thể áp dụng exponential backoff/jitter; tránh vòng `nack(requeue=true)` liên tục không có trì hoãn.
- Khi vượt giới hạn hoặc gặp lỗi đã xác định là không thể xử lý, chuyển bản tin đến **Dead-Letter Queue** hoặc cơ chế lưu lỗi tương ứng để theo dõi và can thiệp.
- Một message tại DLQ **không tự động đồng nghĩa đã được xử lý thành công**. Việc replay cần quy tắc, ghi nhận và chống gửi trùng phù hợp.

## 6. Constraints – Nguyên tắc cần tuân thủ

1. RabbitMQ làm **Broker giao tiếp bất đồng bộ**; PostgreSQL/PostGIS giữ dữ liệu nghiệp vụ và lịch sử chuẩn.
2. Các nhóm consumer có mục đích độc lập phải có **queue/binding thích hợp**; không dùng một queue chung như một cơ chế broadcast.
3. Hệ thống cần cấu hình **durability, persistent messages và publisher confirms** phù hợp với yêu cầu độ tin cậy, đồng thời xử lý lỗi không định tuyến được.
4. **Sự kiện nghiệp vụ vận đơn** đi qua Transactional Outbox; không phụ thuộc vào việc gọi trực tiếp RabbitMQ sau commit rồi coi như đã bảo đảm không mất sự kiện.
5. Consumer phải **ACK sau xử lý bắt buộc** và có khả năng xử lý lại an toàn khi nhận message trùng.
6. **GPS đến muộn** không được làm vị trí hiện tại trở nên cũ hơn; lưu lịch sử phải tuân thủ chính sách deduplication.
7. Retry thông báo phải **có giới hạn, có trì hoãn và có đường xử lý lỗi cuối cùng**; lỗi Provider không ảnh hưởng giao dịch vận đơn đã commit.
8. Không giả định Broker bảo đảm **exactly-once** hoặc có lịch sử replay vô hạn sau ACK.
9. Các tên exchange, queue và routing key phải thống nhất với **Event Contract và cấu hình triển khai**; thay đổi không tương thích cần được quản lý rõ ràng.
10. Cần giám sát **queue depth, unacknowledged messages, consumer availability, publish failures và DLQ** để phát hiện nghẽn, lỗi và nguy cơ cạn tài nguyên.

## 7. Validation – Phương pháp kiểm chứng

| Nội dung cần chứng minh | Phương pháp kiểm chứng |
|---|---|
| Routing theo chức năng | Publish từng event với routing key tương ứng; kiểm tra các queue/binding đích nhận đúng |
| Outbox bảo vệ sự kiện khi Broker lỗi | Commit nghiệp vụ khi RabbitMQ tạm dừng; khôi phục Broker và đối chiếu Outbox, sự kiện được publish |
| Publisher/consumer xử lý lặp an toàn | Gửi lại cùng `eventId`, kiểm tra không tạo tác động nghiệp vụ hoặc thông báo trùng |
| Consumer crash/recovery | Dừng worker trước ACK; khởi động lại và đối chiếu redelivery với dữ liệu đã lưu |
| GPS cũ không ghi đè GPS mới | Gửi sự kiện sai thứ tự hoặc batch offline; đối chiếu Redis latest và lịch sử PostgreSQL/PostGIS |
| Notification Provider bị lỗi | Mock provider trả lỗi/timeout; kiểm tra retry có giới hạn, DLQ và nghiệp vụ chính vẫn hoàn thành |
| Broker hoạt động dưới tải mục tiêu | Driver Simulator/k6 kiểm thử baseline 100 events/s và burst mục tiêu 1.000 events/s; đo throughput, latency, backlog |
| Khả năng phục hồi và giới hạn lưu trữ | Restart Broker/Worker, quan sát message ready/unacknowledged, disk/RAM và thời gian khôi phục |