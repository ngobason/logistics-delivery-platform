# FUNCTIONAL REQUIREMENTS DOCUMENT (FRD)

## 1. Tổng quan chức năng

Logistics & Delivery Platform hỗ trợ quy trình giao nhận hàng từ khi khởi tạo vận đơn, phân công tài xế, lấy hàng, vận chuyển đến khi giao thành công hoặc ghi nhận giao thất bại. Hệ thống cung cấp khả năng tiếp nhận vị trí tài xế, theo dõi hành trình gần thời gian thực, tra cứu lịch sử và gửi thông báo theo sự kiện nghiệp vụ.

Các chức năng được tổ chức theo tám Use Case:

| Mã | Chức năng | Actor chính | Yêu cầu nghiệp vụ liên quan |
|---|---|---|---|
| UC01 | Create Shipment | Customer, Dispatcher | BREQ-01, BREQ-13, BREQ-14 |
| UC02 | Assign Shipment to Driver | Dispatcher | BREQ-02, BREQ-13 |
| UC03 | Update Pickup / Delivery Status | Driver, Administrator | BREQ-03, BREQ-13, BREQ-14 |
| UC04 | Submit Driver Location | Driver / GPS Simulator | BREQ-04, BREQ-05, BREQ-13 |
| UC05 | Track Shipment Status | Customer, Dispatcher | BREQ-06, BREQ-12 |
| UC06 | Delivery History | Customer, Driver, Dispatcher, Administrator | BREQ-07, BREQ-14 |
| UC07 | Failed / Late Delivery | Driver, Dispatcher, System | BREQ-08, BREQ-09 |
| UC08 | Customer Notifications | System, Customer | BREQ-10, BREQ-11, BREQ-13 |

Các yêu cầu hỗ trợ về xác thực, phân quyền, tính nhất quán, phục hồi sau lỗi và bảo vệ dữ liệu áp dụng xuyên suốt các Use Case.

## 2. Actor và phân quyền chức năng

| Chức năng | Customer | Driver | Dispatcher | Administrator |
|---|:---:|:---:|:---:|:---:|
| Tạo vận đơn | Có | — | Có | — |
| Xem danh sách vận đơn | Đơn của mình | Đơn được phân công, cần hồ sơ tài xế | Có | Có |
| Xem chi tiết vận đơn | Đơn của mình | Đơn được phân công | Có | Có |
| Phân công tài xế | — | — | Có | — |
| Cập nhật trạng thái giao hàng | — | Đơn được phân công | — | Có |
| Gửi tọa độ GPS | — | Có | — | — |
| Theo dõi trạng thái / vị trí | Đơn của mình | Đơn được phân công | Có | Có |
| Tra cứu lịch sử | Đơn của mình | Đơn được phân công | Có | Có |
| Báo cáo giao thất bại | — | Đơn được phân công | — | Theo quyền cập nhật trạng thái |
| Xem danh sách tài xế gần vị trí | — | — | Có | Có |
| Xem danh sách tài xế khả dụng | — | — | Có | Có |
| Gợi ý địa chỉ từ tọa độ khi nhập vận đơn | Có | — | Có | — |

Quyền truy cập ngoài vai trò còn phụ thuộc vào quan hệ giữa người dùng và vận đơn. Các yêu cầu riêng về giám sát, quản trị và gửi thông báo của hệ thống không đồng nghĩa với quyền tùy ý thay đổi trạng thái vận đơn.

## 3. Quy tắc nghiệp vụ

| Mã | Quy tắc |
|---|---|
| BR01 | Mỗi vận đơn phải có `trackingCode` duy nhất. |
| BR02 | Vận đơn vừa tạo có trạng thái `CREATED`. |
| BR03 | Chỉ tài xế hợp lệ với trạng thái `AVAILABLE` mới được phân công. |
| BR04 | Một vận đơn đang thực hiện chỉ có một tài xế được phân công tại một thời điểm. |
| BR05 | Thao tác phân công phải kiểm soát xung đột cập nhật và phân công tài xế đồng thời. |
| BR06 | Trạng thái vận đơn chỉ thay đổi theo State Machine được quy định tại Mục 4. |
| BR07 | Chỉ tài xế được phân công hoặc Administrator được cấp quyền mới cập nhật trạng thái giao hàng. |
| BR08 | Mỗi thay đổi trạng thái hợp lệ phải có bản ghi lịch sử sự kiện tương ứng. |
| BR09 | Mỗi điểm GPS có mã định danh, tọa độ và thời điểm ghi nhận hợp lệ. |
| BR10 | Điểm GPS đến muộn không được ghi đè vị trí hiện tại bằng dữ liệu cũ hơn. |
| BR11 | Việc gửi lại cùng một thao tác hoặc sự kiện không được tạo thay đổi nghiệp vụ trùng lặp. |
| BR12 | Vị trí hiển thị theo vận đơn phải tương ứng với tài xế được phân công và giới hạn vòng đời vận đơn. |
| BR13 | `DELIVERED` và `FAILED_DELIVERY` là các trạng thái kết thúc của luồng giao hàng quy định. |
| BR14 | Việc gửi thông báo gặp lỗi không được hủy giao dịch thay đổi trạng thái vận đơn đã hoàn tất. |
| BR15 | Việc cung cấp thông tin theo mã theo dõi phải tuân theo quyền truy cập và giới hạn dữ liệu; không mặc định cho phép tra cứu công khai thông tin nhạy cảm. |
| BR16 | Dữ liệu nghiệp vụ chính được lưu bền vững; dữ liệu vị trí hiện tại có thể được phục vụ qua bộ nhớ đệm với cơ chế đối chiếu lịch sử. |

## 4. Vòng đời và trạng thái vận đơn

### 4.1. Danh mục trạng thái

| Trạng thái | Ý nghĩa |
|---|---|
| `CREATED` | Vận đơn đã được tạo, chờ phân công tài xế. |
| `ASSIGNED` | Vận đơn đã được phân công cho tài xế. |
| `PICKED_UP` | Tài xế đã lấy hàng. |
| `IN_TRANSIT` | Hàng đang được vận chuyển đến điểm giao. |
| `DELIVERED` | Giao hàng thành công. |
| `FAILED_DELIVERY` | Không thể hoàn thành giao hàng và có lý do ghi nhận. |

### 4.2. Chuyển trạng thái hợp lệ

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> ASSIGNED
    ASSIGNED --> PICKED_UP
    PICKED_UP --> IN_TRANSIT
    IN_TRANSIT --> DELIVERED
    IN_TRANSIT --> FAILED_DELIVERY
    DELIVERED --> [*]
    FAILED_DELIVERY --> [*]
```

Không cho phép chuyển ngược hoặc bỏ qua trạng thái. `LATE_RISK` là thuộc tính cảnh báo, không phải một trạng thái trong State Machine. Khi một vận đơn ở trạng thái kết thúc, các yêu cầu cập nhật tiếp theo không được làm thay đổi kết quả giao hàng thông qua luồng cập nhật thông thường.

## 5. UC01 – Create Shipment

### 5.1. Mô tả

Customer tạo vận đơn cho chính mình. Dispatcher có thể tạo vận đơn thay mặt Customer được chỉ định. Hệ thống kiểm tra yêu cầu, tạo mã theo dõi duy nhất, lưu vận đơn và ghi nhận sự kiện khởi tạo.

### 5.2. Đầu vào và đầu ra

| Loại | Nội dung |
|---|---|
| Đầu vào bắt buộc | `recipientName`, `recipientPhone`, `pickup` (địa chỉ và tọa độ), `dropoff` (địa chỉ và tọa độ), `weightKg`. |
| Đầu vào theo vai trò | `customerId`: Dispatcher cung cấp; Customer được xác định từ danh tính đã xác thực. |
| Đầu vào tùy chọn | `promisedDeliveryAt`. |
| Thông tin điều khiển | JWT hợp lệ và `Idempotency-Key` cho thao tác tạo vận đơn. |
| Đầu ra | Vận đơn có `id`, `trackingCode`, `customerId`, `currentStatus`, `version`, thời điểm tạo/cập nhật và các thông tin vận đơn. |

### 5.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC01-01 | Hệ thống phải cho phép Customer tạo vận đơn thuộc tài khoản của mình. |
| FR-UC01-02 | Hệ thống phải cho phép Dispatcher tạo vận đơn cho Customer hợp lệ được chỉ định. |
| FR-UC01-03 | Hệ thống phải kiểm tra các trường bắt buộc, định dạng tọa độ, khối lượng dương và các ràng buộc dữ liệu trước khi tạo. |
| FR-UC01-04 | Hệ thống phải tạo `trackingCode` duy nhất và khởi tạo trạng thái `CREATED`. |
| FR-UC01-05 | Hệ thống phải lưu vận đơn và ghi sự kiện `SHIPMENT_CREATED` một cách nhất quán với giao dịch tạo vận đơn. |
| FR-UC01-06 | Yêu cầu gửi lại cùng `Idempotency-Key` và cùng nội dung phải trả về kết quả của thao tác đã được xử lý; sử dụng cùng khóa cho nội dung khác phải bị từ chối. |
| FR-UC01-07 | Customer và Dispatcher có thể tra cứu gợi ý địa chỉ từ tọa độ. Khi tra cứu không khả dụng, người dùng vẫn có thể nhập địa chỉ và tọa độ để tạo vận đơn. |

Xem [Shipment Management](../features/shipment-management/requirements.md) để biết tiêu chí kiểm chứng và [OpenAPI](../api/openapi.yaml) để biết hợp đồng HTTP.

### 5.4. Luồng chính

1. Người dùng chọn tạo vận đơn và nhập dữ liệu.
2. Hệ thống xác thực người dùng và xác định quyền tạo vận đơn.
3. Hệ thống kiểm tra nội dung yêu cầu và danh tính Customer nhận vận đơn.
4. Hệ thống kiểm tra khóa idempotency, cấp định danh vận đơn và mã theo dõi.
5. Hệ thống lưu vận đơn với trạng thái `CREATED`, phiên bản khởi tạo và lịch sử sự kiện liên quan.
6. Hệ thống trả thông tin vận đơn được tạo.

### 5.5. Luồng ngoại lệ

- Thiếu hoặc sai dữ liệu: yêu cầu bị từ chối, không tạo vận đơn.
- Người dùng không có quyền hoặc Customer không hợp lệ: từ chối thao tác.
- Khóa idempotency bị dùng lại cho nội dung khác: báo xung đột, không tạo thêm vận đơn.
- Lỗi lưu trữ: không trả kết quả tạo thành công khi giao dịch chưa được xác nhận.

### 5.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC01-01 | Customer tạo dữ liệu hợp lệ nhận được vận đơn thuộc chính tài khoản mình, trạng thái `CREATED`. |
| AC-UC01-02 | Dispatcher tạo vận đơn hợp lệ cho Customer được chỉ định, trả về đúng `customerId`. |
| AC-UC01-03 | Mỗi vận đơn tạo mới có `trackingCode` duy nhất. |
| AC-UC01-04 | Yêu cầu trùng idempotency không sinh thêm vận đơn hoặc lịch sử khởi tạo trùng. |
| AC-UC01-05 | Request không hợp lệ hoặc không có quyền không tạo bản ghi vận đơn. |

## 6. UC02 – Assign Shipment to Driver

### 6.1. Mô tả

Dispatcher lựa chọn tài xế đang rảnh để thực hiện một vận đơn ở trạng thái `CREATED`. Thông tin vị trí có thể hỗ trợ tìm tài xế ở gần điểm lấy hàng. Việc lựa chọn tài xế không thay thế thao tác xác nhận phân công của Dispatcher.

### 6.2. Đầu vào và đầu ra

| Loại | Nội dung |
|---|---|
| Đầu vào | `shipmentId`, `driverId`, `expectedVersion`. |
| Thông tin điều khiển | JWT của Dispatcher; `Idempotency-Key`. |
| Dữ liệu hỗ trợ lựa chọn | Tài xế `AVAILABLE`; tọa độ điểm lấy hàng và vị trí mới nhất phù hợp. |
| Đầu ra | Vận đơn được gắn `driverId`, trạng thái `ASSIGNED`, phiên bản mới và lịch sử phân công. |

### 6.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC02-01 | Hệ thống phải cung cấp cho Dispatcher danh sách vận đơn chờ phân công. |
| FR-UC02-02 | Hệ thống phải hỗ trợ truy vấn tài xế `AVAILABLE` gần vị trí được chọn khi có dữ liệu vị trí hợp lệ. |
| FR-UC02-03 | Hệ thống chỉ cho phép phân công vận đơn đang ở trạng thái `CREATED` cho tài xế hợp lệ và đang rảnh. |
| FR-UC02-04 | Hệ thống phải kiểm tra `expectedVersion` và ngăn các phân công cạnh tranh gây mâu thuẫn. |
| FR-UC02-05 | Phân công hợp lệ phải chuyển vận đơn sang `ASSIGNED`, ghi nhận tài xế, cập nhật tình trạng sẵn sàng của tài xế và ghi sự kiện `DRIVER_ASSIGNED` nhất quán. |
| FR-UC02-06 | Các yêu cầu lặp lại phải tuân thủ idempotency và không tạo phân công trùng. |
| FR-UC02-07 | Dispatcher và Administrator có thể xem danh sách tài xế khả dụng có phân trang khi chưa có dữ liệu GPS. Điều kiện và quyền thực hiện lệnh phân công vẫn áp dụng riêng. |

Xem [Dispatch](../features/dispatch/requirements.md) và [OpenAPI](../api/openapi.yaml) để đối chiếu hai hình thức tra cứu tài xế.

### 6.4. Luồng chính

1. Dispatcher chọn vận đơn `CREATED`.
2. Hệ thống hiển thị thông tin vận đơn và các tài xế phù hợp; dữ liệu geospatial được sử dụng khi khả dụng.
3. Dispatcher chọn tài xế.
4. Hệ thống xác thực quyền, kiểm tra phiên bản vận đơn và trạng thái sẵn sàng của tài xế.
5. Hệ thống lưu phân công, cập nhật vận đơn và ghi lịch sử sự kiện.
6. Hệ thống trả về vận đơn sau phân công.

### 6.5. Luồng ngoại lệ

- Vận đơn không còn ở `CREATED` hoặc phiên bản không khớp: từ chối do xung đột.
- Tài xế không tồn tại hoặc không `AVAILABLE`: từ chối phân công.
- Không có dữ liệu vị trí đủ mới: không được xem đó là bằng chứng tài xế gần điểm lấy hàng; Dispatcher vẫn có thể phân công theo điều kiện nghiệp vụ hợp lệ.
- Hai yêu cầu phân công cạnh tranh: chỉ thao tác thỏa điều kiện cập nhật được chấp nhận.

### 6.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC02-01 | Dispatcher phân công thành công vận đơn `CREATED` cho tài xế `AVAILABLE`, vận đơn chuyển thành `ASSIGNED`. |
| AC-UC02-02 | Tài xế đang bận hoặc vận đơn đã phân công không được phân công lại trong luồng này. |
| AC-UC02-03 | Xung đột phiên bản trả về lỗi và không làm thay đổi phân công đã lưu. |
| AC-UC02-04 | Có thể truy vấn tài xế gần điểm được chỉ định khi dữ liệu vị trí hợp lệ. |
| AC-UC02-05 | Yêu cầu lặp không tạo thêm sự kiện phân công không cần thiết. |

## 7. UC03 – Update Pickup / Delivery Status

### 7.1. Mô tả

Tài xế được phân công cập nhật các mốc lấy hàng, bắt đầu vận chuyển và kết thúc giao hàng. Administrator được cấp quyền có thể cập nhật theo cùng quy tắc chuyển trạng thái. Mọi thay đổi phải giữ được tính nhất quán của trạng thái hiện tại và lịch sử sự kiện.

### 7.2. Đầu vào và đầu ra

| Loại | Nội dung |
|---|---|
| Đầu vào | `shipmentId`, `newStatus`, `expectedVersion`; `reason` khi chuyển sang `FAILED_DELIVERY`. |
| Thông tin điều khiển | JWT hợp lệ; `Idempotency-Key`. |
| Đầu ra | Vận đơn với `currentStatus`, `version`, thời điểm cập nhật và lịch sử thay đổi trạng thái. |

### 7.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC03-01 | Hệ thống chỉ cho phép Driver được phân công hoặc Administrator được cấp quyền cập nhật trạng thái. |
| FR-UC03-02 | Hệ thống chỉ chấp nhận các chuyển trạng thái được liệt kê trong Mục 4. |
| FR-UC03-03 | Hệ thống phải kiểm tra `expectedVersion` để phát hiện cập nhật đồng thời. |
| FR-UC03-04 | Khi chuyển sang `FAILED_DELIVERY`, phải có `reason` không rỗng. |
| FR-UC03-05 | Thay đổi hợp lệ phải cập nhật trạng thái, phiên bản, lịch sử sự kiện và thông điệp Outbox liên quan trong một giao dịch nhất quán. |
| FR-UC03-06 | Khi vận đơn chuyển sang `DELIVERED` hoặc `FAILED_DELIVERY`, tài xế được giải phóng khỏi nhiệm vụ theo quy tắc phân công. |
| FR-UC03-07 | Thao tác bị gửi lại cùng khóa idempotency và nội dung không được tạo chuyển trạng thái trùng. |

### 7.4. Luồng chính

1. Driver mở vận đơn được phân công và chọn trạng thái kế tiếp.
2. Hệ thống xác thực người dùng và kiểm tra quyền đối với vận đơn.
3. Hệ thống kiểm tra phiên bản và trạng thái kế tiếp hợp lệ.
4. Hệ thống cập nhật trạng thái, ghi lịch sử và ghi nhận sự kiện cần phát trong giao dịch.
5. Hệ thống trả thông tin vận đơn sau cập nhật.

### 7.5. Luồng ngoại lệ

- Người dùng không có quyền đối với vận đơn: từ chối.
- Chuyển sai thứ tự hoặc cập nhật trạng thái kết thúc: từ chối do chuyển trạng thái không hợp lệ.
- Thiếu lý do khi giao thất bại: từ chối dữ liệu đầu vào.
- Phiên bản không khớp: từ chối do xung đột.
- Yêu cầu lặp hợp lệ: trả kết quả tương ứng, không thực hiện thêm một thay đổi.

### 7.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC03-01 | Chuyển `ASSIGNED → PICKED_UP → IN_TRANSIT → DELIVERED` thành công theo từng bước. |
| AC-UC03-02 | Không thể chuyển trực tiếp `ASSIGNED → DELIVERED` hoặc thay đổi từ trạng thái kết thúc. |
| AC-UC03-03 | Driver không được phân công không thể cập nhật vận đơn. |
| AC-UC03-04 | `FAILED_DELIVERY` chỉ được chấp nhận từ `IN_TRANSIT` với lý do hợp lệ. |
| AC-UC03-05 | Lịch sử chứa đúng chuyển trạng thái và phiên bản vận đơn được cập nhật. |
| AC-UC03-06 | Yêu cầu trùng và yêu cầu phiên bản cũ không tạo thêm thay đổi nghiệp vụ. |

## 8. UC04 – Submit Driver Location

### 8.1. Mô tả

Driver hoặc công cụ mô phỏng đại diện cho tài xế gửi các điểm GPS có thời điểm ghi nhận và mã định danh riêng. Hệ thống tiếp nhận theo lô, kiểm tra dữ liệu và quyền, chuyển sự kiện vào luồng xử lý bất đồng bộ; vị trí hiện tại và lịch sử hành trình được quản lý theo thứ tự thời gian.

### 8.2. Đầu vào và đầu ra

| Loại | Nội dung |
|---|---|
| Đầu vào | Một lô `events` từ 1 đến 100 điểm; mỗi điểm có `eventId`, `latitude`, `longitude`, `sequenceNumber`, `recordedAt`. |
| Đầu vào tùy chọn | `shipmentId`, `speedKmh`, `heading`. |
| Danh tính | Driver được xác thực; `driverId` được suy ra từ tài khoản, không tin cậy một `driverId` do client tự khai. |
| Đầu ra tiếp nhận | Số điểm được chấp nhận đưa vào xử lý và danh sách `eventIds`. |
| Đầu ra xử lý | Vị trí mới nhất hợp lệ của tài xế và lịch sử GPS theo chính sách lưu trữ. |

Phản hồi chấp nhận tiếp nhận không đồng nghĩa toàn bộ các điểm đã được ghi xong xuống các kho dữ liệu phục vụ tra cứu.

### 8.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC04-01 | Hệ thống phải cho phép Driver được xác thực gửi một hoặc nhiều điểm GPS trong một yêu cầu. |
| FR-UC04-02 | Hệ thống phải kiểm tra tọa độ, `eventId`, số thứ tự và thời gian ghi nhận của từng điểm. |
| FR-UC04-03 | Điểm GPS gắn với vận đơn chỉ được chấp nhận khi quan hệ phân công giữa tài xế và vận đơn hợp lệ. |
| FR-UC04-04 | Hệ thống phải có cơ chế chuyển các điểm hợp lệ sang quá trình xử lý bất đồng bộ và phản hồi kết quả tiếp nhận. |
| FR-UC04-05 | Sự kiện trùng `eventId` không được tạo bản ghi lịch sử GPS trùng. |
| FR-UC04-06 | Điểm có `recordedAt` cũ hơn vị trí hiện tại phải được xử lý mà không ghi đè vị trí mới hơn; `sequenceNumber` được sử dụng để xác định thứ tự khi các thời điểm bằng nhau. |
| FR-UC04-07 | Thiết bị/Simulator phải có khả năng lưu tạm dữ liệu khi mất kết nối và gửi bù theo lô sau khi phục hồi kết nối, giữ nguyên mã định danh và thời điểm phát sinh. |
| FR-UC04-08 | Khi quá trình xử lý gặp lỗi, thông điệp chưa xử lý thành công phải có khả năng được giao lại; các lần xử lý lại không làm sai lệch vị trí hoặc lịch sử. |

### 8.4. Luồng chính

1. Thiết bị tài xế ghi nhận tọa độ và thời điểm của một hoặc nhiều sự kiện.
2. Thiết bị gửi batch GPS cùng thông tin xác thực.
3. Hệ thống kiểm tra định dạng, danh tính tài xế và quyền gắn vị trí với vận đơn.
4. Hệ thống chuyển các sự kiện hợp lệ vào hàng đợi và trả kết quả chấp nhận tiếp nhận.
5. Bộ xử lý GPS loại trùng, lưu lịch sử và cập nhật vị trí hiện tại nếu điểm mới hơn.
6. Hệ thống cung cấp dữ liệu vị trí cho chức năng theo dõi.

### 8.5. Luồng ngoại lệ

- GPS ngoài miền tọa độ hợp lệ, timestamp không hợp lệ hoặc lô trống/quá giới hạn: từ chối yêu cầu.
- Điểm ghi nhận trong tương lai vượt giới hạn chấp nhận: từ chối yêu cầu.
- `shipmentId` không thuộc tài xế hoặc điểm nằm ngoài vòng đời vận đơn: từ chối.
- Mất kết nối: thiết bị giữ các sự kiện chưa gửi, sau đó đồng bộ theo lô.
- Gửi trùng hoặc nhận sai thứ tự: bảo toàn lịch sử hợp lệ, không làm vị trí hiện tại bị lùi thời gian.
- Broker/Worker gián đoạn: phản hồi tiếp nhận theo kết quả xác nhận của Broker; thông điệp cần xử lý lại không được ghi trùng dữ liệu.

### 8.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC04-01 | Batch GPS hợp lệ được chấp nhận, trả số lượng và mã định danh điểm đã tiếp nhận. |
| AC-UC04-02 | Tọa độ sai, dữ liệu không hợp lệ hoặc gửi GPS cho vận đơn không được phân công bị từ chối. |
| AC-UC04-03 | Hai lần gửi cùng `eventId` không tạo hai bản ghi lịch sử cho cùng một sự kiện. |
| AC-UC04-04 | Điểm cũ gửi sau không thay thế vị trí mới nhất của tài xế. |
| AC-UC04-05 | Dữ liệu lưu tạm được gửi bù sau khi kết nối phục hồi và vẫn giữ đúng thời điểm ghi nhận. |
| AC-UC04-06 | Khi Worker bị gián đoạn, các sự kiện chưa xử lý hoàn tất có thể được tiếp tục xử lý an toàn. |

## 9. UC05 – Track Shipment Status

### 9.1. Mô tả

Người dùng được cấp quyền xem trạng thái vận đơn, tài xế được phân công và vị trí GPS mới nhất phù hợp. Hệ thống cung cấp dữ liệu tại một thời điểm (snapshot) và cập nhật qua Server-Sent Events (SSE) để hiển thị trên bản đồ.

### 9.2. Đầu vào và đầu ra

| Loại | Nội dung |
|---|---|
| Đầu vào | `shipmentId` và thông tin xác thực hợp lệ. |
| Đầu ra | `shipmentId`, `trackingCode`, `currentStatus`, `version`, `driverId`, `location`, `stale`, `complete`; thời gian giao dự kiến khi có. |
| Cập nhật realtime | Các sự kiện SSE phản ánh snapshot mới và kết thúc theo dõi khi vận đơn hoàn tất. |

### 9.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC05-01 | Hệ thống phải xác thực và kiểm tra quyền truy cập trước khi trả trạng thái/vị trí vận đơn. |
| FR-UC05-02 | Hệ thống phải cung cấp snapshot chứa trạng thái, thông tin tài xế và vị trí mới nhất liên quan đến vận đơn khi có dữ liệu. |
| FR-UC05-03 | Hệ thống phải hỗ trợ truyền các bản cập nhật vị trí gần thời gian thực qua SSE. |
| FR-UC05-04 | Vị trí đến muộn hoặc không thuộc tài xế được phân công không được làm sai lệch vị trí hiển thị. |
| FR-UC05-05 | Dữ liệu vị trí thiếu hoặc đã cũ phải được thể hiện phù hợp, không mô tả thành vị trí mới nhận. |
| FR-UC05-06 | Khi SSE gián đoạn, giao diện phải có khả năng kết nối lại và lấy lại snapshot mới nhất sau khi xác thực. |
| FR-UC05-07 | Sau khi vận đơn kết thúc, luồng theo dõi phải thể hiện trạng thái hoàn tất và ngừng cập nhật vị trí trực tiếp cho vận đơn đó. |

### 9.4. Luồng chính

1. Customer/Dispatcher hoặc người dùng được cấp quyền mở chi tiết vận đơn.
2. Hệ thống xác thực, kiểm tra quyền và trả snapshot trạng thái/vị trí.
3. Frontend hiển thị tiến trình giao hàng và vị trí trên bản đồ.
4. Frontend duy trì kết nối SSE để nhận snapshot mới.
5. Khi đơn kết thúc, Frontend nhận trạng thái kết thúc và dừng theo dõi trực tiếp.

### 9.5. Luồng ngoại lệ

- Người dùng không được phép: không trả dữ liệu trạng thái/vị trí nhạy cảm.
- Chưa có GPS hoặc GPS quá cũ: cung cấp thông tin về tính mới của vị trí.
- Kết nối SSE bị gián đoạn: kết nối lại, đồng bộ snapshot và tránh áp dụng vị trí cũ hơn.
- Redis không sẵn sàng: lịch sử vị trí đã lưu bền vững có thể được sử dụng nếu có dữ liệu phù hợp.

### 9.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC05-01 | Người dùng có quyền xem được trạng thái hiện tại và vị trí liên quan khi có dữ liệu GPS. |
| AC-UC05-02 | Người dùng không có quyền không đọc được dữ liệu theo dõi của vận đơn khác. |
| AC-UC05-03 | Cập nhật GPS hợp lệ làm thay đổi vị trí hiển thị theo trình tự thời gian. |
| AC-UC05-04 | Khi không có vị trí hoặc vị trí đã cũ, giao diện không tuyên bố đó là dữ liệu thời gian thực. |
| AC-UC05-05 | Mất kết nối SSE và kết nối lại không làm bản đồ bị ghi đè bằng vị trí cũ. |
| AC-UC05-06 | Kết thúc vận đơn dẫn đến trạng thái theo dõi hoàn tất. |

## 10. UC06 – Delivery History

### 10.1. Mô tả

Người dùng được cấp quyền tra cứu các sự kiện thay đổi trạng thái và dữ liệu hành trình GPS liên quan đến vận đơn. Lịch sử trạng thái được tổ chức theo thời điểm xảy ra; dữ liệu hành trình phục vụ dựng lại tuyến di chuyển khi có các điểm GPS đã lưu.

### 10.2. Đầu vào và đầu ra

| Loại | Nội dung |
|---|---|
| Đầu vào | `shipmentId`, thông tin xác thực; `limit` và `offset` đối với lịch sử sự kiện phân trang. |
| Đầu ra lịch sử trạng thái | Các sự kiện gồm `eventId`, `eventType`, `fromStatus`, `toStatus`, `occurredAt`, `reason` khi có; thông tin phân trang. |
| Đầu ra lịch sử vị trí | Các điểm GPS hợp lệ gắn với vận đơn, gồm tọa độ và thời điểm ghi nhận để dựng lại hành trình. |

### 10.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC06-01 | Hệ thống phải cho phép các vai trò được cấp quyền tra cứu lịch sử của vận đơn thuộc phạm vi truy cập. |
| FR-UC06-02 | Lịch sử trạng thái phải chứa các mốc nghiệp vụ đã ghi nhận và có thể truy vấn theo thứ tự thời gian. |
| FR-UC06-03 | Hệ thống phải hỗ trợ phân trang lịch sử trạng thái bằng `limit` và `offset`. |
| FR-UC06-04 | Lý do giao thất bại phải có thể được tra cứu trong sự kiện chuyển sang `FAILED_DELIVERY`. |
| FR-UC06-05 | Lịch sử hành trình GPS phải liên kết với tài xế, vận đơn và thời điểm ghi nhận phù hợp. |
| FR-UC06-06 | Dữ liệu lịch sử đã được ghi nhận không được bị thay đổi tùy tiện bởi thao tác xem hoặc cập nhật trạng thái về sau. |

### 10.4. Luồng chính

1. Người dùng chọn chức năng lịch sử của một vận đơn.
2. Hệ thống xác thực và kiểm tra quyền đối với vận đơn.
3. Hệ thống trả các sự kiện trạng thái đã ghi, có phân trang theo yêu cầu.
4. Khi người dùng yêu cầu xem hành trình, hệ thống cung cấp dữ liệu vị trí gắn với vận đơn nếu có.
5. Frontend hiển thị dòng thời gian và tuyến di chuyển dựa trên dữ liệu đã lưu.

### 10.5. Luồng ngoại lệ

- Vận đơn không tồn tại hoặc không thuộc phạm vi quyền: từ chối theo quy tắc truy cập.
- `limit`/`offset` không hợp lệ: từ chối dữ liệu truy vấn.
- Chưa có dữ liệu GPS: trả kết quả lịch sử hành trình trống hoặc thông tin phù hợp; không tạo điểm GPS giả.

### 10.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC06-01 | Lịch sử trạng thái trả đúng các sự kiện đã được ghi nhận, theo thứ tự thời gian. |
| AC-UC06-02 | `limit` và `offset` tạo kết quả phân trang phù hợp. |
| AC-UC06-03 | Sự kiện giao thất bại có thể thể hiện lý do đã lưu. |
| AC-UC06-04 | Lịch sử GPS phản ánh các điểm gắn với vận đơn và không làm thay đổi dữ liệu nguồn. |
| AC-UC06-05 | Người dùng không được cấp quyền không thể xem lịch sử vận đơn. |

## 11. UC07 – Failed / Late Delivery

### 11.1. Mô tả

UC07 bao gồm hai nghiệp vụ khác nhau: tài xế ghi nhận giao hàng thất bại với lý do cụ thể, và hệ thống đánh giá thông tin giao trễ hoặc nguy cơ giao trễ dựa trên thời hạn cam kết cùng thời gian giao dự kiến.

### 11.2. Đầu vào và đầu ra

| Loại | Nội dung |
|---|---|
| Giao thất bại | `shipmentId`, `newStatus = FAILED_DELIVERY`, `reason`, `expectedVersion`, thông tin xác thực. |
| Đánh giá giao trễ | `currentStatus`, `promisedDeliveryAt`, `estimatedDeliveryAt` nếu có, thời điểm đánh giá. |
| Đầu ra | Trạng thái giao thất bại và sự kiện ghi lý do; hoặc kết quả đánh giá `lateRisk`, `isOverdue` phục vụ cảnh báo. |

### 11.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC07-01 | Hệ thống phải cho phép tài xế được phân công ghi nhận giao thất bại từ trạng thái `IN_TRANSIT`. |
| FR-UC07-02 | Giao thất bại phải đi kèm `reason` không rỗng và được lưu trong lịch sử sự kiện. |
| FR-UC07-03 | Hệ thống phải phân biệt nguy cơ giao trễ (ETA vượt `promisedDeliveryAt`) với việc đã quá hạn ở thời điểm đánh giá. |
| FR-UC07-04 | Khi vận đơn đã kết thúc hoặc không có thời hạn cam kết, hệ thống không tự suy diễn nguy cơ giao trễ từ các trường thiếu dữ liệu. |
| FR-UC07-05 | Kết quả giao thất bại hoặc đánh giá giao trễ phải có thể được cung cấp cho Dispatcher theo quyền truy cập. |
| FR-UC07-06 | Cảnh báo giao trễ không được tự ý thay đổi `currentStatus` sang một trạng thái không có trong State Machine. |

### 11.4. Luồng giao thất bại

1. Driver chọn vận đơn đang `IN_TRANSIT` và nhập lý do không giao được.
2. Hệ thống kiểm tra danh tính, quyền, phiên bản và nội dung lý do.
3. Hệ thống cập nhật trạng thái thành `FAILED_DELIVERY`, ghi sự kiện lịch sử và dữ liệu Outbox liên quan.
4. Hệ thống cung cấp kết quả để Dispatcher tra cứu và hệ thống thông báo sử dụng theo quy tắc kích hoạt.

### 11.5. Luồng đánh giá giao trễ

1. Hệ thống lấy trạng thái và thời hạn cam kết của vận đơn.
2. Nếu có ETA hợp lệ, so sánh `estimatedDeliveryAt` với `promisedDeliveryAt` để xác định `lateRisk`.
3. So sánh thời điểm đánh giá với `promisedDeliveryAt` để xác định `isOverdue` đối với vận đơn chưa kết thúc.
4. Hệ thống cung cấp kết quả đánh giá cho chức năng hiển thị và cảnh báo tương ứng.

### 11.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC07-01 | Vận đơn `IN_TRANSIT` chuyển sang `FAILED_DELIVERY` khi tài xế có quyền cung cấp lý do hợp lệ. |
| AC-UC07-02 | Thiếu lý do hoặc chuyển sai trạng thái bị từ chối, không ghi sự kiện thất bại. |
| AC-UC07-03 | `estimatedDeliveryAt` muộn hơn `promisedDeliveryAt` làm `lateRisk` đúng với vận đơn chưa kết thúc. |
| AC-UC07-04 | Thời điểm hiện tại vượt `promisedDeliveryAt` làm `isOverdue` đúng với vận đơn chưa kết thúc. |
| AC-UC07-05 | `LATE_RISK` không trở thành một giá trị của `currentStatus`. |
| AC-UC07-06 | Người được cấp quyền xem được lý do giao thất bại và thông tin đánh giá giao trễ. |

## 12. UC08 – Customer Notifications

### 12.1. Mô tả

Hệ thống gửi thông báo cho Customer khi xuất hiện các mốc nghiệp vụ quan trọng hoặc ngoại lệ được quy định. Thông báo được xử lý bất đồng bộ để không cản trở giao dịch vận đơn. Kênh gửi có thể là email, webhook hoặc nhà cung cấp thông báo giả lập phù hợp phạm vi MVP.

### 12.2. Sự kiện kích hoạt

| Tình huống | Thông tin thông báo |
|---|---|
| Phân công tài xế | Vận đơn đã được phân công. |
| Đã lấy hàng | Vận đơn chuyển sang `PICKED_UP`. |
| Hoàn tất giao hàng | Vận đơn chuyển sang `DELIVERED`. |
| Giao thất bại | Vận đơn chuyển sang `FAILED_DELIVERY`, có lý do phù hợp. |
| Nguy cơ giao trễ | Có kết quả cảnh báo `lateRisk` hợp lệ theo quy tắc UC07. |
| Tài xế gần điểm giao | Tài xế ở cách điểm giao dưới 1 km, có kiểm soát trùng lặp thông báo. |

### 12.3. Yêu cầu chức năng

| Mã | Yêu cầu |
|---|---|
| FR-UC08-01 | Hệ thống phải xác định các sự kiện cần gửi thông báo theo danh mục kích hoạt được quy định. |
| FR-UC08-02 | Thông báo phải gắn với vận đơn và thông tin sự kiện tương ứng để truy vết và chống gửi trùng. |
| FR-UC08-03 | Việc gửi thông báo phải thực hiện bất đồng bộ, độc lập với kết quả commit giao dịch vận đơn. |
| FR-UC08-04 | Bộ xử lý thông báo phải hỗ trợ xử lý lại lỗi tạm thời theo chính sách retry có giới hạn. |
| FR-UC08-05 | Thông báo không gửi thành công sau giới hạn retry phải được lưu ở luồng lỗi/DLQ theo chính sách để phục vụ kiểm tra và xử lý tiếp. |
| FR-UC08-06 | Khi sự kiện bị nhận lại, hệ thống phải tránh gửi trùng thông báo ngoài chính sách cho phép. |
| FR-UC08-07 | Thông báo khi tài xế ở gần điểm giao phải kiểm soát điều kiện bán kính và tránh kích hoạt lặp liên tục từ các điểm GPS kế tiếp. |

### 12.4. Luồng chính

1. Hệ thống ghi nhận sự kiện nghiệp vụ hoặc điều kiện vị trí làm phát sinh thông báo.
2. Sự kiện được chuyển đến kênh xử lý thông báo theo hợp đồng tương ứng.
3. Bộ xử lý xác định người nhận, nội dung và kênh gửi.
4. Hệ thống gửi thông báo, ghi nhận kết quả và xác nhận đã xử lý thành công.

### 12.5. Luồng ngoại lệ

- Nhà cung cấp trả lỗi tạm thời hoặc timeout: áp dụng chính sách retry.
- Vượt giới hạn thử lại: chuyển thông điệp đến DLQ hoặc luồng xử lý lỗi được quy định.
- Thông điệp giao lại hoặc sự kiện tương đương: kiểm tra chống thông báo trùng.
- Thiếu người nhận hoặc dữ liệu bắt buộc: không gửi thông báo không xác định; ghi nhận lỗi xử lý phù hợp.
- Lỗi gửi thông báo không làm hủy thao tác tạo, phân công hoặc cập nhật vận đơn đã được commit.

### 12.6. Acceptance Criteria

| Mã | Điều kiện nghiệm thu |
|---|---|
| AC-UC08-01 | Một sự kiện nghiệp vụ hợp lệ tạo yêu cầu thông báo đến đúng người nhận theo chính sách. |
| AC-UC08-02 | Sự cố nhà cung cấp thông báo không làm rollback trạng thái vận đơn đã lưu. |
| AC-UC08-03 | Lỗi tạm thời được thử lại theo giới hạn; lỗi kéo dài được đưa vào cơ chế xử lý lỗi/DLQ. |
| AC-UC08-04 | Nhận lại cùng sự kiện không tạo thông báo trùng ngoài chính sách. |
| AC-UC08-05 | Điều kiện tài xế trong bán kính dưới 1 km không gây gửi lặp mỗi lần nhận GPS mới. |

## 13. Yêu cầu chức năng xuyên suốt

### 13.1. Xác thực và phân quyền

| Mã | Yêu cầu |
|---|---|
| FR-COM-01 | Các thao tác nghiệp vụ được bảo vệ phải yêu cầu danh tính người dùng hợp lệ qua JWT Bearer hoặc cơ chế xác thực tương đương được thống nhất trong API Contract. |
| FR-COM-02 | Quyền phải được xác định theo vai trò `CUSTOMER`, `DRIVER`, `DISPATCHER`, `ADMIN` và phạm vi vận đơn được phép. |
| FR-COM-03 | Customer chỉ xem, tạo hoặc theo dõi dữ liệu vận đơn thuộc phạm vi của mình, trừ khi một cơ chế chia sẻ an toàn được đặc tả riêng. |
| FR-COM-04 | Driver chỉ thao tác trên vận đơn được phân công; định danh tài xế trong yêu cầu GPS phải được liên kết với danh tính đã xác thực. |
| FR-COM-05 | Yêu cầu không có token, token không hợp lệ, tài khoản không hoạt động hoặc không có quyền phải bị từ chối phù hợp. |

### 13.2. Tính nhất quán, idempotency và lịch sử

| Mã | Yêu cầu |
|---|---|
| FR-COM-06 | Các thao tác thay đổi vận đơn phải ghi trạng thái và lịch sử sự kiện tương ứng một cách nhất quán. |
| FR-COM-07 | Các sự kiện nghiệp vụ cần phát sau giao dịch phải được ghi nhận tin cậy để có thể chuyển đến Broker sau khi giao dịch thành công. |
| FR-COM-08 | Thao tác tạo vận đơn, phân công và thay đổi trạng thái phải hỗ trợ `Idempotency-Key`. |
| FR-COM-09 | Các thao tác chịu xung đột đồng thời phải kiểm tra phiên bản kỳ vọng hoặc điều kiện tương đương trước khi ghi. |
| FR-COM-10 | Hệ thống phải bảo vệ dữ liệu vị trí và thông tin người nhận khỏi việc truy cập trái phép. |

### 13.3. Phục hồi dữ liệu và kết nối

| Mã | Yêu cầu |
|---|---|
| FR-COM-11 | Luồng GPS phải hỗ trợ tiếp nhận batch phục vụ đồng bộ bù sau mất kết nối. |
| FR-COM-12 | Việc gửi lại sự kiện hoặc Worker xử lý lại không được tạo dữ liệu trùng và không làm vị trí hiện tại lùi thời gian. |
| FR-COM-13 | Kết nối theo dõi trực tiếp gián đoạn phải có khả năng thiết lập lại và lấy snapshot mới nhất. |
| FR-COM-14 | Luồng thông báo phải có phương án xử lý lỗi riêng, không cản trở nghiệp vụ vận đơn. |

## 14. Chức năng mở rộng – ETA Estimation

ETA Estimation là chức năng ước tính thời gian giao hàng theo công thức và quy tắc từ vị trí hiện tại, điểm giao, khoảng cách ước lượng và vận tốc di chuyển. Kết quả được sử dụng cho UC05 và cung cấp dữ liệu đầu vào đánh giá nguy cơ trễ của UC07.

| Mã | Yêu cầu |
|---|---|
| FR-ETA-01 | Hệ thống phải ước tính khoảng cách di chuyển còn lại từ vị trí hợp lệ của tài xế đến điểm giao hàng. |
| FR-ETA-02 | Hệ thống phải xác định tốc độ di chuyển ước lượng từ các điểm GPS hợp lệ hoặc tốc độ mặc định được cấu hình khi dữ liệu không đủ. |
| FR-ETA-03 | Hệ thống phải tính thời gian còn lại và thời điểm giao dự kiến từ khoảng cách và tốc độ ước lượng. |
| FR-ETA-04 | Hệ thống phải so sánh ETA với thời hạn cam kết để đưa ra thông tin nguy cơ giao trễ. |
| FR-ETA-05 | Khi GPS thiếu, quá cũ hoặc không hợp lệ, hệ thống không được trình bày ETA như một phép dự báo cập nhật chính xác. |

**Acceptance Criteria:** ETA được tính từ dữ liệu hợp lệ và thể hiện được thời gian dự kiến; kết quả nguy cơ trễ phù hợp với thời hạn cam kết; dữ liệu GPS không đủ hoặc quá cũ được xử lý theo quy tắc hiển thị phù hợp. Không yêu cầu huấn luyện mô hình Machine Learning.

## 15. Truy vết yêu cầu và kiểm thử

| Nhóm yêu cầu | Business Requirement | Bộ feature | Nhóm kiểm thử |
|---|---|---|---|
| FR-UC01 | BREQ-01, BREQ-13, BREQ-14 | `shipment-management` | Tạo vận đơn; hợp lệ dữ liệu; idempotency; phân quyền |
| FR-UC02 | BREQ-02, BREQ-13 | `dispatch` | Phân công; tài xế khả dụng; concurrent update; nearby search |
| FR-UC03 | BREQ-03, BREQ-13, BREQ-14 | `shipment-status` | State Machine; version; phân quyền; lịch sử |
| FR-UC04 | BREQ-04, BREQ-05, BREQ-13 | `gps-ingestion`, `gps-processing` | Batch; GPS hợp lệ; duplicate; out-of-order; offline/recovery |
| FR-UC05 | BREQ-06, BREQ-12 | `live-tracking` | Snapshot; SSE; stale; reconnect; phân quyền |
| FR-UC06 | BREQ-07, BREQ-14 | `delivery-history` | Lịch sử trạng thái; lịch sử GPS; phân trang; quyền |
| FR-UC07 | BREQ-08, BREQ-09 | `delivery-exceptions` | Failed reason; late-risk; overdue; terminal state |
| FR-UC08 | BREQ-10, BREQ-11, BREQ-13 | `notifications`, `outbox-publishing` | Gửi; retry; DLQ; idempotency; không chặn Core |
| FR-COM | BREQ-12, BREQ-13, BREQ-14 | `identity-access`, các feature liên quan | JWT; RBAC; object-level authorization; recovery |
| FR-ETA | BREQ-06, BREQ-09 | `eta-estimation` | Khoảng cách; tốc độ; ETA; fallback dữ liệu thiếu |
