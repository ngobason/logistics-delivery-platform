# ETA Estimation – Thiết kế kỹ thuật

## 1. Ranh giới và trách nhiệm thành phần

ETA Estimation cung cấp rule ETA và thiết kế mở rộng AI-first C4.9.1c bằng frozen model/service hiện có. Mục 8 quy định resolver, mode và metadata cho reads; các phần công thức rule bên dưới tiếp tục áp dụng cho rule/fallback và GPS Notification. Không biến Tracking thành producer GPS hoặc thêm trạng thái vận đơn. Tài liệu mô tả thiết kế, không xác nhận implementation/test đã hoàn tất.

| Thành phần | Trách nhiệm | File / nguồn hiện hành |
|---|---|---|
| Shipment Data | Cung cấp `driver_id`, `current_status`, `dropoff_geom`, `estimated_delivery_at`, `promised_delivery_at`, `late_risk` | `database/migrations/001_initial_schema.sql`, `apps/core-api/src/shipments.ts` |
| GPS Processing | Chống trùng, kiểm tra thứ tự, ghi lịch sử và vị trí mới nhất | `apps/core-api/src/gps-processor.ts`, `gps-contract.ts`; `database/migrations/002_gps_tracking.sql` |
| Tracking Snapshot | Đọc vị trí liên quan vận đơn, đánh dấu stale, trả ETA động | `apps/core-api/src/tracking-routes.ts`, `tracking-cache.ts` |
| ETA Calculation | Kiểm tra khoảng cách, tốc độ và tính ETA từ thời điểm được truyền vào | `apps/core-api/src/eta-estimation.ts` |
| Delivery Exceptions | Đánh giá `lateRisk` và `isOverdue`, không ghi dữ liệu | `apps/core-api/src/late-delivery.ts` – `evaluateLateDelivery()` |
| Frontend Reference Route | Tải và hiển thị tuyến đường OSRM tham khảo, độc lập với ETA backend | `apps/frontend/src/delivery-route.ts`, `use-delivery-route.ts`, `TrackingMap.tsx` |
| Notifications | Tiêu thụ cảnh báo khi có trigger được phê duyệt | `docs/features/notifications/` và Event Contract |

## 2. Hợp đồng giao tiếp và dữ liệu

| Hợp đồng hiện có | Dữ liệu ETA liên quan | Quy tắc |
|---|---|---|
| `GET /api/v1/shipments` và `GET /api/v1/shipments/{shipmentId}` | `estimatedDeliveryAt`, `promisedDeliveryAt`, `lateRisk`, `isOverdue` | Tính khi đọc sau kiểm tra JWT/RBAC và quyền theo đối tượng. Các API lệnh tiếp tục dùng trường đã lưu. |
| `GET /api/v1/shipments/{shipmentId}/tracking` | `estimatedDeliveryAt` và vị trí hiện hành | Trả ETA động từ helper dùng chung, `location`, `stale`, `complete` |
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

### 3.4. Thời gian còn lại và thời điểm ETA theo rule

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

Tính khi đọc Shipment và Tracking đã qua kiểm tra quyền. Mỗi phản hồi dùng một thời điểm đánh giá của server. Danh sách thực hiện tối đa một truy vấn GPS theo lô cho trang đã phân quyền. Chi tiết chỉ tra GPS cho vận đơn đã được phép đọc. Hai API không dùng ETA đã lưu làm dự phòng.

ETA và hai cờ chỉ tồn tại trong phản hồi. Luồng đọc không ghi DB, không đổi trạng thái, `version`, `updated_at` hoặc bản ghi GPS, và không thêm History hay Outbox. Lệnh Shipment tiếp tục dùng các trường đã lưu.

## 4. Luồng xử lý rule (AI-first mở rộng tại Mục 8)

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

**Giới hạn hiện tại:** Khi xe dừng hoặc tốc độ đo không phù hợp, ETA không khả dụng. ETA có thể thay đổi giữa các lượt đọc khi cùng điểm GPS còn mới, vì thời điểm đánh giá thay đổi.

Hàm tính theo quy tắc là nguồn của mode rule/shadow, fallback trong ai-first và nguồn Notification GPS. AI-first không thay hàm rule bằng lời gọi HTTP.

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

The rule integration uses `readLiveShipmentEtas()` after authorization for REST, initial SSE and five-second polls. Section 8 extends public reads through a shared resolver while retaining this rule-only helper for GPS. GPS pushes reuse only a still-valid previous ETA together with its original observation metadata. Active polls preserve newer positions for the same assignment without relabelling the ETA observation. Terminal polls send the frozen location, unavailable ETA, complete event and close. Errors close an opened SSE stream. Subscriber emit/ACK, expiry, heartbeat and completion remain under their existing lifecycle. No ETA or business data is persisted.

Integration verification: `test/journey-tracking.integration.ts` for production HTTP routes, permissions, cursor/backfill and shared ETA; `test/gps.integration.ts` for real Worker deduplication, ordering and SSE lifecycle.

## 8. C4.9.1c — AI-first architecture and runtime semantics

This section defines the approved read extension and takes precedence over earlier rule-only descriptions for public reads. Requirements/AC are in requirements.md section 8; proposed implementation tasks and exact file scope are in tasks.md section 6. No production code or test changes are implied by this design.

### 8.1. Modes and configuration compatibility

| Configuration | Effective behavior |
|---|---|
| Explicit exact `AI_ETA_MODE=rule` | Rule only; ignore legacy flag and unused AI connection settings |
| Explicit exact `shadow` or `ai-first` | That mode wins even if legacy flag is false/invalid; validate active AI settings |
| Mode absent, exact `AI_ETA_ENABLED=true` | Shadow, preserving existing rollout semantics |
| Mode absent, enabled absent or exact false | Rule without inference |
| Mode present but empty/unknown, invalid legacy flag when mode absent, or invalid active settings | Effective rule; sanitized configuration diagnostic |

Invalid explicit mode must not fall through to a legacy enable flag. Missing required URL/timezone for an active mode is invalid active configuration. Preserve trusted HTTP(S) origin validation (no credentials/path/query), named IANA timezone validation, timeout integer 1–1000 ms and max-in-flight integer 1–16. Keep defaults 50 ms and 1 in the existing bounded client. Deployment timezone remains `Asia/Ho_Chi_Minh`; this design does not change it to Lisbon. Record effective mode and bounded field/reason diagnostics, never raw invalid values, URL or environment content. Mode selection is startup configuration; restart replaces the runtime and clears caches.

Rule performs no inference. Shadow preserves rule public ETA and submits authorized REST observations after response/connection release, as today; SSE remains rule in shadow. AI-first uses the resolver for List, Detail, Tracking REST and initial/scheduled SSE. A valid AI result wins; otherwise rule wins if still eligible, else unavailable. No per-request retry, background read-triggered write or new public endpoint.

### 8.2. Shared resolver and database boundaries

Use one runtime per API process with one existing AI client, success cache and single-flight registry. Keep `readLiveShipmentEtas()` rule-only for GPS; do not inject the public AI resolver into GPS, database transactions, Outbox or Notification Worker.

1. Authenticate active actor and authorize every requested shipment using current RBAC/object rules. Canonicalize server-read IDs. Authorization runs even on a cache hit.
2. Materialize an authorized snapshot: shipment ID/version/status/current assignment, destination identity, promise and canonical GPS event/time/distance/speed. List retains one batched GPS SELECT, not per-row queries. Only committed matching GPS with age 0–30000 ms inclusive, valid coordinates/distance and speed 5–120 km/h inclusive is eligible. Redis/history may supply Tracking location, never substitute ETA inputs.
3. Release all checked-out connections before resolver cache/flight lookup and AI waiting. Do not open a transaction around inference. Collect only the four accepted model features across the service boundary.
4. Resolve cache hits, join existing flights and submit admitted misses as ordered batches. Bound the entire synchronous AI phase by the configured client timeout, including any scheduling/flight join time; joining an old flight does not grant a fresh transport deadline. No additional polling/retry of the model.
5. Before publishing an awaited result, perform a short authorized identity/status recheck, batched for a List, without holding a connection across inference. Release that connection before sending. Changed assignment/version/destination or terminal status invalidates the captured resolution; do not infer again in the same request or attach it to a new identity. Denied authorization follows existing denial behavior. Unchanged identity can use the captured canonical fix if still fresh; this is not a database-wide atomic snapshot guarantee.
6. Capture one final response evaluation time after waiting/recheck. Revalidate GPS freshness at that time for AI, cached results and rule fallback. If expired, clear ETA and metadata; do not use a pre-wait rule value. Calculate rule fallback and `isOverdue` using this evaluation time. Apply selected ETA to `evaluateLateDelivery()` for Shipment reads. No mutation of promise, stored ETA/late-risk, status, version, updated_at, History or Outbox.

Internal resolution carries ETA/source, GPS observation identity/time, shipment generation/assignment and fixed model/feature-policy identity. It does not cache an authorized response or late-risk flags. No valid shared input means unavailable, not an AI-only attempt. State can change immediately after the final query, as with existing reads; no locks are held until browser receipt.

### 8.3. Time anchors, validation and approved duration limit

```text
ruleDurationMs = round((distanceMetres / 1000) / speedKmh * 3600 * 1000)
ruleArrival = responseEvaluationTime + ruleDurationMs
aiDurationMs = round(predictedSeconds * 1000)
aiArrival = GPS.recordedAt + aiDurationMs
```

AI time features use the GPS measurement instant in `Asia/Ho_Chi_Minh`, h23 hour and Monday=0 weekday. Do not add inference latency or GPS age to AI arrival, or re-anchor cached duration on each read. Millisecond rounding occurs once. Rule formula/rounding stays unchanged; rule and AI can differ because their anchors differ.

Reuse the client checks: exact `v2-mae/hgb-b-mae`, strict response shape/count/order, finite nonnegative duration, safe integer milliseconds, valid HTTP/content type, no redirects and <=16 KiB decoded response. Additionally reject overflow after adding recordedAt, arrival earlier than final evaluation time, and `aiDurationMs <= 0` for any strictly positive distance (including a tiny positive duration rounded to zero). No epsilon distance exemption is introduced. At zero distance, zero duration is only usable if arrival is not already past; otherwise rule fallback applies. Never clamp rejected AI values to now or to a rule estimate. Malformed batch/schema invalidates that batch; semantic rejection of one valid numeric prediction only falls back that item.

**Approved D-ETA-DURATION (C4.9.2):** authoritative AI duration must be in **0–7200 seconds inclusive** before rounding. Values above 7200 trigger normal rule fallback without clamping; zero for positive distance (including positive duration rounded to zero) remains unusable. This is an approved conservative model-scope guard, informed by preprocessing's default `max_trip_seconds=7_200` and observation labels, not a delivery SLA or a change to the frozen model. Rule duration is not capped. No new environment setting is added. Verify zero, exactly 7200 and just-above-7200 boundaries independently of freshness/past-arrival guards. C4.9.2 implements the core abstraction only; cache/dedup/batching and REST/SSE integration remain for C4.9.3.

### 8.4. Cache, single-flight and admission

Initial per-process bounds are success TTL <=5000 ms, 1000 LRU entries, **100 unique pending observations** (queued plus submitted unresolved observations) and **1000 waiter registrations** across the resolver. These are initial bounded implementation parameters, not new environment/API fields. Admission overflow returns rule/unavailable immediately. The pending cap is global, not per browser/request. No waiting queue for a saturated client, unbounded cross-request batching window or same-request retry is allowed. Dispatch admitted misses immediately in batches of 1–100; List's existing maximum page is one batch. Mixed cache hits/joins/misses must retain shipment mapping and response order.

Register a per-observation flight before submission so Detail/SSE can join an observation contained in a List batch. Key identity includes canonical shipment ID, current driver/assignment, shipment version/status, destination identity, GPS event ID/recordedAt, actual distance/speed/time feature values, timezone, frozen model version and feature-policy version. Changed input cannot share a flight. Cache only validated successful AI arrival/duration with that identity, never PII/whole responses, failed results or selected rule timestamps.

Success reuse expires at the earliest of creation+5 seconds, GPS recordedAt+30 seconds and predicted arrival. Recheck final GPS age and arrival even for a cache hit. LRU eviction, key mismatch, restart/shutdown and expiry remove reuse; an old in-flight result cannot overwrite a newer key/generation. No failure cache: next request may try after capacity/service recovery. No extra infrastructure or cross-process synchronization is added. Each process can infer the same observation independently; temporary AI/rule differences across instances or over time are permitted and observable, not a promise of identical timestamps for every request.

Each waiter has its own cancellation/deadline. Cancel/detach one waiter without aborting a shared flight needed by another waiter or another item in its batch. Abort batch transport when no consumers remain, or globally on shutdown. Always remove waiter registrations/timers and settled flights, including failures; detached work cannot create a late public update. The existing client retains transport capacity until stream/transport cleanup settles even if it returned timeout; the resolver must not bypass that saturation protection. A stuck transport can cause continued fallback; Node HTTP cancellation does not promise Python CPU preemption.

### 8.5. SSE lifecycle and metadata

Initial/scheduled ai-first snapshots use the same bounded resolver as REST. Preserve five-second refresh cadence, per-stream non-overlapping poll guard, authentication/ownership refresh, token expiry, heartbeat, backpressure, snapshot/complete events and terminal frozen location. Inference never runs or waits in the synchronous GPS subscriber callback; subscriber emit/ACK ordering is unchanged.

Capture stream generation, assignment/version and ETA observation identity before asynchronous work. Before applying a result, check consumer connected/not ended, token validity, generation, assignment and terminal state. Invalidate on changed identity/terminal, do not let late promises restore an old snapshot. If a newer position overtakes a poll, preserve its position as today but retain the ETA's actual `etaObservedAt`; never set observedAt to the newer position time merely because it is displayed together. Schedule no extra unbounded inference for GPS pushes. A push may reuse only the previous still-fresh, eligible ETA with unchanged metadata. Clear past arrival, stale GPS observation or known ineligible/changed assignment to null/unavailable; apply the same expiry check on heartbeat/scheduled sends. The UI also ages retained ETA between frames, so an expired estimate is not displayed while waiting for the next server refresh. Server cannot retract bytes already delivered.

### 8.6. API compatibility, UI and business invariants

`ShipmentRead` (List items/Detail) and `TrackingSnapshot` (REST/SSE) add optional `etaSource` enum ai/rule/unavailable and nullable date-time `etaObservedAt`. They are absent from base `Shipment`/command schemas. New servers emit both fields together: non-null ETA has source ai/rule and observedAt equal to the canonical GPS recordedAt used; null ETA has unavailable/null. Source is the actual selected source, not configured mode; shadow therefore reports rule. Observation time is provenance for both sources, not the rule calculation anchor. Metadata is not a confidence score. `estimatedDeliveryAt` retains its nullable date-time type and existing requiredness.

Old clients can ignore additional fields. New clients accept old servers with no metadata, use a generic ETA label and do not guess rule/AI. Show AI/rule/unavailable labels when metadata is present. For retained SSE ETA, age the ETA observation separately from latest location; do not treat snapshot.stale (a location flag) as ETA provenance. After command responses, refetch the authorized read endpoint for live ETA/risk rather than merging stored command ETA with old live-source metadata. OSRM remains reference route information only.

Public `lateRisk` compares selected public ETA strictly after promisedDeliveryAt; `isOverdue` compares final evaluation time strictly after promise, regardless of ETA. Missing promise or terminal shipment makes both flags false; terminal ETA is null. No new risk fields on Tracking, event, persistent AI ETA or state-machine changes.

Automated notifications remain rule-based in GPS processing using `readLiveShipmentEtas()` inside its existing transaction, with version checks, once-per-shipment milestone deduplication and terminal suppression unchanged. Reads never enqueue notifications. A historical rule-triggered notification may differ from current AI public risk; a current AI lateRisk may have no corresponding automatic notification. Notifications are historical rule observations, not a promise that current risk is true. `docs/features/delivery-exceptions/design.md` selected-ETA comparison and `docs/features/notifications/design.md` rule-helper/trigger semantics remain applicable; no edits to those feature contracts are required by this design.

### 8.7. Observability, measurement and model limitations

Keep aggregate counters for inference outcomes and resolver outcomes, configured/effective mode, actual AI usage, fallback reasons, cache hit/miss/eviction, flight joins, admission rejection and active/pending/waiter gauges. Labels are fixed mode, endpoint class, source, bounded reason and accepted model version; no actor/shipment/driver/event IDs, coordinates, addresses, tokens, payloads, raw URLs or exception text. Model identity uses an info gauge. Histogram buckets must support inference and total resolver-wait p50/p95/p99. Existing client maps 503 to service_unavailable, so do not claim separate busy/not-ready metrics without safely available evidence.

Define AI usage rate as AI-selected eligible ai-first item resolutions / eligible ai-first item resolutions (hits and joins included). Define fallback rate over the same denominator for items not using AI; distinguish GPS-ineligible unavailable items outside that denominator. Inference success rate counts HTTP batches, not items/resolutions. Separate cancellation/no-publication from actual public usage. Sample paired AI/rule aggregate deltas on the same observation and common GPS anchor for model-duration comparison; public timestamp comparison must declare differing anchors. Neither paired agreement nor HTTP success is accuracy.

Preserve 50 ms default until a bounded measurement justifies change. Proposed focused experiment: batches 1/20/100; cache hit/miss, concurrent REST and SSE viewers, warm/restart, outage/saturation/recovery; finite run duration and sample count declared in advance. Compare 50/100/150 ms candidate budgets using the existing config, not a changed default. Record environment/resources, throughput/errors, inference/resolver/end-to-end p50/p95/p99, AI usage/fallback, CPU/memory and DB connection occupancy. Account for auth/DB/recheck/serialization and compare **whole Tracking Read p95 <=150 ms (NFR03)**, including representative 300–800 request/s load in the NFR plan. Also check GPS push responsiveness against NFR05 p95 <=2 seconds. A larger timeout alone cannot satisfy both AI usage and Tracking latency. Do not execute this experiment as part of documentation work.

The frozen model learned Porto trajectories, Lisbon local time, Haversine distance, segment-derived speed and a final recorded fix treated as known destination. Production uses Vietnam local time, PostGIS geography and device-reported speed for delivery shipments. These are domain/feature shifts; clipping negative outputs to zero is another reason for the zero-distance guard. Frozen Porto test evaluation measures that dataset's model error. Integration checks establish contracts/anchors/fallback. Runtime reliability checks establish availability/latency/cancellation. None establishes unverified Vietnam production accuracy; representative actual-delivery evaluation is separate and cannot be inferred from shadow success counters.

### 8.8. Shutdown and remaining decisions

On shutdown stop admission, cancel all resolver waiters/owned transports, clear cache/flights/timers and invoke the existing idempotent client.close(). Retain bounded cleanup observation and existing HTTP/SSE resource shutdown; do not await an unbounded transport/Python computation or claim close() itself drains work. Suppress late publication and observe promise rejections. Keep existing Compose service/internal network and frozen model artifact; no new infra/migration.

D-ETA-DURATION is approved by C4.9.2 as 0–7200 seconds inclusive for authoritative AI only. Timeout tuning still requires measurement and a separate justified default change; production accuracy remains an evaluation limitation, not a resolved claim. Initial TTL/cache/pending/waiter bounds and timezone above remain the later integration design parameters. Any later change to risk/notification semantics, model or public fields requires separate approval.
