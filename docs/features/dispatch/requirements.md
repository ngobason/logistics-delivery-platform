# Dispatch – Yêu cầu chức năng

## 1. Phạm vi

Chức năng Dispatch cho phép điều phối viên lựa chọn một tài xế khả dụng và phân công tài xế đó thực hiện vận đơn ở trạng thái `CREATED` (UC02 – Assign Shipment to Driver). Hệ thống hỗ trợ tra cứu các vận đơn đang chờ phân công và tìm tài xế ở gần điểm lấy hàng khi có dữ liệu vị trí hợp lệ.

Việc tìm tài xế gần vị trí là bước hỗ trợ lựa chọn. Quyết định phân công được thực hiện bằng một yêu cầu riêng do Dispatcher gửi; hệ thống không tự động gán tài xế chỉ vì người đó ở gần nhất.

Việc tạo vận đơn, cập nhật trạng thái sau khi nhận đơn, xử lý GPS và lịch sử giao hàng chi tiết thuộc các chức năng tương ứng.

## 2. Vai trò và quyền truy cập

| Nghiệp vụ | `DISPATCHER` | `ADMIN` | `CUSTOMER` / `DRIVER` |
|---|---|---|---|
| Xem danh sách vận đơn chờ phân công | Có | Có | Qua API danh sách chung, Customer chỉ thấy đơn của mình và Driver chỉ thấy đơn được gán |
| Xem danh sách tài xế khả dụng không cần GPS | Có | Có | Không |
| Tìm tài xế khả dụng gần một tọa độ | Có | Có | Không |
| Phân công tài xế cho vận đơn | Có | Không | Không |

Người gọi phải cung cấp JWT Bearer hợp lệ. Backend xác minh token và đối chiếu vai trò của tài khoản đang hoạt động với cơ sở dữ liệu. Không dựa vào vai trò do Frontend tự khai báo.

## 3. Đầu vào và đầu ra

### 3.1. Tra cứu vận đơn chờ phân công

- **Đầu vào:** `GET /api/v1/shipments?status=CREATED`, tùy chọn `limit` và `offset`.
- **Điều kiện:** Người dùng có quyền xem danh sách vận đơn.
- **Đầu ra:** `data` chứa danh sách vận đơn, kèm `total`, `limit`, `offset` và `role` từ DB.
- **Giới hạn:** `limit` từ 1 đến 100, mặc định 20. `offset` từ 0 đến 2147483647, mặc định 0.

### 3.2. Tra cứu tài xế gần vị trí

| Trường | Kiểu | Ràng buộc |
|---|---|---|
| `latitude` | Number | Bắt buộc; từ `-85.05112878` đến `85.05112878` |
| `longitude` | Number | Bắt buộc; từ `-180` đến `180` |
| `radiusKm` | Number | Tùy chọn; lớn hơn 0, tối đa 50 km; mặc định 5 km |

- **API:** `GET /api/v1/drivers/nearby`.
- **Đầu ra:** `{ "data": [...] }`. Mỗi phần tử gồm `id`, `fullName`, `vehicleType` và `location` của tài xế.
- **Điều kiện lựa chọn:** Tài xế có trạng thái `AVAILABLE`, tài khoản liên kết đang hoạt động, có vị trí hợp lệ trong vùng tìm kiếm và được ghi nhận không quá 120 giây trước thời điểm truy vấn.
- **Trường hợp không có kết quả:** Trả `200 OK` với `data` là mảng rỗng.

### 3.3. Phân công tài xế

| Thành phần | Kiểu | Ràng buộc |
|---|---|---|
| `shipmentId` | UUID (path) | Bắt buộc; vận đơn phải tồn tại |
| `driverId` | UUID (body) | Bắt buộc; phải tham chiếu tài xế tồn tại |
| `expectedVersion` | Integer (body) | Bắt buộc; không âm; bằng phiên bản vận đơn trước khi cập nhật |
| `Authorization` | Bearer JWT | Bắt buộc; người gọi có vai trò `DISPATCHER` |
| `Idempotency-Key` | String (header) | Bắt buộc; sau khi trim không rỗng, tối đa 128 ký tự |

- **API:** `PATCH /api/v1/shipments/{shipmentId}/assignment`.
- **Đầu ra thành công:** `200 OK` với đối tượng `Shipment`, trong đó `driverId` được gán, `currentStatus = ASSIGNED`, `version` tăng 1 và `updatedAt` được cập nhật.
- **Tác động nghiệp vụ:** Tài xế chuyển sang `BUSY`; lịch sử phân công và sự kiện để phát ra RabbitMQ được ghi nhận.

### 3.4. Danh sách tài xế khả dụng

`GET /api/v1/drivers/available` trả hồ sơ của tài xế `AVAILABLE` có tài khoản active với role DRIVER. Danh sách có phân trang, thứ tự ổn định và tổng số trước phân trang. Trang không có ứng viên trả `200` với `data` rỗng. Xem request và response công khai trong [OpenAPI](../../api/openapi.yaml).

## 4. Yêu cầu chức năng

| Mã yêu cầu | Nội dung | Liên kết FRD |
|---|---|---|
| `DP-REQ-01` | Hệ thống cho phép Dispatcher tra cứu các vận đơn `CREATED` bằng bộ lọc trạng thái và phân trang. | `FR-UC02-01` |
| `DP-REQ-02` | Hệ thống hỗ trợ tìm tài xế trong bán kính chỉ định, sắp xếp ứng viên theo khoảng cách tăng dần, chỉ trả về tài xế khả dụng có dữ liệu vị trí còn hiệu lực. | `FR-UC02-02` |
| `DP-REQ-03` | Chỉ Dispatcher có tài khoản đang hoạt động mới được thực hiện lệnh phân công. | `FR-UC02-03` |
| `DP-REQ-04` | Lệnh phân công chỉ chấp nhận vận đơn ở trạng thái `CREATED` và tài xế tồn tại có trạng thái `AVAILABLE`. | `FR-UC02-03` |
| `DP-REQ-05` | Lệnh phân công phải kiểm tra `expectedVersion` để từ chối yêu cầu dựa trên phiên bản vận đơn không còn hiệu lực. | `FR-UC02-04` |
| `DP-REQ-06` | Phải ngăn một tài xế nhận đồng thời nhiều vận đơn đang hoạt động; các thao tác cạnh tranh không được tạo trạng thái dữ liệu mâu thuẫn. | `FR-UC02-04` |
| `DP-REQ-07` | Phân công hợp lệ cập nhật vận đơn sang `ASSIGNED`, tăng phiên bản và chuyển tài xế sang `BUSY` trong cùng giao dịch dữ liệu. | `FR-UC02-05` |
| `DP-REQ-08` | Phân công hợp lệ ghi một sự kiện `DRIVER_ASSIGNED` vào lịch sử và tạo Outbox Message trong cùng PostgreSQL transaction. | `FR-UC02-05` |
| `DP-REQ-09` | Gửi lại cùng một lệnh với cùng `Idempotency-Key` không được tạo phân công hoặc sự kiện trùng; dùng lại khóa với nội dung lệnh khác bị từ chối. | `FR-UC02-06`, `FR-COM-08` |
| `DP-REQ-10` | Yêu cầu đầu vào không hợp lệ, thiếu quyền hoặc xung đột nghiệp vụ phải trả lỗi phù hợp mà không làm thay đổi dữ liệu phân công. | `FR-UC02-03` đến `FR-UC02-06` |
| `DP-REQ-11` | Dispatcher và Admin đang hoạt động có thể xem danh sách tài xế khả dụng có phân trang khi thiếu dữ liệu GPS. Danh sách chỉ trả các trường công khai của hồ sơ tài xế. | `FR-UC02-07` |

## 5. Quy tắc nghiệp vụ

1. Vận đơn chỉ đi từ `CREATED` sang `ASSIGNED` trong thao tác phân công ban đầu; không phân công lại vận đơn đã qua trạng thái này bằng cùng API.
2. Một vận đơn đang thực hiện chỉ có một tài xế được phân công tại một thời điểm.
3. Một tài xế không được đồng thời gắn với hai vận đơn ở các trạng thái `ASSIGNED`, `PICKED_UP` hoặc `IN_TRANSIT`.
4. Dữ liệu vị trí phục vụ tìm kiếm ứng viên, không thay thế các điều kiện về trạng thái vận đơn và khả dụng của tài xế.
5. Không có GPS hợp lệ hoặc không có ứng viên trong bán kính không làm phát sinh phân công tự động.
6. Thao tác phân công phải hoàn tất nhất quán: cập nhật vận đơn, cập nhật tài xế, ghi lịch sử và ghi Outbox cùng thành công hoặc cùng rollback.
7. `Idempotency-Key` đại diện cho một lệnh nghiệp vụ cụ thể. Sau khi lệnh thành công, gửi lại cùng khóa và nội dung không được tạo bản ghi sự kiện mới.

## 6. Luồng nghiệp vụ

1. Dispatcher xem các vận đơn có trạng thái `CREATED` và chọn một vận đơn.
2. Dispatcher tra cứu tài xế ở gần điểm lấy hàng hoặc chọn tài xế từ thông tin khả dụng đã có.
3. Dispatcher xác nhận tài xế và gửi lệnh phân công kèm phiên bản vận đơn, JWT và `Idempotency-Key`.
4. Backend xác thực danh tính, quyền truy cập, dữ liệu đầu vào và lịch sử sử dụng khóa idempotency.
5. Backend kiểm tra vận đơn, phiên bản, trạng thái tài xế và điều kiện không trùng phân công hoạt động.
6. Backend cập nhật dữ liệu và ghi sự kiện trong một transaction.
7. Backend trả về đối tượng vận đơn sau khi phân công.

### 6.1. Ngoại lệ

| Điều kiện | Kết quả |
|---|---|
| Thiếu hoặc sai JWT, tài khoản không hoạt động | `401 UNAUTHORIZED` |
| Người gọi không phải `DISPATCHER` | `403 FORBIDDEN` |
| UUID, payload hoặc `Idempotency-Key` không hợp lệ | `400 INVALID_REQUEST` |
| Vận đơn hoặc tài xế không tồn tại | `404 NOT_FOUND` |
| Phiên bản không khớp | `409 VERSION_CONFLICT` |
| Vận đơn không ở `CREATED` | `409 INVALID_TRANSITION` |
| Tài xế không `AVAILABLE` | `409 DRIVER_UNAVAILABLE` |
| Tài xế đã có phân công hoạt động gây xung đột ràng buộc | `409 DRIVER_CONFLICT` |
| Dùng lại khóa idempotency cho lệnh khác | `409 IDEMPOTENCY_CONFLICT` |
| PostgreSQL không thể kết nối | `503 DATABASE_UNAVAILABLE` |

## 7. Acceptance Criteria

| Mã | Given (điều kiện) | When (thao tác) | Then (kết quả kiểm chứng) | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `DP-AC-01` | Có vận đơn `CREATED` và Dispatcher hợp lệ | GET danh sách với `status=CREATED` và phân trang | Danh sách chỉ gồm vận đơn khớp filter, `total/limit/offset` chính xác | DP-REQ-01 | DP-TC-LIST-01 |
| `DP-AC-02` | Có tài xế AVAILABLE, BUSY, GPS mới và GPS cũ | Dispatcher/ADMIN tìm tài xế trong bán kính hợp lệ | Chỉ ứng viên AVAILABLE, active, GPS ≤120 giây được trả về; không tự phân công | DP-REQ-02 | TC-UC02-08 |
| `DP-AC-03` | Vận đơn CREATED, tài xế AVAILABLE, phiên bản và JWT hợp lệ | Dispatcher gửi PATCH assignment | HTTP 200; shipment ASSIGNED, version +1, driver BUSY | DP-REQ-03, DP-REQ-04, DP-REQ-07 | TC-UC02-01 |
| `DP-AC-04` | Người gọi CUSTOMER/DRIVER/ADMIN | Gửi lệnh phân công | HTTP 403; DB không đổi | DP-REQ-03 | TC-UC02-05 |
| `DP-AC-05` | Vận đơn không CREATED hoặc tài xế bận/không tồn tại | Gửi lệnh phân công | Từ chối theo contract; không có phân công mới | DP-REQ-04, DP-REQ-10 | TC-UC02-02, TC-UC02-03 |
| `DP-AC-06` | Version trong DB khác `expectedVersion` | Gửi PATCH assignment | HTTP 409 VERSION_CONFLICT; dữ liệu và event không đổi | DP-REQ-05 | TC-UC02-04 |
| `DP-AC-07` | Hai yêu cầu đồng thời muốn gán cùng tài xế | Gửi đồng thời PATCH assignment | Không tồn tại hai phân công đang hoạt động cho tài xế | DP-REQ-06 | TC-UC02-07 |
| `DP-AC-08` | Lệnh phân công hợp lệ, DB sẵn sàng | Commit transaction hoặc giả lập lỗi ghi | Thành công ghi shipment, driver, event, outbox đồng bộ; lỗi rollback | DP-REQ-07, DP-REQ-08 | TC-UC02-01, DP-TC-TX-01 |
| `DP-AC-09` | Khóa idempotency đã dùng cho một lệnh | Gửi lại cùng lệnh hoặc lệnh khác | Cùng lệnh không ghi event mới; khác lệnh HTTP 409 | DP-REQ-09 | TC-UC02-06 |
| `DP-AC-10` | Payload, JWT hoặc dữ liệu DB không thỏa điều kiện | Gửi lệnh phân công | Lỗi theo hợp đồng; transaction không tạo dữ liệu một phần | DP-REQ-10 | TC-UC02-02, TC-UC02-05 |
| `DP-AC-11` | Có tài xế khả dụng, bận, offline và tài khoản inactive | Gọi available với nhiều vai trò, trang và query sai | Đúng quyền, chỉ trả ứng viên hợp lệ. Page và total nhất quán. Query sai `400`. ID hồ sơ dùng được cho assignment | DP-REQ-11 | TC-UC02-09 |


## Bổ sung được duyệt: tìm kiếm danh sách phục vụ UI/UX

Theo yêu cầu người dùng cho phép bổ sung Backend hỗ trợ UI, giữ nguyên chức năng core. Truy vết: `FR-UC02-07`; hợp đồng tại `docs/api/openapi.yaml`.

- `DP-SEARCH-REQ-01`: Query `q` tùy chọn, tối đa 100 ký tự Unicode, trim; rỗng tương đương không lọc. Tìm chuỗi con trong tên hoặc biển số tài xế, không phân biệt hoa/thường và dấu tiếng Việt; `%`, `_`, `\` được hiểu là ký tự thường. Query lặp, dạng mảng/object hoặc ký tự điều khiển bị từ chối 400.
- `DP-SEARCH-REQ-02`: Lọc trong phạm vi quyền hiện hành trước đếm tổng và phân trang; giữ thứ tự cũ, response và các API ghi. Không đổi điều kiện khả dụng/phân công hoặc ETA.

| AC | Given | When | Then |
|---|---|---|---|
| `DP-SEARCH-AC-01` | Có nhiều trang dữ liệu được phép đọc | Tìm tên không dấu hoặc định danh nằm ngoài trang đầu | Trả đúng trang kết quả và tổng số sau lọc, không yêu cầu tải toàn bộ danh sách |
| `DP-SEARCH-AC-02` | Có dữ liệu ngoài quyền hoặc không đủ điều kiện | Tìm bằng query khớp dữ liệu đó | Không trả dữ liệu hoặc tổng số ngoài quyền/điều kiện; không ghi thay đổi nghiệp vụ |
| `DP-SEARCH-AC-03` | Có query hợp lệ và sai định dạng | Gọi API với chuỗi rỗng, wildcard literal, q lặp/điều khiển/quá dài | Không lọc với chuỗi rỗng; không mở rộng wildcard; query sai trả 400 |

`vehicleType` tùy chọn là bộ lọc đúng loại xe đã lưu, trim, 1–50 ký tự và không chứa ký tự điều khiển; không thêm enum loại xe mới. Kết hợp AND với `q`.

## DP-DETAIL — Chi tiết phục vụ quyết định điều phối

Phạm vi người dùng yêu cầu và xác nhận: xem dữ liệu thực tế để điều phối viên tự quyết định, giữ nguyên AVAILABLE. Hỗ trợ bước lựa chọn trong `FR-UC02-07`; không thêm đánh giá sao, duyệt tài xế hay quyền ghi mới.

- `DP-DETAIL-REQ-01`: Dispatcher/Admin active đọc hồ sơ tài xế active có role DRIVER, trạng thái AVAILABLE/BUSY/OFFLINE, loại xe, biển số, thời điểm cập nhật hồ sơ, số vận đơn được gán hiện tại và tối đa 10 công việc đang xử lý mới nhất. Không trả thông tin tài khoản riêng hoặc GPS.
- `DP-DETAIL-REQ-02`: Không diễn giải trạng thái hệ thống và kết quả vận đơn thành điểm chất lượng hoặc GPS online; giữ lệnh phân công gốc.

| AC | Given | When | Then |
|---|---|---|---|
| `DP-DETAIL-AC-01` | Có vận đơn đang xử lý và kết thúc gán cho tài xế | Dispatcher/Admin xem chi tiết | Hồ sơ, đếm và danh sách đúng một snapshot; phân biệt dữ liệu vận hành với đánh giá; không ghi DB |
| `DP-DETAIL-AC-02` | Người gọi sai quyền, inactive hoặc target không còn hợp lệ | Đọc chi tiết | 401/403/404 phù hợp; UI không giữ response cũ khi đổi hồ sơ/session hoặc retry bị từ chối |
| `DP-DETAIL-AC-03` | Đang chọn tài xế cho một vận đơn | Mở/đóng chi tiết | Không tự chọn/phân công; giữ ngữ cảnh, focus và bước xác nhận gốc |

## D2.5b.4h.5 · F04

`DP-AC-ROSTER` (UC02, `FR-UC02-07`, `FR-COM-02`). Admin và Dispatcher xem roster tài xế có account active, tổng toàn roster và phân bố AVAILABLE, BUSY, OFFLINE. Có tìm tên, biển số, lọc loại xe, trạng thái và phân trang. Hiển thị công việc đang xử lý riêng với trạng thái nhận đơn. Chỉ Dispatcher được phân công.
