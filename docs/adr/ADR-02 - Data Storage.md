# ADR-02 – Dual Storage: PostgreSQL/PostGIS + Redis Geo

> **Trạng thái quyết định:** Accepted
> **Phạm vi:** Lưu trữ dữ liệu giao dịch, dữ liệu vị trí và lịch sử của Logistics & Delivery Platform
> **Quyết định:** Sử dụng **PostgreSQL/PostGIS làm nguồn dữ liệu nghiệp vụ chuẩn**, kết hợp **Redis Geo làm kho dữ liệu nóng (hot state)** cho vị trí và truy vấn gần thời gian thực.

**Tài liệu liên quan:** [ADR-01 – Hybrid Architecture](<ADR-01 - Hybrid Architecture.md>) · [ADR-03 – RabbitMQ](<ADR-03 - RabbitMQ.md>) · [Container Architecture](<../architecture/Container Architecture.md>) · [Workload & NFR](<../requirements/Workload & NFR.md>) · [Database ERD](../database/erd.md) · [Database Schema](../database/schema.dbml) · [Event Contract](../api/event-contract.md).

## 1. Context – Bối cảnh

Hệ thống Logistics & Delivery Platform xử lý hai nhóm dữ liệu với yêu cầu khác biệt:

| Nhóm dữ liệu | Ví dụ | Yêu cầu chính |
|---|---|---|
| **Giao dịch và lịch sử (durable state)** | Vận đơn, người dùng, tài xế, trạng thái, phân công, sự kiện nghiệp vụ, lịch sử GPS, Outbox | Nhất quán, lưu bền vững, có ràng buộc và khả năng truy vấn/audit |
| **Dữ liệu nóng (hot state)** | Vị trí mới nhất của tài xế, các tài xế đang hoạt động, dữ liệu theo dõi trực tiếp | Đọc/ghi thường xuyên, phản hồi nhanh, truy vấn vị trí theo bán kính |

Luồng GPS được thiết kế để tiếp nhận nhiều sự kiện liên tục và có thể tăng tải đột biến; trong khi luồng cập nhật trạng thái vận đơn cần transaction ACID. Nếu mọi thao tác theo dõi vị trí đều phụ thuộc trực tiếp vào cùng một đường truy vấn PostgreSQL, tải vị trí có thể cạnh tranh tài nguyên với nghiệp vụ chính.

## 2. Decision – Quyết định lưu trữ

Chọn mô hình **Dual Storage (Hot/Cold Path)**:

- **PostgreSQL + PostGIS:** Nguồn dữ liệu chuẩn (*system of record*) cho nghiệp vụ và lịch sử bền vững.
- **Redis + Redis Geo:** Lớp dữ liệu nóng phục vụ vị trí hiện tại, truy vấn geospatial nhanh và các thông tin tracking có thể tái tạo theo chính sách lưu trữ.

Phân tách ở đây là **phân tách trách nhiệm dữ liệu**, không có nghĩa Redis và PostgreSQL là hai nguồn dữ liệu chuẩn ngang nhau.

### 2.1. PostgreSQL/PostGIS – System of Record

PostgreSQL chịu trách nhiệm bảo đảm giao dịch và các ràng buộc dữ liệu, bao gồm:

| Bảng | Vai trò |
|---|---|
| `users` | Tài khoản và vai trò người dùng |
| `drivers` | Hồ sơ tài xế, trạng thái khả dụng và liên kết với tài khoản |
| `shipments` | Vận đơn, quan hệ phân công, tọa độ điểm lấy/giao và trạng thái hiện tại |
| `shipment_events` | Lịch sử sự kiện nghiệp vụ của vận đơn (append-only theo thiết kế) |
| `driver_location_history` | Lịch sử vị trí GPS, phục vụ truy vết hành trình |
| `outbox_messages` | Sự kiện nghiệp vụ cần phát đến RabbitMQ theo Transactional Outbox |

### 2.2. Redis Geo – Hot State & Geospatial Cache

Redis phục vụ những dữ liệu cần truy cập nhanh hoặc cập nhật thường xuyên:

- **Redis GEO:** Vị trí mới nhất và truy vấn tài xế xung quanh điểm lấy hàng (ví dụ `GEOSEARCH`).
- **Redis Hash/String:** Dữ liệu tracking nóng hoặc thông tin phục vụ đọc nhanh nếu cần trong thiết kế.
- **Khóa có TTL:** Hỗ trợ một số cơ chế deduplication/idempotency tạm thời; không thay thế ràng buộc bền vững ở PostgreSQL.

Redis **không phải nguồn dữ liệu chuẩn** của trạng thái nghiệp vụ vận đơn. Khi có khác biệt, dữ liệu trạng thái chuẩn được xác định bởi PostgreSQL; cách cập nhật và tái tạo cache cần tuân theo chính sách nhất quán được mô tả dưới đây.

## 3. Data Ownership – Quyền sở hữu dữ liệu

| Dữ liệu | Nguồn chuẩn / nơi lưu chính | Cách sử dụng |
|---|---|---|
| Shipment, Customer và Driver | PostgreSQL | Nghiệp vụ, quan hệ và kiểm tra quyền |
| Driver Assignment | PostgreSQL | Kiểm tra trạng thái, bảo vệ tính nhất quán khi phân công |
| Shipment Status | PostgreSQL | Kiểm soát State Machine, transaction và phiên bản |
| Shipment Event History | PostgreSQL | Lịch sử/audit, không ghi đè sự kiện đã lưu |
| GPS History | PostgreSQL/PostGIS | Dữ liệu lịch sử bền vững để dựng lại hành trình |
| Latest Driver Location | Redis Geo, đối chiếu với lịch sử bền vững | Hiển thị vị trí mới nhất và tìm kiếm không gian |
| Live Tracking Cache | Redis | Phục vụ dữ liệu nóng, có chiến lược hết hạn/tái tạo |
| Outbox Messages | PostgreSQL | Bảo đảm phát sự kiện sau transaction nghiệp vụ |

### 3.1. Nguyên tắc đồng bộ và khôi phục

1. **Bảo toàn dữ liệu nghiệp vụ:** Các cập nhật vận đơn và lịch sử nghiệp vụ được commit ở PostgreSQL trước khi xem là hoàn thành.
2. **Bảo vệ vị trí mới nhất:** GPS đến muộn hoặc gửi bù không được ghi đè vị trí mới hơn trong Redis; consumer cần kiểm tra tính hợp lệ và thứ tự sự kiện.
3. **Lưu lịch sử:** GPS hợp lệ có thể được lưu lịch sử dù không còn là vị trí mới nhất, nhưng phải đáp ứng chính sách chống trùng.
4. **Consumer ACK an toàn:** Khi một message yêu cầu cập nhật nhiều nơi lưu trữ, chỉ ACK sau khi các thao tác lưu trữ **bắt buộc theo hợp đồng xử lý** đã hoàn tất. Nếu xử lý lỗi giữa chừng, việc nhận lại message phải an toàn.
5. **Redis mất dữ liệu:** Cache/vị trí nóng được khôi phục từ dữ liệu bền vững phù hợp **nếu lịch sử cần thiết đã được lưu đầy đủ**; không mặc định Redis có thể tái tạo mọi dữ liệu trong mọi tình huống.
6. **Chống trùng bền vững:** Khóa Redis với TTL chỉ hỗ trợ tối ưu; các cơ chế idempotency quan trọng vẫn cần ràng buộc hoặc trạng thái bền vững tương ứng.

**Lưu ý đối với schema GPS:** Thiết kế dữ liệu sử dụng bảng `driver_location_history` phân vùng theo `recorded_at` và ràng buộc `UNIQUE(gps_event_id, recorded_at)`. Tổ hợp này **không tự bảo đảm** `gps_event_id` duy nhất toàn cục nếu `recorded_at` khác nhau; cơ chế deduplication ở tầng xử lý cần tính đến giới hạn đó.

## 4. Alternatives – Các phương án cân nhắc

| Phương án | Ưu điểm | Hạn chế đối với MVP |
|---|---|---|
| **Chỉ PostgreSQL/PostGIS** | Quản lý tập trung, nhất quán giao dịch và lịch sử | Tải cập nhật GPS và đọc vị trí hiện tại có thể cạnh tranh tài nguyên với transaction vận đơn |
| **Chỉ Redis** | Truy vấn vị trí hiện tại và dữ liệu nóng nhanh | Không phù hợp làm nguồn duy nhất cho toàn bộ giao dịch, quan hệ và lịch sử bền vững theo thiết kế này |
| **PostgreSQL/PostGIS + Redis Geo** | Tách trách nhiệm giữa dữ liệu bền vững và dữ liệu nóng; hỗ trợ cả transaction và geospatial realtime | Cần xử lý dữ liệu không đồng bộ, cache invalidation, recovery, giám sát TTL/dung lượng |

**Lựa chọn:** PostgreSQL/PostGIS + Redis Geo, vì cân bằng được yêu cầu **nhất quán nghiệp vụ** và **truy vấn vị trí nhanh** trong kiến trúc Hybrid.

## 5. Consequences – Hệ quả và đánh đổi

### 5.1. Lợi ích

- Bảo vệ đường xử lý giao dịch vận đơn bằng PostgreSQL transaction và các ràng buộc dữ liệu.
- Giảm nhu cầu truy vấn vị trí nóng trực tiếp từ PostgreSQL cho mỗi lần theo dõi.
- Hỗ trợ điều phối tài xế theo vị trí với Redis Geo; lưu lịch sử GPS bằng PostGIS phục vụ UC06.
- Hỗ trợ Transactional Outbox để phát các sự kiện nghiệp vụ tin cậy.
- Có thể mở rộng/điều chỉnh chính sách cache và xử lý GPS độc lập với nghiệp vụ Core.

### 5.2. Hạn chế và rủi ro

- Phải vận hành, cấu hình và giám sát **hai hệ thống lưu trữ**.
- Redis và PostgreSQL có thể **không nhất quán tức thời** trong một số luồng bất đồng bộ.
- Nếu cập nhật một nơi thành công còn nơi khác lỗi, worker cần retry/recovery an toàn để tránh mất lịch sử hoặc tái xử lý sai.
- Cần quy định TTL, thời gian lưu GPS, phân vùng dữ liệu, backup và quy trình tái tạo cache phù hợp với tài nguyên Cloud.
- Redis Geo là chỉ mục không gian cho vị trí hiện tại, không thay thế hệ quản trị dữ liệu không gian bền vững PostGIS.

## 6. Constraints – Nguyên tắc thiết kế bắt buộc

1. **PostgreSQL là nguồn dữ liệu chuẩn** cho shipments, assignment và lịch sử nghiệp vụ.
2. Trạng thái vận đơn phải được bảo vệ bằng transaction, ràng buộc và State Machine; Redis cache không được quyết định tính hợp lệ nghiệp vụ thay PostgreSQL.
3. Lịch sử trạng thái và các sự kiện nghiệp vụ được ghi theo hướng **append-only**; sự kiện cần publish phải dùng Transactional Outbox.
4. GPS đến sai thứ tự không được ghi đè vị trí mới nhất; các sự kiện gửi trùng phải được xử lý idempotent.
5. **Redis TTL/dedup không thay thế ràng buộc bền vững**; chú ý tính duy nhất và phân vùng của GPS history.
6. Tracking Worker chỉ ACK khi đã bảo đảm các thao tác lưu trữ bắt buộc theo hợp đồng xử lý.
7. Phải có chính sách **cache reconstruction, GPS retention và kiểm soát dung lượng**.
8. Các truy vấn trạng thái, thời gian và không gian địa lý cần index phù hợp; định nghĩa chi tiết nằm trong DBML/migration, không nhân bản tại ADR.

## 7. Validation – Cách kiểm chứng quyết định

| Nội dung cần kiểm chứng | Phương pháp kiểm chứng |
|---|---|
| Transaction nghiệp vụ nhất quán | Integration test CRUD/State Machine/Assignment với PostgreSQL; kiểm tra rollback và ràng buộc |
| Tìm tài xế theo vị trí | Kiểm thử Redis `GEOSEARCH` với dữ liệu và bán kính xác định |
| Tracking đọc vị trí mới nhất | Kiểm thử Core Tracking Read API và dữ liệu Redis; đo latency theo NFR |
| Dữ liệu GPS sai thứ tự | Gửi GPS cũ sau GPS mới; xác minh vị trí hiện tại không bị ghi đè |
| Lịch sử GPS được bảo toàn và không ghi trùng | Đối chiếu dữ liệu PostgreSQL/PostGIS sau replay/duplicate events |
| Phục hồi khi Worker lỗi | Dừng consumer trước ACK, khởi động lại và kiểm tra nhất quán Redis/PostgreSQL |
| Khôi phục cache Redis | Giả lập mất cache rồi kiểm tra khả năng tái tạo từ dữ liệu bền vững theo chính sách |
| Kiểm soát dung lượng lưu trữ | Theo dõi partition, index, TTL, retention và chi phí khi tăng dữ liệu |
