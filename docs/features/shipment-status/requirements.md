# Shipment Status – Yêu cầu chức năng

## 1. Mục đích và phạm vi

Shipment Status hiện thực **UC03 – Update Pickup / Delivery Status**: tài xế đã được phân công hoặc Administrator có quyền xác nhận mốc lấy hàng, bắt đầu vận chuyển và kết thúc giao hàng. Mỗi thay đổi hợp lệ phải bảo toàn thứ tự trạng thái, phiên bản vận đơn, lịch sử sự kiện và thông điệp Outbox. Nhánh kết thúc `FAILED_DELIVERY` được sử dụng chung với UC07; phần đánh giá giao trễ, nguyên nhân ngoại lệ ngoài yêu cầu cập nhật trạng thái thuộc `delivery-exceptions`.

Chức năng này **không** tạo/phân công vận đơn, cấp JWT, tính ETA, xử lý GPS, triển khai Notification Worker hoặc trực tiếp publish RabbitMQ. Việc hiển thị lịch sử cho người dùng thuộc `delivery-history`; Shipment Status chịu trách nhiệm ghi sự kiện để lịch sử có dữ liệu đúng.

## 2. Vai trò, quyền truy cập và điều kiện trước

| Actor | Quyền cập nhật trạng thái | Điều kiện |
|---|---|---|
| `DRIVER` | Có, đối với vận đơn được phân công | JWT hợp lệ, tài khoản hoạt động; `drivers.user_id` khớp `sub` và `shipments.driver_id` khớp tài xế đó |
| `ADMIN` | Có | JWT hợp lệ, tài khoản hoạt động; vẫn tuân thủ State Machine và phiên bản |
| `CUSTOMER`, `DISPATCHER` | Không | Gửi lệnh cập nhật bị từ chối, bất kể có quyền xem vận đơn |

- Lệnh được gửi khi vận đơn tồn tại và đang ở một trạng thái có bước chuyển tiếp hợp lệ.
- Client phải sử dụng **phiên bản hiện tại** của vận đơn làm `expectedVersion` và một `Idempotency-Key` ổn định cho mỗi lệnh logic; retry phải giữ nguyên key, JWT và payload của lệnh đó.
- JWT phải được xác minh ở Backend; không sử dụng role hoặc actor ID từ request body làm căn cứ phân quyền.

## 3. Hợp đồng đầu vào và đầu ra

**API:** `PATCH /api/v1/shipments/{shipmentId}/status`.

| Trường | Vị trí | Kiểu | Bắt buộc | Quy tắc |
|---|---|---|---|---|
| `shipmentId` | Path | UUID | Có | Phải có định dạng UUID hợp lệ |
| `Authorization` | Header | `Bearer <JWT>` | Có | HS256 JWT với `sub` UUID; tài khoản tồn tại, `is_active = TRUE` |
| `Idempotency-Key` | Header | String | Có | Sau khi trim không rỗng, độ dài tối đa 128 ký tự |
| `newStatus` | JSON body | Enum | Có | `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED_DELIVERY` |
| `expectedVersion` | JSON body | Integer | Có | Số nguyên không âm, trùng `shipments.version` trước khi thay đổi |
| `reason` | JSON body | String | Không* | Nếu cung cấp phải không rỗng sau trim, tối đa 1000 ký tự; **bắt buộc nếu `newStatus = FAILED_DELIVERY`** |

Body chỉ chấp nhận ba trường `newStatus`, `expectedVersion`, `reason`; thuộc tính thừa hoặc sai kiểu phải bị từ chối. Không thêm trạng thái `CREATED`, `ASSIGNED` hoặc các cờ cảnh báo vào giá trị `newStatus` của endpoint này.

**Kết quả thành công:** `200 OK` kèm đối tượng `Shipment` theo hợp đồng API, trong đó có `currentStatus`, `version`, `updatedAt`, `deliveredAt` và các trường khác của Shipment. Khi lặp lại cùng lệnh và cùng key, hệ thống trả **Shipment tại thời điểm đọc lại**, không tạo sự kiện mới; không yêu cầu khôi phục byte-for-byte response của lần đầu.

**Thay đổi dữ liệu:** cập nhật `shipments`, có thể cập nhật `drivers`, ghi `shipment_events` và `outbox_messages` trong **cùng PostgreSQL transaction**. RabbitMQ chỉ nhận sự kiện qua Outbox Publisher sau commit.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu có thể kiểm thử | Liên kết FRD |
|---|---|---|
| `SS-REQ-01` | Endpoint phải xác thực JWT và chỉ cho phép tài khoản hoạt động mang vai trò `DRIVER` hoặc `ADMIN`; tài xế phải là người được phân công cho vận đơn. | `FR-UC03-01` |
| `SS-REQ-02` | Phải kiểm tra UUID, body JSON nghiêm ngặt, `expectedVersion`, `newStatus`, `reason` và `Idempotency-Key` theo ràng buộc đã chốt. | `FR-UC03-02`, `FR-UC03-04` |
| `SS-REQ-03` | Chỉ chấp nhận `ASSIGNED → PICKED_UP`, `PICKED_UP → IN_TRANSIT`, `IN_TRANSIT → DELIVERED` hoặc `IN_TRANSIT → FAILED_DELIVERY`; không nhảy bước hoặc cập nhật từ trạng thái kết thúc. | `FR-UC03-02` |
| `SS-REQ-04` | Phải đối chiếu `expectedVersion` với phiên bản vận đơn được khóa trong transaction; yêu cầu dựa trên phiên bản cũ không được ghi dữ liệu. | `FR-UC03-03` |
| `SS-REQ-05` | Chuyển sang `FAILED_DELIVERY` chỉ được thực hiện từ `IN_TRANSIT` và phải có lý do hợp lệ được lưu cùng sự kiện. | `FR-UC03-04`, `FR-UC03-05`; `FR-UC07-01`, `FR-UC07-02` |
| `SS-REQ-06` | Một chuyển đổi hợp lệ cập nhật `current_status`, tăng `version` đúng 1, cập nhật `updated_at`; chỉ `DELIVERED` có `delivered_at` khác `NULL`. | `FR-UC03-05` |
| `SS-REQ-07` | Khi kết thúc bằng `DELIVERED` hoặc `FAILED_DELIVERY`, hệ thống giải phóng tài xế được phân công **nếu** trạng thái tài xế đang `BUSY`; không tự chuyển `OFFLINE` thành `AVAILABLE`. | `FR-UC03-06` |
| `SS-REQ-08` | Mỗi chuyển trạng thái thành công phải tạo một sự kiện lịch sử `SHIPMENT_STATUS_CHANGED` và một Outbox Message nhất quán trong cùng transaction với thay đổi trạng thái. | `FR-UC03-05` |
| `SS-REQ-09` | Retry cùng `Idempotency-Key` và nội dung lệnh không được tạo bản ghi lịch sử, Outbox hoặc cập nhật trạng thái lặp lại; dùng key cho lệnh khác phải trả xung đột. | `FR-UC03-07`, `FR-COM-08` |
| `SS-REQ-10` | Các lệnh cạnh tranh phải được tuần tự hóa bằng khóa dữ liệu và kiểm tra phiên bản; chỉ chuyển đổi hợp lệ được commit. | `FR-UC03-03`, `FR-UC03-05` |
| `SS-REQ-11` | Lỗi xác thực, dữ liệu, quyền, trạng thái, phiên bản hoặc giao dịch phải trả lỗi có mã rõ ràng; mọi lỗi trước commit không được để lại thay đổi một phần. | `FR-UC03-01` đến `FR-UC03-07` |
| `SS-REQ-12` | Việc thực thi HTTP không được phụ thuộc vào thành công tức thời của RabbitMQ hoặc Notification Worker; Outbox là ranh giới giữa commit nghiệp vụ và phát sự kiện. | `FR-UC03-05` |

Điều kiện bổ sung được phê duyệt cho lệnh mới của `DRIVER` chuyển `IN_TRANSIT → DELIVERED`: vị trí GPS bền vững mới nhất đã được Worker xử lý phải gắn đúng Driver đang được phân công và vận đơn, có khoảng cách PostGIS geography đến điểm giao không quá 100 m (bao gồm 100 m). Không áp dụng giới hạn tuổi GPS cho xác nhận giao hàng. Thiếu hoặc không hợp lệ trả `409 DELIVERY_LOCATION_NOT_ELIGIBLE` trước mọi thay đổi dữ liệu. Retry thành công với cùng `Idempotency-Key` vẫn trả kết quả thành công. Quyền `ADMIN` và `FAILED_DELIVERY` giữ nguyên.

## 5. Quy tắc nghiệp vụ và bất biến

1. State Machine chỉ có các cạnh `ASSIGNED → PICKED_UP → IN_TRANSIT → {DELIVERED | FAILED_DELIVERY}` trong phạm vi API này. Chuyển `CREATED → ASSIGNED` là trách nhiệm Dispatch, không thuộc Shipment Status.
2. `DELIVERED` và `FAILED_DELIVERY` là trạng thái kết thúc; `lateRisk` không phải trạng thái và không được cập nhật như `newStatus`.
3. Mỗi lần cập nhật thành công tăng `shipments.version` đúng một đơn vị. Không chấp nhận cập nhật dựa vào `expectedVersion` lỗi thời.
4. `delivered_at` khác `NULL` khi và chỉ khi trạng thái là `DELIVERED`; khi giao thất bại, `delivered_at` là `NULL`.
5. Khi kết thúc, tài xế `BUSY` được giải phóng về `AVAILABLE`; tài xế `OFFLINE` giữ nguyên trạng thái để tránh làm sai tín hiệu hiện diện.
6. Lý do giao thất bại được lưu ở `shipment_events.payload.reason` và nằm trong `data.reason` của event Outbox; không thêm cột lý do vào `shipments`.
7. `shipment_events.idempotency_key` là duy nhất; key phải đại diện cho **một lệnh logic**, không được sử dụng lại cho lệnh khác (kể cả endpoint khác ghi vào bảng này).
8. Việc ghi shipment, tài xế, history và Outbox là nguyên tử; hệ thống không publish RabbitMQ trong transaction HTTP.

## 6. Luồng chính và luồng ngoại lệ

### 6.1. Luồng cập nhật trạng thái

1. Driver được phân công (hoặc Admin) đọc trạng thái và phiên bản của vận đơn, chọn một bước hợp lệ.
2. Client gửi PATCH với JWT, key duy nhất, `newStatus`, `expectedVersion`, thêm `reason` nếu giao thất bại.
3. Backend xác thực input, token, người dùng đang hoạt động, role và quan hệ phân công.
4. Trong transaction, hệ thống kiểm tra lệnh trùng theo key, khóa shipment, đối chiếu version và State Machine.
5. Hệ thống cập nhật shipment; nếu kết thúc, giải phóng tài xế `BUSY`; ghi history và Outbox.
6. Commit và trả `200 Shipment`. Outbox Publisher phát sự kiện độc lập sau commit.

### 6.2. Trường hợp ngoại lệ

| Tình huống | Kết quả | Thay đổi nghiệp vụ |
|---|---|---|
| ID/payload/key không hợp lệ; thiếu reason bắt buộc | `400 INVALID_REQUEST` | Không |
| Thiếu token/token sai/hết hạn; tài khoản không tồn tại hoặc inactive | `401 UNAUTHORIZED` | Không |
| Role không hợp lệ hoặc Driver không được gán | `403 FORBIDDEN` | Không |
| Shipment không tồn tại | `404 NOT_FOUND` | Không |
| `expectedVersion` sai | `409 VERSION_CONFLICT` | Không |
| Bước chuyển trái State Machine | `409 INVALID_TRANSITION` | Không |
| Key đã dùng cho lệnh khác | `409 IDEMPOTENCY_CONFLICT` | Không |
| Thiếu cấu hình `JWT_SECRET` | `500 SERVER_CONFIG_ERROR` | Không |
| Không lấy được kết nối DB | `503 DATABASE_UNAVAILABLE` | Không |
| Lỗi thực thi DB trong transaction | `500 INTERNAL_ERROR` và rollback | Không được để lại ghi một phần |
| Retry đúng lệnh đã commit | `200 Shipment` đọc lại; không ghi lặp | Không có thay đổi mới |

## 7. Acceptance Criteria

| Mã | Given | When | Then | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `SS-AC-01` | Shipment `ASSIGNED`, version `1`, Driver được gán | PATCH `PICKED_UP`, version `1`, key mới | `200`, status `PICKED_UP`, version `2`; có một event và Outbox | `SS-REQ-03`, `SS-REQ-06`, `SS-REQ-08` | `TC-UC03-01` |
| `SS-AC-02` | Shipment `PICKED_UP`, version `2` | PATCH `IN_TRANSIT`, version `2`, key mới | `200`, status `IN_TRANSIT`, version `3` | `SS-REQ-03`, `SS-REQ-06` | `TC-UC03-01` |
| `SS-AC-03` | Shipment `IN_TRANSIT`, version `3`, Driver `BUSY` | PATCH `DELIVERED` với version `3` | `200`, `DELIVERED`, version `4`, `deliveredAt` có giá trị; Driver `AVAILABLE` | `SS-REQ-06`, `SS-REQ-07` | `TC-UC03-01`, `TC-UC03-06` |
| `SS-AC-04` | Shipment `IN_TRANSIT`, Driver được gán | PATCH `FAILED_DELIVERY`, reason hợp lệ | `200`, terminal `FAILED_DELIVERY`, `deliveredAt = null`; reason lưu ở history và Outbox | `SS-REQ-05`, `SS-REQ-07`, `SS-REQ-08` | `TC-UC03-05`, `TC-UC07-01` |
| `SS-AC-05` | Shipment `ASSIGNED` hoặc terminal | Gửi lệnh nhảy bước hoặc lệnh mới từ terminal | `409 INVALID_TRANSITION`; shipment/version/history/Outbox không đổi | `SS-REQ-03`, `SS-REQ-11` | `TC-UC03-02`, `TC-UC03-06` |
| `SS-AC-06` | Driver khác hoặc `CUSTOMER`/`DISPATCHER`; tài khoản inactive | Gửi PATCH đổi trạng thái | Driver khác và role sai nhận `403`; inactive nhận `401`; dữ liệu không đổi | `SS-REQ-01`, `SS-REQ-11` | `TC-UC03-03` + test phân quyền bổ sung |
| `SS-AC-07` | Request chứa UUID sai, body thừa trường/sai kiểu, key sai hoặc failure reason rỗng | Gửi PATCH | `400 INVALID_REQUEST`, không tạo ghi dữ liệu mới | `SS-REQ-02`, `SS-REQ-05` | `TC-UC03-05` + validation test |
| `SS-AC-08` | Shipment version `2`; hai yêu cầu cùng dựa vào version `2` | Gửi lệnh với key khác nhau, có thể đồng thời | Không có hai commit trên cùng version; yêu cầu lỗi thời nhận `409 VERSION_CONFLICT` | `SS-REQ-04`, `SS-REQ-10` | `TC-UC03-04` + concurrency test |
| `SS-AC-09` | Một lệnh chuyển trạng thái đã commit với key `K` | Retry cùng actor, payload và key `K` | `200` với Shipment được đọc lại; số event và Outbox không tăng | `SS-REQ-09` | `TC-UC03-07` |
| `SS-AC-10` | Key `K` đã dùng | Gửi key `K` với lệnh khác | `409 IDEMPOTENCY_CONFLICT`; không ghi dữ liệu mới | `SS-REQ-09` | `TC-UC03-07` |
| `SS-AC-11` | Transaction bị lỗi trước commit hoặc DB không kết nối được | Gửi PATCH hợp lệ | Không có trạng thái/history/Outbox ghi một phần; báo lỗi `500` hoặc `503` đúng trường hợp | `SS-REQ-08`, `SS-REQ-11`, `SS-REQ-12` | Test rollback/DB bổ sung |
| `SS-AC-12` | Shipment `IN_TRANSIT`, Driver có `availability_status = OFFLINE` | Kết thúc hợp lệ | Shipment terminal nhưng Driver vẫn `OFFLINE` | `SS-REQ-07` | Test driver OFFLINE bổ sung |
| `SS-AC-13` | Một bước chuyển trạng thái hợp lệ | Commit lệnh | History có `eventType`, `fromStatus`, `toStatus`, reason; Outbox có envelope v1, `shipmentVersion` mới, routing `shipment.status.changed`, cùng `eventId` | `SS-REQ-08`, `SS-REQ-12` | `TC-UC03-01`, `TC-UC03-05` + event test |

Các test bổ sung trong bảng là **trường hợp cần hiện thực thành kiểm thử tự động**, không phải Test ID đã được khai báo trong `docs/testing/Test-Cases.md`.
