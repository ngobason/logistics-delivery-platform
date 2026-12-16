# ETA Estimation – Yêu cầu chức năng

## 1. Mục đích và phạm vi

ETA Estimation ước tính thời gian còn lại và thời điểm giao hàng dự kiến từ vị trí hợp lệ của tài xế, điểm giao hàng, khoảng cách ước lượng và vận tốc di chuyển theo quy tắc. Kết quả hỗ trợ theo dõi vận đơn (UC05) và đánh giá nguy cơ giao trễ (UC07), tương ứng `BREQ-06`, `BREQ-09` và `FR-ETA-01`–`FR-ETA-05`.

- **Thuộc phạm vi:** kiểm tra điều kiện tính ETA; xác định khoảng cách và tốc độ; tính thời gian còn lại; đánh giá chất lượng dữ liệu; cung cấp thời điểm dự kiến qua hợp đồng Shipment/Tracking hiện có; phối hợp đánh giá nguy cơ trễ.
- **Không thuộc phạm vi:** học máy; dự báo giao thông trực tiếp; tối ưu phân công tài xế; thu thập hay sửa bản ghi GPS; định nghĩa trạng thái vận đơn mới; tự tạo endpoint, routing key, schema hoặc dịch vụ ngoài hợp đồng đã chốt.
- **Ranh giới:** GPS Ingestion/Processing là nguồn vị trí đã được kiểm tra; Live Tracking hiển thị vị trí và giá trị ETA được cung cấp; Delivery Exceptions xác định `lateRisk`/`isOverdue`; Notifications quyết định gửi cảnh báo qua giao diện tích hợp đã phê duyệt. Tuyến OSRM ở frontend là **đường đi tham khảo**, không tự trở thành ETA nghiệp vụ trong backend.

## 2. Actor, quyền truy cập và điều kiện tiên quyết

| Actor / thành phần | Quyền hoặc trách nhiệm | Điều kiện |
|---|---|---|
| System – ETA Calculation | Tính toán dựa trên dữ liệu vận đơn và GPS đã xác thực | Có vận đơn hợp lệ, tài xế được phân công, tọa độ điểm giao và dữ liệu đầu vào đủ tin cậy |
| GPS Processing | Cung cấp bản ghi vị trí bền vững và vị trí mới nhất | Sự kiện thuộc đúng tài xế/vận đơn và vượt kiểm tra chống trùng, thứ tự thời gian |
| Customer | Đọc ETA của vận đơn thuộc sở hữu qua API/Tracking hiện hành | JWT hợp lệ và qua kiểm tra quyền đối tượng |
| Driver | Đọc thông tin vận đơn được phân công theo các API hiện hành | JWT hợp lệ và quan hệ phân công phù hợp |
| Dispatcher / Admin | Đọc ETA trong phạm vi quyền đọc vận đơn/tracking | JWT và RBAC hiện hành |
| Delivery Exceptions | Sử dụng ETA và hạn cam kết để đánh giá nguy cơ trễ | Chỉ dùng mốc thời gian hợp lệ, không làm thay đổi State Machine |

ETA không đưa ra API ghi mới cho các actor ở trên. Thời điểm giao dự kiến không phải cam kết giao hàng mới và không thay thế `promisedDeliveryAt`.

## 3. Dữ liệu đầu vào và đầu ra

| Dữ liệu | Kiểu / đơn vị | Nguồn | Quy tắc |
|---|---|---|---|
| `shipmentId`, `driverId` | UUID | `shipments`, dữ liệu GPS | Vị trí phải khớp tài xế đang được phân công và vận đơn tương ứng |
| `currentStatus` | Enum vận đơn hiện hành | `shipments.current_status` | Không tính/cập nhật ETA mới khi `DELIVERED` hoặc `FAILED_DELIVERY` |
| `latitude`, `longitude` | Number, độ | Vị trí GPS mới nhất đã được chấp nhận | Hợp lệ về tọa độ và còn mới theo quy tắc độ mới Tracking |
| `recordedAt`, `sequenceNumber` | ISO datetime, integer | GPS Processing | Xác định dữ liệu mới nhất; không cho điểm cũ ghi đè kết quả từ điểm mới |
| `speedKmh` | Number hoặc `null`, km/h | GPS hợp lệ | Chỉ dùng nếu hữu hạn, dương và tin cậy. Khi thiếu hoặc không dùng được, áp dụng phương án dự phòng đã duyệt nếu có, hoặc trả không khả dụng. |
| GPS history | Các điểm GPS hợp lệ có thời gian | `driver_location_history` | Có thể dùng để tính vận tốc ước lượng khi đủ dữ liệu; không dùng cặp điểm trùng thời gian |
| `dropoff_geom` | `GEOGRAPHY(POINT,4326)` | `shipments` | Điểm giao chuẩn tắc của vận đơn |
| Khoảng cách ước lượng | Mét, không âm | Tính toán không gian / nguồn định tuyến đã được chấp thuận | Phải nêu được nguồn và quy tắc điều chỉnh; không xem đoạn thẳng là tuyến đường thực tế |
| `promisedDeliveryAt` | Datetime hoặc `null` | `shipments` | Dùng so sánh nguy cơ trễ, không bắt buộc để tính ETA |
| Thời điểm đánh giá `now` | Datetime | Đồng hồ hệ thống được kiểm soát trong test | Dùng tính thời điểm ETA và `isOverdue` |

**Đầu ra nghiệp vụ:** Thời gian còn lại (giây, không âm), thời điểm `estimatedDeliveryAt` (ISO 8601/UTC hoặc `null` khi không đủ dữ liệu), chỉ báo chất lượng/khả dụng trong tầng tính toán hoặc giao diện theo thiết kế được phê duyệt, và kết quả đánh giá `lateRisk`/`isOverdue` từ UC07. Hai API GET danh sách và chi tiết Shipment trả ETA tính khi đọc và hai cờ theo hợp đồng đã được duyệt. Các API lệnh và Tracking giữ hợp đồng hiện hành.

**Phạm vi triển khai MVP hiện tại:** Chỉ lấy vị trí PostgreSQL đã commit và đúng cặp tài xế/vận đơn cho trạng thái `IN_TRANSIT`. Dùng tốc độ đo hợp lệ của điểm mới nhất, khoảng cách đường thẳng địa lý và thời điểm đánh giá của phản hồi. Thiếu dữ liệu trả `null`. GPS History và tốc độ dự phòng là các lựa chọn theo yêu cầu, chưa dùng trong luồng đọc này. Kiểm chứng luồng GPS thật, đồng bộ ETA trên Tracking và hiển thị Frontend còn chờ tích hợp.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu có thể kiểm thử | Nguồn |
|---|---|---|
| `ETA-REQ-01` | ETA chỉ được đánh giá cho vận đơn hợp lệ, có tài xế liên quan và chưa ở trạng thái kết thúc; không làm thay đổi `currentStatus`. | `FR-ETA-03`, `FR-UC07-04` |
| `ETA-REQ-02` | Vị trí đầu vào phải thuộc đúng `shipmentId` và tài xế được phân công; chỉ sử dụng điểm GPS hợp lệ, mới nhất theo quy tắc thứ tự của GPS Processing. | `FR-ETA-01`, `FR-UC05-04` |
| `ETA-REQ-03` | Vị trí không có, không hợp lệ hoặc đã cũ không được tạo ETA mới bị trình bày là cập nhật chính xác; UI phải thể hiện sự thiếu/độ cũ phù hợp. | `FR-ETA-05`, `FR-UC05-05` |
| `ETA-REQ-04` | Điểm đến được lấy từ tọa độ giao hàng của chính vận đơn; không thay bằng tọa độ do người dùng không có quyền khai báo. | `FR-ETA-01` |
| `ETA-REQ-05` | Khoảng cách còn lại phải được ước lượng bằng phương pháp không gian/định tuyến có căn cứ, hữu hạn và không âm; hệ số hiệu chỉnh hoặc dịch vụ định tuyến nếu có phải được phê duyệt và cấu hình rõ. | `FR-ETA-01` |
| `ETA-REQ-06` | Tốc độ ước lượng phải dựa trên GPS hợp lệ khi đủ dữ liệu, hoặc giá trị dự phòng được cấu hình khi phù hợp; không sử dụng tốc độ âm, `NaN`, vô cực hoặc khoảng thời gian đo không hợp lệ. | `FR-ETA-02` |
| `ETA-REQ-07` | Thuật toán không được chia cho 0, tạo thời gian âm hoặc trả `NaN`/`Infinity`; khi không đủ dữ liệu hợp lệ phải báo ETA không khả dụng thay vì bịa mốc thời gian. | `FR-ETA-02`, `FR-ETA-03`, `FR-ETA-05` |
| `ETA-REQ-08` | Từ khoảng cách và vận tốc hợp lệ, tính thời gian còn lại và `estimatedDeliveryAt` tương ứng với thời điểm đánh giá; phép làm tròn phải ổn định, kiểm thử được. | `FR-ETA-03` |
| `ETA-REQ-09` | ETA được cung cấp qua trường `estimatedDeliveryAt` đã có của Shipment/Tracking, theo quyền truy cập hiện hành; không tự tạo API riêng. | `FR-ETA-03`, `FR-UC05-02` |
| `ETA-REQ-10` | Với vận đơn còn hiệu lực, kết quả ETA phải cung cấp đầu vào cho quy tắc `lateRisk` (ETA > hạn cam kết); `isOverdue` được xác định độc lập từ `now` và hạn cam kết. | `FR-ETA-04`, `FR-UC07-03` |
| `ETA-REQ-11` | Khi vận đơn kết thúc hoặc thiếu hạn cam kết, không suy diễn nguy cơ trễ từ thông tin thiếu; không tạo trạng thái `LATE_RISK`. | `FR-ETA-04`, `FR-UC07-04`, `FR-UC07-06` |
| `ETA-REQ-12` | GPS tới muộn, gửi lặp, thay tài xế hoặc đánh giá đồng thời không được làm ETA đã có từ dữ liệu mới hơn bị ghi đè bởi dữ liệu cũ. | `FR-ETA-05`, `FR-UC05-04`, `FR-COM-12` |
| `ETA-REQ-13` | Thông tin khoảng cách/thời gian tuyến OSRM ở frontend chỉ là tham khảo, không tự cập nhật `shipments.estimated_delivery_at`, và lỗi định tuyến không làm mất tracking. | `FR-ETA-03`, `FR-UC05-05` |
| `ETA-REQ-14` | Truy cập ETA kế thừa JWT/RBAC và quyền vận đơn của API hiện tại; không để lộ GPS hoặc tọa độ giao cho người không có quyền. | `FR-UC05-01`, `FR-COM-01` |
| `ETA-REQ-15` | Nếu lưu ETA hoặc `late_risk`, phải sử dụng trường dữ liệu hiện có với cơ chế cập nhật an toàn; trigger, chính sách làm mới và giao diện sang Notifications phải được nhóm xác nhận trước khi triển khai. | `FR-ETA-03`, `FR-ETA-04`, `FR-COM-09` |

## 5. Quy tắc nghiệp vụ và bất biến

1. ETA là dự báo theo quy tắc, không phải lời cam kết và không bắt buộc phải có cho mọi vận đơn.
2. `estimatedDeliveryAt` và `promisedDeliveryAt` là hai mốc khác nhau; chỉ mốc cam kết dùng để đánh giá nguy cơ trễ.
3. `lateRisk` đúng khi và chỉ khi vận đơn chưa kết thúc, có hạn cam kết và ETA hợp lệ **muộn hơn** hạn; bằng hạn không phải nguy cơ trễ. `isOverdue` đúng khi `now > promisedDeliveryAt` với vận đơn chưa kết thúc, bất kể ETA có hay không.
4. GPS thiếu hoặc stale không được thể hiện thành ETA mới có độ tin cậy như dữ liệu trực tuyến; tốc độ mặc định không biến GPS không có thành dữ liệu vị trí hợp lệ.
5. Tọa độ lấy từ `dropoff_geom` và vị trí chuẩn tắc đã được GPS Processing chấp nhận; cùng một điểm không được tạo kết quả lùi thời gian.
6. Sự thay đổi ETA không tự tạo `SHIPMENT_STATUS_CHANGED`, trạng thái `LATE_RISK`, sự kiện cảnh báo mới hoặc bản ghi lịch sử nghiệp vụ nếu chưa có hợp đồng được duyệt.
7. Backend ETA và thời gian tuyến tham khảo từ OSRM trên frontend là hai kết quả độc lập; không được đồng nhất ngầm.
8. Khi có thay đổi schema, API response, RabbitMQ event, chính sách ghi `late_risk` hoặc đường kích hoạt Notification, phải rà soát với các feature UC05, UC07, UC08 và nhóm phụ trách GPS/Tracking trước khi triển khai.

## 6. Luồng chính và ngoại lệ

**Luồng chính:** (1) Xác định vận đơn và tài xế; (2) kiểm tra trạng thái/điểm giao; (3) lấy điểm GPS mới nhất đã chấp nhận; (4) kiểm tra độ mới; (5) ước lượng khoảng cách và vận tốc hợp lệ; (6) tính thời gian còn lại và mốc dự kiến; (7) đưa kết quả vào giao diện dữ liệu đã thống nhất; (8) UC07 đánh giá nguy cơ trễ nếu có hạn cam kết.

| Tình huống | Kết quả bắt buộc | Tác động tới dữ liệu |
|---|---|---|
| Chưa phân công tài xế hoặc không có GPS | ETA không khả dụng | Không tạo mốc dự kiến giả |
| GPS stale, trùng, đến muộn hoặc sai tài xế | Không sử dụng để cập nhật ETA mới | Không ghi đè kết quả mới hơn |
| Điểm giao / khoảng cách không hợp lệ | Không tính dự báo | Không sinh số âm/không hữu hạn |
| Tốc độ = 0, thiếu hoặc không đủ mẫu lịch sử | Dùng phương án dự phòng hợp lệ đã duyệt hoặc báo không khả dụng | Không chia cho 0 |
| Không có `promisedDeliveryAt` | ETA vẫn có thể tính nếu dữ liệu khác hợp lệ | Không suy diễn `lateRisk` |
| Vận đơn `DELIVERED`/`FAILED_DELIVERY` | Không tính hoặc phát cảnh báo ETA mới | Giữ nguyên trạng thái/lịch sử |
| OSRM lỗi, timeout hoặc không có tuyến | Không khẳng định có thời gian tuyến tham khảo | Không ảnh hưởng tracking/backend ETA |
| Concurrent update, đổi tài xế, GPS reorder | Kết quả từ snapshot cũ không được ghi đè | Bảo toàn bất biến dữ liệu |

## 7. Acceptance Criteria

| Mã | Given | When | Then | Requirements | Test ID |
|---|---|---|---|---|---|
| `ETA-AC-01` | Vận đơn hợp lệ, chưa kết thúc, có tài xế/GPS/điểm giao | Đánh giá ETA | Có dữ liệu đủ điều kiện tính; `currentStatus` không đổi | `ETA-REQ-01`, `02` | `TC-ETA-01` |
| `ETA-AC-02` | GPS thuộc tài xế/vận đơn khác | Đánh giá ETA | Không dùng GPS đó để tính ETA cho vận đơn đang xét | `ETA-REQ-02`, `14` | `ETA-TC-AUTH-01` |
| `ETA-AC-03` | Hai GPS cùng tài xế đến ngược thứ tự thời gian | Đánh giá lần lượt | Dữ liệu cũ không thay thế vị trí mới nhất hoặc làm ETA lùi về kết quả cũ | `ETA-REQ-02`, `12` | `ETA-TC-ORDER-01` |
| `ETA-AC-04` | Thiếu GPS hoặc GPS vượt ngưỡng stale của Tracking | Đánh giá ETA | Không xuất ETA mới được gắn là cập nhật; thể hiện không đủ dữ liệu | `ETA-REQ-03`, `07` | `TC-ETA-02` |
| `ETA-AC-05` | Có tọa độ dropoff hợp lệ trong Shipment | Tính khoảng cách | Khoảng cách tính về đúng điểm giao, không âm và hữu hạn | `ETA-REQ-04`, `05` | `TC-ETA-01` |
| `ETA-AC-06` | Khoảng cách không hợp lệ hoặc dịch vụ định tuyến lỗi | Ước lượng | Không tự bịa tuyến hoặc ETA; fallback chỉ theo quy tắc được phê duyệt | `ETA-REQ-05`, `07` | `ETA-TC-DISTANCE-01` |
| `ETA-AC-07` | Các điểm GPS hợp lệ có vận tốc đo được phù hợp | Tính tốc độ | Kết quả tốc độ ước lượng dương, hữu hạn; không lấy mẫu trùng thời gian | `ETA-REQ-06` | `TC-ETA-01` |
| `ETA-AC-08` | GPS mới nhưng tốc độ 0/thiếu, giá trị dự phòng cấu hình hợp lệ hoặc không có | Tính ETA | Dùng fallback đã duyệt hoặc trả không khả dụng; không chia cho 0 | `ETA-REQ-06`, `07` | `TC-ETA-02` |
| `ETA-AC-09` | Khoảng cách và tốc độ hợp lệ, `now` cố định | Tính ETA | Thời gian còn lại ≥ 0 và `estimatedDeliveryAt = now + duration` trong sai số làm tròn đã chốt | `ETA-REQ-08` | `TC-ETA-01` |
| `ETA-AC-10` | Có ETA hợp lệ và actor được phép xem vận đơn | Đọc Shipment/Tracking | Trả `estimatedDeliveryAt` qua contract hiện có, không cần API ETA mới | `ETA-REQ-09`, `14` | `ETA-TC-READ-01` |
| `ETA-AC-11` | Shipment còn hiệu lực, ETA sau hạn cam kết, `now` trước hạn | Đánh giá trễ | `lateRisk=true`, `isOverdue=false`, không đổi status | `ETA-REQ-10`, `11` | `TC-ETA-03` |
| `ETA-AC-12` | ETA bằng/trước hạn, hoặc không có ETA nhưng đã quá hạn | Đánh giá trễ | `lateRisk` và `isOverdue` theo hai phép so sánh độc lập | `ETA-REQ-10` | `TC-ETA-03` |
| `ETA-AC-13` | Không có hạn cam kết hoặc shipment terminal | Đánh giá trễ | Không phát sinh `lateRisk`/`isOverdue` mới từ tình huống đó; không đổi state | `ETA-REQ-01`, `11` | `TC-ETA-04` |
| `ETA-AC-14` | Frontend có tuyến OSRM với `durationSeconds` | Render tracking | Chỉ hiển thị thời gian tuyến tham khảo; không ghi `estimatedDeliveryAt` vào backend | `ETA-REQ-13` | `ETA-TC-UI-01` |
| `ETA-AC-15` | OSRM lỗi hoặc không có tuyến; snapshot/SSE còn hợp lệ | Render tracking | Bản đồ, trạng thái và vị trí vẫn hiển thị; không trình bày ETA giả | `ETA-REQ-13`, `03` | `ETA-TC-UI-02` |
| `ETA-AC-16` | Actor không có quyền đọc vận đơn hoặc token lỗi | Đọc ETA trong Shipment/Tracking | Bị từ chối theo quyền hiện hành, không lộ GPS/dropoff | `ETA-REQ-14` | `ETA-TC-AUTH-02` |
| `ETA-AC-17` | ETA mới hơn đã được lưu, điểm GPS cũ được xử lý lại hoặc assignment thay đổi | Cập nhật ETA theo cơ chế được duyệt | Không ghi đè ETA mới hơn hoặc áp dụng ETA sai tài xế | `ETA-REQ-12`, `15` | `ETA-TC-PERSIST-01` |
| `ETA-AC-18` | Tác vụ ETA kích hoạt UC07/Notifications | Tích hợp theo hợp đồng đã duyệt | Không tự tạo event/routing key/schema, không thông báo lặp do cùng một kết quả được đánh giá nhiều lần | `ETA-REQ-10`, `11`, `15` | `ETA-TC-INTEGRATION-01` |

Các mã `ETA-TC-*` chỉ các kịch bản bổ sung. `TC-ETA-01`–`TC-ETA-04` thuộc bộ Test Cases toàn hệ thống. Phạm vi kiểm chứng hiện có và các phụ thuộc còn mở được ghi trong phần thiết kế kiểm thử.

## Journey / Tracking integration acceptance

- `ETA-AC-INTEGRATION-01` (FR-UC06-01/05/06): Given committed online and offline GPS, when an authorized actor reads Journey, then points retain their measured time and are ordered by recordedAt/sequenceNumber/eventId, with no page shifting from earlier backfill.
- `ETA-AC-INTEGRATION-02` (FR-ETA-03/05, FR-UC05-02/04): Given the same eligible committed GPS and evaluation time, when Shipment and Tracking are read, then estimatedDeliveryAt uses the same calculator; missing/stale GPS returns null.
- `ETA-AC-INTEGRATION-03` (FR-UC05-03/06/07): Given an open SSE stream, when GPS refreshes overlap or shipment becomes terminal, then older refreshes cannot replace newer snapshots and terminal handling remains effective.

The approved Journey/live ETA integration in design.md supersedes earlier statements restricting GPS to internal reads or Tracking ETA to stored values.
