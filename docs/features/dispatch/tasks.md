# Dispatch – Công việc triển khai và kiểm thử

## 1. Quy trình thực thi bằng Coding Agent

Đọc `requirements.md`, `design.md`, `AGENTS.md` và mã nguồn của **nhánh đang làm việc**. Trước mỗi task, xác nhận yêu cầu/Acceptance Criteria và đối chiếu code/test để chỉ sửa phần còn thiếu. `tasks.md` là đặc tả công việc, không phải bảng trạng thái triển khai. Không tự chạy commit, push, merge hoặc thay đổi hợp đồng công khai khi chưa được yêu cầu.

**Phân biệt kiểm thử:** Lệnh `npm test` hiện chạy `test/*.test.ts` và không chứng minh toàn bộ UC01/UC02 đã được kiểm thử HTTP–Database. Các file `*.integration.ts` bên dưới là **đường dẫn test dự kiến**, chỉ chạy sau khi được tạo và có môi trường test riêng.

## 2. Nguyên tắc thực hiện

- Phạm vi: UC02 – phân công tài xế, danh sách vận đơn chờ phân công, danh sách tài xế khả dụng và truy vấn ứng viên gần vị trí.
- Giữ nguyên REST contract, trạng thái `Shipment`, bảng dữ liệu và cấu trúc sự kiện đã quy định trong thiết kế.
- Phân công chỉ bắt đầu khi Dispatcher xác nhận một `driverId`; kết quả nearby không tự thực hiện cập nhật.
- Các thao tác thay đổi vận đơn phải giữ tính nguyên tử, idempotency và kiểm soát xung đột phiên bản.
- Mỗi task phải có mã nguồn hoặc test cụ thể, điều kiện chấp nhận và bước kiểm thử có thể thực hiện lặp lại.

## 3. Danh sách công việc

### DP-TASK-01 – Định nghĩa hợp đồng và dữ liệu phân công

**Phụ thuộc:** Không.

**Acceptance Criteria:** `DP-AC-03`, `DP-AC-10`.


**Yêu cầu:** `DP-REQ-03`, `DP-REQ-04`, `DP-REQ-05`, `DP-REQ-10`.

- Định nghĩa endpoint `PATCH /api/v1/shipments/{shipmentId}/assignment`.
- Kiểm tra `shipmentId`, `driverId` là UUID; `expectedVersion` là số nguyên không âm.
- Chỉ chấp nhận hai trường `driverId` và `expectedVersion` trong body.
- Yêu cầu JWT Bearer và `Idempotency-Key` dài 1–128 ký tự sau khi trim.
- Phản hồi thành công dưới dạng đối tượng `Shipment` chuẩn.

**Tệp liên quan:** `apps/core-api/src/dispatch.ts`, `docs/api/openapi.yaml`.

**Kiểm thử:** Body hợp lệ/sai kiểu/thừa trường, thiếu path ID, thiếu hoặc quá dài key, thiếu token; đối chiếu mã `400`/`401` và cấu trúc lỗi.

**Hoàn thành khi:** API xác thực đầu vào chính xác và chỉ nhận lệnh phù hợp hợp đồng.

**Giới hạn thay đổi:** Không sửa OpenAPI hoặc enum Shipment khi chưa thống nhất.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-02 – Xác thực quyền phân công

**Phụ thuộc:** DP-TASK-01.

**Acceptance Criteria:** `DP-AC-04`, `DP-AC-10`.


**Yêu cầu:** `DP-REQ-03`, `DP-REQ-10`.

- Xác minh JWT với `JWT_SECRET`, HS256 và `sub` hợp lệ.
- Đọc vai trò từ `users` với `is_active = TRUE`.
- Chỉ cho phép `DISPATCHER` thực hiện lệnh thay đổi phân công.
- Không chấp nhận actor hoặc vai trò do request body cung cấp.

**Tệp liên quan:** `apps/core-api/src/dispatch.ts`.

**Kiểm thử:** JWT hợp lệ của Dispatcher, Customer, Driver, Admin; tài khoản inactive; token thiếu/hết hạn.

**Hoàn thành khi:** Người không có quyền không thể thay đổi `shipments`, `drivers`, `shipment_events` hoặc `outbox_messages`.

**Giới hạn thay đổi:** Không triển khai login hoặc tin vào role trong payload.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-03 – Kiểm soát trạng thái, phiên bản và phân công đồng thời

**Phụ thuộc:** DP-TASK-01, DP-TASK-02.

**Acceptance Criteria:** `DP-AC-03`, `DP-AC-05`, `DP-AC-06`, `DP-AC-07`.


**Yêu cầu:** `DP-REQ-04`, `DP-REQ-05`, `DP-REQ-06`, `DP-REQ-07`.

- Khóa vận đơn bằng `SELECT ... FOR UPDATE` trong transaction.
- Kiểm tra `version = expectedVersion` và `current_status = CREATED`.
- Khóa bản ghi tài xế bằng `SELECT ... FOR UPDATE`, kiểm tra `availability_status = AVAILABLE`.
- Cập nhật `shipments.driver_id`, `current_status = ASSIGNED`, tăng `version` và cập nhật `updated_at`.
- Chuyển `drivers.availability_status` sang `BUSY` trong cùng transaction.
- Bảo toàn partial unique index `ux_shipments_active_driver` ở PostgreSQL.

**Tệp liên quan:** `apps/core-api/src/dispatch.ts`, `database/migrations/001_initial_schema.sql`.

**Kiểm thử:** `TC-UC02-01`, `TC-UC02-02`, `TC-UC02-03`, `TC-UC02-04`, `TC-UC02-07`.

**Hoàn thành khi:** Không thể phân công vận đơn sai trạng thái hoặc tạo hai phân công hoạt động cho cùng tài xế, kể cả lúc gửi đồng thời.

**Giới hạn thay đổi:** Giữ `FOR UPDATE`, `expectedVersion`, partial unique index; không sửa migration chưa được duyệt.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-04 – Idempotency của lệnh phân công

**Phụ thuộc:** DP-TASK-03.

**Acceptance Criteria:** `DP-AC-09`.


**Yêu cầu:** `DP-REQ-09`.

- Tạo SHA-256 `requestHash` từ actor, shipment, driver và expectedVersion.
- Dùng transaction-scoped advisory lock theo `Idempotency-Key`.
- Tra `shipment_events.idempotency_key` trước khi xử lý lệnh mới.
- Retry cùng key và cùng lệnh trả dữ liệu `Shipment` hiện tại mà không ghi sự kiện hoặc Outbox lần hai.
- Dùng lại key cho lệnh khác trả `409 IDEMPOTENCY_CONFLICT`.

**Tệp liên quan:** `apps/core-api/src/dispatch.ts`, `database/migrations/001_initial_schema.sql`.

**Kiểm thử:** `TC-UC02-06`; thử lại request sau khi vận đơn đã đổi trạng thái để xác nhận không tạo thêm lịch sử phân công.

**Hoàn thành khi:** Một lệnh logic không thể tạo hai bản ghi `DRIVER_ASSIGNED` do client retry.

**Giới hạn thay đổi:** Không chuyển idempotency sang bộ nhớ tiến trình; phải an toàn khi retry đồng thời.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-05 – Audit event và Transactional Outbox

**Phụ thuộc:** DP-TASK-03, DP-TASK-04.

**Acceptance Criteria:** `DP-AC-08`, `DP-AC-10`.


**Yêu cầu:** `DP-REQ-07`, `DP-REQ-08`, `DP-REQ-10`.

- Ghi `shipment_events` với `eventType = DRIVER_ASSIGNED`, `from_status = CREATED`, `to_status = ASSIGNED`, `idempotency_key`, `requestHash`.
- Tạo envelope sự kiện có `eventId`, `eventType`, `schemaVersion`, `shipmentId`, `shipmentVersion`, `occurredAt`, `data`.
- Ghi `outbox_messages` với routing key `shipment.assigned`.
- Commit sau khi cập nhật vận đơn, tài xế, lịch sử và Outbox thành công; rollback toàn bộ khi lỗi.
- Giữ việc publish RabbitMQ trong tiến trình Outbox Publisher độc lập.

**Tệp liên quan:** `apps/core-api/src/dispatch.ts`, `apps/core-api/src/outbox-publisher.ts`, `docs/api/event-contract.md`.

**Kiểm thử:** `TC-UC02-01`, `TC-UC02-06`, các trường hợp gây lỗi transaction trước commit và kiểm tra số bản ghi trước/sau.

**Hoàn thành khi:** Một phân công thành công sinh đúng một lịch sử và Outbox nhất quán với vận đơn; rollback không để lại bản ghi một phần.

**Giới hạn thay đổi:** Không phát RabbitMQ trực tiếp trong HTTP transaction; không đổi Event Contract.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
npm test
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-06 – Truy vấn vận đơn chờ phân công

**Phụ thuộc:** DP-TASK-01.

**Acceptance Criteria:** `DP-AC-01`.


**Yêu cầu:** `DP-REQ-01`.

- Dùng endpoint `GET /api/v1/shipments` với `status=CREATED`.
- Hỗ trợ `limit` từ 1–100 (mặc định 20) và `offset` không âm (mặc định 0).
- Trả `data`, `total`, `limit`, `offset` và `role` từ DB. Truy vấn có thứ tự ổn định theo `created_at DESC, id DESC`.
- Chỉ cho phép vai trò hợp lệ truy cập danh sách và bảo đảm không rò rỉ vận đơn khác phạm vi quyền.

**Tệp liên quan:** `apps/core-api/src/shipments-list.ts`, `apps/frontend/src/App.tsx`.

**Kiểm thử:** Lọc `CREATED`, không có kết quả, phân trang, `limit`/`offset` không hợp lệ và quyền truy cập.

**Hoàn thành khi:** Dispatcher xác định được vận đơn cần phân công bằng API danh sách hiện có.

**Giới hạn thay đổi:** Tận dụng GET shipments hiện có, không tự thêm endpoint pending riêng.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-07 – Tra cứu tài xế gần điểm lấy hàng

**Phụ thuộc:** DP-TASK-01; cần mã GPS Tracking trong nhánh hiện hành.

**Acceptance Criteria:** `DP-AC-02`.


**Yêu cầu:** `DP-REQ-02`.

- Dùng `GET /api/v1/drivers/nearby` với `latitude`, `longitude`, `radiusKm`.
- Xác thực và cho phép `DISPATCHER`, `ADMIN`.
- Tìm tối đa 100 ID qua Redis `GEOSEARCH` với key `drivers:active_locations`.
- Lọc tiếp theo `drivers.availability_status = AVAILABLE` và `users.is_active = TRUE`.
- Đọc `tracking:driver:<id>` và chỉ sử dụng vị trí có `recordedAt` trong vòng 120 giây.
- Trả `{ data: [] }` khi không có ứng viên; không thay đổi bản ghi phân công.

**Tệp liên quan:** `apps/core-api/src/tracking-routes.ts`, `tracking-auth.ts`, `tracking-cache.ts`, `database/migrations/001_initial_schema.sql`.

**Kiểm thử:** `TC-UC02-08`; thử tọa độ sai, bán kính 0 hoặc trên 50 km, tài xế bận, GPS cũ, người dùng inactive và không có ứng viên.

**Hoàn thành khi:** API chỉ cung cấp ứng viên phù hợp với trạng thái và độ mới dữ liệu, không tự phân công.

**Giới hạn thay đổi:** Không tự tạo Tracking API hoặc gộp nhánh GPS khi code chưa có tại checkout; không tự động phân công.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-08 – Kiểm thử tích hợp và xử lý lỗi

**Phụ thuộc:** DP-TASK-02 đến DP-TASK-07.

**Acceptance Criteria:** `DP-AC-01` đến `DP-AC-10`.


**Yêu cầu:** `DP-REQ-01` đến `DP-REQ-10`.

- Dùng PostgreSQL có migration và dữ liệu mẫu: Dispatcher, Customer, ít nhất hai Driver và các Shipment ở trạng thái phù hợp.
- Kiểm tra response cùng dữ liệu thực tế trong `shipments`, `drivers`, `shipment_events`, `outbox_messages`.
- Gửi hai request phân công cạnh tranh và retry cùng key; xác minh mọi ràng buộc về trạng thái và số event.
- Kiểm tra trường hợp Database unavailable, transaction rollback và RabbitMQ unavailable sau khi Outbox đã commit.
- Khi bật GPS stack, kiểm tra nearby search dựa trên dữ liệu Redis hợp lệ, mới và quá hạn.
- Thực hiện build/type-check và kiểm thử tự động phù hợp repository.

**Tệp liên quan:** `apps/core-api/test/`, `apps/core-api/package.json`, `compose.yaml`, `compose.gps.yaml`.

**Kiểm thử:** `TC-UC02-01` đến `TC-UC02-08`, cùng các trường hợp biên được nêu ở các task trên.

**Hoàn thành khi:** Các trường hợp hợp lệ, bất hợp lệ, đồng thời và phục hồi đều có kiểm thử có thể lặp lại; dữ liệu vẫn nhất quán khi lỗi.

**Giới hạn thay đổi:** Sử dụng DB/Redis/Broker test riêng; không làm hỏng dữ liệu thật hoặc cập nhật contract chỉ để test pass.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
npm test
# Sau khi tạo test tích hợp và chuẩn bị DB/Redis test:
npx tsx --test test/dispatch.integration.ts
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### DP-TASK-09 – Kiểm chứng danh sách tài xế khả dụng

Đối chiếu `DP-REQ-11`, `DP-AC-11` và `TC-UC02-09` với [OpenAPI](../../api/openapi.yaml). Dùng fixture `driver()` trong `test/helpers/core-integration.ts`. Fixture tự tạo dữ liệu trong database test disposable. Trong `dispatch.integration.ts`, kiểm tra role từ DB, điều kiện AVAILABLE, trường công khai, query không hợp lệ, page/total cùng snapshot và ID hồ sơ dùng cho assignment. Case này không cần Redis hoặc GPS.

## 4. Thứ tự triển khai

```text
DP-TASK-01  Hợp đồng API
    |
DP-TASK-02  Xác thực và phân quyền
    |
DP-TASK-03  Quy tắc phân công và locking
    |
DP-TASK-04  Idempotency
    |
DP-TASK-05  Transactional Outbox
    |
    +------------------------------+
    |                              |
DP-TASK-06  Danh sách vận đơn   DP-TASK-07  Tài xế gần vị trí
    |                              |
    +---------------+--------------+
                    |
DP-TASK-08  Kiểm thử tích hợp
```

Các task `DP-TASK-06` và `DP-TASK-07` có thể thực hiện độc lập với nhau sau khi các hợp đồng giao tiếp được xác định.

## 5. Bộ kiểm thử đối chiếu

| Test case | Kiểm tra | Acceptance Criteria |
|---|---|---|
| `TC-UC02-01` | Phân công thành công | `DP-AC-03`, `DP-AC-08` |
| `TC-UC02-02` | Tài xế đang bận | `DP-AC-05` |
| `TC-UC02-03` | Vận đơn đã phân công | `DP-AC-05` |
| `TC-UC02-04` | Sai phiên bản | `DP-AC-06` |
| `TC-UC02-05` | Vai trò không có quyền | `DP-AC-04` |
| `TC-UC02-06` | Retry/idempotency | `DP-AC-09` |
| `TC-UC02-07` | Phân công đồng thời | `DP-AC-07` |
| `TC-UC02-08` | Tìm tài xế gần vị trí | `DP-AC-02` |
| `DP-TC-LIST-01` | Lọc danh sách vận đơn `CREATED`, phân trang và quyền đọc | `DP-AC-01` |
| `TC-UC02-09` | Danh sách available độc lập với GPS, đúng quyền và phân trang | `DP-AC-11` |
| `DP-TC-TX-01` | Gây lỗi ghi history/outbox trong transaction phân công và xác nhận rollback các bảng | `DP-AC-08`, `DP-AC-10` |

Các mã `DP-TC-LIST-01`, `DP-TC-TX-01` là ca kiểm thử đặc thù của feature cần hiện thực bằng bài test phù hợp; không phải tên test đã có trong repository.

## 6. Điều kiện hoàn thành feature

1. Các endpoint trả đúng dữ liệu, HTTP status và error code đã quy định.
2. Không tồn tại phân công trùng hoặc cập nhật dữ liệu một phần khi lỗi.
3. Các sự kiện `DRIVER_ASSIGNED` và Outbox tương ứng được ghi nhất quán và không bị lặp do client retry.
4. Các trường hợp sai quyền, sai trạng thái, sai phiên bản và gửi đồng thời đều bị chặn.
5. Truy vấn nearby hoạt động khi có GPS hợp lệ; dữ liệu cũ hoặc tài xế không khả dụng bị loại.
6. Có test cases tự động hoặc thao tác kiểm thử lặp lại cho từng Acceptance Criteria; build/type-check và các bài kiểm thử liên quan thành công.

## 7. Nguyên tắc giao task cho AI

Với từng task, yêu cầu AI: (1) chỉ ra các file/hành vi đã tồn tại, (2) đề xuất diff nhỏ nhất, (3) nêu test bao phủ từng AC, (4) chỉ sửa sau khi được giao thực thi, (5) báo cáo đầy đủ kết quả test và các khác biệt giữa contract, design và code. Task không mặc nhiên yêu cầu xây dựng lại toàn bộ feature.


## DP-SEARCH-TASK — Tìm kiếm/phân trang phục vụ UI được duyệt

Phần chi tiết liên quan có task riêng `DP-DETAIL-TASK` bên dưới.

**Yêu cầu/AC:** `DP-SEARCH-REQ-01/02`, `DP-SEARCH-AC-01/02/03`. Phụ thuộc: auth và endpoint list hiện hành. Phạm vi được người dùng mở rộng Backend để hỗ trợ UI; không sửa nghiệp vụ core.

**File:** `apps/core-api/src/list-search.ts`, `dispatch.ts` hoặc `shipments-list.ts`; OpenAPI/API Documentation; ba spec tương ứng; Frontend DriverPicker, hook phân trang, SearchForm và các màn dùng danh sách; tests `list-search.test.ts`, `list-search.integration.ts`, các regression Dispatch/Shipment/ETA và UI.

**Thực hiện:** kiểm tra endpoint/quyền hiện có; thêm query bounded/literal trước total/page; giữ final read ETA filter; thay dropdown dài bằng tìm kiếm/phân trang server; giữ body/idempotency/version của lệnh ghi; kiểm thử dữ liệu ngoài trang đầu, quyền, query sai, stale response và request/DOM hữu hạn.

**Kiểm chứng:** Core build, unit, typecheck integration; `npx tsx --test --test-concurrency=1 test/list-search.integration.ts test/dispatch.integration.ts test/shipments.integration.ts test/shipment-eta-resolver.integration.ts` với DB test biệt lập. Frontend lint/build/test và Chromium desktop/mobile bốn vai trò. Điều kiện hoàn thành: AC đúng, không có thay đổi nghiệp vụ ghi, báo rõ giới hạn hiệu năng và kết quả thực chạy trong báo cáo riêng.

## DP-DETAIL-TASK — Hồ sơ và công việc thực tế

Yêu cầu/AC: `DP-DETAIL-REQ-01/02`, `DP-DETAIL-AC-01/02/03`. Phụ thuộc: auth, drivers, shipments và danh sách hiện có. File: `src/driver-detail.ts`, router Dispatch, `DriverDetail.tsx`, `DriverPicker.tsx`, App/CSS, OpenAPI/API Documentation và ba spec Dispatch.

Thực hiện: API đọc có giới hạn/phân quyền, giữ route tĩnh GPS; modal dữ liệu thực, loading/error/empty/stale và focus; các section xếp dọc. Không thay AVAILABLE hay thêm quy trình duyệt. Kiểm chứng: `test/driver-detail.integration.ts`, hồi quy Dispatch/Shipment/search/ETA trên DB test riêng; tests Frontend/browser desktop/mobile, mở chi tiết không chọn/phân công. Điều kiện hoàn thành: AC đúng, lint/build/tests qua, báo cáo thực chạy riêng.

## D2.5b.4h.5 · F04

Kiểm thử các role, tài khoản inactive, ba trạng thái, tìm kiếm, lọc và phân trang. Kiểm tra Admin bị từ chối phân công và bộ chọn chỉ hiển thị AVAILABLE.
