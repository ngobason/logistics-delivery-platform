# ETA Estimation – Thiết kế kỹ thuật

## 1. Ranh giới và trách nhiệm thành phần

ETA Estimation là phép tính theo quy tắc sử dụng dữ liệu vận đơn và GPS đã được xác thực. Không yêu cầu mô hình học máy, không biến mô-đun Live Tracking thành producer GPS và không tạo thêm trạng thái vận đơn.

| Thành phần | Trách nhiệm | File / nguồn hiện hành |
|---|---|---|
| Shipment Data | Cung cấp `driver_id`, `current_status`, `dropoff_geom`, `estimated_delivery_at`, `promised_delivery_at`, `late_risk` | `database/migrations/001_initial_schema.sql`, `apps/core-api/src/shipments.ts` |
| GPS Processing | Chống trùng, kiểm tra thứ tự, ghi lịch sử và vị trí mới nhất | `apps/core-api/src/gps-processor.ts`, `gps-contract.ts`; `database/migrations/002_gps_tracking.sql` |
| Tracking Snapshot | Đọc vị trí liên quan vận đơn, đánh dấu stale, trả ETA đã lưu | `apps/core-api/src/tracking-routes.ts`, `tracking-cache.ts` |
| ETA Calculation | Kiểm tra dữ liệu, ước lượng khoảng cách/vận tốc và tính thời gian | Module tính ETA trong Core API theo phân chia task và giao diện được duyệt |
| Delivery Exceptions | Đánh giá `lateRisk` và `isOverdue`, không ghi dữ liệu | `apps/core-api/src/late-delivery.ts` – `evaluateLateDelivery()` |
| Frontend Reference Route | Tải và hiển thị tuyến đường OSRM tham khảo, độc lập với ETA backend | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts`, `TrackingMap.tsx` |
| Notifications | Tiêu thụ cảnh báo khi có trigger được phê duyệt | `docs/features/notifications/` và Event Contract |

## 2. Hợp đồng giao tiếp và dữ liệu

| Hợp đồng hiện có | Dữ liệu ETA liên quan | Quy tắc |
|---|---|---|
| `GET /api/v1/shipments/{shipmentId}` / các phản hồi Shipment hiện hành | `estimatedDeliveryAt`, `promisedDeliveryAt`, `lateRisk` | Kế thừa JWT/RBAC, kiểm tra quyền theo đối tượng; không thêm endpoint tính ETA |
| `GET /api/v1/shipments/{shipmentId}/tracking` | `estimatedDeliveryAt` và vị trí hiện hành | Trả ETA đã lưu, `location`, `stale`, `complete`; không tự tính ETA trong snapshot theo source hiện có |
| `GET /api/v1/shipments/{shipmentId}/tracking/stream` | Snapshot được gửi qua SSE | Không tự tạo event SSE mới cho ETA; cơ chế cập nhật ETA phải tương thích polling/snapshot hiện hành |
| `evaluateLateDelivery({ currentStatus, estimatedDeliveryAt, promisedDeliveryAt }, now)` | `{ lateRisk, isOverdue }` | Pure function, không cập nhật DB hoặc publish RabbitMQ |
| `shipments` | `dropoff_geom`, `estimated_delivery_at`, `promised_delivery_at`, `late_risk` | Sử dụng schema hiện có; bổ sung migration chỉ khi có yêu cầu phê duyệt |
| `driver_latest_locations` / `driver_location_history` | Vị trí mới nhất, GPS history, `speed_kmh`, `recorded_at`, `sequence_number` | Dữ liệu GPS phải được xử lý bởi GPS Processing trước khi sử dụng |

Tuyến OSRM hiện ở frontend cung cấp `distanceMeters`, `durationSeconds` và đường đi phục vụ hiển thị. **Không có hợp đồng hiện hành cho backend ETA gọi OSRM hoặc ghi trực tiếp duration của OSRM vào `shipments.estimated_delivery_at`.** Mọi thay đổi nguồn khoảng cách cần được thống nhất với nhóm phụ trách GPS/Tracking và cập nhật hợp đồng liên quan trước khi triển khai.

## 3. Thiết kế dữ liệu và công thức tính

### 3.1. Điều kiện đầu vào

1. Đọc `shipments` với đúng `shipmentId`; lấy `driver_id`, `current_status`, `dropoff_geom`, `promised_delivery_at`.
2. Nếu chưa có tài xế, thiếu tọa độ giao, hoặc trạng thái là `DELIVERED`/`FAILED_DELIVERY`, không tạo ETA mới.
3. Lấy vị trí **chuẩn tắc mới nhất** do GPS Processing chấp nhận (không sử dụng trực tiếp gói GPS chưa commit). Vị trí phải thuộc đúng tài xế và vận đơn; sự kiện mới được xác định bởi cặp `(recordedAt, sequenceNumber)` theo `isNewer()` trong `gps-contract.ts`.
4. Kiểm tra `recordedAt` và độ mới. Tracking snapshot đang đánh dấu stale khi chênh lệch thời gian **lớn hơn 30 giây**. ETA cần tôn trọng quy tắc này khi hiển thị dữ liệu tức thời; ngưỡng mới phải được thống nhất thay vì tự đặt thêm.

### 3.2. Ước lượng khoảng cách

- Tọa độ đích: `shipments.dropoff_geom` (WGS84/PostGIS `GEOGRAPHY(POINT,4326)`).
- Khoảng cách địa lý giữa điểm GPS và điểm giao có thể tính bằng `ST_Distance(...::geography, dropoff_geom)` (mét). Đây là **khoảng cách mặt đất**, không phải tổng quãng đường đường bộ.
- Để diễn giải thành quãng đường di chuyển dự kiến, cần sử dụng một tuyến đường được chấp thuận, hoặc quy tắc hiệu chỉnh có hệ số `k` được cấu hình và phê duyệt. Với nguồn khoảng cách mặt đất: `distanceEstimateMeters = geoDistanceMeters × k`. Quy tắc chính thức phải xác định nguồn khoảng cách, `k` và giới hạn áp dụng; **không hard-code một hệ số không có căn cứ**.
- Giá trị khoảng cách phải hữu hạn và không âm. Lỗi route provider không được tạo đường/ETA giả. Nếu không có nguồn khoảng cách đáng tin cậy thì trả trạng thái không đủ dữ liệu.

### 3.3. Ước lượng vận tốc

Các nguồn cho phép theo yêu cầu FRD:

1. `speedKmh` hợp lệ từ vị trí mới đã được GPS Processing xác nhận.
2. Vận tốc ước lượng từ các mẫu GPS hợp lệ có `recordedAt` tăng dần, khoảng thời gian dương và khoảng cách hợp lý; cách lấy mẫu/lọc nhiễu phải được xác định trước khi sử dụng.
3. Giá trị vận tốc mặc định được cấu hình theo chính sách đã thống nhất, chỉ dùng khi **đã có vị trí hợp lệ** nhưng thiếu tốc độ đủ tin cậy.

Điều kiện bắt buộc: vận tốc dùng để chia phải `> 0`, hữu hạn; không chọn dữ liệu tới muộn làm nguồn chính, không chia cho thời gian bằng 0. Cách gộp mẫu, ngưỡng phát hiện sai số GPS và giá trị vận tốc dự phòng là tham số vận hành cần chốt trước khi Codex tích hợp; không tự chọn số mặc định.

### 3.4. Thời gian còn lại và thời điểm ETA

Với `D` là khoảng cách ước lượng tính theo mét và `V` là tốc độ ước lượng tính theo km/h:

```text
remainingSeconds = (D / 1000) / V * 3600
estimatedDeliveryAt = now + remainingSeconds
```

- `D ≥ 0`, `V > 0`; mọi đầu vào và kết quả phải hữu hạn. Thời gian còn lại không âm.
- `now` được truyền rõ trong hàm tính để unit test xác định được kết quả; quy tắc làm tròn giây phải ổn định và chốt cùng bộ test.
- Khoảng cách bằng 0 có thể cho thời gian còn lại bằng 0; không tự ép một phút tối thiểu thành ETA backend (frontend hiện chỉ làm tròn thời gian tuyến khi hiển thị).
- Chuyển mốc thời gian sang ISO 8601/UTC khi xuất theo hợp đồng. Khi thiếu dữ liệu, kết quả nghiệp vụ không có ETA hợp lệ, không tự điền `new Date()` để giả lập dự báo.

### 3.5. Đánh giá nguy cơ trễ

Sử dụng nguyên hàm thuần `evaluateLateDelivery()` trong `apps/core-api/src/late-delivery.ts`:

```text
if currentStatus is DELIVERED or FAILED_DELIVERY, or promisedDeliveryAt is null:
  lateRisk = false; isOverdue = false
else:
  lateRisk  = estimatedDeliveryAt != null && estimatedDeliveryAt > promisedDeliveryAt
  isOverdue = now > promisedDeliveryAt
```

So sánh là **lớn hơn nghiêm ngặt**. `lateRisk` khác `isOverdue`; không thêm trạng thái `LATE_RISK`, field `isOverdue` vào REST response hay event cảnh báo mới nếu contract chưa duyệt.

### 3.6. Lưu kết quả, cập nhật đồng thời và tính nhất quán

Các cột `shipments.estimated_delivery_at` và `shipments.late_risk` đã có trong migration `001`. Luồng tự động từ GPS sang tính ETA và ghi các cột này phải tuân thủ các điều kiện tích hợp sau:

- Quyết định rõ trigger tính lại (sau khi GPS Processing commit thành công hoặc cơ chế điều phối khác được nhóm duyệt); không đặt logic cập nhật vào route theo dõi thuần đọc một cách ngầm định.
- Trước khi ghi, kiểm tra lại driver, status và mốc GPS dùng tính; kết quả từ snapshot cũ không được ghi đè giá trị mới hơn. Chọn locking/conditional update có căn cứ với giao dịch shipment hiện tại.
- Định nghĩa cách đồng bộ `estimated_delivery_at` với `late_risk` nếu cùng lưu, không làm mất sự kiện nghiệp vụ hoặc thay đổi `version`/Outbox ngoài quy tắc đã chốt.
- Nếu GPS hoặc route không sẵn sàng, không đánh dấu một ETA cũ thành cập nhật mới; chính sách giữ/clear giá trị đã lưu và biểu diễn độ mới phải được chốt trước khi triển khai.
- Không phát event `LATE_RISK` hoặc tự gắn Notifications vào GPS pipeline khi chưa có hợp đồng trigger, idempotency và quyền được phê duyệt.

## 4. Luồng xử lý

```mermaid
sequenceDiagram
    participant GPS as GPS Processing
    participant PG as PostgreSQL/PostGIS
    participant ETA as ETA Calculation
    participant UC07 as Late Assessment
    participant API as Shipment / Tracking API
    participant UI as Frontend
    GPS->>PG: Commit vị trí mới nhất hợp lệ
    Note over GPS,ETA: Cơ chế kích hoạt tính lại ETA cần được nhóm chốt
    ETA->>PG: Đọc Shipment, driver, dropoff và GPS mới nhất
    PG-->>ETA: Dữ liệu chuẩn tắc + deadline
    ETA->>ETA: Kiểm tra độ mới, khoảng cách, tốc độ
    alt Dữ liệu hợp lệ và chưa terminal
        ETA->>ETA: Tính remainingSeconds và estimatedDeliveryAt
        ETA->>UC07: Đánh giá với promisedDeliveryAt
        UC07-->>ETA: lateRisk, isOverdue
        Note over ETA,PG: Cơ chế ghi ETA / lateRisk phải giữ tính nhất quán
    else Thiếu / stale / không hợp lệ
        ETA-->>ETA: Không tạo ETA mới như thể có dữ liệu tin cậy
    end
    UI->>API: Đọc Shipment/Tracking (JWT)
    API->>PG: Đọc ETA và quyền truy cập
    PG-->>API: Trạng thái và estimatedDeliveryAt
    API-->>UI: Response/SSE snapshot hiện hành
    Note over UI: OSRM tuyến tham khảo độc lập với ETA nghiệp vụ
```

**Nguyên tắc đọc:** sơ đồ thể hiện luồng thiết kế và ranh giới tích hợp. Các bước trigger/cập nhật ETA trong sơ đồ không hàm ý phát sinh event mới trên RabbitMQ.

## 5. Ngoại lệ, bảo mật và phục hồi

| Tình huống | Cách xử lý | Bất biến |
|---|---|---|
| GPS không tồn tại/sai tài xế | Không tính ETA | Không lộ dữ liệu của vận đơn khác |
| GPS stale/đến muộn/trùng | Không dùng để ghi dự báo mới | Vị trí và ETA không lùi về điểm cũ |
| Tốc độ thiếu, 0, không hữu hạn | Fallback theo cấu hình được duyệt hoặc ETA không khả dụng | Không sinh `Infinity`/`NaN` |
| Không xác định được tuyến | Trả không khả dụng hoặc phương pháp khoảng cách được duyệt | Không bịa tuyến thực |
| Không có hạn cam kết | Tính ETA nếu đủ dữ liệu; không suy diễn nguy cơ trễ | Không phát cảnh báo giả |
| Trạng thái kết thúc | Ngừng tạo/cảnh báo ETA mới | State Machine không thay đổi |
| Redis/OSRM lỗi | Tách lỗi projection/frontend route khỏi dữ liệu bền vững | API theo dõi và shipment vẫn có cơ chế đọc hiện có |
| Thay tài xế/concurrent update | Kiểm tra lại điều kiện trước khi ghi | Không ghi dự báo dựa trên tài xế cũ |
| Actor không đủ quyền | Áp dụng JWT/RBAC hiện có | Không lộ tọa độ hoặc ETA |

Không ghi tọa độ nhạy cảm, JWT hoặc secret vào log không được bảo vệ. Các phép kiểm thử tích hợp dùng database và dữ liệu giả riêng, không chạy lệnh xóa volume có dữ liệu thật.

## 6. Điểm triển khai và giới hạn thay đổi

| Hạng mục | File liên quan | Giới hạn |
|---|---|---|
| Shipment / điểm giao / lưu trữ ETA | `apps/core-api/src/shipments.ts`, `database/migrations/001_initial_schema.sql` | Không tự thêm cột hoặc sửa hợp đồng response |
| Nguồn GPS | `apps/core-api/src/gps-contract.ts`, `gps-processor.ts`, `tracking-cache.ts`; `database/migrations/002_gps_tracking.sql` | Không sửa pipeline GPS Processing chỉ để tạo ETA |
| ETA Calculator | Module Core API sẽ được chọn sau khi review kiến trúc, kèm unit test mới | Pure calculation tách khỏi I/O, tham số cấu hình có căn cứ |
| Late Assessment | `apps/core-api/src/late-delivery.ts`, `test/late-delivery.test.ts` | Tái sử dụng quy tắc `lateRisk/isOverdue`, không đổi State Machine |
| Read Tracking/Shipment | `apps/core-api/src/tracking-routes.ts`, `shipments.ts` | Không tự tạo endpoint hoặc SSE event mới |
| Client route reference | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts`, `TrackingMap.tsx` | Tuyến OSRM không cập nhật ETA backend |
| Notifications | `docs/features/notifications/`, `docs/api/event-contract.md` | Trigger/event/payload cần đồng thuận trước khi lập trình |

## 7. Thiết kế kiểm thử

| Acceptance Criteria | Phép thử | Test ID | Mã nguồn/test tương ứng |
|---|---|---|---|
| `ETA-AC-01`, `05`, `07`, `09` | Unit: valid location, distance, speed và công thức theo đồng hồ giả | `TC-ETA-01` | Unit ETA mới, dự kiến `apps/core-api/test/eta-estimation.test.ts` |
| `ETA-AC-04`, `06`, `08` | Unit: GPS stale, speed 0/`null`, distance lỗi và fallback | `TC-ETA-02`, `ETA-TC-DISTANCE-01` | Unit ETA mới; code hiện có kiểm tra route `test/delivery-route.test.ts` |
| `ETA-AC-11`, `12` | Unit: hai phía deadline và ranh giới bằng hạn | `TC-ETA-03` | `apps/core-api/test/late-delivery.test.ts` |
| `ETA-AC-13` | Unit: terminal, thiếu hạn, không tính cảnh báo mới | `TC-ETA-04` | `late-delivery.test.ts`; integration dự kiến |
| `ETA-AC-02`, `03`, `17` | Integration: ownership, out-of-order, đổi tài xế, ghi đồng thời | `ETA-TC-AUTH-01`, `ETA-TC-ORDER-01`, `ETA-TC-PERSIST-01` | `apps/core-api/test/eta-estimation.integration.ts` (dự kiến) |
| `ETA-AC-10`, `16` | API: quyền đọc và sử dụng trường ETA có sẵn | `ETA-TC-READ-01`, `ETA-TC-AUTH-02` | Test API/integration mới nếu cần |
| `ETA-AC-14`, `15` | Frontend: tuyến tham khảo, lỗi OSRM không làm mất tracking | `ETA-TC-UI-01`, `ETA-TC-UI-02` | `test/delivery-route.test.ts`, test UI mới nếu cần |
| `ETA-AC-18` | Integration theo trigger/contract đã phê duyệt, test chống gửi trùng | `ETA-TC-INTEGRATION-01` | Test phối hợp UC07/UC08, dự kiến |

**Lệnh kiểm thử khả dụng** (ở `apps/core-api`): `npm run build`, `npm test`; bài test riêng `npx tsx --test test/late-delivery.test.ts`, `npx tsx --test test/delivery-route.test.ts`. `npm test` chạy `test/*.test.ts`, **không tự chạy** `*.integration.ts`. Các lệnh integration chỉ thực hiện sau khi có file test, database test và các dependency yêu cầu. Ở `apps/frontend`: `npm run lint`, `npm run build`. Không suy diễn rằng các lệnh này đã PASS chỉ từ việc hiện diện trong repository.
