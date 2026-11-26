# SYSTEM ARCHITECTURE – LOGISTICS & DELIVERY PLATFORM

## 1. Tổng quan kiến trúc

Logistics & Delivery Platform được thiết kế theo kiến trúc **Hybrid Modular Monolith kết hợp Event-Driven Workers**. Hệ thống quản lý vòng đời vận đơn, điều phối tài xế, tiếp nhận vị trí GPS, theo dõi giao hàng gần thời gian thực, lưu lịch sử, xử lý ngoại lệ và gửi thông báo cho khách hàng.

Kiến trúc phân tách hai loại công việc có đặc tính khác nhau:

- **Xử lý nghiệp vụ đồng bộ:** tạo vận đơn, phân công tài xế, chuyển trạng thái, kiểm tra quyền và tra cứu dữ liệu. Các thay đổi nghiệp vụ được quản lý trong Core API và lưu bằng giao dịch PostgreSQL.
- **Xử lý sự kiện bất đồng bộ:** tiếp nhận và xử lý GPS, phân phối sự kiện thay đổi vận đơn, duy trì dữ liệu vị trí hiện tại và gửi thông báo. RabbitMQ điều phối các sự kiện bền vững; các worker đảm nhiệm công việc nền.

Trong mô hình này, một *module* là ranh giới chức năng bên trong ứng dụng, còn một *process* là đơn vị thực thi có thể khởi chạy độc lập. Việc tách module không đồng nghĩa với việc tạo microservice riêng.

## 2. Sơ đồ kiến trúc tổng thể

```mermaid
flowchart LR
    USER["Customer / Driver / Dispatcher / Admin"]
    SIM["Driver GPS Simulator"]
    PROVIDER["Notification Provider / Mock"]
    ROUTE["Dịch vụ bản đồ và tuyến đường"]

    subgraph SYSTEM["Logistics & Delivery Platform"]
        direction LR
        WEB["React Web App"]
        NGINX["Nginx Web Server / API Proxy"]
        CORE["Core API<br/>Shipment, Dispatch, Status, History<br/>GPS Ingestion, Tracking Read, SSE"]
        OUTBOX["Outbox Publisher"]
        GPSWORKER["GPS Tracking Worker"]
        NOTIFY["Notification Worker"]
        MQ["RabbitMQ<br/>Topic Exchange và Queues"]
        DB[("PostgreSQL + PostGIS<br/>Business Data / History / Outbox")]
        REDIS[("Redis<br/>Geo / Live Cache / Pub-Sub")]
    end

    USER --> WEB
    WEB <-->|REST / SSE| NGINX
    NGINX -->|REST API| CORE
    CORE -->|SSE qua proxy| NGINX
    SIM -->|GPS batch REST| CORE
    CORE <-->|Business transaction / Query| DB
    CORE <-->|Tracking snapshot / Pub-Sub| REDIS

    CORE -->|Confirmed GPS publish| MQ
    MQ -->|GPS event| GPSWORKER
    GPSWORKER -->|History / Latest ledger| DB
    GPSWORKER -->|Geo update và Pub-Sub| REDIS

    OUTBOX <-->|Claim / Update outbox| DB
    OUTBOX -->|Confirmed business event| MQ
    MQ -->|Shipment event| NOTIFY
    NOTIFY -->|Send notification| PROVIDER
    WEB -->|Map tiles / Route query| ROUTE
```

Các kênh trong sơ đồ có vai trò khác nhau: RabbitMQ phân phối sự kiện qua hàng đợi; Redis Pub/Sub phát cập nhật vị trí cho các kết nối SSE; PostgreSQL duy trì dữ liệu bền vững. Redis Pub/Sub không thay thế RabbitMQ và cũng không được sử dụng làm nơi lưu lịch sử GPS.

## 3. Các thành phần của hệ thống

### 3.1. React Web Application và Nginx

Ứng dụng Web sử dụng React và TypeScript, cung cấp giao diện dựa trên vai trò:

- **Customer:** tạo vận đơn, xem trạng thái, theo dõi tài xế và tra cứu lịch sử được phép truy cập.
- **Driver:** thao tác với vận đơn được phân công và gửi dữ liệu vị trí qua ứng dụng hoặc chương trình mô phỏng.
- **Dispatcher:** quản lý danh sách vận đơn, phân công tài xế và giám sát giao hàng.
- **Administrator:** truy cập các chức năng quản trị và giám sát theo quyền được cấp.

Nginx phân phối ứng dụng web và chuyển tiếp đường dẫn `/api/` đến Core API. Kết nối SSE sử dụng HTTP streaming và phải được cấu hình để không bị proxy buffering làm chậm cập nhật. Giao diện bản đồ sử dụng Leaflet; việc lấy bản đồ nền và thông tin tuyến đường có thể sử dụng OpenStreetMap/OSRM. Các dịch vụ bản đồ này không phải nguồn dữ liệu chuẩn của vận đơn hoặc GPS.

### 3.2. Core API – Modular Monolith

Core API sử dụng Node.js, TypeScript và Express. Các chức năng được tổ chức thành module trong cùng ranh giới ứng dụng và sử dụng PostgreSQL làm nguồn dữ liệu nghiệp vụ chuẩn.

| Module chức năng | Trách nhiệm |
|---|---|
| Shipment Management | Tạo và truy vấn vận đơn, quản lý mã theo dõi, thông tin gửi/nhận và trạng thái hiện tại |
| Dispatch | Kiểm tra điều kiện phân công, tài xế khả dụng, quyền điều phối và cập nhật tài xế phụ trách |
| Shipment Status | Kiểm soát chuyển trạng thái theo State Machine, phiên bản dữ liệu và lịch sử thay đổi |
| Delivery History | Truy vấn lịch sử nghiệp vụ và dữ liệu hành trình GPS theo phạm vi được phép |
| Delivery Exceptions | Ghi nhận lý do giao thất bại, đánh giá trễ hạn và nguy cơ giao trễ |
| GPS Ingestion | Xác thực tài xế, kiểm tra payload GPS theo lô và gửi sự kiện vào RabbitMQ |
| Tracking Read & SSE | Trả về trạng thái/vị trí mới nhất và cung cấp kênh cập nhật liên tục tới trình duyệt |
| Identity & Access | Xác minh JWT, phân quyền theo vai trò và kiểm tra quyền trên từng vận đơn |

GPS Ingestion và Tracking Read/SSE là các module HTTP được gắn vào Core API. Chúng có trách nhiệm nghiệp vụ riêng nhưng **không đòi hỏi một HTTP service độc lập** trong kiến trúc ứng dụng này.

### 3.3. Outbox Publisher

Outbox Publisher là tiến trình nền riêng sử dụng cùng mã nguồn Core Backend, truy xuất bảng `outbox_messages` và phát sự kiện nghiệp vụ tới RabbitMQ. Tiến trình này:

1. Đọc các bản ghi đang chờ phát bằng cơ chế khóa tránh tranh chấp giữa nhiều publisher.
2. Kiểm tra cấu trúc thông điệp và gửi tới exchange tương ứng với routing key đã định nghĩa.
3. Chờ RabbitMQ xác nhận bằng Publisher Confirm.
4. Cập nhật trạng thái thông điệp đã phát hoặc áp dụng lịch gửi lại khi phát thất bại.

Outbox Publisher chỉ bảo đảm việc chuyển sự kiện **từ database tới broker**. Việc gửi thông báo đến khách hàng là trách nhiệm của Notification Worker, với cơ chế retry riêng.

### 3.4. GPS Tracking Worker

GPS Tracking Worker tiêu thụ sự kiện vị trí từ RabbitMQ, xử lý theo lô và duy trì hai loại dữ liệu:

- **Dữ liệu bền vững:** bản ghi GPS đã xử lý, lịch sử hành trình và vị trí mới nhất theo tài xế trong PostgreSQL/PostGIS.
- **Dữ liệu phục vụ trực tiếp:** vị trí mới nhất được chiếu sang Redis Geo/Hash để đọc nhanh và phát qua Redis Pub/Sub.

Worker sử dụng định danh sự kiện để chống trùng, so sánh thời gian ghi nhận và số thứ tự để chống ghi đè vị trí mới bằng GPS cũ. Khi gửi bù dữ liệu offline, sự kiện hợp lệ được đưa vào lịch sử nhưng chỉ sự kiện mới hơn mới làm thay đổi vị trí hiện tại.

Việc ghi dữ liệu bền vững và cập nhật Redis không thuộc một transaction phân tán. PostgreSQL duy trì bản ghi vị trí chuẩn để có thể tạo lại dữ liệu nóng; việc nhận lại thông điệp sau sự cố cho phép thực hiện lại bước đồng bộ Redis mà không tạo bản ghi lịch sử trùng lặp.

### 3.5. Notification Worker

Notification Worker nhận sự kiện vận đơn từ RabbitMQ, xác định thông báo cần gửi và gọi Notification Provider (Email, Webhook hoặc dịch vụ giả lập). Các trách nhiệm bao gồm:

- Xác định loại thông báo theo sự kiện và thông tin người nhận.
- Chống tạo/gửi thông báo trùng lặp khi có redelivery.
- Thử gửi lại các lỗi tạm thời theo chính sách backoff có giới hạn.
- Chuyển các thông điệp không thể xử lý thành công vào Dead-Letter Queue (DLQ) để theo dõi và xử lý tiếp.

Lỗi của Notification Provider không được đảo ngược giao dịch thay đổi trạng thái vận đơn đã commit.

## 4. Giao tiếp và phân phối sự kiện

### 4.1. Giao tiếp đồng bộ

| Giao tiếp | Giao thức | Mục đích |
|---|---|---|
| Web App → Core API | HTTPS/REST qua reverse proxy | Thao tác và truy vấn nghiệp vụ |
| Driver/Simulator → GPS Ingestion | HTTPS/REST | Gửi một hoặc nhiều điểm GPS |
| Core API → PostgreSQL | PostgreSQL protocol | Transaction, kiểm tra phiên bản và truy vấn dữ liệu |
| Tracking Read → Redis/PostgreSQL | Redis protocol / SQL | Lấy vị trí mới nhất, fallback lịch sử khi cache không có |
| Core API → Web App | SSE qua HTTP streaming | Phát snapshot/trạng thái gần thời gian thực |
| Notification Worker → Provider | Giao thức do provider hỗ trợ | Gửi thông báo và nhận kết quả |

Mọi API có dữ liệu riêng tư phải xác minh danh tính và quyền truy cập. Trình duyệt có thể dùng `fetch` streaming với Bearer Token cho SSE, thay vì đưa token vào URL.

### 4.2. Giao tiếp bất đồng bộ qua RabbitMQ

RabbitMQ sử dụng topic exchange `logistics.events`. Những luồng sự kiện có routing key và hàng đợi riêng phù hợp trách nhiệm xử lý.

| Nhóm sự kiện | Routing key | Queue / consumer | Ý nghĩa |
|---|---|---|---|
| Tạo vận đơn | `shipment.created` | `logistics.notifications` | Thông báo sự kiện tạo vận đơn |
| Phân công tài xế | `shipment.assigned` | `logistics.notifications` | Thông báo sự kiện phân công |
| Thay đổi trạng thái | `shipment.status.changed` | `logistics.notifications` | Thông báo cập nhật trạng thái |
| Ghi nhận vị trí GPS | `driver.location.recorded` | `tracking.locations` / GPS Tracking Worker | Xử lý sự kiện tọa độ |

Queue `logistics.notifications` nhận nhóm sự kiện vận đơn qua binding `shipment.#`. Queue `tracking.locations` nhận sự kiện GPS theo routing key chuyên biệt; các queue retry `tracking.locations.retry.*` và queue `tracking.locations.dead` phục vụ xử lý lỗi GPS.

Sự kiện nghiệp vụ vận đơn sử dụng envelope có các trường `eventId`, `eventType`, `schemaVersion`, `shipmentId`, `shipmentVersion`, `occurredAt` và `data`. Sự kiện GPS sử dụng cấu trúc phù hợp dữ liệu định vị gồm `eventId`, `driverId`, `shipmentId`, `receivedAt` cùng các trường tọa độ, thời gian và số thứ tự trong `data`.

RabbitMQ được cấu hình hàng đợi bền vững và xác nhận publish. Việc giao lại thông điệp có thể xảy ra; hệ thống sử dụng **at-least-once delivery kết hợp idempotent processing**, không giả định message chỉ được nhận đúng một lần.

### 4.3. Kênh realtime qua Redis Pub/Sub và SSE

GPS Tracking Worker cập nhật Redis bằng thao tác so sánh và ghi nguyên tử; sau khi vị trí mới hợp lệ được ghi, Redis phát thông tin qua kênh `tracking:updates`.

Core API đăng ký nhận cập nhật, phân phối đến các kết nối SSE theo vận đơn và quyền truy cập. Mỗi kết nối nhận snapshot ban đầu, các bản cập nhật và heartbeat. Khi kết nối bị gián đoạn, client kết nối lại và lấy snapshot mới nhất. Core API cũng có cơ chế đọc lại snapshot để khôi phục cập nhật có thể bỏ lỡ trong Redis Pub/Sub.

Redis Pub/Sub không lưu message cho subscriber vắng mặt. Vì vậy, khả năng khôi phục dựa trên **snapshot từ Redis/PostgreSQL**, không dựa trên việc phát lại Pub/Sub.

## 5. Kiến trúc dữ liệu

### 5.1. PostgreSQL và PostGIS

PostgreSQL là nguồn dữ liệu bền vững cho nghiệp vụ và lịch sử. PostGIS cung cấp kiểu dữ liệu và phép truy vấn địa lý để lưu hành trình GPS và thông tin tọa độ.

| Bảng | Vai trò trong kiến trúc |
|---|---|
| `users` | Danh tính, vai trò và trạng thái tài khoản |
| `drivers` | Hồ sơ tài xế và trạng thái sẵn sàng |
| `shipments` | Thông tin, phân công, trạng thái và phiên bản vận đơn |
| `shipment_events` | Lịch sử sự kiện nghiệp vụ, hỗ trợ truy vết |
| `driver_location_history` | Lịch sử GPS theo tài xế/vận đơn, được tổ chức theo thời gian |
| `outbox_messages` | Sự kiện nghiệp vụ chờ phát tới RabbitMQ |
| `gps_processed_events` | Sổ ghi nhận định danh GPS đã xử lý, chống trùng trên toàn bộ lịch sử |
| `driver_latest_locations` | Bản ghi bền vững của vị trí mới nhất, phục vụ khôi phục Redis |

Việc chống trùng GPS bằng `gps_processed_events` tránh phụ thuộc hoàn toàn vào unique index của bảng lịch sử được phân vùng theo thời gian.

### 5.2. Redis Geo và dữ liệu nóng

Redis phục vụ dữ liệu vị trí đang hoạt động, truy vấn không gian và phát sự kiện cập nhật trực tiếp. Các cấu trúc trọng yếu gồm:

- `tracking:driver:<driverId>`: dữ liệu vị trí mới nhất của một tài xế cùng thời gian/số thứ tự.
- `drivers:active_locations`: tập hợp Geo cho phép tìm tài xế theo bán kính.
- `tracking:updates`: kênh Pub/Sub phục vụ SSE.

Thông tin trong Redis là **projection** của dữ liệu GPS bền vững. Khi dữ liệu cache bị mất hoặc quá cũ, hệ thống có thể truy vấn PostgreSQL và tạo lại projection. Quyết định cập nhật vị trí hiện tại phải xét thời gian ghi nhận GPS, không chỉ thời điểm message được xử lý.

### 5.3. Tính nhất quán và sở hữu dữ liệu

- Mọi chuyển trạng thái vận đơn được kiểm soát bởi transaction PostgreSQL và State Machine.
- `expectedVersion` hỗ trợ phát hiện ghi đồng thời; `Idempotency-Key` ngăn thực hiện lặp cùng một lệnh nghiệp vụ.
- Vận đơn, lịch sử sự kiện và Outbox liên quan được ghi nguyên tử trong cùng transaction.
- GPS history và sổ chống trùng được ghi nhất quán trong PostgreSQL; dữ liệu Redis được cập nhật theo phép chiếu có thể thực hiện lại.
- Các consumer phải nhận diện sự kiện đã xử lý trước khi tạo tác động phụ không thể lặp an toàn.

## 6. Các luồng nghiệp vụ chủ đạo

### 6.1. Tạo vận đơn, phân công và chuyển trạng thái

1. Người dùng gửi lệnh tới Core API qua giao diện Web.
2. Core API xác minh JWT, quyền truy cập, dữ liệu đầu vào và các điều kiện nghiệp vụ.
3. Với lệnh thay đổi dữ liệu, Core API thực hiện transaction cập nhật `shipments`, ghi `shipment_events` và tạo `outbox_messages`.
4. Khi transaction commit thành công, Core API phản hồi kết quả nghiệp vụ.
5. Outbox Publisher phát event qua RabbitMQ; các consumer thực hiện tác vụ nền độc lập.

Vòng đời vận đơn được kiểm soát theo các trạng thái `CREATED`, `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, `DELIVERED` và `FAILED_DELIVERY`. Trạng thái chỉ được chuyển theo các cạnh hợp lệ của State Machine.

### 6.2. Tiếp nhận GPS và đồng bộ ngoại tuyến

1. Tài xế hoặc Simulator tạo sự kiện GPS có `eventId`, tọa độ, `sequenceNumber` và `recordedAt`.
2. Nếu không có mạng, thiết bị/Simulator giữ các điểm GPS trong bộ đệm cục bộ. Khi kết nối phục hồi, dữ liệu được gửi lại theo các lô có giới hạn kích thước.
3. Core GPS Ingestion xác thực tài xế, kiểm tra dữ liệu và mối liên hệ với vận đơn, sau đó publish tới RabbitMQ và xác nhận tiếp nhận khi publish thành công.
4. GPS Worker nhận event, kiểm tra trùng lặp và ghi lịch sử/vị trí mới nhất bền vững trong PostgreSQL.
5. Worker chiếu vị trí mới nhất sang Redis; các vị trí mới hợp lệ được phát qua Pub/Sub tới kênh SSE.

Các điểm GPS đến muộn có thể bổ sung lịch sử mà không được thay thế vị trí hiện tại mới hơn.

### 6.3. Theo dõi vận đơn gần thời gian thực

1. Client yêu cầu tracking snapshot theo mã vận đơn nội bộ và quyền truy cập.
2. Core API lấy trạng thái vận đơn từ PostgreSQL; vị trí lấy từ Redis hoặc truy vấn lịch sử bền vững khi cần.
3. Client mở kết nối SSE để nhận snapshot và các cập nhật GPS.
4. Khi dữ liệu GPS cũ quá ngưỡng freshness, giao diện hiển thị thời điểm cập nhật gần nhất và trạng thái vị trí cũ.
5. Nếu SSE bị ngắt, client kết nối lại và đồng bộ snapshot, không giả định đã nhận đủ tất cả các message Pub/Sub trung gian.

Việc vẽ bản đồ và tuyến đường tham khảo nằm ở Frontend; dịch vụ định tuyến ngoài chỉ cung cấp thông tin tuyến đường, không quyết định trạng thái vận đơn.

### 6.4. Ngoại lệ và thông báo

Khi tài xế báo giao hàng thất bại, Core API kiểm tra trạng thái và ghi lý do trong lịch sử nghiệp vụ. Đánh giá giao trễ sử dụng thời hạn cam kết và dữ liệu ETA phù hợp, không chuyển trạng thái vận đơn thành `FAILED_DELIVERY` chỉ vì sự cố mất mạng.

Các thay đổi nghiệp vụ phát sự kiện thông qua Outbox. Notification Worker tiêu thụ sự kiện, lựa chọn thông báo và gọi provider. Lỗi gửi thông báo được giải quyết trong luồng riêng thông qua retry/DLQ; giao dịch vận đơn không phụ thuộc vào thời gian phản hồi của provider.

## 7. Xử lý lỗi và khả năng phục hồi

| Tình huống | Cơ chế kiến trúc |
|---|---|
| Thiết bị mất kết nối di động | Đệm GPS tại nguồn và gửi bù theo lô với định danh, timestamp, sequence |
| Sự kiện GPS hoặc lệnh nghiệp vụ gửi trùng | Event ID / idempotency key và ràng buộc nhất quán dữ liệu |
| GPS đến sai thứ tự | Lưu lịch sử hợp lệ nhưng chỉ cập nhật live location khi sự kiện mới hơn |
| RabbitMQ tạm ngừng khi phát event nghiệp vụ | Outbox giữ event trong PostgreSQL để publisher phát lại |
| GPS Worker lỗi trước ACK | RabbitMQ giao lại; Worker chống trùng và đồng bộ lại projection Redis |
| Redis không khả dụng hoặc mất dữ liệu | Phục hồi vị trí từ PostgreSQL, kết nối SSE đồng bộ lại snapshot |
| Client mất SSE | Tự kết nối lại, nhận snapshot mới và đánh dấu dữ liệu cũ nếu không còn GPS mới |
| Notification Provider lỗi | Retry có giới hạn, DLQ và không chặn luồng xử lý vận đơn |
| Cập nhật vận đơn đồng thời | Transaction, kiểm tra version và State Machine |

Chính sách ACK, retry và DLQ phải phù hợp từng luồng. Outbox Publisher retry khi gửi event tới Broker; GPS Worker retry khi xử lý vị trí; Notification Worker retry khi gọi dịch vụ gửi thông báo. Ba trường hợp không thể thay thế cho nhau.

## 8. Bảo mật hệ thống

Hệ thống sử dụng JWT Bearer để xác minh yêu cầu và RBAC cho bốn vai trò `CUSTOMER`, `DRIVER`, `DISPATCHER`, `ADMIN`. Quyền được kiểm tra không chỉ theo vai trò mà còn theo quan hệ với đối tượng dữ liệu:

- Customer chỉ truy cập vận đơn thuộc quyền của mình.
- Driver chỉ được cập nhật trạng thái vận đơn được phân công. Khi gửi GPS, danh tính tài xế phải được xác thực; điểm GPS có `shipmentId` phải thuộc vận đơn được phân công cho tài xế đó. Điểm GPS không gắn vận đơn (`shipmentId = null`) được phép tiếp nhận theo hợp đồng GPS Ingestion.
- Dispatcher thực hiện chức năng điều phối theo quyền được cấp.
- Administrator có quyền quản trị phù hợp phạm vi hệ thống.

Tracking API và SSE phải kiểm tra quyền trước khi trả dữ liệu vị trí. Kết nối kéo dài cần giới hạn thời gian hiệu lực xác thực và không tiếp tục cung cấp dữ liệu sau khi mất quyền truy cập.

Mọi thành phần nhận dữ liệu không tin cậy phải kiểm tra schema. Bí mật kết nối database, broker và JWT không được mã hóa cứng trong source; giao tiếp công khai cần TLS, còn các kho dữ liệu và broker chỉ cho phép truy cập theo chính sách mạng nội bộ. Dữ liệu vị trí và thông tin người nhận không được ghi lộ trong log hoặc thông báo lỗi.

## 9. Kiến trúc triển khai và vận hành

Ứng dụng được đóng gói thành các container, sử dụng Docker Compose để kết nối các thành phần. Các tiến trình ứng dụng có ranh giới thực thi sau:

| Đơn vị triển khai | Thành phần chạy |
|---|---|
| `frontend` | Nginx phục vụ React build và reverse proxy `/api/` |
| `core-api` | Core API với các module nghiệp vụ, GPS Ingestion và Tracking/SSE |
| `outbox-publisher` | Tiến trình phát sự kiện từ PostgreSQL Outbox |
| `gps-worker` | Tiến trình tiêu thụ và xử lý GPS |
| `postgres` | PostgreSQL/PostGIS và dữ liệu bền vững |
| `redis` | Geo, live location cache và Pub/Sub |
| `rabbitmq` | Exchanges, queues, routing, retry/DLQ |
| `notification-worker` | Tiến trình xử lý thông báo và tích hợp provider |

Môi trường Cloud có thể vận hành các container trên máy chủ ứng dụng phù hợp quy mô MVP, gắn persistent volumes cho kho dữ liệu và giới hạn cổng công khai tại tầng Web/API. Backup, khôi phục, chứng chỉ TLS, quản lý secrets, CI/CD và cơ chế triển khai quay lui được thiết kế phù hợp các mục tiêu vận hành và ngân sách.

Các chỉ số giám sát trọng yếu bao gồm throughput GPS, HTTP p95 latency, độ trễ từ GPS đến SSE, độ dài hàng đợi, tốc độ xử lý consumer, số lần retry, DLQ, lỗi database, trạng thái kết nối Redis và lỗi gửi thông báo. Health check phản ánh tình trạng tiến trình và các dependency quan trọng, không thay thế việc đo trải nghiệm đầu cuối.

## 10. Quyết định kiến trúc và đánh đổi

| Quyết định | Lý do | Đánh đổi |
|---|---|---|
| Modular Monolith cho nghiệp vụ vận đơn | Giữ transaction và quy tắc trạng thái trong một ranh giới thống nhất | Các module Core chia sẻ vòng đời deploy và cần duy trì ranh giới nội bộ rõ ràng |
| RabbitMQ cho sự kiện bất đồng bộ | Có queue, routing, publisher confirm, ACK và cơ chế retry phù hợp MVP | Cần vận hành Broker và xử lý redelivery/idempotency |
| Transactional Outbox | Tránh khoảng trống giữa commit database và publish event | Phát sự kiện có độ trễ nền và có thể bị phát lại |
| PostgreSQL/PostGIS + Redis Geo | Cân bằng độ bền nghiệp vụ/lịch sử và tốc độ truy cập vị trí nóng | Phải đồng bộ projection và xử lý dữ liệu cache cũ |
| Redis Pub/Sub + SSE cho Live Tracking | Đẩy thay đổi vị trí nhanh, kết nối trình duyệt một chiều, ít phức tạp | Pub/Sub không lưu lịch sử và SSE cần kết nối lại, lấy snapshot |
| GPS Worker xử lý batch và chống trùng | Hấp thụ tải GPS đột biến, giảm số lần ghi và tránh trùng dữ liệu | Phải quản lý batch, thứ tự thời gian, retry và độ trễ |
| Rule-based ETA Estimation | Tận dụng GPS, khoảng cách và tốc độ mà không cần dữ liệu huấn luyện | Độ chính xác phụ thuộc chất lượng GPS/tuyến đường, không phản ánh đầy đủ giao thông thực tế |

Kiến trúc tập trung vào một luồng nghiệp vụ giao hàng xuyên suốt, đồng thời tách các thành phần chịu tải sự kiện và các tác vụ nền theo trách nhiệm rõ ràng. Tính nhất quán của vận đơn được bảo đảm tại PostgreSQL; dữ liệu vị trí và thông báo được xử lý bất đồng bộ với các cơ chế phục hồi tương ứng.
