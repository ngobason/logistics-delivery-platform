# TEST PLAN – LOGISTICS & DELIVERY PLATFORM

## 1. Mục tiêu kiểm thử

Kế hoạch kiểm thử xác định phạm vi, phương pháp, môi trường, dữ liệu và tiêu chí chấp nhận đối với hệ thống Logistics & Delivery Platform. Hoạt động kiểm thử phải xác nhận rằng hệ thống:

1. Thực hiện đúng vòng đời vận đơn và quyền thao tác của Customer, Driver, Dispatcher và Administrator.
2. Duy trì tính nhất quán giữa trạng thái vận đơn, lịch sử nghiệp vụ và các sự kiện bất đồng bộ.
3. Tiếp nhận, xử lý, lưu trữ và hiển thị dữ liệu GPS gần thời gian thực, kể cả khi dữ liệu đến trùng hoặc sai thứ tự.
4. Phục hồi an toàn khi mất kết nối, Consumer bị gián đoạn, Message Broker không khả dụng hoặc dịch vụ gửi thông báo gặp lỗi.
5. Đáp ứng các yêu cầu định lượng về hiệu năng, độ sẵn sàng, bảo mật, khả năng vận hành và chi phí của MVP.

Kiểm thử được thực hiện theo các tầng từ đơn vị đến toàn hệ thống. Kết quả đo hiệu năng và độ tin cậy phải có cấu hình môi trường, dữ liệu đầu vào và phương pháp đo có thể tái lập.

## 2. Phạm vi kiểm thử

### 2.1. Chức năng nghiệp vụ

| Nhóm | Chức năng cần kiểm thử | Yêu cầu tương ứng |
|---|---|---|
| Quản lý vận đơn | Tạo vận đơn, xem danh sách và chi tiết, kiểm soát quyền sở hữu dữ liệu | UC01 |
| Điều phối | Kiểm tra tài xế khả dụng, phân công tài xế, kiểm soát cập nhật đồng thời | UC02 |
| Trạng thái vận đơn | State Machine, cập nhật trạng thái, kiểm tra phiên bản, ghi lịch sử | UC03 |
| Tiếp nhận GPS | Xác thực tài xế, kiểm tra tọa độ, batch, sự kiện trùng và gửi bù sau mất mạng | UC04 |
| Theo dõi giao hàng | Snapshot, cập nhật vị trí qua SSE, bản đồ, kết nối lại, kiểm soát quyền | UC05 |
| Lịch sử giao hàng | Lịch sử trạng thái, phân trang, thứ tự sự kiện và lịch sử hành trình GPS | UC06 |
| Ngoại lệ giao hàng | Giao thất bại có lý do, kiểm tra giao trễ và nguy cơ giao trễ | UC07 |
| Thông báo khách hàng | Kích hoạt theo sự kiện, gửi bất đồng bộ, chống gửi trùng, retry và DLQ | UC08 |

Các cơ chế chung cần kiểm thử xuyên suốt gồm JWT, RBAC, phân quyền theo vận đơn, idempotency, optimistic locking, Transactional Outbox, RabbitMQ, Redis và PostgreSQL/PostGIS.

### 2.2. Phần mở rộng ETA

Chức năng ETA Estimation được đánh giá riêng theo phương pháp dựa trên khoảng cách và vận tốc, không đặt yêu cầu huấn luyện mô hình học máy. Kiểm thử bao gồm công thức tính, tính hợp lệ của GPS, dữ liệu thiếu, tốc độ bằng không, thời hạn cam kết và việc phân biệt nguy cơ trễ với trạng thái đã quá hạn thực tế.

### 2.3. Giới hạn phạm vi

Kế hoạch tập trung vào một luồng giao hàng hoàn chỉnh của MVP và các cơ chế kỹ thuật hỗ trợ luồng đó. Các nghiệp vụ logistics doanh nghiệp ngoài UC01–UC08, tối ưu đội xe quy mô lớn, thanh toán, tích hợp đơn vị vận chuyển khác và mô hình ML ETA không thuộc bộ tiêu chí chấp nhận bắt buộc của kế hoạch này.

## 3. Chiến lược và cấp độ kiểm thử

| Cấp độ | Mục tiêu | Phương pháp | Đối tượng |
|---|---|---|---|
| Kiểm thử tĩnh | Phát hiện sai cấu trúc, kiểu dữ liệu, cấu hình và hợp đồng giao tiếp | Typecheck, build, lint, kiểm tra schema | TypeScript, React, OpenAPI, migration, cấu hình |
| Unit Test | Kiểm tra một quy tắc hoặc hàm độc lập | Test với input cố định và dependency giả lập | Late Delivery, Outbox, xác thực GPS, xử lý SSE, chuyển đổi tọa độ |
| API / Contract Test | Xác nhận request, response, mã lỗi và phân quyền theo hợp đồng | Gửi HTTP hợp lệ/không hợp lệ; so khớp schema | Core REST API, GPS API, SSE, event envelope |
| Integration Test | Kiểm tra phối hợp các thành phần có dữ liệu thực | Chạy PostgreSQL/PostGIS, RabbitMQ, Redis và tiến trình ứng dụng | Transaction, GPS pipeline, Outbox, cache, consumer |
| End-to-End Test | Kiểm tra một hành trình người dùng xuyên suốt | Trình duyệt và API với dữ liệu kiểm thử | Tạo vận đơn → phân công → cập nhật → tracking → lịch sử → thông báo |
| Performance Test | Đo khả năng đáp ứng tải và độ trễ | Tạo tải với tham số kiểm soát, đo p95, throughput, error rate | Core API, Ingestion, Tracking, event pipeline |
| Reliability Test | Xác nhận an toàn dữ liệu và phục hồi khi có lỗi | Fault injection, restart, network disruption, replay | Outbox, Broker, Worker, GPS và SSE |
| Security Test | Xác nhận xác thực, phân quyền và bảo vệ thông tin | Negative tests, kiểm tra token, truy cập trái quyền | REST API, Tracking API, SSE, môi trường vận hành |
| Deployment / Operations Test | Xác nhận hệ thống có thể khởi chạy, giám sát và khôi phục | Container startup, health check, smoke test, backup/restore theo kịch bản | Docker Compose, CI/CD, Cloud và monitoring |

Kiểm thử tự động được ưu tiên cho các quy tắc thuần, hợp đồng API và kịch bản lặp lại. Các phép thử liên quan tới cloud, quan sát tải và sự cố hạ tầng phải ghi nhận bằng chứng chạy trên môi trường mục tiêu.

## 4. Môi trường và cấu hình kiểm thử

### 4.1. Môi trường kiểm thử đơn vị

- Node.js và TypeScript tương thích với cấu hình ứng dụng; quy trình CI sử dụng Node.js 22.
- Unit tests chạy bằng `tsx --test`; frontend được kiểm tra bằng TypeScript, Vite build và ESLint.
- Thư viện, đồng hồ thời gian, Redis và RabbitMQ được giả lập khi kiểm thử hàm thuần hoặc các nhánh lỗi riêng biệt.
- Test phải độc lập với thứ tự chạy và không phụ thuộc vào dữ liệu còn sót từ lượt chạy trước.

### 4.2. Môi trường kiểm thử tích hợp

| Thành phần | Vai trò |
|---|---|
| Core API | Cung cấp REST API, JWT/RBAC, GPS Ingestion và Tracking SSE |
| PostgreSQL 16 + PostGIS | Trạng thái vận đơn, lịch sử sự kiện, dữ liệu GPS và Outbox |
| Redis | Vị trí nóng, dữ liệu geospatial và kênh Pub/Sub cho SSE |
| RabbitMQ | Hàng đợi sự kiện GPS và vận đơn, cơ chế xác nhận và phát lại |
| GPS Tracking Worker | Xử lý GPS, ghi dữ liệu bền vững và cập nhật Redis |
| Outbox Publisher | Chuyển sự kiện nghiệp vụ từ PostgreSQL sang RabbitMQ |
| Notification Worker và Mock Provider | Kiểm tra gửi thông báo, lỗi provider, retry và DLQ |
| React Web App | Kiểm tra thao tác theo vai trò, bản đồ và kết nối SSE |

Các dịch vụ nền có thể được khởi chạy bằng Docker Compose. Kiểm thử GPS tích hợp dùng một cấu hình Compose cách ly, không tái sử dụng database của môi trường demo. Các thử nghiệm lỗi, xóa dữ liệu và tạo tải phải chạy trên môi trường có thể khôi phục được.

### 4.3. Môi trường đánh giá triển khai

Môi trường Cloud phải có cấu hình được ghi nhận rõ về CPU, RAM, loại lưu trữ, vùng triển khai, số lượng instance, phiên bản image, biến cấu hình không nhạy cảm và thông số mạng. Các chỉ tiêu hiệu năng, sẵn sàng và chi phí được đánh giá trên cùng một cấu hình đã công bố; không lấy số đo local làm kết quả Cloud.

### 4.4. Core HTTP/DB và lifecycle của PR15

- `npm run test:integration:core` dùng PostgreSQL/PostGIS test tại `127.0.0.1:55433`. Harness xác minh danh tính fixture, tạo và dọn database disposable. Dispatch tự tạo tài xế `AVAILABLE`. Seed available-driver thêm từ PR đã được loại bỏ. Các case Core HTTP/DB này không cần Redis/RabbitMQ.
- `geocoding.integration.ts` dùng DB thật trong fixture và mock provider. Kiểm chứng lỗi upstream, cooldown, timeout/cancellation và DB statement timeout. Không gọi provider thật.
- `geocoding-entrypoint.lifecycle.ts` chạy entry point đã build dưới child process. Kiểm tra import độc lập với DB, shutdown/cancellation, mốc quan sát 10 giây, signal lặp và fault injection. Signal được mô phỏng qua IPC trên Windows. POSIX và Docker forwarding còn chờ kiểm chứng.

Xem [Deployment Guide](../operations/Deployment-Guide.md) để dùng fixture cô lập và [Test Cases](Test-Cases.md) để truy vết assertions.

## 5. Dữ liệu và điều kiện kiểm thử

### 5.1. Tài khoản và phân quyền

Chuẩn bị tài khoản thử nghiệm cho bốn vai trò `CUSTOMER`, `DRIVER`, `DISPATCHER`, `ADMIN`. Dữ liệu cần bao gồm ít nhất hai Customer, hai Driver và các vận đơn thuộc chủ sở hữu khác nhau để kiểm tra ranh giới quyền sở hữu.

Bộ JWT kiểm thử gồm token hợp lệ, hết hạn, sai chữ ký, thiếu `sub` hoặc role, role không phù hợp, tài khoản không còn được phép truy cập và yêu cầu không mang token.

### 5.2. Vận đơn và trạng thái

Tạo các vận đơn ở các trạng thái `CREATED`, `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, `DELIVERED` và `FAILED_DELIVERY`, cùng các trường hợp có hoặc không có tài xế, có hoặc không có `promisedDeliveryAt`, `estimatedDeliveryAt` và lý do giao thất bại.

Dữ liệu kiểm thử phải thể hiện cả các chuyển trạng thái hợp lệ, chuyển trạng thái bị cấm, xung đột `expectedVersion`, yêu cầu lặp lại với cùng `Idempotency-Key` và cùng khóa nhưng nội dung khác.

### 5.3. Dữ liệu GPS

Bộ GPS bao gồm:

- Điểm hợp lệ trong phạm vi vĩ độ/kinh độ và thời gian ghi nhận hợp lệ.
- Batch tối thiểu, tối đa **100 điểm** và trường hợp vượt giới hạn.
- Cùng `eventId` gửi nhiều lần; sự kiện cũ gửi sau sự kiện mới; chuỗi `sequence` không liên tục hoặc khởi động lại theo điều kiện dữ liệu.
- Điểm có tọa độ ngoài phạm vi, timestamp sai, timestamp tương lai vượt giới hạn, thiếu trường bắt buộc và tài xế không có quyền ghi GPS cho vận đơn.
- Điểm vị trí trước và sau khi vận đơn hoàn thành.
- Dữ liệu offline được lưu với timestamp gốc và đồng bộ theo batch sau khi kết nối trở lại.

Dữ liệu thử nghiệm dùng tài khoản, tọa độ và thông tin người nhận giả lập, không sử dụng thông tin cá nhân thực.

### 5.4. Sự kiện và lỗi phụ thuộc

Chuẩn bị các thông điệp hợp lệ, trùng `eventId`, schema không hợp lệ, message không route được, Broker không sẵn sàng và Provider trả lỗi có thể thử lại hoặc lỗi không nên thử lại. Thời gian và số lần thử lại phải được kiểm tra theo chính sách của từng Worker; không áp dụng mặc định một chính sách cho mọi loại sự kiện.

## 6. Kiểm thử chức năng

| Nhóm | Nội dung kiểm thử chính | Tiêu chí chấp nhận |
|---|---|---|
| UC01 | Tạo vận đơn bởi Customer/Dispatcher, dữ liệu đầu vào, mã theo dõi, idempotency | Vận đơn hợp lệ được tạo đúng chủ sở hữu, có trạng thái khởi tạo và lịch sử; request lỗi không tạo dữ liệu |
| UC02 | Available Drivers API và nearby là hai phép thử riêng. Kiểm tra role, tài xế `AVAILABLE`, trạng thái `CREATED` và `expectedVersion` | Danh sách đúng điều kiện và phân trang. Chỉ phân công đúng đối tượng, không tạo phân công cạnh tranh không nhất quán |
| UC03 | Mọi chuyển trạng thái được cho phép và bị cấm, version conflict, quyền Driver/Admin | State Machine được thực thi; thay đổi thành công ghi đúng lịch sử và sự kiện |
| UC04 | GPS batch, quyền Driver, validation, duplicate, out-of-order, offline sync | Nhận dữ liệu hợp lệ theo hợp đồng; lịch sử không trùng; điểm cũ không ghi đè vị trí mới |
| UC05 | Tracking snapshot, SSE, heartbeat, reconnect, quyền đọc, kết thúc phiên | Client nhận trạng thái/vị trí được phép xem; kết nối lại lấy snapshot hiện tại; không tiết lộ dữ liệu trái quyền |
| UC06 | Lịch sử trạng thái, thứ tự thời gian, phân trang, lịch sử GPS | Trả đầy đủ sự kiện thuộc đúng vận đơn theo thứ tự và quyền truy cập quy định |
| UC07 | `FAILED_DELIVERY` có lý do, đánh giá quá hạn, nguy cơ giao trễ, thời điểm ranh giới | Không chuyển trạng thái trái quy tắc; điều kiện giao trễ được đánh giá đúng; không cảnh báo sai đối với đơn đã kết thúc |
| UC08 | Kích hoạt thông báo theo sự kiện, người nhận, template, xử lý gửi trùng, retry, DLQ | Gửi đúng nội dung/đối tượng; lỗi Provider không làm sai giao dịch vận đơn; sự kiện lỗi có thể truy vết |
| ETA | Khoảng cách, vận tốc, timestamp, hệ số ước lượng, thiếu GPS | ETA hợp lệ, không âm; cảnh báo nguy cơ trễ dựa vào ETA và thời hạn cam kết |

Mỗi trường hợp trong bảng được phân rã thành các Test Case với mã `TC-UCxx-nn` hoặc `TC-ETA-nn`, có bước thực hiện, dữ liệu đầu vào, kết quả mong đợi và mã yêu cầu tương ứng.

## 7. Kiểm thử tích hợp dữ liệu và giao tiếp bất đồng bộ

### 7.1. Transactional Outbox

1. Thực hiện một thay đổi vận đơn hợp lệ và xác nhận bản ghi nghiệp vụ, `shipment_events`, `outbox_messages` được commit cùng nhau.
2. Gây lỗi giữa giao dịch và xác nhận toàn bộ thao tác bị rollback, không để lại bản ghi nghiệp vụ hoặc Outbox không nhất quán.
3. Ngắt RabbitMQ sau khi transaction commit; xác nhận sự kiện vẫn nằm trong Outbox và được phát lại khi Broker phục hồi.
4. Kiểm tra Publisher Confirm, routing key, event envelope, thời điểm cập nhật `PUBLISHED` và giới hạn retry.
5. Khởi chạy nhiều Outbox Publisher; xác nhận cơ chế claim có khóa tránh cùng xử lý một bản ghi Outbox tại một thời điểm.

### 7.2. GPS Pipeline

1. Gửi batch GPS đến API, xác nhận phản hồi `202 Accepted` sau khi Broker xác nhận publish; phản hồi này không có nghĩa Worker đã hoàn tất ghi dữ liệu.
2. Kiểm tra Worker ghi lịch sử GPS và dữ liệu vị trí mới nhất trong PostgreSQL/PostGIS.
3. Xác nhận Redis Geo/Hash phản ánh vị trí mới nhất hợp lệ; bản ghi lịch sử vẫn bảo toàn điểm GPS đến muộn hợp lệ.
4. Gửi lại cùng `eventId`, xác nhận không thêm lịch sử trùng; kiểm tra khả năng khôi phục Redis từ dữ liệu bền vững.
5. Kiểm tra Redis Pub/Sub chuyển cập nhật tới kết nối SSE, đồng thời xác nhận dữ liệu không bị phụ thuộc vào việc client đã mở SSE hay chưa.

### 7.3. API và Frontend

- Phân quyền frontend chỉ hỗ trợ trải nghiệm; tất cả giới hạn quyền phải được xác nhận ở Backend.
- REST response, JWT, mã lỗi, trạng thái giao hàng và định dạng sự kiện SSE phải thống nhất với hợp đồng đã công bố.
- UI xử lý trạng thái tải, lỗi API, không có dữ liệu GPS, dữ liệu đã cũ và khi kết nối bị gián đoạn; bản đồ không hiển thị đường đi suy đoán như dữ liệu GPS thực.

## 8. Kiểm thử chịu lỗi và phục hồi

| Mã kịch bản | Tình huống | Thao tác gây lỗi | Kết quả mong đợi |
|---|---|---|---|
| FT-01 | Mất kết nối thiết bị tài xế | Ngắt mạng của Simulator/Driver client khi đang tạo GPS | Dữ liệu có timestamp gốc được lưu cục bộ, gửi bù khi nối lại, không làm lùi vị trí hiện tại |
| FT-02 | GPS hoặc status gửi trùng | Gửi lại cùng định danh sự kiện hoặc idempotency key | Không tạo thêm kết quả nghiệp vụ hoặc lịch sử trùng |
| FT-03 | Consumer bị dừng | Dừng GPS Worker khi có message chưa ACK | Message được giao lại an toàn khi Worker phục hồi; lịch sử không trùng |
| FT-04 | Lỗi sau khi commit DB | Gây lỗi Redis sau khi đã ghi dữ liệu GPS bền vững | Redelivery tái tạo trạng thái Redis mà không tạo lịch sử trùng |
| FT-05 | RabbitMQ tạm không sẵn sàng | Ngắt Broker khi gửi sự kiện nghiệp vụ hoặc GPS | Outbox giữ sự kiện đã commit; GPS API không báo `202` nếu không xác nhận publish; phục hồi xử lý được sự kiện hợp lệ |
| FT-06 | Notification Provider lỗi | Giả lập timeout hoặc lỗi phản hồi của Provider | Notification Worker retry theo chính sách, đưa lỗi vượt giới hạn vào DLQ và không rollback vận đơn |
| FT-07 | SSE mất kết nối | Ngắt luồng SSE và kết nối lại | Client nhận lại snapshot mới nhất, không để lộ dữ liệu trái quyền |
| FT-08 | API/container khởi động lại | Dừng Core API sau giao dịch đã commit | Trạng thái và lịch sử vận đơn giữ nguyên; API phục vụ lại sau phục hồi |
| FT-09 | Cache không có dữ liệu | Xóa dữ liệu vị trí nóng của một tài xế | Tracking đọc được dữ liệu bền vững phù hợp và có thể đồng bộ lại cache |

Mỗi phép thử phải đối chiếu trạng thái trước/sau ở Database, Broker và Redis, thay vì chỉ xác nhận HTTP response. Khi kiểm thử độ tin cậy, ưu tiên xác nhận **không mất dữ liệu đã được tiếp nhận bền vững, không tạo tác động nghiệp vụ trùng và có thể tiếp tục xử lý**.

## 9. Kiểm thử phi chức năng

### 9.1. Hiệu năng

| Yêu cầu | Tải/điều kiện | Chỉ tiêu chấp nhận |
|---|---|---|
| NFR01 | GPS Ingestion tải đỉnh | ≥ **1.000 sự kiện/giây** |
| NFR02 | GPS Ingestion tại tải quy định | HTTP ACK p95 ≤ **80 ms** |
| NFR03 | Tracking Read API tại tải quy định | p95 ≤ **150 ms** |
| NFR04 | Transactional Write API, 20–50 request/giây | p95 ≤ **250 ms** |
| NFR05 | GPS trực tuyến từ thiết bị đến client SSE | Event freshness p95 ≤ **2 giây** |
| NFR06 | API cốt lõi trong khoảng vận hành đo lường | Availability ≥ **99,5%** |
| NFR07 | GPS Ingestion ở tải đỉnh | Tỷ lệ lỗi dịch vụ < **0,1%** |
| NFR08 | Core API bị gián đoạn sau commit | RPO = **0** cho trạng thái vận đơn đã commit |
| NFR09 | Gián đoạn pipeline GPS trong phạm vi điều kiện thử nghiệm | GPS RPO ≤ **5 giây** |
| NFR10 | Phục hồi luồng dịch vụ trong kịch bản lỗi được xác định | RTO ≤ **5 phút** |
| NFR11 | Cấu hình môi trường Cloud MVP | Chi phí dự kiến/đo theo kỳ ≤ **45 USD/tháng** |

#### Thiết lập bài đo

- **Tải cơ sở GPS:** 500 tài xế, mỗi tài xế phát một điểm mỗi 5 giây, tương ứng khoảng 100 sự kiện/giây.
- **Tải đỉnh:** 1.000 sự kiện/giây, có giai đoạn tăng tải và khoảng đo ổn định. Tạo tải dưới dạng batch phải báo cáo đồng thời số HTTP request/giây và số GPS event/giây.
- **Giao dịch vận đơn:** 20–50 request/giây với các thao tác ghi hợp lệ, kiểm soát dữ liệu tránh xung đột do kịch bản tạo tải.
- **Tracking Read:** 300–800 request/giây; kết nối SSE và HTTP polling được đo riêng.
- **Độ tươi dữ liệu:** So sánh timestamp khi phát GPS trực tuyến với timestamp client nhận bản cập nhật tương ứng, bảo đảm đồng bộ đồng hồ trong điều kiện thử nghiệm.

Báo cáo đo phải chứa thời lượng, warm-up, công cụ, cấu hình môi trường, số mẫu, request/s, event/s, p50/p95/p99, error rate, số thông điệp tồn đọng và tình trạng dữ liệu sau khi kết thúc tải. Không kết luận đạt chỉ tiêu chỉ dựa vào khả năng API phản hồi mà không kiểm tra dữ liệu đã được xử lý và lưu trữ.

### 9.2. Bảo mật

- Từ chối token thiếu, sai chữ ký, hết hạn, role không hợp lệ và tài khoản không được quyền truy cập.
- Customer chỉ đọc vận đơn được cấp quyền; Driver chỉ thay đổi vận đơn được phân công; Dispatcher/Admin chỉ thực hiện quyền theo chức năng tương ứng.
- Từ chối việc gửi token qua query string nếu giao diện API không cho phép hình thức đó; bảo vệ SSE bằng JWT và ngắt phiên khi quyền bị thu hồi hoặc token hết hạn.
- Kiểm tra input validation ở API, kích thước batch, độ dài dữ liệu, timestamp và thông tin định danh do client cung cấp.
- Không tiết lộ secret, JWT, thông tin người nhận hoặc dữ liệu vị trí nhạy cảm qua log, lỗi HTTP và response trái quyền.
- Kiểm tra cấu hình container, phân quyền hạ tầng, mã hóa kết nối và khả năng truy cập tài nguyên theo môi trường triển khai.

### 9.3. Quan sát và vận hành

Việc quan sát hệ thống phải cho phép xác định tốc độ nhận GPS, độ trễ API, lượng thông điệp chờ xử lý, số lần lỗi/retry, trạng thái DLQ, lỗi Backend và tình trạng dịch vụ. Khi có một sự kiện được gửi qua nhiều thành phần, thông tin định danh tương ứng phải đủ để đối chiếu log hoặc trace của luồng đó.

Kiểm thử triển khai bao gồm build image, start/stop container, áp dụng migrations, kiểm tra `/health` và `/health/db`, smoke test nghiệp vụ và khôi phục phiên bản chạy ổn định khi quy trình triển khai thất bại.

## 10. Tổ chức và tự động hóa kiểm thử

### 10.1. Quy trình kiểm tra mã nguồn

Các lệnh sau thực hiện trong đúng thư mục ứng dụng, với dependencies được cài từ lockfile:

```bash
# apps/core-api
npm ci
npm run build
npm test

# apps/frontend
npm ci
npm run lint
npm run build
```

Đối với pipeline GPS/Tracking, sử dụng cấu hình test cách ly:

```bash
# apps/core-api – cấu hình có GPS/Tracking
npm run typecheck
npm test
docker compose -f test/compose.yaml up -d --wait
npm run test:integration:gps
npm run test:e2e:gps
docker compose -f test/compose.yaml down
```

Các bước browser E2E yêu cầu dependencies của frontend và Playwright Chromium đã được cài đặt. Việc kiểm thử với production API/Worker containers dùng thêm `test/compose.containers.yaml` và cấu hình runner tương ứng.

### 10.2. Thực thi theo thứ tự

1. Kiểm tra tĩnh, build, lint và Unit Test.
2. Khởi tạo hạ tầng test, áp dụng migration và seed dữ liệu kiểm thử.
3. Chạy API/Contract Test và Integration Test.
4. Chạy End-to-End Test với frontend, API, Broker và Workers.
5. Thực hiện Security, Failure/Recovery và Performance Test trên môi trường cách ly phù hợp.
6. Đối chiếu kết quả Database/Queue, tổng hợp báo cáo và xác nhận tiêu chí chấp nhận.

Các bài thử phá hoại (kill container, xóa cache, ngắt Broker, tạo tải cực đại) không chạy đồng thời với các bài đo độ trễ chuẩn hoặc môi trường dùng chung có dữ liệu cần bảo toàn.

## 11. Truy vết yêu cầu và tiêu chí nghiệm thu

### 11.1. Mã hóa Test Case

- `TC-UC01-01` ... `TC-UC08-nn`: kiểm thử chức năng nghiệp vụ.
- `TC-ETA-nn`: kiểm thử ETA theo quy tắc.
- `TC-INT-nn`: kiểm thử phối hợp API, Database, Broker và Worker.
- `TC-FT-nn`: kiểm thử lỗi, khôi phục và đồng bộ dữ liệu.
- `TC-SEC-nn`: kiểm thử xác thực, phân quyền và bảo vệ dữ liệu.
- `TC-NFR-nn`: kiểm thử các chỉ tiêu phi chức năng.

Mỗi Test Case phải có: mã ID, mã yêu cầu, mục đích, tiền điều kiện, dữ liệu đầu vào, các bước, kết quả mong đợi, loại kiểm thử và bằng chứng thực thi. Khi một yêu cầu có nhiều trạng thái hoặc ranh giới dữ liệu, phải tách thành các Test Case độc lập để có kết quả rõ ràng.

### 11.2. Ma trận bao phủ tối thiểu

| Yêu cầu | Nhóm kiểm thử | Bằng chứng ưu tiên |
|---|---|---|
| UC01–UC03 | API, Business Rules, RBAC, Transaction, Idempotency | HTTP response, truy vấn DB, lịch sử và Outbox |
| UC04 | GPS Contract, Integration, Fault Tolerance | HTTP 202/4xx/5xx, message, PostGIS, Redis |
| UC05 | API, SSE, Browser E2E, Security | Snapshot, stream event, bản đồ, reconnect |
| UC06 | API, History, Access Control | Kết quả phân trang, thứ tự lịch sử, đối chiếu DB |
| UC07 | Business Rules, State Machine, Time Boundary | Lý do thất bại, điều kiện trễ, lịch sử sự kiện |
| UC08 | Messaging, Mock Provider, Retry/DLQ | Event, message ACK/retry/DLQ, log gửi thông báo |
| NFR01–NFR05 | Load, Latency, Event Freshness | Báo cáo thông lượng, phân vị độ trễ, tỷ lệ xử lý |
| NFR06–NFR10 | Reliability, Recovery | Thời điểm xảy ra lỗi/khôi phục, so sánh dữ liệu |
| NFR11 và các NFR vận hành | Deployment, Monitoring, FinOps | Cấu hình tài nguyên, metrics, báo cáo chi phí |

### 11.3. Điều kiện bắt đầu kiểm thử

- Các hợp đồng API và dữ liệu cần dùng trong phạm vi kiểm thử được xác định rõ.
- Môi trường và dependencies của bài thử có thể khởi động, kiểm tra sức khỏe và khôi phục về trạng thái xác định.
- Dữ liệu thử nghiệm, JWT thử nghiệm và các tham số thời gian có thể tái lập.
- Có phương pháp quan sát kết quả ở cả API và các kho dữ liệu/broker khi kiểm thử luồng bất đồng bộ.

### 11.4. Điều kiện chấp nhận kết quả

- Tất cả Acceptance Criteria bắt buộc của UC01–UC08 được gắn với Test Case và có kết quả tương ứng.
- Các luồng nghiệp vụ end-to-end bắt buộc thực hiện đúng, không có lỗi nghiêm trọng làm mất dữ liệu hoặc cho phép truy cập trái quyền.
- Không còn lỗi mức **Blocker** hoặc **Critical** trong phạm vi nghiệm thu; các lỗi còn lại phải được đánh giá ảnh hưởng rõ ràng.
- Các chỉ tiêu định lượng NFR đạt ngưỡng ở môi trường đo đã xác định; kết quả không đạt phải được ghi nhận theo số liệu thực tế, không thay bằng nhận định chủ quan.
- Các kịch bản mất mạng, dữ liệu trùng, Consumer bị lỗi và Notification Provider lỗi có bằng chứng xác nhận xử lý theo yêu cầu.
- Kết quả kiểm thử có thể tái lập bằng cấu hình, dữ liệu đầu vào, lệnh thực hiện và phiên bản phần mềm được lưu cùng báo cáo.

## 12. Ghi nhận kết quả và quản lý lỗi

Bằng chứng Backend đã nghiệm thu trước cập nhật tài liệu PR15:

| Checkpoint | Kết quả | Phạm vi |
|---|---|---|
| PR15.6b.5g | Unit **216/216**, Core Integration **55/55**, Lifecycle **8/8**, tổng **279/279**. Shutdown Remediation **15/15** tiêu chí. | Mock provider, PostgreSQL/PostGIS disposable và signal mô phỏng qua IPC trên Windows. |
| PR15.6b.6 | Build, Typecheck, Integration Typecheck đạt. Dispatch Integration **16/16**. Seed Script DoD **10/10**. | Retest sau khi xóa seed. Không cộng lại 16 case vào 279. Không còn thấy database disposable hoặc session liên quan trong lượt audit. |

`P0001` do cố ý tiêm lỗi ghi Outbox để kiểm chứng rollback. `23514` xuất hiện ở ca weight dương bị làm tròn về 0 và vi phạm constraint. Khi assertion đạt, lỗi DB chủ đích là bằng chứng nhánh lỗi đã được thực thi. Kết quả regression cuối b.7 sẽ ghi riêng sau khi chạy. Bằng chứng trên không xác nhận frontend, GPS/Notification integration, real provider, Cloud hay toàn bộ NFR.

Một số module Core hiện vẫn log lỗi PostgreSQL thô và một số unit test có thể nạp cấu hình `.env` qua module hiện hữu. Đây là các hạn chế cần xử lý riêng. Fixture HTTP/DB và lifecycle có ranh giới cô lập của chúng.

### Kết quả kiểm thử Business History UC06

Các lượt kiểm thử độc lập chạy trên nhánh `feature/core-delivery-history` với HEAD nền `adb42f51b336fdbd9d84c8d035b7f3bad8081f89`. Đối tượng kiểm thử là working tree chưa commit. Lượt RED gồm suite mới trước các sửa đổi Backend. Lượt GREEN bổ sung ba sửa đổi Backend, giữ nguyên suite. Lượt hồi quy đầy đủ chạy trên working tree UC06 đã sửa. Môi trường kiểm thử là Windows với PowerShell, ứng dụng Express thực tế trên cổng loopback tạm thời, PostgreSQL/PostGIS disposable tại `127.0.0.1:55433`, tài khoản và dữ liệu giả lập. Fixture Business History tắt Geocoding và không khởi động worker nền. [Ma trận test UC06](Test-Cases.md#26-lịch-sử-giao-hàng--uc06) · [Fixture HTTP/DB](../../apps/core-api/test/helpers/core-integration.ts#L60)

| Lượt | Lệnh và bằng chứng | Kết quả |
|---|---|---|
| RED — C1.2.2b | Integration typecheck PASS. Lệnh runtime bên dưới được đối chiếu từ đầu ra terminal của người thực thi. | **18 subtest thực tế, 12 PASS, 6 FAIL dự kiến**, 0 lỗi ngoài dự kiến. Node runner báo **19 test, 12 PASS, 7 FAIL** vì tính cả parent thất bại. 0 cancelled, skipped hoặc todo. **3235.3653 ms**. |
| GREEN — C1.2.2d | `npm.cmd run typecheck` và `npm.cmd run typecheck:integration:core` đều PASS. Lượt GREEN dùng cùng lệnh runtime. | **18/18 subtest thực tế PASS**. Node runner báo **19/19 PASS**, gồm parent. 0 fail, cancelled, skipped hoặc todo. **2484.6076 ms**. |

Lệnh runtime dùng cho cả RED và GREEN tại `apps/core-api`:

```powershell
.\node_modules\.bin\tsx.cmd --test --test-concurrency=1 --test-reporter=spec test/delivery-history.integration.ts
```

Sáu subtest chuyển từ FAIL dự kiến sang PASS gồm bốn ca Customer/Driver có UUID viết hoa hoặc trộn hoa/thường (`DH-F02`), một ca percent encoding sai phải trả JSON 400 (`DH-F03`), và một ca log lỗi query phải loại bỏ dữ liệu lỗi gốc (`DH-F04`). Kết quả này xác nhận phạm vi Business History `DH-AC-01`–`DH-AC-10` và `DH-AC-13`. Việc chỉnh `reason` trong OpenAPI (`DH-F05`) được xác minh bằng kiểm tra schema tĩnh tại C1.2.2e.1.

#### Hồi quy đầy đủ Backend — C1.2.2e.2

| Lệnh tại `apps/core-api` | Kết quả độc lập | Thời lượng đã ghi |
|---|---|---|
| `npm.cmd run build` | PASS | |
| `npm.cmd run typecheck` | PASS | |
| `npm.cmd run typecheck:integration:core` | PASS | |
| `npm.cmd test` | **216/216 PASS** | **1088.6737 ms** |
| `npm.cmd run test:integration:core` | **74/74 PASS** | **10208.4402 ms** |
| `node --import tsx --test --test-concurrency=1 --test-reporter=spec test/geocoding-entrypoint.lifecycle.ts` theo [Deployment Guide](../operations/Deployment-Guide.md#63-core-httpdb-và-lifecycle-cô-lập) | **8/8 PASS** | **28160.4208 ms** |
| Tổng ba suite theo Node runner | **298/298 PASS** | **39457.5353 ms** |

Core Integration chạy `shipments.integration.ts`, `dispatch.integration.ts`, `status.integration.ts`, `geocoding.integration.ts` và `delivery-history.integration.ts`. Suite History đóng góp **19 test** gồm 18 subtest và parent, giải thích mức tăng từ baseline lịch sử **279/279** tại `PR15.6b.5g` lên **298/298**. Tổng này đã bao gồm History trong lượt Core Integration và không cộng thêm lượt GREEN riêng. Cả ba suite có 0 fail, cancelled, skipped hoặc todo. `P0001` và `23514` là chẩn đoán dự kiến từ ca tiêm lỗi Outbox và ca vi phạm ràng buộc làm tròn trọng lượng. Các ca tương ứng đều PASS.

Kiểm tra dọn tài nguyên tại C1.2.2f.1 dùng kết nối PostgreSQL chỉ đọc sau khi xác minh danh tính fixture. Không còn database disposable hoặc session theo quy ước của Core, History và lifecycle. Không tìm thấy thư mục tạm theo tiền tố của lifecycle, tiến trình Node đang chạy hoặc listener TCP do Node sở hữu tại thời điểm kiểm tra. Windows từ chối truy vấn CIM, nên chi tiết dòng lệnh tiến trình không được xác minh qua CIM. Dịch vụ PostgreSQL/PostGIS fixture vẫn được giữ lại.

Nghiệm thu toàn bộ UC06 còn phụ thuộc vào kiểm chứng cây tích hợp PR15, quyết định hợp đồng và bằng chứng GPS Journey của SV02 (`DH-AC-11`, `DH-AC-12`, `TC-UC06-05`), và Frontend History Timeline của SV04. Tích hợp Notification thực hiện sau khi PR15 merge.

### Kết quả kiểm thử Failed Delivery UC07

Ngày 10/12/2026, người dùng kiểm thử độc lập working tree chưa commit trên nhánh `feature/core-delivery-exceptions`, với HEAD nền `5b5d211c962f4fa5c8933a2b24d442c04c6d3513`. Kết quả áp dụng cho Backend Failed Delivery cục bộ. [Ma trận hồi quy UC07](Test-Cases.md#27-ngoại-lệ-giao-hàng--uc07)

| Phạm vi | Kiểm tra tại `apps/core-api` | Kết quả | Thời lượng |
|---|---|---|---|
| Có mục tiêu | `npm.cmd run typecheck:integration:core` | PASS | |
| Có mục tiêu | [Status integration](../../apps/core-api/test/status.integration.ts#L8) | **13/13 PASS** | **3378.4101 ms** |
| Hồi quy đầy đủ | `npm.cmd run build` | PASS | |
| Hồi quy đầy đủ | `npm.cmd run typecheck` | PASS | |
| Hồi quy đầy đủ | `npm.cmd test` | **216/216 PASS** | **1208.669 ms** |
| Hồi quy đầy đủ | `npm.cmd run test:integration:core` | **76/76 PASS** | **10541.0197 ms** |
| Hồi quy đầy đủ | [Geocoding entry-point lifecycle](../operations/Deployment-Guide.md#63-core-httpdb-và-lifecycle-cô-lập) | **8/8 PASS** | **27875.6046 ms** |
| Tổng ba suite hồi quy | Node test runner | **300/300 PASS** | |
| Kiểm tra tĩnh | `git diff --check` | PASS | |

Số đếm của Node gồm cả parent test. Lượt Status riêng có 12 subtest và một parent. Hồi quy đầy đủ tăng từ **298/298** của Business History lên **300/300** nhờ hai subtest Status mới. Lượt Status riêng không được cộng lại vào tổng. Hồi quy đầy đủ có 0 fail, cancelled, skipped hoặc todo.

Status và Core Integration gọi HTTP với PostgreSQL/PostGIS cô lập. Unit test được ghi riêng. Geocoding dùng mock provider. [Ca lifecycle nhận signal mô phỏng nhiều lần](../../apps/core-api/test/geocoding-entrypoint.lifecycle.ts#L490) xác nhận runtime, service, pool Geocoding và pool Core được dọn đúng một lần mỗi thành phần, không có fatal rejection và tiến trình thoát với mã 0.

Trước khi nghiệm thu phát hành, cây tích hợp cuối phải chứa `DE-F01` và được xác minh lại. Late Risk và Overdue thuộc C1.2.4. Nghiệm thu GPS, Frontend, Notification và triển khai Cloud vẫn theo các luồng tích hợp riêng.

### Kết quả kiểm thử ETA và đánh giá trễ

Ngày 10/12/2026, người dùng kiểm thử độc lập working tree chưa commit trên nhánh `feature/core-delivery-exceptions`, HEAD `ae882d7b568d5a6c97072b49250180fdd572d503`. Kết quả này áp dụng cho Backend cục bộ, kèm ba sửa đổi Failed Delivery đã được chấp nhận. [Đối chiếu Acceptance Criteria](Test-Cases.md#đối-chiếu-kiểm-thử-backend-eta-và-đánh-giá-trễ)

| Phạm vi | Kiểm tra tại `apps/core-api` | Kết quả | Thời lượng |
|---|---|---|---|
| Có mục tiêu | Typecheck integration | PASS | |
| Có mục tiêu | ETA calculator unit | **4/4 PASS** | |
| Có mục tiêu | Late delivery unit | **6/6 PASS** | |
| Có mục tiêu | Shipment HTTP/PostGIS | **18/18 PASS** | |
| Tổng có mục tiêu | Node test runner | **28/28 PASS** | **3803.2799 ms** |
| Hồi quy đầy đủ | Build và production typecheck | PASS | |
| Hồi quy đầy đủ | Unit | **220/220 PASS** | **3303.5911 ms** |
| Hồi quy đầy đủ | Core integration | **77/77 PASS** | **20599.6193 ms** |
| Hồi quy đầy đủ | Geocoding entry-point lifecycle | **8/8 PASS** | **32458.5789 ms** |
| Tổng hồi quy đầy đủ | Node test runner | **305/305 PASS** | **56361.7893 ms** |
| Kiểm tra tĩnh | `git diff --check` | PASS | |

Số đếm của Node gồm parent test. Lượt có mục tiêu được ghi riêng. Hồi quy đầy đủ tăng từ 300 lên 305 so với bằng chứng Failed Delivery, gồm bốn unit ETA và một subtest Shipment đọc ETA/đánh giá trễ. Số fail, cancelled, skipped và todo đều bằng 0.

Unit ETA dùng thời điểm xác định. HTTP/PostGIS dùng bản ghi GPS fixture đã commit. Geocoding dùng mock provider. [Ca nhận signal nhiều lần](../../apps/core-api/test/geocoding-entrypoint.lifecycle.ts#L490) xác nhận runtime, service, pool Geocoding và pool Core mỗi thành phần được dọn đúng một lần, không có fatal rejection và tiến trình thoát mã 0.

Chờ kiểm chứng GPS ingestion thật đến ETA trên cây tích hợp PR15 Backend/GPS/Frontend và xác nhận ETA trên Tracking REST/SSE với SV02. SV04 còn phần hiển thị hạn cam kết, ETA, cờ trễ, Business History và ngoại lệ. Late Risk Notification thuộc UC08. Notification v2, C3 nghiệm thu cục bộ toàn hệ thống, C4 AI ETA và Stage D triển khai Cloud vẫn mở. Các lượt kiểm thử trên ghi nhận hành vi chức năng, chưa đo độ chính xác ETA hoặc hiệu năng.

Một lượt thực thi Test Case được ghi nhận với các trường: `Test Case ID`, phiên bản ứng dụng, môi trường, thời gian chạy, dữ liệu đầu vào, kết quả thực tế, trạng thái `PASS`/`FAIL`/`BLOCKED`, bằng chứng và mã lỗi liên quan (nếu có).

Các mức độ lỗi được phân loại như sau:

| Mức độ | Ý nghĩa |
|---|---|
| Blocker | Không thể thực hiện luồng nghiệp vụ hoặc kiểm thử cốt lõi; mất dữ liệu nghiêm trọng |
| Critical | Vi phạm phân quyền, sai trạng thái nghiệp vụ hoặc mất/nhân đôi tác động không thể chấp nhận |
| Major | Chức năng quan trọng sai nhưng có cách khắc phục tạm thời |
| Minor | Lỗi không ảnh hưởng đến tính đúng của luồng chính; có phương án xử lý phù hợp |

Khi sửa lỗi, chạy lại Test Case thất bại và kiểm thử hồi quy các chức năng có thể bị ảnh hưởng. Bằng chứng kiểm thử gồm log, kết quả truy vấn dữ liệu, phản hồi API, kết quả công cụ kiểm thử, metrics hoặc ảnh màn hình khi cần chứng minh hành vi giao diện. Dữ liệu nhạy cảm phải được ẩn trước khi lưu bằng chứng.
