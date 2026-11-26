# GPS Processing – Implementation Tasks

## 1. Nguyên tắc thực hiện

Đọc `AGENTS.md`, `requirements.md` và `design.md` của feature này, sau đó **đối chiếu trực tiếp mã nguồn và tests trong nhánh hiện hành**. Task là đơn vị kiểm chứng, không đồng nghĩa phải viết lại toàn bộ code. Với mỗi task, Codex cần kiểm kê hành vi đã có, chỉ nêu chính xác phần còn thiếu rồi xin triển khai task được chỉ định. Nếu các thành phần GPS nằm ở nhánh khác, dừng để báo cáo phụ thuộc; không tự merge/cherry-pick hay tái tạo module chỉ để làm task.

Trước khi thay đổi, báo cáo: **Task ID → Requirements/AC → code và tests hiện có → điểm thiếu → file dự kiến sửa → phép kiểm tra**. Không tự sửa OpenAPI, event schema, migration, Redis key, tên queue, chính sách retry hoặc thiết kế kiến trúc nếu chưa được phê duyệt; không tự commit, push hoặc tạo PR. Phải tách biệt kết quả *đã chạy* với bài test *được đề xuất*.

Chỉ thực hiện kiểm thử RabbitMQ/PostgreSQL/Redis trên **stack GPS test cô lập** định nghĩa tại `apps/core-api/test/compose.yaml`; không dùng `.env`, database hoặc broker sản xuất để tạo lỗi, xóa queue, thay đổi schema hay dừng Worker. Không dùng `docker compose down -v` với dữ liệu cần giữ.

**Ranh giới feature:** các task này xử lý Consumer, ledger/history/latest, Redis projection, RabbitMQ tracking publisher, ACK/retry/DLQ và health/observability. Không triển khai GPS Ingestion API, frontend/SSE, Dispatch hay Shipment Status ở đây.

## 2. Phụ thuộc giữa các task

```mermaid
flowchart TD
    T01[GP-TASK-01 Consumer & Schema] --> T02[GP-TASK-02 Batch & Flush]
    T02 --> T03[GP-TASK-03 Durable Deduplication]
    T03 --> T04[GP-TASK-04 PostGIS History & Latest]
    T04 --> T05[GP-TASK-05 Canonical Redis Projection]
    T05 --> T06[GP-TASK-06 ACK & Recovery Boundary]
    T06 --> T07[GP-TASK-07 Retry, DLQ & Poison Isolation]
    T07 --> T08[GP-TASK-08 Worker Lifecycle & Observability]
    T08 --> T09[GP-TASK-09 E2E, Load & Recovery Tests]
```

Các mũi tên biểu thị phụ thuộc hành vi và thứ tự kiểm tra khi cần bổ sung. Task có hành vi đã đáp ứng chỉ cần chứng minh bằng code/test, không bắt buộc sửa file.

## 3. Danh sách task

### GP-TASK-01 – Consumer, topology và kiểm tra hợp đồng GPS

**Yêu cầu:** `GP-REQ-01`, `GP-REQ-02`.

**Acceptance Criteria:** `GP-AC-01`, `GP-AC-02`.

**Phụ thuộc:** Không; để chạy integration cần các dịch vụ thử nghiệm và migration GPS.

**File liên quan:** `apps/core-api/src/gps-worker.ts`, `apps/core-api/src/gps-broker.ts`, `apps/core-api/src/gps-contract.ts`, `apps/core-api/test/gps-contract.test.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Đọc `connectGpsBroker` và xác minh exchange `logistics.events`, routing key `driver.location.recorded`, queue `tracking.locations`, DLX `tracking.dead` và các binding bền vững. Kiểm tra Worker consume đúng queue với `{noAck:false}` và `prefetch(50)`.
2. Kiểm tra việc parse từng message JSON bằng `gpsEventSchema` (đúng `DRIVER_LOCATION_RECORDED`, version `1`, UUID, timestamp, các trường dữ liệu), không tin payload ngoài schema.
3. Đối chiếu nhánh nhận message hỏng: NACK với `requeue=false`, dead-letter tới `tracking.locations.dead`, không gọi DB processor hoặc Redis.
4. Chỉ bổ sung/sửa phần sai; không tạo endpoint HTTP Worker hoặc đổi event envelope.
5. Cập nhật test cho JSON không parse được, version sai, thiếu trường, message hợp lệ và việc poison không tạo dữ liệu bền vững.

**Kiểm thử:** `TC-UC04-01`, `TC-UC04-11`; test liên quan trong `gps-contract.test.ts` và `gps.integration.ts`.

**Lệnh kiểm tra (PowerShell, từ thư mục gốc repository):**

```powershell
cd apps/core-api
npm run typecheck
npm test
# Khi test infrastructure riêng đã khởi động:
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không thay thông số exchange/routing key, yêu cầu `schemaVersion=1` hoặc chức năng GPS Ingestion publisher nếu không có quyết định riêng.

**Hoàn thành khi:** Message hợp lệ vào luồng xử lý và ACK theo kết quả processor; message poison được dead-letter, không ghi history, không treo Consumer; các phép kiểm thử tương ứng đạt.

### GP-TASK-02 – Micro-batch và cơ chế flush không bị kẹt

**Yêu cầu:** `GP-REQ-03`.

**Acceptance Criteria:** `GP-AC-03`.

**Phụ thuộc:** `GP-TASK-01`.

**File liên quan:** `apps/core-api/src/gps-worker.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Kiểm tra queue `pending`, timer và `flushing` để bảo đảm mỗi lượt lấy tối đa 50 message đã parse; batch chưa đạt ngưỡng vẫn flush sau 250 ms.
2. Xác minh việc hoàn tất một flush không làm bỏ quên message vừa vào lúc flush đang chạy. Không tạo xử lý chồng chéo gây mất ACK hoặc giữ mãi message trong `pending`.
3. Đối chiếu `settle` với xử lý thành công/thất bại; ACK được giữ ở tầng Worker, không tách Redis projection hoặc tracking publish có confirm (nếu có vận đơn) khỏi điều kiện ACK thành công.
4. Bổ sung kiểm thử 1, 49, 50, 100 điểm, sau đó gửi một batch nhỏ; kiểm tra đủ `eventId` trong history sau khi Worker xử lý xong.
5. Nếu cần thay đổi timer hoặc buffer, giữ nguyên yêu cầu thông lượng/cách ACK; không tự tăng `prefetch` để sửa test.

**Kiểm thử:** `TC-INT-06`, `TC-UC04-01`; bài test `full 50-point batches flush and later small batches still schedule` trong `gps.integration.ts`.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không nâng kích thước HTTP batch quá 100, không thay semantics Consumer từ manual ACK sang auto ACK.

**Hoàn thành khi:** Không mất hoặc giữ vô hạn các message hợp lệ; batch 50 và batch nhỏ đến sau được xử lý; test tích hợp liên quan đạt.

### GP-TASK-03 – Chống trùng eventId bền vững trên toàn bộ lịch sử

**Yêu cầu:** `GP-REQ-04`, `GP-REQ-05`.

**Acceptance Criteria:** `GP-AC-04`, `GP-AC-05`, `GP-AC-08`.

**Phụ thuộc:** `GP-TASK-02`.

**File liên quan:** `apps/core-api/src/gps-processor.ts`, `database/migrations/001_initial_schema.sql`, `database/migrations/002_gps_tracking.sql` (**chỉ tham chiếu**), `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Xác minh loại trùng **trong batch** bằng `eventId`, giữ lần xuất hiện đầu tiên và giữ đúng payload của lần đầu.
2. Đối chiếu `gps_processed_events.event_id` là PRIMARY KEY toàn cục không phân vùng, không phụ thuộc uniqueness `(gps_event_id, recorded_at)` của history.
3. Kiểm tra `INSERT ... ON CONFLICT (event_id) DO NOTHING RETURNING payload`; chỉ payload `RETURNING` được phép thêm history và xét latest. Event cũ không được ghi lại payload dù lần sau gửi nội dung khác.
4. Kiểm thử gửi cùng ID lặp trong một batch, sau Worker restart và với payload khác; so ledger payload/history count, không chỉ dựa vào Redis.
5. Bổ sung test `GP-TC-02` về ID lặp qua ranh giới partition tháng; không sửa migration để đáp ứng test, trừ khi phát hiện một mâu thuẫn cấu trúc cần được người dùng phê duyệt.

**Kiểm thử:** `TC-UC04-07`; **bổ sung nếu thiếu:** `GP-TC-01` (same ID/different payload), `GP-TC-02` (cross-month ID).

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không chuyển ledger thành bảng phân vùng theo thời gian; không đổi `eventId`, không thêm cơ chế từ chối API khi payload lặp khác vì API không thuộc feature này.

**Hoàn thành khi:** Một ID không thể tạo hơn một dòng ledger hoặc history trong mọi lần redelivery; payload đầu tiên được bảo toàn; các trường hợp biên có test xác minh.

### GP-TASK-04 – Ghi lịch sử PostGIS và cập nhật latest đúng thứ tự

**Yêu cầu:** `GP-REQ-05`, `GP-REQ-06`, `GP-REQ-07`.

**Acceptance Criteria:** `GP-AC-01`, `GP-AC-06`, `GP-AC-07`, `GP-AC-09`.

**Phụ thuộc:** `GP-TASK-03`.

**File liên quan:** `apps/core-api/src/gps-processor.ts`, `database/migrations/001_initial_schema.sql`, `database/migrations/002_gps_tracking.sql` (**chỉ đối chiếu**), `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Kiểm tra transaction gồm insert ledger, insert history và conditional upsert latest. Mọi câu ghi dùng cùng connection, có `BEGIN/COMMIT/ROLLBACK` thích hợp.
2. Xác nhận chuyển đổi `longitude` trước `latitude` với `ST_MakePoint` và SRID 4326; các trường `speed_kmh`, `heading`, `sequence_number`, `recorded_at`, `received_at`, `gps_event_id` không bị đổi nghĩa.
3. Đối chiếu `DISTINCT ON (driver_id)` chọn điểm lớn nhất trong batch; upsert latest chỉ khi cặp `(recorded_at, sequence_number)` **lớn hơn** hiện tại. Đảm bảo timestamp là khóa chính để xử lý reset sequence từ thiết bị.
4. Viết hoặc mở rộng test A(t2, seq20), B(t1, seq100) đến muộn, C(t2, seq21), D(t2, seq21); lịch sử chứa các ID mới, latest tiến tới C nhưng không bị B/D ghi đè.
5. Kiểm thử transaction với FK sai cùng event hợp lệ theo cơ chế phân lập lỗi Worker; không biến một trường hợp FK lỗi thành commit một nửa.

**Kiểm thử:** `TC-UC04-08`, `TC-INT-06`; **bổ sung nếu thiếu:** `GP-TC-03` (mixed FK-invalid/healthy batch).

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không thay ràng buộc DB hoặc partition, không gắn một vị trí với vận đơn khác từ suy luận của Worker.

**Hoàn thành khi:** Mọi event ID mới hợp lệ được lưu history với tọa độ đúng; latest chỉ tiến; rollback bảo toàn tính nguyên tử; test dữ liệu trễ/đồng thời/FK đạt.

### GP-TASK-05 – Đồng bộ Redis từ canonical latest và chống hiển thị lùi

**Yêu cầu:** `GP-REQ-08`, `GP-REQ-09`.

**Acceptance Criteria:** `GP-AC-06`, `GP-AC-11`, `GP-AC-12`.

**Phụ thuộc:** `GP-TASK-04`.

**File liên quan:** `apps/core-api/src/gps-processor.ts`, `apps/core-api/src/tracking-cache.ts`, `apps/core-api/src/tracking-updates.ts`, `apps/core-api/src/gps-publish.ts`, `apps/core-api/src/gps-contract.ts`, `apps/core-api/test/gps.integration.ts`, `apps/core-api/test/tracking-updates.integration.ts`.

**Thực hiện:**

1. Đối chiếu truy vấn `driver_latest_locations` sau các thao tác ghi, **trong transaction trước COMMIT**, cho mọi driver thuộc batch, kể cả event đã xử lý trước đó. Redis projection và tracking publish phải nhận trạng thái canonical chứ không phải payload redelivery có timestamp cũ.
2. Kiểm tra Lua `PROJECT_LOCATION`: so sánh `time`/`seq` nguyên tử; chỉ khi mới hơn mới `HSET`, `EXPIRE 300`, `GEOADD`/`ZREM`, `ZADD`; Lua không publish tracking update.
3. Kiểm thử hai event cùng tài xế đến ngược thứ tự, hai lần xử lý trùng/đồng thời, cache hash bị xóa và event redelivery. Đảm bảo DB latest/cache không lùi; tracking publisher dùng canonical location và vẫn được gọi khi cache không đổi. Không suy từ tính nguyên tử Redis rằng RabbitMQ không thể có cập nhật trùng/sai thứ tự.
4. Kiểm tra vĩ độ Web Mercator ngoài `±85.05112878`: hash/payload vẫn được xử lý nếu dữ liệu GPS hợp lệ nhưng Geo member bị loại; không yêu cầu thay đổi giới hạn input GPS của Ingestion.
5. Thêm assertion phù hợp cho TTL Hash, `drivers:active_locations`, `drivers:location_times` và tracking publish RabbitMQ riêng; không giả định Geo/time Sorted Set có TTL bằng Hash hoặc cache update/publish là nguyên tử.
6. Đối chiếu `publishTrackingUpdate`: bỏ qua `shipmentId=null`; còn lại publish `TRACKING_LOCATION_UPDATED` v1 tới topic exchange `logistics.events`, key `tracking.location.updated`, persistent, confirm, `mandatory=false`, expiration 30 giây. Tái sử dụng test publish không có subscriber và các queue subscriber độc lập; không coi confirm là xác nhận SSE tới browser.

**Kiểm thử:** `TC-UC04-08`, `TC-INT-05`, `TC-UC05-06`; **bổ sung nếu thiếu:** `GP-TC-04` (projection/Geo limit/TTL).

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không viết SSE/REST tracking endpoint, không tự thay đổi key Redis, không dùng Redis để thay thế lịch sử DB.

**Hoàn thành khi:** Hash/Geo/time index đúng và cập nhật nguyên tử; tracking publish canonical gắn vận đơn được confirm riêng, kể cả redelivery không đổi cache; cache phục hồi từ DB mà không ghi lại history. Có bằng chứng kiểm thử tương ứng, không suy ra hoàn thành chỉ từ sự tồn tại của code.

### GP-TASK-06 – ACK sau COMMIT/projection/tracking publish và khôi phục lỗi

**Yêu cầu:** `GP-REQ-05`, `GP-REQ-08`, `GP-REQ-10`.

**Acceptance Criteria:** `GP-AC-10`, `GP-AC-11`, `GP-AC-14`.

**Phụ thuộc:** `GP-TASK-05`.

**File liên quan:** `apps/core-api/src/gps-worker.ts`, `apps/core-api/src/gps-processor.ts`, `apps/core-api/src/tracking-updates.ts`, `apps/core-api/src/gps-publish.ts`, `apps/core-api/src/gps-retry.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Xác nhận thứ tự SELECT canonical latest trong transaction → COMMIT → với từng location: Redis projection rồi tracking publish có confirm nếu có vận đơn. `processGpsBatch` phải hoàn tất mọi location trước khi `settle` ACK thành công trên channel còn mở.
2. Thử lỗi DB trước COMMIT: rollback, không ledger/history mới, original phải được retry hoặc vẫn có đường redelivery.
3. Thử lỗi Redis sau COMMIT: xác nhận ledger/history đã commit; tiến hành retry cùng `eventId` khi Redis phục hồi và xác nhận dữ liệu DB vẫn duy nhất, Redis phản ánh latest.
4. Tái sử dụng test `RabbitMQ publish failure after cache commit is republished on redelivery without duplicate history` trong `gps.integration.ts`: DB/cache đã ghi nhưng tracking publish lỗi; retry cùng ID vẫn publish canonical location dù Lua không đổi cache, history chỉ có một dòng. Test gọi processor với fault injection, không được suy thành bằng chứng đã kiểm chứng mọi nhánh ACK của Worker hoặc broker failover.
5. Xác nhận lỗi publish replacement không tạo ACK gốc; nếu kết nối đóng, Broker redeliver message unacked.
6. Không cố thực hiện distributed transaction; test cần kiểm tra trạng thái DB, Redis và Broker ở từng ranh giới lỗi, không chỉ dựa trên log. Phân biệt confirm của tracking publish (`mandatory=false`) với confirm của retry/DLQ replacement (`mandatory=true`, không có `basic.return`).

**Kiểm thử:** `TC-INT-05`, `TC-UC04-10`, `TC-UC04-12`; **bổ sung nếu thiếu:** `GP-TC-06` (replacement confirm fail).

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không ACK thành công ngay sau COMMIT trước khi Redis và tracking publish cần thiết hoàn tất; không rollback SQL đã COMMIT vì lỗi Redis/RabbitMQ xảy ra sau đó; không chờ browser nhận SSE để quyết định ACK.

**Hoàn thành khi:** Có bằng chứng ACK sau xử lý thành công hoặc confirm replacement; lỗi chưa có confirm còn đường redelivery. Retry sau Redis/tracking publish fault không nhân đôi ledger/history, phục hồi cache và publish canonical location kể cả khi cache không đổi; không tuyên bố replay đủ từng tracking update realtime.

### GP-TASK-07 – Phân lập poison message, retry có độ trễ và DLQ

**Yêu cầu:** `GP-REQ-02`, `GP-REQ-10`, `GP-REQ-11`, `GP-REQ-12`.

**Acceptance Criteria:** `GP-AC-02`, `GP-AC-09`, `GP-AC-13`, `GP-AC-14`.

**Phụ thuộc:** `GP-TASK-06`.

**File liên quan:** `apps/core-api/src/gps-worker.ts`, `apps/core-api/src/gps-retry.ts`, `apps/core-api/src/gps-broker.ts`, `apps/core-api/src/gps-publish.ts`, `apps/core-api/test/gps.integration.ts`.

**Thực hiện:**

1. Kiểm tra `settle` khi lỗi SQLSTATE nhóm `22`/`23`: nếu batch >1 phải chia đôi để cô lập; khi một event lỗi và một event khỏe, event khỏe không bị giữ trong chuỗi retry của event lỗi.
2. Kiểm tra dependency failure không bị chia nhỏ không cần thiết; toàn batch lỗi có thể được điều phối retry, không gây bão truy vấn DB.
3. Đối chiếu queue retry.1/2/3 với message TTL cấp queue `x-message-ttl` lần lượt `[2000,4000,8000]` ms; message hết TTL được dead-letter trở lại routing key GPS; hết retry chuyển DLQ.
4. Xác minh trước khi ACK original, `publishGpsConfirmed` phải nhận broker Confirm và không có `basic.return`; replacement giữ nguyên nội dung/messageId, có `x-gps-retry`, `x-gps-attempts`, `x-gps-error`.
5. Kiểm thử message không parse được vào DLQ ngay; message đúng schema nhưng FK sai cô lập khỏi message hợp lệ; message lỗi liên tục đi qua 2s/4s/8s rồi tới DLQ, kể cả qua Worker restart.
6. Nếu cần thêm test publish replacement failure, phải dùng queue/broker cô lập; không unbind/xóa queue trên môi trường dữ liệu thật.

**Kiểm thử:** `TC-UC04-11`, `TC-UC04-12`, `TC-INT-06`; **bổ sung nếu thiếu:** `GP-TC-03`, `GP-TC-05` (retry headers/DLQ), `GP-TC-06`.

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không đổi TTL/retry count/route tùy tiện; không dùng retry không giới hạn; không ACK trước replacement Confirm.

**Hoàn thành khi:** Thông điệp lỗi được cô lập hoặc có đường retry; sau giới hạn vào DLQ với metadata đúng; message hợp lệ cùng batch vẫn xử lý; không mất original khi publish replacement thất bại.

### GP-TASK-08 – Vòng đời Worker, readiness và quan sát lỗi

**Yêu cầu:** `GP-REQ-13`, `GP-REQ-14`.

**Acceptance Criteria:** `GP-AC-15`, `GP-AC-16` (phần quan sát).

**Phụ thuộc:** `GP-TASK-07`.

**File liên quan:** `apps/core-api/src/gps-worker.ts`, `apps/core-api/src/gps-worker-health.ts`, `compose.gps.yaml`, `apps/core-api/test/gps.integration.ts`; `apps/core-api/test/compose.containers.yaml` để kiểm chứng container.

**Thực hiện:**

1. Kiểm tra vòng `main` kết nối/consume lại sau lỗi Broker (khoảng 3 giây) và dừng đúng bằng `SIGINT`/`SIGTERM` mà không ACK các message chưa hoàn tất như thể đã xử lý.
2. Kiểm tra readiness có thể bật bằng `GPS_WORKER_HEALTH_PORT`; chỉ trả `200` khi `consuming && !stopping`, ngược lại `503`; bind `127.0.0.1` và không công khai port.
3. Thử Worker restart khi Broker giữ message pending/unacked; đối chiếu DB/Redis sau redelivery không trùng, không lùi.
4. Đối chiếu logs có thông tin lỗi xử lý, restart và retry/DLQ đủ cho truy vết nhưng không tiết lộ secret; xác định các số liệu queue depth, rate, retry, DLQ lấy từ Broker/health và các nguồn đo đã có. Nếu thiếu instrumentation để đáp ứng NFR26/NFR27, báo cáo chính xác lỗ hổng và đề xuất thay đổi nhỏ trong phạm vi được phê duyệt; không tự triển khai hạ tầng giám sát mới.
5. Bổ sung kiểm thử health readiness ở các trạng thái chưa consume/đang consume/đang dừng, bảo đảm test không phụ thuộc vào port production.

**Kiểm thử:** `TC-UC04-10`, `TC-NFR-10`; **bổ sung nếu thiếu:** `GP-TC-07` (health readiness/Worker lifecycle).

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run typecheck
npm run build
npm run test:integration:gps
```

**Giới hạn thay đổi:** Không mở port Worker health công khai, không tạo Grafana/Prometheus/SaaS mới chỉ để làm task này; chỉ sửa quy trình vận hành nếu đã được chấp thuận.

**Hoàn thành khi:** Restart an toàn, health phân biệt sẵn sàng/chưa sẵn sàng, lỗi và queue backlog có thể kiểm tra; có bằng chứng test/quan sát cụ thể.

### GP-TASK-09 – Kiểm thử End-to-End, tải và phục hồi GPS

**Yêu cầu:** `GP-REQ-03`, `GP-REQ-04`, `GP-REQ-08`, `GP-REQ-10`, `GP-REQ-13`, `GP-REQ-14`, `GP-REQ-15`.

**Acceptance Criteria:** `GP-AC-01`, `GP-AC-03`, `GP-AC-04`, `GP-AC-11`, `GP-AC-13`, `GP-AC-15`, `GP-AC-16`.

**Phụ thuộc:** `GP-TASK-01` đến `GP-TASK-08`.

**File liên quan:** `apps/core-api/test/gps.integration.ts`, `apps/core-api/test/browser/gps.spec.ts`, `apps/core-api/test/compose.yaml`, `apps/core-api/test/compose.containers.yaml`, `apps/core-api/playwright.gps.config.ts`, `.github/workflows/gps-checks.yml` (**chỉ đối chiếu trước khi được phép sửa**); bộ test tải riêng nếu được phê duyệt.

**Thực hiện:**

1. Chạy typecheck, build và unit tests; chạy GPS integration dùng stack riêng. Đọc kết quả hiện tại, chỉ bổ sung test cho AC hoặc nhánh lỗi thực sự chưa có coverage.
2. Kiểm tra chuỗi Ingestion → RabbitMQ GPS queue → Worker → PostgreSQL/PostGIS COMMIT → Redis projection → RabbitMQ tracking publish → API subscriber/SSE bằng integration/browser tests; snapshot đọc Redis/PostgreSQL để phục hồi cập nhật bỏ lỡ. Không tự sửa API/frontend ngoài phạm vi GPS Processing.
3. Kiểm chứng chuỗi mất mạng/replay, Worker crash, Redis failure after DB commit, tracking publish failure after cache update, duplicate IDs, late/out-of-order GPS, poison + DLQ và recovery; đối chiếu `TC-UC04-*`, `TC-INT-05/06`, `TC-FT-02`. Hai subscriber độc lập trong test không phải hai API container sau load balancer.
4. Tạo/áp dụng bài đo tải theo NFR với công cụ được nhóm thống nhất; ghi rõ thời lượng, batch size, kích thước payload, thông lượng **sự kiện/giây** (không nhầm request/giây), p95 end-to-end freshness, tỷ lệ lỗi, backlog, retry và số event ledger/history. Không đặt ngưỡng mới tùy tiện.
5. Mô phỏng gián đoạn Consumer trong môi trường cô lập; xác minh GPS RPO ≤ 5 giây và RTO ≤ 5 phút trong kịch bản được Test Plan định nghĩa, đối chiếu số lượng `eventId` đã được Broker confirm với dữ liệu bền vững sau phục hồi.
6. Báo cáo rõ test PASS/FAIL/CHƯA CHẠY, lệnh thực thi, kết quả đo, commit/branch đang test và các hạn chế môi trường. Không đánh dấu nghiệm thu hiệu năng khi chỉ có test chức năng.

**Kiểm thử:** `TC-UC04-07` đến `TC-UC04-12`, `TC-INT-05`, `TC-INT-06`, `TC-FT-02`, `TC-NFR-01`, `TC-NFR-05`, `TC-NFR-09`, `TC-NFR-10`; `GP-TC-01` đến `GP-TC-07` nếu được chỉ ra là thiếu.

**Lệnh kiểm tra chức năng (PowerShell, từ thư mục gốc repository):**

```powershell
cd apps/core-api
npm ci
npm run typecheck
npm run build
npm test
docker compose -f test/compose.yaml up -d --wait
npm run test:integration:gps
# Nếu browser E2E và dependencies đã được chuẩn bị:
npm run test:e2e:gps
docker compose -f test/compose.yaml down
```

**Giới hạn thay đổi:** Không chạy load/fault test trên production, không tự thêm công cụ trả phí hoặc thay đổi giới hạn NFR. Nếu môi trường test không khả dụng, ghi rõ chưa chạy thay vì suy đoán kết quả.

**Hoàn thành khi:** Các AC chức năng có bằng chứng code/test; phép đo NFR liên quan có số liệu thực tế và điều kiện đo; backlog/message đã confirm được đối chiếu với dữ liệu sau recovery; không có hồi quy ở các feature liên quan.

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Test ID chính |
|---|---|---|---|
| `GP-TASK-01` | `GP-REQ-01`, `GP-REQ-02` | `GP-AC-01`, `GP-AC-02` | `TC-UC04-01`, `TC-UC04-11` |
| `GP-TASK-02` | `GP-REQ-03` | `GP-AC-03` | `TC-INT-06` |
| `GP-TASK-03` | `GP-REQ-04`, `GP-REQ-05` | `GP-AC-04`, `GP-AC-05`, `GP-AC-08` | `TC-UC04-07`, `GP-TC-01`, `GP-TC-02` |
| `GP-TASK-04` | `GP-REQ-05`, `GP-REQ-06`, `GP-REQ-07` | `GP-AC-01`, `GP-AC-06`, `GP-AC-07`, `GP-AC-09` | `TC-UC04-08`, `GP-TC-03` |
| `GP-TASK-05` | `GP-REQ-08`, `GP-REQ-09` | `GP-AC-06`, `GP-AC-11`, `GP-AC-12` | `TC-INT-05`, `GP-TC-04` |
| `GP-TASK-06` | `GP-REQ-05`, `GP-REQ-08`, `GP-REQ-10` | `GP-AC-10`, `GP-AC-11`, `GP-AC-14` | `TC-INT-05`, `GP-TC-06` |
| `GP-TASK-07` | `GP-REQ-02`, `GP-REQ-10`, `GP-REQ-11`, `GP-REQ-12` | `GP-AC-02`, `GP-AC-09`, `GP-AC-13`, `GP-AC-14` | `TC-UC04-11`, `TC-UC04-12`, `GP-TC-05` |
| `GP-TASK-08` | `GP-REQ-13`, `GP-REQ-14` | `GP-AC-15`, `GP-AC-16` | `TC-UC04-10`, `GP-TC-07` |
| `GP-TASK-09` | `GP-REQ-03`, `GP-REQ-04`, `GP-REQ-08`, `GP-REQ-10`, `GP-REQ-13`, `GP-REQ-14`, `GP-REQ-15` | `GP-AC-01`, `GP-AC-03`, `GP-AC-04`, `GP-AC-11`, `GP-AC-13`, `GP-AC-15`, `GP-AC-16` | `TC-NFR-01`, `TC-NFR-05`, `TC-NFR-09`, `TC-NFR-10` |

**Định danh các phép thử bổ sung (chỉ tạo nếu chưa có coverage tương đương):**

| Test ID | Nội dung |
|---|---|
| `GP-TC-01` | EventId giống nhau, payload khác: giữ bản ghi đầu tiên |
| `GP-TC-02` | Sự kiện trùng toàn cục qua ranh giới phân vùng history tháng |
| `GP-TC-03` | Batch gồm message vi phạm FK và message hợp lệ; cô lập lỗi |
| `GP-TC-04` | Redis atomic projection, TTL Hash, Geo/time Sorted Set và giới hạn vĩ độ |
| `GP-TC-05` | Retry 2s/4s/8s, dead-letter sau hết lượt và metadata retry |
| `GP-TC-06` | Lỗi Publisher Confirm khi tạo replacement; original không bị ACK |
| `GP-TC-07` | Worker health readiness, mất Broker, restart và redelivery |

## 5. Điều kiện nghiệm thu feature

Toàn bộ yêu cầu `GP-REQ-01` đến `GP-REQ-15` phải được đối chiếu với code và phép kiểm thử; từng `GP-AC-01` đến `GP-AC-16` có bằng chứng quan sát được, kể cả các tình huống lỗi. `npm run typecheck`, `npm run build`, `npm test`, `npm run test:integration:gps` đạt trên môi trường phù hợp; browser E2E và phép đo tải/Recovery được thực hiện khi có đầy đủ điều kiện. Không sửa hợp đồng ngoài phạm vi được chấp thuận; không tự đánh dấu PASS khi chưa chạy test.
