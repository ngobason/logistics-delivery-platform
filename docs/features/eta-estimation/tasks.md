# ETA Estimation – Công việc triển khai và kiểm thử

## 1. Nguyên tắc triển khai

AI Coding Agent đọc `AGENTS.md`, `requirements.md`, `design.md`, FRD, API Documentation, Database Design và code/test của nhánh hiện hành trước khi sửa. Chỉ sửa phần chưa đáp ứng task được giao, không viết lại logic `evaluateLateDelivery()` hoặc route OSRM đã đúng. Tách việc **kiểm tra hiện trạng** khỏi việc **triển khai**; nếu người dùng chỉ yêu cầu audit thì không thay đổi file.

- **Nguồn cần đối chiếu:** `apps/core-api/src/late-delivery.ts`, `test/late-delivery.test.ts`; các cột Shipment ETA/hạn cam kết; GPS Processing/Tracking; UI route OSRM và `test/delivery-route.test.ts`.
- **Phạm vi triển khai ETA:** phép tính ETA backend, quy tắc chọn nguồn khoảng cách/vận tốc, trigger và cập nhật ETA tự động, các test ETA chuyên biệt.
- **Các quyết định phải xin phép trước khi ghi code:** phương pháp khoảng cách/hệ số hiệu chỉnh, tốc độ dự phòng và ngưỡng lọc mẫu, trigger tính lại, concurrency/persist, chính sách ETA cũ, đường kích hoạt Notification. Không tự thêm endpoint, RabbitMQ routing key, event payload, migration, RBAC hoặc trạng thái mới.
- `TC-ETA-01`–`TC-ETA-04` là mã từ Test Cases hệ thống; các mã `ETA-TC-*` là kịch bản test bổ sung dự kiến.
- Không tự commit/push/merge. Không chạy lệnh phá hủy dữ liệu hoặc sử dụng môi trường chứa dữ liệu thật để thử nghiệm.

**Phân định phạm vi C4.9.1c:** Mục 6 là kế hoạch AI-first read extension theo thiết kế được duyệt; không yêu cầu chạy lại hoặc triển khai lại các task rule/persistence/Journey lịch sử bên dưới. Trong phạm vi AI-first, không ghi ETA/late-risk, không thay GPS/Notification trigger và chỉ thêm hai metadata read đã chốt. C4.9.1c chỉ sửa tài liệu/hợp đồng; code/tests/build/training/Docker/WSL/cài dependencies và Git mutations không được thực hiện ở task này. Không dùng tasks làm bảng báo cáo tiến độ.

## 2. Quan hệ phụ thuộc

```mermaid
flowchart TD
    T1[ETA-TASK-01 Kiểm kê và chốt giao diện] --> T2[ETA-TASK-02 Dữ liệu GPS và dropoff]
    T2 --> T3[ETA-TASK-03 Khoảng cách]
    T2 --> T4[ETA-TASK-04 Vận tốc]
    T3 --> T5[ETA-TASK-05 Tính ETA]
    T4 --> T5
    T5 --> T6[ETA-TASK-06 Late assessment]
    T5 --> T7[ETA-TASK-07 Tích hợp lưu/đọc]
    T6 --> T7
    T5 --> T8[ETA-TASK-08 Giao diện và fallback]
    T7 --> T9[ETA-TASK-09 Integration và nghiệm thu]
    T8 --> T9
```

Task 03/04/07/09 có thể phụ thuộc quyết định được duyệt từ nhóm và nhóm phụ trách GPS/Tracking. Một task hoàn thành không đồng nghĩa các giao diện tích hợp chưa chốt đã được phép triển khai.

## 3. Danh sách task

### ETA-TASK-01 – Đối chiếu đặc tả, nguồn và quyết định kỹ thuật

**Yêu cầu:** `ETA-REQ-01`, `ETA-REQ-04`, `ETA-REQ-09`, `ETA-REQ-13`, `ETA-REQ-15`.

**Acceptance Criteria:** `ETA-AC-01`, `ETA-AC-05`, `ETA-AC-10`, `ETA-AC-14`, `ETA-AC-18` (xác minh ranh giới thiết kế, chưa thay thế test nghiệp vụ).

**Phụ thuộc:** Không.

**File liên quan:** `docs/features/eta-estimation/{requirements,design,tasks}.md`; `docs/requirements/FRD-Logistics-Delivery-Platform.md`; `docs/api/{API-Documentation.md,openapi.yaml,event-contract.md}`; `docs/database/Database-Design.md`; `apps/core-api/src/{shipments.ts,late-delivery.ts,tracking-routes.ts}`; `apps/frontend/src/{delivery-route.ts,use-delivery-route.ts}`.

**Thực hiện:**

1. Kiểm tra nhánh, `git status --short`, đọc các file có thật; xác nhận phiên bản GPS/Tracking đang có trên nhánh.
2. Phân biệt ETA nghiệp vụ với OSRM route tham khảo; chỉ ra các trường `estimatedDeliveryAt`, `promisedDeliveryAt`, `lateRisk`, `dropoff_geom` hiện có.
3. Lập danh sách các quyết định cần chốt: khoảng cách, vận tốc fallback, tính lại, ghi DB, giao diện UC07/UC08; xin xác nhận người phụ trách trước khi thay đổi contract.
4. Ghi kế hoạch thay đổi tối thiểu, danh sách file và các test dự kiến; không tự viết code nếu task chỉ là review.

**Kiểm thử:** Đối chiếu contract và định danh field/endpoint; mã `ETA-TC-INTEGRATION-01` chỉ có thể chạy sau khi chốt trigger.

**Lệnh kiểm tra:** `git status --short`; `cd apps/core-api; npm run build` khi môi trường đã có dependencies.

**Giới hạn:** Không tự sửa OpenAPI/Event Contract, migration hoặc GPS module.

**Hoàn thành khi:** Có bản đối chiếu ranh giới feature và các quyết định cần phê duyệt; không thêm endpoint/schema/event ngoài yêu cầu.

### ETA-TASK-02 – Kiểm tra tính hợp lệ, độ mới và quan hệ của dữ liệu GPS

**Yêu cầu:** `ETA-REQ-01`, `ETA-REQ-02`, `ETA-REQ-03`, `ETA-REQ-04`, `ETA-REQ-12`.

**Acceptance Criteria:** `ETA-AC-01`, `ETA-AC-02`, `ETA-AC-03`, `ETA-AC-04`, `ETA-AC-05`.

**Phụ thuộc:** `ETA-TASK-01`.

**File liên quan:** `apps/core-api/src/gps-contract.ts`, `gps-processor.ts`, `tracking-routes.ts`, `tracking-cache.ts`; `database/migrations/001_initial_schema.sql`, `002_gps_tracking.sql`; `apps/core-api/test/eta-estimation.test.ts` (dự kiến).

**Thực hiện:**

1. Chỉ lấy điểm đã được GPS Processing chấp nhận, kiểm tra `shipmentId`, `driverId`, `recordedAt`, `sequenceNumber` và sự phân công hiện hành.
2. Áp dụng kiểm tra tọa độ và stale theo Tracking (hiện > 30 giây); không sử dụng vị trí trước khi commit hoặc từ vận đơn khác.
3. Đọc `dropoff_geom` của Shipment; không dùng tọa độ giao từ input tùy ý thiếu quyền.
4. Viết test GPS thiếu/sai driver/stale/out-of-order và terminal; chứng minh điểm cũ không được dùng tạo ETA mới.

**Kiểm thử:** `TC-ETA-02`, `ETA-TC-AUTH-01`, `ETA-TC-ORDER-01`.

**Lệnh kiểm tra:** `npm run build`; `npm test`; sau khi có file mới: `npx tsx --test test/eta-estimation.test.ts`.

**Giới hạn:** Không đổi quy tắc `isNewer`, không thay pipeline RabbitMQ/Redis của nhóm phụ trách GPS/Tracking.

**Hoàn thành khi:** Chỉ vị trí đúng và đủ mới đi vào phép tính; lỗi đầu vào có kết quả xác định, không lộ dữ liệu.

### ETA-TASK-03 – Ước lượng khoảng cách còn lại

**Yêu cầu:** `ETA-REQ-04`, `ETA-REQ-05`, `ETA-REQ-07`.

**Acceptance Criteria:** `ETA-AC-05`, `ETA-AC-06`.

**Phụ thuộc:** `ETA-TASK-02`; nguồn khoảng cách/hệ số đã được duyệt.

**File liên quan:** Module ETA mới trong `apps/core-api/src/` (chọn đường dẫn khi triển khai); `database/migrations/001_initial_schema.sql` (chỉ đọc); `apps/frontend/src/delivery-route.ts` (chỉ đối chiếu); `apps/core-api/test/eta-estimation.test.ts` (dự kiến).

**Thực hiện:**

1. Thống nhất nguồn khoảng cách: geodesic PostGIS có hiệu chỉnh cấu hình, hoặc dịch vụ định tuyến có hợp đồng được duyệt; ghi rõ đơn vị mét.
2. Xây dựng phép ước lượng thuần, đầu vào là điểm GPS/đích hợp lệ; không diễn giải mặc định `ST_Distance` thành quãng đường đường bộ.
3. Xử lý cùng điểm, số âm, không hữu hạn, tọa độ bất hợp lệ, lỗi/timeout route provider (nếu được dùng).
4. Viết test với kết quả khoảng cách xác định và nguồn đầu vào được mock; không phụ thuộc Internet khi chạy unit test.

**Kiểm thử:** `TC-ETA-01`, `ETA-TC-DISTANCE-01`.

**Lệnh kiểm tra:** `npm run build`; `npm test`; `npx tsx --test test/eta-estimation.test.ts` sau khi tạo test.

**Giới hạn:** Không tự thêm phụ thuộc định tuyến ngoài, backend OSRM API hoặc hệ số ngầm định chưa được chốt.

**Hoàn thành khi:** Khoảng cách hữu hạn, không âm và có thể truy nguồn; lỗi không biến thành ETA giả.

### ETA-TASK-04 – Xác định vận tốc ước lượng và fallback

**Yêu cầu:** `ETA-REQ-06`, `ETA-REQ-07`.

**Acceptance Criteria:** `ETA-AC-07`, `ETA-AC-08`.

**Phụ thuộc:** `ETA-TASK-02`; chính sách tốc độ và dự phòng đã được duyệt.

**File liên quan:** `apps/core-api/src/gps-contract.ts`, `gps-processor.ts`; module ETA mới; `apps/core-api/test/eta-estimation.test.ts` (dự kiến).

**Thực hiện:**

1. Xác định cách chọn `speedKmh` hợp lệ từ GPS mới nhất, cách dùng lịch sử GPS tăng theo thời gian và khi nào sử dụng tốc độ dự phòng đã cấu hình.
2. Bảo đảm mọi giá trị dùng tính ETA đều `> 0` và hữu hạn; loại cặp GPS trùng thời gian hoặc mẫu không đủ tin cậy.
3. Kiểm tra tốc độ `null`, 0, âm, cực đoan, hai điểm cùng timestamp và không có fallback hợp lệ.
4. Viết test unit cho các đường quyết định; không mặc định tốc độ 0 thành tốc độ giao hàng tức thời.

**Kiểm thử:** `TC-ETA-01`, `TC-ETA-02`.

**Lệnh kiểm tra:** `npm run build`; `npm test`; `npx tsx --test test/eta-estimation.test.ts` khi file tồn tại.

**Giới hạn:** Không thay GPS Schema hoặc hard-code tốc độ mặc định chưa có căn cứ.

**Hoàn thành khi:** Có vận tốc hợp lệ hoặc kết quả không khả dụng rõ ràng; không chia cho 0.

### ETA-TASK-05 – Tính thời gian còn lại và mốc ETA

**Yêu cầu:** `ETA-REQ-07`, `ETA-REQ-08`.

**Acceptance Criteria:** `ETA-AC-08`, `ETA-AC-09`.

**Phụ thuộc:** `ETA-TASK-03`, `ETA-TASK-04`.

**File liên quan:** Module tính ETA mới và `apps/core-api/test/eta-estimation.test.ts` (dự kiến).

**Thực hiện:**

1. Tách hàm thuần nhận `(distanceMeters, speedKmh, now)` và trả duration + `estimatedDeliveryAt` hoặc kết quả không khả dụng; không gọi DB/Redis trong hàm.
2. Tính `(distanceMeters/1000)/speedKmh * 3600`, cộng duration vào `now` với quy tắc làm tròn đã duyệt.
3. Kiểm tra 0 m, distance lớn, speed nhỏ, không hữu hạn, thời điểm không hợp lệ; không sinh duration âm hoặc `NaN`/`Infinity`.
4. So sánh đầu ra với dữ liệu cố định trong Test Cases và lưu kết quả trung gian phục vụ kiểm thử.

**Kiểm thử:** `TC-ETA-01`, `TC-ETA-02`.

**Lệnh kiểm tra:** `npm run build`; `npm test`; `npx tsx --test test/eta-estimation.test.ts` sau khi viết.

**Giới hạn:** Không biến duration OSRM phía UI thành ETA backend; không ghi DB trong phép tính thuần.

**Hoàn thành khi:** Công thức và thời gian UTC đúng, xác định, có kiểm thử ranh giới.

### ETA-TASK-06 – Kết hợp đánh giá nguy cơ giao trễ (UC07)

**Yêu cầu:** `ETA-REQ-10`, `ETA-REQ-11`.

**Acceptance Criteria:** `ETA-AC-11`, `ETA-AC-12`, `ETA-AC-13`.

**Phụ thuộc:** `ETA-TASK-05`.

**File liên quan:** `apps/core-api/src/late-delivery.ts`, `apps/core-api/test/late-delivery.test.ts`; module ETA mới.

**Thực hiện:**

1. Đọc `evaluateLateDelivery()` hiện có và test đã viết; không tạo một bộ quy tắc `lateRisk` thứ hai.
2. Kiểm thử ETA trước/bằng/sau hạn, `now` trước/bằng/sau hạn, thiếu ETA, thiếu deadline và terminal.
3. Kết quả `lateRisk` và `isOverdue` phải độc lập; không tạo `currentStatus='LATE_RISK'`.
4. Với thông báo tự động, chỉ mô tả đầu ra cần bàn giao cho UC08, không tự phát event/routing key mới.

**Kiểm thử:** `TC-ETA-03`, `TC-ETA-04`, `TC-UC07-03`, `TC-UC07-04`.

**Lệnh kiểm tra:** `npm run build`; `npx tsx --test test/late-delivery.test.ts`; `npm test`.

**Giới hạn:** Không tự sửa semantics của hàm late assessment hoặc thêm field `isOverdue` vào REST API.

**Hoàn thành khi:** Logic trễ giữ nguyên các bất biến UC07, có test các ranh giới.

### ETA-TASK-07 – Tích hợp lưu và cung cấp ETA qua contract hiện hành

**Yêu cầu:** `ETA-REQ-09`, `ETA-REQ-12`, `ETA-REQ-14`, `ETA-REQ-15`.

**Acceptance Criteria:** `ETA-AC-10`, `ETA-AC-16`, `ETA-AC-17`.

**Phụ thuộc:** `ETA-TASK-05`, `ETA-TASK-06`; trigger/locking/chính sách dữ liệu cũ phải được duyệt.

**File liên quan:** `apps/core-api/src/shipments.ts`, `tracking-routes.ts`, `gps-processor.ts` (chỉ đối chiếu cho đến khi nhóm phụ trách GPS/Tracking thống nhất); module tích hợp ETA dự kiến; `apps/core-api/test/eta-estimation.integration.ts` (dự kiến); migration chỉ đọc.

**Thực hiện:**

1. Xác nhận cơ chế kích hoạt tính ETA và phạm vi cập nhật `estimated_delivery_at`, `late_risk` với nhóm/nhóm phụ trách GPS/Tracking; không dùng route đọc Tracking để tự ghi DB.
2. Thiết kế kiểm tra lại assignment, status, thời điểm GPS, đồng thời và retry trước khi cập nhật; không ghi ETA từ dữ liệu cũ.
3. Dùng cột hiện có; giữ `version`/Outbox/State Machine đúng hợp đồng và kiểm tra quyền truy cập khi đọc ETA.
4. Viết integration test cho update hợp lệ, GPS reorder, đổi tài xế, terminal, lỗi DB và quyền đọc; chạy với test DB riêng.

**Kiểm thử:** `ETA-TC-READ-01`, `ETA-TC-AUTH-02`, `ETA-TC-PERSIST-01`.

**Lệnh kiểm tra:** `npm run build`; `npm test`; khi có test và test DB: `npx tsx --test test/eta-estimation.integration.ts`.

**Giới hạn:** Không sửa schema, tự phát business event, đổi `version` hoặc ghi `late_risk` theo cách làm mất tính nhất quán; không tự merge nhánh GPS.

**Hoàn thành khi:** Đọc ETA đúng quyền; ghi ETA đúng dữ liệu mới nhất và không phá điều kiện đồng thời; integration test tương ứng đạt.

### ETA-TASK-08 – Giao diện ETA, tuyến tham khảo và trạng thái thiếu dữ liệu

**Yêu cầu:** `ETA-REQ-03`, `ETA-REQ-09`, `ETA-REQ-13`, `ETA-REQ-14`.

**Acceptance Criteria:** `ETA-AC-04`, `ETA-AC-10`, `ETA-AC-14`, `ETA-AC-15`, `ETA-AC-16`.

**Phụ thuộc:** `ETA-TASK-05`; để kiểm tra ETA đã lưu cần có `ETA-TASK-07`.

**File liên quan:** `apps/frontend/src/TrackingMap.tsx`, `delivery-route.ts`, `use-delivery-route.ts`; `apps/core-api/test/delivery-route.test.ts`; `apps/core-api/src/tracking-routes.ts` (chỉ đối chiếu).

**Thực hiện:**

1. Đối chiếu UI hiện có: `estimatedDeliveryAt` từ snapshot và `distanceMeters`/`durationSeconds` từ OSRM được hiển thị dưới hai ý nghĩa khác nhau.
2. Với GPS stale, thiếu vị trí, OSRM lỗi hoặc shipment terminal, không thể hiện giá trị tham khảo như ETA cập nhật mới.
3. Kiểm tra browser không tự gửi request cập nhật ETA hoặc thêm trường API; lỗi định tuyến không ảnh hưởng SSE/marker/status.
4. Bổ sung unit/UI test cho tuyến hợp lệ, timeout, không có điểm giao, stale và quyền đọc khi thích hợp.

**Kiểm thử:** `ETA-TC-UI-01`, `ETA-TC-UI-02`, `ETA-TC-READ-01`.

**Lệnh kiểm tra:** Trong `apps/core-api`: `npx tsx --test test/delivery-route.test.ts`. Trong `apps/frontend`: `npm run lint`, `npm run build`.

**Giới hạn:** Không thêm OSRM server-side, không ghi `estimated_delivery_at` từ client, không thay cách xác thực SSE.

**Hoàn thành khi:** Phân biệt rõ ETA nghiệp vụ và tuyến tham khảo; lỗi/thiếu dữ liệu có hành vi đúng và test phù hợp.

### ETA-TASK-09 – Kiểm thử tích hợp, truy vết và nghiệm thu

**Yêu cầu:** `ETA-REQ-01`–`ETA-REQ-15`.

**Acceptance Criteria:** `ETA-AC-01`–`ETA-AC-18`.

**Phụ thuộc:** `ETA-TASK-06`, `ETA-TASK-07`, `ETA-TASK-08`; các giao diện sang UC07/UC08/nhóm phụ trách GPS/Tracking được phê duyệt nếu triển khai.

**File liên quan:** `apps/core-api/test/eta-estimation.test.ts`, `eta-estimation.integration.ts` (dự kiến); test hiện có `late-delivery.test.ts`, `delivery-route.test.ts`; `docs/testing/Test-Cases.md`; bộ spec ETA/UC05/UC07/UC08.

**Thực hiện:**

1. Chạy phép thử công thức, stale, speed 0, timestamp, terminal, ETA/deadline và permission; thu thập kết quả thật, không đánh dấu trước.
2. Với giao diện tích hợp đã được duyệt, kiểm tra GPS → ETA → Shipment/Tracking → UC07, cùng tính không gửi lặp khi UC08 được kích hoạt.
3. Rà soát ảnh hưởng tới GPS Processing, Live Tracking, Delivery Exceptions, Notifications và Contract; báo sai lệch thay vì tự sửa hộ nhóm phụ trách GPS/Tracking.
4. Kiểm tra build, test riêng, integration khi có môi trường test, UI build/lint; lập báo cáo PASS/FAIL/chưa chạy, file sửa và rủi ro còn lại.
5. Kiểm tra ma trận Requirement → Acceptance Criteria → Task → Test; yêu cầu review trước khi commit/push/merge.

**Kiểm thử:** `TC-ETA-01`–`TC-ETA-04`, `ETA-TC-*`, `TC-UC07-03`–`TC-UC07-05`, test tracking liên quan.

**Lệnh kiểm tra:** `cd apps/core-api; npm run build; npm test`; test integration theo môi trường đã chuẩn bị: `npx tsx --test test/eta-estimation.integration.ts`. Với frontend: `cd apps/frontend; npm run lint; npm run build`.

**Giới hạn:** Không tự claim integration PASS từ unit test; không tự sửa contract hoặc triển khai Notifications chưa có.

**Hoàn thành khi:** Tất cả AC đã được kiểm chứng bằng test hoặc ghi rõ lý do chưa kiểm chứng; mọi thay đổi contract được phê duyệt; không có lỗi hồi quy đã biết thuộc phạm vi feature.

## 4. Ma trận truy vết

| Task | Requirements | Acceptance Criteria | Test IDs |
|---|---|---|---|
| `ETA-TASK-01` | `01`, `04`, `09`, `13`, `15` | `01`, `05`, `10`, `14`, `18` | Contract review, `ETA-TC-INTEGRATION-01` |
| `ETA-TASK-02` | `01`, `02`, `03`, `04`, `12` | `01`–`05` | `TC-ETA-02`, `ETA-TC-AUTH-01`, `ETA-TC-ORDER-01` |
| `ETA-TASK-03` | `04`, `05`, `07` | `05`, `06` | `TC-ETA-01`, `ETA-TC-DISTANCE-01` |
| `ETA-TASK-04` | `06`, `07` | `07`, `08` | `TC-ETA-01`, `TC-ETA-02` |
| `ETA-TASK-05` | `07`, `08` | `08`, `09` | `TC-ETA-01`, `TC-ETA-02` |
| `ETA-TASK-06` | `10`, `11` | `11`, `12`, `13` | `TC-ETA-03`, `TC-ETA-04` |
| `ETA-TASK-07` | `09`, `12`, `14`, `15` | `10`, `16`, `17` | `ETA-TC-READ-01`, `ETA-TC-AUTH-02`, `ETA-TC-PERSIST-01` |
| `ETA-TASK-08` | `03`, `09`, `13`, `14` | `04`, `10`, `14`, `15`, `16` | `ETA-TC-UI-01`, `ETA-TC-UI-02` |
| `ETA-TASK-09` | `01`–`15` | `01`–`18` | `TC-ETA-01`–`04`, `ETA-TC-*` |

Trong ma trận, các số ngắn (ví dụ `01`) là hậu tố của `ETA-REQ-*` hoặc `ETA-AC-*`, không phải mã toàn cục khác. Các task và test dự kiến không tự nói lên trạng thái triển khai của source.

## 5. Điều kiện nghiệm thu feature

1. Khoảng cách, vận tốc, thời gian còn lại và ETA hợp lệ, không âm, hữu hạn; dữ liệu thiếu/stale có xử lý không bịa kết quả.
2. `lateRisk`/`isOverdue` khớp UC07, không có trạng thái `LATE_RISK` hoặc thông báo mới trái contract.
3. Không có nguy cơ ghi đè bằng GPS cũ hoặc kết quả tính trước khi đổi tài xế; quyền đọc ETA bảo toàn.
4. Frontend chỉ trình bày OSRM làm tuyến tham khảo; tracking không mất khi OSRM lỗi.
5. Test được chạy và báo cáo trung thực, các điểm tích hợp chưa thống nhất được phê duyệt trước khi sửa code, mọi file và contract liên quan được review.

## ETA-TASK-INTEGRATION — Journey and live Tracking ETA

Requirements: FR-UC06-01/05/06, FR-ETA-03/05, FR-UC05-02/03/04/06/07. Acceptance: ETA-AC-INTEGRATION-01–03.
Dependencies: committed GPS pipeline, shared shipment ETA helper, approved Journey contract in design.md.
Files: shipments-journey.ts, tracking-routes.ts, server.ts, journey-tracking.integration.ts, gps.integration.ts, OpenAPI and API Documentation.
Steps: register authorized cursor Journey route; use shared ETA for REST and SSE refresh; preserve GPS processing and subscriber semantics; exercise ordering, backfill, permissions, ETA and SSE regressions.
Verification: npm run build; npm run typecheck:integration:core; npm test; npm run test:integration:core; npm run test:integration:gps. Use isolated test services.
Done when corresponding HTTP/DB and SSE cases pass, contracts agree and actual results are reported separately.

## 6. C4.9.1c — Proposed AI-first implementation and focused verification

Các task sau chỉ thực hiện trong phạm vi implementation được giao. C4.9.2 duyệt D-ETA-DURATION (design 8.3): AI duration 0–7200 giây inclusive, không clamp/cap rule, và chỉ triển khai mode parsing/core resolver cùng unit tests. Cache, single-flight, batching và REST/SSE chờ C4.9.3; timeout vẫn 50 ms đến phép đo C4.9.5. Test IDs bên dưới là tiêu chí, không phải kết quả đã chạy. Ví dụ viết tắt: requirement `AI-01` là `ETA-AI-REQ-01`; AC `AI-AC-01` là `ETA-AI-AC-01`.

### ETA-AI-TASK-01 — Configuration and public resolution policy

- **Requirements / AC:** AI-01/02/03/09; AI-AC-01/02/03.
- **Dependencies:** Implementation approval for assigned scope; D-ETA-DURATION approved by C4.9.2 as AI 0–7200 seconds inclusive; existing frozen client/service retained.
- **Files:** `apps/core-api/src/ai-eta-config.ts`, `ai-eta-shadow.ts`, `server.ts`; `.env.example`, `compose.ai-eta.yaml`; `test/ai-eta-client.test.ts`, `test/ai-eta-shadow.test.ts`; new resolver unit test in task 02.
- **Steps:** Add exact mode precedence/legacy behavior and sanitized diagnostics; retain 50 ms/1 defaults and existing bounded validation; keep deployment timezone Asia/Ho_Chi_Minh. Isolate feature conversion/runtime client ownership so rule/shadow/ai-first share policy without calling AI twice. Add pure AI arrival validation with approved duration boundary, recordedAt anchor and zero/past/overflow rejection; preserve rule formula.
- **Verification:** ETA-AI-TC-CONFIG/RESOLVE/ANCHOR; explicit mode vs legacy matrix, missing/invalid active settings, success/fallback without same-request retry; exact at/above approved duration and rounding boundaries.
- **Done when:** Mode behavior and deterministic time/validation tests agree with requirements; no inference or public metadata changes in command paths.

### ETA-AI-TASK-02 — Bounded resolver, cache and single-flight

- **Requirements / AC:** AI-02/03/04/05/06; AI-AC-02/03/04/05/09.
- **Dependencies:** Task 01; duration policy approved.
- **Files:** new `apps/core-api/src/shipment-eta-resolver.ts`, existing `shipment-eta.ts`, `ai-eta-shadow.ts`; new `apps/core-api/test/shipment-eta-resolver.test.ts`.
- **Steps:** Build one process-owned resolver using the existing HTTP client. Retain rule-only helper for transactional GPS. Materialize identity and features; implement success LRU <=1000 entries, TTL <=5 s/GPS validity/arrival, cap <=100 unique pending observations and <=1000 waiter registrations. Register flights per observation before ordered batches <=100; reject capacity immediately. Handle mixed hit/join/miss and independent waiter deadlines/cancellation, no failure caching. Preserve client transport cleanup slot protection; close cancels owned work and prevents late publication.
- **Verification:** ETA-AI-TC-CONCURRENCY/FRESHNESS/LIFECYCLE using injected clock/client: cache expiry/eviction, keys change on assignment/version/destination/GPS/model/timezone, batch order, List-flight joined by Detail/SSE, partial cancellation, saturation, timeout and recovery. Assert finite registry/counter/timer bounds and no unhandled rejection.
- **Done when:** One inference per identity per process while shared; failures release resolver state; shutdown is bounded; input invalid/stale produces null rather than cached/stored fallback.

### ETA-AI-TASK-03 — Authorized REST and SSE integration

- **Requirements / AC:** AI-04/06/07/08; AI-AC-04/06/08/09.
- **Dependencies:** Tasks 01–02; current tracking-routes.ts must exist in the working branch.
- **Files:** `apps/core-api/src/shipments-list.ts`, `shipments-read.ts`, `tracking-routes.ts`, `server.ts`; new `apps/core-api/test/shipment-eta-resolver.integration.ts`, existing `test/journey-tracking.integration.ts`, `test/ai-eta-shadow.test.ts`.
- **Steps:** Authenticate/authorize all inputs before cache/inference. Read and release connections before AI await; use batched final identity/authorization recheck after awaited inference and revalidate GPS at publication. Calculate rule/overdue at one final response evaluation time. Integrate initial/scheduled ai-first SSE through same resolver. Preserve synchronous GPS push/emit/ACK; guard stream generation, assignment/version, terminal, expiry and disconnect; clear expired/ineligible ETA and retain original ETA observation metadata on newer location pushes.
- **Verification:** ETA-AI-TC-FRESHNESS/SSE/INVARIANTS/LIFECYCLE with HTTP/PostGIS fixtures and fake inference: unauthorized/inactive/not-owner => no inference/cache exposure; GPS becomes stale during await; assignment/terminal during inference; push overtakes poll; no DB connection/transaction held while stub inference waits; bounded initial/scheduled SSE response and complete/close lifecycle. Same observation/model result produces consistent source/anchor across List/Detail/REST/SSE; allow documented rule time and instance/admission differences.
- **Done when:** Contract metadata is atomic with selected ETA; no stale generation overwrite or inference inside GPS processing/subscriber; read paths perform no business write.

### ETA-AI-TASK-04 — Frontend compatibility and risk presentation

- **Requirements / AC:** AI-07/08; AI-AC-07/08.
- **Dependencies:** Task 03 read contract.
- **Files:** `apps/frontend/src/tracking-stream.ts`, `TrackingMap.tsx`, `ShipmentDeliveryAssessment.tsx`, `App.tsx`, `DispatcherDashboard.tsx`, `DriverDashboard.tsx`; `ShipmentDeliveryAssessment.test.tsx`, `DriverDashboard.status.test.tsx`; new `TrackingMap.test.tsx` for changed ETA rendering only.
- **Steps:** Propagate optional metadata; show AI/rule/unavailable, generic label for old server; age retained SSE ETA independently from latest marker. Do not infer source or recompute business risk in browser. Refetch authorized reads after command instead of pairing command stored ETA with old source metadata. Keep OSRM reference separate.
- **Verification:** ETA-AI-TC-COMPAT/INVARIANTS: all sources/null, old server without either field, source follows selected fallback, older ETA observation alongside fresh marker, expiry clears display, terminal/command refetch; equal deadline and independent overdue remain intact.
- **Done when:** Existing nullable ETA clients continue working and UI does not claim a new AI prediction for a newer position or for stored command data.

### ETA-AI-TASK-05 — Observability, outage/recovery and shutdown regression

- **Requirements / AC:** AI-02/06/08/09; AI-AC-02/08/09/10.
- **Dependencies:** Tasks 01–04.
- **Files:** Resolver/runtime/server files above; `apps/core-api/test/ai-eta-shadow.fault.integration.ts`, `ai-eta-entrypoint.lifecycle.ts`, `helpers/ai-eta-lifecycle-preload.cjs`, `helpers/eta-shadow-probe.ts`, `notification-triggers.integration.ts`.
- **Steps:** Add aggregate inference/resolver counts, eligible-item AI usage/fallback rates, latency histogram, model info and bounded cache/dedup/admission metrics. Adapt existing fault/lifecycle fixtures for selected public AI versus rule fallback without repeating unrelated C4.1–C4.8 checks. Exercise outage then recovery, timeout/saturation/invalid responses and global shutdown while shared waiters exist. Add focused assertion that Notification still calls rule helper transactionally without HTTP, preserving existing dedup and terminal suppression.
- **Verification:** ETA-AI-TC-RESOLVE/INVARIANTS/LIFECYCLE. Distinguish HTTP-batch success vs item usage, cancellation/no-publication, unknown service 503 reason and paired comparison anchors. Assert no sensitive/high-cardinality logging and no new read-triggered Outbox rows or persistent ETA writes.
- **Done when:** Automatic recovery requires no restart; notification behavior remains rule historical observations, with differences from public AI risk explicitly represented in documentation.

### ETA-AI-TASK-06 — Focused performance and implementation review

- **Requirements / AC:** AI-09; AI-AC-10, plus affected AC regressions above.
- **Dependencies:** Tasks 01–05; separate isolated test services and approval to execute runtime verification. This documentation task does not execute it.
- **Files:** New `apps/core-api/test/shipment-eta-resolver.performance.ts` as a finite opt-in harness reusing resolver integration fixtures; feature tasks/spec/API documentation/AI README only if implementation reveals an approved design adjustment.
- **Steps:** Measure batch 1/20/100, cache hit/miss, concurrent REST/SSE consumers and outage/recovery. Declare finite duration/sample count, environment/resource limits and request mix; compare 50/100/150 ms budgets without changing default. Record full-request and inference/resolver p50/p95/p99, throughput/errors/fallback/usage, memory/CPU and DB occupancy. Compare NFR03 Tracking Read p95 <=150 ms including auth/DB/recheck, using representative 300–800 req/s and NFR05 push p95 <=2 s. If no budget meets required behavior, report tradeoff for decision; do not hide latency with mass fallback or call offline model latency end-to-end evidence.
- **Verification:** ETA-AI-TC-PERFORMANCE. Model accuracy requires separate actual-outcome evaluation; neither this harness nor paired estimates proves Vietnam accuracy.
- **Done when:** Changed behavior has focused evidence and limitations, existing 50 ms remains unless a justified later default change is approved, no unrelated C4 rerun is required.

### Proposed implementation file list and boundaries

Only after implementation approval, the task files above form the proposed change set:

| Area | Exact paths (under stated prefix) |
|---|---|
| `apps/core-api/src/` | **New:** `shipment-eta-resolver.ts`; existing `ai-eta-config.ts`, `ai-eta-shadow.ts`, `shipment-eta.ts`, `shipments-list.ts`, `shipments-read.ts`, `tracking-routes.ts`, `server.ts` |
| Repository configuration | `.env.example`, `compose.ai-eta.yaml` |
| `apps/frontend/src/` | `tracking-stream.ts`, `TrackingMap.tsx`, `ShipmentDeliveryAssessment.tsx`, `App.tsx`, `DispatcherDashboard.tsx`, `DriverDashboard.tsx` |
| `apps/core-api/test/` | **New:** `shipment-eta-resolver.test.ts`, `shipment-eta-resolver.integration.ts`, `shipment-eta-resolver.performance.ts`; existing `ai-eta-client.test.ts`, `ai-eta-shadow.test.ts`, `journey-tracking.integration.ts`, `ai-eta-shadow.fault.integration.ts`, `ai-eta-entrypoint.lifecycle.ts`, `notification-triggers.integration.ts`, `helpers/ai-eta-lifecycle-preload.cjs`, `helpers/eta-shadow-probe.ts` |
| `apps/frontend/src/` tests | `ShipmentDeliveryAssessment.test.tsx`, `DriverDashboard.status.test.tsx`; **new:** `TrackingMap.test.tsx` |

Reuse `ai-eta-client.ts`, Python inference, `eta-estimation.ts` and `late-delivery.ts` without production changes. GPS Processing, Notification Worker/store/triggers, subscriber ACK/COMMIT, Outbox, event contract, migrations/schema and infrastructure are outside implementation changes. A newly discovered need outside this list requires scope review, not silent expansion. Tasks are not an instruction to edit every listed file if existing behavior already meets the requirement.

### Verification commands for a later implementation task

Run only with implementation authorization and available dependencies/services; none is authorized for execution by C4.9.1c:

- Core: `npm run build`, `npm run typecheck:integration:core`; focused `npx tsx --test test/ai-eta-client.test.ts test/ai-eta-shadow.test.ts test/shipment-eta-resolver.test.ts test/late-delivery.test.ts`.
- Isolated HTTP/PostGIS: `npx tsx --test --test-concurrency=1 test/shipment-eta-resolver.integration.ts test/journey-tracking.integration.ts test/notification-triggers.integration.ts`; the adapted fault/lifecycle files run only for changed ai-first cases when their documented services/platform are available.
- Frontend: `npm run lint`, `npm run build`, `npm test -- src/ShipmentDeliveryAssessment.test.tsx src/DriverDashboard.status.test.tsx src/TrackingMap.test.tsx` after the new test exists.
- Opt-in finite performance harness only after its environment is ready; no training/reselection/full C4.1–C4.8 repeat. Report actual commands/results and unrun reasons separately; static diff review is not runtime verification.

Traceability is per task Requirements/AC and verification IDs above. Before final implementation review, check API metadata requiredness, original nullable ETA type, command semantics, risk/notification boundary and scope via `git diff --check`/`git diff`; do not mark specification files as a progress report.
