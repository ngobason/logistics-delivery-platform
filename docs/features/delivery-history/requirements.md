# Delivery History – Yêu cầu chức năng (UC06)

## 1. Mục đích và phạm vi

Delivery History cho phép người dùng có quyền tra cứu diễn biến nghiệp vụ của vận đơn theo trình tự thời gian và tra cứu lịch sử hành trình đã lưu để phục vụ truy vết giao hàng. Phạm vi UC06 liên quan đến `BREQ-07`, `BREQ-14`, `FR-UC06-01`–`FR-UC06-06`, `AC-UC06-01`–`AC-UC06-05` và các yêu cầu về tính toàn vẹn, bảo mật tại `NFR12`, `NFR18`, `NFR20`–`NFR22`.

Lịch sử nghiệp vụ và lịch sử vị trí là hai nguồn dữ liệu khác nhau:

- **Lịch sử nghiệp vụ:** Các sự kiện trong `shipment_events`, gồm tạo vận đơn, phân công tài xế, thay đổi trạng thái và lý do giao thất bại. Hợp đồng REST công khai là `GET /api/v1/shipments/{shipmentId}/history`.
- **Lịch sử hành trình:** Các điểm GPS gắn với vận đơn trong `driver_location_history`, bao gồm vị trí và thời điểm ghi nhận; nguồn dữ liệu này do GPS Processing quản lý. Hợp đồng REST `/history` nêu trên **không** trả về các điểm GPS. Cách cung cấp hành trình đến người dùng phải tuân theo giao diện đã được phê duyệt; không tự suy diễn thêm endpoint.

Delivery History không tạo, sửa hoặc xóa sự kiện; không thực hiện lệnh thay đổi trạng thái, cập nhật GPS, tạo sự kiện Outbox hay điều phối tài xế. Việc ghi lịch sử thuộc Shipment Management, Dispatch, Shipment Status và GPS Processing.

## 2. Actor, quyền truy cập và điều kiện tiên quyết

| Actor | Quyền truy vấn lịch sử | Điều kiện |
|---|---|---|
| `CUSTOMER` | Lịch sử vận đơn do mình sở hữu | `shipments.customer_id = users.id` |
| `DRIVER` | Lịch sử vận đơn được phân công cho mình | `shipments.driver_id → drivers.user_id = users.id` |
| `DISPATCHER` | Lịch sử vận đơn trong hệ thống | Tài khoản còn hoạt động, đúng vai trò |
| `ADMIN` | Lịch sử vận đơn trong hệ thống | Tài khoản còn hoạt động, đúng vai trò |

Mọi yêu cầu truy cập dữ liệu lịch sử qua giao diện công khai phải được xác thực và kiểm tra quyền theo đối tượng. JWT Bearer sử dụng chữ ký HS256, có `sub` là UUID hợp lệ; vai trò có hiệu lực được đọc từ `users` với `is_active = TRUE`, không dựa vào thông tin do client tự khai báo. Truy vấn GPS History phải thực hiện kiểm tra quyền tương đương trước khi tiết lộ tọa độ.

## 3. Dữ liệu đầu vào và đầu ra

### 3.1. API lịch sử nghiệp vụ

`GET /api/v1/shipments/{shipmentId}/history`

| Đầu vào | Kiểu | Bắt buộc | Giới hạn |
|---|---|---|---|
| `shipmentId` (path) | UUID | Có | UUID hợp lệ; vận đơn phải tồn tại |
| `Authorization` (header) | Bearer JWT | Có | JWT HS256, `sub` UUID, người dùng đang hoạt động |
| `limit` (query) | Số nguyên | Không | Mặc định `20`; từ `1` đến `100` |
| `offset` (query) | Số nguyên | Không | Mặc định `0`; từ `0` đến `2147483647` |

`limit` và `offset` là chuỗi chữ số biểu diễn số nguyên không âm theo định dạng hợp lệ; số âm, số thập phân, chuỗi chữ và giá trị vượt giới hạn đều bị từ chối. API không chấp nhận kiểu query nhiều giá trị thay vì một số nguyên.

Response thành công `200 OK`:

| Trường | Kiểu | Ý nghĩa |
|---|---|---|
| `shipmentId` | UUID | Định danh vận đơn |
| `events` | array | Các sự kiện lịch sử trong trang |
| `total` | integer | Tổng số sự kiện của vận đơn, không phụ thuộc trang |
| `limit` | integer | Kích thước trang áp dụng |
| `offset` | integer | Vị trí bắt đầu |

Mỗi phần tử `events` có `eventId` (UUID), `eventType` (string), `fromStatus` (string hoặc `null`), `toStatus` (string hoặc `null`), `occurredAt` (ISO 8601), `reason` (string hoặc `null`). Danh sách sắp tăng dần theo `occurredAt`, sau đó theo `eventId` để ổn định khi trùng thời điểm. Nếu không có sự kiện tại trang được yêu cầu, `events` là mảng rỗng, không tự tạo mốc lịch sử.

### 3.2. Dữ liệu lịch sử hành trình

Nguồn dữ liệu lịch sử hành trình là `driver_location_history`, liên kết bằng `shipment_id` và `driver_id`. Các thuộc tính phục vụ dựng hành trình gồm tọa độ địa lý (PostGIS), `recorded_at`, `sequence_number`, `gps_event_id` và các trường GPS sẵn có như `speed_kmh`, `heading` khi có giá trị. Dữ liệu dùng thời điểm **ghi nhận tại thiết bị** (`recorded_at`), không thay thế bằng thời điểm nhận (`received_at`).

Dữ liệu GPS phải gắn với đúng vận đơn/tài xế và không được suy đoán hoặc tạo điểm giả khi không có lịch sử. Cấu trúc response công khai và phương thức truy xuất hành trình phải nhất quán với hợp đồng tích hợp được chốt; không áp dụng schema sự kiện `events` của API lịch sử nghiệp vụ cho tọa độ GPS.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu kiểm thử được | Nguồn FRD |
|---|---|---|
| `DH-REQ-01` | Yêu cầu đọc lịch sử phải xác minh JWT Bearer hợp lệ, `sub` UUID và người dùng đang hoạt động. | `FR-UC06-01` |
| `DH-REQ-02` | Chỉ cho phép Customer sở hữu, Driver được phân công, Dispatcher hoặc Admin đọc lịch sử vận đơn; chặn truy cập trái quyền. | `FR-UC06-01` |
| `DH-REQ-03` | Kiểm tra `shipmentId` hợp lệ và phân biệt vận đơn không tồn tại với vận đơn tồn tại nhưng không có quyền. | `FR-UC06-01` |
| `DH-REQ-04` | Hỗ trợ `limit`/`offset` với mặc định và giới hạn đã quy định; từ chối query không hợp lệ. | `FR-UC06-03` |
| `DH-REQ-05` | Chỉ lấy `shipment_events` của vận đơn được yêu cầu, theo thứ tự `occurred_at ASC, event_id ASC`. | `FR-UC06-02` |
| `DH-REQ-06` | Trả đúng cấu trúc sự kiện và `total`, `limit`, `offset`; chấp nhận trang rỗng mà không sinh sự kiện giả. | `FR-UC06-02`, `FR-UC06-03` |
| `DH-REQ-07` | Trả `reason` của sự kiện `SHIPMENT_STATUS_CHANGED` chuyển sang `FAILED_DELIVERY`; các sự kiện khác không được lộ lý do từ payload ngoài phạm vi. | `FR-UC06-04` |
| `DH-REQ-08` | Đọc lịch sử không được thay đổi vận đơn, sự kiện nghiệp vụ, bản ghi GPS hoặc Outbox; các thao tác ghi liên quan phải bảo toàn lịch sử đã commit. | `FR-UC06-06` |
| `DH-REQ-09` | Hỗ trợ truy vết lịch sử GPS đã lưu theo đúng vận đơn/tài xế, bảo toàn tọa độ và `recorded_at`, kể cả điểm hợp lệ gửi bù/đến muộn. | `FR-UC06-05`, `FR-UC06-06` |
| `DH-REQ-10` | Chỉ cung cấp lịch sử hành trình qua giao diện đã được phê duyệt, dùng cùng quy tắc kiểm soát truy cập; không nhập dữ liệu GPS vào response `/history` ngoài hợp đồng. | `FR-UC06-01`, `FR-UC06-05` |
| `DH-REQ-11` | Trả mã lỗi và nội dung lỗi phù hợp với contract khi đầu vào, xác thực, quyền, vận đơn hoặc dịch vụ dữ liệu không đáp ứng điều kiện. | `FR-UC06-01`, `FR-UC06-03` |

## 5. Quy tắc nghiệp vụ và tính toàn vẹn

1. `shipment_events` là nguồn lịch sử nghiệp vụ bền vững. Các lệnh tạo, phân công và chuyển trạng thái ghi sự kiện trong cùng transaction với dữ liệu nghiệp vụ và Outbox; API đọc không thay thế hay tái tạo cơ chế ghi đó.
2. Các sự kiện `SHIPMENT_CREATED`, `DRIVER_ASSIGNED` và `SHIPMENT_STATUS_CHANGED` phải phản ánh những lệnh đã được commit. Một lệnh idempotent không được tạo thêm lịch sử khi được gửi lại hợp lệ.
3. `reason` trong API chỉ lấy từ `shipment_events.payload.reason` của sự kiện `SHIPMENT_STATUS_CHANGED` với `to_status = 'FAILED_DELIVERY'`. Đối với sự kiện khác, `reason = null`.
4. Phân trang dùng cùng một quy tắc sắp xếp ổn định. `total` đếm toàn bộ `shipment_events` của vận đơn, còn `limit`/`offset` chỉ áp dụng mảng `events`.
5. Việc đọc lịch sử không yêu cầu Redis hoặc RabbitMQ hoạt động để truy vấn các sự kiện nghiệp vụ đã được PostgreSQL lưu.
6. Dữ liệu GPS đến muộn có thể bổ sung lịch sử hợp lệ nhưng không làm vị trí hiện tại trong Redis hoặc `driver_latest_locations` bị lùi. Việc tra cứu không được làm thay đổi thời điểm và tọa độ GPS gốc.
7. Không trả về lịch sử hay GPS của vận đơn khác trong response, lỗi hoặc log có thể truy cập từ client.
8. Chỉ tiêu bảo toàn dữ liệu nghiệp vụ, toàn vẹn transaction, JWT và object-level access control phải tuân theo `NFR12`, `NFR18`, `NFR20`–`NFR22`.

## 6. Luồng chính và ngoại lệ

### 6.1. Lịch sử nghiệp vụ

1. Người dùng mở lịch sử một vận đơn và gửi `GET /api/v1/shipments/{shipmentId}/history` với Bearer JWT, `limit` và `offset` nếu cần.
2. Core API xác minh JWT, kiểm tra định dạng `shipmentId` và tham số phân trang, tra người dùng đang hoạt động trong PostgreSQL.
3. Core API tìm vận đơn và so sánh quyền sở hữu/phân công hoặc vai trò Dispatcher/Admin.
4. Core API đếm tổng số sự kiện, truy vấn đúng trang theo thứ tự thời gian rồi ánh xạ thành response đã quy định.
5. Client nhận `200 OK`; API không ghi dữ liệu hoặc phát sự kiện mới.

### 6.2. Lịch sử hành trình

1. Người dùng yêu cầu xem lại hành trình vận đơn theo giao diện được cấp quyền.
2. Thành phần đọc dữ liệu kiểm tra quyền theo đối tượng vận đơn.
3. Truy xuất các bản ghi GPS gắn với đúng `shipment_id`/`driver_id` và sắp theo `recorded_at`, `sequence_number` để dựng lại hành trình.
4. Nếu không có điểm hợp lệ, biểu diễn lịch sử rỗng; không dùng vị trí realtime hiện tại của một chuyến giao khác thay thế lịch sử của vận đơn.

### 6.3. Ngoại lệ của API lịch sử nghiệp vụ

| Điều kiện | HTTP | `code` | Thay đổi dữ liệu |
|---|---|---|---|
| JWT thiếu, hết hạn, sai; người dùng không tồn tại/không hoạt động | 401 | `UNAUTHORIZED` | Không |
| Vai trò/quan hệ đối tượng không được phép | 403 | `FORBIDDEN` | Không |
| `shipmentId`, `limit` hoặc `offset` không hợp lệ | 400 | `INVALID_REQUEST` | Không |
| Vận đơn không tồn tại | 404 | `NOT_FOUND` | Không |
| Thiếu `JWT_SECRET` trong cấu hình | 500 | `SERVER_CONFIG_ERROR` | Không |
| Không kết nối được PostgreSQL | 503 | `DATABASE_UNAVAILABLE` | Không |
| Lỗi truy vấn/đọc dữ liệu nội bộ | 500 | `INTERNAL_ERROR` | Không |

## 7. Acceptance Criteria

| Mã | Given (điều kiện) | When (thao tác) | Then (kết quả kiểm chứng) | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `DH-AC-01` | Có tài khoản đang hoạt động và JWT hợp lệ | Chủ vận đơn/Driver được gán/Dispatcher/Admin gọi `/history` | HTTP 200 và chỉ đọc lịch sử vận đơn được phép | `DH-REQ-01`, `DH-REQ-02` | `TC-UC06-01` |
| `DH-AC-02` | Có token thiếu/sai/hết hạn, hoặc user inactive | Gọi `/history` | HTTP 401; không lộ các sự kiện | `DH-REQ-01`, `DH-REQ-11` | `DH-TC-AUTH-01` |
| `DH-AC-03` | C2 không sở hữu S1; D2 không được phân công | Gọi `/history` của S1 | HTTP 403, không trả sự kiện S1 | `DH-REQ-02` | `TC-UC06-04` |
| `DH-AC-04` | Có UUID sai hoặc vận đơn không tồn tại | Gọi `/history` | UUID sai trả 400; UUID đúng nhưng không tồn tại trả 404 | `DH-REQ-03`, `DH-REQ-11` | `DH-TC-ID-01` |
| `DH-AC-05` | S1 có ít nhất năm sự kiện | Gọi `?limit=2&offset=0` và `?limit=2&offset=2` | Mỗi trang tối đa hai sự kiện, đúng thứ tự và `total` không đổi nếu dữ liệu không đổi | `DH-REQ-04`, `DH-REQ-06` | `TC-UC06-02` |
| `DH-AC-06` | Không truyền query hoặc truyền số ngoài giới hạn | Gọi `/history` | Giá trị mặc định là 20/0; query không hợp lệ trả 400 | `DH-REQ-04`, `DH-REQ-11` | `DH-TC-PAGE-01` |
| `DH-AC-07` | S1 có sự kiện Created, Assigned, Status Changed, gồm thời điểm trùng nhau | Gọi `/history` | Chỉ có sự kiện S1, sắp `occurredAt` rồi `eventId` tăng dần | `DH-REQ-05` | `TC-UC06-01`, `DH-TC-ORDER-01` |
| `DH-AC-08` | Truy vấn trang vượt quá tổng hoặc lịch sử rỗng | Gọi `/history` | HTTP 200 với `events=[]`, `total` đúng; không tạo bản ghi | `DH-REQ-06`, `DH-REQ-08` | `DH-TC-EMPTY-01` |
| `DH-AC-09` | S1 có sự kiện FAILED_DELIVERY kèm reason | Gọi `/history` | Đúng sự kiện trả reason đã lưu; sự kiện không phù hợp có reason=null | `DH-REQ-07` | `TC-UC06-03` |
| `DH-AC-10` | Có dữ liệu shipments/events/outbox trước truy vấn | Gọi `/history` nhiều lần | Các bản ghi và trạng thái không thay đổi do thao tác đọc | `DH-REQ-08` | `DH-TC-READONLY-01` |
| `DH-AC-11` | S1 có điểm GPS online và gửi bù sau offline | Đọc dữ liệu GPS lịch sử theo S1/D1 | Các điểm hợp lệ tồn tại với tọa độ, `recorded_at` gốc, không làm thay đổi bản ghi GPS | `DH-REQ-09` | `TC-UC06-05` |
| `DH-AC-12` | Có S1, S2 và GPS của nhiều tài xế | Truy cập lịch sử hành trình qua giao diện được phê duyệt | Không trộn GPS của S2/D2 vào S1; người không đủ quyền không xem được tọa độ | `DH-REQ-09`, `DH-REQ-10` | `DH-TC-GPS-AUTH-01`, `TC-UC06-05` |
| `DH-AC-13` | PostgreSQL không kết nối được hoặc truy vấn thất bại | Gọi `/history` | Lỗi 503/500 đúng trường hợp, không lộ dữ liệu nhạy cảm | `DH-REQ-11` | `DH-TC-DB-01` |

## Journey / Tracking integration acceptance

- `DH-AC-INTEGRATION-01` (FR-UC06-01/05/06): Given committed online and offline GPS, when an authorized actor reads Journey, then points retain their measured time and are ordered by recordedAt/sequenceNumber/eventId, with no page shifting from earlier backfill.
- `DH-AC-INTEGRATION-02` (FR-ETA-03/05, FR-UC05-02/04): Given the same eligible committed GPS and evaluation time, when Shipment and Tracking are read, then estimatedDeliveryAt uses the same calculator; missing/stale GPS returns null.
- `DH-AC-INTEGRATION-03` (FR-UC05-03/06/07): Given an open SSE stream, when GPS refreshes overlap or shipment becomes terminal, then older refreshes cannot replace newer snapshots and terminal handling remains effective.

The approved Journey/live ETA integration in design.md supersedes earlier statements restricting GPS to internal reads or Tracking ETA to stored values.

## D2.5b.4h.5 · F02

`DH-AC-RT` (UC06, `FR-COM-05`). Khi chi tiết chấp nhận phiên bản nghiệp vụ mới, tự tải lại trang lịch sử đang xem. GPS, frame trùng/cũ và Rule ETA trôi theo thời gian không tạo yêu cầu lịch sử.
