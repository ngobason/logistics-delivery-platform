# GPS Ingestion – Yêu cầu chức năng

## 1. Mục đích và phạm vi

GPS Ingestion cung cấp điểm tiếp nhận cho **UC04 – Submit Driver Location**. Tài xế đã xác thực gửi một lô điểm GPS qua Core API; hệ thống kiểm tra toàn bộ dữ liệu và quyền gắn với vận đơn, suy ra danh tính tài xế từ tài khoản đăng nhập, sau đó chuyển từng điểm hợp lệ thành sự kiện bền vững trên RabbitMQ để xử lý bất đồng bộ.

Ranh giới chức năng:

- **GPS Ingestion:** hợp đồng HTTP, xác thực/phân quyền, kiểm tra lô và vòng đời vận đơn, tạo event envelope, publish có xác nhận, trả kết quả tiếp nhận.
- **GPS Simulator / client gửi dữ liệu:** tạo `eventId`, ghi bộ đệm cục bộ khi mất kết nối, gửi bù theo lô giữ nguyên danh tính và thời điểm điểm GPS.
- **GPS Processing (feature riêng):** tiêu thụ sự kiện, chống trùng bền vững, ghi `gps_processed_events`, `driver_location_history` và `driver_latest_locations`, cập nhật Redis và xử lý retry/DLQ phía Consumer.
- **Live Tracking (feature riêng):** trả snapshot/SSE và trình bày vị trí cho các bên được phép theo dõi.

GPS Ingestion không thực hiện cập nhật `shipments.current_status`, `shipments.version`, `shipment_events`, `outbox_messages`, không trực tiếp ghi PostGIS/Redis và không xác nhận rằng Consumer đã xử lý xong khi trả HTTP `202`.

## 2. Actor, quyền truy cập và điều kiện tiên quyết

| Actor | Thao tác được phép | Điều kiện |
|---|---|---|
| `DRIVER` | Gửi GPS cho chính tài xế đã đăng nhập; có thể gắn `shipmentId` hợp lệ hoặc gửi điểm không gắn vận đơn | Bearer JWT hợp lệ, tài khoản hoạt động, có bản ghi `drivers` với `user_id` tương ứng |
| GPS Simulator | Gửi thay mặt tài xế bằng token tài xế đã được cấp | Tuân thủ đúng quyền `DRIVER`, không có quyền đặc biệt |
| `CUSTOMER`, `DISPATCHER`, `ADMIN` | Không gửi GPS qua endpoint này | Bị từ chối kể cả khi có quyền đọc thông tin vận đơn |

- Backend xác minh chữ ký JWT HS256, `sub` là UUID và trạng thái `users.is_active = TRUE`; role lấy từ database, không tin role hoặc `driverId` do client tự khai.
- RabbitMQ phải có kết nối publish khả dụng để trả `202`. GPS Worker có thể xử lý sau, không cần hoàn tất trước khi API phản hồi.
- Một điểm có `shipmentId` khác `null` phải thuộc vận đơn đang gán cho chính tài xế đăng nhập; `recordedAt` phải nằm trong vòng đời vận đơn. Điểm không gắn vận đơn vẫn mang `driverId` của tài xế đã xác thực.

## 3. Dữ liệu đầu vào và đầu ra

**Endpoint:** `POST /api/v1/drivers/me/locations`
**Header:** `Authorization: Bearer <JWT>`, `Content-Type: application/json`
**Body:** JSON object chỉ chứa `events` là mảng từ **1 đến 100** điểm. Từng điểm phải là object đúng schema (không có thuộc tính thừa).

| Trường | Kiểu | Bắt buộc | Điều kiện / giới hạn | Nguồn |
|---|---|---|---|---|
| `events` | Array | Có | Từ 1 đến 100 điểm; nếu một điểm sai, từ chối toàn bộ request trước khi publish | Client |
| `eventId` | UUID | Mỗi điểm | Định danh ổn định của một lần ghi nhận; retry phải giữ nguyên | Client |
| `shipmentId` | UUID / `null` | Không | Nếu khác `null`, phải được gán cho tài xế và điểm nằm trong vòng đời vận đơn | Client, đối chiếu DB |
| `latitude` | Number | Mỗi điểm | `-90..90` | Client |
| `longitude` | Number | Mỗi điểm | `-180..180` | Client |
| `speedKmh` | Number / `null` | Không | `0..9999.99` nếu cung cấp giá trị | Client |
| `heading` | Integer / `null` | Không | `0..359` nếu cung cấp giá trị | Client |
| `sequenceNumber` | Integer | Mỗi điểm | Số nguyên không âm, không vượt quá `Number.MAX_SAFE_INTEGER` | Client |
| `recordedAt` | ISO datetime | Mỗi điểm | Phải có timezone; chuẩn hóa sang ISO UTC, không được vượt thời gian server **quá 60 giây** về tương lai | Client |

Client không cung cấp `driverId`, `receivedAt`, `eventType` hay `schemaVersion` trong điểm GPS. Server tạo các trường này khi xây dựng event envelope.

**Phản hồi thành công**: HTTP `202 Accepted`:

```json
{
  "accepted": 2,
  "eventIds": [
    "6fa85f64-5717-4562-b3fc-2c963f66afa6",
    "7fa85f64-5717-4562-b3fc-2c963f66afa6"
  ]
}
```

- `accepted` là số **điểm được Broker xác nhận publish**, không phải số dòng GPS Worker đã ghi hoặc số `eventId` duy nhất sau deduplication.
- `eventIds` giữ thứ tự các điểm của request, bao gồm ID lặp nếu request chứa cùng ID nhiều lần. Việc deduplicate diễn ra phía Consumer.
- `202` chỉ có nghĩa các message đã được xác nhận nhận qua RabbitMQ; không đảm bảo đã hiển thị lên bản đồ.

**Phản hồi lỗi** theo cấu trúc `{ "code": "...", "message": "..." }`:

| HTTP | Code | Điều kiện |
|---|---|---|
| `400` | `INVALID_REQUEST` | Batch/điểm không hợp lệ, timestamp vượt giới hạn |
| `401` | `UNAUTHORIZED` | Thiếu, sai hoặc hết hạn JWT; tài khoản không hoạt động |
| `403` | `FORBIDDEN` | Không phải `DRIVER`, không có hồ sơ tài xế, hoặc vận đơn không thuộc tài xế |
| `409` | `SHIPMENT_CLOSED` | `recordedAt` nằm ngoài vòng đời vận đơn được gắn |
| `503` | `SERVICE_UNAVAILABLE` | Không xác nhận publish được vì Broker/dependency lỗi; client cần gửi lại bằng cùng các `eventId` |

## 4. Yêu cầu chức năng

| Mã | Yêu cầu có thể kiểm thử | Liên kết FRD |
|---|---|---|
| `GI-REQ-01` | Chỉ tài khoản đang hoạt động, có JWT hợp lệ và role `DRIVER` được phép gửi GPS. | `FR-UC04-01`, `FR-COM-04` |
| `GI-REQ-02` | Backend phải ánh xạ `users.id` từ JWT tới hồ sơ `drivers.id`, không cho client giả mạo danh tính tài xế trong payload. | `FR-UC04-01`, `FR-COM-04` |
| `GI-REQ-03` | Endpoint chỉ nhận object `{events}` gồm 1–100 điểm; toàn bộ điểm phải qua kiểm tra schema nghiêm ngặt trước khi publish. | `FR-UC04-01`, `FR-UC04-02` |
| `GI-REQ-04` | Phải kiểm tra UUID, tọa độ, speed, heading, sequence, timezone; chuẩn hóa `recordedAt` và từ chối điểm vượt quá 60 giây trong tương lai. | `FR-UC04-02` |
| `GI-REQ-05` | Với mọi `shipmentId` khác `null`, vận đơn phải đang được gán cho tài xế; một phần tử thiếu quyền làm request bị từ chối. | `FR-UC04-03` |
| `GI-REQ-06` | GPS gắn vận đơn không được ghi nhận trước `shipments.created_at` hoặc sau mốc kết thúc giao hàng; các điểm trong thời gian hợp lệ của đơn đã kết thúc vẫn có thể được gửi bù. | `FR-UC04-03`, `FR-UC04-07` |
| `GI-REQ-07` | Với mỗi điểm được tiếp nhận, Core API phải tạo event `DRIVER_LOCATION_RECORDED` schema version 1, lấy `driverId` từ DB, gắn `receivedAt` server và bảo toàn `eventId`, `recordedAt`, `sequenceNumber`. | `FR-UC04-04` |
| `GI-REQ-08` | Publish từng event dạng message persistent, mandatory lên topic exchange `logistics.events`, routing key `driver.location.recorded`; chỉ trả thành công sau Publisher Confirm và không có `basic.return` vì thiếu route. | `FR-UC04-04` |
| `GI-REQ-09` | Chỉ trả `202 {accepted,eventIds}` sau khi tất cả publish của request được xác nhận; thứ tự `eventIds` đúng thứ tự request. | `FR-UC04-04` |
| `GI-REQ-10` | Không trả thành công nếu publish/confirm thất bại; trả `503` cho lỗi phụ thuộc và cho phép client retry cùng các `eventId`. Không giả định rằng tất cả publish đều rollback khi một phần request đã tới Broker. | `FR-UC04-04`, `FR-UC04-05`, `FR-UC04-08` |
| `GI-REQ-11` | Simulator/client phải lưu tạm điểm chưa được chấp nhận, gửi bù theo lô tối đa 100 và chỉ xóa khỏi bộ đệm sau HTTP thành công, giữ nguyên `eventId`, `recordedAt`, `sequenceNumber`. | `FR-UC04-07`, `FR-COM-11` |
| `GI-REQ-12` | Sự kiện phải giữ định danh ổn định để Consumer chống trùng; các điểm cũ và sự kiện gửi lại không được trực tiếp làm lùi vị trí hoặc nhân đôi lịch sử. Bảo đảm cuối cùng thuộc GPS Processing. | `FR-UC04-05`, `FR-UC04-06`, `FR-UC04-08` |
| `GI-REQ-13` | API tiếp nhận không được trực tiếp ghi dữ liệu GPS bền vững hoặc sửa trạng thái/phiên bản/lịch sử/Outbox của vận đơn; việc lưu GPS do Consumer thực hiện. | `FR-UC04-04` |
| `GI-REQ-14` | Ở kịch bản tải GPS quy định, hệ thống phải được đánh giá thông lượng tối thiểu 1.000 sự kiện/giây, p95 API tối đa 80 ms và tỷ lệ lỗi dưới 0,1% trên yêu cầu hợp lệ. | `FR-UC04-04`; `NFR01`, `NFR02`, `NFR07` |

## 5. Quy tắc nghiệp vụ và bất biến

1. `driverId` luôn được xác lập từ tài khoản đã xác thực và bản ghi `drivers`; `driverId` do client chèn vào point bị từ chối do schema nghiêm ngặt.
2. Mỗi request được validate **toàn bộ trước khi bắt đầu publish**. Nếu một điểm sai hoặc vi phạm phân công, không publish bất kỳ điểm nào của request đó.
3. `shipmentId = null` biểu thị GPS không gắn với vận đơn; không suy diễn `shipmentId` từ một đơn hàng khác đang được phân công cho tài xế.
4. Với vận đơn đang hoạt động: `recordedAt >= created_at`. Với `DELIVERED`: `recordedAt <= delivered_at`; với `FAILED_DELIVERY`: `recordedAt <= updated_at`. Không từ chối một điểm hợp lệ chỉ vì đến sau thời điểm kết thúc dưới dạng gửi bù.
5. Giá trị `recordedAt` là thời điểm **thiết bị ghi nhận**; `receivedAt` là thời điểm **server tiếp nhận**. Hai giá trị không thể thay thế cho nhau khi sắp thứ tự hoặc xử lý offline.
6. `sequenceNumber` chỉ là yếu tố phân định khi `recordedAt` bằng nhau; thiết bị được phép khởi động lại counter nếu `recordedAt` mới hơn. Thứ tự bền vững được bảo đảm ở GPS Processing.
7. API không có `Idempotency-Key` của giao dịch vận đơn. `eventId` là khóa định danh sự kiện GPS; gửi lại cùng `eventId` có thể vẫn trả `202`, nhưng không được tạo lịch sử trùng ở Consumer.
8. Publish song song nhiều message **không tạo transaction atomic ở RabbitMQ**. Nếu một message lỗi confirm, API trả lỗi toàn request; một số message có thể đã nhận tại Broker. Client phải retry toàn batch với **cùng** ID; Consumer tự chống trùng.
9. `202` không được diễn giải thành “đã lưu PostGIS”, “đã cập nhật Redis” hoặc “đã phát SSE”.
10. Không dùng Transactional Outbox của vận đơn cho luồng GPS; GPS Ingestion xác nhận trực tiếp qua RabbitMQ và không làm thay đổi `shipments.version`.

## 6. Luồng chính và luồng ngoại lệ

1. Driver/Simulator tạo event ID, timestamp và tọa độ; ghi điểm vào bộ đệm nếu cần bảo toàn khi offline.
2. Client gửi `POST /api/v1/drivers/me/locations` kèm Bearer JWT và batch 1–100 điểm.
3. Core API xác thực tài khoản, role và hồ sơ tài xế; validate toàn bộ batch cùng các ràng buộc vận đơn.
4. Server xây dựng một event envelope cho mỗi điểm, phát `driver.location.recorded` lên RabbitMQ với Publisher Confirm và mandatory routing.
5. Sau khi **tất cả** publish được xác nhận, API trả `202` với số lượng điểm và danh sách ID.
6. GPS Worker tiếp nhận và xử lý sau; dữ liệu được cung cấp cho Live Tracking qua nhánh riêng.

| Tình huống ngoại lệ | Phản ứng | Tác động dữ liệu / khả năng gửi lại |
|---|---|---|
| JWT sai/hết hạn, user không hoạt động | `401 UNAUTHORIZED` | Không publish |
| Role sai, không có driver profile, gắn shipment không được phân công | `403 FORBIDDEN` | Không publish |
| Body/point sai, batch rỗng hoặc trên 100, timestamp tương lai | `400 INVALID_REQUEST` | Không publish |
| Điểm gắn vận đơn nằm ngoài vòng đời | `409 SHIPMENT_CLOSED` | Không publish; client phải sửa/loại dữ liệu không hợp lệ theo nghiệp vụ |
| RabbitMQ không sẵn sàng, không route được hoặc confirm timeout | `503 SERVICE_UNAVAILABLE` | Có thể có publish một phần; giữ nguyên ID khi gửi lại |
| Thiết bị mất mạng | Lưu cục bộ, gửi bù sau khôi phục | Không tái tạo ID hoặc timestamp cho điểm cũ |
| GPS gửi trùng, đến muộn hoặc Worker bị gián đoạn | Consumer xử lý idempotent, retry và kiểm tra thứ tự | Không nhân đôi history; không làm vị trí hiện tại đi lùi |

## 7. Acceptance Criteria

| Mã | Given (điều kiện) | When (thao tác) | Then (kết quả có thể kiểm chứng) | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `GI-AC-01` | JWT DRIVER hợp lệ, có hồ sơ tài xế, broker hoạt động | Gửi 2 điểm hợp lệ gắn vận đơn | `202`; `accepted=2`; `eventIds` đúng thứ tự; hai message được confirm | `GI-REQ-01`, `GI-REQ-09` | `TC-UC04-01` |
| `GI-AC-02` | Có tài khoản role khác, JWT thiếu/sai/hết hạn hoặc tài khoản không hoạt động | Gửi một điểm | `401/403` phù hợp; không publish | `GI-REQ-01` | `TC-UC04-05` |
| `GI-AC-03` | DRIVER hợp lệ | Gửi điểm có trường `driverId` tùy ý | `400 INVALID_REQUEST`; không tin định danh do client cung cấp | `GI-REQ-02`, `GI-REQ-03` | `TC-UC04-03` |
| `GI-AC-04` | DRIVER và Broker hợp lệ | Gửi batch 1, 100, 0, 101 điểm | 1/100 được chấp nhận; 0/101 bị `400`; không publish batch lỗi | `GI-REQ-03` | `TC-UC04-02` |
| `GI-AC-05` | DRIVER hợp lệ | Gửi tọa độ ngoài phạm vi, UUID sai, heading 360, sequence âm hoặc timestamp không hợp lệ / trên 60 giây tương lai | `400 INVALID_REQUEST`; không publish điểm trong batch lỗi | `GI-REQ-04` | `TC-UC04-03`, `TC-UC04-04` |
| `GI-AC-06` | DRIVER được gán S1 nhưng không được gán S2 | Gửi batch có điểm gắn S2 | `403 FORBIDDEN`; không publish cả batch | `GI-REQ-05` | `TC-UC04-05` |
| `GI-AC-07` | S1 có mốc tạo/kết thúc; DRIVER đã được phân công | Gửi điểm trước tạo hoặc sau kết thúc; rồi gửi điểm ghi nhận trong vòng đời nhưng tới muộn | Điểm ngoài vòng đời bị `409`; điểm ghi nhận hợp lệ có thể được nhận sau khi đơn đã kết thúc | `GI-REQ-06` | `TC-UC04-06` |
| `GI-AC-08` | Điểm có timezone offset, `shipmentId` có thể `null` | Gửi một batch hợp lệ | Message có `eventType`, `schemaVersion`, `driverId` từ DB, `receivedAt` server; `recordedAt` chuẩn UTC; `messageId=eventId` | `GI-REQ-07`, `GI-REQ-08` | `TC-UC04-01` |
| `GI-AC-09` | Broker nhận confirm nhưng không có tuyến hoặc không thể xác nhận publish | Gửi GPS | Không trả `202`; trả lỗi phụ thuộc, và client có thể retry đúng ID | `GI-REQ-08`, `GI-REQ-10` | `GI-TC-01` (bổ sung nếu thiếu) |
| `GI-AC-10` | Client có điểm lưu offline trong bộ đệm | Khôi phục mạng và gửi bù | Điểm được gửi theo batch tối đa 100 với ID/timestamp/sequence không đổi, chỉ xóa sau HTTP thành công | `GI-REQ-11` | `TC-UC04-09` |
| `GI-AC-11` | Một hoặc nhiều event đã từng được broker nhận | Gửi lại cùng `eventId`, gồm trường hợp có sự kiện cũ hơn | Consumer có thể nhận lại; history không trùng, vị trí mới nhất không bị lùi | `GI-REQ-12` | `TC-UC04-07`, `TC-UC04-08`, `TC-UC04-10` |
| `GI-AC-12` | Có Broker nhưng GPS Worker chưa chạy | API nhận batch hợp lệ | `202`; chưa ghi GPS history hoặc cập nhật Redis cho tới khi Consumer xử lý; không thay đổi trạng thái/Outbox vận đơn | `GI-REQ-13` | `TC-UC04-01`, `TC-UC04-10` |
| `GI-AC-13` | Môi trường đo tải theo NFR, request hợp lệ | Phát tải 1.000 sự kiện/s và thu p95/tỷ lệ lỗi | Thông lượng `>=1000` sự kiện/s; p95 API `<=80ms`; lỗi `<0,1%` | `GI-REQ-14` | `TC-NFR-01`, `TC-NFR-02`, `TC-NFR-07` |
