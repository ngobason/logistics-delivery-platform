# ETA Estimation – Thiết kế kỹ thuật

## 1. Ranh giới và trách nhiệm thành phần

ETA Estimation là phép tính theo quy tắc sử dụng dữ liệu vận đơn và GPS đã được xác thực. Không yêu cầu mô hình học máy, không biến mô-đun Live Tracking thành producer GPS và không tạo thêm trạng thái vận đơn.

| Thành phần | Trách nhiệm | File / nguồn hiện hành |
|---|---|---|
| Shipment Data | Cung cấp `driver_id`, `current_status`, `dropoff_geom`, `estimated_delivery_at`, `promised_delivery_at`, `late_risk` | `database/migrations/001_initial_schema.sql`, `apps/core-api/src/shipments.ts` |
| GPS Processing | Chống trùng, kiểm tra thứ tự, ghi lịch sử và vị trí mới nhất | `apps/core-api/src/gps-processor.ts`, `gps-contract.ts`; `database/migrations/002_gps_tracking.sql` |
| Tracking Snapshot | Đọc vị trí liên quan vận đơn, đánh dấu stale, trả ETA đã lưu | `apps/core-api/src/tracking-routes.ts`, `tracking-cache.ts` |
| ETA Calculation | Kiểm tra khoảng cách, tốc độ và tính ETA từ thời điểm được truyền vào | `apps/core-api/src/eta-estimation.ts` |
| Delivery Exceptions | Đánh giá `lateRisk` và `isOverdue`, không ghi dữ liệu | `apps/core-api/src/late-delivery.ts` – `evaluateLateDelivery()` |
| Frontend Reference Route | Tải và hiển thị tuyến đường OSRM tham khảo, độc lập với ETA backend | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts`, `TrackingMap.tsx` |
| Notifications | Tiêu thụ cảnh báo khi có trigger được phê duyệt | `docs/features/notifications/` và Event Contract |

## 2. Hợp đồng giao tiếp và dữ liệu

| Hợp đồng hiện có | Dữ liệu ETA liên quan | Quy tắc |
|---|---|---|
| `GET /api/v1/shipments` và `GET /api/v1/shipments/{shipmentId}` | `estimatedDeliveryAt`, `promisedDeliveryAt`, `lateRisk`, `isOverdue` | Tính khi đọc sau kiểm tra JWT/RBAC và quyền theo đối tượng. Các API lệnh tiếp tục dùng trường đã lưu. |
| `GET /api/v1/shipments/{shipmentId}/tracking` | `estimatedDeliveryAt` và vị trí hiện hành | Trả ETA đã lưu, `location`, `stale`, `complete`; không tự tính ETA trong snapshot theo source hiện có |
| `GET /api/v1/shipments/{shipmentId}/tracking/stream` | Snapshot được gửi qua SSE | Không tự tạo event SSE mới cho ETA; cơ chế cập nhật ETA phải tương thích polling/snapshot hiện hành |
| `evaluateLateDelivery({ currentStatus, estimatedDeliveryAt, promisedDeliveryAt }, now)` | `{ lateRisk, isOverdue }` | Pure function, không cập nhật DB hoặc publish RabbitMQ |
| `shipments` | `dropoff_geom`, `estimated_delivery_at`, `promised_delivery_at`, `late_risk` | Sử dụng schema hiện có; bổ sung migration chỉ khi có yêu cầu phê duyệt |
| `driver_latest_locations` | `driver_id`, `shipment_id`, `recorded_at`, tọa độ và `speedKmh` trong `payload` | Chỉ đọc bản ghi PostgreSQL đã commit khớp đúng cặp tài xế/vận đơn. |

Tuyến OSRM hiện ở frontend cung cấp `distanceMeters`, `durationSeconds` và đường đi phục vụ hiển thị. **Không có hợp đồng hiện hành cho backend ETA gọi OSRM hoặc ghi trực tiếp duration của OSRM vào `shipments.estimated_delivery_at`.** Mọi thay đổi nguồn khoảng cách cần được thống nhất với nhóm phụ trách GPS/Tracking và cập nhật hợp đồng liên quan trước khi triển khai.

## 3. Thiết kế dữ liệu và công thức tính

### 3.1. Điều kiện đầu vào

Chỉ tính ETA giao hàng cho vận đơn `IN_TRANSIT` có tài xế đang được phân công và điểm giao hợp lệ. Truy vấn khớp cả `driver_id` và `shipment_id` của bản ghi trong `driver_latest_locations` đã commit. Bản ghi chỉ gắn tài xế hoặc gắn vận đơn khác không đủ điều kiện. Không tra GPS History hoặc Redis để thay thế.

Tuổi GPS là chênh lệch giữa thời điểm đánh giá và thời điểm đo `recorded_at`. Chấp nhận từ 0 đến 30 giây, kể cả hai mốc. Điểm tương lai hoặc đã cũ không tạo ETA. GPS Processing chịu trách nhiệm chọn bản ghi mới nhất theo `(recordedAt, sequenceNumber)`.

### 3.2. Ước lượng khoảng cách

Kiểm tra tọa độ GPS, rồi dùng PostGIS `ST_Distance` giữa điểm GPS và `shipments.dropoff_geom` theo kiểu `GEOGRAPHY(POINT,4326)`. Khoảng cách tính bằng mét, hữu hạn và không âm. Khoảng cách đường thẳng địa lý là ước lượng MVP và có thể ngắn hơn quãng đường thực tế.

### 3.3. Ước lượng vận tốc

Dùng `speedKmh` đo được từ bản ghi đủ điều kiện. ETA chấp nhận giá trị hữu hạn trong khoảng 5–120 km/h, kể cả hai mốc. Đây là chính sách riêng của phép tính ETA. GPS ingestion giữ miền giá trị của hợp đồng GPS. Thiếu tốc độ, tốc độ bằng 0 hoặc ngoài khoảng trên đều cho ETA `null`. MVP không dùng tốc độ dự phòng.

### 3.4. Thời gian còn lại và thời điểm ETA

```text
remainingSeconds = (distanceMetres / 1000) / speedKmh * 3600
estimatedDeliveryAt = evaluationTime + remainingSeconds
```

Làm tròn thời gian còn lại một lần đến mili giây gần nhất trước khi cộng vào thời điểm đánh giá. Khoảng cách hợp lệ bằng 0 cho thời gian còn lại bằng 0. API trả thời điểm ISO 8601/UTC nếu đủ dữ liệu, hoặc `null` nếu không đủ.

### 3.5. Đánh giá nguy cơ trễ

Sử dụng nguyên hàm thuần `evaluateLateDelivery()` trong `apps/core-api/src/late-delivery.ts`:

```text
if currentStatus is DELIVERED or FAILED_DELIVERY, or promisedDeliveryAt is null:
  lateRisk = false; isOverdue = false
else:
  lateRisk  = estimatedDeliveryAt != null && estimatedDeliveryAt > promisedDeliveryAt
  isOverdue = now > promisedDeliveryAt
```

Cả hai phép so sánh đều dùng dấu lớn hơn nghiêm ngặt. `lateRisk` dùng chính ETA trả về trong phản hồi. `isOverdue` độc lập với ETA và hai cờ có thể cùng bật. Phép đánh giá giữ nguyên trạng thái vận đơn.

### 3.6. Thời điểm đánh giá và lưu trữ

Chỉ tính trong các request danh sách/chi tiết Shipment đã qua kiểm tra quyền. Mỗi phản hồi dùng một thời điểm đánh giá của server. Danh sách thực hiện tối đa một truy vấn GPS theo lô cho trang đã phân quyền. Chi tiết chỉ tra GPS cho vận đơn đã được phép đọc. Hai API không dùng ETA đã lưu làm dự phòng.

ETA và hai cờ chỉ tồn tại trong phản hồi. Luồng đọc không ghi DB, không đổi trạng thái, `version`, `updated_at` hoặc bản ghi GPS, và không thêm History hay Outbox. Lệnh Shipment và Tracking REST/SSE tiếp tục dùng các trường đã lưu.

## 4. Luồng xử lý

```mermaid
sequenceDiagram
    participant Client
    participant API as Shipment API
    participant PG as PostgreSQL/PostGIS
    participant ETA as ETA Calculator
    participant UC07 as Late Assessment
    Client->>API: GET danh sách hoặc chi tiết (JWT)
    API->>PG: Kiểm tra quyền và đọc vận đơn
    PG-->>API: Dữ liệu trong phạm vi được phép
    opt Có vận đơn IN_TRANSIT đủ điều kiện truy vấn GPS
        API->>PG: Một truy vấn GPS theo cặp tài xế/vận đơn
        PG-->>API: Khoảng cách và tốc độ từ điểm đủ mới
        API->>ETA: Khoảng cách, tốc độ, thời điểm đánh giá
        ETA-->>API: ETA hoặc null
    end
    API->>UC07: Trạng thái, ETA hoặc null, hạn cam kết, thời điểm đánh giá
    UC07-->>API: lateRisk và isOverdue
    API-->>Client: Kết quả đọc
```

## 5. Ngoại lệ, bảo mật và phục hồi

| Tình huống | Cách xử lý | Bất biến |
|---|---|---|
| GPS không tồn tại/sai tài xế | Không tính ETA | Không lộ dữ liệu của vận đơn khác |
| GPS cũ hoặc ở tương lai | ETA `null` | Dùng tuổi đo tại thời điểm đọc. GPS Processing giữ quy tắc thứ tự của vị trí mới nhất. |
| Tốc độ thiếu, bằng 0 hoặc không hợp lệ | ETA `null` | Không chia cho 0. |
| Không tính được khoảng cách địa lý hợp lệ | ETA `null` | Không suy diễn tuyến thực tế. |
| Không có hạn cam kết | Tính ETA nếu đủ dữ liệu; không suy diễn nguy cơ trễ | Không phát cảnh báo giả |
| Trạng thái kết thúc | Ngừng tạo/cảnh báo ETA mới | State Machine không thay đổi |
| Redis/OSRM lỗi | Tách lỗi projection/frontend route khỏi dữ liệu bền vững | API theo dõi và shipment vẫn có cơ chế đọc hiện có |
| Thay tài xế | Chỉ xét GPS khớp tài xế phân công trong kết quả đọc và đúng vận đơn | Không ghi đè ETA đã lưu. |
| Actor không đủ quyền | Áp dụng JWT/RBAC hiện có | Không lộ tọa độ hoặc ETA |

Không ghi tọa độ nhạy cảm, JWT hoặc secret vào log không được bảo vệ. Các phép kiểm thử tích hợp dùng database và dữ liệu giả riêng, không chạy lệnh xóa volume có dữ liệu thật.

## 6. Điểm triển khai và giới hạn thay đổi

| Hạng mục | File liên quan | Giới hạn |
|---|---|---|
| Shipment / điểm giao / lưu trữ ETA | `apps/core-api/src/shipments.ts`, `database/migrations/001_initial_schema.sql` | Không tự thêm cột hoặc sửa hợp đồng response |
| Nguồn GPS | `apps/core-api/src/gps-contract.ts`, `gps-processor.ts`, `tracking-cache.ts`; `database/migrations/002_gps_tracking.sql` | Không sửa pipeline GPS Processing chỉ để tạo ETA |
| ETA Calculator | `apps/core-api/src/eta-estimation.ts`, `apps/core-api/test/eta-estimation.test.ts` | Hàm thuần, tách khỏi HTTP và GPS Processing. |
| Late Assessment | `apps/core-api/src/late-delivery.ts`, `test/late-delivery.test.ts` | Tái sử dụng quy tắc `lateRisk/isOverdue`, không đổi State Machine |
| Shipment Reads | `apps/core-api/src/shipments-list.ts`, `apps/core-api/src/shipments-read.ts` | Tính khi đọc. Tracking REST/SSE giữ hợp đồng hiện hành. |
| Client route reference | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts`, `TrackingMap.tsx` | Tuyến OSRM không cập nhật ETA backend |
| Notifications | `docs/features/notifications/`, `docs/api/event-contract.md` | Trigger/event/payload cần đồng thuận trước khi lập trình |

**Giới hạn hiện tại:** Khi xe dừng hoặc tốc độ đo không phù hợp, ETA không khả dụng. ETA có thể thay đổi giữa các lượt đọc khi cùng điểm GPS còn mới, vì thời điểm đánh giá thay đổi. Kiểm chứng từ GPS ingestion đến ETA trên cây tích hợp và đồng bộ ETA trên Tracking REST/SSE còn chờ thực hiện.

Hàm tính theo quy tắc là đường chuẩn và phương án dự phòng dự kiến cho C4 AI ETA Extension, sau C3 Full Local Acceptance và trước Stage D Cloud Deployment.

## 7. Thiết kế kiểm thử

| Acceptance Criteria | Phép thử | Test ID | Mã nguồn/test tương ứng |
|---|---|---|---|
| `ETA-AC-07`, `09` | Unit: giới hạn tốc độ, khoảng cách bằng 0, công thức và làm tròn | `TC-ETA-01` | `apps/core-api/test/eta-estimation.test.ts` |
| `ETA-AC-06`, `08` | Unit: khoảng cách lỗi và tốc độ không dùng được | `TC-ETA-02`, `ETA-TC-DISTANCE-01` | `apps/core-api/test/eta-estimation.test.ts` |
| `ETA-AC-11`, `12` | Unit: hai phía deadline và ranh giới bằng hạn | `TC-ETA-03` | `apps/core-api/test/late-delivery.test.ts` |
| `ETA-AC-13` | Unit: terminal, thiếu hạn, không tính cảnh báo mới | `TC-ETA-04` | `apps/core-api/test/late-delivery.test.ts` |
| `ETA-AC-01`, `02`, `04`, `05`, `08`, `10`, `16` | HTTP/PostGIS: GET Shipment với GPS fixture đã commit, đối chiếu điểm giao, quyền đọc và GPS không đủ điều kiện | `TC-ETA-01`, `TC-ETA-02`, `ETA-TC-AUTH-01`, `ETA-TC-READ-01`, `ETA-TC-AUTH-02` | `apps/core-api/test/shipments.integration.ts` |
| `ETA-AC-03`, `10`, `16`, `17` | Kiểm chứng GPS thực và Tracking trên cây tích hợp. Kiểm thử tranh chấp ghi ETA khi có cơ chế lưu được duyệt. | `ETA-TC-ORDER-01`, `ETA-TC-PERSIST-01`, `ETA-TC-READ-01`, `ETA-TC-AUTH-02` | Còn chờ tích hợp hoặc phạm vi lưu ETA tương ứng. |
| `ETA-AC-14`, `15` | Frontend: tuyến tham khảo, lỗi OSRM không làm mất tracking | `ETA-TC-UI-01`, `ETA-TC-UI-02` | `test/delivery-route.test.ts`, test UI mới nếu cần |
| `ETA-AC-18` | Integration theo trigger/contract đã phê duyệt, test chống gửi trùng | `ETA-TC-INTEGRATION-01` | Test phối hợp UC07/UC08, dự kiến |

**Lệnh kiểm thử khả dụng** (ở `apps/core-api`): `npm run build`, `npm test`; bài test riêng `npx tsx --test test/late-delivery.test.ts`, `npx tsx --test test/delivery-route.test.ts`. `npm test` chạy `test/*.test.ts`, **không tự chạy** `*.integration.ts`. Các lệnh integration chỉ thực hiện sau khi có file test, database test và các dependency yêu cầu. Ở `apps/frontend`: `npm run lint`, `npm run build`. Không suy diễn rằng các lệnh này đã PASS chỉ từ việc hiện diện trong repository.


## Journey / live Tracking ETA integration

The approved contract is defined in `docs/api/API-Documentation.md`, section “GPS Journey and live Tracking ETA integration”, and `docs/api/openapi.yaml`. It supersedes earlier restrictions on a public GPS journey endpoint and stored Tracking ETA.

Journey reads all shipment-scoped GPS history after existing object authorization, with a keyset cursor over recorded time (microsecond precision), sequence and event ID. It retains historical drivers and original GPS fields; earlier backfill requires restarting traversal. Worker event-ID deduplication and all GPS transaction/projection rules remain unchanged.

Tracking uses the existing `readLiveShipmentEtas()` helper after authorization for REST, initial SSE, GPS push and polling. Refreshes coalesce per stream and discard results superseded by a new point. Errors close an opened SSE stream. Subscriber emit/ACK, expiry, heartbeat and completion remain under their existing lifecycle. No ETA or business data is persisted.

Integration verification: `test/journey-tracking.integration.ts` for production HTTP routes, permissions, cursor/backfill and shared ETA; `test/gps.integration.ts` for real Worker deduplication, ordering and SSE lifecycle.
