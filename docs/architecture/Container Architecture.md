# Container Architecture – Logistics & Delivery Platform

> **Mức độ thiết kế:** C4 Level 2 – Container Architecture
> **Kiến trúc lựa chọn:** Hybrid Modular Monolith Core + Event-Driven Workers
> **Phạm vi:** Toàn bộ hệ thống Logistics & Delivery Platform theo 8 Use Case bắt buộc; ETA Prediction là chức năng nâng cao.

**Tài liệu liên quan:** [System Context](<System Context.md>) · [Functional Requirements](<../requirements/Functional Requirements.md>) · [Workload & NFR](<../requirements/Workload & NFR.md>) · [ADR-01 – Hybrid Architecture](<../adr/ADR-01 - Hybrid Architecture.md>) · [ADR-02 – Data Storage](<../adr/ADR-02 - Data Storage.md>) · [ADR-03 – RabbitMQ](<../adr/ADR-03 - RabbitMQ.md>) · [ADR-04 – Cloud Deployment](<../adr/ADR-04 - Cloud Deployment.md>) · [Event Contract](../api/event-contract.md) · [ERD](../database/erd.md).

## 1. Mục đích và phạm vi

Kiến trúc đáp ứng hai nhóm xử lý chính:

- **Đồng bộ (transactional):** Quản lý vận đơn, phân công tài xế, chuyển trạng thái, quyền truy cập và truy vấn lịch sử; PostgreSQL là nguồn dữ liệu chuẩn.
- **Bất đồng bộ (event-driven):** Thu nhận và xử lý GPS, cập nhật vị trí nóng, phát sự kiện nghiệp vụ, tracking realtime và gửi thông báo; RabbitMQ tách tải và kết nối các worker.

## 2. Sơ đồ Container Architecture (C4 Level 2)

```mermaid
flowchart LR
    USERS["Customer / Driver / Dispatcher / Administrator"]
    PROVIDER["External Notification Provider<br/>Email / Webhook / Mock"]

    subgraph SYSTEM["Logistics & Delivery Platform"]
        direction LR
        WEB["React Web App<br/>React + TypeScript"]
        EDGE["Web Entry / Reverse Proxy<br/>Nginx"]

        subgraph APPS["Ứng dụng & API"]
            CORE["Core Shipment & Dispatch API<br/>Node.js + TypeScript + Express<br/>Shipment / Dispatch / History / SSE"]
            GPS["Location Ingestion API<br/>Validate GPS / Batch Sync / Publish"]
        end

        subgraph WORKERS["Xử lý bất đồng bộ"]
            OUTBOX["Outbox Publisher"]
            TRACK["Tracking Worker"]
            NOTIFY["Notification Worker"]
        end

        BROKER["RabbitMQ<br/>Exchanges / Durable Queues / Routing"]
        DB[("PostgreSQL + PostGIS<br/>Transactions / GPS History / Outbox")]
        REDIS[("Redis Geo<br/>Current Location / Tracking Cache")]
    end

    USERS -->|"Sử dụng giao diện"| WEB
    EDGE -->|"Phục vụ Web app"| WEB
    WEB -->|"REST / SSE"| EDGE
    EDGE -->|"Business / Tracking API"| CORE
    EDGE -->|"GPS Ingestion API"| GPS

    CORE <-->|"ACID / Queries"| DB
    CORE -->|"Đọc vị trí hiện tại"| REDIS
    OUTBOX <-->|"Đọc và cập nhật Outbox"| DB
    OUTBOX -->|"Publish + Confirm"| BROKER

    GPS -->|"Publish GPS Event"| BROKER
    BROKER -->|"Location Events"| TRACK
    TRACK -->|"GPS History"| DB
    TRACK -->|"Latest GPS"| REDIS
    TRACK -->|"Tracking Update Event"| BROKER
    BROKER -->|"Tracking Updates qua kênh riêng"| CORE
    CORE -->|"SSE qua Nginx"| EDGE

    BROKER -->|"Shipment / Notification Events"| NOTIFY
    NOTIFY -->|"Gửi thông báo"| PROVIDER
```

## 3. Các container và trách nhiệm

| Thành phần | Công nghệ / kiểu | Trách nhiệm chính | Giao tiếp chính |
|---|---|---|---|
| **React Web App** | React, TypeScript | Giao diện Customer, Driver, Dispatcher, Administrator; tạo/theo dõi vận đơn; trạng thái, lịch sử, bản đồ; nhận SSE | REST và SSE thông qua Web Entry |
| **Nginx Reverse Proxy / Web Entry** | Nginx | Phục vụ ứng dụng web; định tuyến request tới API nghiệp vụ/GPS; chuyển tiếp kết nối SSE; áp dụng chính sách HTTP/HTTPS phù hợp | HTTP(S) với browser và các API |
| **Core Shipment & Dispatch API** | Node.js, TypeScript, Express; Modular Monolith | Quản lý vận đơn và tài xế; phân công; State Machine; lịch sử/ngoại lệ; xác thực và phân quyền; Tracking Read API, SSE; ghi sự kiện nghiệp vụ bằng Outbox | PostgreSQL, Redis, Nginx, Outbox qua DB |
| **Location Ingestion API** | Node.js, TypeScript, Express ở ranh giới API GPS | Nhận GPS từ Driver/Simulator; xác thực và kiểm tra schema; batch sync; publish có xác nhận bền vững tới Broker | Nginx, RabbitMQ |
| **Outbox Publisher** | Background process thuộc Core Backend | Đọc các bản ghi Outbox đến hạn; publish sự kiện nghiệp vụ; nhận publisher confirm; cập nhật trạng thái Outbox; retry publish an toàn | PostgreSQL, RabbitMQ |
| **RabbitMQ** | Message Broker | Bộ đệm và phân phối các event; topic routing, durable queues, persistent messages; hỗ trợ ACK, redelivery, retry và DLQ | Ingestion, Outbox, Tracking và Notification workers |
| **Tracking Worker** | Event consumer | Kiểm tra duplicate/out-of-order GPS; cập nhật vị trí mới nhất; lưu GPS history; phát tracking updates; ACK sau khi các thao tác bắt buộc hoàn tất | RabbitMQ, Redis, PostgreSQL/PostGIS |
| **Notification Worker** | Event consumer | Chuyển sự kiện thành thông báo khách hàng; gửi qua provider; tránh xử lý trùng; retry/backoff và DLQ khi gửi lỗi | RabbitMQ, Notification Provider, nơi lưu kết quả nếu áp dụng |
| **PostgreSQL + PostGIS** | Transactional & historical database | Lưu users/drivers, shipments, shipment_events, driver_location_history, outbox_messages; tính nhất quán ACID và truy vấn không gian/lịch sử | Core API, Outbox Publisher, Tracking Worker |
| **Redis Geo** | In-memory hot-state store | Lưu vị trí mới nhất, dữ liệu tracking nóng, phục vụ tìm tài xế gần điểm lấy hàng; có thể hỗ trợ khóa idempotency có TTL | Core API, Tracking Worker |
| **External Notification Provider** | Email / Webhook / Mock Provider | Nhận yêu cầu gửi thông báo; trả kết quả thành công hoặc lỗi để Worker xử lý | Notification Worker |

### 3.1. Ranh giới nghiệp vụ trong Core Backend

Core Backend thống nhất các nghiệp vụ cần transaction mạnh trong một ứng dụng, với các trách nhiệm logic:

- **Shipment Management:** UC01, thông tin vận đơn và mã theo dõi.
- **Driver & Dispatch:** UC02, kiểm tra tài xế khả dụng và quan hệ phân công; dùng vị trí nóng khi cần truy vấn gần điểm lấy hàng.
- **Shipment State Machine:** UC03, kiểm soát chuyển trạng thái hợp lệ và sự kiện phát sinh.
- **Delivery History & Exception Handling:** UC06, UC07, lịch sử trạng thái/GPS và xử lý giao thất bại, nguy cơ giao trễ.
- **Tracking Read API & SSE:** UC05, truy vấn trạng thái và vị trí được phép xem, gửi cập nhật theo thời gian thực.
- **ETA heuristic:** Cung cấp phép ước lượng cơ sở khi dữ liệu hợp lệ; AI/ML có thể là phần mở rộng, không thay thế luồng nghiệp vụ cốt lõi.

### 3.2. Quyền sở hữu dữ liệu

| Dữ liệu | Nguồn dữ liệu chuẩn / nơi lưu chính | Nguyên tắc |
|---|---|---|
| Vận đơn, phân công, trạng thái | PostgreSQL | Transaction ACID; kiểm tra quyền và State Machine |
| Shipment Event History | PostgreSQL | Ghi nối tiếp (append-only), phục vụ audit/history |
| Outbox Event | PostgreSQL | Ghi trong cùng transaction nghiệp vụ, phát sau commit |
| GPS History | PostgreSQL/PostGIS | Dữ liệu lịch sử bền vững; có quy tắc dedup/retention |
| Vị trí mới nhất của tài xế | Redis Geo | Dữ liệu nóng; GPS cũ không được ghi đè GPS mới |
| Tracking cache | Redis | Phục vụ truy vấn nhanh, không thay thế shipment state chuẩn |
| Bản tin chưa ACK / chờ xử lý | RabbitMQ | Được consumer xử lý theo queue/binding và ACK phù hợp |


## 4. Giao tiếp và hợp đồng giữa các container

| Luồng | Kiểu giao tiếp | Đặc tính và ràng buộc |
|---|---|---|
| React Web App ↔ Core API | REST qua Nginx | API đồng bộ; kiểm tra quyền; trạng thái nghiệp vụ chuẩn từ PostgreSQL |
| Core API → Web App | SSE qua Nginx | Đẩy cập nhật một chiều khi có thay đổi; không thay REST cho dữ liệu ban đầu |
| Driver/Simulator → Ingestion API | REST | Xác thực và validate GPS; hỗ trợ batch sync; xác nhận tiếp nhận theo yêu cầu độ bền |
| Ingestion API → RabbitMQ | Asynchronous publish | Sự kiện GPS được đưa vào queue phù hợp; publisher confirm theo reliability policy |
| Core API → PostgreSQL → Outbox Publisher → RabbitMQ | Transaction + async publish | Shipment change và Outbox ghi cùng transaction; publish sau commit |
| RabbitMQ → Tracking Worker | Async consume | Manual ACK; idempotency; out-of-order protection |
| Tracking Worker → PostgreSQL/Redis | Database write / cache update | GPS history bền vững; vị trí mới nhất được cập nhật theo thứ tự hợp lệ |
| Tracking Worker → RabbitMQ → Core SSE | Async event + SSE | Luồng cập nhật vị trí có queue/binding riêng; Core phát tới client có quyền |
| RabbitMQ → Notification Worker → Provider | Async consume + external call | Retry giới hạn, chống gửi trùng, DLQ khi lỗi không thể xử lý |

**Business Event Contract đã quy định:** exchange topic `logistics.events`, các routing key `shipment.created`, `shipment.assigned`, `shipment.status.changed` và envelope gồm `eventId`, `eventType`, `schemaVersion`, `shipmentId`, `shipmentVersion`, `occurredAt`, `data`. Xem [Event Contract](../api/event-contract.md) để tra cứu payload. Các luồng GPS/tracking/notification-specific cần hợp đồng riêng tương ứng, **không suy diễn** rằng mọi luồng dùng cùng ba routing key nghiệp vụ.

## 5. Luồng xử lý chính

### 5.1. Vòng đời vận đơn và Transactional Outbox

- Web App gọi Core API để tạo vận đơn, phân công hoặc chuyển trạng thái.
- Core kiểm tra dữ liệu, quyền và Business Rules; cập nhật `shipments`, ghi `shipment_events`, thêm `outbox_messages` **trong cùng transaction**.
- Sau commit, Outbox Publisher gửi event đến RabbitMQ. Publisher chỉ đánh dấu phát thành công khi Broker xác nhận; consumer downstream có trách nhiệm chống xử lý trùng.
- Việc gửi event bất đồng bộ không làm thao tác nghiệp vụ chính phải đợi Notification Provider.

```mermaid
sequenceDiagram
    autonumber
    actor User as Người dùng
    participant Web as React Web App
    participant Core as Core API
    participant DB as PostgreSQL
    participant Relay as Outbox Publisher
    participant MQ as RabbitMQ
    participant Consumer as Event Consumer

    User->>Web: Thao tác vận đơn
    Web->>Core: REST request
    Core->>Core: Kiểm tra dữ liệu, quyền và State Machine
    Core->>DB: BEGIN transaction
    Core->>DB: Cập nhật shipments và ghi shipment_events
    Core->>DB: Ghi outbox_messages trong cùng transaction
    Core->>DB: COMMIT
    DB-->>Core: Transaction committed
    Core-->>Web: Kết quả nghiệp vụ
    Relay->>DB: Đọc Outbox chưa phát
    DB-->>Relay: Event Envelope
    Relay->>MQ: Persistent publish
    MQ-->>Relay: Publisher confirm
    Relay->>DB: Đánh dấu đã publish
    MQ-->>Consumer: Chuyển event qua queue/binding
    Consumer->>Consumer: Xử lý idempotent
    Consumer-->>MQ: ACK sau xử lý thành công
```

### 5.2. Thu nhận GPS, lưu lịch sử và Live Tracking

- Tài xế hoặc Simulator gửi GPS định kỳ, hoặc gửi bù theo lô sau khi khôi phục kết nối.
- Ingestion API xác thực, kiểm tra cấu trúc và publish đến RabbitMQ; phản hồi tiếp nhận theo mức bảo đảm của Broker.
- Tracking Worker chống trùng và xử lý sự kiện đến muộn; lưu lịch sử vào PostgreSQL/PostGIS, cập nhật vị trí nóng vào Redis khi dữ liệu mới hợp lệ.
- Vị trí mới có thể sinh tracking update để Core gửi đến Web App qua SSE; dữ liệu ban đầu vẫn được lấy qua REST.

```mermaid
sequenceDiagram
    autonumber
    actor Driver as Driver / Simulator
    participant GPS as Location Ingestion API
    participant MQ as RabbitMQ
    participant Worker as Tracking Worker
    participant DB as PostgreSQL/PostGIS
    participant Redis as Redis Geo
    participant Core as Tracking Read API / SSE
    participant Web as React Web App

    Driver->>GPS: GPS event / batch sync
    GPS->>GPS: Xác thực và kiểm tra dữ liệu
    GPS->>MQ: Publish GPS event
    MQ-->>GPS: Broker confirm
    GPS-->>Driver: ACK tiếp nhận (202)
    MQ-->>Worker: Delivery GPS event
    Worker->>Worker: Dedup + kiểm tra thứ tự
    Worker->>DB: Lưu lịch sử GPS theo chính sách
    opt GPS mới hơn vị trí đã lưu
        Worker->>Redis: Cập nhật latest location
        Worker->>MQ: Phát tracking update
        MQ-->>Core: Delivery qua kênh cập nhật riêng
        Core-->>Web: SSE (nếu có quyền theo dõi)
    end
    Worker-->>MQ: Manual ACK sau xử lý bắt buộc
```

**Nguyên tắc:** Sự kiện GPS gửi bù vẫn có thể được lưu vào lịch sử nhưng **không được làm vị trí hiện tại giật lùi**. Khi Worker gặp lỗi trước ACK, Broker có thể giao lại, nên consumer phải xử lý idempotent.

### 5.3. Gửi thông báo khách hàng

1. Event nghiệp vụ hoặc sự kiện điều kiện GPS phù hợp làm phát sinh yêu cầu thông báo.
2. RabbitMQ phân phối sự kiện tới Notification Worker qua queue/binding dành cho thông báo.
3. Worker kiểm tra loại sự kiện, thông tin người nhận và tính trùng lặp trước khi gửi qua Email/Webhook/Mock Provider.
4. Worker ghi nhận kết quả, ACK theo chính sách xử lý thành công; lỗi tạm thời được retry có giới hạn, sau đó chuyển DLQ nếu vượt ngưỡng.
5. Việc Notification Provider lỗi **không rollback** giao dịch vận đơn đã commit.

Các tình huống UC08 gồm: được phân công tài xế, lấy hàng, giao thành công/thất bại, cảnh báo trễ và điều kiện tài xế **cách điểm giao dưới 1 km** theo yêu cầu chức năng của đề tài.

## 6. Thiết kế tin cậy và xử lý lỗi xuyên container

| Tình huống | Cơ chế thiết kế | Trách nhiệm chính |
|---|---|---|
| Driver mất mạng | Offline Buffering trên client, batch sync khi kết nối lại | Driver App/Simulator, Ingestion API |
| GPS trùng | Event ID/sequence và quy tắc dedup | Ingestion API, Tracking Worker, database |
| GPS đến sai thứ tự | So sánh timestamp/sequence; không ghi đè latest location bằng dữ liệu cũ | Tracking Worker, Redis/PostgreSQL |
| Chuyển trạng thái không hợp lệ | State Machine, quyền cập nhật, ACID transaction | Core API, PostgreSQL |
| Core commit thành công nhưng Broker lỗi | Transactional Outbox, retry publish và publisher confirms | Core API, Outbox Publisher |
| Tracking Worker crash trước ACK | RabbitMQ redelivery, idempotent processing | RabbitMQ, Tracking Worker |
| Notification Provider lỗi | Retry/backoff có giới hạn, DLQ; không ảnh hưởng giao dịch chính | Notification Worker, RabbitMQ |
| SSE bị ngắt | Client kết nối lại và lấy lại trạng thái mới nhất qua REST | Frontend, Core API |

**Phân biệt hai cơ chế:** `Outbox Publisher retry` bảo đảm phát sự kiện **từ PostgreSQL sang RabbitMQ**; `Notification Worker retry/DLQ` bảo đảm xử lý **từ RabbitMQ tới Provider**. Consumer crash không đồng nghĩa tự động đưa message vào DLQ; message chưa ACK trước hết có thể được phát lại.

## 7. Ánh xạ Use Case với các container

| Use Case | Container thực hiện / phối hợp chính |
|---|---|
| **UC01 – Create Shipment** | React Web App, Core API, PostgreSQL, Outbox Publisher |
| **UC02 – Assign Shipment to Driver** | React Web App, Core API, PostgreSQL, Redis Geo |
| **UC03 – Update Pickup/Delivery Status** | Driver Web App, Core API, PostgreSQL, Outbox Publisher |
| **UC04 – Submit Driver Location** | Driver App/Simulator, Location Ingestion API, RabbitMQ, Tracking Worker, Redis, PostgreSQL/PostGIS |
| **UC05 – Track Shipment Status** | React Web App, Core API/Tracking Read & SSE, Redis Geo, PostgreSQL, Tracking Worker |
| **UC06 – Delivery History** | React Web App, Core API, PostgreSQL/PostGIS |
| **UC07 – Failed/Late Delivery** | Driver/Dispatcher Web App, Core API, PostgreSQL, Outbox Publisher, Notification Worker |
| **UC08 – Customer Notifications** | RabbitMQ, Notification Worker, Notification Provider; sự kiện nguồn từ Core/Tracking |
| **Advanced – AI ETA Prediction** | Core/Tracking logic dùng heuristic; mô hình ML là phần mở rộng có hợp đồng tích hợp riêng khi áp dụng |
