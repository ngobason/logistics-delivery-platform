# ADR-01 – Hybrid Modular Monolith + Event-Driven Workers

> **Trạng thái quyết định:** Accepted
> **Phạm vi:** Kiến trúc ứng dụng của Logistics & Delivery Platform (Production-oriented MVP)
> **Quyết định:** Sử dụng **Modular Monolith Core kết hợp các thành phần xử lý bất đồng bộ theo sự kiện**.

**Tài liệu liên quan:** [Container Architecture](<../architecture/Container Architecture.md>) · [System Context](<../architecture/System Context.md>) · [Functional Requirements](<../requirements/Functional Requirements.md>) · [Workload & NFR](<../requirements/Workload & NFR.md>) · [ADR-02 – Data Storage](<ADR-02 - Data Storage.md>) · [ADR-03 – RabbitMQ](<ADR-03 - RabbitMQ.md>) · [Event Contract](../api/event-contract.md).

## 1. Context – Bối cảnh

Hệ thống Logistics & Delivery Platform phải phục vụ các nghiệp vụ có đặc trưng tải và yêu cầu tính nhất quán khác nhau:

| Nhóm xử lý | Đặc trưng | Mức tải giả định trong MVP |
|---|---|---|
| **Shipment Transactions** | Tạo vận đơn, phân công tài xế, cập nhật trạng thái; yêu cầu giao dịch ACID và State Machine hợp lệ | 20–50 requests/s |
| **GPS Ingestion** | Tọa độ gửi liên tục, có thể tăng đột biến hoặc gửi bù sau khi mất mạng | Trung bình 100 events/s, burst mục tiêu 1.000 events/s |
| **Shipment Tracking** | Nhiều lượt đọc trạng thái/vị trí; cần dữ liệu mới và phản hồi nhanh | 300–800 requests/s |


Các thách thức kiến trúc chính:

- **Nhất quán nghiệp vụ:** Không để phân công tài xế hoặc thay đổi trạng thái vận đơn sai quy tắc khi có nhiều request đồng thời.
- **Cách ly tải GPS:** Không để luồng vị trí tần suất cao cạnh tranh trực tiếp với transaction quản lý vận đơn.
- **Xử lý bất đồng bộ đáng tin cậy:** Chịu được sự kiện trùng, đến sai thứ tự, consumer bị dừng và nhà cung cấp thông báo tạm thời không khả dụng.
- **Độ phức tạp hợp lý:** Phạm vi MVP cần đủ khả năng giải thích, kiểm thử, triển khai và mở rộng, không tạo quá nhiều dịch vụ nghiệp vụ độc lập.

## 2. Decision – Quyết định kiến trúc

Chọn **Hybrid Architecture: Modular Monolith Core + Event-Driven Workers**.

### 2.1. Modular Monolith Core

Tập trung những nghiệp vụ cần tính nhất quán mạnh trong **Core Shipment & Dispatch API**. Các ranh giới module logic gồm:

- **Shipment Management:** Tạo, quản lý và truy vấn vận đơn.
- **Driver & Dispatch Management:** Phân công tài xế, kiểm tra điều kiện và quan hệ phân công.
- **Shipment State Machine:** Kiểm soát chuyển trạng thái và quyền thực hiện thao tác.
- **Delivery History & Exception Handling:** Lưu/truy vấn lịch sử nghiệp vụ, xử lý giao thất bại và nguy cơ trễ.
- **Tracking Read API & SSE:** Cung cấp trạng thái và vị trí được phép xem, đẩy cập nhật một chiều tới frontend.

Các module được phân tách theo **trách nhiệm nghiệp vụ**, nhưng nằm trong cùng ranh giới ứng dụng Core; **Shipment và Dispatch không được tách thành hai microservice độc lập trong MVP**.

Những thay đổi nghiệp vụ liên quan sử dụng **PostgreSQL transaction** để duy trì tính nhất quán. PostgreSQL là nguồn dữ liệu chuẩn cho trạng thái vận đơn và lịch sử sự kiện.

### 2.2. Luồng sự kiện và các thành phần bất đồng bộ

Những tác vụ có đặc điểm tải hoặc xử lý lỗi khác luồng giao dịch được tách thành các trách nhiệm xử lý riêng:

| Thành phần | Trách nhiệm kiến trúc |
|---|---|
| **Location Ingestion API** | Tiếp nhận, xác thực và kiểm tra dữ liệu GPS (kể cả batch sync); đưa sự kiện hợp lệ vào RabbitMQ theo cơ chế publish đáng tin cậy |
| **Tracking Worker** | Tiêu thụ GPS event; chống trùng và out-of-order; lưu lịch sử vào PostgreSQL/PostGIS, cập nhật vị trí hiện tại trong Redis Geo và phát cập nhật tracking |
| **Outbox Publisher** | Đọc sự kiện nghiệp vụ đã ghi trong `outbox_messages`, publish sang RabbitMQ và đánh dấu kết quả sau publisher confirm |
| **Notification Worker** | Tiêu thụ sự kiện liên quan tới khách hàng, gửi qua Notification Provider; xử lý idempotency, retry có giới hạn và DLQ |
| **RabbitMQ** | Message broker trung gian, lưu đệm và phân phối sự kiện qua exchange, queue và routing key |

**Transactional Outbox** là một phần bắt buộc của ranh giới giao dịch Core: `shipments`, `shipment_events` và `outbox_messages` được ghi trong **cùng database transaction**; sau commit, Outbox Publisher mới phát sự kiện. Điều này tránh trường hợp transaction nghiệp vụ đã commit nhưng sự kiện bị mất chỉ vì Broker tạm thời không khả dụng.

## 3. Constraints – Nguyên tắc bắt buộc khi thiết kế và triển khai

1. **Giữ ranh giới giao dịch:** Shipment và Dispatch thuộc Core; các thay đổi trạng thái phải tuân thủ State Machine và được bảo vệ bằng transaction/ràng buộc dữ liệu.
2. **Không xử lý GPS nặng trong request nghiệp vụ Core:** GPS đi qua luồng ingestion/worker; dữ liệu hiện tại và lịch sử sử dụng chiến lược lưu trữ phù hợp.
3. **Chỉ xác nhận tiếp nhận GPS sau khi đáp ứng yêu cầu độ bền:** Nếu hợp đồng API yêu cầu `202 Accepted` sau broker confirm, phải kiểm tra xác nhận từ RabbitMQ trước khi trả thành công.
4. **Transactional Outbox cho sự kiện nghiệp vụ:** Không publish trực tiếp như một bước duy nhất sau commit rồi coi như đã bảo đảm không mất sự kiện.
5. **Manual ACK và idempotency ở consumer:** Không ACK khi xử lý bắt buộc chưa hoàn tất; bản tin được giao lại không được gây tác động nghiệp vụ trùng lặp.
6. **Bảo vệ thứ tự vị trí:** GPS gửi bù/đến muộn không được ghi đè vị trí mới nhất bằng dữ liệu cũ; lịch sử GPS được lưu theo chính sách deduplication.
7. **Thông báo độc lập với giao dịch chính:** Notification Provider lỗi không được rollback transaction vận đơn đã commit; retry phải có giới hạn và có chiến lược DLQ.
8. **Phân biệt hai loại retry:** Retry khi **publish Outbox → Broker** khác với retry khi **Notification Worker → Provider**.
9. **Duy trì ranh giới module:** Core không được trở thành tập hợp các module phụ thuộc vòng hoặc thực hiện trực tiếp mọi tác vụ xử lý sự kiện.

## 4. Validation – Cách kiểm chứng quyết định

| Nội dung cần chứng minh | Phương pháp kiểm chứng |
|---|---|
| Nghiệp vụ nhất quán | Kiểm thử UC01–UC03, State Machine, quyền cập nhật và xử lý request đồng thời |
| GPS không chặn transaction Core | Kiểm tra đường đi GPS qua Ingestion API → RabbitMQ → Tracking Worker; thử tải GPS cùng thao tác vận đơn |
| Sự kiện nghiệp vụ không mất khi Broker tạm ngừng | Tạo thay đổi trạng thái, dừng RabbitMQ, đối chiếu Outbox rồi khôi phục Broker và xác minh publish |
| Không tạo xử lý trùng | Gửi lại cùng idempotency key / `eventId`, đối chiếu trạng thái và lịch sử |
| Worker có thể phục hồi | Dừng consumer trước ACK, khởi động lại và xác nhận redelivery, không mất hoặc ghi trùng dữ liệu |
| Vị trí GPS không bị ghi đè sai thứ tự | Gửi GPS cũ sau GPS mới, kiểm tra latest location và GPS history |
| Notification không làm lỗi giao dịch vận đơn | Mock Notification Provider trả lỗi/timeout, xác minh transaction Core vẫn thành công và retry/DLQ theo chính sách |
| Đáp ứng tải mục tiêu | Sử dụng k6/Driver Simulator, đo throughput, p95 và thời gian cập nhật theo [Workload & NFR](<../requirements/Workload & NFR.md>) |
