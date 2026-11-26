# UML SEQUENCE DIAGRAMS – LOGISTICS & DELIVERY PLATFORM

## 1. Tạo vận đơn (UC01 – Create Shipment)

```mermaid
sequenceDiagram
    autonumber
    actor User as Customer / Dispatcher
    participant Web as React Web App
    participant API as Core API
    participant DB as PostgreSQL

    User->>Web: Nhập thông tin vận đơn
    Web->>API: POST /api/v1/shipments
    Note over Web,API: Bearer JWT và Idempotency-Key
    API->>API: Kiểm tra payload và JWT
    API->>DB: BEGIN transaction
    API->>DB: Kiểm tra tài khoản và quyền tạo đơn
    API->>DB: Khóa theo Idempotency-Key và tra cứu lệnh cũ
    alt Lệnh đã được xử lý với cùng dữ liệu
        DB-->>API: Vận đơn tương ứng
        API->>DB: COMMIT
        API-->>Web: HTTP 201 và thông tin vận đơn
    else Lệnh hợp lệ chưa được xử lý
        API->>DB: INSERT shipments với trạng thái CREATED
        API->>DB: INSERT shipment_events
        API->>DB: INSERT outbox_messages
        API->>DB: COMMIT
        API-->>Web: HTTP 201 và thông tin vận đơn
    end
    Web-->>User: Hiển thị mã và trạng thái vận đơn
```

Việc tạo vận đơn, ghi lịch sử nghiệp vụ và tạo sự kiện Outbox diễn ra trong cùng giao dịch PostgreSQL. Nếu khóa idempotency được sử dụng lại với nội dung yêu cầu khác, API từ chối bằng lỗi xung đột và không tạo thêm vận đơn.

## 2. Phân công tài xế (UC02 – Assign Shipment to Driver)

```mermaid
sequenceDiagram
    autonumber
    actor Dispatcher
    participant Web as React Web App
    participant API as Core API
    participant Redis as Redis Geo
    participant DB as PostgreSQL

    opt Tra cứu tài xế gần điểm lấy hàng
        Dispatcher->>Web: Tìm tài xế theo vị trí và bán kính
        Web->>API: GET /api/v1/drivers/nearby
        API->>API: Xác thực quyền Dispatcher / Admin
        API->>Redis: GEOSEARCH drivers:active_locations
        Redis-->>API: Danh sách driverId theo khoảng cách
        API->>DB: Lọc tài xế AVAILABLE và tài khoản active
        DB-->>API: Hồ sơ tài xế phù hợp
        API-->>Web: Danh sách tài xế và vị trí mới
    end
    Dispatcher->>Web: Chọn tài xế để phân công
    Web->>API: PATCH /api/v1/shipments/{id}/assignment
    Note over Web,API: driverId, expectedVersion, Idempotency-Key
    API->>DB: BEGIN transaction
    API->>DB: Kiểm tra quyền Dispatcher và khóa idempotency
    API->>DB: Khóa vận đơn và tài xế FOR UPDATE
    alt Trạng thái CREATED, đúng version và tài xế AVAILABLE
        API->>DB: Cập nhật shipment thành ASSIGNED
        API->>DB: Chuyển tài xế thành BUSY
        API->>DB: Ghi shipment_events và outbox_messages
        API->>DB: COMMIT
        API-->>Web: HTTP 200 và vận đơn đã cập nhật
    else Không thỏa điều kiện nghiệp vụ
        API->>DB: ROLLBACK
        API-->>Web: HTTP 4xx với mã lỗi tương ứng
    end
    Web-->>Dispatcher: Hiển thị kết quả phân công
```

Việc tìm tài xế gần vị trí lấy hàng là thao tác truy vấn hỗ trợ điều phối. Quyết định lựa chọn tài xế thuộc Dispatcher. API phân công kiểm tra tính khả dụng, trạng thái vận đơn và phiên bản dữ liệu trước khi cập nhật.

## 3. Cập nhật trạng thái và xử lý giao thất bại (UC03, UC07)

```mermaid
sequenceDiagram
    autonumber
    participant Driver as Driver / Admin
    participant Web as React Web App
    participant API as Core API
    participant DB as PostgreSQL

    Driver->>Web: Xác nhận bước giao hàng hoặc báo thất bại
    Web->>API: PATCH /api/v1/shipments/{id}/status

    Note over Web,API: newStatus, expectedVersion, reason nếu thất bại

    API->>API: Kiểm tra JWT, dữ liệu và Idempotency-Key
    API->>DB: BEGIN transaction
    API->>DB: Kiểm tra vai trò và khóa theo idempotency
    API->>DB: SELECT shipment FOR UPDATE
    API->>API: Kiểm tra tài xế được phân công
    API->>API: Kiểm tra version và State Machine

    alt Chuyển trạng thái hợp lệ
        API->>DB: UPDATE shipments và tăng version

        opt DELIVERED hoặc FAILED_DELIVERY
            API->>DB: Giải phóng tài xế đang BUSY
        end

        API->>DB: INSERT shipment_events gồm lý do nếu có
        API->>DB: INSERT outbox_messages
        API->>DB: COMMIT

        API-->>Web: HTTP 200 và trạng thái mới

    else Sai quyền, sai version hoặc chuyển trạng thái không hợp lệ
        API->>DB: ROLLBACK
        API-->>Web: HTTP 403 hoặc 409
    end

    Web-->>Driver: Hiển thị kết quả cập nhật
```

Vòng đời vận đơn tuân theo `CREATED → ASSIGNED → PICKED_UP → IN_TRANSIT → DELIVERED`; từ `IN_TRANSIT` có thể chuyển sang `FAILED_DELIVERY` kèm lý do bắt buộc. Vận đơn không tự chuyển sang `FAILED_DELIVERY` chỉ vì dữ liệu GPS ngừng cập nhật.

## 4. Phát sự kiện nghiệp vụ bằng Transactional Outbox

```mermaid
sequenceDiagram
    autonumber
    participant Core as Core API
    participant DB as PostgreSQL
    participant Pub as Outbox Publisher
    participant MQ as RabbitMQ

    Core->>DB: BEGIN transaction
    Core->>DB: Cập nhật dữ liệu nghiệp vụ
    Core->>DB: Ghi shipment_events
    Core->>DB: Ghi outbox_messages ở trạng thái PENDING
    Core->>DB: COMMIT

    loop Mỗi đợt quét Outbox
        Pub->>DB: BEGIN transaction
        Pub->>DB: SELECT PENDING FOR UPDATE SKIP LOCKED
        alt Có sự kiện hợp lệ
            DB-->>Pub: Payload và routing key
            Pub->>MQ: Publish tới logistics.events
            alt Broker xác nhận publish
                MQ-->>Pub: Publisher Confirm
                Pub->>DB: Đánh dấu PUBLISHED
            else Publish thất bại hoặc quá hạn xác nhận
                alt Còn lượt thử lại
                    Pub->>DB: Tăng retry_count và đặt next_attempt_at
                else Đã hết lượt thử lại
                    Pub->>DB: Đánh dấu FAILED và ghi lỗi
                end
            end
        else Payload không hợp lệ
            Pub->>DB: Đánh dấu FAILED và lưu lý do
        end
        Pub->>DB: COMMIT
    end
```

Core API không gửi sự kiện trực tiếp trong giao dịch nghiệp vụ. Publisher đọc các bản ghi Outbox đã commit, sử dụng Publisher Confirm và có thể phát lại sự kiện khi gặp lỗi. Consumer phải xử lý idempotent vì việc phân phối được thiết kế theo cơ chế at-least-once.

## 5. Tiếp nhận GPS và đồng bộ sau mất kết nối (UC04)

```mermaid
sequenceDiagram
    autonumber
    actor Driver as Driver / Simulator
    participant Buffer as Bộ đệm cục bộ
    participant API as Core GPS Ingestion
    participant DB as PostgreSQL
    participant MQ as RabbitMQ

    loop Mỗi điểm GPS được ghi nhận
        Driver->>Buffer: Lưu eventId, tọa độ, recordedAt, sequenceNumber
    end
    alt Không có kết nối hoặc gửi thất bại
        Buffer-->>Driver: Giữ các điểm chưa được tiếp nhận
    else Có kết nối
        loop Gửi tối đa 100 điểm mỗi lần
            Driver->>API: POST /api/v1/drivers/me/locations
            Note over Driver,API: Bearer JWT và danh sách events
            API->>DB: Xác minh hồ sơ tài xế và vận đơn được gán
            API->>API: Kiểm tra schema và thời gian ghi nhận
            API->>MQ: Publish GPS event với Publisher Confirm
            alt Broker xác nhận tất cả sự kiện
                MQ-->>API: Publish confirmed
                API-->>Driver: HTTP 202 và danh sách eventIds
                Driver->>Buffer: Loại các điểm đã được tiếp nhận
            else Phát sự kiện thất bại
                API-->>Driver: HTTP 503
                Driver->>Buffer: Giữ điểm GPS để gửi lại cùng eventId
            end
        end
    end
```

Dữ liệu offline giữ nguyên định danh và thời điểm ghi nhận ban đầu. Mã HTTP 202 xác nhận việc tiếp nhận vào luồng sự kiện, không đồng nghĩa dữ liệu đã được GPS Worker ghi xong vào PostgreSQL hoặc Redis.

## 6. GPS Worker xử lý sự kiện và cập nhật vị trí hiện tại

```mermaid
sequenceDiagram
    autonumber
    participant MQ as RabbitMQ
    participant Worker as GPS Tracking Worker
    participant DB as PostgreSQL / PostGIS
    participant Redis as Redis Geo / Hash / Time Index

    MQ->>Worker: Phân phối driver.location.recorded
    Worker->>Worker: Kiểm tra schema và gom lô
    Note over Worker: Tối đa 50 sự kiện hoặc 250 ms
    Worker->>DB: BEGIN transaction
    Worker->>DB: Ghi gps_processed_events chống trùng
    Worker->>DB: Ghi driver_location_history cho sự kiện mới
    Worker->>DB: Cập nhật driver_latest_locations nếu mới hơn
    Worker->>DB: Đọc vị trí mới nhất chuẩn từ PostgreSQL
    Worker->>DB: COMMIT
    Worker->>Redis: Chiếu vị trí mới bằng phép so sánh nguyên tử
    opt Vị trí chuẩn mới hơn cache
        Redis->>Redis: Cập nhật Hash, Geo và time index nguyên tử
    end
    opt Vị trí chuẩn gắn với vận đơn
        Worker->>MQ: Publish tracking.location.updated tới logistics.events (topic)
        MQ-->>Worker: Publisher confirm
        Note over Worker,MQ: mandatory=false, expiration 30 giây; publish cả khi cache không đổi
    end
    alt PostgreSQL, Redis và tracking publish hoàn tất
        Worker->>MQ: ACK thông điệp
    else Xử lý thất bại
        Worker->>MQ: Publish sang retry queue hoặc dead-letter
        MQ-->>Worker: Confirm thông điệp thay thế
        Worker->>MQ: ACK thông điệp gốc
    end
```

`processGpsBatch()` đọc vị trí chuẩn trong transaction rồi COMMIT PostgreSQL, chiếu Redis và gọi `publishTrackingUpdate()`; `gps-worker.ts::settle()` chỉ ACK sau khi processor thành công. Khi redelivery, Worker dùng vị trí chuẩn và publish lại kể cả khi Redis không đổi, không ghi trùng lịch sử. Điểm GPS đến muộn được ghi nhận vào lịch sử nhưng không ghi đè vị trí mới hơn. Đây là các bước riêng, không phải transaction phân tán; confirm tracking không bảo đảm có subscriber hay trình duyệt đã nhận SSE. Nếu xử lý lỗi, Worker chỉ ACK gốc sau confirm retry/DLQ replacement; nếu confirm thất bại, đóng kết nối để giữ đường redelivery.

## 7. Theo dõi vận đơn bằng SSE (UC05)

```mermaid
sequenceDiagram
    autonumber
    actor User as Customer / Dispatcher
    participant Web as React Tracking Map
    participant API as Core Tracking API
    participant Sub as TrackingUpdateSubscriber (trong API process)
    participant DB as PostgreSQL
    participant Redis as Redis Hash Cache
    participant MQ as RabbitMQ logistics.events (topic)

    User->>Web: Mở trang theo dõi vận đơn
    Web->>API: GET /api/v1/shipments/{id}/tracking/stream
    API->>API: Xác minh JWT và quyền truy cập vận đơn
    API->>DB: Đọc vận đơn và trạng thái hiện tại
    API->>Redis: Đọc vị trí mới nhất của tài xế
    opt Redis không có vị trí phù hợp
        API->>DB: Truy vấn vị trí từ lịch sử GPS
    end
    opt Vận đơn chưa kết thúc
        API->>Sub: subscribeUpdates(), dùng chung subscriber trong API process
        Sub->>MQ: Bảo đảm subscription đã sẵn sàng
        Note over Sub,MQ: Queue riêng do broker đặt tên; exclusive, autoDelete, non-durable
        Note over Sub,MQ: Bind tracking.location.updated; TTL 30 giây, max-length 1000
    end
    API-->>Web: SSE snapshot ban đầu
    alt Snapshot ban đầu đã complete
        API-->>Web: SSE complete và đóng luồng
    else Vận đơn chưa kết thúc
        loop Khi vị trí GPS được cập nhật
            MQ-->>Sub: TRACKING_LOCATION_UPDATED qua queue của subscriber
            Sub->>Sub: Parse JSON và xác thực trackingUpdateSchema
            Sub->>API: updates.emit(shipmentId, location), gọi listener đồng bộ
            API->>API: Lọc theo tài xế và thứ tự vị trí
            API-->>Web: res.write SSE snapshot nếu hợp lệ, không chờ client nhận
            API-->>Sub: Listener trả về
            Sub->>MQ: ACK tracking message
            Note over Sub,Web: ACK không phụ thuộc browser nhận SSE thành công
            Web-->>User: Cập nhật vị trí và trạng thái trên bản đồ
        end
        loop Trong thời gian kết nối còn mở
            API->>API: Kiểm tra lại quyền và lấy snapshot mỗi 5 giây
            API-->>Web: SSE snapshot; heartbeat riêng mỗi 15 giây
        end
        alt Vận đơn kết thúc
            API-->>Web: SSE complete
            API-->>Web: Đóng luồng SSE
        else Mất kết nối
            Web->>API: Kết nối lại với JWT hợp lệ
            API-->>Web: Snapshot hiện tại để đồng bộ lại
        end
    end
```

`TrackingUpdateSubscriber` trong `tracking-updates.ts` nhận cập nhật RabbitMQ và phân phối nội bộ tới route SSE trong `tracking-routes.ts`; Redis chỉ phục vụ cache/Geo/time index. Các API subscriber có queue độc lập cùng bind topic key, không dùng chung queue để cạnh tranh message. Queue ephemeral bị mất khi ngắt kết nối, có TTL/backlog giới hạn; subscriber reconnect sau 3 giây. Stream đã mở có snapshot polling để bù cập nhật bỏ lỡ; mở stream chưa complete cần đăng ký RabbitMQ thành công. Client reconnect lấy snapshot hiện tại, không replay theo `Last-Event-ID`. Snapshot cho biết thời điểm vị trí cuối cùng và trạng thái dữ liệu cũ (`stale`); luồng đóng khi hết hạn xác thực hoặc mất quyền.

## 8. Truy vấn lịch sử trạng thái vận đơn (UC06)

```mermaid
sequenceDiagram
    autonumber
    actor User as Customer / Driver / Dispatcher / Admin
    participant Web as React Web App
    participant API as Core History API
    participant DB as PostgreSQL

    User->>Web: Yêu cầu xem lịch sử vận đơn
    Web->>API: GET /api/v1/shipments/{id}/history
    Note over Web,API: Bearer JWT, limit và offset
    API->>API: Kiểm tra token và tham số
    API->>DB: Kiểm tra tài khoản và quyền trên vận đơn
    alt Không có quyền truy cập
        API-->>Web: HTTP 401, 403 hoặc 404
    else Có quyền truy cập
        API->>DB: COUNT shipment_events theo shipmentId
        API->>DB: SELECT sự kiện theo occurred_at và event_id
        DB-->>API: Danh sách sự kiện theo trang
        API-->>Web: HTTP 200 gồm events, total, limit, offset
        Web-->>User: Hiển thị lịch sử trạng thái
    end
```

Lịch sử trạng thái được đọc từ `shipment_events` theo thứ tự thời gian và có phân trang. Dữ liệu hành trình GPS là một loại lịch sử khác, được lưu tại `driver_location_history`.

## 9. Gửi thông báo bất đồng bộ (UC08 – Customer Notifications)

```mermaid
sequenceDiagram
    autonumber
    participant DB as PostgreSQL Outbox
    participant Pub as Outbox Publisher
    participant MQ as RabbitMQ
    participant Worker as Notification Worker
    participant Provider as Notification Provider
    actor Customer

    Pub->>DB: Đọc sự kiện nghiệp vụ chờ phát
    DB-->>Pub: Event envelope và routing key
    Pub->>MQ: Publish logistics.events
    MQ-->>Pub: Publisher Confirm
    Pub->>DB: Cập nhật trạng thái Outbox
    MQ->>Worker: Phân phối sự kiện từ logistics.notifications
    Worker->>Worker: Kiểm tra loại sự kiện và chống trùng
    Worker->>Provider: Gửi thông báo cho người nhận
    alt Provider phản hồi thành công
        Provider-->>Worker: Thành công
        Worker->>MQ: ACK
        Provider-->>Customer: Thông báo giao hàng
    else Provider trả lỗi có thể thử lại
        Provider-->>Worker: Timeout hoặc lỗi tạm thời
        alt Còn lượt thử lại
            Worker->>MQ: Lên lịch retry với backoff
        else Vượt giới hạn thử lại
            Worker->>MQ: Chuyển sự kiện sang DLQ
        end
    end
```

Thông báo được xử lý độc lập với giao dịch tạo hoặc thay đổi vận đơn. Các sự kiện nghiệp vụ sử dụng `shipment.created`, `shipment.assigned` và `shipment.status.changed` để phân phối qua topic exchange `logistics.events`. Cơ chế retry của Notification Worker áp dụng cho việc gửi tới provider và tách biệt với retry của Outbox Publisher khi gửi tới RabbitMQ.
