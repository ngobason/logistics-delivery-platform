# Workload Analysis & Non-Functional Requirements

> **Dự án:** Logistics & Delivery Platform
> **Phạm vi:** Production-oriented MVP
> **Tính chất:** Giả định tải và **mục tiêu cần kiểm chứng**, không phải báo cáo hiệu năng đã đạt.
> **Tài liệu liên quan:** [Functional Requirements](<Functional Requirements.md>) · [Container Architecture](<../architecture/Container Architecture.md>) · [ADR-01 – Hybrid Architecture](<../adr/ADR-01 - Hybrid Architecture.md>) · [ADR-02 – Data Storage](<../adr/ADR-02 - Data Storage.md>) · [ADR-03 – RabbitMQ](<../adr/ADR-03 - RabbitMQ.md>)

## 1. Mục đích và phạm vi

Tài liệu xác định đặc trưng tải và các yêu cầu phi chức năng (NFR) của hệ thống nhằm:

- Giải thích lựa chọn kiến trúc **Hybrid Modular Monolith Core + Event-Driven Workers**.
- Định hướng phân tách tải giao dịch, sự kiện GPS và truy vấn theo dõi.
- Đặt mục tiêu có thể đo lường cho hiệu năng, độ tin cậy, phục hồi và chi phí.
- Làm căn cứ xây dựng kịch bản kiểm thử tải, sự cố và nghiệm thu kỹ thuật.

## 2. Workload Analysis

### 2.1. GPS Ingestion – Write-heavy & Bursty

**Use Case:** UC04 – Submit Driver Location.

| Giả định | Giá trị |
|---|---:|
| Tài xế đồng thời ở mức tải cơ sở | 500 |
| Chu kỳ gửi GPS của mỗi tài xế | 5 giây/bản tin |
| Tốc độ sự kiện cơ sở | 100 events/s |
| Tải đột biến mục tiêu | 1.000 events/s (10 lần cơ sở) |

Công thức: `GPS events/s = số tài xế hoạt động / chu kỳ gửi GPS (giây)`; do đó `500 / 5 = 100 events/s`.

**Đặc điểm:** sự kiện GPS liên tục, có thể đến dồn dập khi thiết bị đồng bộ bù; có sự kiện trùng hoặc sai thứ tự; không nên để tải GPS cạnh tranh trực tiếp với transaction của vận đơn.

**Giải pháp kiến trúc được chọn:** Location Ingestion API xác thực/kiểm tra dữ liệu → RabbitMQ làm bộ đệm → Tracking Worker xử lý chống trùng và thứ tự → Redis Geo giữ vị trí hiện tại → PostgreSQL/PostGIS giữ lịch sử theo chính sách lưu trữ.

> Đây là **luồng thiết kế mục tiêu**. Mức độ hiện thực hóa được xác nhận theo source code và kết quả kiểm thử tích hợp của GPS/Tracking.

### 2.2. Shipment Transactions – Strong Consistency

**Use Cases:** UC01, UC02, UC03, UC07.
**Lưu lượng giả định:** 20–50 requests/second (RPS).

Các yêu cầu trọng tâm:

- Giao dịch vận đơn nhất quán theo **ACID**.
- Kiểm tra State Machine trước khi chuyển trạng thái.
- Chống gán tài xế hoặc cập nhật vận đơn sai khi các request xảy ra đồng thời.
- Ghi lịch sử thay đổi trạng thái và xử lý yêu cầu trùng lặp an toàn.

**Giải pháp:** Core Shipment/Dispatch API xử lý nghiệp vụ đồng bộ; PostgreSQL là nguồn trạng thái chuẩn; sử dụng transaction, ràng buộc dữ liệu, kiểm soát đồng thời và **Transactional Outbox** cho sự kiện được phát sau commit.

### 2.3. Shipment Tracking – Read-heavy

**Use Cases:** UC05, UC06.
**Lưu lượng đọc giả định:** 300–800 RPS.

Các yêu cầu trọng tâm:

- Đọc trạng thái vận đơn và vị trí mới nhất với độ trễ thấp.
- Hỗ trợ nhiều khách hàng theo dõi mà không dồn mọi truy vấn vào PostgreSQL.
- Phân biệt **tải REST Tracking Read API** với **số kết nối SSE đồng thời** khi đo kiểm.

**Giải pháp:** PostgreSQL lưu trạng thái/lịch sử chuẩn; Redis giữ dữ liệu nóng thích hợp; SSE gửi cập nhật tới trình duyệt. Quyền truy cập dữ liệu tracking vẫn phải được kiểm soát.

### 2.4. Tổng hợp workload

| Workload | Tải giả định | Yêu cầu trọng tâm | Thành phần chính |
|---|---|---|---|
| GPS Ingestion | 100 events/s; burst 1.000 events/s | Throughput, queue buffering, deduplication | Ingestion API, RabbitMQ, Tracking Worker |
| Shipment Transactions | 20–50 RPS | ACID, State Machine, idempotency | Core API, PostgreSQL |
| Tracking Read | 300–800 RPS | Độ trễ đọc, khả năng mở rộng đọc | Core/Tracking API, Redis, SSE |

## 3. Ước lượng dữ liệu GPS

Với giả định duy trì **100 events/s liên tục**:

| Khoảng thời gian | Số sự kiện ước lượng |
|---|---:|
| 1 phút | 6.000 |
| 1 giờ | 360.000 |
| 1 ngày (24 giờ) | 8.640.000 |
| 30 ngày | 259.200.000 |

Nếu mỗi sự kiện chiếm trung bình **200 byte dữ liệu thô**, dung lượng của 30 ngày vào khoảng **51,84 GB (đơn vị thập phân)**. Con số này **chưa gồm** metadata, chỉ mục, overhead của PostgreSQL, WAL, bản sao và backup; không dùng làm dự toán dung lượng triển khai thực tế.

**Giới hạn MVP:** Nhóm mô phỏng tài xế theo kịch bản test, không giả định duy trì 500 tài xế thực suốt 24/7. Cần chính sách retention/dọn dữ liệu GPS thử nghiệm và đo dung lượng, backlog, chi phí trước khi chọn cấu hình vận hành.

## 4. Non-Functional Requirements (NFR01–NFR11)

### 4.1. Hiệu năng và độ trễ

| Mã | Chỉ tiêu | Mục tiêu | Hướng kiểm chứng |
|---|---|---|---|
| **NFR01** | Peak GPS Ingestion | **1.000 events/s** | k6/Simulator, đo lượng tiếp nhận qua khoảng thử nghiệm |
| **NFR02** | Location Ingestion API latency p95 | **≤ 80 ms** | Đo thời gian phản hồi API dưới tải |
| **NFR03** | Tracking Read API latency p95 | **≤ 150 ms** | Đo riêng endpoint đọc tracking |
| **NFR04** | Transactional Write API latency p95 | **≤ 250 ms** | Đo các thao tác ghi nghiệp vụ |
| **NFR05** | End-to-End GPS Freshness p95 | **≤ 2 giây** | Từ sự kiện GPS trực tuyến đến khi cập nhật hiển thị trên client |

**Lưu ý khi đo:**

- Với GPS Ingestion, phản hồi `202 Accepted` chỉ được coi là thành công theo thiết kế khi **RabbitMQ xác nhận đã tiếp nhận bền vững**; không yêu cầu đợi Tracking Worker lưu lịch sử xong.
- NFR05 áp dụng cho **GPS trực tuyến**, không gộp các bản tin gửi bù sau khi mất mạng; độ trễ đồng bộ bù được đánh giá riêng.
- Phải lưu môi trường test, tải, thời lượng, số mẫu, p95 và tỷ lệ lỗi. Việc dùng Prometheus/Grafana/OpenTelemetry là phương pháp/công cụ dự kiến, **không mặc định đã triển khai**.

### 4.2. Availability và Reliability

| Mã | Chỉ tiêu | Mục tiêu | Hướng kiểm chứng |
|---|---|---|---|
| **NFR06** | Core API Availability SLO | **99,5%** trong khoảng quan sát xác định | Health check, ghi nhận khoảng thời gian sẵn sàng/không sẵn sàng |
| **NFR07** | Tỷ lệ lỗi request trong Peak Ingestion Test | **< 0,1%** | So sánh request lỗi với tổng request trong cùng bài kiểm thử |

**Cần chốt trước khi đo:** khoảng quan sát NFR06; cách xác định lỗi/tổng request trong NFR07, bao gồm quy tắc xử lý request bị từ chối hợp lệ do dữ liệu sai. Không trình bày SLO 99,5% là cam kết 24/7 khi chưa có số liệu và khoảng quan sát.

Với GPS, khi đánh giá độ tin cậy cần đối chiếu ba lượng: **sự kiện được xác nhận tiếp nhận**, **sự kiện được xử lý** và **sự kiện đang tồn trong queue**.

### 4.3. Recovery Objectives

| Mã | Chỉ tiêu | Mục tiêu tham chiếu | Hướng kiểm chứng |
|---|---|---|---|
| **NFR08** | RPO của trạng thái vận đơn | **0** | Kiểm tra dữ liệu đã commit sau khi Core API/container gặp lỗi và khởi động lại |
| **NFR09** | RPO của GPS Telemetry | **≤ 5 giây** | Đối chiếu dữ liệu đã được tiếp nhận và còn trong broker khi Worker gặp lỗi |
| **NFR10** | RTO trong kịch bản sự cố kiểm thử | **≤ 5 phút** | Đo thời gian từ sự cố đến khi dịch vụ/luồng thử nghiệm phục hồi |

**Giới hạn bắt buộc khi diễn giải:**

- `RPO = 0` là **mục tiêu thiết kế**, không tự bảo đảm nếu mất toàn bộ máy EC2 hoặc ổ đĩa. Phải phân biệt lỗi process/container với mất hạ tầng và kiểm chứng backup/persistence phù hợp.
- Với GPS, cần định nghĩa rõ mốc sự kiện **đã được phía server xác nhận tiếp nhận**; dữ liệu vẫn nằm trong bộ đệm offline trên thiết bị thuộc phạm vi kiểm thử khác.
- RTO 5 phút là mục tiêu cho **các kịch bản được xác định**, không tuyên bố khả năng phục hồi mọi loại sự cố.

### 4.4. Cloud Cost

| Mã | Chỉ tiêu | Mục tiêu |
|---|---|---:|
| **NFR11** | Monthly Cloud Budget | **≤ 45 USD/tháng** |

**Định hướng:** AWS Public Cloud, **EC2 + Docker Compose** cho MVP; tính cả Compute, EBS, network/public IP, backup và monitoring. Có thể dùng AWS Budgets với các ngưỡng cảnh báo 50%, 80%, 100% nếu triển khai tương ứng.

Mục tiêu ngân sách **chưa tương đương chi phí thực tế đã đạt**. Cần xác nhận sau khi chọn AWS Region, loại máy, cấu hình lưu trữ, thời gian hoạt động và có dự toán/đo chi phí.

## 5. Kịch bản kiểm chứng dự kiến

| Kịch bản | Dữ liệu/điều kiện | Nội dung cần kiểm chứng |
|---|---|---|
| Functional Test | Tài xế và GPS mẫu | API, Worker và dữ liệu xử lý đúng |
| Small Load Test | 100 tài xế, mỗi 5 giây | Hoạt động ở mức tải nhỏ |
| Baseline Load Test | 500 tài xế, mỗi 5 giây | Khoảng 100 events/s |
| Peak Burst Test | Tăng tới 1.000 events/s | Buffering, throughput, p95 và tỷ lệ lỗi |
| Consumer Failure Test | Dừng Worker khi có message đang chờ/chưa ACK | Redelivery, không mất sự kiện đã tiếp nhận và khả năng phục hồi |
| Duplicate Event Test | Gửi lại cùng `event_id` | Không tạo kết quả nghiệp vụ/lịch sử trùng |
| Offline Sync Test | GPS được gửi bù, có thể đến sai thứ tự | Bảo toàn lịch sử; không ghi đè vị trí mới hơn |
| Notification Failure Test | Mock Provider lỗi/timeout | Không ảnh hưởng giao dịch chính; Retry và DLQ theo chính sách |

**Quy tắc ghi bằng chứng:** Với mỗi bài test cần lưu cấu hình, thời gian chạy, các chỉ số đo, dữ liệu trước/sau và kết luận PASS/FAIL. Nếu chưa chạy hoặc chưa có bằng chứng thì đánh dấu **Chưa xác minh**, không mặc định đã đạt.

**Thời lượng Peak Test:** Bản kế hoạch gốc đề xuất 10 phút; thời lượng nghiệm thu thực tế cần được xác định trong Test Plan theo tài nguyên sẵn có, không tự suy ra đã kiểm thử đủ 10 phút.

## 6. Ánh xạ workload và yêu cầu tới giải pháp kiến trúc

| Yêu cầu | Giải pháp thiết kế |
|---|---|
| GPS ghi nhiều, có tải đột biến | RabbitMQ Event Buffering |
| GPS API cần phản hồi nhanh | Lightweight Ingestion API; publisher confirmation |
| Ghi GPS lịch sử khối lượng lớn | Tracking Worker; Micro-Batching theo thiết kế |
| Truy vấn vị trí hiện tại | Redis Geo / Hot State |
| Dữ liệu nghiệp vụ và lịch sử bền vững | PostgreSQL/PostGIS |
| Khách hàng theo dõi gần thời gian thực | Tracking Read API + SSE |
| Trạng thái vận đơn chính xác | ACID Transaction + State Machine |
| Sự kiện/đề nghị trùng lặp | Idempotency |
| Worker bị lỗi | Manual ACK + Redelivery + xử lý lại an toàn |
| Tài xế mất kết nối | Offline Buffering + Batch Sync + Out-of-order Protection |
| Notification Provider lỗi | Worker tách biệt + Retry/DLQ |

Các lựa chọn trên là **thiết kế đã định hướng**. Những cơ chế chưa tích hợp đầy đủ phải được ghi nhận trong báo cáo tiến độ, không đánh đồng với kết quả vận hành.
