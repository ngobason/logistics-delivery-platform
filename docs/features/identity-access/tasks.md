# Identity & Access – Implementation Tasks

## IA-TASK-11 — Hồ sơ cá nhân và đổi mật khẩu (phạm vi được người dùng duyệt)

**Yêu cầu:** `IA-REQ-16`–`IA-REQ-20`. **AC:** `IA-AC-21`–`IA-AC-26`.

**Phụ thuộc:** xác minh JWT/DB role hiện có; module password, login limiter, provisioning và frontend session đã có trong nhánh; migration 001 đã có các cột cần dùng. Không yêu cầu thay schema, events hoặc vòng đời token.

**File liên quan:** `docs/api/openapi.yaml`, ba spec Identity & Access; `apps/core-api/src/account.ts`, `server.ts`, `test/account.test.ts`, `test/account.integration.ts`, cấu hình typecheck integration; `apps/frontend/src/AccountPage.tsx`, CSS, App/WorkspaceShell và tests.

**Bước thực hiện:**

1. Chốt contract ba operation me theo thiết kế bổ sung và kiểm tra tham chiếu OpenAPI; chỉ sửa hồ sơ chính subject, không cho đổi email/quyền.
2. Triển khai parser/no-store, xác thực, projection an toàn và UPDATE có điều kiện. Dùng hash/verify hiện có, Redis namespace riêng, concurrency bound và CAS để không ghi đè mật khẩu đổi đồng thời.
3. Thêm trang tài khoản responsive và điểm mở từ avatar/menu. Giữ session/controller hiện tại khi cập nhật tên, xử lý lỗi trường, 401/403/429, hủy request cũ và kết quả mạng chưa chắc chắn.
4. Kiểm thử unit, DB dùng một lần và frontend. Không dùng DB demo hoặc thay mật khẩu tài khoản thật để kiểm thử. Xem ảnh desktop/mobile và kiểm tra bàn phím.

**Lệnh kiểm tra:** Core API: `npm run build`, `npm test`, `npx tsx --test test/account.integration.ts`, `npm run typecheck:integration:core`. Frontend: `npm run lint`, `npm test`, `npm run build`. Integration cần PostgreSQL/PostGIS test biệt lập tại `test/compose.core.yaml`.

**Điều kiện hoàn thành:** ba operation đúng contract và AC; bốn role chỉ tác động chính mình; không trả/log credentials; mật khẩu cũ/mới đúng sau đổi; không ghi đè hash đồng thời; lỗi không làm logout sai; tên topbar cập nhật; báo kết quả kiểm chứng riêng, không đánh dấu tiến độ trong spec.

## 1. Nguyên tắc thực hiện

Mỗi task yêu cầu đọc `AGENTS.md`, `requirements.md` và `design.md`, đối chiếu source và tests trên nhánh đang làm việc, **báo cáo phần đã tồn tại trước khi sửa**. Không coi danh sách task là yêu cầu viết lại code đã đúng. Mọi thay đổi API/DB/Event Contract hoặc việc thêm login/refresh token phải có quyết định riêng. Giữ nguyên quyền và lỗi của từng route trừ khi có quyết định sửa hợp đồng.

Trước mỗi task liên quan GPS/Tracking, kiểm tra module tương ứng trên nhánh làm việc; không tự tạo lại module nếu chưa có. Chỉ bổ sung test hoặc sửa hành vi chưa đáp ứng yêu cầu; không ghi trạng thái triển khai vào đặc tả.

## 2. Phụ thuộc giữa các task

- `IA-TASK-01` (cơ chế JWT/DB role) là tiền đề cho `IA-TASK-02`–`IA-TASK-07`.
- `IA-TASK-03` (quyền theo đối tượng) là tiền đề để nghiệm thu `IA-TASK-07` (Tracking/SSE).
- `IA-TASK-08` (lỗi/bảo mật/frontend) phụ thuộc `IA-TASK-01`, `IA-TASK-07`.
- `IA-TASK-09` (regression toàn bộ) phụ thuộc `IA-TASK-02`–`IA-TASK-08`.

## 3. Danh sách task

### IA-TASK-01 – Xác minh Bearer JWT, subject và vai trò DB

**Yêu cầu:** `IA-REQ-01`, `IA-REQ-02`, `IA-REQ-03`.

**Acceptance Criteria:** `IA-AC-01`, `IA-AC-02`, `IA-AC-03`, `IA-AC-04`.

**Phụ thuộc:** Không.

**File liên quan:** `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts`, `shipments-read.ts`, `shipments-list.ts`, `shipments-history.ts`, `tracking-auth.ts` (GPS branch); `apps/core-api/test/gps.integration.ts` (hiện có trong GPS branch); `apps/core-api/test/identity-access.integration.ts` (dự kiến nếu bổ sung).

**Thực hiện:**
1. Đối chiếu cách lấy Bearer, `jwt.verify({ algorithms: ['HS256'] })` và UUID `sub` ở từng route; so sánh phản hồi lỗi thực tế.
2. Đối chiếu truy vấn `users WHERE id=sub AND is_active=TRUE`, kiểm tra quyền lấy từ DB thay vì claim `role`.
3. Bổ sung test thiếu token, JWT sai chữ ký/thuật toán/quá hạn/subject, inactive user và JWT gắn `role=ADMIN` giả; sửa lỗi xác nhận được mà không chuyển kiến trúc auth ngoài phạm vi.

**Kiểm thử:** `TC-SEC-01`, `TC-SEC-02`; test nhánh GPS đã có một số ca; Core auth regression cần bổ sung nếu chưa có.

**Lệnh kiểm tra (trong `apps/core-api`):**

```powershell
npm run build
npm test
# Chạy khi môi trường integration GPS đã được chuẩn bị:
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không thêm auth service/login; không yêu cầu claim `exp` bắt buộc khi code/contract chưa quy định; không đổi thuật toán hay key management đã thống nhất.

**Hoàn thành khi:** AC tương ứng được xác minh bằng HTTP assertions với DB test; không rò dữ liệu hoặc lạm quyền.

### IA-TASK-02 – Quyền tạo vận đơn theo Customer/Dispatcher

**Yêu cầu:** `IA-REQ-04`.

**Acceptance Criteria:** `IA-AC-05`, `IA-AC-06`.

**Phụ thuộc:** `IA-TASK-01`.

**File liên quan:** `apps/core-api/src/shipments.ts`, `database/migrations/001_initial_schema.sql` (chỉ đọc), `test/identity-access.integration.ts` (dự kiến).

**Thực hiện:**
1. Kiểm tra role Customer/Dispatcher, `customerId` lấy từ JWT cho Customer và body chỉ với Dispatcher.
2. Xác nhận `customerId` hợp lệ là user CUSTOMER đang hoạt động và không có tạo đơn sau lỗi quyền.
3. Chỉ thêm integration test nếu kịch bản chưa được tự động hóa; giữ idempotency/transaction/outbox.

**Kiểm thử:** `TC-UC01-01`, `TC-UC01-02`, `TC-UC01-04`, `TC-UC01-07`.

**Lệnh kiểm tra:** `npm run build`; chạy file integration riêng sau khi thiết lập DB test.

**Giới hạn thay đổi:** Không thêm API quản lý users, không sửa bảng users hoặc tạo shipment cho ADMIN không được phép.

**Hoàn thành khi:** Customer không thể giả danh người khác; Dispatcher chỉ tạo cho Customer hợp lệ; lỗi quyền không ghi dữ liệu.

### IA-TASK-03 – Quyền đọc danh sách, chi tiết và lịch sử theo vận đơn

**Yêu cầu:** `IA-REQ-05`, `IA-REQ-06`.

**Acceptance Criteria:** `IA-AC-07`, `IA-AC-08`, `IA-AC-09`.

**Phụ thuộc:** `IA-TASK-01`.

**File liên quan:** `apps/core-api/src/shipments-list.ts`, `shipments-read.ts`, `shipments-history.ts`, `tracking-auth.ts` (GPS branch); `test/identity-access.integration.ts` (dự kiến).

**Thực hiện:**
1. Kiểm tra count và page đều áp dụng phạm vi Customer hoặc driver profile, kể cả khi lọc status/limit/offset. Driver thiếu hồ sơ nhận `403`. Có hồ sơ nhưng không có đơn nhận trang rỗng kèm role.
2. Đối chiếu chi tiết/history và helper `authorizedShipment` với `customer_id`, `driver_user_id`.
3. Viết test nhiều Customer và Driver để chặn IDOR, xác nhận 403 không trả recipient/GPS.

**Kiểm thử:** `TC-UC01-10` cho danh sách (`IA-AC-07`), `TC-SEC-02` và `TC-UC06-04` cho phạm vi đọc theo đối tượng của Customer (`IA-AC-08`), `TC-SEC-03` cho Driver (`IA-AC-09`).

**Lệnh kiểm tra:** `npm run build`; integration test riêng với seed 2 Customer/2 Driver khi đã tạo.

**Giới hạn thay đổi:** Không đổi REST API hoặc cấp quyền list cho Driver chỉ vì tài liệu Actor ở mức cao diễn giải rộng hơn; mọi thay đổi quyền phải được nhóm duyệt.

**Hoàn thành khi:** API theo ID và danh sách không rò dữ liệu khác chủ/khác driver.

### IA-TASK-04 – Quyền phân công và cập nhật trạng thái

**Yêu cầu:** `IA-REQ-07`, `IA-REQ-08`.

**Acceptance Criteria:** `IA-AC-10`, `IA-AC-11`.

**Phụ thuộc:** `IA-TASK-01`.

**File liên quan:** `apps/core-api/src/dispatch.ts`, `status.ts`, `database/migrations/001_initial_schema.sql` (chỉ đọc), `test/identity-access.integration.ts` (dự kiến).

**Thực hiện:**
1. Xác nhận chỉ Dispatcher phân công, chỉ Driver được gán hoặc Admin cập nhật trạng thái.
2. Kiểm tra request thiếu quyền không cập nhật shipment, driver, events hay outbox, kể cả khi gửi key hợp lệ.
3. Giữ kiểm tra `expectedVersion`, state machine, transaction và idempotency; thêm negative tests theo vai trò.

**Kiểm thử:** `TC-UC02-05`, `TC-UC03-03`, `TC-SEC-03`.

**Lệnh kiểm tra:** `npm run build`; integration test riêng khi có fixture.

**Giới hạn thay đổi:** Không thêm quyền Dispatcher cập nhật status hoặc Admin phân công khi contract không cho phép.

**Hoàn thành khi:** Quyền ghi được thực thi ở backend; rollback và các bất biến transaction được bảo toàn.

### IA-TASK-05 – Ràng buộc danh tính Driver khi gửi GPS

**Yêu cầu:** `IA-REQ-09`.

**Acceptance Criteria:** `IA-AC-12`, `IA-AC-13`.

**Phụ thuộc:** `IA-TASK-01`.

**File liên quan:** `apps/core-api/src/gps-routes.ts`, `tracking-auth.ts`, `gps-contract.ts` (GPS branch), `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**
1. Kiểm tra `authenticate` yêu cầu role DRIVER, ánh xạ user → driver profile trong DB.
2. Kiểm tra payload GPS không cho phép giả `driverId`; server gán từ DB, `shipmentId` chỉ hợp lệ khi assigned.
3. Đối chiếu GPS event phát ra sau kiểm tra; bổ sung test 401/403/400 và không publish trái quyền nếu còn thiếu.

**Kiểm thử:** `TC-UC04-01`, `TC-UC04-05`, `TC-SEC-03`.

**Lệnh kiểm tra:** `npm run build`; `npm run test:integration:gps` với môi trường kiểm thử GPS phù hợp.

**Giới hạn thay đổi:** Không sửa schema GPS, routing key RabbitMQ, lưu trữ hoặc retry Worker khi chỉ kiểm tra Identity.

**Hoàn thành khi:** Không người dùng nào tự gắn GPS vào tài xế/vận đơn không thuộc quyền.

### IA-TASK-06 – Hạn chế quyền tra cứu tài xế gần vị trí

**Yêu cầu:** `IA-REQ-10`.

**Acceptance Criteria:** `IA-AC-14`.

**Phụ thuộc:** `IA-TASK-01`.

**File liên quan:** `apps/core-api/src/tracking-routes.ts`, `tracking-auth.ts`, `apps/core-api/test/gps.integration.ts` (GPS branch).

**Thực hiện:**
1. Xác nhận `GET /api/v1/drivers/nearby` dùng `authenticate` và cho phép đúng Dispatcher/Admin.
2. Kiểm tra Customer/Driver nhận 403 trước khi trả vị trí; test role matrix với test user đang hoạt động.
3. Giữ nguyên quy tắc Redis Geo/stale/availability do GPS Tracking phụ trách.

**Kiểm thử:** Test route nearby trong `gps.integration.ts`; bổ sung ca vai trò thiếu nếu cần.

**Lệnh kiểm tra:** `npm run build`; `npm run test:integration:gps` (với GPS test infrastructure).

**Giới hạn thay đổi:** Không mở rộng quyền xem vị trí tất cả tài xế; không đổi Redis cache contract.

**Hoàn thành khi:** Chỉ hai vai trò đúng được truy vấn nearby, dữ liệu không lộ qua response sai quyền.

### IA-TASK-07 – Kiểm tra quyền và thời hạn của SSE Tracking

**Yêu cầu:** `IA-REQ-06`, `IA-REQ-11`.

**Acceptance Criteria:** `IA-AC-08`, `IA-AC-09`, `IA-AC-15`.

**Phụ thuộc:** `IA-TASK-01`, `IA-TASK-03`.

**File liên quan:** `apps/core-api/src/tracking-auth.ts`, `tracking-routes.ts`, `tracking-cache.ts`, `apps/core-api/test/gps.integration.ts` (GPS branch).

**Thực hiện:**
1. Xác minh trước SSE có `authenticate` + `authorizedShipment`; token qua Bearer header.
2. Đối chiếu timeout tối đa 15 phút/`exp`, polling quyền mỗi 5 giây và stream đóng khi user inactive/đơn đổi quyền.
3. Bổ sung test token expiry, role/ownership thay đổi, reconnect; không tự đổi SSE protocol.

**Kiểm thử:** `TC-SEC-04`, `TC-UC05-02`, `TC-UC05-05` theo Test Cases; `test/gps.integration.ts` có ca SSE liên quan.

**Lệnh kiểm tra:** `npm run build`; `npm run test:integration:gps` khi sẵn sàng.

**Giới hạn thay đổi:** Không thêm token query-string hoặc EventSource không có header; không thay đổi RabbitMQ tracking subscriber/topology hoặc event payload.

**Hoàn thành khi:** Không tiếp tục cấp dữ liệu tracking sau khi quyền không hợp lệ được phát hiện, kết nối lại phải xác thực.

### IA-TASK-08 – Định dạng lỗi, bảo vệ dữ liệu nhạy cảm và frontend Bearer

**Yêu cầu:** `IA-REQ-12`, `IA-REQ-13`, `IA-REQ-14`.

**Acceptance Criteria:** `IA-AC-16`, `IA-AC-17`, `IA-AC-18`.

**Phụ thuộc:** `IA-TASK-01`, `IA-TASK-07`.

**File liên quan:** `apps/core-api/src/*.ts` (chỉ các route chịu ảnh hưởng), `apps/frontend/src/App.tsx`, `TrackingMap.tsx`, `tracking-stream.ts` (GPS branch), `.env.example` nếu có, `docs/api/API-Documentation.md` (chỉ đọc).

**Thực hiện:**
1. Kiểm tra lỗi 401/403/400/404 theo route, không lộ JWT, recipient hay GPS khi trái quyền.
2. Rà soát log và cấu hình mẫu để không đưa secret thật vào repo/output; không đưa JWT lên URL SSE.
3. Xác minh frontend gửi Authorization header cho REST và `fetch` SSE; bổ sung test browser/network nếu thiếu.

**Kiểm thử:** `TC-SEC-01`, `TC-SEC-02`, `TC-SEC-04`, `TC-SEC-05`.

**Lệnh kiểm tra:** tại `apps/core-api`: `npm run build`, `npm test`; tại `apps/frontend`: `npm run lint`, `npm run build` (chỉ khi đã cài dependencies).

**Giới hạn thay đổi:** Không thêm chức năng cấp JWT hoặc viết lại UI authentication; không đưa token/secret thực vào screenshots hoặc log.

**Hoàn thành khi:** Lỗi trả đúng contract; không lộ dữ liệu nhạy cảm; frontend gửi token theo header đã chốt.

### IA-TASK-09 – Tích hợp và kiểm thử hồi quy phân quyền

**Yêu cầu:** `IA-REQ-01`–`IA-REQ-14` (kiểm chứng xuyên suốt, không tạo yêu cầu mới).

**Acceptance Criteria:** `IA-AC-19` và xác minh lại `IA-AC-01`–`IA-AC-18`.

**Phụ thuộc:** `IA-TASK-02`–`IA-TASK-08`.

**File liên quan:** `apps/core-api/test/gps.integration.ts` (GPS branch); `apps/core-api/test/identity-access.integration.ts` (dự kiến nếu bổ sung); `docs/testing/Test-Cases.md` (chỉ đọc); code route được tác động trong các task khác.

**Thực hiện:**
1. Chuẩn bị DB test cô lập với C1, C2, D1, D2, Dispatcher, Admin; tạo vận đơn/driver theo đúng quan hệ.
2. Kiểm tra đủ ma trận quyền cho các API, thử cả request ghi trái quyền và đối chiếu DB/event/outbox/broker.
3. Chạy build, unit, integration phù hợp với **nhánh thực tế**, ghi lệnh đã chạy, PASS/FAIL, log/bằng chứng, không tự tuyên bố test chưa chạy PASS.

**Kiểm thử:** `TC-SEC-01`–`TC-SEC-05`, `TC-UC01-04`, `TC-UC02-05`, `TC-UC03-03`, `TC-UC04-05`, `TC-UC06-04`.

**Lệnh kiểm tra (tại `apps/core-api`):**

```powershell
npm run build
npm test
# Chỉ khi GPS branch và test dependencies đã sẵn sàng:
npm run test:integration:gps
# Chỉ khi file integration dự kiến đã được tạo:
npx tsx --test test/identity-access.integration.ts
```

**Giới hạn thay đổi:** Không sửa contracts, schema, seed production hoặc chạy kiểm thử gây phá hủy trên DB thật; không tự commit/push/merge.

**Hoàn thành khi:** Toàn bộ ma trận quyền và bất biến không phát sinh ghi trái quyền được kiểm chứng bằng test/response/DB trong môi trường cô lập.

### IA-TASK-10 – Kiểm chứng quyền tra cứu tài xế và địa chỉ

Đối chiếu `IA-REQ-15`, `IA-AC-20` với [OpenAPI](../../api/openapi.yaml). Dùng `dispatch.integration.ts` và `geocoding.integration.ts` để thử bốn vai trò với JWT hợp lệ, token chứa role khác DB và tài khoản inactive. Kiểm tra request Geocoding bị từ chối bởi auth không gọi upstream hoặc tính quota.

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Kịch bản test |
|---|---|---|---|
| `IA-TASK-01` | `IA-REQ-01`–`IA-REQ-03` | `IA-AC-01`–`IA-AC-04` | `TC-SEC-01`, `TC-SEC-02` |
| `IA-TASK-02` | `IA-REQ-04` | `IA-AC-05`, `IA-AC-06` | `TC-UC01-01`, `TC-UC01-02`, `TC-UC01-04`, `TC-UC01-07` |
| `IA-TASK-03` | `IA-REQ-05`, `IA-REQ-06` | `IA-AC-07`–`IA-AC-09` | `TC-UC01-10` (list), `TC-SEC-02` và `TC-UC06-04` (Customer), `TC-SEC-03` (Driver) |
| `IA-TASK-04` | `IA-REQ-07`, `IA-REQ-08` | `IA-AC-10`, `IA-AC-11` | `TC-UC02-05`, `TC-UC03-03` |
| `IA-TASK-05` | `IA-REQ-09` | `IA-AC-12`, `IA-AC-13` | `TC-UC04-05`, `TC-SEC-03` |
| `IA-TASK-06` | `IA-REQ-10` | `IA-AC-14` | Nearby role matrix |
| `IA-TASK-07` | `IA-REQ-06`, `IA-REQ-11` | `IA-AC-08`, `IA-AC-09`, `IA-AC-15` | `TC-SEC-04` |
| `IA-TASK-08` | `IA-REQ-12`–`IA-REQ-14` | `IA-AC-16`–`IA-AC-18` | `TC-SEC-01`–`TC-SEC-05` |
| `IA-TASK-09` | `IA-REQ-01`–`IA-REQ-15` | `IA-AC-01`–`IA-AC-20` | Security regression |
| `IA-TASK-10` | `IA-REQ-15` | `IA-AC-20` | `TC-UC02-09`, `TC-UC01-11` |

## 5. Điều kiện nghiệm thu feature

1. Bảo toàn các quy tắc role và object-level authorization trong API hiện có.
2. Các test negative xác nhận lỗi quyền không sinh dữ liệu riêng tư hoặc tác động ghi trái phép.
3. Xác minh đúng Bearer/HS256/sub/active user, và hành vi SSE theo snapshot GPS, không tạo cơ chế cấp token không có trong contract.
4. Build/unit/integration chạy phù hợp phạm vi nhánh; kết quả được báo cáo riêng, không điền tiến độ vào bản đặc tả.
5. Không thay đổi API Contract, Event Contract, migration, secrets, cấu trúc module hoặc source GPS ngoài phạm vi được phê duyệt.

## D2.5b.4h.5 · F01

Tích hợp Redis với `browser-session.ts`, `login.ts` và frontend. Kiểm thử khôi phục route, role DB, cookie HTTP/HTTPS, CSRF, hết hạn, logout và retry.
