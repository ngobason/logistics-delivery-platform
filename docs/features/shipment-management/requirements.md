# Shipment Management – Functional Requirements

## 1. Phạm vi chức năng

Shipment Management quản lý việc khởi tạo vận đơn và tra cứu thông tin vận đơn trong hệ thống Logistics & Delivery Platform. Chức năng bao gồm:

- Tạo vận đơn mới cho khách hàng (UC01 – Create Shipment).
- Xem danh sách vận đơn có phân trang và lọc theo trạng thái.
- Xem thông tin chi tiết của một vận đơn.

Phân công tài xế, cập nhật trạng thái giao hàng, lịch sử sự kiện, dữ liệu GPS và thông báo thuộc các chức năng riêng. Shipment Management sử dụng cùng đối tượng `Shipment` và quy tắc phân quyền với các chức năng đó.

## 2. Người dùng và quyền truy cập

| Vai trò | Tạo vận đơn | Danh sách vận đơn | Chi tiết vận đơn |
|---|---|---|---|
| `CUSTOMER` | Cho chính tài khoản đang xác thực | Chỉ vận đơn thuộc tài khoản | Chỉ vận đơn thuộc tài khoản |
| `DISPATCHER` | Thay mặt Customer được chỉ định | Tất cả vận đơn | Tất cả vận đơn |
| `DRIVER` | Không | Vận đơn được phân công, cần hồ sơ tài xế | Vận đơn được phân công |
| `ADMIN` | Không | Tất cả vận đơn | Tất cả vận đơn |

Mọi yêu cầu phải có JWT Bearer hợp lệ; người dùng tương ứng phải tồn tại và đang hoạt động. Quyền truy cập được kiểm tra tại Backend dựa trên bản ghi `users`, không chỉ dựa vào vai trò do client truyền lên.

## 3. Dữ liệu đầu vào và đầu ra

### 3.1. Tạo vận đơn

| Thuộc tính | Kiểu | Ràng buộc |
|---|---|---|
| `customerId` | UUID | Bắt buộc với `DISPATCHER`; `CUSTOMER` không được cung cấp, hệ thống lấy từ JWT |
| `recipientName` | String | Bắt buộc, loại bỏ khoảng trắng đầu/cuối, 1–150 ký tự |
| `recipientPhone` | String | Bắt buộc, loại bỏ khoảng trắng đầu/cuối, 1–20 ký tự |
| `pickup.address` | String | Bắt buộc, không rỗng sau khi trim |
| `pickup.coordinates.latitude` | Number | Bắt buộc, từ -90 đến 90 |
| `pickup.coordinates.longitude` | Number | Bắt buộc, từ -180 đến 180 |
| `dropoff.address` | String | Bắt buộc, không rỗng sau khi trim |
| `dropoff.coordinates.latitude` | Number | Bắt buộc, từ -90 đến 90 |
| `dropoff.coordinates.longitude` | Number | Bắt buộc, từ -180 đến 180 |
| `weightKg` | Number | Bắt buộc, lớn hơn 0 |
| `promisedDeliveryAt` | ISO 8601 datetime hoặc `null` | Tùy chọn; nếu có giá trị thời gian phải là datetime có múi giờ |
| `Idempotency-Key` | HTTP header string | Bắt buộc, không rỗng sau trim, tối đa 128 ký tự |

Request body không chấp nhận thuộc tính ngoài schema đã quy định. Địa chỉ và tọa độ được client cung cấp trực tiếp; quy trình tạo vận đơn không phụ thuộc vào dịch vụ geocoding.

Thao tác thành công trả HTTP `201 Created` và một đối tượng `Shipment` có `id`, `trackingCode`, `customerId`, `driverId`, thông tin nhận/giao, `weightKg`, `currentStatus`, `version`, các mốc thời gian và các thuộc tính ETA/cảnh báo.

### 3.2. Danh sách vận đơn

| Query parameter | Kiểu | Mặc định | Ràng buộc |
|---|---|---|---|
| `status` | String | Không lọc | `CREATED`, `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED_DELIVERY` |
| `limit` | Integer | `20` | Từ 1 đến 100 |
| `offset` | Integer | `0` | Từ 0 đến 2147483647 |

Kết quả HTTP `200 OK` có dạng `{ data: Shipment[], total, limit, offset, role }`. `role` lấy từ tài khoản active trong DB. `total` đếm theo quyền và status filter trước phân trang. Danh sách sắp xếp theo `createdAt` giảm dần rồi `id` giảm dần. DRIVER thiếu hồ sơ nhận `403`. DRIVER có hồ sơ nhưng không có phân công nhận `200` với trang rỗng.

### 3.3. Chi tiết vận đơn

Đầu vào là `shipmentId` kiểu UUID trên URL. Kết quả thành công HTTP `200 OK` trả một đối tượng `Shipment` sau khi kiểm tra quyền đối với chính vận đơn đó.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu | Quy chiếu yêu cầu chung |
|---|---|---|
| `SM-REQ-01` | Customer được tạo vận đơn cho chính mình, `customerId` lấy từ danh tính đã xác thực. | `FR-UC01-01` |
| `SM-REQ-02` | Dispatcher được tạo vận đơn cho một Customer đang hoạt động được chỉ định. | `FR-UC01-02` |
| `SM-REQ-03` | Hệ thống kiểm tra bắt buộc, giới hạn độ dài, kiểu dữ liệu, tọa độ và khối lượng trước khi tạo vận đơn. | `FR-UC01-03` |
| `SM-REQ-04` | Vận đơn mới có `trackingCode` duy nhất, trạng thái `CREATED`, `driverId = null`, `version = 0` và `lateRisk = false`. | `FR-UC01-04`; `BR01`, `BR02` |
| `SM-REQ-05` | Giao dịch tạo vận đơn phải đồng thời ghi `shipments`, `shipment_events` và `outbox_messages`; không để lại kết quả một phần nếu giao dịch thất bại. | `FR-UC01-05`; `BR08`, `BR16` |
| `SM-REQ-06` | Gửi lại cùng `Idempotency-Key` với cùng người thực hiện và nội dung lệnh phải trả kết quả của vận đơn trước đó, không tạo bản ghi mới; tái sử dụng khóa với lệnh khác phải bị từ chối. | `FR-UC01-06`; `FR-COM-08`; `BR11` |
| `SM-REQ-07` | Customer liệt kê vận đơn của mình, Driver có hồ sơ liệt kê vận đơn được gán, Dispatcher và Admin liệt kê toàn hệ thống. | Quyền truy cập trong FRD |
| `SM-REQ-08` | Danh sách hỗ trợ bộ lọc trạng thái, phân trang và thứ tự sắp xếp xác định. | Danh sách vận đơn trong FRD và API Contract |
| `SM-REQ-09` | Quyền đọc chi tiết được kiểm tra theo vai trò và quan hệ với vận đơn: chủ vận đơn, tài xế được gán, Dispatcher hoặc Admin. | Quyền truy cập trong FRD; `BR15` |
| `SM-REQ-10` | Dữ liệu trả về thống nhất với cấu trúc `Shipment` của REST API, bao gồm tọa độ điểm lấy/giao và các mốc thời gian. | API Contract |
| `SM-REQ-11` | Customer và Dispatcher đang hoạt động có thể tra cứu gợi ý địa chỉ từ tọa độ. Tạo vận đơn từ địa chỉ và tọa độ nhập trực tiếp vẫn hoạt động khi lookup không khả dụng. | `FR-UC01-07`. [OpenAPI](../../api/openapi.yaml) |

## 5. Quy tắc nghiệp vụ và bảo toàn dữ liệu

1. Mỗi vận đơn được định danh nội bộ bằng UUID và có `trackingCode` duy nhất phục vụ tra cứu/nghiệp vụ.
2. Khách hàng nhận vận đơn phải tồn tại, có vai trò `CUSTOMER` và `is_active = true`.
3. `CUSTOMER` không được gán `customerId` tùy ý; `DISPATCHER` phải chỉ định khách hàng hợp lệ.
4. `CREATED` là trạng thái khởi tạo; chỉ quy trình phân công mới chuyển vận đơn sang `ASSIGNED`.
5. Bản ghi `SHIPMENT_CREATED` được lưu cùng vận đơn và một thông điệp Outbox có routing key `shipment.created`.
6. `Idempotency-Key` đại diện cho một lệnh logic; client phải giữ nguyên khóa và payload trong mỗi lần thử lại. Khóa không được sử dụng lại cho lệnh khác.
7. Yêu cầu thiếu quyền hoặc bị từ chối không được tạo vận đơn hay sự kiện nghiệp vụ.
8. Các truy vấn danh sách và chi tiết phải áp dụng quyền truy cập ngay tại truy vấn/kiểm tra phía server; không phụ thuộc vào việc Frontend ẩn dữ liệu.

## 6. Luồng nghiệp vụ

### 6.1. Tạo vận đơn

1. Customer hoặc Dispatcher nhập thông tin vận đơn và gửi yêu cầu có Bearer token, `Idempotency-Key`.
2. Hệ thống xác minh token, kiểm tra người dùng và quyền thực hiện.
3. Hệ thống xác minh thông tin người nhận, vị trí, khối lượng và Customer sở hữu.
4. Hệ thống kiểm tra khóa idempotency; nếu cùng lệnh đã xử lý thì trả vận đơn tương ứng.
5. Hệ thống sinh UUID và mã tracking, ghi dữ liệu vận đơn, lịch sử sự kiện và Outbox trong cùng transaction.
6. Hệ thống commit, trả `201 Created` với đối tượng `Shipment`.

### 6.2. Tra cứu danh sách

1. Người dùng gửi JWT và các tham số lọc/phân trang.
2. Hệ thống xác minh danh tính, vai trò và tham số.
3. Hệ thống truy vấn các vận đơn thuộc phạm vi truy cập, áp dụng bộ lọc trạng thái và sắp xếp.
4. Hệ thống trả danh sách và tổng số bản ghi phù hợp.

### 6.3. Tra cứu chi tiết

1. Người dùng gửi JWT và `shipmentId`.
2. Hệ thống xác minh danh tính, kiểm tra vận đơn tồn tại và xác định quan hệ truy cập.
3. Nếu được phép, hệ thống trả dữ liệu đầy đủ của vận đơn.

## 7. Trường hợp ngoại lệ

| Trường hợp | Kết quả yêu cầu |
|---|---|
| Dữ liệu tạo vận đơn, `shipmentId` hoặc query parameter không hợp lệ | HTTP `400`; không thay đổi dữ liệu |
| Thiếu JWT, JWT sai/hết hạn hoặc tài khoản không hoạt động | HTTP `401` |
| Người dùng không có quyền tạo/xem vận đơn | HTTP `403` |
| Customer được Dispatcher chỉ định không hợp lệ | HTTP `400` |
| Vận đơn truy vấn chi tiết không tồn tại | HTTP `404` |
| Khóa idempotency được dùng lại cho nội dung khác | HTTP `409` |
| Xung đột ràng buộc duy nhất khi tạo | HTTP `409` |
| Không thể kết nối PostgreSQL | HTTP `503` |
| Lỗi máy chủ không xác định trong xử lý | HTTP `500` |

## 8. Acceptance Criteria

| Mã | Given (điều kiện) | When (thao tác) | Then (kết quả kiểm chứng) | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `SM-AC-01` | Tài khoản `CUSTOMER` đang hoạt động, JWT hợp lệ, dữ liệu tạo vận đơn hợp lệ | Customer gửi `POST /api/v1/shipments` kèm `Idempotency-Key` | HTTP 201; `customerId` lấy từ JWT; trạng thái `CREATED` | SM-REQ-01, SM-REQ-04 | SM-TC-01 |
| `SM-AC-02` | Dispatcher và Customer được chỉ định đều hợp lệ | Dispatcher tạo vận đơn cho `customerId` được chỉ định | HTTP 201; vận đơn tham chiếu đúng Customer | SM-REQ-02 | SM-TC-02 |
| `SM-AC-03` | Request có trường thiếu, tọa độ/khối lượng sai hoặc quy tắc `customerId` không thỏa | Client gửi lệnh tạo vận đơn | HTTP 400 hoặc 403 phù hợp; không tạo bản ghi | SM-REQ-03 | SM-TC-03, SM-TC-04 |
| `SM-AC-04` | Dữ liệu tạo vận đơn hợp lệ | Thực hiện lệnh tạo mới | Mã tracking duy nhất, `driverId=null`, `version=0`, `lateRisk=false` | SM-REQ-04 | SM-TC-05 |
| `SM-AC-05` | Có PostgreSQL transaction cho thao tác tạo | Tạo vận đơn hoặc gây lỗi trước COMMIT | Cùng ghi shipment/history/outbox khi thành công; rollback toàn bộ khi lỗi | SM-REQ-05 | SM-TC-06, SM-TC-07 |
| `SM-AC-06` | Khóa idempotency đã được sử dụng hoặc hai request cùng khóa đồng thời | Gửi lại cùng nội dung hoặc nội dung khác | Cùng nội dung dùng lại vận đơn, không tạo trùng; nội dung khác HTTP 409 | SM-REQ-06 | SM-TC-06, SM-TC-09, SM-TC-10 |
| `SM-AC-07` | Có nhiều Customer và Driver. Có Driver thiếu hồ sơ và Driver có hồ sơ nhưng chưa có đơn | Gọi GET danh sách bằng từng vai trò | Customer chỉ thấy đơn của mình. Driver chỉ thấy đơn được gán, kể cả trang rỗng. Thiếu hồ sơ nhận `403`. Dispatcher/Admin thấy theo quyền | SM-REQ-07 | SM-TC-08 |
| `SM-AC-08` | Có nhiều vận đơn ở các trạng thái và thời điểm khác nhau | GET danh sách với `status`, `limit`, `offset` | Lọc, đếm tổng, thứ tự và phân trang chính xác; tham số sai HTTP 400 | SM-REQ-08 | SM-TC-13 |
| `SM-AC-09` | Có vận đơn thuộc Customer và tài xế được phân công cụ thể | Từng vai trò gọi GET chi tiết theo `shipmentId` | Được quyền HTTP 200; không có quyền 403; ID sai 400; không tồn tại 404 | SM-REQ-09 | SM-TC-11 |
| `SM-AC-10` | Có dữ liệu vận đơn với tọa độ và các mốc thời gian | Đọc kết quả create/list/detail | Cấu trúc `Shipment` thống nhất, thời điểm ISO 8601, tọa độ không đảo | SM-REQ-10 | SM-TC-12 |
| `SM-AC-11` | Có tọa độ hợp lệ và mock provider. Kiểm tra thêm khi provider tắt hoặc lỗi | Tra cứu gợi ý rồi gửi POST tạo vận đơn với địa chỉ/tọa độ trực tiếp | Lookup trả kết quả hoặc lỗi theo hợp đồng. POST hợp lệ vẫn ghi vận đơn, lịch sử và Outbox | SM-REQ-11 | SM-TC-14, TC-UC01-11 |


## Bổ sung được duyệt: tìm kiếm danh sách phục vụ UI/UX

Theo yêu cầu người dùng cho phép bổ sung Backend hỗ trợ UI, giữ nguyên chức năng core. Truy vết: `SM-REQ-07/08 và quyền đọc danh sách trong FRD`; hợp đồng tại `docs/api/openapi.yaml`.

- `SM-SEARCH-REQ-01`: Query `q` tùy chọn, tối đa 100 ký tự Unicode, trim; rỗng tương đương không lọc. Tìm chuỗi con trong mã vận đơn, tên hoặc số điện thoại người nhận, không phân biệt hoa/thường và dấu tiếng Việt; `%`, `_`, `\` được hiểu là ký tự thường. Query lặp, dạng mảng/object hoặc ký tự điều khiển bị từ chối 400.
- `SM-SEARCH-REQ-02`: Lọc trong phạm vi quyền hiện hành trước đếm tổng và phân trang; giữ thứ tự cũ, response và các API ghi. Không đổi điều kiện khả dụng/phân công hoặc ETA.

| AC | Given | When | Then |
|---|---|---|---|
| `SM-SEARCH-AC-01` | Có nhiều trang dữ liệu được phép đọc | Tìm tên không dấu hoặc định danh nằm ngoài trang đầu | Trả đúng trang kết quả và tổng số sau lọc, không yêu cầu tải toàn bộ danh sách |
| `SM-SEARCH-AC-02` | Có dữ liệu ngoài quyền hoặc không đủ điều kiện | Tìm bằng query khớp dữ liệu đó | Không trả dữ liệu hoặc tổng số ngoài quyền/điều kiện; không ghi thay đổi nghiệp vụ |
| `SM-SEARCH-AC-03` | Có query hợp lệ và sai định dạng | Gọi API với chuỗi rỗng, wildcard literal, q lặp/điều khiển/quá dài | Không lọc với chuỗi rỗng; không mở rộng wildcard; query sai trả 400 |

## D2.5b.4h.5 · F03

`SM-AC-BUSINESS-SORT` (UC01/UC02, `FR-COM-02`). Khi Dispatcher mở danh sách chung, phân trang theo mốc tạo, phân công hoặc đổi trạng thái gần nhất. GPS và ETA không ảnh hưởng thứ tự. API mặc định theo ngày tạo.

## D2.5c.2 — Azure Maps location selection

`SM-AC-MAPS-01` (SM-REQ-03/11, FR-UC01-03/07): Given the Cloud Azure map build, when a Customer or Dispatcher selects a location by click/drag/zoom or enters coordinates manually, then the form retains the existing address and coordinate fields and uses viewport attribution with the authenticated basemap. Reverse geocoding stays disabled. Given a provider failure, the valid manual shipment request remains possible.
