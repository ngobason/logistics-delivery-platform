# Functional Requirements – Logistics & Delivery Platform

> **Phạm vi:** Production-oriented MVP
> **Tính chất:** Đặc tả yêu cầu mục tiêu, **không phải** báo cáo các chức năng đã hoàn thành.
> **Tài liệu liên quan:** [Workload & NFR](<Workload & NFR.md>) · [System Context](<../architecture/System Context.md>) · [Container Architecture](<../architecture/Container Architecture.md>) · [REST API](../api/openapi.yaml) · [Event Contract](../api/event-contract.md)

## 1. Mục đích và phạm vi

Hệ thống **Logistics & Delivery Platform** quản lý vòng đời vận đơn, tiếp nhận GPS từ tài xế, theo dõi vị trí gần thời gian thực, lưu lịch sử giao hàng và xử lý sự cố/thông báo bất đồng bộ.

- **Bắt buộc:** UC01–UC08.
- **Cơ chế hỗ trợ:** State Machine, Transactional Outbox, Idempotency, Offline Buffering/Batch Sync, Out-of-order Protection, Consumer Recovery, Retry và Dead-Letter Queue (DLQ).
- **Nâng cao:** AI ETA Prediction.

## 2. Nhóm người dùng

| Actor | Vai trò | Quyền/nghiệp vụ chính |
|---|---|---|
| **Customer** | Người tạo hoặc theo dõi vận đơn | Tạo vận đơn, theo dõi, xem lịch sử thuộc phạm vi được phép |
| **Driver** | Nhân viên giao hàng | Xem đơn được phân công, cập nhật trạng thái, gửi GPS, báo giao thất bại |
| **Dispatcher** | Nhân viên điều phối | Tạo/quan sát vận đơn, gán tài xế, theo dõi, xử lý ngoại lệ |
| **Administrator** | Quản trị hệ thống | Quản lý người dùng/quyền, giám sát và truy cập dữ liệu được cấp phép |


## 3. Danh mục Use Case

| Mã | Tên | Actor chính | Kết quả mong đợi |
|---|---|---|---|
| **UC01** | Create Shipment | Customer, Dispatcher | Tạo vận đơn có mã theo dõi duy nhất |
| **UC02** | Assign Shipment to Driver | Dispatcher | Gán tài xế phù hợp cho vận đơn |
| **UC03** | Update Pickup/Delivery Status | Driver | Cập nhật trạng thái hợp lệ và ghi lịch sử |
| **UC04** | Submit Driver Location | Driver/Simulator | Tiếp nhận và xử lý sự kiện GPS |
| **UC05** | Track Shipment Status | Customer, Dispatcher | Theo dõi trạng thái/vị trí gần thời gian thực |
| **UC06** | Delivery History | Customer, Administrator | Xem lịch sử trạng thái và hành trình được phép |
| **UC07** | Failed/Late Delivery | Driver, Dispatcher, System | Ghi nhận giao thất bại và cảnh báo trễ |
| **UC08** | Customer Notifications | System | Xử lý thông báo bất đồng bộ, có khả năng phục hồi |

### UC01 – Create Shipment

- **Mục tiêu:** Tạo một vận đơn mới.
- **Đầu vào:** Điểm lấy hàng và giao hàng (địa chỉ hoặc tọa độ), thông tin người nhận, khối lượng hàng hóa.
- **Luồng chính:**
  1. Customer hoặc Dispatcher cung cấp thông tin vận đơn.
  2. Hệ thống xác thực/phân quyền và kiểm tra dữ liệu hợp lệ.
  3. Tạo `tracking_code` duy nhất, lưu vận đơn vào PostgreSQL với trạng thái `CREATED`.
  4. Trả thông tin vận đơn đã tạo.
- **Ngoại lệ:** Thiếu dữ liệu, dữ liệu không hợp lệ hoặc không có quyền thì từ chối yêu cầu.
- **Tiêu chí nghiệm thu chính:** Mã theo dõi không trùng; vận đơn mới có trạng thái `CREATED`; yêu cầu không hợp lệ không tạo bản ghi vận đơn.

### UC02 – Assign Shipment to Driver

- **Mục tiêu:** Dispatcher phân công vận đơn cho tài xế phù hợp.
- **Đầu vào:** Vận đơn cần phân công và tài xế được chọn.
- **Luồng chính:**
  1. Dispatcher xem vận đơn chờ phân công.
  2. Hệ thống hỗ trợ tìm tài xế đang rảnh gần điểm lấy hàng (Geospatial).
  3. Dispatcher chọn tài xế; hệ thống kiểm tra tính hợp lệ và tính nhất quán khi có cập nhật đồng thời.
  4. Lưu phân công và chuyển vận đơn từ `CREATED` sang `ASSIGNED`.
- **Ngoại lệ:** Không có tài xế phù hợp, tài xế đang bận, vận đơn không còn chờ phân công hoặc xung đột cập nhật.
- **Tiêu chí nghiệm thu chính:** Không gán tài xế không hợp lệ; không gán trùng cùng một tài xế đang bận; vận đơn được phân công hợp lệ chuyển sang `ASSIGNED`.

### UC03 – Update Pickup/Delivery Status

- **Mục tiêu:** Tài xế cập nhật tiến trình giao hàng theo State Machine.
- **Đầu vào:** Mã vận đơn, trạng thái mới, mã định danh yêu cầu cập nhật.
- **Luồng chính:**
  1. Tài xế chọn vận đơn đã được phân công.
  2. Hệ thống kiểm tra quyền, trạng thái hiện tại và chuyển trạng thái hợp lệ.
  3. Lưu trạng thái mới, ghi lịch sử sự kiện; nếu có sự kiện cần phát, ghi Outbox trong cùng giao dịch.
  4. Hệ thống trả trạng thái mới; tác vụ thông báo được xử lý bất đồng bộ.
- **Ngoại lệ:** Sai quyền, chuyển sai thứ tự hoặc yêu cầu trùng không được tạo ra thay đổi nghiệp vụ trùng lặp.
- **Tiêu chí nghiệm thu chính:** Chỉ tài xế được phân công cập nhật; trạng thái không nhảy cóc; lịch sử phản ánh đúng thay đổi; xử lý yêu cầu lặp an toàn.

### UC04 – Submit Driver Location

- **Mục tiêu:** Tiếp nhận tọa độ GPS của tài xế và xử lý bất đồng bộ.
- **Đầu vào:** `event_id`, `driver_id`, `session_id`, `sequence_number`, `latitude`, `longitude`, `recorded_at`; có thể mở rộng tốc độ/hướng di chuyển.
- **Luồng chính:**
  1. Driver App hoặc Simulator tạo và gửi sự kiện GPS tới Location Ingestion API.
  2. API kiểm tra nguồn gửi, quyền và dữ liệu GPS.
  3. Sự kiện hợp lệ được đưa vào RabbitMQ theo cơ chế tiếp nhận tin cậy.
  4. Tracking Worker xử lý chống trùng/sai thứ tự, cập nhật vị trí hiện tại và lưu lịch sử theo chính sách lưu trữ.
- **Ngoại lệ:** Tọa độ sai bị từ chối; bản tin trùng hoặc đến muộn không được ghi đè vị trí mới hơn; lỗi Worker phải cho phép xử lý lại an toàn.
- **Yêu cầu phục hồi:** Thiết bị có thể lưu tạm sự kiện khi mất mạng và gửi bù theo lô khi kết nối trở lại.
- **Tiêu chí nghiệm thu chính:** Nhận GPS hợp lệ; chặn/khử trùng; GPS cũ không ghi đè GPS mới; lịch sử được bảo toàn theo quy tắc lưu trữ.

### UC05 – Track Shipment Status

- **Mục tiêu:** Customer/Dispatcher theo dõi trạng thái và vị trí giao hàng gần thời gian thực.
- **Đầu vào:** Mã vận đơn hoặc mã theo dõi hợp lệ.
- **Luồng chính:**
  1. Người dùng mở trang theo dõi và yêu cầu trạng thái hiện tại.
  2. Hệ thống kiểm tra phạm vi truy cập và cung cấp vị trí có thể hiển thị khi vận đơn ở trạng thái phù hợp.
  3. Frontend hiển thị trạng thái và bản đồ; cập nhật qua Server-Sent Events (SSE).
  4. Hiển thị ETA nếu có dữ liệu ước lượng hợp lệ.
- **Ngoại lệ:** Không tiết lộ dữ liệu nhạy cảm của vận đơn không được phép truy cập.
- **Tiêu chí nghiệm thu chính:** Hiển thị đúng trạng thái; người dùng có quyền nhận cập nhật mới; truy cập trái phép không trả dữ liệu nhạy cảm.

### UC06 – Delivery History

- **Mục tiêu:** Truy vấn lịch sử của vận đơn.
- **Đầu vào:** Mã vận đơn.
- **Luồng chính:**
  1. Customer hoặc Administrator yêu cầu xem lịch sử.
  2. Hệ thống kiểm tra quyền và đọc các sự kiện thay đổi trạng thái.
  3. Truy vấn lịch sử GPS (nếu có) và trả các mốc thời gian/hành trình đã lưu.
- **Ngoại lệ:** Từ chối truy cập ngoài phạm vi quyền được cấp.
- **Tiêu chí nghiệm thu chính:** Lịch sử trạng thái đúng thứ tự và không bị sửa tùy tiện; lịch sử GPS có thể tra cứu khi dữ liệu tồn tại; quyền truy cập được thực thi.

### UC07 – Failed/Late Delivery

- **Mục tiêu:** Phát hiện và xử lý giao hàng thất bại hoặc có nguy cơ trễ.
- **Luồng thất bại:**
  1. Driver báo không thể giao hàng và cung cấp lý do.
  2. Hệ thống kiểm tra điều kiện, ghi sự kiện và chuyển sang `FAILED_DELIVERY` khi hợp lệ.
  3. Dispatcher có thể xem thông tin sự cố.
- **Luồng cảnh báo trễ:**
  1. Hệ thống đánh giá nguy cơ trễ so với thời gian giao hàng dự kiến/cam kết.
  2. Khi thỏa điều kiện, ghi nhận cảnh báo `LATE_RISK` và cung cấp thông tin cho Dispatcher.
  3. Phát sinh yêu cầu thông báo phù hợp cho Customer.
- **Ngoại lệ:** Không chuyển vận đơn đã `DELIVERED` thành thất bại qua thao tác thông thường.
- **Giới hạn MVP:** Chưa bao gồm quy trình giao lại nhiều lần hoặc hoàn hàng chi tiết.
- **Tiêu chí nghiệm thu chính:** Ghi nhận được lý do thất bại; không chuyển trạng thái trái quy tắc; `LATE_RISK` là cảnh báo, không phải trạng thái vận đơn; phát hiện trễ tự động cần được kiểm chứng khi triển khai.

### UC08 – Customer Notifications

- **Mục tiêu:** Thông báo các sự kiện quan trọng mà không chặn nghiệp vụ vận đơn.
- **Các tình huống kích hoạt:**
  - Vận đơn được phân công tài xế.
  - Tài xế đã lấy hàng.
  - Vận đơn giao thành công hoặc giao thất bại.
  - Có cảnh báo nguy cơ giao trễ.
  - **Tài xế cách điểm giao dưới 1 km** (yêu cầu bổ sung từ kế hoạch triển khai dự án; cần đặc tả điều kiện chống gửi lặp khi tích hợp GPS).
- **Luồng chính:**
  1. Hệ thống phát sinh sự kiện nghiệp vụ/vị trí phù hợp.
  2. Notification Worker nhận sự kiện qua RabbitMQ và gửi bằng kênh được cấu hình (có thể dùng Mock Provider trong MVP).
  3. Ghi nhận kết quả xử lý và tránh tác động trùng lặp không mong muốn.
  4. Lỗi tạm thời được Retry; vượt giới hạn thì đưa vào DLQ theo chính sách thiết kế.
- **Ngoại lệ:** Provider thông báo lỗi không được làm rollback thao tác vận đơn đã commit.
- **Tiêu chí nghiệm thu chính:** Thông báo đúng sự kiện; xử lý an toàn khi message bị giao lại; có Retry/DLQ đối với lỗi gửi; nghiệp vụ chính vẫn thành công nếu provider thông báo lỗi.

## 4. Business Rules

| Mã | Quy tắc |
|---|---|
| **BR01** | Mỗi vận đơn có `tracking_code` duy nhất. |
| **BR02** | Vận đơn mới có trạng thái `CREATED`. |
| **BR03** | Chỉ tài xế hợp lệ đang rảnh mới được phân công. |
| **BR04** | Một vận đơn đang hoạt động chỉ có một tài xế được phân công tại một thời điểm. |
| **BR05** | Phân công phải kiểm soát cập nhật đồng thời để tránh gán trùng. |
| **BR06** | Chỉ cho phép thay đổi trạng thái theo State Machine. |
| **BR07** | Chỉ tài xế được phân công mới được cập nhật trạng thái giao hàng của mình. |
| **BR08** | Mọi thay đổi trạng thái vận đơn phải được ghi nhận trong lịch sử sự kiện. |
| **BR09** | GPS phải có mã định danh và thời điểm phát sinh hợp lệ. |
| **BR10** | GPS cũ gửi bù không được ghi đè lên vị trí mới nhất. |
| **BR11** | Sự kiện gửi trùng không được tạo thay đổi nghiệp vụ/lịch sử trùng lặp. |
| **BR12** | Chỉ cập nhật vị trí theo dõi trực tiếp của vận đơn khi quan hệ phân công và trạng thái phù hợp. |
| **BR13** | `DELIVERED` là trạng thái hoàn tất của luồng giao hàng thành công. |
| **BR14** | Lỗi gửi thông báo không được làm gián đoạn nghiệp vụ giao hàng chính. |
| **BR15** | Truy vấn công khai bằng mã theo dõi chỉ trả dữ liệu giới hạn; thông tin nhạy cảm phải được bảo vệ. |
| **BR16** | PostgreSQL giữ dữ liệu giao dịch chính; Redis phục vụ dữ liệu nóng và truy vấn nhanh. |

## 5. Shipment State Machine

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> ASSIGNED
    ASSIGNED --> PICKED_UP
    PICKED_UP --> IN_TRANSIT
    IN_TRANSIT --> DELIVERED
    IN_TRANSIT --> FAILED_DELIVERY
    DELIVERED --> [*]
    FAILED_DELIVERY --> [*]
```

**Quy tắc:**

- Không bỏ qua trạng thái bắt buộc hoặc chuyển ngược từ `DELIVERED`.
- `LATE_RISK` là **cảnh báo**, không phải trạng thái thay thế `IN_TRANSIT`.
- Các trạng thái cuối và các điều kiện chuyển trạng thái sẽ được đối chiếu với `status.ts`, `late-delivery.ts` và test hiện có trước khi xác nhận sơ đồ là phản ánh đầy đủ implementation.

## 6. Yêu cầu hỗ trợ xuyên suốt

- **Authentication & Authorization:** Cần xác thực người dùng và thực thi quyền theo vai trò, đồng thời kiểm tra quyền sở hữu/truy cập ở mức vận đơn. Luồng đăng nhập, cấp token và chính sách tạo tài khoản được đặc tả riêng khi nhóm chốt thiết kế; đây không phải UC09 bắt buộc.
- **Transactional Outbox:** Các thay đổi nghiệp vụ cần phát sự kiện sử dụng Outbox để tách việc commit PostgreSQL khỏi việc publish RabbitMQ.
- **Idempotency:** Yêu cầu nghiệp vụ và sự kiện được phát lại phải được xử lý an toàn, không nhân đôi kết quả.
- **Recovery:** Worker chỉ xác nhận message sau khi hoàn tất xử lý bắt buộc; lỗi tạm thời có cơ chế xử lý lại, thông báo lỗi kéo dài áp dụng Retry/DLQ.
- **Privacy:** Dữ liệu GPS và thông tin người nhận không được công khai ngoài phạm vi cho phép.

## 7. Chức năng nâng cao – ETA Prediction

- Mục đích: Ước lượng thời gian giao hàng còn lại.
- Mốc cơ sở: Heuristic dựa trên khoảng cách và tốc độ ước lượng.
- Khi có điều kiện, có thể mở rộng bằng mô hình Machine Learning và so sánh với baseline.
- Nếu mô hình trả lỗi hoặc kết quả bất thường, hệ thống sử dụng heuristic dự phòng.
