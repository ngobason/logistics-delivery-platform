# Shipment Management – Implementation Tasks

## 1. Quy trình thực thi bằng Coding Agent

Đọc `requirements.md`, `design.md`, `AGENTS.md` và mã nguồn của **nhánh đang làm việc**. Trước mỗi task, xác nhận yêu cầu/Acceptance Criteria và đối chiếu code/test để chỉ sửa phần còn thiếu. `tasks.md` là đặc tả công việc, không phải bảng trạng thái triển khai. Không tự chạy commit, push, merge hoặc thay đổi hợp đồng công khai khi chưa được yêu cầu.

**Phân biệt kiểm thử:** Lệnh `npm test` hiện chạy `test/*.test.ts` và không chứng minh toàn bộ UC01/UC02 đã được kiểm thử HTTP–Database. Các file `*.integration.ts` bên dưới là **đường dẫn test dự kiến**, chỉ chạy sau khi được tạo và có môi trường test riêng.

## 2. Nguyên tắc thực hiện

Các công việc dưới đây triển khai chức năng theo `SM-REQ-01`–`SM-REQ-10` và thiết kế kỹ thuật của Shipment Management. Giữ nguyên giao diện REST và schema dữ liệu đã định nghĩa; không tự thêm nghiệp vụ đăng nhập, phân công tài xế hoặc cập nhật trạng thái vào feature này. Mỗi task được nghiệm thu bằng kiểm thử tương ứng.

Khi làm việc với AI Coding Agent, triển khai hoặc điều chỉnh một task tại một thời điểm; trước khi sửa file, đọc đúng phiên bản source, migration và API contract trong repository. Không thay đổi tên endpoint, enum trạng thái hoặc cấu trúc event nếu không có thay đổi thiết kế được thống nhất.

## 3. Danh sách công việc

### SM-T01 – Định nghĩa schema request và response

**Test Case hệ thống:** `TC-UC01-03`.

**Phụ thuộc:** Không.

**Acceptance Criteria:** `SM-AC-03`, `SM-AC-04`, `SM-AC-10`.


**Phạm vi:** `SM-REQ-03`, `SM-REQ-04`, `SM-REQ-10`.

**File chính:** `apps/core-api/src/shipments.ts`; đối chiếu `docs/api/openapi.yaml`.

**Thực hiện:**

1. Định nghĩa schema Zod nghiêm ngặt cho thông tin người nhận, điểm lấy/giao, trọng lượng và `promisedDeliveryAt`.
2. Phân biệt `customerId` bắt buộc đối với Dispatcher và không được truyền đối với Customer.
3. Định nghĩa/duy trì mapping từ PostgreSQL sang đối tượng `Shipment` bao gồm tọa độ, các thuộc tính nullable và các thời điểm ISO 8601.
4. Đảm bảo phản hồi `201`, `200` tuân theo contract, không thêm thuộc tính tùy ý vào API.

**Kiểm thử:** `SM-TC-01`, `SM-TC-02`, `SM-TC-03`, `SM-TC-12`.

**Hoàn thành khi:** Request sai bị trả `400`; các trường và kiểu dữ liệu trong response đúng contract.

**Giới hạn thay đổi:** Chỉ điều chỉnh Zod, DTO và mapping response; không sửa openapi.yaml nếu chưa thống nhất.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### SM-T02 – Xác thực và phân quyền API vận đơn

**Phụ thuộc:** SM-T01.

**Acceptance Criteria:** `SM-AC-01`, `SM-AC-02`, `SM-AC-07`, `SM-AC-09`.


**Phạm vi:** `SM-REQ-01`, `SM-REQ-02`, `SM-REQ-07`, `SM-REQ-09`.

**File chính:** `apps/core-api/src/shipments.ts`, `shipments-list.ts`, `shipments-read.ts`.

**Thực hiện:**

1. Xác minh JWT Bearer `HS256`, yêu cầu claim `sub` là UUID.
2. Truy vấn `users` để kiểm tra vai trò và `is_active`.
3. Áp dụng quyền tạo Customer/Dispatcher; xác minh `customerId` là khách hàng hợp lệ.
4. Với danh sách, lọc `customer_id` theo `sub` của Customer và `driver_id` theo hồ sơ Driver. Trả `403` cho Driver thiếu hồ sơ.
5. Với chi tiết, xác minh quyền sở hữu hoặc quan hệ tài xế được gán; cho phép Dispatcher/Admin.

**Kiểm thử:** `SM-TC-01`, `SM-TC-02`, `SM-TC-04`, `SM-TC-08`, `SM-TC-11`.

**Hoàn thành khi:** Vai trò không có quyền không thể tạo hoặc xem dữ liệu ngoài phạm vi được cấp; lỗi được trả bằng mã 401/403 thích hợp.

**Giới hạn thay đổi:** Không thêm API login/cấp JWT; không dùng quyền gửi từ client.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### SM-T03 – Tạo vận đơn trong PostgreSQL transaction

**Test Case hệ thống:** `TC-UC01-08`.

**Phụ thuộc:** SM-T01, SM-T02.

**Acceptance Criteria:** `SM-AC-04`, `SM-AC-05`.


**Phạm vi:** `SM-REQ-04`, `SM-REQ-05`.

**File chính:** `apps/core-api/src/shipments.ts`, `database/migrations/001_initial_schema.sql`.

**Thực hiện:**

1. Bắt đầu PostgreSQL transaction sau khi request được kiểm tra sơ bộ.
2. Ghi `shipments` với mã tracking duy nhất, địa chỉ và tọa độ PostGIS đúng thứ tự longitude/latitude.
3. Ghi `shipment_events` với `SHIPMENT_CREATED`, `from_status = NULL`, `to_status = CREATED`.
4. Ghi `outbox_messages` theo `shipment.created`, `schemaVersion = 1`, `shipmentVersion = 0`.
5. Chỉ trả `201` sau COMMIT; ROLLBACK khi bất kỳ thao tác ghi nào thất bại.

**Kiểm thử:** `SM-TC-05`, `SM-TC-06`, `SM-TC-07`.

**Hoàn thành khi:** Có đúng một bản ghi hợp lệ tại mỗi bảng cho một lệnh tạo mới; không có dữ liệu một phần khi lỗi.

**Giới hạn thay đổi:** Không tạo migration, bảng hoặc thay đổi routing key khi chưa phê duyệt.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### SM-T04 – Bảo đảm Idempotency khi tạo vận đơn

**Test Case hệ thống:** `TC-UC01-05`.

**Phụ thuộc:** SM-T03.

**Acceptance Criteria:** `SM-AC-06`.


**Phạm vi:** `SM-REQ-06`.

**File chính:** `apps/core-api/src/shipments.ts`, `database/migrations/001_initial_schema.sql`.

**Thực hiện:**

1. Yêu cầu `Idempotency-Key` không rỗng, độ dài tối đa 128.
2. Tính `requestHash` SHA-256 từ người thực hiện, Customer hiệu lực và nội dung request đã chuẩn hóa.
3. Sử dụng PostgreSQL transaction advisory lock cho cùng khóa trước khi tra cứu sự kiện.
4. Retry cùng khóa/cùng hash phải trả đúng vận đơn trước đó; trùng khóa/khác hash phải trả `409`.
5. Kiểm tra hai request đồng thời cùng khóa và bảo vệ ràng buộc UNIQUE ở database.

**Kiểm thử:** `SM-TC-06`, `SM-TC-09`, `SM-TC-10`.

**Hoàn thành khi:** Retry hoặc request đồng thời không tạo thêm vận đơn, event hay Outbox trùng lặp.

**Giới hạn thay đổi:** Không bỏ advisory lock và unique idempotency; không thay đổi semantics HTTP 201 khi retry.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### SM-T05 – Truy vấn danh sách có phân quyền, lọc và phân trang

**Phụ thuộc:** SM-T02.

**Acceptance Criteria:** `SM-AC-07`, `SM-AC-08`, `SM-AC-10`.


**Phạm vi:** `SM-REQ-07`, `SM-REQ-08`, `SM-REQ-10`.

**File chính:** `apps/core-api/src/shipments-list.ts`.

**Thực hiện:**

1. Xác thực, phân quyền và kiểm tra `status`, `limit`, `offset`.
2. Dùng cùng bộ lọc cho `COUNT(*)` và truy vấn trang.
3. Áp dụng `ORDER BY created_at DESC, id DESC` và `LIMIT/OFFSET`.
4. Trả `data`, `total`, `limit`, `offset` và `role` từ DB. Kiểm tra trang rỗng vẫn giữ `role` và `total` trước phân trang.

**Kiểm thử:** `SM-TC-08`, `SM-TC-12`, `SM-TC-13`.

**Hoàn thành khi:** Danh sách đúng quyền, đúng thứ tự; giá trị total không phụ thuộc số bản ghi của một trang.

**Giới hạn thay đổi:** Không tự thêm endpoint hoặc query parameter ngoài OpenAPI.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### SM-T06 – Truy vấn chi tiết với quyền truy cập đối tượng

**Phụ thuộc:** SM-T02.

**Acceptance Criteria:** `SM-AC-09`, `SM-AC-10`.


**Phạm vi:** `SM-REQ-09`, `SM-REQ-10`.

**File chính:** `apps/core-api/src/shipments-read.ts`, `apps/core-api/src/shipments.ts` (`readShipment`).

**Thực hiện:**

1. Kiểm tra `shipmentId` UUID và sự tồn tại của vận đơn.
2. Áp dụng quyền của Customer, Driver được phân công, Dispatcher, Admin.
3. Tái sử dụng mapping `readShipment` để trả cấu trúc dữ liệu nhất quán.
4. Trả `400` khi UUID sai, `404` khi không tìm thấy và `403` khi không có quyền.

**Kiểm thử:** `SM-TC-11`, `SM-TC-12`.

**Hoàn thành khi:** Trả đúng thông tin cho người được quyền và không làm lộ vận đơn khác.

**Giới hạn thay đổi:** Không trả dữ liệu vận đơn ngoài quyền; không thay đổi mapping Shipment chung.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### SM-T07 – Kiểm thử tích hợp, hồi quy và hợp đồng API

**Phụ thuộc:** SM-T03, SM-T04, SM-T05, SM-T06.

**Acceptance Criteria:** `SM-AC-01` đến `SM-AC-10`.


**Phạm vi:** `SM-REQ-01`–`SM-REQ-10`.

**File cần tạo/điều chỉnh:** Kiểm thử tự động trong `apps/core-api/test/` theo cách tổ chức hiện có; các file API/feature contract khi được phê duyệt thay đổi.

**Thực hiện:**

1. Chuẩn bị PostgreSQL/PostGIS bằng migration thật; seed các tài khoản Customer, Dispatcher, Driver và Admin cùng vận đơn mẫu.
2. Triển khai các ca kiểm thử trong mục 3; đảm bảo isolation và cleanup dữ liệu test.
3. Kiểm tra response body, mã HTTP và dữ liệu lưu tại `shipments`, `shipment_events`, `outbox_messages`.
4. Kiểm tra transaction rollback, retry đồng thời và quyền truy cập đối tượng.
5. Chạy `npm test` và `npm run build` tại `apps/core-api`; chạy kiểm thử tích hợp trên dịch vụ database phù hợp.

**Hoàn thành khi:** Tất cả ca kiểm thử feature được thực thi đạt yêu cầu, build thành công, API không thay đổi ngoài thiết kế.

**Giới hạn thay đổi:** Dùng test database riêng. Không sửa dữ liệu thật hoặc CI để bỏ qua test lỗi.

**Xác minh bằng lệnh (tại `apps/core-api`):**

```powershell
npm run build
npm test
# Sau khi tạo test tích hợp và test DB:
npx tsx --test test/shipments.integration.ts
```

**Bằng chứng nghiệm thu:** Kết quả trả về/DB hoặc assertion tự động tương ứng với AC; ghi nhận lệnh thực sự chạy và kết quả, không mặc định PASS.

### SM-T08 – Kiểm chứng tra cứu gợi ý địa chỉ

Đối chiếu `SM-REQ-11` và `SM-AC-11` với [OpenAPI](../../api/openapi.yaml). Dùng `apps/core-api/test/geocoding.integration.ts` để kiểm tra quyền, tọa độ và kết quả tra cứu bằng mock provider. Kiểm tra POST tạo vận đơn vẫn commit đúng shipment, lịch sử và Outbox khi geocoding tắt, lỗi hoặc timeout. Dùng fixture PostgreSQL/PostGIS cô lập.

## 4. Bộ Test Cases của feature

| Mã | Điều kiện và thao tác | Kết quả mong đợi | Acceptance Criteria |
|---|---|---|---|
| `SM-TC-01` | Customer đang hoạt động tạo vận đơn hợp lệ bằng JWT của mình | `201`; `customerId` bằng `sub` của JWT; `CREATED` | `SM-AC-01` |
| `SM-TC-02` | Dispatcher tạo cho Customer đang hoạt động | `201`, đúng `customerId` được chỉ định | `SM-AC-02` |
| `SM-TC-03` | Thiếu trường; sai kiểu; tọa độ ngoài miền; trọng lượng không dương; thuộc tính không khai báo | `400`; không INSERT | `SM-AC-03` |
| `SM-TC-04` | Customer truyền `customerId`; Dispatcher không truyền/khách hàng không hợp lệ; Driver gọi create | `400` hoặc `403` phù hợp; không INSERT | `SM-AC-03` |
| `SM-TC-05` | Tạo vận đơn hợp lệ, kiểm tra response và bảng `shipments` | `trackingCode` unique, `driverId=null`, `version=0`, `lateRisk=false` | `SM-AC-04` |
| `SM-TC-06` | Gửi lặp cùng key và nội dung | Cùng vận đơn, một shipment/event/outbox | `SM-AC-05`, `SM-AC-06` |
| `SM-TC-07` | Gây lỗi INSERT history hoặc Outbox trước COMMIT | Rollback toàn bộ thao tác tạo | `SM-AC-05` |
| `SM-TC-08` | Hai Customer, các Driver, Dispatcher và Admin gọi GET danh sách | Customer và Driver chỉ thấy đơn trong phạm vi. Thiếu profile `403`. Có profile nhưng chưa có đơn `200` trang rỗng. Dispatcher/Admin thấy toàn hệ thống | `SM-AC-07`, `TC-UC01-10` |
| `SM-TC-09` | Gửi cùng key nhưng thay body hoặc actor | `409 IDEMPOTENCY_CONFLICT`, không INSERT mới | `SM-AC-06` |
| `SM-TC-10` | Hai POST đồng thời cùng key và payload | Một vận đơn được tạo, hai lần gọi nhận cùng kết quả logic | `SM-AC-06` |
| `SM-TC-11` | GET chi tiết bằng Customer chủ sở hữu, Customer khác, Driver được gán và người không được gán | Được phép `200`; trái quyền `403`; UUID sai `400`; không tồn tại `404` | `SM-AC-09` |
| `SM-TC-12` | Đọc create/list/detail, đối chiếu DTO và tọa độ | Đúng schema, longitude/latitude không đảo, timestamp ISO | `SM-AC-10` |
| `SM-TC-13` | Lọc trạng thái, phân trang, truy vấn limit/offset sai | Đúng filter/total/order/pagination; sai tham số `400` | `SM-AC-08` |
| `SM-TC-14` | Mock lookup thành công và khi provider không khả dụng | Gợi ý địa chỉ hoặc lỗi đúng contract. POST với địa chỉ/tọa độ nhập trực tiếp vẫn hoạt động | `SM-AC-11`, `TC-UC01-11` |

### 4.1. Dữ liệu kiểm thử cơ sở

- `C1`, `C2`: hai tài khoản `CUSTOMER` đang hoạt động, UUID khác nhau.
- `D1`: tài khoản `DISPATCHER` đang hoạt động.
- `R1`: tài khoản `DRIVER` có bản ghi `drivers`, được phân công cho một vận đơn.
- `A1`: tài khoản `ADMIN` đang hoạt động.
- `S1`, `S2`: vận đơn thuộc hai Customer khác nhau; thêm đủ dữ liệu cho nhiều trạng thái và nhiều trang danh sách.
- Một JWT hợp lệ theo từng tài khoản, một JWT hết hạn và một JWT có subject không hợp lệ.

### 4.2. Kiểm tra dữ liệu sau mỗi thao tác ghi

```sql
SELECT id, tracking_code, customer_id, driver_id,
       current_status, version, late_risk
FROM shipments
WHERE id = $1;

SELECT event_id, shipment_id, idempotency_key,
       event_type, from_status, to_status, payload
FROM shipment_events
WHERE shipment_id = $1;

SELECT shipment_id, event_type, routing_key, payload
FROM outbox_messages
WHERE shipment_id = $1;
```

Các truy vấn trên dùng placeholder `$1` trong chương trình kiểm thử hoặc DB client hỗ trợ binding; không phải câu lệnh có thể dán nguyên vào `psql` khi chưa thay tham số.

## 5. Điều kiện hoàn thành feature

1. `SM-REQ-01`–`SM-REQ-10` đáp ứng toàn bộ `SM-AC-01`–`SM-AC-10`.
2. `SM-TC-01`–`SM-TC-14` được kiểm thử với dữ liệu và quyền phù hợp, bao gồm retry đồng thời, rollback và lookup địa chỉ độc lập với POST tạo vận đơn.
3. REST API giữ nguyên contract `POST/GET /api/v1/shipments`, `GET /api/v1/shipments/{shipmentId}`.
4. Dữ liệu `shipments`, `shipment_events`, `outbox_messages` được ghi nhất quán; không tạo bản ghi trùng khi retry.
5. Build và bộ test liên quan thành công; không gây hồi quy phân công, cập nhật trạng thái và Outbox Publisher.

## 6. Nguyên tắc giao task cho AI

Với từng task, yêu cầu AI: (1) chỉ ra các file/hành vi đã tồn tại, (2) đề xuất diff nhỏ nhất, (3) nêu test bao phủ từng AC, (4) chỉ sửa sau khi được giao thực thi, (5) báo cáo đầy đủ kết quả test và các khác biệt giữa contract, design và code. Task không mặc nhiên yêu cầu xây dựng lại toàn bộ feature.


## SM-SEARCH-TASK — Tìm kiếm/phân trang phục vụ UI được duyệt

**Yêu cầu/AC:** `SM-SEARCH-REQ-01/02`, `SM-SEARCH-AC-01/02/03`. Phụ thuộc: auth và endpoint list hiện hành. Phạm vi được người dùng mở rộng Backend để hỗ trợ UI; không sửa nghiệp vụ core.

**File:** `apps/core-api/src/list-search.ts`, `dispatch.ts` hoặc `shipments-list.ts`; OpenAPI/API Documentation; ba spec tương ứng; Frontend DriverPicker, hook phân trang, SearchForm và các màn dùng danh sách; tests `list-search.test.ts`, `list-search.integration.ts`, các regression Dispatch/Shipment/ETA và UI.

**Thực hiện:** kiểm tra endpoint/quyền hiện có; thêm query bounded/literal trước total/page; giữ final read ETA filter; thay dropdown dài bằng tìm kiếm/phân trang server; giữ body/idempotency/version của lệnh ghi; kiểm thử dữ liệu ngoài trang đầu, quyền, query sai, stale response và request/DOM hữu hạn.

**Kiểm chứng:** Core build, unit, typecheck integration; `npx tsx --test --test-concurrency=1 test/list-search.integration.ts test/dispatch.integration.ts test/shipments.integration.ts test/shipment-eta-resolver.integration.ts` với DB test biệt lập. Frontend lint/build/test và Chromium desktop/mobile bốn vai trò. Điều kiện hoàn thành: AC đúng, không có thay đổi nghiệp vụ ghi, báo rõ giới hạn hiệu năng và kết quả thực chạy trong báo cáo riêng.

## D2.5b.4h.5 · F03

Bổ sung tham số tùy chọn trong API và đường gọi từ `App.tsx`. Kiểm thử trang đầu và trang kế, bộ lọc, quyền, thứ tự mặc định và mốc ETA mới hơn.

## D2.5c.2 — Azure Maps location selection

Requirement/AC: SM-REQ-11, SM-AC-MAPS-01; depends on the shared Azure presentation module (LT-AC-MAPS-01). Files: `LocationPicker.tsx`, `ProviderTileLayer.tsx`, `azure-map-layer.ts`, `external-providers.ts`.

Verify tile and attribution behavior, no reverse-geocoding requests in Cloud Azure mode, form manual entry for all three provider modes, and map interaction in the focused Chromium test. Reuse `LocationPicker.test.tsx`, `CreateShipmentForm.test.tsx` and the Maps tests. Completion requires manual valid shipment submission to remain available in the mocked failure scenario.
