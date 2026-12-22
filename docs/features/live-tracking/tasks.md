# Live Tracking – Công việc triển khai và kiểm thử (UC05)

## 1. Nguyên tắc thực hiện

Đọc `AGENTS.md`, `requirements.md`, `design.md`, FRD UC05, API Documentation và mã nguồn/tests trên nhánh đang làm việc. Đối chiếu code trước khi chọn task; chỉ sửa hành vi thiếu hoặc sai, không tái triển khai chức năng đã đáp ứng. Các task mô tả khả năng thực thi và nghiệm thu, **không** ghi tình trạng hoàn thành.

Không tự thay đổi OpenAPI, Event Contract, migration, JWT/RBAC, Redis keys, RabbitMQ tracking topology hoặc GPS Processing; các thay đổi GPS/Tracking cần được rà soát với nhóm phụ trách module tương ứng trước khi tích hợp. Không tự commit/push/merge. Phân biệt test hiện có với test bổ sung dự kiến.

Trước khi thực hiện task, đối chiếu các đường dẫn GPS/Tracking với nhánh hiện hành; nếu thiếu module, xác minh nguồn code/PR thay vì tự tạo lại.

## 2. Phụ thuộc giữa các task

```mermaid
flowchart LR
    T1[LT-TASK-01 Auth/Ownership] --> T2[LT-TASK-02 Snapshot/Data]
    T2 --> T3[LT-TASK-03 SSE & Ordering]
    T3 --> T4[LT-TASK-04 SSE Lifecycle]
    T3 --> T5[LT-TASK-05 Client Streaming]
    T5 --> T6[LT-TASK-06 Map & Route]
    T4 --> T7[LT-TASK-07 Integration/Security]
    T6 --> T8[LT-TASK-08 E2E & NFR]
    T7 --> T8
```

## 3. Danh sách task

### LT-TASK-01 – Xác thực và kiểm soát quyền truy cập tracking

**Yêu cầu:** `LT-REQ-01`, `LT-REQ-02`.

**Acceptance Criteria:** `LT-AC-01`, `LT-AC-02`, `LT-AC-14`.

**Phụ thuộc:** Không.

**File liên quan:** `apps/core-api/src/tracking-auth.ts`, `tracking-routes.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Đối chiếu JWT HS256, `sub` UUID, active user và role từ DB với `AGENTS.md`/contract.
2. Kiểm tra object-level authorization cho CUSTOMER, DRIVER, DISPATCHER, ADMIN ở cả REST/SSE.
3. Bảo đảm token sai/hết hạn, tài khoản inactive, quyền không phù hợp đều bị từ chối trước SSE; kiểm tra stream đang mở có giới hạn hiệu lực xác thực.
4. Chỉ bổ sung assertion thiếu về 401/403, quyền tài xế, expired token và query-string token.

**Kiểm thử:** `TC-UC05-02`, `TC-SEC-01`, `TC-SEC-04`, `LT-TC-EXP-01`.

**Lệnh kiểm tra:** tại `apps/core-api`, `npm run build`; nếu đủ test services và `.integration.ts`, `npm run test:integration:gps`.

**Giới hạn:** Không tự đổi cách ký JWT, role hoặc mở quyền truy cập mới.

**Hoàn thành khi:** Không có REST/SSE response tiết lộ tracking cho actor trái quyền; token hết hiệu lực không duy trì stream.

### LT-TASK-02 – Snapshot, dữ liệu bền vững và độ mới GPS

**Yêu cầu:** `LT-REQ-03`, `LT-REQ-04`, `LT-REQ-05`.

**Acceptance Criteria:** `LT-AC-03`, `LT-AC-04`, `LT-AC-05`, `LT-AC-06`.

**Phụ thuộc:** `LT-TASK-01`.

**File liên quan:** `apps/core-api/src/tracking-routes.ts`, `tracking-cache.ts`, `database/migrations/002_gps_tracking.sql` (chỉ đọc), `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Đối chiếu schema snapshot với `API-Documentation.md`: mã vận đơn, status, version, driver, ETA động, location, stale, complete.
2. Kiểm tra Redis payload chỉ dùng khi khớp shipment hiện tại, không lấy tọa độ của nhiệm vụ khác.
3. Kiểm tra fallback PostGIS khi cache thiếu/lỗi; trạng thái terminal phải lọc vị trí theo thời điểm kết thúc.
4. Bổ sung kiểm thử cho GPS chưa có, quá 30 giây và lỗi cache nếu còn thiếu; không giả tạo dữ liệu mới.

**Kiểm thử:** `TC-UC05-01`, `TC-UC05-03`, `TC-UC05-04`.

**Lệnh kiểm tra:** `npm run build`, `npm test`; test DB/Redis riêng: `npm run test:integration:gps` khi các service test đã sẵn sàng.

**Giới hạn:** Không thay đổi migration, cấu trúc Redis hay cách GPS Worker ghi dữ liệu.

**Hoàn thành khi:** Snapshot dùng đúng dữ liệu của vận đơn, fallback hoạt động, `stale` phản ánh thời điểm GPS thực tế.

### LT-TASK-03 – Phát SSE snapshot và lọc cập nhật không hợp lệ

**Yêu cầu:** `LT-REQ-06`, `LT-REQ-07`.

**Acceptance Criteria:** `LT-AC-07`, `LT-AC-08`.

**Phụ thuộc:** `LT-TASK-02` và RabbitMQ tracking publisher từ GPS Processing.

**File liên quan:** `apps/core-api/src/tracking-routes.ts`, `tracking-updates.ts`, `gps-contract.ts`, `apps/core-api/test/gps.integration.ts`, `apps/core-api/test/tracking-updates.integration.ts`.

**Thực hiện:**

1. Xác minh auth/snapshot trước response; với snapshot chưa complete, `await subscribeUpdates()` phải thành công trước status/headers/`flushHeaders()`. Snapshot đã complete không cần subscriber, gửi `snapshot` rồi `complete` và đóng.
2. Xác minh `TrackingUpdateSubscriber` nhận `TRACKING_LOCATION_UPDATED` v1 từ topic exchange `logistics.events`, key `tracking.location.updated`; parse JSON/`trackingUpdateSchema`, kiểm tra identity, emit theo `data.shipmentId`. Route loại GPS sai tài xế/không mới hơn theo `isNewer`; không query quyền DB trên từng message mà kiểm tra lại qua polling.
3. Kiểm tra server không giữ listener/timer sau khi client ngắt; dữ liệu không phát sang stream vận đơn khác.
4. Bổ sung test cho điểm đến muộn, trùng timestamp với sequence cũ và GPS sai driver.
5. Đối chiếu subscriber dùng chung mỗi API process, queue riêng tên do broker cấp, non-durable/exclusive/autoDelete; message TTL cấp queue `x-message-ttl=30000` ms, `x-max-length=1000`, prefetch 50; không cấu hình queue expiration `x-expires`/`expires`. Không tạo queue riêng cho từng SSE connection hoặc chia sẻ một queue giữa các API process.
6. Kiểm tra manual ACK sau emit đồng bộ; SSE listener dùng `res.write()` rồi trả về, không chờ browser nhận dữ liệu. JSON/schema sai phải NACK không requeue. Tái sử dụng test malformed/schema/identity và queue độc lập; chỉ bổ sung assertion thiếu, không suy broker ACK là browser ACK.

**Kiểm thử:** `TC-UC05-05`, `TC-UC05-06`.

**Lệnh kiểm tra:** `npm run build`, `npm test`, `npm run test:integration:gps` (khi test stack có sẵn).

**Giới hạn:** Không thay đổi Event Contract hay luồng RabbitMQ; không dùng queue tracking ephemeral làm durable replay log hoặc gộp ACK với xác nhận browser nhận SSE.

**Hoàn thành khi:** Stream phát đúng snapshot theo shipment, không làm lùi marker và không rò rỉ listener sau ngắt kết nối.

### LT-TASK-04 – Quản lý vòng đời SSE, polling và terminal

**Yêu cầu:** `LT-REQ-08`, `LT-REQ-09`, `LT-REQ-10`.

**Acceptance Criteria:** `LT-AC-09`, `LT-AC-10`, `LT-AC-12`, `LT-AC-14`.

**Phụ thuộc:** `LT-TASK-03`.

**File liên quan:** `apps/core-api/src/tracking-routes.ts`, `tracking-auth.ts`, `tracking-updates.ts`, `apps/core-api/test/gps.integration.ts`, `apps/core-api/test/tracking-updates.integration.ts` (bổ sung assertion `LT-TC-POLL-01` nếu cần).

**Thực hiện:**

1. Kiểm tra `retry: 3000`, ID SSE, heartbeat khoảng 15 giây và snapshot polling khoảng 5 giây.
2. Kiểm tra expiry timer cố định theo `min(JWT exp, thời điểm xác thực ban đầu + 15 phút)`; callback GPS kiểm tra expiry, polling xác thực lại active user/quyền theo shipment và đóng khi lỗi. Không mô tả revocation tức thời trên từng message; cleanup timer/listener khi response đóng.
3. Kiểm tra buffer SSE tăng quá ngưỡng thì đóng stream để bảo vệ server.
4. Khi `DELIVERED`/`FAILED_DELIVERY`, đảm bảo gửi `complete`, đóng stream, chỉ hiển thị điểm lịch sử của shipment kết thúc.
5. Kiểm thử subscriber mất kết nối, reconnect khoảng 3 giây với queue mới, stream đã mở phục hồi từ snapshot polling; không phụ thuộc `Last-Event-ID` replay. Đối chiếu/bổ sung case subscriber ban đầu không sẵn sàng thì chưa mở SSE, còn snapshot complete không cần subscribe; không coi queue ephemeral là nơi giữ đủ mọi update.

**Kiểm thử:** `TC-UC05-08`, `TC-UC05-09`, `LT-TC-POLL-01`, `LT-TC-EXP-01`.

**Lệnh kiểm tra:** `npm run build`, `npm run test:integration:gps` (nếu đủ test services).

**Giới hạn:** Không đưa thêm SSE event type hoặc thay đổi terminal State Machine ngoài hợp đồng.

**Hoàn thành khi:** Heartbeat/poll/terminal và ngắt theo quyền hoạt động, stream/timer kết thúc đúng điều kiện.

### LT-TASK-05 – Frontend SSE parser và kết nối lại

**Yêu cầu:** `LT-REQ-12`.

**Acceptance Criteria:** `LT-AC-11`.

**Phụ thuộc:** `LT-TASK-03`.

**File liên quan:** `apps/frontend/src/tracking-stream.ts`, `TrackingMap.tsx`, `apps/core-api/test/gps-contract.test.ts`, `gps.integration.ts`.

**Thực hiện:**

1. Kiểm tra `fetch` streaming sử dụng Bearer header, không chuyển token sang URL.
2. Kiểm tra parser xử lý frame bị chia nhỏ, UTF-8, CRLF, comment, `snapshot` và `complete`; cleanup reader khi lỗi.
3. Kiểm tra reconnect/backoff 1/2/4/8/15 giây, reset khi nhận event và dừng với HTTP 401/403/404 hoặc stream kết thúc sau `complete`. Chỉ dẫn `retry: 3000` không điều khiển timer của parser; không gửi `Last-Event-ID` để yêu cầu replay.
4. Chống lùi snapshot theo `version` và vị trí theo `(recordedAt, sequenceNumber)`; sau reconnect đồng bộ snapshot mới nhất.

**Kiểm thử:** `TC-UC05-07`, `TC-UC05-09`; unit/parser tại `test/gps-contract.test.ts`.

**Lệnh kiểm tra:** `cd apps/core-api && npm test`; `cd ../frontend && npm run lint && npm run build` (chạy tại đúng thư mục trong terminal).

**Giới hạn:** Không thay đổi cơ chế xác thực toàn hệ thống hoặc đưa GPS vào localStorage ngoài thiết kế.

**Hoàn thành khi:** Parser không để lại kết nối rò rỉ, reconnect nhận dữ liệu mới, không ghi đè UI bằng điểm cũ.

### LT-TASK-06 – Giao diện bản đồ, stale và tuyến tham khảo

**Yêu cầu:** `LT-REQ-11`, `LT-REQ-13`.

**Acceptance Criteria:** `LT-AC-13`, `LT-AC-15`.

**Phụ thuộc:** `LT-TASK-05`.

**File liên quan:** `apps/frontend/src/TrackingMap.tsx`, `tracking-stream.ts`, `delivery-route.ts`, `use-delivery-route.ts`, `apps/core-api/test/delivery-route.test.ts`.

**Thực hiện:**

1. Hiển thị trạng thái shipment, điểm tài xế, timestamp, thông báo chưa có GPS hoặc GPS stale; không dùng trạng thái 'live' cho điểm quá 30 giây.
2. Hiển thị điểm giao nếu có tọa độ; dùng Leaflet để theo dõi vị trí và hướng tới điểm giao.
3. Giữ route tham khảo phía client; lỗi/timeout của OSRM hoặc Azure Maps không làm mất snapshot, marker hay status.
4. Khi `complete`, không tiếp tục tính/vẽ tuyến đang di chuyển.

**Kiểm thử:** `LT-TC-UI-01`, `LT-TC-ROUTE-01`; `delivery-route.test.ts`, Playwright GPS nếu môi trường sẵn sàng.

**Lệnh kiểm tra:** tại `apps/frontend`: `npm run lint`, `npm run build`; tại `apps/core-api`: `npm test`; Playwright: `npm run test:e2e:gps` chỉ với test services/browser phù hợp.

**Giới hạn:** Không tự tạo ETA backend hoặc đổi `estimatedDeliveryAt` từ thời gian tuyến OSRM.

**Hoàn thành khi:** UI biểu diễn đúng trạng thái vị trí và tiếp tục hoạt động khi dịch vụ routing lỗi.

### LT-TASK-07 – Kiểm thử tích hợp REST/SSE và bảo mật

**Yêu cầu:** `LT-REQ-01`–`LT-REQ-10`, `LT-REQ-12`.

**Acceptance Criteria:** `LT-AC-01`–`LT-AC-12`, `LT-AC-14`.

**Phụ thuộc:** `LT-TASK-01`–`LT-TASK-05`.

**File liên quan:** `apps/core-api/test/gps.integration.ts`, `test/tracking-updates.integration.ts`, `test/gps-contract.test.ts`, `test/compose.yaml`, `test/compose.containers.yaml`.

**Thực hiện:**

1. Rà soát test có sẵn về JWT, quyền theo shipment, snapshot, Redis fallback, RabbitMQ tracking schema/queue độc lập/reconnect, SSE push/reconnect, terminal, token expiry và account revocation. `tracking-updates.integration.ts` dùng hai subscriber độc lập trong cùng tiến trình, không phải hai API container sau load balancer.
2. Chỉ thêm assertion còn thiếu: null/stale GPS, heartbeat/poll recovery, initial subscriber readiness/failure, backpressure, đổi quyền khi stream đang mở, server/client cleanup; phân biệt test hiện có với case mới đề xuất, không tuyên bố đã cover chỉ từ tên test.
3. Sử dụng PostgreSQL/PostGIS, Redis, RabbitMQ **test riêng**; không kết nối DB production hay xóa volume dự án thật.
4. Ghi lại các test và kết quả thực tế, không suy luận PASS từ sự tồn tại của file test.

**Kiểm thử:** `TC-UC05-01`–`TC-UC05-09`, `TC-SEC-04`, `TC-FT-04`, `TC-FT-06`.

**Lệnh kiểm tra:** tại `apps/core-api`: `npm run build`, `npm test`, `npm run test:integration:gps` (sau khi chuẩn bị test stack theo `test/compose.yaml`).

**Giới hạn:** Không dùng test script có xóa dữ liệu nếu chưa xác minh phạm vi tài nguyên test.

**Hoàn thành khi:** Mọi trường hợp nghiệp vụ/bảo mật chính có bằng chứng test trong môi trường cô lập, không có lỗi hồi quy được chấp nhận ngoài phạm vi.

### LT-TASK-08 – Kiểm thử E2E và chỉ tiêu NFR

**Yêu cầu:** `LT-REQ-05`, `LT-REQ-08`, `LT-REQ-10`–`LT-REQ-13`.

**Acceptance Criteria:** `LT-AC-06`, `LT-AC-09`, `LT-AC-11`, `LT-AC-12`, `LT-AC-13`, `LT-AC-15`.

**Phụ thuộc:** `LT-TASK-04`, `LT-TASK-06`, `LT-TASK-07`.

**File liên quan:** `apps/core-api/test/browser/gps.spec.ts`, `apps/frontend/src/TrackingMap.tsx`, `apps/core-api/playwright.gps.config.ts`, tài liệu kiểm thử trong `docs/testing/`.

**Thực hiện:**

1. Kiểm tra E2E: theo dõi driver hợp lệ, marker di chuyển, gửi GPS trùng/đến muộn, kết thúc DELIVERED/FAILED_DELIVERY.
2. Bổ sung hoặc điều chỉnh testcase UI về stale/null và routing unavailable nếu thiếu; cô lập dịch vụ routing/tile trong CI.
3. Đo độc lập Tracking Read API p95 (NFR03 ≤ 150 ms) và GPS-to-client p95 (NFR05 ≤ 2 giây) theo Test Plan; không sử dụng số đo unit/integration thay thế.
4. Liên kết AC ↔ Test ID, ghi bằng chứng và phần chưa được kiểm chứng vào báo cáo kiểm thử bên ngoài spec.

**Kiểm thử:** `TC-UC05-07`, `TC-UC05-08`, `TC-UC05-09`, `TC-NFR-03`, `TC-NFR-05`, `LT-TC-UI-01`, `LT-TC-ROUTE-01`.

**Lệnh kiểm tra:** tại `apps/core-api`: `npm run test:e2e:gps` (cần browser, frontend và test services đúng cấu hình); bài tải NFR chạy theo kịch bản riêng trong Test Plan khi có công cụ/môi trường phù hợp.

**Giới hạn:** Không kết luận đạt NFR trước khi đo; không chỉnh broker/Redis schema để làm test dễ PASS.

**Hoàn thành khi:** Các kịch bản E2E chính và ngưỡng NFR được kiểm tra bằng số liệu, mọi kết quả có dấu vết thực thi.

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Test ID trọng tâm |
|---|---|---|---|
| `LT-TASK-01` | `LT-REQ-01`, `LT-REQ-02` | `LT-AC-01`, `LT-AC-02`, `LT-AC-14` | `TC-UC05-02`, `TC-SEC-04` |
| `LT-TASK-02` | `LT-REQ-03`–`LT-REQ-05` | `LT-AC-03`–`LT-AC-06` | `TC-UC05-01`, `TC-UC05-03`, `TC-UC05-04` |
| `LT-TASK-03` | `LT-REQ-06`, `LT-REQ-07` | `LT-AC-07`, `LT-AC-08` | `TC-UC05-05`, `TC-UC05-06` |
| `LT-TASK-04` | `LT-REQ-08`–`LT-REQ-10` | `LT-AC-09`, `LT-AC-10`, `LT-AC-12`, `LT-AC-14` | `TC-UC05-08`, `TC-UC05-09`, `LT-TC-POLL-01` |
| `LT-TASK-05` | `LT-REQ-12` | `LT-AC-11` | `TC-UC05-07` |
| `LT-TASK-06` | `LT-REQ-11`, `LT-REQ-13` | `LT-AC-13`, `LT-AC-15` | `LT-TC-UI-01`, `LT-TC-ROUTE-01` |
| `LT-TASK-07` | `LT-REQ-01`–`LT-REQ-10`, `LT-REQ-12` | `LT-AC-01`–`LT-AC-12`, `LT-AC-14` | `TC-UC05-01`–`TC-UC05-09` |
| `LT-TASK-08` | `LT-REQ-05`, `LT-REQ-08`, `LT-REQ-10`–`LT-REQ-13` | `LT-AC-06`, `LT-AC-09`, `LT-AC-11`–`LT-AC-13`, `LT-AC-15` | `TC-NFR-03`, `TC-NFR-05`, `TC-UC05-08` |

## 5. Điều kiện nghiệm thu feature

- Thỏa tất cả `LT-AC-01`–`LT-AC-15` với các kết quả có thể quan sát và kiểm tra lặp lại.
- REST/SSE không rò rỉ dữ liệu GPS; authorization phải được áp dụng trên từng shipment.
- Vị trí hiển thị đúng driver/shipment, không lùi do dữ liệu đến muộn; missing/stale thể hiện chính xác.
- SSE kết thúc đúng trạng thái terminal; client có thể reconnect bằng snapshot mới và xử lý lỗi routing độc lập.
- Build, unit, integration, E2E và NFR có bằng chứng thực thi theo môi trường tương ứng; không ghi test PASS khi chưa chạy.
- Mọi thay đổi chạm tới API/Event/Database Contract hoặc code GPS Processing phải được rà soát/phê duyệt riêng trước khi sửa.

## LT-TASK-INTEGRATION — Journey and live Tracking ETA

Requirements: FR-UC06-01/05/06, FR-ETA-03/05, FR-UC05-02/03/04/06/07. Acceptance: LT-AC-INTEGRATION-01–03.
Dependencies: committed GPS pipeline, shared shipment ETA helper, approved Journey contract in design.md.
Files: shipments-journey.ts, tracking-routes.ts, server.ts, journey-tracking.integration.ts, gps.integration.ts, OpenAPI and API Documentation.
Steps: register authorized cursor Journey route; use shared ETA for REST and SSE refresh; preserve GPS processing and subscriber semantics; exercise ordering, backfill, permissions, ETA and SSE regressions.
Verification: npm run build; npm run typecheck:integration:core; npm test; npm run test:integration:core; npm run test:integration:gps. Use isolated test services.
Done when corresponding HTTP/DB and SSE cases pass, contracts agree and actual results are reported separately.

## D2.5c.2 — Azure Maps presentation

Requirements/AC: LT-REQ-11/13, LT-AC-MAPS-01–03. Dependencies: approved Maps contracts, existing JWT, Redis and Leaflet; no additional application service.

Files: `maps-render.ts`, `maps-provider.ts`, `maps-limits.ts`, `ProviderTileLayer.tsx`, `azure-map-layer.ts`, `TrackingMap.tsx`, `delivery-route.ts`, `use-delivery-route.ts`, Cloud Compose and release validation.

Verify mocked HTTP authorization/response/error/deadline tests, isolated Redis quota tests, frontend provider modes and route/journey regression tests, and focused Chromium Maps test (`playwright.maps.config.ts`). Build/typecheck Core and frontend; lint frontend; validate Rule/Shadow + HTTPS Compose and release metadata. Completion requires reports of actual results and a separate operator-approved live Azure smoke before Cloud acceptance.
