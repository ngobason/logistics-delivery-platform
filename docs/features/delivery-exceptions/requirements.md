# Delivery Exceptions – Yêu cầu chức năng (UC07)

## 1. Mục đích và phạm vi

Delivery Exceptions xử lý hai tình huống nghiệp vụ: (1) tài xế báo không thể giao hàng và cung cấp lý do, (2) hệ thống đánh giá **nguy cơ giao trễ** và **đã quá hạn** từ thời gian cam kết và thời gian giao dự kiến. Phạm vi đáp ứng `BREQ-08`, `BREQ-09`, `FR-UC07-01`–`FR-UC07-06` và liên kết với UC03 (Shipment Status), UC06 (Delivery History), UC08 (Notifications), ETA Estimation.

- **Failed Delivery:** sử dụng `PATCH /api/v1/shipments/{shipmentId}/status` với `newStatus = FAILED_DELIVERY`; ghi nhận lý do trong lịch sử nghiệp vụ và phát business event qua Transactional Outbox.
- **Late Assessment:** tính `lateRisk` và `isOverdue` từ các mốc thời gian, không coi cảnh báo là một trạng thái vận đơn và không tự thay đổi kết quả giao hàng.
- **Ngoài phạm vi:** tự huấn luyện mô hình ETA, tự kết luận giao hàng thất bại khi mất GPS/mạng, định nghĩa endpoint cảnh báo mới, phát sự kiện `LATE_RISK` chưa có trong Event Contract hoặc tự đặt chính sách thông báo ngoài UC08.

## 2. Tác nhân, quyền và điều kiện đầu vào

| Tác nhân | Vai trò | Điều kiện |
|---|---|---|
| `DRIVER` | Báo giao hàng thất bại | JWT hợp lệ, tài khoản đang hoạt động, là tài xế được gán cho vận đơn |
| `ADMIN` | Cập nhật trạng thái theo quyền quản trị của API | JWT hợp lệ, tài khoản đang hoạt động |
| `DISPATCHER` | Tra cứu ngoại lệ giao hàng | Đọc dữ liệu vận đơn/lịch sử và thông tin đánh giá qua giao diện được cấp quyền; không được gọi PATCH status thay Driver |
| System | Đánh giá nguy cơ trễ/quá hạn | Có trạng thái vận đơn, `promisedDeliveryAt`, `estimatedDeliveryAt` nếu sẵn có, và thời điểm đánh giá |

Quyền khi xem lịch sử và thông tin vận đơn tuân theo quyền theo đối tượng ở UC06 và Shipment Management. Vai trò `CUSTOMER` chỉ xem vận đơn thuộc sở hữu; không có quyền ghi `FAILED_DELIVERY`.

## 3. Dữ liệu đầu vào và đầu ra

### 3.1. Báo giao thất bại

**Endpoint:** `PATCH /api/v1/shipments/{shipmentId}/status`.

| Trường | Vị trí/kiểu | Ràng buộc |
|---|---|---|
| `shipmentId` | Path / UUID | Vận đơn phải tồn tại |
| `Authorization` | Header / Bearer JWT | HS256, `sub` UUID; xác minh tài khoản/role từ DB |
| `Idempotency-Key` | Header / string | Bắt buộc, không rỗng sau trim, tối đa 128 ký tự |
| `newStatus` | Body / enum | Chính xác `FAILED_DELIVERY` |
| `expectedVersion` | Body / integer | Nguyên không âm, phải khớp `shipments.version` |
| `reason` | Body / string | Bắt buộc, trim khác rỗng, tối đa 1000 ký tự |

Response thành công `200 OK` là đối tượng `Shipment` theo API Documentation, với `currentStatus = FAILED_DELIVERY` và `version` tăng một đơn vị sau thao tác lần đầu. Lệnh lặp idempotent hợp lệ trả lại kết quả vận đơn, không phát sinh lịch sử/Outbox mới.

Lý do giao thất bại được ghi vào `shipment_events.payload.reason`, đồng thời có trong `SHIPMENT_STATUS_CHANGED.data.reason` để consumer phù hợp xử lý. API lịch sử `GET /api/v1/shipments/{shipmentId}/history` trả `reason` cho event chuyển tới `FAILED_DELIVERY`.

### 3.2. Đánh giá giao trễ

| Trường | Kiểu | Ý nghĩa |
|---|---|---|
| `currentStatus` | Shipment status | Trạng thái lúc đánh giá |
| `promisedDeliveryAt` | datetime hoặc `null` | Thời hạn cam kết |
| `estimatedDeliveryAt` | datetime hoặc `null` | Thời gian giao dự kiến do nghiệp vụ ETA cung cấp khi có |
| `now` | datetime | Thời điểm đánh giá xác định được |
| `lateRisk` | boolean (đầu ra) | ETA vượt cam kết |
| `isOverdue` | boolean (đầu ra) | Thời điểm đánh giá vượt cam kết |

`lateRisk` và `isOverdue` là **hai kết quả đánh giá độc lập**. Hợp đồng `Shipment` có trường `lateRisk` và `estimatedDeliveryAt` (có thể null), nhưng không định nghĩa `isOverdue` là một trường trong phản hồi REST hiện hành. Việc tự động tính/lưu/sử dụng hai kết quả cho Dispatcher hoặc Notification phải tuân theo giao diện tích hợp được phê duyệt; không tự bổ sung field/endpoint/routing key từ tài liệu này.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu có thể kiểm chứng | Nguồn |
|---|---|---|
| `DE-REQ-01` | Chỉ `DRIVER` được phân công hoặc `ADMIN` có quyền mới thực hiện lệnh chuyển vận đơn sang `FAILED_DELIVERY`; xác thực JWT và tài khoản đang hoạt động. | `FR-UC07-01` |
| `DE-REQ-02` | Chỉ cho phép `IN_TRANSIT → FAILED_DELIVERY`, không áp dụng từ trạng thái khác và không cho chuyển tiếp sau trạng thái kết thúc. | `FR-UC07-01` |
| `DE-REQ-03` | Lệnh giao thất bại bắt buộc có `reason` không rỗng sau trim, chiều dài tối đa 1000 ký tự; dữ liệu không hợp lệ bị từ chối. | `FR-UC07-02` |
| `DE-REQ-04` | Bắt buộc `Idempotency-Key`; gửi lại cùng actor/đối tượng/nội dung phải không nhân đôi thay đổi, tái sử dụng khác nội dung phải bị từ chối. | `FR-UC07-02` |
| `DE-REQ-05` | Phải kiểm soát `expectedVersion` và khóa hàng vận đơn trong transaction, từ chối xung đột phiên bản hoặc trạng thái. | `FR-UC07-01` |
| `DE-REQ-06` | Chuyển trạng thái, tăng version, ghi `shipment_events` và `outbox_messages` là một thao tác nguyên tử; rollback khi không thể hoàn tất. | `FR-UC07-02` |
| `DE-REQ-07` | Khi kết thúc `FAILED_DELIVERY`, giải phóng tài xế `BUSY` thành `AVAILABLE`; không tự đổi tài xế `OFFLINE` thành `AVAILABLE`. | `FR-UC07-01` |
| `DE-REQ-08` | Lý do giao thất bại được giữ trong lịch sử sự kiện và tra cứu được theo quyền của UC06; không phơi bày payload nội bộ ngoài hợp đồng. | `FR-UC07-02`, `FR-UC07-05` |
| `DE-REQ-09` | Với vận đơn chưa kết thúc và có thời hạn cam kết, `lateRisk = true` đúng khi `estimatedDeliveryAt > promisedDeliveryAt`; thiếu ETA thì không suy diễn nguy cơ. | `FR-UC07-03`, `FR-UC07-04` |
| `DE-REQ-10` | Với vận đơn chưa kết thúc và có thời hạn cam kết, `isOverdue = true` đúng khi `now > promisedDeliveryAt`, độc lập với `lateRisk`. | `FR-UC07-03` |
| `DE-REQ-11` | Vận đơn `DELIVERED`/`FAILED_DELIVERY` hoặc thiếu `promisedDeliveryAt` luôn có cả hai kết quả đánh giá bằng `false`; ranh giới bằng thời hạn không phải quá hạn. | `FR-UC07-04` |
| `DE-REQ-12` | Dispatcher được tiếp cận thông tin giao thất bại và kết quả đánh giá giao trễ theo quyền và giao diện được phê duyệt; không tự mở quyền sửa trạng thái. | `FR-UC07-05` |
| `DE-REQ-13` | Cảnh báo trễ không sửa `currentStatus`, không thêm trạng thái `LATE_RISK`, không tự tạo business event/routing key khi chưa có hợp đồng. | `FR-UC07-06` |
| `DE-REQ-14` | API xử lý lỗi validation, JWT/quyền, không tồn tại, idempotency, phiên bản/trạng thái, kết nối DB theo mã lỗi đã quy định và không gây ghi dữ liệu khi lệnh bị từ chối. | `FR-UC07-01`, `FR-UC07-02` |

## 5. Quy tắc nghiệp vụ

1. State Machine: `CREATED → ASSIGNED → PICKED_UP → IN_TRANSIT → (DELIVERED | FAILED_DELIVERY)`. Cảnh báo trễ không tạo nhánh trạng thái mới.
2. `FAILED_DELIVERY` là kết quả nghiệp vụ do thao tác có quyền ghi nhận, không tự phát sinh chỉ vì GPS gián đoạn, khách không nhận được notification hoặc đã quá thời hạn.
3. Đổi trạng thái và lưu lý do là thao tác duy nhất trong một PostgreSQL transaction với lịch sử và Outbox. Outbox Publisher gửi sự kiện sau commit; lỗi gửi notification không rollback kết quả đã commit.
4. Retry request cùng `Idempotency-Key` với request hash tương đương không được lặp ghi lịch sử hoặc phát thêm Outbox. Nếu khóa đã dùng cho lệnh khác, trả xung đột.
5. Tài xế được gán bị giải phóng khi giao hàng kết thúc nhưng chỉ cập nhật availability từ `BUSY`; giữ nguyên `OFFLINE`.
6. `lateRisk` xét quan hệ **ETA > deadline**; `isOverdue` xét **now > deadline**. Có thể chỉ một trong hai bằng `true`.
7. Trường `shipments.late_risk` trong database và response không đồng nghĩa với việc `evaluateLateDelivery()` tự ghi giá trị đó. Việc tích hợp đánh giá tự động/persist cần được quyết định tại task phù hợp với hợp đồng API/ETA/UC08.
8. Thông tin lịch sử và đánh giá chỉ được trả qua giao diện có kiểm tra JWT/RBAC và quan hệ đối tượng.

## 6. Luồng chính và ngoại lệ

### 6.1. Báo giao thất bại

1. Driver đã được phân công chọn vận đơn `IN_TRANSIT`, nhập lý do và gửi `PATCH .../status` cùng `Idempotency-Key` và `expectedVersion`.
2. Core API kiểm tra tham số, Bearer JWT, vai trò/tài khoản và quyền với vận đơn.
3. Trong transaction, Core API kiểm tra trùng yêu cầu và khóa dòng `shipments`, so phiên bản, xác minh chuyển trạng thái hợp lệ.
4. Core API cập nhật `FAILED_DELIVERY`, giải phóng tài xế nếu `BUSY`, ghi `shipment_events` và `outbox_messages` chứa `SHIPMENT_STATUS_CHANGED`.
5. Commit; trả `200` với vận đơn cập nhật. Dispatcher/actor có quyền truy vấn lại thông tin và lý do qua các API được phép.

### 6.2. Đánh giá giao trễ

1. Thành phần sử dụng thu thập trạng thái, ETA (nếu có), hạn cam kết và thời điểm đánh giá.
2. Nếu vận đơn kết thúc hoặc không có hạn cam kết: trả `{ lateRisk: false, isOverdue: false }`.
3. Nếu còn hiệu lực: `lateRisk` chỉ đúng khi có ETA muộn hơn hạn; `isOverdue` đúng khi thời điểm đánh giá muộn hơn hạn.
4. Cung cấp kết quả theo giao diện tích hợp được chấp thuận, không cập nhật trạng thái/không phát sự kiện ngoài hợp đồng chỉ vì hàm đánh giá trả `true`.

### 6.3. Ngoại lệ của lệnh giao thất bại

| Điều kiện | HTTP | `code` | Tác động dữ liệu |
|---|---|---|---|
| UUID, body, reason hoặc idempotency header không hợp lệ | 400 | `INVALID_REQUEST` | Không ghi |
| JWT thiếu/sai/hết hạn, user không hoạt động | 401 | `UNAUTHORIZED` | Không ghi |
| Role không được phép hoặc Driver không được gán | 403 | `FORBIDDEN` | Không ghi |
| Vận đơn không tồn tại | 404 | `NOT_FOUND` | Không ghi |
| Version sai | 409 | `VERSION_CONFLICT` | Không ghi |
| State Machine không cho phép | 409 | `INVALID_TRANSITION` | Không ghi |
| Tái sử dụng key cho lệnh khác | 409 | `IDEMPOTENCY_CONFLICT` | Không ghi |
| Thiếu `JWT_SECRET` | 500 | `SERVER_CONFIG_ERROR` | Không ghi |
| PostgreSQL không kết nối được | 503 | `DATABASE_UNAVAILABLE` | Không ghi |
| Lỗi nội bộ/giao dịch | 500 | `INTERNAL_ERROR` | Rollback |

## 7. Acceptance Criteria (Given–When–Then)

| Mã | Given | When | Then | Requirement | Test |
|---|---|---|---|---|---|
| `DE-AC-01` | Shipment `IN_TRANSIT`, Driver được gán, version hợp lệ | Driver PATCH `FAILED_DELIVERY` và reason hợp lệ | HTTP 200, status kết thúc, version tăng 1 | `DE-REQ-01`, `02`, `05` | `TC-UC07-01` |
| `DE-AC-02` | Shipment `IN_TRANSIT` | PATCH thiếu/rỗng reason, hoặc reason dài hơn 1000 | HTTP 400; không ghi `FAILED_DELIVERY` | `DE-REQ-03`, `14` | `TC-UC07-02`, `DE-TC-REASON-01` |
| `DE-AC-03` | Shipment chưa `IN_TRANSIT` hoặc đã kết thúc | PATCH `FAILED_DELIVERY` | HTTP 409 `INVALID_TRANSITION`; không ghi event | `DE-REQ-02`, `14` | `TC-UC07-02` |
| `DE-AC-04` | JWT không hợp lệ hoặc actor không được phép | PATCH `FAILED_DELIVERY` | HTTP 401/403 tương ứng; không có thay đổi dữ liệu | `DE-REQ-01`, `14` | `DE-TC-AUTH-01` |
| `DE-AC-05` | Version shipment khác `expectedVersion` | PATCH với token/role hợp lệ | HTTP 409 `VERSION_CONFLICT`; không ghi | `DE-REQ-05`, `14` | `DE-TC-VERSION-01` |
| `DE-AC-06` | Lệnh giao thất bại đã được commit | Gửi lại cùng key và cùng dữ liệu | Không thêm shipment_event/Outbox, trả kết quả hợp lệ | `DE-REQ-04`, `06` | `DE-TC-IDEMP-01` |
| `DE-AC-07` | Một key đã được dùng bởi lệnh khác | Gửi request khác dùng key đó | HTTP 409 `IDEMPOTENCY_CONFLICT`, không thực thi lệnh mới | `DE-REQ-04`, `14` | `DE-TC-IDEMP-02` |
| `DE-AC-08` | Giao thất bại hợp lệ, hoặc một INSERT trong transaction bị lỗi | Thực hiện PATCH | Thành công ghi atomically; lỗi rollback toàn bộ | `DE-REQ-06`, `14` | `DE-TC-TXN-01`, `TC-INT-01` |
| `DE-AC-09` | Driver được gán `BUSY` hoặc `OFFLINE` | Chuyển sang `FAILED_DELIVERY` | `BUSY → AVAILABLE`; `OFFLINE` giữ nguyên | `DE-REQ-07` | `TC-UC07-01`, `DE-TC-DRIVER-01` |
| `DE-AC-10` | Đã commit sự kiện `FAILED_DELIVERY` có reason | Actor được quyền gọi `/history` | Reason khớp dữ liệu nguồn; actor không đủ quyền không xem được | `DE-REQ-08`, `12` | `TC-UC06-03`, `DE-TC-HISTORY-01` |
| `DE-AC-11` | Shipment chưa kết thúc, ETA sau hạn cam kết, `now` trước hạn | Đánh giá trễ | `lateRisk=true`, `isOverdue=false` | `DE-REQ-09`, `10` | `TC-UC07-03` |
| `DE-AC-12` | Shipment chưa kết thúc, `now` sau hạn, ETA không vượt hạn hoặc thiếu | Đánh giá trễ | `isOverdue=true`, `lateRisk=false` | `DE-REQ-09`, `10` | `TC-UC07-04` |
| `DE-AC-13` | `now = promisedDeliveryAt` và ETA bằng hạn | Đánh giá trễ | Cả hai giá trị bằng `false` | `DE-REQ-09`, `10`, `11` | `TC-UC07-05` |
| `DE-AC-14` | Shipment `DELIVERED` hoặc `FAILED_DELIVERY` | Đánh giá tại thời điểm sau hạn | Cả hai giá trị `false` | `DE-REQ-11` | `TC-UC07-05` |
| `DE-AC-15` | Thiếu `promisedDeliveryAt`; hoặc thiếu ETA nhưng có hạn | Đánh giá | Thiếu hạn: cả hai `false`; thiếu ETA: `lateRisk=false`, overdue xét `now` | `DE-REQ-09`, `10`, `11` | `TC-UC07-05`, `DE-TC-MISSING-01` |
| `DE-AC-16` | Kết quả đánh giá có `lateRisk=true` hoặc `isOverdue=true` | Đánh giá hoặc cung cấp dữ liệu | Không tự tạo trạng thái `LATE_RISK`, không tạo event/routing key mới | `DE-REQ-13` | `DE-TC-STATE-01` |
| `DE-AC-17` | Dispatcher hợp lệ, có shipment thất bại hoặc kết quả đánh giá | Tra cứu bằng giao diện được duyệt | Xem đúng dữ liệu theo quyền; không có quyền thực hiện PATCH status | `DE-REQ-12`, `01`, `08` | `DE-TC-DISPATCHER-01` |
| `DE-AC-18` | Lỗi DB hoặc cấu hình trước/sau giao dịch | PATCH `FAILED_DELIVERY` | Trả mã lỗi phù hợp, rollback khi cần, release connection | `DE-REQ-14`, `06` | `DE-TC-ERROR-01` |

## 8. Tiêu chí nghiệm thu

1. Các đường chuyển trạng thái và quyền cập nhật tương thích UC03; không có trạng thái mới.
2. Giao thất bại được ghi một lần và nguyên tử cùng lịch sử/Outbox; lý do có thể truy vết qua UC06.
3. Quy tắc thời gian `lateRisk`/`isOverdue` đúng, tách biệt và không suy diễn giao thất bại từ sự cố mạng.
4. Các kết quả UC07 chỉ được cung cấp theo API/giao diện đã thống nhất; mọi mở rộng contract hoặc notification phải được phê duyệt riêng.
5. Mỗi Acceptance Criteria có kiểm thử khả thi, bảo toàn phân quyền, trạng thái và dữ liệu nghiệp vụ.
