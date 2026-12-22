# API DOCUMENTATION – LOGISTICS & DELIVERY PLATFORM

## Bổ sung đọc chi tiết tài xế phục vụ UI

`GET /api/v1/drivers/{driverId}`: Dispatcher/Admin active đọc hồ sơ active DRIVER, loại xe, biển số, AVAILABLE/BUSY/OFFLINE và thời điểm cập nhật hồ sơ. `shipmentCounts` đếm total/active/delivered/failedDelivery theo driver_id hiện tại; `activeShipments` tối đa 10 đơn ASSIGNED/PICKED_UP/IN_TRANSIT mới nhất. Đây là dữ liệu vận hành, không phải điểm chất lượng, lịch sử từng lần phân công hoặc xác nhận GPS online. Một SQL snapshot, no-store, không trả thông tin tài khoản riêng. 400 sai ID, 401 chưa xác thực/inactive, 403 sai role, 404 target không hợp lệ; lỗi DB 503. Không thay API ghi, quyền phân công hoặc định nghĩa AVAILABLE. Schema chính xác tại OpenAPI, yêu cầu/AC `DP-DETAIL` tại spec Dispatch.

## 1. Tổng quan giao tiếp API

Hệ thống cung cấp HTTP API cho các nghiệp vụ vận đơn, điều phối tài xế, cập nhật trạng thái, tiếp nhận vị trí GPS và theo dõi vận đơn. Các giao tiếp nghiệp vụ đồng bộ sử dụng REST và JSON; cập nhật vị trí gần thời gian thực sử dụng Server-Sent Events (SSE). Việc xử lý sự kiện nền được thực hiện qua RabbitMQ.

- **Base URL (môi trường phát triển):** `http://localhost:3000`
- **REST API prefix:** `/api/v1`
- **Request/response:** `application/json`, ngoại trừ luồng SSE dùng `text/event-stream`.
- **Thời gian:** Chuỗi ISO 8601 có thông tin múi giờ; dữ liệu trả về được biểu diễn theo UTC khi chuyển thành JSON.
- **Định danh:** Các `shipmentId`, `driverId`, `eventId` và `customerId` sử dụng UUID, trừ `trackingCode` là mã tra cứu nghiệp vụ.

### 1.1. Xác thực và phân quyền

Các endpoint nghiệp vụ yêu cầu JWT Bearer Token:

```http
Authorization: Bearer <access_token>
```

Backend xác minh chữ ký JWT bằng thuật toán `HS256`, sử dụng claim `sub` chứa UUID người dùng, sau đó truy vấn tài khoản đang hoạt động và vai trò trong bảng `users`. Quyền truy cập dữ liệu phụ thuộc vào vai trò và quan hệ sở hữu/phân công với từng vận đơn.

| Vai trò | Quyền API chính |
|---|---|
| `CUSTOMER` | Tạo vận đơn cho bản thân; tra cứu vận đơn, lịch sử và tracking thuộc sở hữu của mình |
| `DRIVER` | Cập nhật trạng thái vận đơn được phân công; gửi GPS; xem thông tin, lịch sử và tracking của vận đơn được phân công |
| `DISPATCHER` | Tạo vận đơn cho khách hàng; xem các vận đơn; phân công tài xế; tra cứu tracking và tài xế gần vị trí chỉ định |
| `ADMIN` | Xem vận đơn, lịch sử và tracking; cập nhật trạng thái; tra cứu tài xế gần vị trí chỉ định |

JWT được dùng để **xác minh danh tính khi gọi API**. Không có quy ước endpoint đăng nhập hoặc cấp JWT trong tập API được đặc tả ở đây.

### 1.2. Quy tắc gửi lệnh thay đổi dữ liệu

Các thao tác `POST /shipments`, `PATCH /shipments/{shipmentId}/assignment` và `PATCH /shipments/{shipmentId}/status` bắt buộc có header:

```http
Idempotency-Key: 14e216f1-bca2-4738-9ae5-150165c868c5
```

`Idempotency-Key` là chuỗi không rỗng, tối đa 128 ký tự, do client tạo cho một lệnh nghiệp vụ. Khi gửi lại cùng lệnh, client giữ nguyên khóa và nội dung yêu cầu. Việc dùng lại khóa với nội dung khác dẫn đến xung đột `409`.

Hai thao tác phân công và thay đổi trạng thái còn yêu cầu `expectedVersion` để kiểm soát cập nhật đồng thời. Nếu phiên bản gửi lên khác phiên bản lưu trữ, API trả `409 VERSION_CONFLICT`.

### 1.3. Định dạng lỗi

Phản hồi lỗi nghiệp vụ có dạng:

```json
{
  "code": "INVALID_REQUEST",
  "message": "Invalid shipment payload"
}
```

| HTTP status | Ý nghĩa |
|---|---|
| `400 Bad Request` | Dữ liệu, tham số hoặc định dạng yêu cầu không hợp lệ |
| `401 Unauthorized` | Thiếu token, token không hợp lệ hoặc tài khoản không hoạt động |
| `403 Forbidden` | Vai trò hoặc quyền sở hữu/phân công không cho phép thao tác |
| `404 Not Found` | Không tìm thấy tài nguyên yêu cầu |
| `409 Conflict` | Xung đột phiên bản, trạng thái, tài xế hoặc khóa idempotency |
| `500 Internal Server Error` | Lỗi xử lý nội bộ hoặc cấu hình máy chủ |
| `503 Service Unavailable` | Database hoặc thành phần phụ thuộc không sẵn sàng |

Mỗi endpoint áp dụng tập mã lỗi phù hợp; không phải endpoint nào cũng phát sinh tất cả các mã trong bảng.

## 2. Danh mục endpoint

| Method | Endpoint | Mục đích | Quyền |
|---|---|---|---|
| `POST` | `/api/v1/shipments` | Tạo vận đơn (UC01) | CUSTOMER, DISPATCHER |
| `GET` | `/api/v1/shipments` | Danh sách vận đơn theo phạm vi | CUSTOMER, DRIVER có hồ sơ, DISPATCHER, ADMIN |
| `GET` | `/api/v1/shipments/{shipmentId}` | Chi tiết vận đơn | Chủ vận đơn, tài xế được gán, DISPATCHER, ADMIN |
| `GET` | `/api/v1/shipments/{shipmentId}/history` | Lịch sử sự kiện trạng thái (UC06) | Chủ vận đơn, tài xế được gán, DISPATCHER, ADMIN |
| `PATCH` | `/api/v1/shipments/{shipmentId}/assignment` | Phân công tài xế (UC02) | DISPATCHER |
| `GET` | `/api/v1/drivers/available` | Danh sách tài xế khả dụng để phân công | DISPATCHER, ADMIN |
| `GET` | `/api/v1/geocode/reverse` | Gợi ý địa chỉ từ tọa độ khi nhập vận đơn | CUSTOMER, DISPATCHER |
| `PATCH` | `/api/v1/shipments/{shipmentId}/status` | Cập nhật trạng thái/giao thất bại (UC03, UC07) | Tài xế được gán, ADMIN |
| `POST` | `/api/v1/drivers/me/locations` | Gửi một lô điểm GPS (UC04) | DRIVER |
| `GET` | `/api/v1/shipments/{shipmentId}/tracking` | Snapshot theo dõi vận đơn (UC05) | Chủ vận đơn, tài xế được gán, DISPATCHER, ADMIN |
| `GET` | `/api/v1/shipments/{shipmentId}/journey` | GPS Journey History với cursor pagination | Chủ vận đơn, tài xế được gán, DISPATCHER, ADMIN |
| `GET` | `/api/v1/shipments/{shipmentId}/tracking/stream` | Luồng cập nhật SSE (UC05) | Chủ vận đơn, tài xế được gán, DISPATCHER, ADMIN |
| `GET` | `/api/v1/drivers/nearby` | Tra cứu tài xế khả dụng quanh tọa độ | DISPATCHER, ADMIN |

Endpoint kiểm tra sức khỏe hệ thống được mô tả tại Mục 8.

## 3. Cấu trúc dữ liệu dùng chung

### 3.1. Shipment

| Trường | Kiểu | Nội dung |
|---|---|---|
| `id` | UUID | ID vận đơn |
| `trackingCode` | String | Mã tra cứu vận đơn |
| `customerId` | UUID | ID khách hàng |
| `driverId` | UUID hoặc `null` | Tài xế được phân công |
| `recipientName` | String | Tên người nhận |
| `recipientPhone` | String | Điện thoại người nhận |
| `pickup` | Object | Điểm lấy hàng |
| `dropoff` | Object | Điểm giao hàng |
| `weightKg` | Number | Khối lượng hàng hóa, lớn hơn 0 |
| `currentStatus` | String | Trạng thái vận đơn |
| `estimatedDeliveryAt` | ISO datetime hoặc `null` | Thời điểm giao dự kiến |
| `promisedDeliveryAt` | ISO datetime hoặc `null` | Thời điểm cam kết giao |
| `lateRisk` | Boolean | Cờ nguy cơ giao trễ |
| `version` | Integer | Phiên bản vận đơn, bắt đầu từ 0 |
| `createdAt`, `updatedAt` | ISO datetime | Thời điểm tạo và cập nhật |
| `deliveredAt` | ISO datetime hoặc `null` | Thời điểm giao thành công |

Cấu trúc `pickup` và `dropoff`:

```json
{
  "address": "Hoan Kiem, Ha Noi",
  "coordinates": {
    "latitude": 21.0285,
    "longitude": 105.8542
  }
}
```

`latitude` thuộc `[-90, 90]`, `longitude` thuộc `[-180, 180]`. Địa chỉ là chuỗi không rỗng. Giá trị `estimatedDeliveryAt` và `lateRisk` là các trường trong phản hồi vận đơn; việc tính toán ETA là nghiệp vụ riêng, không phải tác động mặc định của API tạo vận đơn.

### 3.2. Trạng thái vận đơn

Các giá trị hợp lệ:

`CREATED`, `ASSIGNED`, `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED_DELIVERY`.

| Trạng thái trước | Trạng thái sau được phép |
|---|---|
| `CREATED` | `ASSIGNED` (thông qua API phân công) |
| `ASSIGNED` | `PICKED_UP` |
| `PICKED_UP` | `IN_TRANSIT` |
| `IN_TRANSIT` | `DELIVERED`, `FAILED_DELIVERY` |

`DELIVERED` và `FAILED_DELIVERY` là trạng thái kết thúc. Cờ nguy cơ trễ `lateRisk` không phải một giá trị của `currentStatus`.

## 4. API quản lý vận đơn

### 4.1. Tạo vận đơn – `POST /api/v1/shipments`

**Quyền:** `CUSTOMER`, `DISPATCHER`. **Headers:** `Authorization`, `Idempotency-Key`. **Kết quả thành công:** `201 Created` với đối tượng `Shipment`.

| Trường request | Bắt buộc | Ràng buộc |
|---|---|---|
| `customerId` | Có đối với DISPATCHER | UUID của tài khoản CUSTOMER đang hoạt động; CUSTOMER không được gửi trường này |
| `recipientName` | Có | Chuỗi 1–150 ký tự sau khi trim |
| `recipientPhone` | Có | Chuỗi 1–20 ký tự sau khi trim |
| `pickup`, `dropoff` | Có | Địa chỉ còn ít nhất một ký tự sau khi trim. Latitude từ -90 đến 90, longitude từ -180 đến 180 |
| `weightKg` | Có | Số dương |
| `promisedDeliveryAt` | Không | ISO datetime có offset hoặc `null` |

Request body và các object địa điểm/tọa độ từ chối thuộc tính ngoài schema. PostgreSQL lưu trọng lượng dưới dạng `NUMERIC(10,2)`. Giá trị dương bị làm tròn về 0 có thể vi phạm constraint hiện hữu và trả `500 INTERNAL_ERROR`. Giao dịch được rollback.

Ví dụ request của CUSTOMER:

```http
POST /api/v1/shipments HTTP/1.1
Authorization: Bearer <access_token>
Content-Type: application/json
Idempotency-Key: 14e216f1-bca2-4738-9ae5-150165c868c5
```

```json
{
  "recipientName": "Nguyen Van An",
  "recipientPhone": "0901234567",
  "pickup": {
    "address": "Hoan Kiem, Ha Noi",
    "coordinates": { "latitude": 21.0285, "longitude": 105.8542 }
  },
  "dropoff": {
    "address": "Ba Dinh, Ha Noi",
    "coordinates": { "latitude": 21.0338, "longitude": 105.8142 }
  },
  "weightKg": 1.5,
  "promisedDeliveryAt": "2026-12-01T10:00:00Z"
}
```

Ví dụ phản hồi `201`:

```json
{
  "id": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "trackingCode": "LGS-1790000000000-AC24E3F1",
  "customerId": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "driverId": null,
  "recipientName": "Nguyen Van An",
  "recipientPhone": "0901234567",
  "pickup": {
    "address": "Hoan Kiem, Ha Noi",
    "coordinates": { "latitude": 21.0285, "longitude": 105.8542 }
  },
  "dropoff": {
    "address": "Ba Dinh, Ha Noi",
    "coordinates": { "latitude": 21.0338, "longitude": 105.8142 }
  },
  "weightKg": 1.5,
  "currentStatus": "CREATED",
  "estimatedDeliveryAt": null,
  "promisedDeliveryAt": "2026-12-01T10:00:00Z",
  "lateRisk": false,
  "version": 0,
  "createdAt": "2026-11-30T09:00:00Z",
  "updatedAt": "2026-11-30T09:00:00Z",
  "deliveredAt": null
}
```

Các lỗi điển hình: `400 INVALID_REQUEST`, `400 INVALID_CUSTOMER`, `401 UNAUTHORIZED`, `403 FORBIDDEN`, `409 IDEMPOTENCY_CONFLICT`, `409 CONFLICT`, `500 SERVER_CONFIG_ERROR` hoặc `INTERNAL_ERROR`, `503 DATABASE_UNAVAILABLE`.

Một lệnh tạo vận đơn thành công ghi vận đơn, một bản ghi lịch sử `SHIPMENT_CREATED` và một bản ghi Outbox trong cùng transaction.

### 4.2. Danh sách vận đơn – `GET /api/v1/shipments`

**Quyền:** CUSTOMER chỉ thấy vận đơn của mình. DRIVER chỉ thấy vận đơn gán cho driver profile của mình. DISPATCHER và ADMIN thấy vận đơn toàn hệ thống. DRIVER thiếu profile nhận `403 FORBIDDEN`. DRIVER có profile nhưng chưa được gán đơn nhận `200 OK` với trang rỗng.

| Query parameter | Kiểu | Giá trị mặc định | Ràng buộc |
|---|---|---|---|
| `status` | Enum | Không lọc | Một trong sáu giá trị `currentStatus` |
| `limit` | Integer | `20` | 1–100 |
| `offset` | Integer | `0` | 0–2147483647 |
| `q` | string | Không lọc | Tối đa 100 ký tự; chuỗi con mã vận đơn/tên/SĐT người nhận, không phân biệt hoa/thường/dấu tiếng Việt |

`limit` và `offset` dùng dạng `0` hoặc chuỗi chữ số bắt đầu bằng `1–9`, trong phạm vi của từng tham số. API từ chối các cách viết như `01`, `+1`, `1.0` và `1e0`.

Ví dụ:

```http
GET /api/v1/shipments?status=IN_TRANSIT&limit=20&offset=0
Authorization: Bearer <access_token>
```

```json
{
  "data": [],
  "total": 0,
  "limit": 20,
  "offset": 0,
  "role": "DRIVER"
}
```

`data` chứa mảng kết quả đọc vận đơn theo schema `ShipmentRead` và giữ các trường bắt buộc của danh sách. Kết quả sắp xếp theo `createdAt` giảm dần, tiếp theo `id` giảm dần. `total` đếm sau khi áp dụng quyền, `status` và `q`, trước phân trang. `role` lấy từ tài khoản active trong DB, kể cả khi trang rỗng. Giá trị sai hoặc lặp của tham số đã khai báo, và status/limit/offset rỗng, trả `400 INVALID_REQUEST`.

**ETA và đánh giá trễ cho cả danh sách và chi tiết**

| Trường (metadata có thể vắng mặt) | Ý nghĩa |
|---|---|
| `estimatedDeliveryAt` | Thời điểm giao dự kiến, dạng date-time hoặc `null`. Chỉ tính khi vận đơn `IN_TRANSIT` có GPS còn mới, đúng tài xế/vận đơn và đầu vào hợp lệ. Rule/shadow trả rule; ai-first ưu tiên AI hợp lệ, tự fallback rule. Không có đầu vào hợp lệ trả `null`, không dùng ETA đã lưu. Khoảng cách đầu vào là đường thẳng địa lý, không phải tuyến đường thực tế. |
| `etaSource` | Optional enum `ai`, `rule`, `unavailable`, chỉ nguồn ETA thực sự được chọn, không phải mode/confidence. Server mới gửi cùng `etaObservedAt`; server cũ có thể thiếu cả hai. |
| `etaObservedAt` | Optional date-time ISO UTC hoặc `null`: GPS `recordedAt` tạo ETA, không phải thời điểm inference/read. ETA có giá trị => nguồn ai/rule và observation có giá trị; ETA null => unavailable/null. |
| `lateRisk` | Boolean. Với vận đơn chưa kết thúc có hạn cam kết, cờ bật khi ETA trả trong cùng phản hồi sau hạn. |
| `isOverdue` | Boolean. Với vận đơn chưa kết thúc có hạn cam kết, cờ bật khi thời điểm đánh giá của server sau hạn, kể cả khi ETA là `null`. Hai cờ có thể cùng bằng `true`. |

Phản hồi lệnh tạo, phân công và cập nhật trạng thái giữ ngữ nghĩa các trường đã lưu, không thêm metadata live ETA. UI refetch read endpoint sau lệnh để lấy ETA/risk mới; không ghép ETA đã lưu với source metadata cũ. Tracking REST/SSE dùng resolver chung theo hợp đồng C4.9.1c bên dưới. Metadata là mở rộng thiết kế hợp đồng, không khẳng định server tại checkpoint đã phát các trường mới.

### 4.3. Chi tiết vận đơn – `GET /api/v1/shipments/{shipmentId}`

**Quyền:** Khách hàng sở hữu, tài xế được phân công, `DISPATCHER`, `ADMIN`. **Kết quả:** `200 OK`, một đối tượng `ShipmentRead` với ETA và hai cờ đánh giá khi đọc như mục 4.2.

`shipmentId` bắt buộc là UUID. Nếu không tồn tại, API trả `404 NOT_FOUND`; nếu người gọi không có quyền xem, trả `403 FORBIDDEN`.

### 4.4. Lịch sử vận đơn – `GET /api/v1/shipments/{shipmentId}/history`

**Quyền:** Khách hàng sở hữu, tài xế được phân công, `DISPATCHER`, `ADMIN`. **Kết quả:** `200 OK`.

| Query parameter | Mặc định | Ràng buộc |
|---|---|---|
| `limit` | `20` | Số nguyên 1–100 |
| `offset` | `0` | Số nguyên 0–2147483647 |

Ví dụ phản hồi:

```json
{
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "events": [
    {
      "eventId": "5fa85f64-5717-4562-b3fc-2c963f66afa6",
      "eventType": "SHIPMENT_CREATED",
      "fromStatus": null,
      "toStatus": "CREATED",
      "occurredAt": "2026-11-30T09:00:00Z",
      "reason": null
    }
  ],
  "total": 1,
  "limit": 20,
  "offset": 0
}
```

Các phần tử trong `events` gồm `eventId`, `eventType`, `fromStatus`, `toStatus`, `occurredAt` và `reason` (chuỗi hoặc `null`). Sắp xếp theo `occurredAt` tăng dần rồi đến `eventId` tăng dần. `reason` phản ánh lý do giao thất bại ở sự kiện thay đổi sang `FAILED_DELIVERY`.

Endpoint này trả về **lịch sử sự kiện trạng thái**, không phải toàn bộ tọa độ GPS trong `driver_location_history`.

### 4.5. Phân công tài xế – `PATCH /api/v1/shipments/{shipmentId}/assignment`

**Quyền:** `DISPATCHER`. **Headers:** `Authorization`, `Idempotency-Key`. **Kết quả:** `200 OK` với đối tượng `Shipment` đã cập nhật.

```json
{
  "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
  "expectedVersion": 0
}
```

Quy tắc xử lý:

1. Vận đơn tồn tại và có trạng thái `CREATED`.
2. `expectedVersion` khớp với `version` trong cơ sở dữ liệu.
3. Tài xế tồn tại và có trạng thái `AVAILABLE`.
4. Vận đơn được gán `driverId`, chuyển thành `ASSIGNED`, tăng `version` và tài xế chuyển thành `BUSY`.
5. Thay đổi vận đơn, tài xế, lịch sử `DRIVER_ASSIGNED` và Outbox cùng tham gia một transaction.

Các lỗi điển hình: `404 NOT_FOUND`, `409 VERSION_CONFLICT`, `409 INVALID_TRANSITION`, `409 DRIVER_UNAVAILABLE`, `409 DRIVER_CONFLICT`, `409 IDEMPOTENCY_CONFLICT`, `403 FORBIDDEN`.

### 4.6. Cập nhật trạng thái – `PATCH /api/v1/shipments/{shipmentId}/status`

**Quyền:** `DRIVER` được phân công hoặc `ADMIN`. **Headers:** `Authorization`, `Idempotency-Key`. **Kết quả:** `200 OK` với đối tượng `Shipment` đã cập nhật.

```json
{
  "newStatus": "PICKED_UP",
  "expectedVersion": 1
}
```

Khi giao thất bại:

```json
{
  "newStatus": "FAILED_DELIVERY",
  "expectedVersion": 3,
  "reason": "Khach hang khong co mat tai dia chi giao"
}
```

- `newStatus` nhận một trong `PICKED_UP`, `IN_TRANSIT`, `DELIVERED`, `FAILED_DELIVERY`.
- `expectedVersion` là số nguyên không âm, bắt buộc.
- `reason` là chuỗi không rỗng, tối đa 1000 ký tự nếu được gửi; **bắt buộc** khi chuyển sang `FAILED_DELIVERY`.
- Chỉ chấp nhận các chuyển trạng thái tại Mục 3.2 và phiên bản vận đơn phù hợp.
- Khi giao thành công, `deliveredAt` được cập nhật. Khi vận đơn kết thúc, tài xế đang `BUSY` được chuyển lại `AVAILABLE`.
- API ghi `SHIPMENT_STATUS_CHANGED` vào lịch sử và Outbox trong cùng transaction.

Các lỗi điển hình: `400 INVALID_REQUEST`, `403 FORBIDDEN`, `404 NOT_FOUND`, `409 VERSION_CONFLICT`, `409 INVALID_TRANSITION`, `409 IDEMPOTENCY_CONFLICT`.

### 4.7. Danh sách tài xế khả dụng

`GET /api/v1/drivers/available` yêu cầu JWT Bearer HS256 có `sub` là UUID. Chỉ tài khoản DISPATCHER hoặc ADMIN đang hoạt động trong DB được gọi. Danh sách gồm các tài khoản DRIVER active có driver profile `AVAILABLE`, sắp xếp theo họ tên tăng dần rồi theo ID hồ sơ tăng dần. Danh sách và tổng số dùng chung snapshot PostgreSQL. Truy vấn nearby ở Mục 5.4 dùng dữ liệu GPS. PATCH assignment ở Mục 4.5 chỉ dành cho DISPATCHER.

| Query | Mặc định | Ràng buộc |
|---|---|---|
| `limit` | 20 | Số nguyên 1–100 |
| `offset` | 0 | Số nguyên 0–2147483647 |
| `q` | Không lọc | Tối đa 100 ký tự; chuỗi con tên/biển số, không phân biệt hoa/thường/dấu tiếng Việt |
| `vehicleType` | Không lọc | Giá trị exact-match đã lưu, trim, 1–50 ký tự |

`limit` và `offset` dùng dạng `0` hoặc chuỗi chữ số bắt đầu bằng `1–9`, trong phạm vi của từng tham số. API từ chối các cách viết như `01`, `+1`, `1.0` và `1e0`.

Tham số lạ, lặp hoặc ngoài ràng buộc (q rỗng tương đương không lọc) trả `400 INVALID_REQUEST`. Khi thành công, `total` đếm trước phân trang, kể cả khi `data` rỗng. Mỗi tài xế có đúng các trường trong ví dụ, không có trường điện thoại. `vehicleType` và `licensePlate` có thể là `null`.

```json
{
  "data": [
    {
      "driverId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
      "fullName": "Nguyen Van An",
      "vehicleType": "MOTORBIKE",
      "licensePlate": null,
      "availabilityStatus": "AVAILABLE"
    }
  ],
  "total": 1,
  "limit": 20,
  "offset": 0
}
```

Các lỗi còn lại gồm `401 UNAUTHORIZED`, `403 FORBIDDEN`, `500 SERVER_CONFIG_ERROR` hoặc `INTERNAL_ERROR`, và `503 DATABASE_UNAVAILABLE`.

### 4.8. Reverse Geocoding

`GET /api/v1/geocode/reverse?lat=21.0285&lon=105.8542` yêu cầu JWT Bearer HS256 có `sub` là UUID và tài khoản CUSTOMER hoặc DISPATCHER đang hoạt động. Backend dùng role từ DB.

`lat` và `lon` phải xuất hiện đúng một lần. Mỗi giá trị là số thập phân có phần nguyên, có thể có dấu trừ và tối đa tám chữ số thập phân. Biên hợp lệ là [-90, 90] cho `lat` và [-180, 180] cho `lon`. Backend từ chối query key lạ, encoding sai, khoảng trắng và ký hiệu số mũ. Chuẩn hóa các số 0 dư mà không làm tròn.

HTTP `200 OK` trả `{"address":"Hoan Kiem, Ha Noi"}`. Các response gửi được có `Cache-Control: private, no-store`. Lỗi có dạng `{code,message}`.

| HTTP | Code | Điều kiện |
|---|---|---|
| 400 | `INVALID_REQUEST` | Query không hợp lệ |
| 401 | `UNAUTHORIZED` | Token hoặc tài khoản không hợp lệ |
| 403 | `FORBIDDEN` | Vai trò không có quyền |
| 404 | `GEOCODE_NOT_FOUND` | Provider không tìm thấy địa chỉ |
| 429 | `RATE_LIMITED` | Hết quota của actor |
| 500 | `SERVER_CONFIG_ERROR`, `INTERNAL_ERROR` | Cấu hình server không hợp lệ hoặc lỗi nội bộ |
| 502 | `GEOCODE_PROVIDER_ERROR` | Provider lỗi hoặc trả phản hồi không hợp lệ |
| 503 | `DATABASE_UNAVAILABLE`, `GEOCODE_UNAVAILABLE` | DB không sẵn sàng. Provider bị tắt, đang cooldown/throttle, runtime đang dừng hoặc hết tài nguyên phục vụ |
| 504 | `GEOCODE_TIMEOUT` | Hết deadline HTTP hoặc timeout upstream |

`Retry-After` là số giây nguyên khi actor bị rate limit hoặc khi provider throttle/cooldown có thời gian chờ còn hiệu lực. Khi client ngắt kết nối, response có thể không được gửi.

Provider mặc định bị tắt. Sau khi request đã qua xác thực và validation, provider bị tắt trả `503 GEOCODE_UNAVAILABLE`, cấu hình sai trả `500 SERVER_CONFIG_ERROR`. Client vẫn có thể nhập trực tiếp địa chỉ và tọa độ để gọi POST tạo vận đơn khi provider không sẵn sàng.

## 5. API GPS và theo dõi vận đơn

### 5.1. Gửi GPS theo lô – `POST /api/v1/drivers/me/locations`

**Quyền:** `DRIVER` có hồ sơ tài xế tương ứng. **Kết quả:** `202 Accepted`.

Request có dạng `{ "events": [...] }` với **1–100 điểm GPS**. Mỗi điểm có cấu trúc:

| Trường | Bắt buộc | Ràng buộc |
|---|---|---|
| `eventId` | Có | UUID do client tạo; giữ nguyên khi gửi lại |
| `shipmentId` | Không | UUID hoặc `null`; nếu có phải thuộc vận đơn gán cho tài xế |
| `latitude` | Có | Số trong khoảng -90 đến 90 |
| `longitude` | Có | Số trong khoảng -180 đến 180 |
| `speedKmh` | Không | Số 0–9999.99 hoặc `null` |
| `heading` | Không | Số nguyên 0–359 hoặc `null` |
| `sequenceNumber` | Có | Số nguyên không âm, không vượt quá `Number.MAX_SAFE_INTEGER` |
| `recordedAt` | Có | ISO datetime có múi giờ, không vượt quá thời gian máy chủ quá 60 giây về tương lai |

Ví dụ request:

```http
POST /api/v1/drivers/me/locations HTTP/1.1
Authorization: Bearer <access_token>
Content-Type: application/json
```

```json
{
  "events": [
    {
      "eventId": "6fa85f64-5717-4562-b3fc-2c963f66afa6",
      "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
      "latitude": 21.0290,
      "longitude": 105.8500,
      "speedKmh": 22.5,
      "heading": 90,
      "sequenceNumber": 101,
      "recordedAt": "2026-11-30T09:20:00Z"
    }
  ]
}
```

Ví dụ phản hồi:

```json
{
  "accepted": 1,
  "eventIds": ["6fa85f64-5717-4562-b3fc-2c963f66afa6"]
}
```

`202 Accepted` thể hiện các sự kiện đã được RabbitMQ xác nhận nhận để xử lý bất đồng bộ; **không đồng nghĩa** chúng đã được GPS Worker ghi thành công vào PostgreSQL và Redis.

Nếu `shipmentId` được cung cấp, dữ liệu chỉ được gửi cho vận đơn đang phân công cho tài xế, có `recordedAt` nằm trong vòng đời vận đơn. Dữ liệu nằm ngoài vòng đời vận đơn kết thúc có thể nhận `409 SHIPMENT_CLOSED`. Thiếu quyền phân công nhận `403 FORBIDDEN`.

Client đồng bộ bù sau mất mạng bằng cách gửi các điểm GPS cũ theo lô, giữ nguyên `eventId`, `recordedAt` và `sequenceNumber`. Các sự kiện được xử lý idempotent; điểm đến muộn được bảo toàn trong lịch sử nếu hợp lệ nhưng không được ghi đè vị trí hiện tại mới hơn.

### 5.2. Snapshot tracking – `GET /api/v1/shipments/{shipmentId}/tracking`

**Quyền:** Chủ vận đơn, tài xế được phân công, `DISPATCHER`, `ADMIN`. **Kết quả:** `200 OK`.

```json
{
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "trackingCode": "LGS-1790000000000-AC24E3F1",
  "currentStatus": "IN_TRANSIT",
  "version": 3,
  "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
  "estimatedDeliveryAt": null,
  "location": {
    "eventId": "6fa85f64-5717-4562-b3fc-2c963f66afa6",
    "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
    "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
    "latitude": 21.0290,
    "longitude": 105.8500,
    "speedKmh": 22.5,
    "heading": 90,
    "sequenceNumber": 101,
    "recordedAt": "2026-11-30T09:20:00Z",
    "receivedAt": "2026-11-30T09:20:01Z"
  },
  "stale": false,
  "complete": false
}
```

| Trường | Ý nghĩa |
|---|---|
| `location` | Vị trí mới nhất hợp lệ của tài xế đối với vận đơn, hoặc `null` |
| `stale` | `true` nếu không có vị trí hoặc vị trí cũ hơn 30 giây |
| `complete` | `true` nếu vận đơn đã `DELIVERED` hoặc `FAILED_DELIVERY` |

Vị trí được ưu tiên đọc từ Redis; khi không có dữ liệu phù hợp, API tra cứu lịch sử GPS bền vững trong PostgreSQL. Với vận đơn kết thúc, snapshot lấy điểm lịch sử thích hợp và không hiển thị tọa độ hiện tại của tài xế cho phiên giao hàng đã kết thúc.

### 5.3. Live Tracking SSE – `GET /api/v1/shipments/{shipmentId}/tracking/stream`

**Quyền:** Tương tự Snapshot Tracking. **Kết quả:** HTTP `200`, `Content-Type: text/event-stream`.

Luồng SSE gửi một `snapshot` khi thiết lập kết nối, sau đó phát các `snapshot` mới khi nhận cập nhật phù hợp. Mẫu dữ liệu:

```text
retry: 3000

id: 3:6fa85f64-5717-4562-b3fc-2c963f66afa6
event: snapshot
data: {"shipmentId":"1fa85f64-5717-4562-b3fc-2c963f66afa6","currentStatus":"IN_TRANSIT","version":3,"driverId":"2fa85f64-5717-4562-b3fc-2c963f66afa6","location":null,"stale":true,"complete":false}

```

Các trường còn lại của `snapshot` giữ cùng cấu trúc với phản hồi ở Mục 5.2.

- `retry: 3000` gợi ý thời gian kết nối lại 3 giây.
- `id` có dạng `{version}:{eventId}`; khi không có GPS event, phần sau là `none`.
- Server có heartbeat SSE dạng comment sau mỗi 15 giây.
- Ngoài cập nhật realtime từ RabbitMQ qua routing key `tracking.location.updated`, server định kỳ lấy snapshot lại để cập nhật trạng thái/khôi phục cập nhật bị lỡ.
- Khi vận đơn đạt trạng thái kết thúc, server gửi `event: complete` và đóng luồng.
- Khi JWT hết hạn hoặc quyền truy cập không còn phù hợp, kết nối được đóng và client cần xác thực lại trước khi kết nối mới.

Khi gọi bằng trình duyệt, client cần gửi được `Authorization: Bearer ...`; sử dụng `fetch()` với streaming reader là một cách đáp ứng yêu cầu này. Không giả định `EventSource` mặc định của trình duyệt có thể tùy ý thêm Authorization header.

### 5.5. Tìm tài xế gần vị trí – `GET /api/v1/drivers/nearby`

**Quyền:** `DISPATCHER`, `ADMIN`. **Kết quả:** `200 OK`.

| Query parameter | Bắt buộc | Ràng buộc |
|---|---|---|
| `latitude` | Có | Số trong `[-85.05112878, 85.05112878]` |
| `longitude` | Có | Số trong `[-180, 180]` |
| `radiusKm` | Không | Số dương tối đa 50 km; mặc định 5 km |

Ví dụ:

```http
GET /api/v1/drivers/nearby?latitude=21.0285&longitude=105.8542&radiusKm=5
Authorization: Bearer <access_token>
```

Ví dụ khi không có tài xế phù hợp:

```json
{
  "data": []
}
```

`data` chứa các phần tử bao gồm `id`, `fullName`, `vehicleType`, `location` của tài xế. Tài xế được trả về phải đang `AVAILABLE`, có tài khoản hoạt động và vị trí cập nhật trong vòng 120 giây. Truy vấn Redis Geo lấy tối đa 100 ID gần điểm tìm kiếm, sau đó lọc theo trạng thái tài xế trong PostgreSQL và độ mới của vị trí.

Endpoint này chỉ cung cấp **danh sách tài xế gần vị trí chỉ định**; không tự động phân công vận đơn.

## 6. Quy ước giao tiếp sự kiện

### 6.1. Sự kiện nghiệp vụ vận đơn

Khi một lệnh tạo, phân công hoặc đổi trạng thái vận đơn thành công, Core Backend ghi `shipment_events` và `outbox_messages` trong transaction PostgreSQL. Outbox Publisher phát sự kiện lên RabbitMQ sau khi transaction commit.

| Event type | Routing key | Exchange |
|---|---|---|
| `SHIPMENT_CREATED` | `shipment.created` | `logistics.events` |
| `DRIVER_ASSIGNED` | `shipment.assigned` | `logistics.events` |
| `SHIPMENT_STATUS_CHANGED` | `shipment.status.changed` | `logistics.events` |

Event Envelope có dạng:

```json
{
  "eventId": "5fa85f64-5717-4562-b3fc-2c963f66afa6",
  "eventType": "SHIPMENT_STATUS_CHANGED",
  "schemaVersion": 1,
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "shipmentVersion": 2,
  "occurredAt": "2026-11-30T09:15:00Z",
  "data": {
    "fromStatus": "ASSIGNED",
    "toStatus": "PICKED_UP",
    "actorId": "8fa85f64-5717-4562-b3fc-2c963f66afa6",
    "reason": null
  }
}
```

Các consumer phải sử dụng `eventId` để chống xử lý trùng khi bản tin được phát hoặc giao lại. Broker xác nhận publish không đồng nghĩa consumer đã xử lý xong.

### 6.2. Sự kiện GPS

API GPS đưa từng điểm hợp lệ thành sự kiện `DRIVER_LOCATION_RECORDED`, sử dụng routing key `driver.location.recorded` trên exchange `logistics.events`, queue xử lý `tracking.locations`.

```json
{
  "eventId": "6fa85f64-5717-4562-b3fc-2c963f66afa6",
  "eventType": "DRIVER_LOCATION_RECORDED",
  "schemaVersion": 1,
  "driverId": "2fa85f64-5717-4562-b3fc-2c963f66afa6",
  "shipmentId": "1fa85f64-5717-4562-b3fc-2c963f66afa6",
  "receivedAt": "2026-11-30T09:20:01Z",
  "data": {
    "latitude": 21.0290,
    "longitude": 105.8500,
    "speedKmh": 22.5,
    "heading": 90,
    "sequenceNumber": 101,
    "recordedAt": "2026-11-30T09:20:00Z"
  }
}
```

GPS Worker ghi nhận và lọc sự kiện trùng qua dữ liệu bền vững, lưu lịch sử PostgreSQL/PostGIS, cập nhật vị trí Redis rồi publish `TRACKING_LOCATION_UPDATED` version `1` qua RabbitMQ với routing key `tracking.location.updated` để Core API chuyển thành SSE. Mỗi API process dùng queue tạm riêng; queue này không phải nguồn replay bền vững cho Notification. Các sự kiện GPS không sử dụng trường `shipmentVersion` của sự kiện nghiệp vụ vận đơn.

## 7. Quy tắc giao tiếp và xử lý lỗi

### 7.1. Đồng bộ và bất đồng bộ

- API tạo vận đơn, phân công và cập nhật trạng thái chỉ trả thành công khi transaction nghiệp vụ đã commit.
- API GPS trả `202` khi sự kiện đã được RabbitMQ xác nhận nhận; quá trình xử lý/lưu trữ diễn ra bất đồng bộ.
- SSE truyền snapshot và cập nhật gần thời gian thực; cập nhật RabbitMQ bị lỡ được phục hồi bằng snapshot Redis/PostgreSQL. Queue tracking tạm không lưu đủ lịch sử để replay từng điểm.

### 7.2. Retry và idempotency

- Với lệnh vận đơn, client dùng lại cùng `Idempotency-Key` và payload khi retry.
- Với GPS, client dùng lại `eventId`, `recordedAt` và `sequenceNumber` khi đồng bộ bù.
- Consumer có thể nhận lại message sau sự cố, vì vậy tác động lưu trữ phải chống trùng.
- Không mặc định coi gửi lại HTTP request hoặc phát lại RabbitMQ message là một nghiệp vụ mới.

### 7.3. Bảo vệ dữ liệu tracking

- Các API tracking xác minh JWT và quyền với chính vận đơn trước khi trả dữ liệu.
- Phản hồi theo dõi sử dụng `Cache-Control: private, no-store`.
- Vận đơn kết thúc không tiếp tục hiển thị vị trí hiện tại của tài xế theo các chuyến giao khác.
- Client cần dựa vào `recordedAt` và `stale` để phân biệt vị trí mới với vị trí không còn cập nhật.

## 8. API kiểm tra sức khỏe hệ thống

### 8.1. `GET /health`

Không yêu cầu JWT. Phản hồi `200 OK`:

```json
{
  "status": "ok",
  "service": "core-api"
}
```

Endpoint này xác nhận tiến trình HTTP của Core API đang phản hồi, không tự kiểm tra mọi phụ thuộc của hệ thống.

### 8.2. `GET /health/db`

Không yêu cầu JWT. Khi PostgreSQL kết nối thành công, trả `200 OK`:

```json
{
  "status": "ok",
  "service": "postgres",
  "database": "logistics"
}
```

Giá trị `database` là tên database thực tế được máy chủ trả về. Khi không kết nối được PostgreSQL, trả `503 Service Unavailable`:

```json
{
  "status": "error",
  "service": "postgres"
}
```


### GPS Journey and live Tracking ETA integration

`GET /api/v1/shipments/{shipmentId}/journey` returns `{ shipmentId, points, limit, nextCursor }`.
Bearer authentication and shipment object authorization apply before returning GPS. Customer owners,
currently assigned Drivers, Dispatchers and Admins may read the shipment journey, including points from
previous assigned drivers. `points` contains existing LiveLocation fields. Empty history returns an empty
array and `nextCursor: null`. Responses use `Cache-Control: private, no-store`.

`limit` defaults to 20, accepts scalar integers 1–100. Optional opaque base64url `cursor` is bound to the
shipment and encodes the last `(recorded_at, sequence_number, gps_event_id)` tuple. Invalid inputs return
400 INVALID_REQUEST; authentication/authorization/not-found errors use 401/403/404; dependency failures
return 503 SERVICE_UNAVAILABLE. Ordering is ascending by that tuple. Cursor timestamps preserve PostgreSQL
microseconds. No offset or total is provided. Pagination is a live traversal, not a frozen snapshot:
backfilled points before the cursor require restarting the journey; they do not shift subsequent pages.
GPS Processing's global eventId deduplication remains the source of duplicate prevention. Distinct events
at the same coordinates remain distinct. Recorded and received times remain unchanged.

Tracking REST and Shipment GET use the shared authorized ETA resolver defined in the C4.9.1c section below;
ai-first initial SSE and five-second polls use it too. Rule/shadow SSE stays rule-based. ETA is ISO UTC or
null, only for IN_TRANSIT with matching committed driver/shipment GPS aged 0–30 seconds inclusive,
measured speed 5–120 km/h inclusive and valid destination/distance, revalidated before publication.
No stored ETA fallback. Rule uses response evaluation time plus travel duration; AI uses GPS recordedAt
plus predicted duration. Separate requests/instances can select different sources or timestamps.
SSE retains snapshot/complete, heartbeat, polling, expiry and RabbitMQ transport. GPS pushes immediately
reuse only a still-valid previous ETA with its original observation metadata; active polls retain newer
positions for the same driver without relabelling that ETA. Expired/ineligible ETA is cleared.
Terminal polls send frozen location and null ETA, complete event and close even during GPS traffic.
Subscriber ACK remains after synchronous emit and does not wait for ETA queries/inference/browser.
No writes, migration, new event type or lateRisk/isOverdue fields are introduced by this integration.

Integration fixtures accept `CORE_TEST_POSTGRES_PORT` for an alternative loopback test PostgreSQL port (decimal integer 1–65535, default 55433). Core tests still create and drop only uniquely named disposable databases.

### C4.9.1c — AI-first ETA read compatibility

This is the target contract for a subsequent implementation; source/test availability at a checkpoint is not proof it is running. Applies to List items (`ShipmentRead`), Detail, Tracking REST and existing SSE snapshot/complete payloads. No endpoint, request field, event name or command-response extension is added.

| Mode | Public behavior |
|---|---|
| rule | Rule ETA only; no inference |
| shadow | Rule public ETA; authorized REST shadow inference does not delay/change responses |
| ai-first | Valid AI authoritative ETA; timeout/saturation/unavailable/invalid/unusable prediction automatically falls back to rule; null if neither is valid |

Exact valid `AI_ETA_MODE` takes precedence over legacy flags. With no mode, legacy `AI_ETA_ENABLED=true` remains shadow; absent/false means rule. Explicit unknown/empty mode or invalid active configuration safely selects rule with sanitized configuration diagnostics, not an HTTP error exposing configuration. Active AI uses the existing frozen `v2-mae/hgb-b-mae`, `Asia/Ho_Chi_Minh` feature timezone, bounded client and unchanged 50 ms timeout default pending measurement. A mode selected explicitly does not require legacy enabled=true.

AI arrival is `GPS recordedAt + round(predictedSeconds * 1000)`; rule preserves `responseEvaluationTime + round(ruleSeconds * 1000)`. Reject non-finite/negative/unsafe output, invalid final timestamp, past AI arrival and duration rounded to zero for positive distance. Do not clamp to now. C4.9.2 approves authoritative AI duration **0–7200 seconds inclusive** before rounding, per D-ETA-DURATION in [ETA design](../features/eta-estimation/design.md#83-time-anchors-validation-and-approved-duration-limit). Above 7200 uses normal rule fallback; rule has no 7200-second cap. This is a model-scope guard, not a delivery SLA. No additional error response is exposed for AI fallback; route integration remains a later step.

Authenticate/authorize before inference or cache use. Release database connections before bounded AI waiting; final identity/status authorization recheck and GPS freshness check prevent publishing captured results for changed/ineligible shipments. Rule fallback also requires still-valid input. No inference within transactions, GPS processing, Outbox or Notification Worker. The rule-only GPS helper is retained.

The new optional fields are not added to required arrays in OpenAPI. New servers emit the pair consistently:

| ETA | etaSource | etaObservedAt |
|---|---|---|
| Non-null selected AI arrival | ai | Canonical GPS recordedAt used by AI |
| Non-null rule/fallback arrival | rule | Canonical GPS recordedAt used by rule |
| null | unavailable | null |

Observation timestamps use ISO UTC. Metadata is provenance, not confidence, and is not attached to command responses. Old clients may ignore it; new clients accept old servers without metadata and display a generic ETA label rather than guessing its origin. With metadata, display AI/rule/unavailable. UI keeps OSRM route duration separate.

SSE `etaObservedAt` can be older than `location.recordedAt`: a GPS push never triggers synchronous inference or pretends the retained ETA was calculated for the new fix. Retain metadata together with its estimate; clear expired arrival, stale ETA observation or known ineligibility to null/unavailable/null. Client ages a retained ETA by its own observation timestamp separately from location.stale while awaiting refresh; it does not infer freshness from a newer marker. Preserve newer generations/assignments, terminal completion, token expiry and consumer disconnect guards during asynchronous resolution.

Per-process success cache: <=5 seconds, <=1000 entries, bounded by GPS validity and AI arrival. Pending unique observations <=100 and waiter registrations <=1000; each inference batch <=100. Overflow/saturation falls back immediately, no unbounded queue, same-request retry or long-lived failure caching. One consumer cancellation does not cancel another's shared flight; shutdown cancels all. Cross-instance deduplication/identical responses are not guaranteed; no new infrastructure.

Shipment public `lateRisk` compares selected ETA with promise; `isOverdue` uses server evaluation time independently. Equality is false; missing promise/terminal gives false flags. Promise, stored fields and command semantics do not change. Automated late-risk Notification remains a historical **rule-based GPS transaction** decision with existing deduplication/terminal suppression. It can disagree with current public AI risk; reads neither create nor retract notifications. Tracking does not gain risk fields.

Operational reporting uses aggregate inference/resolver outcomes, actual AI usage and fallback rates with explicit eligible-item denominators, bounded fallback reasons, latency histograms/percentiles and cache/dedup/admission metrics. Do not log sensitive data or high-cardinality IDs. See [ETA design](../features/eta-estimation/design.md#87-observability-measurement-and-model-limitations) for measurement and rate definitions. End-to-end Tracking p95 <=150 ms (NFR03), including auth/DB/recheck, governs any future timeout tuning. Porto offline accuracy, system integration correctness and runtime reliability are separate evidence; none proves Vietnam production accuracy.


## Bổ sung: tìm kiếm danh sách cho UI/UX

Theo phạm vi được người dùng duyệt, hai API đọc danh sách nhận thêm query tìm kiếm; response và quyền giữ nguyên:

- `GET /api/v1/shipments?q=...`: chuỗi con của trackingCode, recipientName hoặc recipientPhone, kết hợp AND với status/phạm vi quyền.
- `GET /api/v1/drivers/available?q=...&vehicleType=...`: chuỗi con của fullName hoặc licensePlate, kết hợp AND với vehicleType exact-match và điều kiện active/AVAILABLE cũ.

`q` tối đa 100 ký tự Unicode, trim, không phân biệt hoa/thường và dấu tiếng Việt; thiếu/rỗng/khoảng trắng là không tìm. `%`, `_`, `\` là literal. Query lặp, object/mảng, ký tự điều khiển hoặc quá dài trả `400 INVALID_REQUEST`. `vehicleType` tùy chọn, trim, 1–50 ký tự, không chứa ký tự điều khiển; không bổ sung enum loại xe. Total được đếm sau lọc, trước limit/offset, thứ tự cũ giữ nguyên. Các tham số khác vẫn theo contract hiện có.

Tìm kiếm là read-only, không tự phân công hoặc thay ETA. UI tải từng trang kết quả, bỏ phản hồi đã hủy; không đọc toàn bộ các trang tài xế khi khởi tạo. Không thêm database index/extension trong thay đổi này.

## D2.5c.2 — Azure Maps presentation API

Authoritative schemas are in [openapi.yaml](openapi.yaml). All three operations use an active account with existing Bearer JWT and one of CUSTOMER, DISPATCHER, DRIVER, ADMIN. These generic geographic operations receive no shipment identifier or protected shipment data.

| Method and path | Request | Success |
|---|---|---|
| GET `/api/v1/maps/tiles/{z}/{x}/{y}` | Integer zoom 0–22; x/y 0 through 2^z−1; no query/body | PNG 256×256 |
| GET `/api/v1/maps/attribution` | `zoom,west,south,east,north` exactly once, finite decimal bounds, max eight decimal places; positive extent, world longitude bounds if crossing antimeridian | `{copyrights: string[]}` |
| POST `/api/v1/maps/route` | JSON `{origin:{latitude,longitude},destination:{latitude,longitude}}`; finite WGS84 numeric coordinates, no extras or query | `{positions:[[latitude,longitude],...],distanceMeters,durationSeconds}` |

Every response is private, no-store. The client renders attribution text before showing Azure tiles. 400 `INVALID_REQUEST`, 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `MAPS_ROUTE_NOT_FOUND` (empty valid route response), 429 `RATE_LIMITED` with Retry-After (actor/monthly), 502 `MAPS_PROVIDER_ERROR`, 503 `MAPS_UNAVAILABLE`, 504 `MAPS_TIMEOUT`. Unsupported Maps paths/methods return 404 `NOT_FOUND`. Upstream credential failures are provider errors; 401 is reserved for application authentication. Route output is a display hint independent of ETA, GPS history and shipment commands.

Core sends Route Directions `2025-01-01` a GeoJSON request with `Content-Type: application/geo+json` and explicitly requests `routeOutputOptions: ["routePath"]`. The browser-facing request stays `application/json`. Core projects upstream positions to two-dimensional Leaflet pairs, dropping optional elevation. Ordered `MultiLineString` parts with identical horizontal endpoints join at that point. A disjoint path or a `RoutePath` with empty geometry returns `502 MAPS_PROVIDER_ERROR` and uses the route-unavailable UI fallback. The operator observed HTTP 200 with an empty FeatureCollection for one unroutable pair. Core maps that response to `404 MAPS_ROUTE_NOT_FOUND`. Upstream HTTP 404 remains a provider error. [Azure Route Directions](https://learn.microsoft.com/en-us/rest/api/maps/route/post-route-directions?view=rest-maps-2025-01-01) · [GeoJSON](https://www.rfc-editor.org/rfc/rfc7946#section-3.1.5).
