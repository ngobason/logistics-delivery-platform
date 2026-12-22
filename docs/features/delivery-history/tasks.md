# Delivery History – Công việc triển khai và kiểm thử (UC06)

## 1. Nguyên tắc thực hiện

Đọc `AGENTS.md`, `requirements.md`, `design.md`, FRD UC06, API Documentation, OpenAPI và mã nguồn/tests trên **nhánh hiện hành** trước khi chọn task. Một task chỉ sửa những phần chưa đáp ứng, không viết lại hành vi đã đúng; nếu yêu cầu chỉ là review, không thay đổi file. Không tự commit/push/merge.

- Giữ nguyên hợp đồng `GET /api/v1/shipments/{shipmentId}/history`, định dạng response, phân quyền, trạng thái nghiệp vụ và ràng buộc của PostgreSQL.
- Không tự bổ sung REST endpoint cho lịch sử GPS, sửa OpenAPI, migration, Event Contract hay kiến trúc GPS Processing. Thay đổi hợp đồng/tích hợp cần được thống nhất trước với chủ sở hữu thành phần liên quan.
- `shipment_events` và `driver_location_history` là hai tập dữ liệu khác nhau. Lịch sử nghiệp vụ được đọc qua `/history`; lịch sử GPS phải được truy vết theo hợp đồng đã duyệt, không trộn hai loại response.
- Mỗi task phải xác định test và kết quả quan sát được. Tài liệu `Test-Cases.md` quy định test case, không chứng minh rằng test tự động đã tồn tại hoặc đã PASS.
- `apps/core-api/test/delivery-history.integration.ts` là **file test dự kiến**, chỉ tạo khi cần. Không đổi các file migration hoặc source thuộc GPS Processing/Tracking chỉ để làm test dễ hơn.

## 2. Quan hệ phụ thuộc

```mermaid
flowchart TD
    T1[DH-TASK-01 Contract và đầu vào] --> T2[DH-TASK-02 JWT và quyền đối tượng]
    T2 --> T3[DH-TASK-03 Query, phân trang và thứ tự]
    T3 --> T4[DH-TASK-04 Ánh xạ sự kiện và reason]
    T4 --> T5[DH-TASK-05 Tính bất biến của dữ liệu]
    T2 --> T6[DH-TASK-06 API integration và lỗi]
    T4 --> T6
    T5 --> T6
    T5 --> T7[DH-TASK-07 Truy vết lịch sử GPS]
    T6 --> T8[DH-TASK-08 Kiểm chứng và review tổng hợp]
    T7 --> T8
```

## 3. Danh sách task

### DH-TASK-01 – Xác định API contract, đầu vào và response

**Yêu cầu:** `DH-REQ-03`, `DH-REQ-04`, `DH-REQ-06`, `DH-REQ-11`.

**Acceptance Criteria:** `DH-AC-04`, `DH-AC-06`, `DH-AC-08`.

**Phụ thuộc:** Không.

**File liên quan:** `apps/core-api/src/shipments-history.ts`, `apps/core-api/src/server.ts`; `docs/api/openapi.yaml` và `docs/api/API-Documentation.md` (chỉ đọc).

**Thực hiện:**

1. Kiểm tra route `GET /api/v1/shipments/:shipmentId/history` đã được mount một lần trong `server.ts`.
2. Đối chiếu `shipmentId` là UUID; `limit` mặc định 20 và 1–100; `offset` mặc định 0 và 0–2147483647. Query sai kiểu/ngoài giới hạn phải trả 400.
3. Đối chiếu response `{shipmentId, events, total, limit, offset}` với OpenAPI, không tự thêm trường hoặc API mới.
4. Bổ sung kiểm thử input và trang rỗng nếu chưa được bao phủ; ghi nhận khác biệt contract trước khi đề xuất thay đổi.

**Kiểm thử:** `DH-TC-ID-01`, `DH-TC-PAGE-01`, `DH-TC-EMPTY-01`.

**Lệnh kiểm tra (tại `apps/core-api`):** `npm run build`; chạy `npm run test:integration` chỉ khi đã có test integration và PostgreSQL thử nghiệm được khởi tạo.

**Giới hạn thay đổi:** Không tự sửa OpenAPI; không đổi định dạng JSON/status code của API công khai.

**Hoàn thành khi:** Route, validation, response và lỗi đầu vào khớp contract; các phép kiểm thử tương ứng có kết quả được ghi nhận.

### DH-TASK-02 – JWT, RBAC và quyền theo đối tượng vận đơn

**Yêu cầu:** `DH-REQ-01`, `DH-REQ-02`, `DH-REQ-03`, `DH-REQ-11`.

**Acceptance Criteria:** `DH-AC-01`, `DH-AC-02`, `DH-AC-03`, `DH-AC-04`.

**Phụ thuộc:** `DH-TASK-01`.

**File liên quan:** `apps/core-api/src/shipments-history.ts`; `apps/core-api/test/delivery-history.integration.ts` (dự kiến).

**Thực hiện:**

1. Xác minh JWT HS256, `sub` UUID, tài khoản đang hoạt động; không lấy vai trò từ request body hoặc query.
2. Kiểm tra `CUSTOMER` chỉ được xem shipment của mình; `DRIVER` chỉ được xem shipment có `drivers.user_id` tương ứng; `DISPATCHER`/`ADMIN` được xem theo contract.
3. Đối chiếu `401` khi token/user lỗi, `403` khi không có quyền, `404` khi vận đơn không tồn tại, `400` khi path UUID sai.
4. Bổ sung tests đối với C1/C2, D1/D2, Dispatcher, Admin, JWT hết hạn hoặc user bị vô hiệu hóa khi cần.

**Kiểm thử:** `TC-UC06-01`, `TC-UC06-04`, `DH-TC-AUTH-01`, `DH-TC-ID-01`.

**Lệnh kiểm tra:** `npm run build`, `npm test`; `npm run test:integration` khi có fixtures và DB test.

**Giới hạn thay đổi:** Không sửa role matrix, JWT secret scheme, tài khoản hoặc điều kiện phân quyền của feature khác.

**Hoàn thành khi:** Actor hợp lệ đọc được đúng vận đơn; mọi actor không đủ quyền bị chặn trước khi dữ liệu lịch sử được trả về.

### DH-TASK-03 – Phân trang và truy vấn lịch sử đúng thứ tự

**Yêu cầu:** `DH-REQ-04`, `DH-REQ-05`, `DH-REQ-06`.

**Acceptance Criteria:** `DH-AC-05`, `DH-AC-06`, `DH-AC-07`, `DH-AC-08`.

**Phụ thuộc:** `DH-TASK-02`.

**File liên quan:** `apps/core-api/src/shipments-history.ts`, `database/migrations/001_initial_schema.sql` (chỉ đọc), `apps/core-api/test/delivery-history.integration.ts` (dự kiến).

**Thực hiện:**

1. Kiểm tra `COUNT(*)` có điều kiện `shipment_id` đúng và không phụ thuộc trang.
2. Kiểm tra `SELECT ... FROM shipment_events WHERE shipment_id = $1 ORDER BY occurred_at ASC, event_id ASC LIMIT $2 OFFSET $3`.
3. Dùng dữ liệu thử nghiệm có tối thiểu năm event, hai event trùng timestamp, offset vượt total; không đưa dữ liệu của vận đơn khác vào trang.
4. Kiểm tra việc thêm event đồng thời không bị mô tả sai thành bảo đảm snapshot-consistent giữa hai truy vấn COUNT/SELECT độc lập.

**Kiểm thử:** `TC-UC06-01`, `TC-UC06-02`, `DH-TC-ORDER-01`, `DH-TC-PAGE-01`, `DH-TC-EMPTY-01`.

**Lệnh kiểm tra:** `npm run build`; `npm run test:integration` khi đã tạo integration test riêng và có DB test.

**Giới hạn thay đổi:** Không thêm index hoặc thay đổi transaction isolation khi chưa có bằng chứng cần thiết và quyết định schema.

**Hoàn thành khi:** Thứ tự xác định, phân trang đúng, trang rỗng hợp lệ, total khớp dữ liệu cố định của testcase.

### DH-TASK-04 – Ánh xạ sự kiện và lý do giao thất bại

**Yêu cầu:** `DH-REQ-05`, `DH-REQ-06`, `DH-REQ-07`.

**Acceptance Criteria:** `DH-AC-07`, `DH-AC-09`.

**Phụ thuộc:** `DH-TASK-03`.

**File liên quan:** `apps/core-api/src/shipments-history.ts`; `apps/core-api/src/shipments.ts`, `dispatch.ts`, `status.ts` (đối chiếu, chỉ đọc); `apps/core-api/test/delivery-history.integration.ts` (dự kiến).

**Thực hiện:**

1. Đối chiếu sự kiện `SHIPMENT_CREATED`, `DRIVER_ASSIGNED`, `SHIPMENT_STATUS_CHANGED` từ các luồng ghi đã commit.
2. Kiểm tra ánh xạ `event_id`, `event_type`, `from_status`, `to_status`, `occurred_at.toISOString()` và `reason` đúng định dạng API.
3. Xác nhận `reason` chỉ lấy từ payload của `SHIPMENT_STATUS_CHANGED` khi `to_status='FAILED_DELIVERY'`; các sự kiện khác trả `null`.
4. Bổ sung các case thiếu reason (dữ liệu nguồn null), sự kiện khác có payload chứa `reason`, tạo/điều phối/trạng thái và timestamp chuẩn.

**Kiểm thử:** `TC-UC06-01`, `TC-UC06-03`, `DH-TC-ORDER-01`.

**Lệnh kiểm tra:** `npm run build`, `npm test`; test API/DB: `npm run test:integration` khi môi trường được chuẩn bị.

**Giới hạn thay đổi:** Không thay `shipment_events` schema, payload nguồn, trạng thái hay Outbox để phục vụ mapping.

**Hoàn thành khi:** Response phản ánh đúng sự kiện bền vững, lý do thất bại chính xác, không lộ nội dung payload ngoài các trường hợp đồng công khai.

### DH-TASK-05 – Bảo toàn lịch sử trước và sau thao tác đọc

**Yêu cầu:** `DH-REQ-08`, `DH-REQ-09`.

**Acceptance Criteria:** `DH-AC-10`, `DH-AC-11`.

**Phụ thuộc:** `DH-TASK-04`.

**File liên quan:** `apps/core-api/src/shipments-history.ts`; `apps/core-api/src/status.ts`, `dispatch.ts`, `shipments.ts`, `gps-processor.ts` (chỉ đối chiếu); `database/migrations/001_initial_schema.sql`, `002_gps_tracking.sql` (chỉ đọc).

**Thực hiện:**

1. Kiểm tra API History chỉ dùng truy vấn đọc và luôn release PostgreSQL client.
2. Tạo dữ liệu thử nghiệm bằng quy trình nghiệp vụ rồi chụp số lượng/event IDs của `shipment_events` và Outbox; gọi `/history` nhiều lần và đối chiếu không có tác động ghi.
3. Đối chiếu tính nguyên tử của sự kiện nghiệp vụ với transaction ghi trong Shipment/Dispatch/Status bằng các bài test riêng nếu có.
4. Đối chiếu `driver_location_history` trước/sau read và sau khi xử lý GPS hợp lệ đến muộn, không chỉnh dữ liệu gốc.

**Kiểm thử:** `DH-TC-READONLY-01`, `TC-UC06-05`.

**Lệnh kiểm tra:** `npm run build`; test đối chiếu DB thực hiện trên PostgreSQL/PostGIS thử nghiệm, `npm run test:integration` chỉ khi test có sẵn.

**Giới hạn thay đổi:** Không tái cấu trúc transaction của chức năng ghi hay sửa GPS Worker khi task chỉ liên quan History.

**Hoàn thành khi:** Không xuất hiện bản ghi/sự kiện mới do thao tác đọc; không biến đổi payload, thời gian, tọa độ hoặc Outbox đã commit.

### DH-TASK-06 – Kiểm thử API tích hợp, phân quyền và lỗi hạ tầng

**Yêu cầu:** `DH-REQ-01`, `DH-REQ-02`, `DH-REQ-03`, `DH-REQ-04`, `DH-REQ-06`, `DH-REQ-11`.

**Acceptance Criteria:** `DH-AC-01`, `DH-AC-02`, `DH-AC-03`, `DH-AC-04`, `DH-AC-05`, `DH-AC-06`, `DH-AC-08`, `DH-AC-13`.

**Phụ thuộc:** `DH-TASK-02`, `DH-TASK-04`, `DH-TASK-05`.

**File liên quan:** `apps/core-api/test/delivery-history.integration.ts` (dự kiến), `apps/core-api/src/shipments-history.ts` (chỉ sửa khi phát hiện thiếu); `apps/core-api/package.json` (chỉ đọc nếu script sẵn có).

**Thực hiện:**

1. Khởi tạo PostgreSQL test với C1/C2, D1/D2, Dispatcher, Admin, S1/S2 và các event đã được ghi; không dùng DB thật.
2. Gọi HTTP route thật, kiểm tra 200/400/401/403/404, dữ liệu mặc định/ngoài biên và không lộ sự kiện của shipment khác.
3. Kiểm tra lỗi 503 khi không thể mở DB pool và lỗi 500 khi truy vấn thất bại (giả lập một cách cô lập), cùng mã lỗi và cơ chế release client.
4. Kiểm tra lệnh thực thi/test suite hiện có trước khi tạo mới `delivery-history.integration.ts`; ghi nhận rõ các bước chưa thể chạy khi thiếu test DB.

**Kiểm thử:** `TC-UC06-01`, `TC-UC06-02`, `TC-UC06-04`, `DH-TC-AUTH-01`, `DH-TC-ID-01`, `DH-TC-PAGE-01`, `DH-TC-EMPTY-01`, `DH-TC-DB-01`.

**Lệnh kiểm tra (tại `apps/core-api`):**

```powershell
npm run build
npm test
# Chỉ khi có integration fixtures, PostgreSQL test và file *.integration.ts:
npm run test:integration
# Hoặc chạy một file integration cụ thể khi đã tạo:
npx tsx --test test/delivery-history.integration.ts
```

**Giới hạn thay đổi:** Không viết lại auth/module khác chỉ để tái sử dụng test; không chạy test phá hủy dữ liệu trên database người dùng.

**Hoàn thành khi:** Tất cả tình huống theo ma trận đã được kiểm thử, kết quả thực thi thực tế được ghi nhận; không gán PASS nếu test chưa chạy.

### DH-TASK-07 – Truy vết GPS History và ranh giới tích hợp GPS/Tracking

**Yêu cầu:** `DH-REQ-08`, `DH-REQ-09`, `DH-REQ-10`.

**Acceptance Criteria:** `DH-AC-10`, `DH-AC-11`, `DH-AC-12`.

**Phụ thuộc:** `DH-TASK-05`; dữ liệu GPS của feature GPS Processing phải có trong môi trường thử nghiệm.

**File liên quan:** `apps/core-api/src/gps-processor.ts`, `gps-contract.ts`, `tracking-routes.ts` (đối chiếu); `database/migrations/001_initial_schema.sql`, `002_gps_tracking.sql` (chỉ đọc); `apps/core-api/test/gps.integration.ts` (bài kiểm thử tích hợp GPS); `docs/api/openapi.yaml` (chỉ đọc).

**Thực hiện:**

1. Đọc lại cách GPS Processing ghi `driver_location_history`, `gps_processed_events` và duy trì vị trí mới nhất để xác nhận nguồn lịch sử bền vững.
2. Dùng các điểm của S1/D1 và S2/D2, gồm điểm đến muộn hợp lệ, để kiểm tra quan hệ `shipment_id`, `driver_id`, `recorded_at`, `sequence_number` và tọa độ PostGIS.
3. Kiểm tra không trộn dữ liệu chuyến giao khác; thao tác đọc không tạo điểm GPS, không cập nhật Redis/Outbox.
4. Nếu cần cung cấp lịch sử hành trình qua frontend hoặc REST công khai, lập đề xuất hợp đồng tích hợp và phân quyền riêng để nhóm phụ trách GPS/Tracking và nhóm dự án chấp thuận trước; không tự thêm endpoint hoặc sửa schema.

**Kiểm thử:** `TC-UC06-05`, `DH-TC-GPS-AUTH-01`, `DH-TC-READONLY-01`; có thể tận dụng bộ GPS integration hiện có để chuẩn bị dữ liệu nhưng không coi nó là test HTTP History.

**Lệnh kiểm tra:** `npm run build`; `npm run test:integration:gps` khi PostgreSQL/PostGIS, RabbitMQ và Redis của môi trường GPS test đã sẵn sàng; đối chiếu SQL cần DB test.

**Giới hạn thay đổi:** Không sửa code GPS, migration, Redis projection hoặc route Tracking; mọi thay đổi hợp đồng cần được duyệt và phối hợp với nhóm phụ trách GPS/Tracking.

**Hoàn thành khi:** Dữ liệu GPS lịch sử được truy vết đúng nguồn, không lẫn vận đơn/tài xế; các kiểm thử/đề xuất liên quan đường cung cấp dữ liệu công khai được xử lý theo quyết định tích hợp.

### DH-TASK-08 – Rà soát truy vết, bảo mật và nghiệm thu UC06

**Yêu cầu:** `DH-REQ-01`–`DH-REQ-11`.

**Acceptance Criteria:** `DH-AC-01`–`DH-AC-13`.

**Phụ thuộc:** `DH-TASK-06`, `DH-TASK-07`.

**File liên quan:** `docs/features/delivery-history/requirements.md`, `design.md`, `tasks.md`; `docs/requirements/FRD-Logistics-Delivery-Platform.md`, `docs/testing/Test-Cases.md`, `docs/api/API-Documentation.md`, `docs/api/openapi.yaml`; test/code có liên quan (chỉ đọc khi review).

**Thực hiện:**

1. Đối chiếu toàn bộ FR-UC06, AC-UC06 với mã DH-REQ/DH-AC, các task và Test Cases, không bỏ sót phạm vi lịch sử GPS.
2. Kiểm tra tính nhất quán về role, response shape, phân trang, mã lỗi, event mapping và nguồn GPS/PostGIS.
3. Kiểm tra các yêu cầu bảo mật/toàn vẹn theo NFR, sự không phụ thuộc Redis/RabbitMQ của History API; thu thập kết quả test thật và các giới hạn kiểm chứng.
4. Báo cáo các khác biệt với source/contract và phụ thuộc tích hợp GPS/Tracking; thay đổi contract cần được xem xét riêng trước khi chỉnh sửa.

**Kiểm thử:** `TC-UC06-01`–`TC-UC06-05`, các mã `DH-TC-*` được liệt kê trong ma trận; lệnh `npm run build`, `npm test` và các integration test phù hợp khi có đủ môi trường.

**Giới hạn thay đổi:** Không thay thế tài liệu bằng báo cáo tiến độ; không tự commit/push/merge hoặc thay đổi contract.

**Hoàn thành khi:** Tất cả Requirement/AC đều có task và test tương ứng; các điểm khác biệt được xử lý hoặc báo cáo, kết quả kiểm thử phản ánh đúng những gì đã chạy.

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Test ID |
|---|---|---|---|
| `DH-TASK-01` | `DH-REQ-03`, `04`, `06`, `11` | `DH-AC-04`, `06`, `08` | `DH-TC-ID-01`, `DH-TC-PAGE-01`, `DH-TC-EMPTY-01` |
| `DH-TASK-02` | `DH-REQ-01`, `02`, `03`, `11` | `DH-AC-01`, `02`, `03`, `04` | `TC-UC06-01`, `TC-UC06-04`, `DH-TC-AUTH-01` |
| `DH-TASK-03` | `DH-REQ-04`, `05`, `06` | `DH-AC-05`, `06`, `07`, `08` | `TC-UC06-01`, `TC-UC06-02`, `DH-TC-ORDER-01` |
| `DH-TASK-04` | `DH-REQ-05`, `06`, `07` | `DH-AC-07`, `09` | `TC-UC06-01`, `TC-UC06-03` |
| `DH-TASK-05` | `DH-REQ-08`, `09` | `DH-AC-10`, `11` | `DH-TC-READONLY-01`, `TC-UC06-05` |
| `DH-TASK-06` | `DH-REQ-01`, `02`, `03`, `04`, `06`, `11` | `DH-AC-01`, `02`, `03`, `04`, `05`, `06`, `08`, `13` | `TC-UC06-01`, `TC-UC06-02`, `TC-UC06-04`, `DH-TC-DB-01` |
| `DH-TASK-07` | `DH-REQ-08`, `09`, `10` | `DH-AC-10`, `11`, `12` | `TC-UC06-05`, `DH-TC-GPS-AUTH-01` |
| `DH-TASK-08` | `DH-REQ-01`–`11` | `DH-AC-01`–`13` | `TC-UC06-01`–`05`, `DH-TC-*` |

Các mã `DH-TC-*` là đề xuất kiểm thử chi tiết cho feature; mã `TC-UC06-01`–`TC-UC06-05` đã có trong `docs/testing/Test-Cases.md`.

## 5. Điều kiện nghiệm thu feature

1. Các tiêu chí `DH-AC-01`–`DH-AC-13` được kiểm chứng trên dữ liệu thử nghiệm đủ quyền, trạng thái và lịch sử sự kiện.
2. API `/history` giữ nguyên contract và không trả GPS; việc cung cấp GPS History cho người dùng chỉ được triển khai qua quyết định hợp đồng riêng.
3. Lịch sử nghiệp vụ đọc nhất quán theo quy tắc truy vấn, bảo vệ object-level access và không ghi dữ liệu.
4. Lịch sử GPS bảo toàn nguồn, tọa độ, thời điểm ghi nhận, thông tin vận đơn/tài xế; không dùng vị trí hiện tại thay lịch sử của chuyến giao đã kết thúc.
5. Các lệnh build/test có kết quả thực tế rõ ràng; test chưa tạo, chưa chạy hoặc môi trường chưa chuẩn bị không được ghi PASS.
6. Không có thay đổi API/Event/Database hay source ngoài phạm vi được phê duyệt.

## DH-TASK-INTEGRATION — Journey and live Tracking ETA

Requirements: FR-UC06-01/05/06, FR-ETA-03/05, FR-UC05-02/03/04/06/07. Acceptance: DH-AC-INTEGRATION-01–03.
Dependencies: committed GPS pipeline, shared shipment ETA helper, approved Journey contract in design.md.
Files: shipments-journey.ts, tracking-routes.ts, server.ts, journey-tracking.integration.ts, gps.integration.ts, OpenAPI and API Documentation.
Steps: register authorized cursor Journey route; use shared ETA for REST and SSE refresh; preserve GPS processing and subscriber semantics; exercise ordering, backfill, permissions, ETA and SSE regressions.
Verification: npm run build; npm run typecheck:integration:core; npm test; npm run test:integration:core; npm run test:integration:gps. Use isolated test services.
Done when corresponding HTTP/DB and SSE cases pass, contracts agree and actual results are reported separately.

## D2.5b.4h.5 · F02

Kiểm tra phiên bản tăng, giữ trang và hủy yêu cầu cũ. Gửi frame GPS, trùng/cũ và Rule ETA để xác nhận số lần đọc lịch sử.

Kiểm chứng R01 bằng SSE kết thúc với HTTP 500, phản hồi dưới phiên bản mục tiêu và phản hồi hợp lệ. Kiểm tra chi tiết, lịch sử và danh sách tự đồng bộ trong cùng workspace.
