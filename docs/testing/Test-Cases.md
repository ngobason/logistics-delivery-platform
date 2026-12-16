# TEST CASES – LOGISTICS & DELIVERY PLATFORM

## 1. Điều kiện và dữ liệu kiểm thử

### 1.1. Môi trường

Bộ kiểm thử sử dụng Core API, PostgreSQL/PostGIS, RabbitMQ, Redis, GPS Worker, Outbox Publisher, Notification Worker với Mock Provider và React Web App theo phạm vi từng trường hợp. Các phép thử tích hợp, tạo tải và gây lỗi thực hiện trên môi trường dữ liệu thử nghiệm tách biệt.

### 1.2. Bộ dữ liệu chuẩn

| Ký hiệu | Dữ liệu chuẩn bị |
|---|---|
| `C1`, `C2` | Hai người dùng CUSTOMER đang hoạt động, không sở hữu chung vận đơn. |
| `D1`, `D2` | Hai tài xế có người dùng DRIVER riêng, hồ sơ driver hợp lệ. |
| `P1` | Người dùng DISPATCHER được cấp quyền phân công. |
| `A1` | Người dùng ADMIN được cấp quyền quản trị nghiệp vụ. |
| `S1`, `S2` | Các vận đơn thử nghiệm có UUID, trạng thái, version, hạn giao và quan hệ sở hữu được xác định trong từng ca. |
| `K1`, `K2`, `K3` | Các giá trị `Idempotency-Key` riêng biệt, ổn định khi lặp lại cùng thao tác. |
| `t1`, `t2` | Timestamp hợp lệ, cùng múi giờ chuẩn, với `t1 < t2`; số thứ tự GPS tương ứng. |

Các ký hiệu chỉ là dữ liệu thử nghiệm, không phải ID cố định của hệ thống. JWT được cấp hoặc tạo trong môi trường test với chữ ký và thời hạn phù hợp cấu hình xác minh JWT; không giả định có API đăng nhập/cấp token.

### 1.3. Quy trình thực hiện

1. Khởi tạo dữ liệu và các dịch vụ cần thiết; làm sạch dữ liệu của ca trước nếu kết quả có thể ảnh hưởng lẫn nhau.
2. Thực hiện chính xác bước kiểm thử và lưu đầu vào đã gửi; khi có thời gian hoặc xung đột đồng thời, dùng đồng hồ và dữ liệu có thể tái lập.
3. Đối chiếu kết quả HTTP/UI với dữ liệu PostgreSQL, Redis, RabbitMQ hoặc Mock Provider tùy phạm vi ca.
4. Ghi kết quả thực tế, trạng thái PASS/FAIL/BLOCKED và bằng chứng vào biên bản thực thi; nội dung trong tài liệu này chỉ định nghĩa kết quả mong đợi.

## 2. Danh mục trường hợp kiểm thử

### 2.1. Quản lý vận đơn – UC01

Các thao tác tạo vận đơn sử dụng `POST /api/v1/shipments` và header `Idempotency-Key`.

#### TC-UC01-01 — Customer tạo vận đơn hợp lệ

- **Yêu cầu:** FR-UC01-01, FR-UC01-04; AC-UC01-01, AC-UC01-03.
- **Tiền điều kiện:** Customer C1 hoạt động, JWT hợp lệ; chưa có vận đơn cùng khóa thao tác.
- **Dữ liệu và bước thực hiện:** Gửi POST với recipientName, recipientPhone, pickup/dropoff có địa chỉ và tọa độ, weightKg = 1.5; không gửi customerId.
- **Kết quả mong đợi:** HTTP 201; customerId = C1; currentStatus = CREATED; driverId = null; version = 0; trackingCode không rỗng và duy nhất.
- **Bằng chứng:** HTTP 201 và bản ghi shipments.

#### TC-UC01-02 — Dispatcher tạo vận đơn thay Customer

- **Yêu cầu:** FR-UC01-02; AC-UC01-02.
- **Tiền điều kiện:** Dispatcher P1 và Customer C2 hoạt động.
- **Dữ liệu và bước thực hiện:** Gửi POST với dữ liệu hợp lệ, customerId = C2 và khóa thao tác mới.
- **Kết quả mong đợi:** HTTP 201; vận đơn thuộc C2, không thuộc P1.
- **Bằng chứng:** Response và shipments.customer_id.

#### TC-UC01-03 — Thiếu hoặc sai dữ liệu bắt buộc

- **Yêu cầu:** FR-UC01-03; AC-UC01-05.
- **Tiền điều kiện:** Customer C1 hoạt động.
- **Dữ liệu và bước thực hiện:** Gửi lần lượt payload thiếu pickup, latitude = 91, weightKg = 0, tên người nhận rỗng; mỗi lần dùng khóa mới.
- **Kết quả mong đợi:** Mỗi yêu cầu trả HTTP 400; không tạo vận đơn, sự kiện hoặc Outbox tương ứng.
- **Bằng chứng:** HTTP 400, số bản ghi tại shipments/shipments_events/outbox_messages.

#### TC-UC01-04 — Customer gán customerId trái quy tắc

- **Yêu cầu:** FR-UC01-01, FR-UC01-03; AC-UC01-05.
- **Tiền điều kiện:** Có C1 và C2.
- **Dữ liệu và bước thực hiện:** Dùng token C1 tạo vận đơn nhưng truyền customerId = C2.
- **Kết quả mong đợi:** HTTP 400; không có vận đơn mới thuộc C2.
- **Bằng chứng:** HTTP 400 và truy vấn shipments.

#### TC-UC01-05 — Gửi lại cùng khóa và cùng payload

- **Yêu cầu:** FR-UC01-06; AC-UC01-04.
- **Tiền điều kiện:** Tạo vận đơn lần đầu thành công với khóa K1.
- **Dữ liệu và bước thực hiện:** Gửi lại đúng body, JWT và Idempotency-Key = K1.
- **Kết quả mong đợi:** HTTP 201 trả cùng vận đơn; chỉ một vận đơn, một sự kiện SHIPMENT_CREATED và một thông điệp Outbox cho thao tác logic.
- **Bằng chứng:** Hai response, bảng shipments, shipment_events, outbox_messages.

#### TC-UC01-06 — Tái sử dụng khóa với payload khác

- **Yêu cầu:** FR-UC01-06; AC-UC01-04.
- **Tiền điều kiện:** Khóa K1 đã dùng thành công.
- **Dữ liệu và bước thực hiện:** Gửi POST với K1 nhưng thay đổi dropoff hoặc weightKg.
- **Kết quả mong đợi:** HTTP 409 IDEMPOTENCY_CONFLICT; dữ liệu tạo trước không thay đổi.
- **Bằng chứng:** Response và số bản ghi DB trước/sau.

#### TC-UC01-07 — Chặn truy cập và thiếu khóa

- **Yêu cầu:** FR-UC01-01, FR-UC01-03; AC-UC01-05.
- **Tiền điều kiện:** Có token Driver hợp lệ và payload tạo vận đơn hợp lệ.
- **Dữ liệu và bước thực hiện:** Gửi POST với token Driver; sau đó thử token Customer nhưng không có Idempotency-Key.
- **Kết quả mong đợi:** Trường hợp Driver trả HTTP 403; thiếu khóa trả HTTP 400; không tạo dữ liệu nghiệp vụ.
- **Bằng chứng:** HTTP response và đối chiếu DB.

#### TC-UC01-08 — Toàn vẹn transaction tạo vận đơn

- **Yêu cầu:** FR-UC01-05; AC-UC01-05; NFR12.
- **Tiền điều kiện:** Có môi trường DB test và cơ chế gây lỗi tại bước ghi sự kiện hoặc Outbox.
- **Dữ liệu và bước thực hiện:** Gây lỗi sau khi INSERT shipments nhưng trước COMMIT; thực hiện POST hợp lệ.
- **Kết quả mong đợi:** Transaction rollback; không còn bản ghi vận đơn, lịch sử và Outbox của thao tác thất bại.
- **Bằng chứng:** Transaction log và truy vấn ba bảng.

#### TC-UC01-09 — Validation legacy và độ chính xác lưu khối lượng

- **Yêu cầu:** FR-UC01-03, AC-UC01-05. SM-AC-03, SM-AC-05, SM-AC-06.
- **Tiền điều kiện và bước thực hiện:** Trong fixture Core DB, gửi dữ liệu legacy hợp lệ gồm địa chỉ/tên tối thiểu và điện thoại 20 ký tự hoặc số giả lập. Replay cùng khóa. Thử giá trị weight có ba chữ số thập phân, rồi thử số dương bị làm tròn về 0.
- **Kết quả mong đợi:** Validation legacy và replay được giữ. Lưu weight theo hai chữ số thập phân. Constraint `23514` ở ca làm tròn về 0 trả `500` và rollback.
- **Bằng chứng:** [Shipment integration](../../apps/core-api/test/shipments.integration.ts).

#### TC-UC01-10 — Danh sách theo quyền và phân trang

- **Yêu cầu:** FR-COM-02–04. SM-AC-07, SM-AC-08, IA-AC-07.
- **Tiền điều kiện và bước thực hiện:** Tạo các Customer, Driver được gán, Driver chưa có đơn và Driver thiếu hồ sơ. Gọi list bằng bốn vai trò với status filter, limit/offset, giá trị sai và dữ liệu đồng thời điểm tạo.
- **Kết quả mong đợi:** Phạm vi quyền áp dụng trước count/page. Role từ DB có cả ở trang rỗng. Driver thiếu hồ sơ nhận `403`. Query khai báo sai nhận `400`. Thứ tự ổn định.
- **Bằng chứng:** [Shipment integration](../../apps/core-api/test/shipments.integration.ts).

#### TC-UC01-11 — Reverse Geocoding và tính độc lập của POST shipment

- **Yêu cầu:** FR-UC01-07, SM-AC-11, IA-AC-20 và [OpenAPI](../api/openapi.yaml).
- **Tiền điều kiện và bước thực hiện:** Dùng DB fixture và mock fetch. Thử bốn role, token sai, inactive, tọa độ sai, provider disabled/invalid, thành công và lỗi. Khi lookup bị tắt, lỗi hoặc timeout, gửi POST hợp lệ với địa chỉ và tọa độ trực tiếp.
- **Kết quả mong đợi:** Dùng role từ DB và error/header đúng contract. Request bị auth từ chối không gọi upstream hay tính quota. POST vẫn commit shipment/history/Outbox.
- **Bằng chứng:** [Geocoding integration](../../apps/core-api/test/geocoding.integration.ts).

### 2.2. Phân công tài xế – UC02

Phân công sử dụng `PATCH /api/v1/shipments/{shipmentId}/assignment`; truy vấn tài xế gần vị trí sử dụng `GET /api/v1/drivers/nearby`.

#### TC-UC02-01 — Phân công hợp lệ

- **Yêu cầu:** FR-UC02-03, FR-UC02-05; AC-UC02-01.
- **Tiền điều kiện:** Vận đơn S1 đang CREATED version 0; Driver D1 đang AVAILABLE; Dispatcher P1 hợp lệ.
- **Dữ liệu và bước thực hiện:** P1 gửi PATCH assignment với driverId = D1, expectedVersion = 0 và khóa mới.
- **Kết quả mong đợi:** HTTP 200; S1 chuyển ASSIGNED, driverId = D1, version = 1; D1 thành BUSY; một sự kiện DRIVER_ASSIGNED và Outbox được ghi.
- **Bằng chứng:** Response; shipments, drivers, shipment_events, outbox_messages.

#### TC-UC02-02 — Từ chối tài xế đang bận

- **Yêu cầu:** FR-UC02-03; AC-UC02-02.
- **Tiền điều kiện:** S1 CREATED; D1 BUSY.
- **Dữ liệu và bước thực hiện:** P1 gửi PATCH assignment tới D1.
- **Kết quả mong đợi:** HTTP 409 (DRIVER_UNAVAILABLE hoặc DRIVER_CONFLICT theo tình huống); không ghi phân công mới.
- **Bằng chứng:** HTTP 409; shipments và drivers không đổi.

#### TC-UC02-03 — Không phân công lại vận đơn

- **Yêu cầu:** FR-UC02-03; AC-UC02-02.
- **Tiền điều kiện:** S1 đã ASSIGNED.
- **Dữ liệu và bước thực hiện:** P1 gửi PATCH assignment với tài xế khác, khóa mới và expectedVersion hiện tại.
- **Kết quả mong đợi:** HTTP 409 INVALID_TRANSITION; phân công ban đầu được giữ nguyên.
- **Bằng chứng:** Response và driverId của vận đơn.

#### TC-UC02-04 — Xung đột phiên bản

- **Yêu cầu:** FR-UC02-04; AC-UC02-03.
- **Tiền điều kiện:** S1 CREATED version 1 do một thay đổi hợp lệ đã xảy ra; D1 AVAILABLE.
- **Dữ liệu và bước thực hiện:** P1 gửi assignment với expectedVersion = 0.
- **Kết quả mong đợi:** HTTP 409 VERSION_CONFLICT; không thay đổi driverId, version hoặc lịch sử.
- **Bằng chứng:** HTTP response và bản ghi trước/sau.

#### TC-UC02-05 — Chặn vai trò không phù hợp

- **Yêu cầu:** FR-UC02-03; AC-UC02-01.
- **Tiền điều kiện:** Có C1 và D1; S1 CREATED.
- **Dữ liệu và bước thực hiện:** Gửi PATCH assignment bằng JWT Customer hoặc Driver.
- **Kết quả mong đợi:** HTTP 403 FORBIDDEN; S1 không được phân công.
- **Bằng chứng:** Response và shipments.

#### TC-UC02-06 — Idempotency của phân công

- **Yêu cầu:** FR-UC02-06; AC-UC02-05.
- **Tiền điều kiện:** P1 đã phân công S1 thành công bằng K2.
- **Dữ liệu và bước thực hiện:** Gửi lại cùng PATCH và K2; sau đó thử K2 với driverId khác.
- **Kết quả mong đợi:** Yêu cầu giống hệt trả HTTP 200, không tạo sự kiện mới; payload khác trả HTTP 409 IDEMPOTENCY_CONFLICT.
- **Bằng chứng:** Responses và số sự kiện DRIVER_ASSIGNED.

#### TC-UC02-07 — Phân công đồng thời

- **Yêu cầu:** FR-UC02-04; AC-UC02-02, AC-UC02-03.
- **Tiền điều kiện:** Hai vận đơn CREATED; D1 AVAILABLE; nhiều phiên Dispatcher.
- **Dữ liệu và bước thực hiện:** Gửi đồng thời hai yêu cầu phân công D1 cho hai vận đơn khác nhau.
- **Kết quả mong đợi:** Không tồn tại hai phân công hoạt động xung đột cùng D1; ít nhất một yêu cầu bị từ chối khi có tranh chấp.
- **Bằng chứng:** Responses và trạng thái DB sau khi cả hai request kết thúc.

#### TC-UC02-08 — Tìm tài xế gần vị trí

- **Yêu cầu:** FR-UC02-02; AC-UC02-04.
- **Tiền điều kiện:** Redis chứa vị trí mới cập nhật của D1; DB ghi D1 AVAILABLE, tài khoản active. Có D2 BUSY và D3 có GPS quá 120 giây.
- **Dữ liệu và bước thực hiện:** P1 gọi GET nearby với latitude, longitude và radiusKm = 5.
- **Kết quả mong đợi:** HTTP 200; D1 được trả nếu nằm trong bán kính; D2 và D3 bị loại. Không thay đổi phân công vận đơn.
- **Bằng chứng:** Response, Redis Geo/Hash, trạng thái drivers trong DB.

#### TC-UC02-09 — Danh sách tài xế khả dụng

- **Yêu cầu:** FR-UC02-07, DP-AC-11, IA-AC-20.
- **Tiền điều kiện và bước thực hiện:** Dùng fixture `driver()` trong DB cô lập. Tạo hồ sơ available, busy, offline và user inactive/sai role. Thử danh sách bằng nhiều vai trò, query sai, các trang khác nhau và lúc có cập nhật chưa commit. Dùng ID trả về cho assignment.
- **Kết quả mong đợi:** Đúng quyền role DB, điều kiện, trường công khai và nullability. Page và total nhất quán. Kết quả dùng được với PATCH assignment của Dispatcher.
- **Bằng chứng:** [Dispatch integration](../../apps/core-api/test/dispatch.integration.ts). Retest sau khi bỏ seed đạt 16/16 theo [Test Plan](Test-Plan.md).

### 2.3. Cập nhật trạng thái – UC03

Sử dụng `PATCH /api/v1/shipments/{shipmentId}/status`; các giá trị hợp lệ được quy định bởi State Machine.

#### TC-UC03-01 — Đi hết vòng đời hợp lệ

- **Yêu cầu:** FR-UC03-02, FR-UC03-05; AC-UC03-01, AC-UC03-05.
- **Tiền điều kiện:** S1 ASSIGNED version 1, D1 là tài xế được phân công.
- **Dữ liệu và bước thực hiện:** Gửi tuần tự PATCH với PICKED_UP, IN_TRANSIT, DELIVERED, mỗi bước dùng expectedVersion mới và Idempotency-Key riêng.
- **Kết quả mong đợi:** Mỗi bước HTTP 200; version tăng từng đơn vị; cuối cùng DELIVERED có deliveredAt; lịch sử và Outbox có đúng các chuyển trạng thái.
- **Bằng chứng:** Ba response, shipments, shipment_events, outbox_messages.

#### TC-UC03-02 — Từ chối nhảy trạng thái

- **Yêu cầu:** FR-UC03-02; AC-UC03-02.
- **Tiền điều kiện:** S1 ASSIGNED version 1.
- **Dữ liệu và bước thực hiện:** D1 gửi PATCH newStatus = DELIVERED, expectedVersion = 1.
- **Kết quả mong đợi:** HTTP 409 INVALID_TRANSITION; S1 vẫn ASSIGNED, không phát sinh lịch sử/Outbox.
- **Bằng chứng:** HTTP 409 và bản ghi ba bảng.

#### TC-UC03-03 — Driver không được phân công

- **Yêu cầu:** FR-UC03-01; AC-UC03-03.
- **Tiền điều kiện:** S1 ASSIGNED cho D1; Driver D2 hoạt động.
- **Dữ liệu và bước thực hiện:** D2 gửi PATCH newStatus = PICKED_UP với version đúng.
- **Kết quả mong đợi:** HTTP 403 FORBIDDEN; không thay đổi S1.
- **Bằng chứng:** Response và shipments.

#### TC-UC03-04 — Xung đột expectedVersion

- **Yêu cầu:** FR-UC03-03; AC-UC03-06.
- **Tiền điều kiện:** S1 PICKED_UP version 2.
- **Dữ liệu và bước thực hiện:** D1 gửi PATCH IN_TRANSIT với expectedVersion = 1.
- **Kết quả mong đợi:** HTTP 409 VERSION_CONFLICT; trạng thái và version không đổi.
- **Bằng chứng:** Response và bản ghi DB.

#### TC-UC03-05 — Giao thất bại bắt buộc có lý do

- **Yêu cầu:** FR-UC03-04; AC-UC03-04.
- **Tiền điều kiện:** S1 IN_TRANSIT; D1 đang phân công.
- **Dữ liệu và bước thực hiện:** Gửi PATCH FAILED_DELIVERY không có reason hoặc reason chỉ chứa khoảng trắng; sau đó gửi reason hợp lệ bằng khóa mới.
- **Kết quả mong đợi:** Hai yêu cầu thiếu lý do trả HTTP 400; yêu cầu hợp lệ trả HTTP 200, lưu lý do trong sự kiện.
- **Bằng chứng:** Responses và shipment_events.payload.

#### TC-UC03-06 — Trạng thái kết thúc và giải phóng tài xế

- **Yêu cầu:** FR-UC03-06; AC-UC03-02, AC-UC03-05.
- **Tiền điều kiện:** S1 IN_TRANSIT, D1 BUSY.
- **Dữ liệu và bước thực hiện:** Chuyển S1 sang DELIVERED; tiếp tục thử PATCH trạng thái khác bằng khóa mới.
- **Kết quả mong đợi:** D1 trở thành AVAILABLE sau khi kết thúc; yêu cầu thay đổi tiếp bị HTTP 409 INVALID_TRANSITION.
- **Bằng chứng:** shipments, drivers và response.

#### TC-UC03-07 — Gửi lại trạng thái với idempotency key

- **Yêu cầu:** FR-UC03-07; AC-UC03-06.
- **Tiền điều kiện:** Một lần chuyển trạng thái hợp lệ đã được ghi với khóa K3.
- **Dữ liệu và bước thực hiện:** Gửi lại cùng JWT, payload, K3; sau đó thay đổi newStatus nhưng giữ K3.
- **Kết quả mong đợi:** Lệnh giống hệt trả HTTP 200 nếu actor còn quyền trên vận đơn, kể cả khi version đã tăng hoặc vận đơn đã kết thúc. Replay không lặp thao tác ghi. Driver không còn được phân công nhận HTTP 403 mà không nhận thông tin vận đơn. Payload khác bị HTTP 409 IDEMPOTENCY_CONFLICT.
- **Bằng chứng:** Responses và số lượng bản ghi lịch sử.

### 2.4. Tiếp nhận và xử lý GPS – UC04

Sử dụng `POST /api/v1/drivers/me/locations`, event `DRIVER_LOCATION_RECORDED`, queue `tracking.locations` và các bảng lưu GPS.

#### TC-UC04-01 — Gửi batch GPS hợp lệ

- **Yêu cầu:** FR-UC04-01, FR-UC04-04; AC-UC04-01.
- **Tiền điều kiện:** D1 có hồ sơ tài xế và JWT DRIVER hợp lệ; S1 được gán cho D1. RabbitMQ hoạt động.
- **Dữ liệu và bước thực hiện:** Gửi 2 GPS events với eventId UUID khác nhau, tọa độ hợp lệ, sequenceNumber 101/102, recordedAt hợp lệ.
- **Kết quả mong đợi:** HTTP 202; accepted = 2; eventIds trùng hai ID đầu vào; worker xử lý bất đồng bộ, không suy ra đã ghi DB ngay khi nhận 202.
- **Bằng chứng:** HTTP 202, message RabbitMQ và sau đó truy vấn bảng GPS.

#### TC-UC04-02 — Ranh giới kích thước batch

- **Yêu cầu:** FR-UC04-01, FR-UC04-02; AC-UC04-01, AC-UC04-02.
- **Tiền điều kiện:** D1 hợp lệ và broker hoạt động.
- **Dữ liệu và bước thực hiện:** Gửi lần lượt batch 1 điểm, 100 điểm, mảng rỗng và 101 điểm.
- **Kết quả mong đợi:** Batch 1/100 nhận HTTP 202; batch 0/101 trả HTTP 400 INVALID_REQUEST.
- **Bằng chứng:** Response accepted, mã lỗi và số message hợp lệ được tiếp nhận.

#### TC-UC04-03 — Validation GPS

- **Yêu cầu:** FR-UC04-02; AC-UC04-02.
- **Tiền điều kiện:** D1 hợp lệ.
- **Dữ liệu và bước thực hiện:** Gửi một batch với latitude = 91; lặp lại với longitude = 181, sequenceNumber âm, eventId sai UUID hoặc heading = 360.
- **Kết quả mong đợi:** Mỗi payload sai trả HTTP 400 INVALID_REQUEST; không được publish batch chứa điểm lỗi.
- **Bằng chứng:** HTTP 400 và quan sát queue.

#### TC-UC04-04 — GPS timestamp tương lai

- **Yêu cầu:** FR-UC04-02; AC-UC04-02.
- **Tiền điều kiện:** Đồng hồ test được kiểm soát; D1 hợp lệ.
- **Dữ liệu và bước thực hiện:** Gửi recordedAt lớn hơn giờ server 61 giây; đối chiếu điểm không vượt quá 60 giây.
- **Kết quả mong đợi:** Điểm vượt 60 giây trả HTTP 400; điểm trong giới hạn được tiếp nhận nếu các điều kiện khác hợp lệ.
- **Bằng chứng:** Response và timestamp đầu vào/server.

#### TC-UC04-05 — Quyền gửi GPS gắn vận đơn

- **Yêu cầu:** FR-UC04-03; AC-UC04-02.
- **Tiền điều kiện:** S1 phân công D1; D2 có JWT Driver riêng.
- **Dữ liệu và bước thực hiện:** D2 gửi GPS với shipmentId = S1; thử dùng JWT Customer.
- **Kết quả mong đợi:** D2 nhận HTTP 403 FORBIDDEN; Customer cũng bị HTTP 403; không publish GPS trái quyền.
- **Bằng chứng:** Responses và queue/DB.

#### TC-UC04-06 — GPS ngoài vòng đời vận đơn

- **Yêu cầu:** FR-UC04-03; AC-UC04-02.
- **Tiền điều kiện:** S1 đã DELIVERED, có thời điểm tạo và giao thành công xác định.
- **Dữ liệu và bước thực hiện:** D1 gửi điểm có recordedAt sau deliveredAt; sau đó gửi một điểm được ghi nhận trước khi giao thành công.
- **Kết quả mong đợi:** Điểm sau kết thúc bị HTTP 409 SHIPMENT_CLOSED; điểm nằm trong vòng đời được xử lý theo quyền và validation bình thường.
- **Bằng chứng:** Response, shipments và dữ liệu GPS.

#### TC-UC04-07 — Chống trùng eventId

- **Yêu cầu:** FR-UC04-05; AC-UC04-03; NFR14.
- **Tiền điều kiện:** Worker và PostgreSQL hoạt động.
- **Dữ liệu và bước thực hiện:** Gửi cùng eventId và payload hai lần; đợi Worker xử lý xong.
- **Kết quả mong đợi:** Có một bản ghi gps_processed_events tương ứng và một điểm lịch sử từ eventId đó; không tạo tác động lặp lại.
- **Bằng chứng:** gps_processed_events, driver_location_history.

#### TC-UC04-08 — Đến muộn và sai thứ tự

- **Yêu cầu:** FR-UC04-06; AC-UC04-04; NFR14.
- **Tiền điều kiện:** D1 có sự kiện A tại t2 sequence 20, vị trí mới nhất = A.
- **Dữ liệu và bước thực hiện:** Gửi sự kiện B với recordedAt = t1 < t2; tiếp tục gửi sự kiện C cùng recordedAt = t2 nhưng sequenceNumber = 21.
- **Kết quả mong đợi:** B được lưu lịch sử mà không ghi đè vị trí mới nhất; C thắng A theo sequenceNumber khi thời điểm bằng nhau.
- **Bằng chứng:** driver_location_history, driver_latest_locations và Redis Hash.

#### TC-UC04-09 — Gửi bù sau khi mất mạng

- **Yêu cầu:** FR-UC04-07; AC-UC04-05; NFR15.
- **Tiền điều kiện:** Simulator đang gửi GPS, có lưu tạm các eventId và recordedAt; server có một điểm cập nhật mới hơn.
- **Dữ liệu và bước thực hiện:** Ngắt mạng phía Simulator, tạo nhiều điểm offline; khôi phục mạng và gửi lại batch, giữ nguyên mã và thời điểm.
- **Kết quả mong đợi:** Các điểm hợp lệ xuất hiện trong lịch sử theo recordedAt; các điểm cũ không đẩy lùi vị trí hiện tại; không nhân bản khi retry.
- **Bằng chứng:** Log Simulator, HTTP 202, lịch sử GPS, Redis.

#### TC-UC04-10 — Xử lý Worker bị gián đoạn

- **Yêu cầu:** FR-UC04-08; AC-UC04-06; NFR13.
- **Tiền điều kiện:** Có message GPS chưa được ACK trong tracking.locations.
- **Dữ liệu và bước thực hiện:** Dừng GPS Worker khi đang xử lý, sau đó khởi động lại; chờ hàng đợi xử lý hết.
- **Kết quả mong đợi:** Message được redeliver khi cần; không tạo lịch sử trùng; worker chỉ ACK sau xử lý thành công.
- **Bằng chứng:** RabbitMQ ready/unacked, logs, gps_processed_events.

#### TC-UC04-11 — Message GPS sai schema

- **Yêu cầu:** FR-UC04-02, FR-UC04-08.
- **Tiền điều kiện:** RabbitMQ và Worker hoạt động.
- **Dữ liệu và bước thực hiện:** Đưa JSON lỗi schema hoặc JSON không phân tích được vào queue GPS dưới cấu hình test.
- **Kết quả mong đợi:** Message bị từ chối khỏi luồng xử lý thường và chuyển theo cấu hình dead-letter; không ghi lịch sử GPS sai dữ liệu.
- **Bằng chứng:** Queue dead-letter, worker log, DB.

#### TC-UC04-12 — Worker retry sau lỗi dependency

- **Yêu cầu:** FR-UC04-08; NFR13, NFR14.
- **Tiền điều kiện:** RabbitMQ và Worker hoạt động; có thể mô phỏng lỗi DB tạm thời.
- **Dữ liệu và bước thực hiện:** Gửi message hợp lệ; ngắt DB khi xử lý rồi phục hồi; theo dõi các hàng đợi retry.
- **Kết quả mong đợi:** Message được gửi lại theo chính sách 2s/4s/8s, ACK bản gốc sau khi publish bản thay thế được confirm; khi xử lý thành công không nhân đôi lịch sử.
- **Bằng chứng:** RabbitMQ retry queues, logs và DB.

### 2.5. Theo dõi vận đơn – UC05

Theo dõi gồm snapshot REST, SSE và truy vấn tài xế gần vị trí; dữ liệu hiển thị phải thuộc đúng vận đơn và tài xế.

#### TC-UC05-01 — Snapshot theo dõi hợp lệ

- **Yêu cầu:** FR-UC05-01, FR-UC05-02; AC-UC05-01.
- **Tiền điều kiện:** C1 sở hữu S1 IN_TRANSIT, D1 được phân công; có GPS mới hợp lệ.
- **Dữ liệu và bước thực hiện:** C1 GET /api/v1/shipments/S1/tracking.
- **Kết quả mong đợi:** HTTP 200; trả shipmentId, currentStatus, version, driverId, location, stale = false, complete = false đúng S1.
- **Bằng chứng:** Response và Redis/DB đối chiếu.

#### TC-UC05-02 — Chặn đọc vận đơn khác

- **Yêu cầu:** FR-UC05-01; AC-UC05-02.
- **Tiền điều kiện:** S1 thuộc C1; C2 không có quyền.
- **Dữ liệu và bước thực hiện:** C2 GET snapshot và mở SSE của S1.
- **Kết quả mong đợi:** HTTP 403 FORBIDDEN; không phát nội dung vị trí của S1.
- **Bằng chứng:** HTTP response và dữ liệu stream.

#### TC-UC05-03 — Không có GPS hoặc GPS cũ

- **Yêu cầu:** FR-UC05-05; AC-UC05-04.
- **Tiền điều kiện:** S1 đang vận chuyển, chưa có GPS; sau đó seed điểm recordedAt cũ hơn 30 giây.
- **Dữ liệu và bước thực hiện:** Gọi GET snapshot trong hai tình huống.
- **Kết quả mong đợi:** Khi không có vị trí: location = null, stale = true; khi vị trí cũ: stale = true, recordedAt giữ nguyên.
- **Bằng chứng:** JSON snapshot.

#### TC-UC05-04 — Fallback PostgreSQL khi Redis thiếu dữ liệu

- **Yêu cầu:** FR-UC05-02, FR-UC05-05; AC-UC05-01.
- **Tiền điều kiện:** Có lịch sử GPS hợp lệ của S1 trong PostgreSQL; xóa cache Redis tương ứng.
- **Dữ liệu và bước thực hiện:** C1 GET snapshot theo dõi S1.
- **Kết quả mong đợi:** HTTP 200; location được tra cứu từ lịch sử GPS bền vững, không giả tạo điểm mới.
- **Bằng chứng:** Snapshot, driver_location_history và Redis trước/sau.

#### TC-UC05-05 — SSE nhận snapshot và sự kiện mới

- **Yêu cầu:** FR-UC05-03; AC-UC05-03.
- **Tiền điều kiện:** S1 IN_TRANSIT; C1 có JWT hợp lệ; Worker/Redis Pub/Sub hoạt động.
- **Dữ liệu và bước thực hiện:** Mở GET /api/v1/shipments/S1/tracking/stream; sau khi nhận snapshot đầu tiên, phát một GPS mới hợp lệ của D1.
- **Kết quả mong đợi:** HTTP 200 text/event-stream; nhận event snapshot đầu tiên và snapshot cập nhật có vị trí mới hơn.
- **Bằng chứng:** HTTP stream, SSE id, timestamp và GPS eventId.

#### TC-UC05-06 — Loại GPS sai tài xế hoặc đến muộn

- **Yêu cầu:** FR-UC05-04; AC-UC05-03.
- **Tiền điều kiện:** S1 gán D1; stream SSE đang mở; có snapshot tại t2.
- **Dữ liệu và bước thực hiện:** Phát cập nhật của D2 hoặc điểm D1 tại t1 < t2 vào kênh test.
- **Kết quả mong đợi:** Vị trí snapshot không bị ghi đè bằng sự kiện sai tài xế hoặc cũ hơn.
- **Bằng chứng:** SSE stream và snapshot trước/sau.

#### TC-UC05-07 — Mất kết nối SSE và kết nối lại

- **Yêu cầu:** FR-UC05-06; AC-UC05-05; NFR17.
- **Tiền điều kiện:** Frontend đang theo dõi S1; sau đó phát sinh GPS mới trong thời gian client mất mạng.
- **Dữ liệu và bước thực hiện:** Ngắt stream; phát GPS mới; kết nối lại bằng JWT hợp lệ và tải snapshot.
- **Kết quả mong đợi:** Client hiển thị trạng thái/vị trí mới nhất; không lệ thuộc vào replay Redis Pub/Sub để phục hồi sự kiện đã lỡ.
- **Bằng chứng:** SSE stream, snapshot và giao diện bản đồ.

#### TC-UC05-08 — Kết thúc phiên tracking

- **Yêu cầu:** FR-UC05-07; AC-UC05-06.
- **Tiền điều kiện:** S1 chuyển từ IN_TRANSIT sang DELIVERED hoặc FAILED_DELIVERY.
- **Dữ liệu và bước thực hiện:** Mở/duy trì SSE và chuyển vận đơn sang trạng thái kết thúc.
- **Kết quả mong đợi:** Nhận snapshot với complete = true và event complete; stream đóng; vị trí chuyến giao khác không rò rỉ sang S1.
- **Bằng chứng:** SSE, response snapshot và lịch sử GPS.

#### TC-UC05-09 — Heartbeat và cơ chế kết nối lại SSE

- **Yêu cầu:** FR-UC05-03, FR-UC05-06; AC-UC05-05.
- **Tiền điều kiện:** C1 được quyền theo dõi S1; không có GPS mới trong 20 giây.
- **Dữ liệu và bước thực hiện:** Mở GET tracking/stream, quan sát retry directive và các comment heartbeat; sau đó chủ động ngắt stream để client kết nối lại.
- **Kết quả mong đợi:** Stream công bố retry: 3000; có heartbeat khoảng mỗi 15 giây và kết nối lại nhận snapshot mới nhất.
- **Bằng chứng:** Capture text/event-stream, thời điểm heartbeat và stream sau reconnect.

### 2.6. Lịch sử giao hàng – UC06

Endpoint `/history` trả lịch sử nghiệp vụ. Suite HTTP/PostgreSQL gọi ứng dụng Express thực tế và dùng database PostGIS dùng một lần. Các liên kết dưới đây trỏ đến những assertion thực thi trong [delivery-history.integration.ts](../../apps/core-api/test/delivery-history.integration.ts). Kết quả RED/GREEN đã được ghi trong [Test Plan](Test-Plan.md#kết-quả-kiểm-thử-business-history-uc06).

| Acceptance Criterion | Test Case hiện có | Assertion thực thi | Phát hiện |
|---|---|---|---|
| `DH-AC-01` | `TC-UC06-01` | [Bốn vai trò, phạm vi vận đơn và JWT không có exp](../../apps/core-api/test/delivery-history.integration.ts#L110), [UUID viết hoa và trộn hoa/thường](../../apps/core-api/test/delivery-history.integration.ts#L131) | `DH-F02` |
| `DH-AC-02` | `DH-TC-AUTH-01` | [Bearer, chữ ký, thuật toán, thời hạn, subject và trạng thái tài khoản](../../apps/core-api/test/delivery-history.integration.ts#L140) | |
| `DH-AC-03` | `TC-UC06-04` | [Phạm vi sở hữu và phân công, vai trò trong DB có hiệu lực](../../apps/core-api/test/delivery-history.integration.ts#L159) | |
| `DH-AC-04` | `DH-TC-ID-01` | [UUID hợp lệ và không hợp lệ, thứ tự xác thực, các route lân cận](../../apps/core-api/test/delivery-history.integration.ts#L173), [JSON 400 khi mã hóa percent sai](../../apps/core-api/test/delivery-history.integration.ts#L196) | `DH-F03` |
| `DH-AC-05` | `TC-UC06-02` | [Ba trang 2/2/1, thứ tự và tổng số cố định](../../apps/core-api/test/delivery-history.integration.ts#L205) | |
| `DH-AC-06` | `DH-TC-PAGE-01` | [Mặc định, giới hạn, truy vấn lặp và cú pháp số nguyên](../../apps/core-api/test/delivery-history.integration.ts#L216) | |
| `DH-AC-07` | `TC-UC06-01`, `DH-TC-ORDER-01` | [Sự kiện từ luồng nghiệp vụ đã commit và phạm vi S1/S2](../../apps/core-api/test/delivery-history.integration.ts#L245), [hai khóa sắp xếp khi trùng thời điểm](../../apps/core-api/test/delivery-history.integration.ts#L268) | |
| `DH-AC-08` | `DH-TC-EMPTY-01` | [Lịch sử rỗng, offset bằng hoặc vượt total, không phát sinh bản ghi](../../apps/core-api/test/delivery-history.integration.ts#L290) | |
| `DH-AC-09` | `TC-UC06-03` | [Đủ trường công khai](../../apps/core-api/test/delivery-history.integration.ts#L245), [reason chuỗi hoặc null theo loại sự kiện và dữ liệu nguồn](../../apps/core-api/test/delivery-history.integration.ts#L268), [reason đã trim và lưu](../../apps/core-api/test/delivery-history.integration.ts#L304) | `DH-F05` đối chiếu riêng bằng OpenAPI |
| `DH-AC-10` | `DH-TC-READONLY-01` | [Đối chiếu toàn bộ shipment, driver, lịch sử và Outbox trước/sau GET](../../apps/core-api/test/delivery-history.integration.ts#L314) | |
| `DH-AC-13` | `DH-TC-DB-01` | [JSON 503 khi lỗi checkout](../../apps/core-api/test/delivery-history.integration.ts#L325), [JSON 500, giải phóng client và log an toàn khi lỗi query](../../apps/core-api/test/delivery-history.integration.ts#L338) | `DH-F04` |

`DH-F01` được xử lý bằng suite trực tiếp bao phủ toàn bộ ma trận trên. Với `DH-F05`, assertion HTTP xác nhận sự hiện diện của `reason`. Phép kiểm tra tĩnh [ShipmentHistoryEvent](../api/openapi.yaml#L1040) xác nhận sự kiện có `reason` kiểu chuỗi hoặc `null` hợp lệ, còn thiếu thuộc tính này thì không hợp lệ. `DH-F05` nằm ngoài các kết quả RED/GREEN của suite HTTP.

#### TC-UC06-01 — Đọc lịch sử trạng thái

- **Yêu cầu:** FR-UC06-01, FR-UC06-02; AC-UC06-01.
- **Tiền điều kiện:** S1 có các sự kiện SHIPMENT_CREATED, DRIVER_ASSIGNED, SHIPMENT_STATUS_CHANGED.
- **Dữ liệu và bước thực hiện:** C1 GET /api/v1/shipments/S1/history.
- **Kết quả mong đợi:** HTTP 200; các sự kiện thuộc S1, tăng theo occurredAt và eventId; fromStatus/toStatus chính xác.
- **Bằng chứng:** Response và shipment_events.

#### TC-UC06-02 — Phân trang lịch sử

- **Yêu cầu:** FR-UC06-03; AC-UC06-02.
- **Tiền điều kiện:** S1 có ít nhất 5 sự kiện lịch sử.
- **Dữ liệu và bước thực hiện:** GET history?limit=2&offset=0; GET limit=2&offset=2.
- **Kết quả mong đợi:** Mỗi trang có tối đa 2 sự kiện; total giữ bằng tổng số sự kiện; không lặp thứ tự khi phân trang.
- **Bằng chứng:** Hai response và truy vấn DB.

#### TC-UC06-03 — Lý do giao thất bại

- **Yêu cầu:** FR-UC06-04; AC-UC06-03.
- **Tiền điều kiện:** S1 kết thúc FAILED_DELIVERY với reason đã lưu.
- **Dữ liệu và bước thực hiện:** C1 GET history S1.
- **Kết quả mong đợi:** Sự kiện SHIPMENT_STATUS_CHANGED tương ứng có toStatus = FAILED_DELIVERY và reason đúng nội dung được ghi nhận.
- **Bằng chứng:** Response và shipment_events.payload.

#### TC-UC06-04 — Chặn truy cập lịch sử trái quyền

- **Yêu cầu:** FR-UC06-01; AC-UC06-05.
- **Tiền điều kiện:** S1 thuộc C1; C2 không có quyền.
- **Dữ liệu và bước thực hiện:** C2 GET history của S1.
- **Kết quả mong đợi:** HTTP 403 FORBIDDEN; không trả sự kiện nghiệp vụ S1.
- **Bằng chứng:** HTTP response.

#### TC-UC06-05 — Lịch sử GPS bền vững

- **Yêu cầu:** FR-UC06-05, FR-UC06-06; AC-UC06-04.
- **Tiền điều kiện:** S1 có GPS gửi trực tuyến và GPS gửi bù sau offline, các điểm đã xử lý.
- **Dữ liệu và bước thực hiện:** Đối chiếu các bản ghi driver_location_history theo shipmentId/driverId, sắp theo recordedAt; so sánh sau khi tải snapshot.
- **Kết quả mong đợi:** Lịch sử giữ đúng tọa độ và thời điểm gốc, không bị thao tác xem snapshot thay đổi; điểm đến muộn hợp lệ vẫn tồn tại.
- **Bằng chứng:** Truy vấn SQL và kết quả snapshot.

`TC-UC06-05` liên quan đến GPS Journey theo `DH-AC-11` và `DH-AC-12`. Bằng chứng lịch sử từ [GPS integration](../../apps/core-api/test/gps.integration.ts#L153) và [GPS browser E2E](../../apps/core-api/test/browser/gps.spec.ts#L153) bao phủ một phần việc lưu điểm gửi bù, xử lý sai thứ tự và chống trùng. Suite Business History không thực thi hai tiêu chí GPS này. Giao diện truy xuất toàn bộ hành trình và kiểm chứng phân quyền còn chờ quyết định với SV02. Frontend History Timeline còn chờ SV04.

### 2.7. Ngoại lệ giao hàng – UC07

Kiểm thử giao thất bại thông qua State Machine và quy tắc phát hiện giao trễ theo thời gian.

Ba hồi quy Backend Failed Delivery dùng HTTP và PostgreSQL cô lập. Kết quả được ghi trong [Test Plan](Test-Plan.md#kết-quả-kiểm-thử-failed-delivery-uc07).

| Phát hiện | Yêu cầu và tiêu chí hiện có | Test case và assertion thực thi |
|---|---|---|
| `DE-F01` | `DE-REQ-01/14`, `DE-AC-04`, `SS-AC-06` | `DE-TC-AUTH-01`, `TC-UC03-03`, `TC-UC03-07`. [Admin chuyển thành Driver không được phân công nhận 403 khi replay, không nhận dữ liệu vận đơn và không phát sinh bản ghi](../../apps/core-api/test/status.integration.ts#L156). |
| `DE-F02` | `DE-REQ-04/06`, `DE-AC-06`, `SS-AC-09` | `DE-TC-IDEMP-01`, `TC-UC03-07`. [Replay giữ nguyên UUID viết hoa trả 200, giữ fingerprint đã lưu và chỉ ghi một lần](../../apps/core-api/test/status.integration.ts#L177). |
| `DE-F03` | `DE-REQ-06/14`, `DE-AC-08/18`, `SS-AC-11` | `DE-TC-TXN-01`, `DE-TC-ERROR-01`, `TC-INT-01`. [Lỗi Outbox tiêm vào luồng terminal dùng chung trả 500, rollback và chỉ ghi thông điệp cố định. Retry sau lỗi thành công](../../apps/core-api/test/status.integration.ts#L246). |

#### TC-UC07-01 — Giao thất bại có lý do

- **Yêu cầu:** FR-UC07-01, FR-UC07-02; AC-UC07-01.
- **Tiền điều kiện:** S1 IN_TRANSIT, D1 được phân công.
- **Dữ liệu và bước thực hiện:** D1 PATCH status FAILED_DELIVERY với reason = "Khách không có mặt" và expectedVersion đúng.
- **Kết quả mong đợi:** HTTP 200; status = FAILED_DELIVERY; lịch sử lưu reason; D1 được giải phóng nếu đang BUSY.
- **Bằng chứng:** Response, shipment_events, drivers.

#### TC-UC07-02 — Từ chối lỗi nghiệp vụ giao thất bại

- **Yêu cầu:** FR-UC07-01, FR-UC07-02; AC-UC07-02.
- **Tiền điều kiện:** S1 PICKED_UP, D1 được phân công.
- **Dữ liệu và bước thực hiện:** Thử PATCH FAILED_DELIVERY dù chưa IN_TRANSIT; thử lại trên vận đơn IN_TRANSIT nhưng thiếu reason.
- **Kết quả mong đợi:** Sai trạng thái trả HTTP 409 INVALID_TRANSITION; thiếu reason trả HTTP 400; không tạo sự kiện FAILED_DELIVERY.
- **Bằng chứng:** HTTP response và shipment_events.

#### TC-UC07-03 — Nguy cơ trễ do ETA vượt cam kết

- **Yêu cầu:** FR-UC07-03; AC-UC07-03.
- **Tiền điều kiện:** Vận đơn chưa kết thúc, estimatedDeliveryAt = 15:20, promisedDeliveryAt = 15:00.
- **Dữ liệu và bước thực hiện:** Gọi hàm evaluateLateDelivery với thời điểm hiện tại 14:40.
- **Kết quả mong đợi:** lateRisk = true; isOverdue = false; currentStatus không bị đổi thành LATE_RISK.
- **Bằng chứng:** Unit test response / object kết quả.

#### TC-UC07-04 — Đã quá hạn nhưng ETA không vượt cam kết

- **Yêu cầu:** FR-UC07-03; AC-UC07-04.
- **Tiền điều kiện:** Vận đơn chưa kết thúc, promisedDeliveryAt = 15:00, estimatedDeliveryAt = 14:50.
- **Dữ liệu và bước thực hiện:** Đánh giá tại now = 15:01.
- **Kết quả mong đợi:** isOverdue = true; lateRisk = false; hai khái niệm được tính độc lập.
- **Bằng chứng:** Unit test evaluateLateDelivery.

#### TC-UC07-05 — Ranh giới thời gian, trạng thái kết thúc

- **Yêu cầu:** FR-UC07-04, FR-UC07-06; AC-UC07-05.
- **Tiền điều kiện:** Có trường hợp promisedDeliveryAt = null, trạng thái DELIVERED và thời gian now bằng chính promisedDeliveryAt.
- **Dữ liệu và bước thực hiện:** Đánh giá riêng từng trường hợp bằng đồng hồ xác định.
- **Kết quả mong đợi:** Thiếu hạn cam kết hoặc terminal: lateRisk = false, isOverdue = false; now bằng deadline không coi là quá hạn; status không đổi.
- **Bằng chứng:** Unit test cho các trường hợp biên.

### 2.8. Thông báo khách hàng – UC08

Các trường hợp kiểm thử sử dụng Notification Worker, RabbitMQ và Mock Notification Provider để mô phỏng thành công hoặc sự cố gửi thông báo.

#### TC-UC08-01 — Thông báo từ sự kiện vận đơn

- **Yêu cầu:** FR-UC08-01, FR-UC08-02; AC-UC08-01.
- **Tiền điều kiện:** Có S1, C1 và một event SHIPMENT_STATUS_CHANGED hợp lệ.
- **Dữ liệu và bước thực hiện:** Đưa message event qua queue thông báo; Mock Provider phản hồi thành công.
- **Kết quả mong đợi:** Worker xác định đúng khách nhận, tạo nội dung phù hợp event và gửi một thông báo gắn với shipmentId/eventId.
- **Bằng chứng:** Mock Provider calls và log message.

#### TC-UC08-02 — Lỗi gửi thông báo không rollback giao dịch

- **Yêu cầu:** FR-UC08-03; AC-UC08-02; NFR16.
- **Tiền điều kiện:** S1 đã chuyển trạng thái thành công; Mock Provider trả HTTP 503.
- **Dữ liệu và bước thực hiện:** Cho Worker xử lý event tương ứng.
- **Kết quả mong đợi:** Trạng thái, version, lịch sử và Outbox đã commit không bị rollback khi Provider lỗi.
- **Bằng chứng:** DB trước/sau và Worker log.

#### TC-UC08-03 — Retry có giới hạn

- **Yêu cầu:** FR-UC08-04; AC-UC08-03.
- **Tiền điều kiện:** Mock Provider thất bại tạm thời ở các lần đầu, sau đó thành công; bật đồng hồ test hoặc quan sát lịch retry.
- **Dữ liệu và bước thực hiện:** Đưa một event vào queue và theo dõi các lần gửi lại.
- **Kết quả mong đợi:** Worker retry theo chính sách có giới hạn; ACK chỉ sau kết quả xử lý được xác định; không tạo nhiều thông báo thành công.
- **Bằng chứng:** Lịch sử request Mock Provider, retry queue và ACK.

#### TC-UC08-04 — Đưa thông báo lỗi kéo dài vào DLQ

- **Yêu cầu:** FR-UC08-05; AC-UC08-03.
- **Tiền điều kiện:** Mock Provider liên tục lỗi vượt số lần retry cho phép.
- **Dữ liệu và bước thực hiện:** Đưa message hợp lệ, quan sát hết chính sách retry.
- **Kết quả mong đợi:** Bản tin được đưa tới DLQ với đủ định danh truy vết; không lặp retry vô hạn.
- **Bằng chứng:** DLQ, message headers, log Worker.

#### TC-UC08-05 — Chống gửi thông báo trùng

- **Yêu cầu:** FR-UC08-06; AC-UC08-04.
- **Tiền điều kiện:** Một eventId đã được Worker xử lý và Provider xác nhận thành công.
- **Dữ liệu và bước thực hiện:** Phát lại đúng eventId (redelivery).
- **Kết quả mong đợi:** Không gửi thông báo thứ hai ngoài chính sách idempotency đã xác định.
- **Bằng chứng:** Provider call count, bảng/khóa dedupe.

#### TC-UC08-06 — Thông báo khi gần điểm giao

- **Yêu cầu:** FR-UC08-07; AC-UC08-05.
- **Tiền điều kiện:** S1 IN_TRANSIT, có tọa độ dropoff; các GPS hợp lệ của D1.
- **Dữ liệu và bước thực hiện:** Gửi điểm cách điểm giao 1.2 km, sau đó điểm 0.8 km và thêm điểm 0.7 km.
- **Kết quả mong đợi:** Không thông báo ở 1.2 km; thông báo ở dưới 1 km; các điểm tiếp theo không gây gửi lặp cùng mốc cảnh báo.
- **Bằng chứng:** GPS events, điều kiện khoảng cách, Provider call count.

### 2.9. Tích hợp và tính nhất quán dữ liệu

Kiểm tra các giao dịch xuyên thành phần và ranh giới xác nhận bất đồng bộ.

#### TC-INT-01 — Commit nguyên tử và Outbox

- **Yêu cầu:** FR-UC01-05, FR-UC03-05; NFR12.
- **Tiền điều kiện:** PostgreSQL test có thể gây lỗi ở bước ghi Outbox.
- **Dữ liệu và bước thực hiện:** Thực hiện thay đổi trạng thái thành công; sau đó thử lần khác với lỗi Outbox trước COMMIT.
- **Kết quả mong đợi:** Lần thành công có đủ trạng thái + lịch sử + Outbox; lần lỗi rollback cả ba, không ghi nửa chừng.
- **Bằng chứng:** DB transaction log và truy vấn bảng.

#### TC-INT-02 — Broker down sau commit

- **Yêu cầu:** NFR12.
- **Tiền điều kiện:** RabbitMQ bị dừng; PostgreSQL và Core API vẫn hoạt động.
- **Dữ liệu và bước thực hiện:** Dùng PATCH status hợp lệ; khởi động lại RabbitMQ và Outbox Publisher.
- **Kết quả mong đợi:** Thao tác nghiệp vụ đã commit giữ nguyên; outbox_messages được phát khi Broker hoạt động trở lại.
- **Bằng chứng:** shipments, outbox_messages.status và RabbitMQ message.

#### TC-INT-03 — Publisher Confirm và routing key

- **Yêu cầu:** NFR12.
- **Tiền điều kiện:** RabbitMQ và Outbox Publisher hoạt động.
- **Dữ liệu và bước thực hiện:** Tạo vận đơn, phân công và cập nhật trạng thái; kiểm tra các event được publish.
- **Kết quả mong đợi:** Exchange logistics.events; routing keys lần lượt shipment.created, shipment.assigned, shipment.status.changed; đánh dấu PUBLISHED sau broker confirm.
- **Bằng chứng:** Outbox records, broker bindings và published messages.

#### TC-INT-04 — Nhiều Outbox Publisher

- **Yêu cầu:** NFR12, NFR14.
- **Tiền điều kiện:** Có nhiều outbox_messages PENDING; khởi chạy hai Publisher cùng lúc.
- **Dữ liệu và bước thực hiện:** Theo dõi claim và publish đồng thời; sau khi hoàn tất, so sánh message eventId và bản ghi DB.
- **Kết quả mong đợi:** Mỗi bản ghi được claim bởi một Publisher tại một thời điểm; bất kỳ redelivery nào cũng giữ eventId phục vụ idempotency consumer.
- **Bằng chứng:** Outbox status, eventId và logs hai Publisher.

#### TC-INT-05 — GPS commit trước Redis update

- **Yêu cầu:** FR-UC04-05, FR-UC04-06; NFR14, NFR20.
- **Tiền điều kiện:** PostgreSQL hoạt động; gây lỗi Redis sau khi Worker lưu lịch sử GPS.
- **Dữ liệu và bước thực hiện:** Gửi GPS hợp lệ, gây lỗi Redis, phục hồi Redis rồi xử lý lại message.
- **Kết quả mong đợi:** Một bản ghi lịch sử từ eventId; driver_latest_locations giữ vị trí mới nhất; Redis được cập nhật lại hợp lệ.
- **Bằng chứng:** gps_processed_events, driver_latest_locations, Redis và worker retry.

#### TC-INT-06 — GPS worker batch dữ liệu hợp lệ

- **Yêu cầu:** FR-UC04-04, FR-UC04-08; NFR13.
- **Tiền điều kiện:** Có 50 GPS messages hợp lệ trong queue.
- **Dữ liệu và bước thực hiện:** Cho Worker xử lý, quan sát batch 50 hoặc flush sau 250 ms.
- **Kết quả mong đợi:** Những message hợp lệ được lưu bền vững; ACK chỉ sau xử lý thành công; không thiếu eventId.
- **Bằng chứng:** Worker logs, RabbitMQ và số bản ghi DB.

### 2.10. Bảo mật và phân quyền

Mọi yêu cầu trái quyền phải bị ngăn ở backend, không chỉ ẩn chức năng trên giao diện.

#### TC-SEC-01 — Thiếu hoặc sai JWT

- **Yêu cầu:** NFR21.
- **Tiền điều kiện:** Core API và Tracking API đang chạy.
- **Dữ liệu và bước thực hiện:** Gọi endpoint được bảo vệ không có token; thử token giả chữ ký, hết hạn.
- **Kết quả mong đợi:** HTTP 401 UNAUTHORIZED; không trả nội dung vận đơn hoặc GPS.
- **Bằng chứng:** HTTP response và log không lộ token.

#### TC-SEC-02 — Giới hạn quyền sở hữu của Customer

- **Yêu cầu:** NFR22; FR-UC05-01.
- **Tiền điều kiện:** S1 thuộc C1; C2 là Customer khác.
- **Dữ liệu và bước thực hiện:** C2 gọi GET shipments, chi tiết, history, tracking S1.
- **Kết quả mong đợi:** Danh sách không lộ S1; các API theo ID trả HTTP 403 theo hợp đồng; không lộ dữ liệu người nhận và GPS.
- **Bằng chứng:** Responses các API.

#### TC-SEC-03 — Driver chỉ thao tác đơn được gán

- **Yêu cầu:** NFR22; FR-UC03-01, FR-UC04-03.
- **Tiền điều kiện:** S1 gán D1, D2 không được phân công.
- **Dữ liệu và bước thực hiện:** D2 PATCH status và POST GPS gắn S1.
- **Kết quả mong đợi:** Cả hai bị HTTP 403; trạng thái và dữ liệu GPS không bị thay đổi.
- **Bằng chứng:** Responses, shipments và bảng GPS.

#### TC-SEC-04 — Kiểm tra token và quyền trên SSE

- **Yêu cầu:** NFR21, NFR22.
- **Tiền điều kiện:** S1 có stream SSE đang mở, JWT có thời hạn xác định.
- **Dữ liệu và bước thực hiện:** Mở stream bằng JWT hợp lệ; chờ hết hạn hoặc thu hồi quyền; thử kết nối lại.
- **Kết quả mong đợi:** Stream bị đóng hoặc không tiếp tục cấp dữ liệu khi quyền hết hiệu lực; yêu cầu mới bị từ chối nếu không hợp lệ.
- **Bằng chứng:** SSE connection log và HTTP status.

#### TC-SEC-05 — Không lộ bí mật qua API/log

- **Yêu cầu:** NFR23.
- **Tiền điều kiện:** Có JWT và cấu hình bí mật giả lập trong môi trường test.
- **Dữ liệu và bước thực hiện:** Gửi request gây lỗi validation/dependency; kiểm tra response và log ứng dụng.
- **Kết quả mong đợi:** Không trả secret, token nguyên văn, thông tin kết nối nhạy cảm hoặc private key.
- **Bằng chứng:** Response/log đã rà soát.

#### TC-SEC-06 — Health checks và điều kiện truy cập

- **Yêu cầu:** NFR25.
- **Tiền điều kiện:** Core API và PostgreSQL khởi chạy.
- **Dữ liệu và bước thực hiện:** Gọi GET /health; ngắt DB rồi gọi GET /health/db; phục hồi DB và gọi lại.
- **Kết quả mong đợi:** /health trả 200 khi HTTP process chạy; /health/db trả 503 khi DB lỗi và 200 khi DB phục hồi; không tiết lộ secret trong response.
- **Bằng chứng:** HTTP response và trạng thái container.

### 2.11. Chịu lỗi và phục hồi

Các kịch bản tạo lỗi được thực hiện trên môi trường cô lập với dữ liệu thử nghiệm.

#### TC-FT-01 — Thiết bị mất kết nối và đồng bộ bù

- **Yêu cầu:** FR-UC04-07; NFR15.
- **Tiền điều kiện:** Simulator đang gửi GPS và có hàng đợi local.
- **Dữ liệu và bước thực hiện:** Ngắt mạng đầu gửi, tạo điểm offline, kết nối lại và gửi bù.
- **Kết quả mong đợi:** Không mất các điểm đã lưu cục bộ; timestamp và eventId gốc được giữ; lịch sử không trùng và vị trí hiện tại không lùi.
- **Bằng chứng:** Log simulator, DB, Redis.

#### TC-FT-02 — Consumer crash và redelivery

- **Yêu cầu:** FR-UC04-08; NFR13, NFR14.
- **Tiền điều kiện:** RabbitMQ có message chưa ACK, GPS Worker đang chạy.
- **Dữ liệu và bước thực hiện:** Dừng đột ngột Worker, khởi động lại và đợi xử lý hoàn tất.
- **Kết quả mong đợi:** Message chưa ACK được giao lại và xử lý; không có lịch sử GPS trùng.
- **Bằng chứng:** RabbitMQ unacked, DB và log.

#### TC-FT-03 — Notification Provider mất khả dụng

- **Yêu cầu:** FR-UC08-04, FR-UC08-05; NFR16.
- **Tiền điều kiện:** Worker và Mock Provider đang chạy.
- **Dữ liệu và bước thực hiện:** Giả lập lỗi 503/timeout liên tục và khôi phục Provider sau ngưỡng retry.
- **Kết quả mong đợi:** Thực hiện retry và DLQ theo chính sách; vận đơn giữ nguyên; có thể xử lý lại message lỗi theo quy trình vận hành.
- **Bằng chứng:** DLQ, Provider calls và DB.

#### TC-FT-04 — Redis cache không khả dụng

- **Yêu cầu:** NFR17, NFR20.
- **Tiền điều kiện:** PostgreSQL còn lịch sử GPS hợp lệ; Redis bị ngắt.
- **Dữ liệu và bước thực hiện:** Gọi GET snapshot tracking; phục hồi Redis và phát GPS mới.
- **Kết quả mong đợi:** Snapshot vẫn lấy được vị trí từ nguồn bền vững theo logic fallback; các cập nhật tiếp theo không làm sai thứ tự.
- **Bằng chứng:** Response và dữ liệu lịch sử/Redis.

#### TC-FT-05 — RabbitMQ mất kết nối

- **Yêu cầu:** NFR12, NFR13.
- **Tiền điều kiện:** Core API, PostgreSQL và Publisher hoạt động; Broker sắp bị dừng.
- **Dữ liệu và bước thực hiện:** Dừng Broker, thực hiện lệnh nghiệp vụ; thử gửi GPS; sau đó khôi phục Broker.
- **Kết quả mong đợi:** Giao dịch nghiệp vụ commit kèm Outbox và được publish sau phục hồi; GPS không trả 202 nếu publish chưa confirm.
- **Bằng chứng:** HTTP, Outbox và RabbitMQ.

#### TC-FT-06 — SSE mất mạng và phục hồi

- **Yêu cầu:** FR-UC05-06; NFR17.
- **Tiền điều kiện:** Client đã nhận snapshot và có các điểm GPS liên tiếp.
- **Dữ liệu và bước thực hiện:** Ngắt đường truyền SSE rồi mở kết nối lại sau khi GPS tiếp tục cập nhật.
- **Kết quả mong đợi:** Client nhận snapshot mới nhất, hiển thị stale đúng và không ghi đè bởi GPS cũ.
- **Bằng chứng:** Stream capture và UI.

#### TC-FT-07 — Geocoding deadline, quota, cache và cooldown

- **Yêu cầu:** SM-REQ-11, SM-AC-11. Giới hạn trong [System Architecture](../architecture/System-Architecture.md).
- **Tiền điều kiện và bước thực hiện:** Dùng mock provider và đồng hồ kiểm soát được để thử burst/refill, queue đầy, TTL/LRU, throttle, deadline và late settlement. Dùng fixture DB riêng để thử PostgreSQL statement timeout thật và client disconnect khi auth hoặc upstream đang chờ.
- **Kết quả mong đợi:** Cache hit tính quota. Cooldown dừng upstream mới theo quy tắc. Job hủy không ghi cache, slot upstream giữ đến khi adapter settle. Auth pool thu hồi client.
- **Bằng chứng:** [Service tests](../../apps/core-api/test/geocoding-service.test.ts), [Cache tests](../../apps/core-api/test/geocoding-cache.test.ts), [Geocoding integration](../../apps/core-api/test/geocoding.integration.ts).

#### TC-FT-08 — Ownership và shutdown Core/Geocoding

- **Yêu cầu:** Quy tắc vòng đời trong [System Architecture](../architecture/System-Architecture.md).
- **Tiền điều kiện và bước thực hiện:** Compiled entry point, fixture DB cô lập và mock provider. Kiểm tra import, disabled entry point, active shutdown, quá mốc quan sát, rồi gửi SIGINT/SIGTERM mô phỏng lặp qua IPC.
- **Kết quả mong đợi:** Khi import không mở listener hay kết nối DB. Entrypoint sở hữu đúng một Geocoding Runtime và một dedicated auth pool. Mỗi nhánh cleanup chạy một lần. Active request bị hủy. Sau 10 giây báo incomplete nếu vẫn pending. Slot giữ đến khi adapter settle và late result không vào cache. Child thành công tự thoát code 0.
- **Bằng chứng:** [Runtime unit tests](../../apps/core-api/test/geocoding-runtime.test.ts), [Lifecycle suite](../../apps/core-api/test/geocoding-entrypoint.lifecycle.ts).

#### TC-FT-09 — Fault injection khi shutdown

- **Yêu cầu:** Báo lỗi riêng và tiếp tục cleanup độc lập theo [System Architecture](../architecture/System-Architecture.md).
- **Tiền điều kiện và bước thực hiện:** Mock có kiểm soát: throw sau HTTP force-close, reject sau Core pool close và giữ nhánh Geocoding cleanup rồi reject sau mốc quan sát.
- **Kết quả mong đợi:** Mỗi lỗi có diagnostic đã lọc, không có fatal marker. Các nhánh độc lập vẫn hoàn tất một lần. Incomplete tự nó không đặt exit code. Lỗi muộn vẫn được báo. Child lỗi tự thoát code 1.
- **Bằng chứng:** [Lifecycle suite](../../apps/core-api/test/geocoding-entrypoint.lifecycle.ts), [fault injection preload](../../apps/core-api/test/helpers/geocoding-entrypoint-preload.cjs). Đây là signal mô phỏng trên Windows.

### 2.12. Hiệu năng và yêu cầu phi chức năng

Tính các phân vị trên tập mẫu đủ lớn, ghi rõ cấu hình môi trường và điều kiện tải. Tách số sự kiện GPS/giây khỏi số HTTP request/giây nếu dùng batch.

#### TC-NFR-01 — Thông lượng GPS đỉnh

- **Yêu cầu:** NFR01.
- **Tiền điều kiện:** Hạ tầng test cô lập, JWT Driver hợp lệ, hệ thống đã warm-up.
- **Dữ liệu và bước thực hiện:** Phát ≥ 1.000 GPS events/s trong khoảng đo xác định, đồng thời ghi nhận số event được tiếp nhận và xử lý.
- **Kết quả mong đợi:** Thông lượng tiếp nhận ≥ 1.000 events/s; đối chiếu message/DB để phát hiện mất sự kiện.
- **Bằng chứng:** Load report, RabbitMQ metrics, DB counts.

#### TC-NFR-02 — Độ trễ GPS ACK p95

- **Yêu cầu:** NFR02.
- **Tiền điều kiện:** Môi trường tương đương TC-NFR-01.
- **Dữ liệu và bước thực hiện:** Thu thập latency từ lúc POST GPS đến khi nhận 202 sau RabbitMQ confirm.
- **Kết quả mong đợi:** p95 ≤ 80 ms trên request hợp lệ; báo cáo kèm error rate và event throughput.
- **Bằng chứng:** Latency histogram và HTTP results.

#### TC-NFR-03 — Tracking Read API p95

- **Yêu cầu:** NFR03.
- **Tiền điều kiện:** Seed dữ liệu tracking và JWT phù hợp.
- **Dữ liệu và bước thực hiện:** Tạo tải GET tracking trong khoảng 300–800 request/s.
- **Kết quả mong đợi:** p95 ≤ 150 ms; không để kết quả lỗi/trái quyền làm sai mẫu đo.
- **Bằng chứng:** k6 hoặc báo cáo tương đương.

#### TC-NFR-04 — Transactional Write p95

- **Yêu cầu:** NFR04.
- **Tiền điều kiện:** Có nhiều vận đơn độc lập để tránh va chạm kịch bản tải.
- **Dữ liệu và bước thực hiện:** Gửi 20–50 req/s tạo, phân công hoặc cập nhật trạng thái hợp lệ.
- **Kết quả mong đợi:** p95 ≤ 250 ms và các ghi dữ liệu vẫn nhất quán.
- **Bằng chứng:** Latency report cùng truy vấn DB.

#### TC-NFR-05 — Event freshness từ GPS đến SSE

- **Yêu cầu:** NFR05.
- **Tiền điều kiện:** Đồng hồ ở client/server được đồng bộ, GPS trực tuyến và stream SSE hoạt động.
- **Dữ liệu và bước thực hiện:** Đo chênh lệch giữa thời điểm phát GPS và thời điểm client nhận sự kiện tương ứng.
- **Kết quả mong đợi:** p95 ≤ 2 giây; không tính dữ liệu offline gửi bù vào mẫu realtime.
- **Bằng chứng:** EventId, timestamps và histogram.

#### TC-NFR-06 — Availability Core API

- **Yêu cầu:** NFR06.
- **Tiền điều kiện:** Môi trường có phương pháp theo dõi uptime và probe rõ ràng.
- **Dữ liệu và bước thực hiện:** Thu thập probe và số liệu phục vụ API trong khoảng đo xác định.
- **Kết quả mong đợi:** Availability ≥ 99,5% theo định nghĩa đo của NFR06.
- **Bằng chứng:** Probe log, số lần thành công và tổng số lần đo.

#### TC-NFR-07 — Tỷ lệ lỗi GPS đỉnh

- **Yêu cầu:** NFR07.
- **Tiền điều kiện:** Bài đo tải GPS hợp lệ theo TC-NFR-01.
- **Dữ liệu và bước thực hiện:** Tính tỷ lệ lỗi dịch vụ trên các HTTP request hợp lệ tại tải đỉnh.
- **Kết quả mong đợi:** Error rate < 0,1%; tách 4xx hợp lệ do test validation khỏi lỗi dịch vụ.
- **Bằng chứng:** HTTP summary và error classification.

#### TC-NFR-08 — RPO trạng thái vận đơn

- **Yêu cầu:** NFR08.
- **Tiền điều kiện:** PostgreSQL còn hoạt động, đã commit thành công nhiều giao dịch.
- **Dữ liệu và bước thực hiện:** Dừng Core API đột ngột sau COMMIT; khởi động lại và đối chiếu dữ liệu.
- **Kết quả mong đợi:** Không mất các giao dịch vận đơn đã commit (RPO = 0 trong phạm vi sự cố tiến trình).
- **Bằng chứng:** DB snapshots và event history trước/sau.

#### TC-NFR-09 — RPO GPS

- **Yêu cầu:** NFR09.
- **Tiền điều kiện:** Tạo tải GPS, ghi nhận các event đã được Broker confirm.
- **Dữ liệu và bước thực hiện:** Dừng đột ngột Worker trong lúc nhận GPS, phục hồi và đối chiếu eventIds/timestamps.
- **Kết quả mong đợi:** Độ mất dữ liệu trong kịch bản đo ≤ 5 giây theo định nghĩa NFR; các sự kiện đã nhận bền vững được xử lý tiếp.
- **Bằng chứng:** Broker, GPS history, timestamps.

#### TC-NFR-10 — RTO khôi phục dịch vụ

- **Yêu cầu:** NFR10.
- **Tiền điều kiện:** Có đồng hồ đo và kịch bản restart container được xác định.
- **Dữ liệu và bước thực hiện:** Dừng Worker hoặc API, bắt đầu tính thời gian; khôi phục và kiểm tra end-to-end.
- **Kết quả mong đợi:** Thời gian từ lúc gián đoạn đến khi luồng phục vụ lại ≤ 5 phút.
- **Bằng chứng:** Timeline, health checks và smoke test.

#### TC-NFR-11 — Giới hạn chi phí Cloud

- **Yêu cầu:** NFR11.
- **Tiền điều kiện:** Có cấu hình Cloud và bảng giá/công cụ tính chi phí áp dụng cho cùng kỳ.
- **Dữ liệu và bước thực hiện:** Tính tổng chi phí compute, storage, network, logging và các thành phần cần dùng trong một tháng.
- **Kết quả mong đợi:** Chi phí mục tiêu ≤ 45 USD/tháng; chỉ kết luận theo số đo/ước tính có nguồn và giả định rõ.
- **Bằng chứng:** Cost report và cấu hình tài nguyên.

### 2.13. Ước tính thời gian giao hàng – ETA

ETA được tính theo công thức/quy tắc dựa trên khoảng cách, tốc độ và thời hạn cam kết; không yêu cầu mô hình học máy.

#### TC-ETA-01 — Ước tính ETA hợp lệ

- **Yêu cầu:** FR-ETA-01, FR-ETA-02.
- **Tiền điều kiện:** Có GPS hợp lệ, tọa độ giao hàng, tốc độ trung bình dương và thời điểm hiện tại xác định.
- **Dữ liệu và bước thực hiện:** Tính khoảng cách, áp dụng hệ số điều chỉnh và ETA theo công thức đã thiết kế.
- **Kết quả mong đợi:** Thời gian còn lại không âm; thời điểm ETA bằng now cộng thời gian dự kiến trong sai số làm tròn quy định.
- **Bằng chứng:** Giá trị trung gian, kết quả ETA.

#### TC-ETA-02 — Thiếu GPS hoặc tốc độ không hợp lệ

- **Yêu cầu:** FR-ETA-02, FR-ETA-03, FR-ETA-05.
- **Tiền điều kiện:** Có trường hợp không có GPS, tốc độ bằng 0 hoặc GPS stale.
- **Dữ liệu và bước thực hiện:** Yêu cầu tính ETA riêng từng trường hợp.
- **Kết quả mong đợi:** Không chia cho 0, không sinh NaN/Infinity; dùng giá trị dự phòng hợp lệ hoặc trả trạng thái không đủ dữ liệu theo thiết kế.
- **Bằng chứng:** Kết quả thuật toán và log đầu vào.

#### TC-ETA-03 — Cảnh báo nguy cơ giao trễ

- **Yêu cầu:** FR-ETA-04.
- **Tiền điều kiện:** Có promisedDeliveryAt và ETA nằm hai phía deadline.
- **Dữ liệu và bước thực hiện:** Tính ETA trước và sau thời hạn cam kết, so sánh kết quả.
- **Kết quả mong đợi:** lateRisk chỉ bật khi ETA vượt deadline đối với vận đơn chưa kết thúc; không tạo status mới LATE_RISK.
- **Bằng chứng:** ETA, promisedDeliveryAt và lateRisk.

#### TC-ETA-04 — Kết quả khi vận đơn hoàn tất

- **Yêu cầu:** FR-ETA-03.
- **Tiền điều kiện:** S1 đã DELIVERED hoặc FAILED_DELIVERY.
- **Dữ liệu và bước thực hiện:** Yêu cầu tính hoặc đọc lại ETA.
- **Kết quả mong đợi:** Không tiếp tục phát cảnh báo nguy cơ trễ mới cho vận đơn kết thúc; dữ liệu lịch sử giao hàng không bị thay đổi.
- **Bằng chứng:** Trạng thái, ETA và dữ liệu lịch sử.

##### Đối chiếu kiểm thử Backend ETA và đánh giá trễ

| Kiểm thử hiện có | Acceptance Criteria và Test Case | Phạm vi bằng chứng |
|---|---|---|
| [Công thức và làm tròn thời gian](../../apps/core-api/test/eta-estimation.test.ts#L7) | `ETA-AC-09`, `TC-ETA-01` | Đồng hồ cố định, khoảng cách và tốc độ đầu vào xác định. |
| [Khoảng cách bằng 0 và biên tốc độ](../../apps/core-api/test/eta-estimation.test.ts#L13) | `ETA-AC-07`, `ETA-AC-09`, `TC-ETA-01` | Chấp nhận 5 và 120 km/h. Khoảng cách bằng 0 cho thời gian bằng 0. Phần chọn mẫu GPS thuộc GPS Processing. |
| [Tốc độ không dùng được](../../apps/core-api/test/eta-estimation.test.ts#L19) | `ETA-AC-08`, `TC-ETA-02` | Tốc độ thiếu hoặc không hợp lệ cho ETA `null`. |
| [Khoảng cách/thời điểm không dùng được](../../apps/core-api/test/eta-estimation.test.ts#L25) | `ETA-AC-06`, `ETA-AC-09`, `ETA-TC-DISTANCE-01` | Kiểm tra dữ liệu số và thời điểm của hàm thuần. |
| [Live ETA and warnings on authorized reads](../../apps/core-api/test/shipments.integration.ts#L324) | `ETA-AC-01/02/04/08/10`, `DE-AC-11/12/14/15/17`. Bằng chứng khoảng cách đến điểm giao cho `ETA-AC-05` và quyền đọc Shipment cho `ETA-AC-16`. | HTTP/PostGIS với GPS fixture đã commit. Bao phủ ETA và cờ trên GET danh sách/chi tiết, loại GPS không phù hợp, quyền truy cập, thứ tự/phân trang và giữ nguyên dữ liệu nghiệp vụ. |
| [Late-delivery unit tests](../../apps/core-api/test/late-delivery.test.ts#L1) | `ETA-AC-11/12/13`, `TC-ETA-03`, `TC-ETA-04` | Tái sử dụng sáu kiểm thử quy tắc deadline và trạng thái. |

Bằng chứng thực thi cục bộ nằm trong [Test Plan](Test-Plan.md#kết-quả-kiểm-thử-eta-và-đánh-giá-trễ). GPS ingestion thật, Tracking REST/SSE, hiển thị Frontend và Late Risk Notification thuộc các lượt tích hợp còn mở.

### 2.14. Luồng end-to-end

Thực hiện trên bộ dữ liệu nhất quán, với Core API, PostgreSQL, RabbitMQ, Redis, các Workers và giao diện được khởi chạy cùng nhau.

#### TC-E2E-01 — Hoàn tất một đơn hàng

- **Yêu cầu:** UC01–UC06, UC08; NFR12.
- **Tiền điều kiện:** Có C1, D1, P1; các dịch vụ cần thiết hoạt động và dữ liệu test sạch.
- **Dữ liệu và bước thực hiện:** C1 tạo vận đơn → P1 phân công D1 → D1 xác nhận PICKED_UP và IN_TRANSIT → Simulator gửi GPS → C1 theo dõi SSE → D1 DELIVERED → C1 tra cứu history.
- **Kết quả mong đợi:** State Machine đúng, GPS hiển thị đúng, history có đầy đủ mốc; event/notification được xử lý đúng các điều kiện đã thiết kế.
- **Bằng chứng:** Video UI, response API, event IDs và DB.

#### TC-E2E-02 — Giao thất bại và thông báo

- **Yêu cầu:** UC01–UC08.
- **Tiền điều kiện:** Có C1, P1, D1; notification mock và event pipeline hoạt động.
- **Dữ liệu và bước thực hiện:** Tạo và phân công → chuyển IN_TRANSIT → D1 FAILED_DELIVERY kèm lý do → xem lịch sử và thông báo.
- **Kết quả mong đợi:** Vận đơn FAILED_DELIVERY, lưu lý do; tài xế được giải phóng; nhận thông báo phù hợp và không thay đổi kết quả nghiệp vụ nếu provider lỗi.
- **Bằng chứng:** Response, history, DB, RabbitMQ và Mock Provider.

## 3. Ma trận bao phủ kiểm thử

| Phạm vi | Nhóm Test Case | Kiểu kiểm thử |
|---|---|---|
| UC01 – Create Shipment | `TC-UC01-*` | API, Authorization, Transaction, Idempotency |
| UC02 – Assign Driver | `TC-UC02-*` | API, State Rules, Concurrency, Geospatial |
| UC03 – Update Status | `TC-UC03-*` | API, State Machine, Database |
| UC04 – Submit Location | `TC-UC04-*` | API, Broker, Worker, PostgreSQL, Redis, Recovery |
| UC05 – Live Tracking | `TC-UC05-*` | Snapshot, SSE, Frontend, Access Control |
| UC06 – Delivery History | `TC-UC06-*` | API, History, Data Integrity |
| UC07 – Failed/Late Delivery | `TC-UC07-*` | Business Rules, Time Boundary |
| UC08 – Notifications | `TC-UC08-*` | Event, Mock Provider, Retry, DLQ |
| Tính nhất quán liên dịch vụ | `TC-INT-*` | Integration, Outbox, Messaging |
| Bảo mật và phân quyền | `TC-SEC-*` | Security, Negative Tests |
| Chịu lỗi và phục hồi | `TC-FT-*` | Failure Injection, Recovery |
| NFR01–NFR11 | `TC-NFR-*` | Performance, Reliability, Cost |
| ETA Estimation | `TC-ETA-*` | Calculation, Boundary, Fallback |
| Luồng nghiệp vụ xuyên suốt | `TC-E2E-*` | End-to-End |
