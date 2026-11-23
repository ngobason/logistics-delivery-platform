# NON-FUNCTIONAL REQUIREMENTS (NFR)

## 1. Đặc trưng tải của hệ thống

Logistics & Delivery Platform phục vụ ba nhóm tải chính: tiếp nhận tọa độ GPS tần suất cao, xử lý giao dịch vận đơn cần tính nhất quán và truy vấn theo dõi giao hàng gần thời gian thực. Các chỉ tiêu tải dưới đây được sử dụng làm điều kiện thiết kế và kiểm thử hệ thống.

### 1.1. Tiếp nhận vị trí GPS

| Thông số | Giá trị thiết kế |
|---|---:|
| Số tài xế hoạt động đồng thời ở tải cơ sở | 500 |
| Chu kỳ gửi tọa độ | 5 giây/lần/tài xế |
| Lưu lượng cơ sở | 100 sự kiện/giây |
| Lưu lượng đỉnh | 1.000 sự kiện/giây |
| Hệ số tăng tải đỉnh | 10 lần |

Lưu lượng GPS được ước tính theo công thức:

\[
\text{Số sự kiện/giây} = \frac{\text{Số tài xế hoạt động}}{\text{Chu kỳ gửi GPS (giây)}}
\]

Sự kiện GPS có thể được gửi liên tục hoặc dồn thành từng đợt khi nhiều thiết bị đồng bộ dữ liệu sau khi khôi phục kết nối. Hệ thống phải xử lý được các sự kiện đến trùng, đến muộn hoặc sai thứ tự mà không làm sai lệch vị trí hiện tại.

### 1.2. Giao dịch vận đơn

| Thông số | Giá trị thiết kế |
|---|---|
| Lưu lượng giao dịch | 20–50 request/giây |
| Nhóm nghiệp vụ | Tạo vận đơn, phân công tài xế, cập nhật trạng thái, xử lý giao hàng thất bại |
| Đặc tính ưu tiên | Tính nhất quán, kiểm soát xung đột, khả năng ghi nhận lịch sử |

Các giao dịch làm thay đổi trạng thái nghiệp vụ phải duy trì tính toàn vẹn của vận đơn và lịch sử sự kiện, kể cả khi xảy ra yêu cầu đồng thời hoặc thao tác gửi lại.

### 1.3. Truy vấn trạng thái và theo dõi vận đơn

| Thông số | Giá trị thiết kế |
|---|---|
| Lưu lượng truy vấn | 300–800 request/giây |
| Dữ liệu truy vấn | Trạng thái vận đơn, vị trí mới nhất, lịch sử giao hàng |
| Hình thức cập nhật trực tiếp | Server-Sent Events (SSE) |

Các truy vấn thông thường và kết nối SSE phải được đánh giá riêng. Khả năng cập nhật trực tiếp không được làm gián đoạn các giao dịch nghiệp vụ cần tính nhất quán.

## 2. Hiệu năng và độ trễ

| Mã yêu cầu | Chỉ tiêu | Mức yêu cầu | Điều kiện đánh giá |
|---|---|---|---|
| NFR01 | Thông lượng tiếp nhận GPS ở tải đỉnh | **≥ 1.000 sự kiện/giây** | Kiểm thử tải đột biến qua Location Ingestion API |
| NFR02 | Độ trễ Location Ingestion API (p95) | **≤ 80 ms** | Đo từ khi nhận yêu cầu đến khi API phản hồi, bao gồm xác nhận phát sự kiện từ Broker |
| NFR03 | Độ trễ Tracking Read API (p95) | **≤ 150 ms** | Đo đối với yêu cầu truy vấn trạng thái và vị trí hiện tại |
| NFR04 | Độ trễ Transactional Write API (p95) | **≤ 250 ms** | Đo đối với thao tác tạo vận đơn, phân công và cập nhật trạng thái |
| NFR05 | Độ trễ cập nhật GPS từ đầu đến cuối (p95) | **≤ 2 giây** | Từ lúc thiết bị gửi GPS trực tuyến đến khi client nhận được cập nhật để hiển thị |

Đối với NFR02, phản hồi tiếp nhận thành công được phát sau khi RabbitMQ xác nhận thông điệp đã được publish theo cơ chế Publisher Confirm; không yêu cầu chờ Tracking Worker hoàn tất ghi lịch sử GPS.

Đối với NFR05, độ trễ được đo trên luồng GPS trực tuyến trong điều kiện kết nối hoạt động. Các sự kiện gửi bù sau khi mất mạng được đánh giá theo yêu cầu phục hồi dữ liệu, không tính vào độ trễ cập nhật trực tiếp.

Các giá trị p95 được tính trên tập yêu cầu hợp lệ của từng nhóm API trong cùng kịch bản tải. Thông lượng, tỷ lệ lỗi và độ trễ phải được đo đồng thời để tránh đánh giá hiệu năng khi hệ thống từ chối hoặc làm mất yêu cầu.

## 3. Tính sẵn sàng và khả năng phục hồi

### 3.1. Chỉ tiêu định lượng

| Mã yêu cầu | Chỉ tiêu | Mức yêu cầu | Điều kiện đánh giá |
|---|---|---|---|
| NFR06 | Tỷ lệ sẵn sàng của Core API | **≥ 99,5%** | Đo trong khoảng vận hành xác định, dựa trên khả năng phục vụ yêu cầu và kết quả health check |
| NFR07 | Tỷ lệ lỗi của Location Ingestion API ở tải đỉnh | **< 0,1%** | Tính trên tổng yêu cầu hợp lệ trong bài kiểm thử tải đỉnh |
| NFR08 | Recovery Point Objective (RPO) của trạng thái vận đơn | **0** | Không mất các giao dịch đã commit khi tiến trình Core API hoặc container gặp lỗi và khởi động lại |
| NFR09 | Recovery Point Objective (RPO) của GPS telemetry | **≤ 5 giây** | Đánh giá dữ liệu GPS đã được hệ thống tiếp nhận khi luồng xử lý bị gián đoạn |
| NFR10 | Recovery Time Objective (RTO) | **≤ 5 phút** | Thời gian phục hồi các luồng dịch vụ trong kịch bản lỗi tiến trình/container được xác định |

Tỷ lệ sẵn sàng của Core API được tính theo khoảng đo của kịch bản vận hành. Những yêu cầu bị từ chối đúng quy tắc do dữ liệu không hợp lệ hoặc không đủ quyền không được tính là lỗi dịch vụ trong NFR07.

RPO bằng 0 của dữ liệu vận đơn áp dụng đối với giao dịch đã commit và sự cố tiến trình/container khi kho dữ liệu bền vững vẫn hoạt động. Khả năng phục hồi khi mất toàn bộ máy chủ hoặc thiết bị lưu trữ phụ thuộc vào chính sách sao lưu và hạ tầng lưu trữ tương ứng.

### 3.2. Xử lý lỗi và phục hồi sự kiện

| Mã yêu cầu | Yêu cầu |
|---|---|
| NFR12 | Giao dịch thay đổi vận đơn phải ghi dữ liệu nghiệp vụ, lịch sử sự kiện và Outbox Message liên quan trong một transaction; sự cố Message Broker không được làm mất sự kiện đã ghi vào Outbox. |
| NFR13 | Consumer chỉ xác nhận hoàn tất thông điệp sau khi xử lý dữ liệu thành công. Thông điệp chưa được xác nhận phải có khả năng được giao lại khi Consumer gặp sự cố. |
| NFR14 | Việc nhận lại cùng sự kiện không được tạo bản ghi hoặc tác động nghiệp vụ trùng lặp; dữ liệu GPS đến muộn không được ghi đè vị trí mới hơn. |
| NFR15 | Thiết bị tài xế hoặc Simulator phải có khả năng lưu tạm GPS khi mất kết nối và gửi bù sau khi kết nối phục hồi; việc đồng bộ bù phải giữ thời điểm ghi nhận của từng sự kiện. |
| NFR16 | Lỗi gửi thông báo phải được xử lý bất đồng bộ bằng chính sách retry có giới hạn và Dead-Letter Queue (DLQ), không làm thất bại giao dịch vận đơn đã hoàn tất. |
| NFR17 | Sau khi kết nối SSE gián đoạn, client phải có khả năng kết nối lại và đồng bộ vị trí, trạng thái mới nhất từ hệ thống. |

Các thông điệp xử lý theo cơ chế at-least-once phải được kết hợp với tính idempotent ở phía Consumer. Việc phát lại thông điệp không mặc nhiên bảo đảm chỉ xử lý đúng một lần.

## 4. Tính nhất quán và bảo vệ dữ liệu

### 4.1. Tính toàn vẹn dữ liệu

| Mã yêu cầu | Yêu cầu |
|---|---|
| NFR18 | Các thao tác ghi vận đơn phải tuân thủ transaction ACID, ràng buộc dữ liệu và quy tắc chuyển trạng thái. |
| NFR19 | Các thao tác thay đổi vận đơn có nguy cơ xung đột phải sử dụng cơ chế kiểm soát đồng thời; yêu cầu gửi lại phải được kiểm soát bằng định danh thao tác phù hợp. |
| NFR20 | PostgreSQL/PostGIS lưu dữ liệu nghiệp vụ và lịch sử bền vững; dữ liệu vị trí hiện tại trong Redis phải có thể được đối chiếu với lịch sử và không được coi là nguồn xác thực duy nhất của trạng thái vận đơn. |

Lịch sử sự kiện của vận đơn và lịch sử GPS được lưu phục vụ tra cứu và truy vết. Chính sách dọn dữ liệu phải phân biệt dữ liệu thử nghiệm có thể xóa với dữ liệu nghiệp vụ cần bảo toàn.

### 4.2. Xác thực, phân quyền và bảo mật

| Mã yêu cầu | Yêu cầu |
|---|---|
| NFR21 | Các API được bảo vệ phải xác minh JWT hợp lệ và áp dụng phân quyền theo vai trò `CUSTOMER`, `DRIVER`, `DISPATCHER`, `ADMIN`. |
| NFR22 | Quyền truy cập vận đơn và dữ liệu vị trí phải được kiểm soát theo đối tượng; người dùng không được truy cập hoặc cập nhật dữ liệu ngoài phạm vi được cấp quyền. |
| NFR23 | Mật khẩu, JWT Secret, khóa truy cập và thông tin kết nối nhạy cảm không được lưu trực tiếp trong mã nguồn hoặc đưa vào Git; cấu hình nhạy cảm phải được cung cấp thông qua cơ chế quản lý bí mật phù hợp với môi trường triển khai. |
| NFR24 | Kết nối công khai tới hệ thống phải sử dụng giao thức truyền tải được mã hóa; các dịch vụ dữ liệu nội bộ không được công khai trực tiếp khi không có yêu cầu vận hành. |

Thông tin cá nhân của người nhận và lịch sử vị trí chỉ được cung cấp qua các API có cơ chế xác thực và kiểm tra quyền phù hợp. Nhật ký hệ thống không được ghi giá trị bí mật dùng cho xác thực hoặc truy cập hạ tầng.

## 5. Khả năng quan sát và vận hành

| Mã yêu cầu | Yêu cầu |
|---|---|
| NFR25 | Hệ thống phải cung cấp health check cho các thành phần có thể kiểm tra trạng thái hoạt động. |
| NFR26 | Hệ thống phải thu thập được các chỉ số lưu lượng, độ trễ, tỷ lệ lỗi và tình trạng xử lý sự kiện, bao gồm số thông điệp đang chờ và thông điệp thất bại. |
| NFR27 | Các sự kiện lỗi trong API, Worker, Broker và luồng thông báo phải có nhật ký đủ thông tin để truy vết theo vận đơn hoặc định danh sự kiện mà không làm lộ dữ liệu bí mật. |
| NFR28 | Các thành phần ứng dụng phải có khả năng đóng gói và khởi động bằng container; quy trình kiểm thử và triển khai phải có bước kiểm tra cấu hình, trạng thái dịch vụ và khả năng khôi phục phiên bản hoạt động trước đó. |

Việc giám sát các luồng bất đồng bộ phải cho phép nhận biết tối thiểu: tốc độ tiếp nhận sự kiện, lượng thông điệp tồn đọng, số lỗi xử lý, số lần gửi lại và số thông điệp trong DLQ. Những chỉ số này là cơ sở phân biệt sự cố tiếp nhận, sự cố xử lý và sự cố gửi thông báo.

## 6. Dung lượng lưu trữ và chi phí

### 6.1. Ước lượng dữ liệu GPS

Với lưu lượng cơ sở 100 sự kiện/giây được duy trì liên tục, lượng sự kiện được ước tính như sau:

| Khoảng thời gian | Số sự kiện GPS |
|---|---:|
| 1 phút | 6.000 |
| 1 giờ | 360.000 |
| 24 giờ | 8.640.000 |
| 30 ngày | 259.200.000 |

Nếu giả định mỗi sự kiện có kích thước payload thô trung bình 200 byte, dung lượng dữ liệu thô trong 30 ngày là khoảng **51,84 GB**. Dung lượng này chưa bao gồm index, metadata, WAL, backup và overhead lưu trữ của PostgreSQL.

Hệ thống phải hỗ trợ quản lý thời gian lưu giữ dữ liệu GPS và dọn dữ liệu thử nghiệm để kiểm soát dung lượng lưu trữ. Việc chọn chu kỳ lưu giữ phải phù hợp với nhu cầu tra cứu lịch sử và ngân sách vận hành.

### 6.2. Ngân sách vận hành Cloud

| Mã yêu cầu | Chỉ tiêu | Mức yêu cầu |
|---|---|---|
| NFR11 | Ngân sách Cloud hàng tháng | **≤ 45 USD/tháng** |

Ngân sách được tính cho môi trường MVP triển khai trên Cloud, bao gồm compute, lưu trữ, lưu lượng mạng, sao lưu và hoạt động giám sát. Phương án triển khai sử dụng AWS với container và các tài nguyên phù hợp quy mô hệ thống; cấu hình phải được lựa chọn theo tổng chi phí của toàn bộ môi trường, không chỉ chi phí máy chủ ứng dụng.

## 7. Kiểm thử và tiêu chí chấp nhận

### 7.1. Kiểm thử hiệu năng

| Kịch bản | Điều kiện kiểm thử | Yêu cầu được đánh giá |
|---|---|---|
| Tải cơ sở GPS | 500 tài xế, gửi một sự kiện mỗi 5 giây | NFR02, NFR05 |
| Tải đỉnh GPS | Phát tối thiểu 1.000 sự kiện/giây trong khoảng đo quy định | NFR01, NFR02, NFR07 |
| Giao dịch vận đơn | Tải 20–50 request/giây trên các thao tác ghi | NFR04, NFR18, NFR19 |
| Đọc Tracking | Tải 300–800 request/giây | NFR03 |
| Cập nhật bản đồ | GPS trực tuyến qua API, Broker, Worker và SSE tới client | NFR05, NFR17 |

Mỗi phép đo phải ghi rõ môi trường, cấu hình tài nguyên, thời lượng, số lượng mẫu, thông lượng, tỷ lệ lỗi và phân vị độ trễ. Giá trị p95 phải được thống kê riêng cho từng nhóm yêu cầu.

### 7.2. Kiểm thử chịu lỗi và an toàn dữ liệu

| Kịch bản | Điều kiện kiểm thử | Kết quả chấp nhận |
|---|---|---|
| Core API bị gián đoạn | Dừng và khởi động lại container sau giao dịch thành công | Vận đơn đã commit không bị mất hoặc sai trạng thái |
| Consumer bị dừng | Dừng Worker khi đang có sự kiện chưa ACK | Thông điệp được xử lý lại an toàn, không tạo dữ liệu trùng |
| GPS gửi trùng | Gửi lại cùng định danh sự kiện | Không phát sinh bản ghi/tác động trùng |
| GPS gửi sai thứ tự | Gửi điểm có thời điểm cũ sau điểm mới | Lịch sử được ghi nhận phù hợp; vị trí hiện tại không bị lùi |
| Thiết bị mất mạng | Lưu GPS cục bộ và gửi bù sau khi kết nối lại | Dữ liệu được tiếp nhận và khôi phục theo thời gian ghi nhận |
| Nhà cung cấp thông báo lỗi | Giả lập timeout hoặc lỗi phía nhà cung cấp | Thực hiện retry và DLQ theo chính sách; giao dịch vận đơn không bị rollback |
| Kết nối SSE gián đoạn | Ngắt và thiết lập lại kết nối theo dõi | Client lấy lại trạng thái và vị trí mới nhất |
| Truy cập trái quyền | Gửi yêu cầu bằng JWT của vai trò hoặc đối tượng không được phép | Hệ thống từ chối truy cập và không tiết lộ dữ liệu không được cấp quyền |

### 7.3. Kiểm thử vận hành

Các bài kiểm thử vận hành phải bao gồm kiểm tra health check, khả năng ghi nhận lỗi và đo các chỉ số giám sát, triển khai lại container, khôi phục dịch vụ trong kịch bản xác định và đối chiếu chi phí với ngân sách Cloud.

Một yêu cầu phi chức năng được chấp nhận khi kết quả đo hoặc kiểm thử trong điều kiện quy định đáp ứng mức yêu cầu tương ứng. Các số liệu thu thập được phải có khả năng tái lập từ cấu hình, đầu vào và phương pháp đo đã sử dụng.
