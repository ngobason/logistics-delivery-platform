# Outbox Publishing – Functional Requirements

## 1. Mục đích và phạm vi

Outbox Publishing chuyển các sự kiện nghiệp vụ vận đơn đã được ghi bền vững trong PostgreSQL sang RabbitMQ. Core API ghi dữ liệu vận đơn, lịch sử và thông điệp Outbox trong cùng giao dịch; một tiến trình Publisher riêng đọc thông điệp đủ điều kiện, phát tới Broker, nhận xác nhận và cập nhật kết quả phát. Cơ chế này đáp ứng `FR-COM-06`, `FR-COM-07`, `FR-COM-14`, `NFR12` và các yêu cầu về phục hồi sự kiện phục vụ UC01–UC03 và UC08.

Phạm vi bao gồm việc tạo bản ghi Outbox trong giao dịch nghiệp vụ, lựa chọn bản ghi cần phát, bảo vệ xử lý đồng thời, kiểm tra Event Envelope, RabbitMQ topology, Publisher Confirm, lịch thử lại, lỗi dữ liệu, phục hồi tiến trình và kiểm chứng. Feature **không** gửi thông báo tới Customer, không ACK message thay Notification Worker và không quản lý pipeline GPS Ingestion/Processing. Không cung cấp REST endpoint quản trị Outbox trong hợp đồng hiện tại.

## 2. Thành phần tham gia và điều kiện tiên quyết

| Thành phần | Trách nhiệm | Điều kiện |
|---|---|---|
| Core Shipment / Dispatch / Status | Tạo event nghiệp vụ và bản ghi Outbox cùng transaction thay đổi vận đơn | Lệnh hợp lệ, kiểm tra JWT/RBAC, idempotency và phiên bản theo feature nguồn |
| PostgreSQL | Lưu `shipments`, `shipment_events`, `outbox_messages`; khóa bản ghi và điều phối thời gian retry | Migration `001_initial_schema.sql` được áp dụng |
| Outbox Publisher | Lấy bản ghi đến hạn, validate, publish và cập nhật trạng thái | Có kết nối DB và cấu hình RabbitMQ |
| RabbitMQ | Nhận và định tuyến event; cung cấp Publisher Confirm | Exchange/queue/binding được khai báo hợp lệ |
| Notification Worker / consumer | Nhận event, quyết định xử lý, ACK và deduplicate theo cơ chế của consumer | Hợp đồng tiêu thụ phù hợp; không phải một phần công việc của Publisher |
| Operator | Cấu hình, chạy và kiểm tra tiến trình/background logs và trạng thái Outbox | Quyền vận hành hạ tầng; không thêm HTTP API quản trị |

## 3. Đầu vào, đầu ra và dữ liệu

| Dữ liệu | Nguồn / kiểu | Quy tắc |
|---|---|---|
| `outbox_messages.id` | PostgreSQL UUID | Định danh bản ghi Outbox; khác với `payload.eventId` |
| `shipment_id` | UUID FK → `shipments.id` | Gắn với vận đơn nguồn |
| `event_type` | `VARCHAR(60)` | Phải khớp `payload.eventType` |
| `routing_key` | `VARCHAR(120)` | Mapping đã thống nhất trong Event Contract |
| `payload` | PostgreSQL JSONB object | Envelope `schemaVersion=1` có `eventId`, `eventType`, `shipmentId`, `shipmentVersion`, `occurredAt`, `data` |
| `status` | `PENDING` / `PUBLISHED` / `FAILED` | `PUBLISHED` chỉ sau broker confirm; `FAILED` dành cho trường hợp không thể phát hoặc hết giới hạn |
| `retry_count`, `next_attempt_at`, `last_error` | Integer, timestamp và text | Theo dõi thử lại; không tạo eventId mới khi retry |
| `created_at`, `published_at` | TIMESTAMPTZ | `published_at` chỉ có giá trị khi `status='PUBLISHED'` |
| RabbitMQ publish | JSON bytes | Exchange `logistics.events`, topic routing theo event; persistent/mandatory; `messageId=eventId` |
| Kết quả thành công | DB status và message đã được broker xác nhận | Không chứng minh consumer đã xử lý hoặc thông báo đã gửi |

Ba business events được hỗ trợ: `SHIPMENT_CREATED` → `shipment.created`, `DRIVER_ASSIGNED` → `shipment.assigned`, `SHIPMENT_STATUS_CHANGED` → `shipment.status.changed`.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu kiểm thử được | Truy vết |
|---|---|---|
| `OP-REQ-01` | Core phải ghi thay đổi `shipments`, `shipment_events` và `outbox_messages` có liên quan trong **cùng PostgreSQL transaction**; commit/rollback áp dụng nhất quán cho cả ba. | `FR-COM-06`, `FR-COM-07`, `FR-UC03-05`, `NFR12` |
| `OP-REQ-02` | Publisher chỉ chọn bản ghi `PENDING` có `next_attempt_at` NULL hoặc đã đến hạn, ưu tiên theo `created_at, id` và xử lý tối đa `batchSize` cho mỗi lượt. | `FR-COM-07`, `NFR12` |
| `OP-REQ-03` | Nhiều Publisher phải tránh claim đồng thời cùng bản ghi bằng khóa PostgreSQL (`FOR UPDATE SKIP LOCKED`), không tự coi đây là cam kết exactly-once delivery. | `FR-COM-07`, `NFR12`, `NFR14` |
| `OP-REQ-04` | Trước khi publish, Publisher phải xác minh payload là Event Envelope nghiệp vụ hợp lệ ở `schemaVersion=1` và `payload.eventType` khớp `outbox_messages.event_type`. | `FR-COM-07`, Event Contract §3–4 |
| `OP-REQ-05` | Publisher phải phát event JSON theo mapping vào topic exchange `logistics.events`; dùng queue `logistics.notifications` với binding `shipment.#` cho business events. | Event Contract §2–4, `FR-UC08-03` |
| `OP-REQ-06` | Publish phải bật chế độ persistent, `mandatory`, gắn `messageId=eventId` và chỉ coi thành công sau Publisher Confirm hợp lệ, không có returned message hoặc lỗi/timeout của channel. | `FR-COM-07`, Event Contract §5, `NFR12` |
| `OP-REQ-07` | Sau broker confirm thành công, Publisher phải chuyển bản ghi sang `PUBLISHED`, ghi `published_at`, xóa `next_attempt_at`/`last_error` và commit; không chuyển `PUBLISHED` chỉ vì đã gọi lệnh publish. | `FR-COM-07`, Event Contract §5 |
| `OP-REQ-08` | Khi Broker không xác nhận publish, Publisher phải tăng `retry_count`, ghi `last_error` và hẹn `next_attempt_at` theo exponential backoff có giới hạn khi còn quyền retry. | `FR-COM-07`, `NFR12` |
| `OP-REQ-09` | Payload/envelope không hợp lệ phải được đánh dấu `FAILED` mà không publish; publish thất bại vượt `maxRetries` cũng phải chuyển `FAILED` và ngừng lịch thử lại. | `FR-COM-07`, `NFR12` |
| `OP-REQ-10` | Khi Broker đã nhận event nhưng việc cập nhật DB thất bại, event có thể được phát lại với **cùng `eventId`**; consumer phải xử lý idempotent theo hợp đồng at-least-once. | `NFR14`, Event Contract §5–6 |
| `OP-REQ-11` | Publisher phải phục hồi kết nối RabbitMQ/channel khi lỗi hoặc đóng, tiếp tục quét Outbox sau khi hạ tầng phục hồi và đóng tài nguyên khi nhận tín hiệu dừng. | `FR-COM-07`, `NFR10`, `NFR12` |
| `OP-REQ-12` | Tiến trình phải nhận cấu hình batch/retry/poll/confirm timeout từ biến môi trường, từ chối cấu hình số nguyên dương không hợp lệ và không ghi lộ mật khẩu kết nối. | NFR vận hành/bảo mật, `NFR12` |
| `OP-REQ-13` | Pipeline Outbox chỉ phát **business event** tới Broker; việc chọn thông báo, retry/DLQ của Notification Worker và các sự kiện GPS thuộc những luồng xử lý riêng. | `FR-UC08-01`–`FR-UC08-06`, `FR-COM-14`, Event Contract §1, §6 |

## 5. Quy tắc nghiệp vụ và bất biến

1. Một giao dịch nghiệp vụ đã commit phải có bản ghi Outbox tương ứng; khi RabbitMQ không khả dụng, giao dịch đó không bị rollback chỉ vì sự cố phát event ở tiến trình nền.
2. `PUBLISHED` nghĩa là Broker xác nhận việc publish theo giao thức; không có nghĩa Notification Worker đã ACK, gửi email hoặc bảo đảm một và chỉ một lần.
3. Publisher không cấp lại `eventId` khi retry. Event được phát lại phải giữ nguyên envelope; mỗi consumer chịu trách nhiệm chống xử lý trùng.
4. Một bản ghi `FAILED` không được tự chọn lại bởi vòng quét `PENDING`. Việc replay thủ công không thuộc phạm vi API/hành vi được định nghĩa ở đây.
5. Trạng thái `PENDING` bao gồm thông điệp chưa thử lần nào hoặc đang chờ lần thử tiếp theo. Thất bại publish không tự đồng nghĩa đưa vào RabbitMQ DLQ; `FAILED` là trạng thái lưu ở **PostgreSQL Outbox**.
6. Transaction/khóa DB được dùng để loại trừ claim đồng thời trong một lượt xử lý, nhưng không thể tạo transaction phân tán với RabbitMQ.
7. Luồng sự kiện GPS `tracking.locations` không đi qua `outbox_messages` của business event; retry/DLQ của GPS Worker và Notification Worker độc lập.
8. Không phát thêm sự kiện, routing key, queue hoặc endpoint chưa được mô tả trong Event Contract.

## 6. Luồng chính và ngoại lệ

**Luồng chính:** Core thay đổi vận đơn → ghi lịch sử + Outbox cùng transaction → commit → Publisher chọn bản ghi `PENDING` đến hạn bằng khóa DB → validate envelope → publish JSON tới `logistics.events` → nhận Publisher Confirm → cập nhật `PUBLISHED` và `published_at` → commit và thả khóa.

| Tình huống | Xử lý | Trạng thái/dữ liệu |
|---|---|---|
| Giao dịch nghiệp vụ rollback | Không có bản ghi Outbox cho thao tác chưa commit | Không phát event từ thao tác đó |
| Chưa đến `next_attempt_at` | Bỏ qua lượt quét hiện tại | Giữ `PENDING` |
| Hai Publisher cùng tranh chấp | Một tiến trình bỏ qua bản ghi đang bị khóa | Không claim đồng thời |
| Payload sai schema hoặc `eventType` không khớp | Không publish, ghi lỗi cấu trúc | `FAILED`, tăng retry_count, `next_attempt_at=NULL` |
| Broker NACK/return, mất kết nối hoặc timeout | Lưu lỗi và lịch thử tiếp khi còn lượt; sau ngưỡng thì dừng | `PENDING` + hẹn retry, hoặc `FAILED` |
| Broker confirm, DB rollback trước ghi `PUBLISHED` | Lần sau có thể publish lại event cũ | Giữ `eventId`, consumer idempotent |
| Publisher bị dừng/khởi động lại | Khóa DB được giải phóng khi transaction kết thúc/connection mất | Tiếp tục xử lý bản ghi đủ điều kiện |
| Notification Provider lỗi | Thuộc cơ chế riêng của Notification Worker | Không sửa trạng thái vận đơn hay Publisher thành công |

## 7. Acceptance Criteria

| Mã | Given | When | Then | Requirement | Test ID |
|---|---|---|---|---|---|
| `OP-AC-01` | DB test với lệnh tạo/phân công/cập nhật vận đơn hợp lệ | Transaction commit | `shipments`, `shipment_events` và một bản ghi Outbox tương ứng nhất quán | `OP-REQ-01` | `TC-INT-01` |
| `OP-AC-02` | DB test có thể gây lỗi khi ghi history hoặc Outbox | Transaction rollback | Không còn thay đổi nghiệp vụ hay Outbox của thao tác thất bại | `OP-REQ-01` | `TC-INT-01` |
| `OP-AC-03` | Có các bản ghi `PENDING` chưa đến hạn, đã đến hạn, `PUBLISHED` và `FAILED` | Publisher quét một batch | Chỉ chọn `PENDING` đến hạn; thứ tự/giới hạn phù hợp cấu hình | `OP-REQ-02` | `TC-INT-03`, test bổ sung lọc lịch |
| `OP-AC-04` | Hai Publisher cùng đọc một tập Outbox | Cùng chạy publish | Không giữ khóa xử lý cùng một row đồng thời; các eventId giữ nguyên khi có redelivery | `OP-REQ-03` | `TC-INT-04` |
| `OP-AC-05` | Payload thiếu trường hoặc sai `eventType/schemaVersion` | Validate trước publish | Thông điệp không đến Broker; ghi trạng thái lỗi theo chính sách | `OP-REQ-04`, `OP-REQ-09` | `outbox-publisher.test.ts` |
| `OP-AC-06` | Ba loại sự kiện nghiệp vụ hợp lệ | Publisher publish | Đến `logistics.events` với routing key đã chốt; queue `logistics.notifications` bind `shipment.#` | `OP-REQ-05` | `TC-INT-03` |
| `OP-AC-07` | Broker phản hồi Publisher Confirm thành công, không return | Publisher gửi event | Message JSON persistent/mandatory, `messageId=eventId`; lời hứa publish được resolve | `OP-REQ-06` | `outbox-publisher.test.ts` |
| `OP-AC-08` | Broker NACK, returned message, channel error/close hoặc confirm timeout | Publisher gửi event | Không coi publish thành công; ghi nhận lỗi để xử lý lại | `OP-REQ-06`, `OP-REQ-08` | `outbox-publisher.test.ts`, `TC-INT-02` |
| `OP-AC-09` | Một event `PENDING` đã được confirm | Publisher cập nhật DB | `PUBLISHED`, `published_at` có giá trị, lịch retry/lỗi được xóa và commit | `OP-REQ-07` | `outbox-publisher.test.ts`, `TC-INT-03` |
| `OP-AC-10` | Broker lỗi khi `retry_count < maxRetries-1` | Publisher lưu thất bại | `retry_count` tăng 1 và `next_attempt_at` sử dụng backoff có giới hạn | `OP-REQ-08` | `outbox-publisher.test.ts`, `TC-INT-02` |
| `OP-AC-11` | Event envelope hỏng hoặc số lần thử thất bại đạt ngưỡng | Publisher xử lý lỗi | `FAILED`, có `last_error`, `next_attempt_at=NULL`, không được chọn tự động ở lượt sau | `OP-REQ-09` | `outbox-publisher.test.ts`, test bổ sung |
| `OP-AC-12` | Broker đã confirm nhưng cập nhật Outbox bị rollback | Publisher chạy lại | Có thể xuất hiện hai bản publish với cùng `eventId`; consumer idempotent không nhân đôi tác động | `OP-REQ-10` | `outbox-publisher.test.ts`, `TC-INT-04` |
| `OP-AC-13` | RabbitMQ ngắt rồi hoạt động lại | Publisher tiếp tục vòng lặp | Tạo kết nối/channel mới và xử lý tiếp các bản ghi `PENDING` | `OP-REQ-11` | `outbox-publisher.test.ts`, `TC-INT-02` |
| `OP-AC-14` | Cấu hình hợp lệ/không hợp lệ | Khởi tạo Publisher | Giá trị mặc định và biến môi trường đúng; từ chối số nguyên không dương; không rò secret | `OP-REQ-12` | `outbox-publisher.test.ts` |
| `OP-AC-15` | Compose có PostgreSQL/RabbitMQ và tiến trình Outbox | Khởi động/dừng Publisher | Tiến trình nền dùng cấu hình hợp lệ, không cần request HTTP; xử lý signal và giải phóng kết nối | `OP-REQ-11`, `OP-REQ-12` | kiểm thử vận hành bổ sung |
| `OP-AC-16` | Event đã vào `logistics.notifications` | Consumer xử lý và/hoặc Provider lỗi | Publisher không tự gửi thông báo/ACK consumer; lỗi downstream không rollback shipment | `OP-REQ-13` | `TC-UC08-02`, `TC-INT-02` |
