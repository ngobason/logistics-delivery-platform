# THIẾT KẾ CƠ SỞ DỮ LIỆU

## 1. Tổng quan

Hệ thống Logistics & Delivery Platform sử dụng PostgreSQL kết hợp PostGIS làm kho dữ liệu bền vững cho vận đơn, tài xế, lịch sử nghiệp vụ và hành trình GPS. Redis phục vụ truy vấn nhanh vị trí tài xế đang hoạt động và phân phối cập nhật vị trí đến các kết nối theo dõi trực tiếp.

Thiết kế phân tách hai loại dữ liệu:

- **Dữ liệu nghiệp vụ và lịch sử:** được lưu trong PostgreSQL, có ràng buộc toàn vẹn, khóa ngoại và giao dịch ACID.
- **Dữ liệu vị trí nóng:** được chiếu từ trạng thái GPS bền vững sang Redis Hash, Redis Geo và Redis Pub/Sub để giảm chi phí truy vấn và truyền cập nhật vị trí.

PostgreSQL là nguồn dữ liệu chuẩn đối với vận đơn, lịch sử sự kiện và GPS. Redis không thay thế kho lưu trữ bền vững và có thể được đồng bộ lại từ PostgreSQL.

Cơ sở dữ liệu quan hệ gồm tám bảng:

| Nhóm | Bảng | Chức năng |
|---|---|---|
| Danh tính và điều phối | `users` | Tài khoản, vai trò và trạng thái hoạt động |
| Danh tính và điều phối | `drivers` | Hồ sơ và trạng thái sẵn sàng của tài xế |
| Vận đơn | `shipments` | Thông tin giao nhận, tài xế, trạng thái và thời gian dự kiến |
| Nhật ký nghiệp vụ | `shipment_events` | Lịch sử thay đổi vận đơn và khóa chống lặp lệnh |
| Phát sự kiện | `outbox_messages` | Thông điệp nghiệp vụ chờ phát tới RabbitMQ |
| Lịch sử GPS | `driver_location_history` | Các điểm GPS theo tài xế, vận đơn và thời điểm ghi nhận |
| Chống trùng GPS | `gps_processed_events` | Sổ định danh sự kiện GPS đã xử lý |
| Trạng thái GPS bền vững | `driver_latest_locations` | Vị trí mới nhất theo tài xế, dùng cho phép chiếu sang Redis |

## 2. Sơ đồ thực thể – quan hệ (ERD)

![Entity Relationship Diagram – Logistics & Delivery Platform](./erd.png)

Các quan hệ chính được xác định như sau:

| Bảng nguồn | Bảng đích | Quan hệ | Khóa ngoại |
|---|---|---|---|
| `users` | `drivers` | 1–0..1 | `drivers.user_id → users.id` (`UNIQUE`) |
| `users` | `shipments` | 1–N | `shipments.customer_id → users.id` |
| `drivers` | `shipments` | 1–N theo thời gian; mỗi vận đơn có 0..1 tài xế | `shipments.driver_id → drivers.id` |
| `shipments` | `shipment_events` | 1–N | `shipment_events.shipment_id → shipments.id` |
| `shipments` | `outbox_messages` | 1–N | `outbox_messages.shipment_id → shipments.id` |
| `drivers` | `driver_location_history` | 1–N | `driver_location_history.driver_id → drivers.id` |
| `shipments` | `driver_location_history` | 1–N, liên kết GPS với vận đơn là tùy chọn | `driver_location_history.shipment_id → shipments.id` |
| `drivers` | `gps_processed_events` | 1–N | `gps_processed_events.driver_id → drivers.id` |
| `drivers` | `driver_latest_locations` | 1–0..1 | `driver_latest_locations.driver_id → drivers.id` (đồng thời là PK) |
| `shipments` | `driver_latest_locations` | 1–N, liên kết vận đơn là tùy chọn | `driver_latest_locations.shipment_id → shipments.id` |
| `gps_processed_events` | `driver_latest_locations` | 1–N ở mức ràng buộc FK | `driver_latest_locations.event_id → gps_processed_events.event_id` |

`driver_location_history.gps_event_id` và `gps_processed_events.event_id` cùng biểu diễn định danh sự kiện GPS, nhưng không có ràng buộc khóa ngoại trực tiếp giữa hai trường này. Sổ `gps_processed_events` chịu trách nhiệm bảo đảm tính duy nhất toàn cục của sự kiện GPS.

## 3. Thiết kế các bảng

### 3.1. `users`

Lưu định danh người dùng, vai trò phục vụ phân quyền và trạng thái tài khoản.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `id` | `UUID` | Khóa chính; mặc định `gen_random_uuid()` |
| `full_name` | `VARCHAR(150)` | Bắt buộc, không được chỉ chứa khoảng trắng |
| `email` | `VARCHAR(255)` | Bắt buộc, không được rỗng; duy nhất không phân biệt chữ hoa/thường qua `LOWER(email)` |
| `phone` | `VARCHAR(20)` | Có thể để trống |
| `password_hash` | `TEXT` | Có thể để trống; lưu giá trị băm mật khẩu khi áp dụng cơ chế tài khoản phù hợp |
| `role` | `VARCHAR(20)` | `CUSTOMER`, `DRIVER`, `DISPATCHER` hoặc `ADMIN` |
| `is_active` | `BOOLEAN` | Bắt buộc; mặc định `TRUE` |
| `created_at` | `TIMESTAMPTZ` | Thời điểm tạo; mặc định `CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMPTZ` | Thời điểm cập nhật; mặc định `CURRENT_TIMESTAMP` |

### 3.2. `drivers`

Lưu thông tin tài xế và trạng thái khả dụng phục vụ điều phối.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `id` | `UUID` | Khóa chính |
| `user_id` | `UUID` | Bắt buộc; khóa ngoại đến `users(id)`, có ràng buộc `UNIQUE` |
| `vehicle_type` | `VARCHAR(30)` | Loại phương tiện, tùy chọn |
| `license_plate` | `VARCHAR(20)` | Biển số, tùy chọn |
| `availability_status` | `VARCHAR(20)` | `AVAILABLE`, `BUSY`, `OFFLINE`; mặc định `OFFLINE` |
| `created_at` | `TIMESTAMPTZ` | Thời điểm tạo |
| `updated_at` | `TIMESTAMPTZ` | Thời điểm cập nhật |

Một tài khoản chỉ có tối đa một hồ sơ tài xế. Trạng thái `availability_status` được sử dụng cùng thông tin vị trí hợp lệ để phục vụ truy vấn tài xế gần điểm lấy hàng.

### 3.3. `shipments`

Lưu trạng thái hiện tại và thông tin giao nhận của mỗi vận đơn.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `id` | `UUID` | Khóa chính |
| `tracking_code` | `VARCHAR(30)` | Bắt buộc, duy nhất và không rỗng |
| `customer_id` | `UUID` | Bắt buộc; khóa ngoại đến `users(id)` |
| `driver_id` | `UUID` | Khóa ngoại đến `drivers(id)`; có thể `NULL` khi chưa phân công |
| `recipient_name` | `VARCHAR(150)` | Bắt buộc |
| `recipient_phone` | `VARCHAR(20)` | Bắt buộc |
| `pickup_address` | `TEXT` | Địa chỉ lấy hàng, bắt buộc |
| `dropoff_address` | `TEXT` | Địa chỉ giao hàng, bắt buộc |
| `pickup_geom` | `GEOGRAPHY(POINT,4326)` | Tọa độ lấy hàng, bắt buộc |
| `dropoff_geom` | `GEOGRAPHY(POINT,4326)` | Tọa độ giao hàng, bắt buộc |
| `weight_kg` | `NUMERIC(10,2)` | Khối lượng lớn hơn 0 |
| `current_status` | `VARCHAR(30)` | Trạng thái hiện tại của vận đơn |
| `estimated_delivery_at` | `TIMESTAMPTZ` | Thời điểm giao hàng ước tính, tùy chọn |
| `promised_delivery_at` | `TIMESTAMPTZ` | Thời điểm giao hàng cam kết, tùy chọn |
| `late_risk` | `BOOLEAN` | Cờ nguy cơ giao trễ; mặc định `FALSE` |
| `version` | `INTEGER` | Phiên bản cập nhật; mặc định 0, không âm |
| `created_at` | `TIMESTAMPTZ` | Thời điểm tạo |
| `updated_at` | `TIMESTAMPTZ` | Thời điểm cập nhật |
| `delivered_at` | `TIMESTAMPTZ` | Có giá trị khi trạng thái là `DELIVERED`; ngược lại phải `NULL` |

Các trạng thái hợp lệ: `CREATED`, `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED_DELIVERY`.

Cơ sở dữ liệu áp dụng các bất biến sau:

- Vận đơn ở trạng thái `CREATED` phải có `driver_id IS NULL`; các trạng thái khác yêu cầu `driver_id IS NOT NULL`.
- `delivered_at` phải khác `NULL` khi `current_status = 'DELIVERED'` và phải bằng `NULL` ở những trạng thái còn lại.
- Một tài xế không được có đồng thời nhiều vận đơn ở các trạng thái `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, nhờ chỉ mục duy nhất có điều kiện `ux_shipments_active_driver`.
- Quy tắc chuyển trạng thái và kiểm tra `expectedVersion` được áp dụng ở tầng nghiệp vụ trong Core API; ràng buộc `CHECK` chỉ bảo vệ tập giá trị trạng thái và các bất biến lưu trữ.

### 3.4. `shipment_events`

Lưu nhật ký sự kiện vận đơn theo hướng ghi nối tiếp và hỗ trợ chống lặp lệnh nghiệp vụ.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `event_id` | `UUID` | Khóa chính |
| `shipment_id` | `UUID` | Bắt buộc; khóa ngoại đến `shipments(id)` |
| `idempotency_key` | `VARCHAR(128)` | Bắt buộc, duy nhất, không rỗng |
| `event_type` | `VARCHAR(60)` | Loại sự kiện, bắt buộc và không rỗng |
| `from_status` | `VARCHAR(30)` | Trạng thái trước biến đổi, tùy chọn |
| `to_status` | `VARCHAR(30)` | Trạng thái sau biến đổi, tùy chọn |
| `payload` | `JSONB` | Bắt buộc, phải là JSON object; mặc định `{}` |
| `occurred_at` | `TIMESTAMPTZ` | Thời điểm phát sinh sự kiện |
| `processed_at` | `TIMESTAMPTZ` | Thời điểm ghi nhận/xử lý |

Truy vấn lịch sử vận đơn được hỗ trợ bằng chỉ mục `(shipment_id, occurred_at DESC)`.

### 3.5. `outbox_messages`

Lưu các thông điệp nghiệp vụ được tạo cùng giao dịch với việc thay đổi vận đơn, phục vụ Transactional Outbox.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `id` | `UUID` | Khóa chính |
| `shipment_id` | `UUID` | Bắt buộc; khóa ngoại đến `shipments(id)` |
| `event_type` | `VARCHAR(60)` | Loại sự kiện, bắt buộc |
| `routing_key` | `VARCHAR(120)` | Routing key RabbitMQ, bắt buộc |
| `payload` | `JSONB` | Nội dung thông điệp, bắt buộc |
| `status` | `VARCHAR(20)` | `PENDING`, `PUBLISHED`, `FAILED`; mặc định `PENDING` |
| `retry_count` | `INTEGER` | Số lần thử lại, không âm, mặc định 0 |
| `next_attempt_at` | `TIMESTAMPTZ` | Thời điểm đủ điều kiện gửi lại, tùy chọn |
| `last_error` | `TEXT` | Thông tin lỗi lần gửi gần nhất, tùy chọn |
| `created_at` | `TIMESTAMPTZ` | Thời điểm tạo thông điệp |
| `published_at` | `TIMESTAMPTZ` | Bắt buộc khi `status = 'PUBLISHED'`; phải `NULL` ở trạng thái khác |

Chỉ mục có điều kiện `idx_outbox_pending` trên `(next_attempt_at, created_at)` chỉ bao gồm thông điệp `PENDING`. Outbox Publisher sử dụng khóa hàng và `FOR UPDATE SKIP LOCKED` để tránh nhiều tiến trình đồng thời chọn cùng một bản ghi đang chờ phát.

### 3.6. `driver_location_history`

Lưu lịch sử GPS dưới dạng điểm địa lý, có thể liên kết với vận đơn.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `id` | `UUID` | Một thành phần khóa chính; mặc định `gen_random_uuid()` |
| `gps_event_id` | `UUID` | Định danh sự kiện GPS, bắt buộc |
| `driver_id` | `UUID` | Bắt buộc; khóa ngoại đến `drivers(id)` |
| `shipment_id` | `UUID` | Khóa ngoại đến `shipments(id)`, có thể `NULL` |
| `location` | `GEOGRAPHY(POINT,4326)` | Tọa độ GPS, bắt buộc |
| `speed_kmh` | `NUMERIC(6,2)` | Tốc độ không âm, tùy chọn |
| `heading` | `SMALLINT` | Hướng di chuyển từ 0 đến 359, tùy chọn |
| `sequence_number` | `BIGINT` | Số thứ tự không âm |
| `recorded_at` | `TIMESTAMPTZ` | Thời điểm thiết bị ghi nhận GPS; đồng thời là khóa phân vùng |
| `received_at` | `TIMESTAMPTZ` | Thời điểm Backend tiếp nhận sự kiện |

Bảng được **phân vùng theo khoảng thời gian** (`PARTITION BY RANGE(recorded_at)`). Khóa chính ghép là `(id, recorded_at)`; ràng buộc duy nhất tại bảng lịch sử là `(gps_event_id, recorded_at)`.

Các phân vùng được định nghĩa cho tháng 10, 11 và 12 năm 2026 (theo UTC), đồng thời có phân vùng `DEFAULT` cho các thời điểm ngoài khoảng đã khai báo.

Chỉ mục chính gồm:

- `(driver_id, recorded_at DESC)` để đọc lịch sử tài xế theo thời gian.
- `(shipment_id, recorded_at DESC)` để dựng lại hành trình của vận đơn.
- `GiST(location)` để hỗ trợ các truy vấn không gian địa lý.

### 3.7. `gps_processed_events`

Sổ định danh phục vụ chống xử lý lặp sự kiện GPS trên toàn bộ các phân vùng lịch sử.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `event_id` | `UUID` | Khóa chính, duy nhất toàn bảng |
| `driver_id` | `UUID` | Bắt buộc; khóa ngoại đến `drivers(id)` |
| `payload` | `JSONB` | Nội dung sự kiện GPS đã tiếp nhận, bắt buộc |
| `processed_at` | `TIMESTAMPTZ` | Thời điểm xử lý; mặc định `CURRENT_TIMESTAMP` |

Khi ghi GPS, câu lệnh `INSERT ... ON CONFLICT (event_id) DO NOTHING` chỉ trả về các sự kiện chưa xuất hiện. Chỉ những sự kiện này mới được bổ sung vào lịch sử và tham gia cập nhật vị trí mới nhất.

### 3.8. `driver_latest_locations`

Lưu bản ghi vị trí mới nhất một cách bền vững cho mỗi tài xế, làm cơ sở đồng bộ Redis.

| Cột | Kiểu dữ liệu | Ràng buộc và ý nghĩa |
|---|---|---|
| `driver_id` | `UUID` | Khóa chính, khóa ngoại đến `drivers(id)` |
| `event_id` | `UUID` | Bắt buộc; khóa ngoại đến `gps_processed_events(event_id)` |
| `shipment_id` | `UUID` | Khóa ngoại đến `shipments(id)`, có thể `NULL` |
| `recorded_at` | `TIMESTAMPTZ` | Thời điểm GPS được ghi nhận |
| `sequence_number` | `BIGINT` | Số thứ tự không âm |
| `payload` | `JSONB` | Dữ liệu vị trí mới nhất, bắt buộc |

Với mỗi `driver_id`, bản ghi chỉ được cập nhật nếu cặp `(recorded_at, sequence_number)` mới lớn hơn cặp đang lưu. Bản ghi GPS đến muộn vẫn có thể tồn tại trong lịch sử nhưng không được ghi đè vị trí mới hơn.

Chỉ mục `idx_latest_location_shipment` trên `shipment_id` hỗ trợ truy vấn theo vận đơn.

## 4. Quản lý tính nhất quán và xử lý đồng thời

### 4.1. Giao dịch nghiệp vụ vận đơn

Các lệnh tạo vận đơn, phân công tài xế và cập nhật trạng thái được xử lý trong PostgreSQL transaction. Thay đổi trạng thái vận đơn, ghi nhật ký `shipment_events` và tạo `outbox_messages` được commit hoặc rollback cùng nhau.

`version` trên `shipments` phục vụ kiểm soát cập nhật đồng thời. `idempotency_key` duy nhất trong `shipment_events` cho phép nhận diện và xử lý an toàn yêu cầu nghiệp vụ được gửi lại. Ràng buộc `ux_shipments_active_driver` bảo vệ quy tắc một tài xế chỉ đang đảm nhiệm tối đa một vận đơn hoạt động.

### 4.2. Giao dịch ghi GPS

Xử lý mỗi lô GPS gồm:

1. Loại các `eventId` bị lặp ngay trong lô.
2. Ghi định danh chưa tồn tại vào `gps_processed_events`.
3. Ghi những sự kiện mới vào `driver_location_history`.
4. Cập nhật `driver_latest_locations` với điều kiện thời điểm và số thứ tự mới hơn.
5. Commit transaction và chiếu trạng thái vị trí mới nhất sang Redis.

Việc lưu vào PostgreSQL và cập nhật Redis không thuộc cùng một transaction phân tán. Trạng thái bền vững trong `driver_latest_locations` cho phép chiếu lại khi cần phục hồi Redis hoặc khi xử lý lại thông điệp.

### 4.3. Phân vùng và chống trùng GPS

Một bảng PostgreSQL phân vùng theo `recorded_at` không thể dùng riêng ràng buộc duy nhất chỉ trên `gps_event_id` để bảo đảm tính duy nhất toàn cục giữa các phân vùng. Vì vậy hệ thống dùng `gps_processed_events.event_id` làm khóa chính toàn cục, trong khi ràng buộc `(gps_event_id, recorded_at)` của `driver_location_history` bảo vệ tính duy nhất trong giới hạn khóa phân vùng.

## 5. Thiết kế dữ liệu Redis

Redis là lớp dữ liệu vị trí nóng và kênh truyền cập nhật, không phải kho lưu trữ lịch sử vận đơn hoặc lịch sử GPS.

| Key / Channel | Cấu trúc | Nội dung và mục đích |
|---|---|---|
| `tracking:driver:<driverId>` | Hash | `time`, `seq`, `payload` của vị trí mới nhất; thời hạn tồn tại 300 giây kể từ lần ghi |
| `drivers:active_locations` | Geo index (sorted set) | Thành viên theo `driverId` và tọa độ để tìm tài xế theo bán kính |
| `drivers:location_times` | Sorted set | Lưu mốc thời gian vị trí theo tài xế |
| `tracking:updates` | Pub/Sub channel | Phát sự kiện vị trí mới đến các kết nối đọc SSE |

Việc cập nhật Hash, Geo index, tập thời gian và phát thông điệp Pub/Sub được thực hiện trong một lệnh Lua trên Redis. Lệnh chỉ chấp nhận vị trí có cặp `(time, seq)` mới hơn, nhằm tránh sự kiện GPS cũ làm vị trí trên bản đồ bị lùi lại.

Geo index chỉ chứa các điểm nằm trong miền vĩ độ Redis Geo hỗ trợ. Khi truy vấn tài xế gần nhất, ứng dụng còn kiểm tra trạng thái `AVAILABLE`, tài khoản đang hoạt động và thời điểm GPS đủ mới.

**Lưu ý về thời hạn:** TTL 300 giây được đặt cho Hash `tracking:driver:<driverId>`; việc này không tự động đặt TTL cho từng thành viên của tập Geo. Truy vấn vẫn phải kiểm tra độ mới của dữ liệu vị trí.

Redis Pub/Sub không lưu lịch sử thông điệp. Khi client mất kết nối và kết nối lại, vị trí được đọc từ dữ liệu snapshot hiện tại; truy vấn PostgreSQL có thể được sử dụng khi cache thiếu dữ liệu.

## 6. Truy vấn không gian địa lý

Các tọa độ được lưu với SRID 4326 và thứ tự kinh độ–vĩ độ khi tạo điểm PostGIS:

```sql
ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography
```

Với dữ liệu địa lý bền vững, PostgreSQL/PostGIS hỗ trợ truy vấn theo điểm, khoảng cách và lịch sử di chuyển. Với vị trí tài xế đang hoạt động, Redis Geo hỗ trợ truy vấn theo bán kính và sắp xếp khoảng cách, sau đó tầng ứng dụng áp dụng kiểm tra quyền, trạng thái và độ mới GPS.

## 7. Chỉ mục và ràng buộc trọng yếu

| Bảng | Chỉ mục / Ràng buộc | Mục đích |
|---|---|---|
| `users` | `ux_users_email_ci` | Duy nhất email không phân biệt hoa/thường |
| `drivers` | `UNIQUE(user_id)`, `idx_drivers_availability` | Quan hệ tài khoản–tài xế và lọc trạng thái |
| `shipments` | `UNIQUE(tracking_code)` | Mã theo dõi không trùng |
| `shipments` | `ux_shipments_active_driver` (partial unique) | Ngăn một tài xế nhận nhiều vận đơn đang hoạt động |
| `shipments` | `idx_shipments_customer`, `idx_shipments_driver`, `idx_shipments_status` | Truy vấn theo khách hàng, tài xế và trạng thái |
| `shipment_events` | `UNIQUE(idempotency_key)`, `idx_events_shipment_time` | Chống lặp lệnh và đọc lịch sử |
| `outbox_messages` | `idx_outbox_pending`, `idx_outbox_shipment` | Chọn thông điệp chờ phát và truy vết theo vận đơn |
| `driver_location_history` | `pk_gps_history`, `ux_gps_event_time`, `idx_gps_driver_time`, `idx_gps_shipment_time`, `idx_gps_location` | Toàn vẹn lịch sử và truy vấn GPS theo thời gian/không gian |
| `gps_processed_events` | `PRIMARY KEY(event_id)` | Chống trùng sự kiện GPS trên toàn bộ lịch sử |
| `driver_latest_locations` | `PRIMARY KEY(driver_id)`, `idx_latest_location_shipment` | Một vị trí hiện tại bền vững cho mỗi tài xế |

## 8. Nguyên tắc toàn vẹn và vòng đời dữ liệu

- Khóa ngoại ngăn tạo bản ghi nghiệp vụ tham chiếu đến người dùng, tài xế hoặc vận đơn không tồn tại.
- Các bảng lịch sử được sử dụng theo mô hình ghi nối tiếp; thao tác nghiệp vụ không thay thế lịch sử cũ bằng trạng thái mới.
- `TIMESTAMPTZ` được dùng để lưu mốc thời gian; lịch sử GPS phân vùng theo các khoảng UTC.
- Dữ liệu vị trí và thông tin người nhận chỉ được cung cấp qua API có xác thực và kiểm tra quyền truy cập đối tượng.
- Thay đổi cấu trúc bảng và chỉ mục được quản lý bằng migration SQL; các sơ đồ logic phải phản ánh các ràng buộc vật lý tương ứng.
- Redis là trạng thái dẫn xuất và có thể cần đồng bộ lại; thông tin GPS bền vững vẫn được lưu trong PostgreSQL.
