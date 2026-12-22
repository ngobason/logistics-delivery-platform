# Identity & Access – Functional Requirements

## 1. Mục đích và phạm vi

**Bổ sung được duyệt — tự quản lý tài khoản:** phạm vi này cho phép đọc/sửa hồ sơ của chính mình và đổi mật khẩu qua ba operation tại `/api/v1/users/me` và `/api/v1/users/me/password`, theo mục 8 bên dưới. Đây là ngoại lệ cụ thể đối với giới hạn quản lý tài khoản trong các phần cơ sở; không mở rộng sang quản trị tài khoản khác, đổi email/vai trò, đăng ký hoặc quản lý vòng đời token. Luồng đăng nhập đã có trong mã nguồn được giữ nguyên.

Identity & Access cung cấp xác thực JWT Bearer, phân quyền theo vai trò và kiểm soát quyền truy cập theo đối tượng cho các API của Logistics & Delivery Platform. Phạm vi áp dụng xuyên suốt UC01–UC08; đặc biệt bảo vệ vận đơn, thông tin người nhận, lịch sử và vị trí tài xế. Các yêu cầu được truy vết tới `FR-COM-01`–`FR-COM-05`, `FR-COM-10`, `NFR21`–`NFR24`, các quy tắc quyền của từng UC và `BREQ-12`–`BREQ-14`.

Hệ thống sử dụng JWT để **xác minh danh tính khi gọi API**, không cung cấp API đăng ký, đăng nhập, cấp mới, làm mới hay thu hồi JWT trong hợp đồng hiện tại. Trường `password_hash` của bảng `users` không phải bằng chứng đã có hệ thống đăng nhập. Đặc tả này không thêm endpoint Identity hoặc sơ đồ quản lý phiên mới.

## 2. Actor, quyền và điều kiện tiên quyết

Bốn vai trò hợp lệ trong cơ sở dữ liệu là `CUSTOMER`, `DRIVER`, `DISPATCHER`, `ADMIN`. Mọi API nghiệp vụ được bảo vệ đều yêu cầu danh tính hợp lệ; với tài nguyên theo vận đơn còn cần quyền trên **đúng vận đơn đó**.

| Hành động/API | CUSTOMER | DRIVER | DISPATCHER | ADMIN |
|---|---|---|---|---|
| `POST /api/v1/shipments` | Tạo cho chính mình | Không | Tạo cho Customer hợp lệ được chỉ định | Không |
| `GET /api/v1/shipments` | Chỉ đơn của mình | Chỉ đơn được gán cho hồ sơ tài xế | Tất cả | Tất cả |
| `GET /api/v1/shipments/{id}` | Đơn của mình | Đơn được phân công | Tất cả | Tất cả |
| `GET /api/v1/shipments/{id}/history` | Đơn của mình | Đơn được phân công | Tất cả | Tất cả |
| `PATCH /api/v1/shipments/{id}/assignment` | Không | Không | Có | Không |
| `PATCH /api/v1/shipments/{id}/status` | Không | Đơn được phân công | Không | Có |
| `POST /api/v1/drivers/me/locations` | Không | Định danh driver suy từ tài khoản; nếu gắn vận đơn thì phải được phân công | Không | Không |
| `GET /api/v1/shipments/{id}/tracking` và `/tracking/stream` | Đơn của mình | Đơn được phân công | Tất cả | Tất cả |
| `GET /api/v1/drivers/nearby` | Không | Không | Có | Có |
| `GET /api/v1/drivers/available` | Không | Không | Có | Có |
| `GET /api/v1/geocode/reverse` | Có | Không | Có | Không |

`/health` và `/health/db` là các route sức khỏe được triển khai riêng, không phải API nghiệp vụ cần JWT theo thiết kế route và API hiện hành. Phạm vi quản trị hệ thống không đồng nghĩa quyền tự động tạo vận đơn hoặc phân công tài xế; mỗi API có quy tắc riêng.

## 3. Đầu vào, đầu ra và dữ liệu quyền

| Dữ liệu | Kiểu / nguồn | Điều kiện |
|---|---|---|
| `Authorization` | HTTP header | `Bearer <JWT>` cho API được bảo vệ; không sử dụng token qua URL query |
| JWT `sub` | UUID người dùng | Có giá trị, đúng định dạng UUID; được xác minh bằng `HS256` với `JWT_SECRET` |
| JWT `exp` | NumericDate, nếu có | Token quá hạn bị thư viện xác minh JWT từ chối; không tự suy diễn bắt buộc có `exp` trên mọi HTTP request từ source hiện tại |
| `users.id`, `users.role`, `users.is_active` | PostgreSQL | Xác định người dùng tồn tại, đang hoạt động và vai trò thực tế; không tin `role` do client/JWT payload tự khai |
| `drivers.user_id`, `drivers.id` | PostgreSQL | Liên kết JWT của Driver với hồ sơ tài xế |
| `shipments.customer_id`, `shipments.driver_id` | PostgreSQL | Xác lập chủ sở hữu và tài xế được phân công cho vận đơn |
| `shipmentId` | Path parameter | UUID hợp lệ; kiểm tra tồn tại và quan hệ đối tượng |
| `customerId` khi tạo vận đơn | Request body | Chỉ Dispatcher cung cấp; Customer tạo theo `sub` |
| `shipmentId` trong điểm GPS | Request body, tùy chọn | Nếu được gửi, vận đơn phải gắn đúng driver đang xác thực; không chấp nhận `driverId` do client tự chọn |
| Kết quả thất bại | JSON `{code, message}` | Không trả thông tin vận đơn/vị trí/người nhận khi thiếu quyền |

Các thao tác ghi thành công tiếp tục tuân thủ quy tắc idempotency, transaction và State Machine của từng feature. Bị từ chối quyền không được tạo bản ghi vận đơn, GPS hoặc sự kiện nghiệp vụ trái phép.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu kiểm thử được | Truy vết |
|---|---|---|
| `IA-REQ-01` | Mọi API nghiệp vụ được bảo vệ phải yêu cầu `Authorization: Bearer <token>` hợp lệ trước khi cung cấp dữ liệu hoặc thực thi thao tác. | `FR-COM-01`, `NFR21` |
| `IA-REQ-02` | Backend phải xác minh chữ ký JWT với `HS256`, kiểm tra `sub` là UUID và từ chối token có chữ ký, thuật toán hoặc thời hạn không hợp lệ. | `FR-COM-01`, `FR-COM-05`, `NFR21` |
| `IA-REQ-03` | Hệ thống phải truy vấn `users` theo `sub`, từ chối người dùng vắng mặt/ngừng hoạt động và chỉ lấy quyền từ `users.role`, không lấy từ claim `role` phía client. | `FR-COM-02`, `FR-COM-05`, `NFR21` |
| `IA-REQ-04` | Tạo vận đơn chỉ cho CUSTOMER tự tạo hoặc DISPATCHER tạo cho Customer đang hoạt động; ngăn Customer chỉ định `customerId` khác. | `FR-UC01-01`, `FR-UC01-02`, `FR-COM-03` |
| `IA-REQ-05` | API danh sách thực thi quyền trên cả tổng số và dữ liệu trang. Customer chỉ thấy đơn của mình. Driver chỉ thấy đơn gán cho hồ sơ của mình và nhận `403` nếu thiếu hồ sơ. Dispatcher/Admin có phạm vi toàn hệ thống. | `FR-COM-02`, `FR-COM-03`, `FR-COM-04`, `NFR22` |
| `IA-REQ-06` | Các API chi tiết, lịch sử và tracking phải thực thi quyền theo vận đơn: chủ Customer, Driver được gán, Dispatcher hoặc Admin. | `FR-UC05-01`, `FR-UC06-01`, `FR-COM-03`, `NFR22` |
| `IA-REQ-07` | Chỉ DISPATCHER được phân công tài xế; quyền thao tác phải được kiểm tra tại backend trước khi thay đổi dữ liệu. | `FR-UC02-05`, `FR-COM-02` |
| `IA-REQ-08` | Chỉ Driver được gán hoặc ADMIN được cập nhật trạng thái; quyền này không được bỏ qua kiểm soát phiên bản, trạng thái và idempotency. | `FR-UC03-01`, `BR07`, `NFR22` |
| `IA-REQ-09` | Chỉ Driver được gửi GPS; `driverId` được suy từ `drivers.user_id`, và GPS gắn vận đơn chỉ hợp lệ khi vận đơn được phân công cho driver đó. | `FR-UC04-01`, `FR-COM-04`, `NFR22` |
| `IA-REQ-10` | Truy vấn tài xế gần vị trí chỉ cho DISPATCHER hoặc ADMIN, sau khi xác thực tài khoản hoạt động. | `FR-COM-02`, `NFR22` |
| `IA-REQ-11` | Luồng SSE phải xác thực và kiểm tra quyền trước khi phát dữ liệu; chấm dứt/không tiếp tục phát khi quyền hoặc thời hạn truy cập không còn hợp lệ và yêu cầu xác thực lại khi kết nối mới. | `FR-UC05-01`, `FR-COM-05`, `NFR21`, `NFR22` |
| `IA-REQ-12` | API phải trả lỗi xác thực/phân quyền theo hợp đồng (`401`, `403`; `400`/`404` cho đầu vào/tài nguyên tương ứng), không lộ dữ liệu nhạy cảm hoặc phát sinh thay đổi trái quyền. | `FR-COM-05`, `FR-COM-10`, `NFR22` |
| `IA-REQ-13` | `JWT_SECRET`, mật khẩu và dữ liệu truy cập hạ tầng không được đưa vào source, response, log hoặc Git; cấu hình qua môi trường và kết nối công khai qua kênh bảo mật. | `NFR23`, `NFR24` |
| `IA-REQ-14` | Frontend phải gửi JWT qua Authorization header cho REST và SSE streaming; việc nhập token thử nghiệm không tạo ra quyền hoặc cơ chế cấp token mới. | `FR-COM-01`, `FR-UC05-01`, `NFR21` |
| `IA-REQ-15` | Backend xác định role từ DB: available drivers chỉ cho DISPATCHER/ADMIN. Reverse geocoding chỉ cho CUSTOMER/DISPATCHER. Cả hai yêu cầu tài khoản active. | `FR-UC01-07`, `FR-UC02-07`, `FR-COM-02`, `FR-COM-05` |

## 5. Quy tắc nghiệp vụ và bất biến

1. JWT chỉ chứng minh danh tính đã được xác minh; `users.role` và quan hệ tới vận đơn trong DB quyết định quyền thực tế.
2. `CUSTOMER` không thể lấy dữ liệu của Customer khác qua danh sách, truy vấn ID, lịch sử hoặc tracking.
3. `DRIVER` phải được đối chiếu với `drivers.user_id` và `shipments.driver_id`; không tin `driverId` từ client.
4. `ADMIN` chỉ có các quyền được từng endpoint quy định; không tự suy ra quyền tạo vận đơn/phân công.
5. Kiểm tra quyền thực thi ở backend, không chỉ ẩn nút frontend.
6. Không dùng `trackingCode` như bằng chứng được phép xem dữ liệu riêng tư; không thêm API tra cứu công khai không có trong contract.
7. Không tạo login, refresh token, password reset, user management hoặc ACL mới nếu chưa có đặc tả/contract được duyệt.
8. Không gửi nội dung bảo mật qua query-string của SSE; kết nối lại vẫn phải gửi Authorization hợp lệ.

## 6. Luồng chính và ngoại lệ

**Luồng cơ bản:** HTTP request có Bearer token → xác minh JWT → truy vấn `users` đang hoạt động → xác định quyền hành động và quyền trên đối tượng → xử lý route → trả dữ liệu hoặc commit nghiệp vụ theo feature tương ứng.

| Tình huống | Phản hồi / xử lý | Tác động nghiệp vụ |
|---|---|---|
| Thiếu/sai Bearer, token sai chữ ký/thuật toán, hết hạn, `sub` không phải UUID | `401 UNAUTHORIZED` | Không thay đổi |
| Người dùng không tồn tại hoặc `is_active = FALSE` | `401 UNAUTHORIZED` | Không thay đổi |
| Vai trò không được phép hoặc tài nguyên không thuộc phạm vi truy cập | `403 FORBIDDEN` | Không thay đổi, không trả dữ liệu riêng tư |
| Định dạng `shipmentId` không hợp lệ | `400 INVALID_REQUEST` theo route | Không thay đổi |
| Vận đơn không tồn tại | `404 NOT_FOUND` theo route | Không thay đổi |
| Thiếu `JWT_SECRET` | `500 SERVER_CONFIG_ERROR` theo source | Không thực hiện nghiệp vụ |
| Dependency tracking không sẵn sàng | Mã lỗi phụ thuộc route và cơ chế xử lý; không xem là lỗi xác thực | Không tự nới quyền để fallback |
| SSE token hết hạn hoặc quyền bị thu hồi | Kết thúc stream; kết nối mới phải xác thực lại | Không tiếp tục phát vị trí trái quyền |

## 7. Acceptance Criteria

| Mã | Given | When | Then | Requirement | Test ID |
|---|---|---|---|---|---|
| `IA-AC-01` | API nghiệp vụ được bảo vệ | Gửi không có Bearer header | Trả `401`, không có dữ liệu riêng tư | `IA-REQ-01` | `TC-SEC-01` |
| `IA-AC-02` | Token sai chữ ký, HS384, hết hạn hoặc `sub` sai định dạng | Gọi API bảo vệ | Trả `401`, không nhận claims đó làm danh tính | `IA-REQ-02` | `TC-SEC-01` |
| `IA-AC-03` | User trong DB ngừng hoạt động hoặc không tồn tại | Gọi API bằng JWT đã ký đúng | Trả `401` và không truy cập dữ liệu | `IA-REQ-03` | `TC-SEC-01` |
| `IA-AC-04` | JWT mang claim `role=ADMIN` nhưng DB ghi CUSTOMER không có quyền | Gọi route đặc quyền | Vẫn bị từ chối theo vai trò trong DB | `IA-REQ-03` | `TC-SEC-02` |
| `IA-AC-05` | Customer C1 và Dispatcher P1 đang hoạt động | Tạo đơn theo dữ liệu đúng cho từng vai trò | C1 tạo đơn của C1; P1 tạo được đơn cho Customer hợp lệ được chỉ định | `IA-REQ-04` | `TC-UC01-01`, `TC-UC01-02` |
| `IA-AC-06` | Customer C1 hoặc Driver D1 | C1 gửi `customerId=C2`, hoặc D1 gọi API tạo đơn | C1 nhận `400`; D1 nhận `403`; không tạo đơn | `IA-REQ-04` | `TC-UC01-04`, `TC-UC01-07` |
| `IA-AC-07` | Có nhiều Customer, Driver có/không có đơn và Driver thiếu hồ sơ | Gọi list bằng từng vai trò với filter và pagination | Không lộ đơn hay tổng số ngoài quyền. Driver có hồ sơ nhưng không có đơn nhận trang rỗng. Thiếu hồ sơ nhận `403` | `IA-REQ-05` | `TC-UC01-10` |
| `IA-AC-08` | Vận đơn S1 thuộc C1; C2 không sở hữu | C2 gọi detail/history/tracking S1 | Trả `403`, không lộ dữ liệu người nhận hoặc vị trí | `IA-REQ-06` | `TC-SEC-02`, `TC-UC06-04` |
| `IA-AC-09` | Vận đơn S1 gán Driver D1; D2 khác D1 | D1 và D2 đọc detail/history/tracking S1 | D1 được đọc theo contract, D2 nhận `403` | `IA-REQ-06` | `TC-SEC-03` |
| `IA-AC-10` | Có đơn CREATED, driver AVAILABLE | DISPATCHER và ADMIN cùng thử PATCH assignment bằng yêu cầu hợp lệ | Dispatcher được thực thi theo quy tắc UC02; Admin bị `403` | `IA-REQ-07` | `TC-UC02-01`, `TC-UC02-05` |
| `IA-AC-11` | Vận đơn được gán Driver D1, D2 khác D1 | D2, Dispatcher và D1/ADMIN thử PATCH status | D2 và Dispatcher bị `403`; D1/ADMIN chỉ thành công khi trạng thái/version/idempotency hợp lệ | `IA-REQ-08` | `TC-UC03-03`, `TC-SEC-03` |
| `IA-AC-12` | D1 có user, hồ sơ driver hợp lệ | D1 gửi GPS; CUSTOMER gửi GPS; D1 cố gửi `driverId` tự chọn | GPS D1 hợp lệ được tiếp nhận; Customer bị `403`; payload có `driverId` bị `400` | `IA-REQ-09` | `TC-UC04-01`, `TC-UC04-05` |
| `IA-AC-13` | S1 gán D1; D2 không được phân công | D2 gửi GPS có `shipmentId=S1` | `403`, không publish sự kiện GPS trái quyền | `IA-REQ-09` | `TC-UC04-05`, `TC-SEC-03` |
| `IA-AC-14` | Có vị trí tài xế và 4 vai trò đang hoạt động | Gọi `GET /drivers/nearby` | Chỉ Dispatcher và Admin có quyền, Customer/Driver nhận `403` | `IA-REQ-10` | `TC-SEC-02` |
| `IA-AC-15` | SSE hợp lệ đang mở | JWT hết hạn, user bị vô hiệu hóa hoặc mất quyền với đơn | Stream ngừng phát dữ liệu trái quyền; kết nối lại phải xác thực, không dùng token qua URL | `IA-REQ-11` | `TC-SEC-04` |
| `IA-AC-16` | API nhận request không được cấp quyền hoặc UUID/ID không hợp lệ | Gửi request tương ứng | Trả mã lỗi theo route; không lộ `recipientPhone`, GPS hoặc payload nội bộ | `IA-REQ-12` | `TC-SEC-01`, `TC-SEC-02` |
| `IA-AC-17` | Có secret giả lập và request gây lỗi | Đối chiếu response, log, source và env mẫu | Không có JWT nguyên văn, `JWT_SECRET` hoặc thông tin kết nối nhạy cảm bị lộ | `IA-REQ-13` | `TC-SEC-05` |
| `IA-AC-18` | Frontend có JWT thử nghiệm hợp lệ | Gọi REST và mở SSE | Cả hai request dùng Bearer header; không đính token vào query string | `IA-REQ-14` | `TC-SEC-04` |
| `IA-AC-19` | Có vận đơn/tracking dữ liệu ban đầu và request trái quyền | Thử POST/PATCH/GPS trái vai trò/quan hệ | Không thay đổi dữ liệu nghiệp vụ, không phát sự kiện trái phép | `IA-REQ-12` | `TC-SEC-03`, `TC-UC04-05` |
| `IA-AC-20` | Có đủ bốn role, tài khoản inactive và token chứa role khác DB | Gọi available drivers và reverse geocoding | Dùng role trong DB. Thiếu danh tính hợp lệ nhận `401`, role bị chặn nhận `403` | `IA-REQ-15` | `TC-UC02-09`, `TC-UC01-11` |

Các Test ID là kịch bản trong `docs/testing/Test-Cases.md`. Sự tồn tại của test case không đồng nghĩa test tự động đã được viết hoặc chạy thành công.

## 8. Tự quản lý tài khoản — yêu cầu bổ sung

Nguồn: yêu cầu người dùng đã duyệt mục Tài khoản của tôi, sửa họ tên/số điện thoại và đổi mật khẩu bằng mật khẩu hiện tại; liên quan `FR-COM-02`, `FR-COM-05`, `NFR21`–`NFR24`. Không bổ sung yêu cầu quản trị người dùng vào các Use Case vận đơn.

| Mã | Yêu cầu |
|---|---|
| `IA-REQ-16` | Cả bốn vai trò đang hoạt động được đọc hồ sơ của chính JWT subject; trả đúng id, fullName, email, phone, role; không trả hash. |
| `IA-REQ-17` | Chỉ sửa fullName (trim, 1–150 ký tự Unicode) và phone (trim, tối đa 20, rỗng/null xóa số); PATCH thiếu trường không thay trường đó. Từ chối trường thừa, NUL và surrogate không hợp lệ. |
| `IA-REQ-18` | Đổi mật khẩu phải xác minh mật khẩu hiện tại và dùng chính sách/hàm băm hiện có cho mật khẩu mới 12–128 ký tự; giữ nguyên khoảng trắng. Sai mật khẩu hiện tại trả 400; không kết thúc phiên hợp lệ. Không ghi đè nếu hash thay đổi đồng thời. |
| `IA-REQ-19` | Giới hạn đổi mật khẩu theo tài khoản/IP và số tác vụ băm đồng thời; lỗi DB/Redis/native phải đóng quyền xử lý và không lộ thông tin nhạy cảm. Response không cache; không thêm cơ chế thu hồi/cấp token. |
| `IA-REQ-20` | UI truy cập từ avatar hoặc menu tài khoản, email/vai trò chỉ xem, báo lỗi tại trường, chống gửi lặp, cập nhật tên topbar sau lưu mà không hủy phiên. Mật khẩu không lưu bền vững, không tự retry kết quả mạng chưa xác nhận. |

| AC | Given | When | Then |
|---|---|---|---|
| `IA-AC-21` | Có hai tài khoản và một phiên hợp lệ | Đọc/sửa me bằng từng vai trò, kể cả JWT có claim role khác DB | Chỉ thấy/sửa chính subject; role và email giữ nguyên; tài khoản kia không đổi. |
| `IA-AC-22` | Có hồ sơ | Gửi PATCH partial, phone rỗng/null hoặc fullName không hợp lệ/trường thừa | Partial giữ trường bỏ qua; phone rỗng được xóa; dữ liệu không hợp lệ nhận 400 và không ghi. |
| `IA-AC-23` | Tài khoản có mật khẩu đã cấp | Đổi bằng mật khẩu hiện tại chính xác, có khoảng trắng | Trả 204; đăng nhập mật khẩu cũ thất bại, mật khẩu mới thành công; token đang dùng vẫn theo hạn cũ. |
| `IA-AC-24` | Có phiên hợp lệ | Sai mật khẩu hiện tại hoặc hai yêu cầu đổi hash đồng thời | Sai mật khẩu trả 400, không ghi; chỉ một cập nhật dựa trên hash cũ thành công, yêu cầu còn lại trả 409. |
| `IA-AC-25` | Token thiếu/hết hạn, tài khoản inactive hoặc dependency lỗi/quá tải | Gọi API tài khoản | 401/403/429/503 đúng contract; không ghi; không trả/log credential; Retry-After có trên 429. |
| `IA-AC-26` | UI tài khoản đã tải | Sửa hồ sơ, gửi lặp, đổi mật khẩu, gặp 400/403/429/lỗi mạng hoặc rời trang | Tên topbar cập nhật không logout; email/role không chỉnh được; gửi một lần; lỗi có thể truy cập; xác nhận mật khẩu chỉ dùng phía UI; không gửi lại mật khẩu tự động. |

## D2.5b.4h.5 · F01

`IA-AC-27` (`FR-COM-01`, `FR-COM-05`, `NFR21`–`NFR24`). Khi tải lại trang trong phiên hợp lệ, trả role DB hiện tại và Bearer đến đúng hạn gốc 30 phút. Mở route được phép. Phiên hết hạn, vô hiệu hóa hoặc đã logout yêu cầu đăng nhập. Lỗi tạm thời cho phép thử lại. Bearer chỉ lưu trong bộ nhớ.
