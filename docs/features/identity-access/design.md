# Identity & Access – Technical Design

## Bổ sung được duyệt: tài khoản cá nhân (`IA-REQ-16`–`IA-REQ-20`)

- Core API đăng ký `createAccountRouter` từ `src/account.ts` trước JSON parser chung. Router giới hạn JSON 8 KiB và đặt `Cache-Control: no-store` trên mọi phản hồi. `GET/PATCH /api/v1/users/me` và `PATCH /api/v1/users/me/password` được định nghĩa tại OpenAPI. Phần bổ sung này là ngoại lệ cụ thể đối với giới hạn route Identity của thiết kế cơ sở; không thêm login/refresh/revocation hoặc quản trị người khác.
- Xác minh Bearer/HS256/UUID subject bằng thư viện hiện có; đọc `users` đang hoạt động và role DB. Cả bốn role được thao tác me, không nhận id/email/role trong body. Chỉ trả projection id/fullName/email/phone/role. Email và quyền chỉ xem.
- Dùng các cột `users.full_name`, `phone`, `password_hash`, `updated_at` sẵn có từ migration 001; không đổi schema/index/event. PATCH hồ sơ là một UPDATE có điều kiện subject, active và role hợp lệ, không có cửa sổ kiểm tra quyền rồi ghi vào tài khoản khác. Trường bỏ qua giữ nguyên; phone rỗng chuẩn hóa null. Không phát Outbox cho thao tác hồ sơ.
- Đổi mật khẩu đọc hash của chính subject, dùng `verifyPassword`/`hashPassword` hiện có; không trim mật khẩu. Verify/hash nằm ngoài transaction khóa hàng. UPDATE so sánh chính hash đã xác minh, đồng thời kiểm tra active/role. Không còn hàng phù hợp: recheck tài khoản để phân biệt 401/403 với 409 `ACCOUNT_CHANGED`; không ghi đè hash mới hơn. Không thêm expectedVersion hoặc Idempotency-Key cho tài khoản.
- Dùng Redis limiter hiện có với namespace riêng `auth:password:{admission}`, giới hạn 5 lần/tài khoản và 30 lần/IP mỗi 15 phút, tách khỏi login. Cùng quy tắc trusted proxy của login. Mỗi router có concurrency băm giới hạn bởi `LOGIN_HASH_CONCURRENCY`; DB dùng pool đăng nhập có deadline sẵn có. Shutdown đóng limiter tài khoản cùng các tài nguyên hiện tại.
- Lỗi: 400 `INVALID_REQUEST`/`CURRENT_PASSWORD_INVALID`, 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 409 `ACCOUNT_CHANGED`, 413 `PAYLOAD_TOO_LARGE`, 429 `RATE_LIMITED` kèm Retry-After, 500 `SERVER_CONFIG_ERROR`, 503 `ACCOUNT_UNAVAILABLE`. Không trả lỗi DB/native thô hoặc log password/hash/token. Sai mật khẩu hiện tại không dùng 401 để frontend giữ phiên hợp lệ.
- Password change không tự thu hồi JWT hiện tại hoặc phiên khác; giữ chính sách hết hạn hiện có, không thay nền tảng phiên. UI báo dùng mật khẩu mới ở lần đăng nhập sau. Mất phản hồi đổi mật khẩu không tự retry: người dùng cần kiểm tra khả năng đăng nhập, vì lệnh có thể đã commit.
- Frontend thêm hash route `/account`, mở bằng avatar hoặc link tài khoản cho bốn vai trò. Hai form riêng cho hồ sơ và mật khẩu; xác nhận mật khẩu chỉ ở trình duyệt. Chống gửi lặp, focus lỗi đầu, hỗ trợ lỗi 403/429/dependency. Abort request khi rời trang, không để phản hồi cũ cập nhật tài khoản khác. Cập nhật tên bằng state user của Workspace; không thay object Session hoặc AbortController nên không tự hết phiên sau lưu. Không lưu mật khẩu/token vào storage.
- Kiểm chứng: `test/account.test.ts` cho xác thực, strict schema, CAS, rate/concurrency và lỗi an toàn; `test/account.integration.ts` trên DB dùng một lần cho quyền bốn role, lưu DB, đăng nhập cũ/mới và tranh chấp hash; frontend `AccountPage.test.tsx` và test App cho cập nhật topbar mà không logout. Không gán kết quả hoàn thành trong spec.

## 1. Ranh giới và trách nhiệm thành phần

Identity & Access là cơ chế xuyên suốt Core API, không phải microservice hoặc API cấp token riêng. HTTP route chịu trách nhiệm kiểm tra Bearer, xác minh JWT, lấy user đang hoạt động và áp dụng quyền ở từng nghiệp vụ. GPS/Tracking sử dụng helper xác thực `tracking-auth.ts`; các route nghiệp vụ Core thực hiện kiểm tra xác thực tại từng route theo hợp đồng tương ứng.

| Thành phần | Trách nhiệm | Code / contract |
|---|---|---|
| Xác minh JWT ở Core route | Bearer + `jwt.verify` (`HS256`), kiểm tra `sub`, đọc role/is_active từ DB | `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts`, `shipments-list.ts`, `shipments-read.ts`, `shipments-history.ts` |
| Helper Identity cho GPS/Tracking | `authenticate(req)`, `authorizedShipment(actor, id)`, lỗi chuẩn `ApiError` | `apps/core-api/src/tracking-auth.ts` |
| API GPS | Driver role, ánh xạ `users.id` tới `drivers.id`, quyền gắn shipment | `apps/core-api/src/gps-routes.ts` |
| Tracking/nearby | Quyền theo shipment cho snapshot/SSE, thời hạn/recheck SSE, hạn chế truy vấn vị trí tài xế | `apps/core-api/src/tracking-routes.ts` |
| Lưu trữ danh tính và quan hệ | `users`, `drivers`, `shipments` | `database/migrations/001_initial_schema.sql`, `docs/database/schema.dbml` |
| Frontend demo | JWT thử nghiệm qua Bearer header, SSE sử dụng `fetch` stream | `apps/frontend/src/App.tsx`, `tracking-stream.ts`, `TrackingMap.tsx` |
| Hợp đồng tài liệu | Security scheme, quyền route, mã lỗi | `docs/api/API-Documentation.md`, `docs/api/openapi.yaml`, `docs/requirements/FRD-Logistics-Delivery-Platform.md` |

Không thiết kế API `login`, `register`, `refresh`, `logout` hay dịch vụ Identity riêng khi chúng chưa nằm trong contract đã chốt.

## 2. Hợp đồng xác thực và phân quyền

### 2.1. Luồng xác minh JWT

1. Lấy `Authorization` từ request, kiểm tra cú pháp `Bearer <token>`; không chấp nhận token ở query string.
2. Đọc `JWT_SECRET` từ cấu hình môi trường. Nếu thiếu, trả `500 SERVER_CONFIG_ERROR` theo code hiện tại.
3. Thực hiện `jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] })` và kiểm tra `sub` là UUID.
4. Truy vấn `SELECT role FROM users WHERE id = $1 AND is_active = TRUE` với `sub` đã xác minh.
5. Nếu user không tồn tại/không hoạt động trả `401`; dùng vai trò từ kết quả DB để kiểm tra quyền route.
6. Với tài nguyên riêng, đọc `shipments.customer_id` và `drivers.user_id` liên quan tới `shipments.driver_id`; từ chối `403` nếu không đúng phạm vi.
7. Chỉ sau khi đạt yêu cầu quyền mới thực hiện xử lý dữ liệu và/hoặc ghi nghiệp vụ.

**Giới hạn thiết kế:** Các route Core chưa có middleware xác thực dùng chung; khi tối ưu để tránh lặp logic phải giữ nguyên thứ tự kiểm tra/mã lỗi theo route và xin quyết định nếu việc refactor thay đổi interface hoặc hành vi. Không giả định JWT `role` là nguồn sự thật. `jwt.verify` từ chối token hết hạn *nếu token có `exp`*; source không yêu cầu mọi JWT phải chứa `exp` ở tầng HTTP thông thường.

### 2.2. Ma trận HTTP operation

| API | Quyền | Điều kiện thêm |
|---|---|---|
| `POST /api/v1/shipments` | CUSTOMER, DISPATCHER | CUSTOMER lấy `customerId=sub`; DISPATCHER truyền `customerId` của CUSTOMER active |
| `GET /api/v1/shipments` | CUSTOMER, DRIVER có hồ sơ, DISPATCHER, ADMIN | CUSTOMER lọc theo chủ sở hữu. DRIVER lọc theo ID hồ sơ gắn với `sub`, thiếu hồ sơ nhận `403`. Role từ DB |
| `GET /api/v1/shipments/:shipmentId` | CUSTOMER, DRIVER, DISPATCHER, ADMIN | CUSTOMER là chủ; DRIVER gắn qua `drivers.user_id` |
| `GET /api/v1/shipments/:shipmentId/history` | Như GET chi tiết | Chỉ lấy sự kiện sau khi xác nhận quyền |
| `PATCH /api/v1/shipments/:shipmentId/assignment` | DISPATCHER | Giữ kiểm tra `Idempotency-Key`, `expectedVersion`, driver availability |
| `PATCH /api/v1/shipments/:shipmentId/status` | DRIVER, ADMIN | DRIVER phải là tài xế đang gán; giữ State Machine/version/idempotency |
| `POST /api/v1/drivers/me/locations` | DRIVER | Phải có hồ sơ driver; GPS có `shipmentId` thì đúng driver được gán |
| `GET /api/v1/shipments/:shipmentId/tracking` | CUSTOMER, DRIVER, DISPATCHER, ADMIN | Như GET chi tiết; bảo vệ tọa độ |
| `GET /api/v1/shipments/:shipmentId/tracking/stream` | Như Tracking snapshot | Check ban đầu, recheck định kỳ, ngừng sau giới hạn thời gian |
| `GET /api/v1/drivers/nearby` | DISPATCHER, ADMIN | Tìm kiếm vị trí chỉ khi đã xác thực và xác nhận vai trò |
| `GET /api/v1/drivers/available` | DISPATCHER, ADMIN | Xác minh HS256/UUID subject và kiểm tra tài khoản active. Không lấy role từ claim |
| `GET /api/v1/geocode/reverse` | CUSTOMER, DISPATCHER | `geocoding-auth.ts` xác minh HS256/UUID subject rồi đọc tài khoản active và role bằng pool riêng |

Đối chiếu ma trận với [OpenAPI](../../api/openapi.yaml). Pool xác thực và giới hạn runtime của Geocoding được mô tả tại [System Architecture](../../architecture/System-Architecture.md).

Các health routes `/health`, `/health/db` không dùng `authenticate` trong các snapshot, nhưng phải không tiết lộ secret trong response.

### 2.3. Lỗi API

| Trường hợp | HTTP, code | Ghi chú |
|---|---|---|
| Thiếu Bearer hoặc token không hợp lệ | `401 UNAUTHORIZED` | Không trả dữ liệu riêng tư |
| Tài khoản không hoạt động/không tồn tại | `401 UNAUTHORIZED` | Role được kiểm tra qua DB |
| Không đủ quyền role / chủ sở hữu / tài xế | `403 FORBIDDEN` | Trả trước khi đọc thông tin nhạy cảm/ghi dữ liệu trái quyền |
| `shipmentId` sai UUID | `400 INVALID_REQUEST` | Theo route hiện hành |
| Vận đơn không tồn tại | `404 NOT_FOUND` | Sau khi xác thực theo route |
| JWT secret cấu hình thiếu | `500 SERVER_CONFIG_ERROR` | Không rò secret trong response |
| Kết nối DB bị lỗi | `503 DATABASE_UNAVAILABLE` hoặc `500 INTERNAL_ERROR` tùy route; GPS/Tracking có `503 SERVICE_UNAVAILABLE` | Không chuyển thành quyền truy cập mặc định |

Hợp đồng lỗi chung dùng JSON `{ "code": "...", "message": "..." }`. Các route có thể kiểm tra validation/idempotency trước xác thực; không tự thay đổi thứ tự check nếu chưa xét tương thích API.

## 3. Thiết kế dữ liệu và tính nhất quán

| Bảng / trường | Vai trò |
|---|---|
| `users(id, role, is_active)` | Danh tính đã xác thực và vai trò DB; CHECK role gồm CUSTOMER, DRIVER, DISPATCHER, ADMIN |
| `users.password_hash` | Cột dữ liệu có sẵn, không hàm ý đã có cơ chế đăng nhập/cấp JWT |
| `drivers(id, user_id)` | Gắn driver profile với user JWT; `user_id` duy nhất |
| `shipments(customer_id, driver_id)` | Xác định phạm vi Customer và Driver được giao; FK tới users/drivers |
| `shipment_events` | Ghi thay đổi nghiệp vụ sau khi đã vượt kiểm tra quyền trong transaction của feature |
| `driver_location_history` | Dữ liệu tọa độ cần bảo vệ thông qua GPS và Tracking API |

- Không có bảng Role/Permission, Refresh Token, Session hoặc ACL mới trong migration đã cung cấp.
- Việc thay đổi `users.role`, `is_active`, `shipments.customer_id` hoặc `shipments.driver_id` làm ảnh hưởng quyết định quyền ở request tiếp theo; SSE cần kiểm tra lại định kỳ theo thiết kế hiện có.
- Khi lệnh ghi bị từ chối, không được tạo `shipment_events`, `outbox_messages`, GPS event hoặc thay đổi version/trạng thái.
- Idempotency key, `expectedVersion`, transaction, state machine thuộc các feature nghiệp vụ tương ứng; kiểm tra quyền không thay thế các bất biến này.

## 4. Luồng xử lý

### 4.1. API chi tiết vận đơn

```mermaid
sequenceDiagram
    autonumber
    participant C as API Client
    participant R as Core API Route
    participant J as JWT Verifier
    participant DB as PostgreSQL
    C->>R: GET /api/v1/shipments/{id} + Bearer JWT
    R->>J: Verify HS256 + UUID sub
    alt Missing/invalid JWT
        J-->>R: Authentication failure
        R-->>C: 401 UNAUTHORIZED
    else Valid JWT
        R->>DB: SELECT role FROM users WHERE id=sub AND is_active
        alt Inactive/absent user
            R-->>C: 401 UNAUTHORIZED
        else Active user
            R->>DB: SELECT customer_id, assigned driver_user_id
            alt Not found
                R-->>C: 404 NOT_FOUND
            else Not authorized for object
                R-->>C: 403 FORBIDDEN
            else Authorized
                R->>DB: Read Shipment
                R-->>C: 200 Shipment
            end
        end
    end
```

### 4.2. GPS Driver và liên kết vận đơn

```mermaid
sequenceDiagram
    autonumber
    participant D as Driver Client
    participant API as GPS Ingestion API
    participant DB as PostgreSQL
    participant MQ as RabbitMQ
    D->>API: POST /drivers/me/locations + JWT
    API->>API: authenticate() + role DRIVER
    API->>DB: SELECT drivers.id WHERE user_id=JWT.sub
    API->>DB: Verify optional shipmentId assigned to driver
    alt Wrong role/profile/assignment
        API-->>D: 403 FORBIDDEN
    else Valid identity and GPS payload
        API->>MQ: Publish locations with server-derived driverId
        MQ-->>API: Publisher confirm
        API-->>D: 202 Accepted
    end
```

### 4.3. Quyền trên SSE

1. `tracking-routes.ts` gọi `authenticate` và `trackingSnapshot` (bên trong gọi `authorizedShipment`) trước khi mở stream SSE.
2. Stream phát `snapshot` qua HTTP SSE; cập nhật realtime đến từ RabbitMQ tracking subscriber, emit nội bộ theo `shipmentId` tới SSE route, không phát dữ liệu nếu không được phép.
3. Với snapshot ban đầu chưa kết thúc, code thiết lập polling mỗi 5 giây để xác thực lại và tải snapshot, đồng thời lập timeout kết nối tối đa `min(exp, now+15 phút)` theo `tracking-auth.ts`.
4. Nếu bị vô hiệu hóa/không còn quyền, `authenticate`/`trackingSnapshot` gây lỗi trong polling, stream được đóng. Khi JWT hết hạn, timeout cũng đóng kết nối. Kết nối mới phải gửi JWT Bearer hợp lệ.
5. Frontend dùng `fetch` có Authorization header để đọc `text/event-stream`; không chuyển JWT sang URL của native `EventSource`.

## 5. Ngoại lệ, bảo mật và khả năng phục hồi

| Trường hợp | Thiết kế xử lý | Bất biến | AC |
|---|---|---|---|
| JWT sai chữ ký/thuật toán/sub hoặc vắng mặt | Từ chối trước truy cập dữ liệu nghiệp vụ | Không lộ dữ liệu | `IA-AC-01`, `IA-AC-02` |
| DB user inactive | Không cấp role, trả 401 | Không tin claims role | `IA-AC-03`, `IA-AC-04` |
| Customer/Driver trái quan hệ đối tượng | Trả 403 ở backend | Không lộ thông tin người nhận/GPS | `IA-AC-08`, `IA-AC-09` |
| GPS giả `driverId` hoặc shipment ngoài phân công | Strict request validation/DB check | Không publish location trái quyền | `IA-AC-12`, `IA-AC-13` |
| SSE hết hạn hoặc thu hồi quyền | Timeout/recheck, đóng stream | Không tiếp tục phát sau khi phát hiện quyền mất hiệu lực | `IA-AC-15` |
| Error/dependency | Không in JWT hoặc secret nguyên văn | Không suy giảm phân quyền | `IA-AC-16`, `IA-AC-17` |
| Request ghi trái quyền | Từ chối trước ghi, rollback transaction phù hợp | Không thay đổi shipment/events/outbox/GPS | `IA-AC-19` |

Đối với endpoint ghi, cần kiểm chứng cả response lẫn tác động trong DB; chỉ ẩn UI không bảo đảm phân quyền.

## 6. Điểm triển khai và giới hạn thay đổi

| Nhiệm vụ | File liên quan | Giới hạn |
|---|---|---|
| JWT validation + active role | `shipments.ts`, `dispatch.ts`, `status.ts`, `shipments-read.ts`, `shipments-list.ts`, `shipments-history.ts` | Không tự refactor toàn bộ route khi chỉ sửa một task |
| Object authorization | `shipments-read.ts`, `shipments-history.ts`, `tracking-auth.ts` | Dựa vào `users`, `drivers`, `shipments`; không tạo ACL mới |
| GPS identity | `gps-routes.ts`, `tracking-auth.ts`, `gps-contract.ts` | Không cho client tự chọn driverId; không đổi GPS schema/event |
| SSE & nearby | `tracking-routes.ts`, `tracking-auth.ts` | Không đổi SSE payload, RBAC hoặc cách publish Redis |
| Frontend Bearer | `apps/frontend/src/App.tsx`, `TrackingMap.tsx`, `tracking-stream.ts` | Không đưa token vào URL, log hoặc cấu hình Git |
| Kiểm thử | `apps/core-api/test/gps.integration.ts` (kiểm thử tích hợp GPS), các test Core bảo mật (bổ sung nếu thiếu) | Không coi `npm test` mặc nhiên chạy integration; test phải dùng DB test cô lập |

**Ranh giới tích hợp GPS/Tracking:** Trước khi thực hiện task, kiểm tra module trên nhánh làm việc. Không tạo lại code GPS/Tracking, cherry-pick hoặc merge khi chưa được giao và chưa thống nhất hợp đồng tích hợp.

## 7. Thiết kế kiểm thử

| Acceptance Criteria | Cách kiểm chứng | Nguồn test |
|---|---|---|
| `IA-AC-01`–`IA-AC-04` | Thiếu token, sai chữ ký/algorithm/sub, inactive user, JWT giả role | `TC-SEC-01`, `TC-SEC-02`; `test/gps.integration.ts` một phần; Core auth integration cần rà soát/bổ sung |
| `IA-AC-05`, `IA-AC-06` | Tạo shipment Customer/Dispatcher/Driver; kiểm tra DB rollback | `TC-UC01-01`, `TC-UC01-02`, `TC-UC01-04`, `TC-UC01-07` |
| `IA-AC-07` | Lọc danh sách theo chủ sở hữu/driver | `TC-UC01-10` |
| `IA-AC-08` | Kiểm tra quyền của Customer trên detail/history/tracking | `TC-SEC-02`, `TC-UC06-04` |
| `IA-AC-09` | Kiểm tra quyền của Driver trên detail/history/tracking | `TC-SEC-03` |
| `IA-AC-20` | JWT, role DB và tài khoản active cho available drivers và reverse geocoding | `TC-UC02-09`, `TC-UC01-11` |
| `IA-AC-10`, `IA-AC-11` | Assignment/status khác role/driver, kiểm tra không đổi DB | `TC-UC02-05`, `TC-UC03-03`, `TC-SEC-03` |
| `IA-AC-12`, `IA-AC-13` | GPS Driver không giả mạo, strict payload và shipment assignment | `TC-UC04-05`, `test/gps.integration.ts` |
| `IA-AC-14` | Nearby role matrix | `test/gps.integration.ts`; cần bao phủ đủ 4 role |
| `IA-AC-15` | SSE JWT expiry/inactive, stream close, reconnect | `TC-SEC-04`, `test/gps.integration.ts` |
| `IA-AC-16`, `IA-AC-17`, `IA-AC-19` | Error shape, no data leak/log secrets, trạng thái DB bất biến | `TC-SEC-01`–`TC-SEC-05`; bổ sung kiểm thử Core nếu thiếu |
| `IA-AC-18` | Browser/network assertion với Authorization header của REST và SSE | Frontend GPS demo và browser tests; chỉ ghi PASS khi đã chạy thật |

Lệnh kiểm tra mã nguồn tại `apps/core-api`:

```powershell
npm run build
npm test
```

`npm test` chỉ chạy `test/*.test.ts`, không bao phủ integration mặc định. Với môi trường kiểm thử GPS có PostgreSQL/Redis/RabbitMQ riêng, chạy:

```powershell
npm run test:integration:gps
```

Nếu bổ sung test Core mới `test/identity-access.integration.ts`, chạy `npx tsx --test test/identity-access.integration.ts` **chỉ sau khi đã tạo file và chuẩn bị test DB cô lập**. Không thay thế các test chức năng đã có bằng tuyên bố kiểm thử bảo mật tổng quát.

## D2.5b.4h.5 · F01

Browser login opt-in qua header `X-Browser-Session: 1`. Cookie ngẫu nhiên ánh xạ tới subject và thời điểm cấp JWT trong Redis với TTL giới hạn. Khóa Redis liên kết với JWT secret để việc xoay secret hủy phiên. Restore kiểm tra TTL, tài khoản active và role DB. Logout xóa Redis key và cookie. Bearer đã cấp hết hạn theo mốc gốc.

HTTPS dùng `__Host-logistics_session` với `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`. Loopback HTTP dùng cookie tên riêng, scope `/api/v1/auth`. Các thao tác phiên kiểm tra Origin, custom header và Fetch Metadata khi có, trả `Cache-Control: no-store`. Lỗi Redis hoặc DB khi restore/logout trả 503.
