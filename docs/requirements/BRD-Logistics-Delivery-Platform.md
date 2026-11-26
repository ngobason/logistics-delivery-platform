# BUSINESS REQUIREMENTS DOCUMENT (BRD)

## 1. Mục đích tài liệu

Tài liệu này xác định **bài toán kinh doanh, mục tiêu, phạm vi, các bên liên quan, quy trình nghiệp vụ và yêu cầu nghiệp vụ cấp cao** của Logistics & Delivery Platform. BRD là cơ sở để đặc tả chức năng chi tiết trong FRD, xác lập các yêu cầu phi chức năng trong NFR và thiết kế kiến trúc hệ thống.

## 2. Bối cảnh và bài toán nghiệp vụ

Trong hoạt động giao nhận chặng cuối (*last-mile delivery*), việc điều phối tài xế, theo dõi vận đơn và phản ứng với các tình huống phát sinh thường gặp những khó khăn sau:

1. **Thiếu khả năng quan sát hành trình:** Khách hàng và điều phối viên khó theo dõi vị trí và tiến trình giao hàng kịp thời.
2. **Dữ liệu vị trí phát sinh liên tục:** Nhiều tài xế cập nhật vị trí đồng thời, có thể xảy ra dồn dữ liệu sau khi khôi phục kết nối.
3. **Ngoại lệ giao hàng:** Giao hàng thất bại, chậm thời hạn hoặc mất kết nối mạng cần được ghi nhận và xử lý nhất quán.
4. **Thông tin phân tán:** Trạng thái, lịch sử vận đơn, lịch sử di chuyển và thông báo cần được liên kết để hỗ trợ tra cứu và điều phối.
5. **Yêu cầu vận hành đáng tin cậy:** Sự cố ở một bộ phận xử lý không được làm mất thông tin nghiệp vụ quan trọng hoặc gây ra thao tác lặp không mong muốn.

## 3. Mục tiêu kinh doanh

| Mã | Mục tiêu | Giá trị mong đợi |
|---|---|---|
| **BO-01** | Quản lý vòng đời vận đơn tập trung | Thông tin tạo đơn, phân công, tiến trình giao hàng và kết quả cuối cùng được quản lý nhất quán. |
| **BO-02** | Nâng cao tính minh bạch khi giao hàng | Người dùng được phép có thể theo dõi trạng thái và vị trí giao hàng gần thời gian thực. |
| **BO-03** | Hỗ trợ điều phối tài xế | Điều phối viên có thông tin vận đơn, trạng thái tài xế và dữ liệu vị trí để phân công phù hợp. |
| **BO-04** | Tăng khả năng xử lý sự cố | Lỗi giao hàng, nguy cơ chậm trễ và gián đoạn kết nối được nhận biết, ghi nhận và xử lý theo quy trình. |
| **BO-05** | Nâng cao khả năng truy vết | Các thay đổi trạng thái và lịch sử hành trình có thể được tra cứu để kiểm tra và giải quyết vấn đề. |
| **BO-06** | Cải thiện trao đổi thông tin | Khách hàng nhận được thông báo về những mốc giao hàng hoặc ngoại lệ quan trọng. |
| **BO-07** | Xây dựng MVP có khả năng vận hành đáng tin cậy | Hệ thống được thiết kế đáp ứng yêu cầu về độ tin cậy, bảo mật, tải và khả năng quan sát trong phạm vi môn học. |

## 4. Các bên liên quan và nhóm người dùng

| Nhóm | Nhu cầu chính | Tương tác nghiệp vụ |
|---|---|---|
| **Customer (Khách hàng)** | Tạo và theo dõi vận đơn; nhận thông tin giao hàng | Tạo vận đơn, xem trạng thái/bản đồ, tra cứu lịch sử, nhận thông báo |
| **Driver / Delivery Staff (Tài xế)** | Nhận nhiệm vụ và cập nhật quá trình thực hiện | Xem vận đơn được phân công, cập nhật trạng thái, gửi vị trí, báo giao thất bại |
| **Dispatcher / Operator (Điều phối viên)** | Điều hành hoạt động giao nhận | Xem vận đơn, phân công tài xế, theo dõi quá trình giao và xử lý ngoại lệ |
| **Administrator (Quản trị viên)** | Bảo đảm hoạt động và kiểm soát truy cập | Quản lý quyền truy cập trong phạm vi được cấp và giám sát hệ thống |
| **Hệ thống dịch vụ thông báo** | Tiếp nhận yêu cầu truyền thông tin tới người nhận | Chuyển thông báo qua kênh được cấu hình, có thể dùng dịch vụ giả lập trong MVP |


## 5. Phạm vi nghiệp vụ

### 5.1. Các chức năng bắt buộc

| Use Case | Tên chức năng | Nhu cầu nghiệp vụ được đáp ứng |
|---|---|---|
| **UC01** | Create Shipment | Khởi tạo vận đơn với thông tin người nhận, điểm lấy/giao hàng và mã theo dõi duy nhất. |
| **UC02** | Assign Shipment to Driver | Điều phối viên lựa chọn và phân công tài xế phù hợp, có hỗ trợ thông tin vị trí. |
| **UC03** | Update Pickup / Delivery Status | Tài xế cập nhật tiến trình lấy và giao hàng theo trình tự nghiệp vụ hợp lệ. |
| **UC04** | Submit Driver Location | Ghi nhận vị trí tài xế, kể cả dữ liệu gửi bù sau khi mất kết nối. |
| **UC05** | Track Shipment Status | Theo dõi trạng thái và vị trí vận đơn gần thời gian thực, trong giới hạn quyền truy cập. |
| **UC06** | Delivery History | Tra cứu các mốc trạng thái và lịch sử hành trình liên quan đến vận đơn. |
| **UC07** | Exception: Failed / Late Delivery | Báo cáo giao thất bại, ghi nhận lý do và cảnh báo chậm giao hàng. |
| **UC08** | Customer Notifications | Thông báo các thay đổi quan trọng của vận đơn và các ngoại lệ phù hợp. |

### 5.2. Yêu cầu nghiệp vụ hỗ trợ

- Xác thực người dùng và kiểm soát quyền truy cập theo vai trò, bao gồm quyền đối với từng vận đơn.
- Bảo toàn tính nhất quán giữa trạng thái hiện tại của vận đơn và lịch sử sự kiện.
- Chống tạo thay đổi nghiệp vụ trùng khi thao tác hoặc thông điệp được gửi lại.
- Hỗ trợ phục hồi khi thiết bị tài xế mất mạng, tiến trình xử lý gián đoạn hoặc kênh thông báo không sẵn sàng.
- Cung cấp khả năng kiểm tra và giải thích các diễn biến quan trọng trong quá trình giao hàng.

## 6. Quy trình nghiệp vụ tổng thể

Quy trình giao nhận được chia thành năm giai đoạn:

1. **Khởi tạo vận đơn:** Khách hàng hoặc điều phối viên nhập thông tin vận đơn; hệ thống tạo mã theo dõi và ghi nhận trạng thái ban đầu.
2. **Phân công tài xế:** Điều phối viên lựa chọn tài xế phù hợp; vận đơn được gắn với tài xế được phân công.
3. **Lấy hàng và vận chuyển:** Tài xế cập nhật trạng thái, gửi thông tin vị trí; khách hàng và điều phối viên theo dõi tiến trình trong phạm vi được phép.
4. **Xử lý ngoại lệ:** Khi không thể giao hàng, tài xế ghi lý do; khi có nguy cơ chậm trễ, hệ thống cung cấp thông tin cảnh báo. Các gián đoạn kỹ thuật phải được xử lý mà không làm sai lệch tiến trình nghiệp vụ.
5. **Kết thúc và tra cứu:** Ghi nhận kết quả giao hàng, lưu lịch sử và hỗ trợ tra cứu những diễn biến liên quan.

```mermaid
flowchart TD
    A["Tạo vận đơn"] --> B["Phân công tài xế"]
    B --> C["Nhận hàng"]
    C --> D["Đang vận chuyển"]
    D --> E{"Kết quả giao hàng"}
    E -->|"Thành công"| F["Giao thành công"]
    E -->|"Không thành công"| G["Giao thất bại và ghi lý do"]
    D -.-> H["Theo dõi vị trí và cảnh báo trễ"]
    F --> I["Lưu và tra cứu lịch sử"]
    G --> I
```

## 7. Yêu cầu nghiệp vụ cấp cao

Các mã `BREQ` được sử dụng riêng cho **Business Requirements** để không nhầm với mã `BR` của **Business Rules** trong FRD.

| Mã | Yêu cầu nghiệp vụ | Liên hệ |
|---|---|---|
| **BREQ-01** | Hệ thống phải cho phép người dùng được cấp quyền khởi tạo và nhận diện duy nhất từng vận đơn. | UC01 |
| **BREQ-02** | Điều phối viên phải có khả năng xem đơn chờ xử lý và phân công tài xế phù hợp. | UC02 |
| **BREQ-03** | Quá trình lấy/giao hàng phải được cập nhật theo trình tự hợp lệ, tránh thay đổi trái quy trình. | UC03 |
| **BREQ-04** | Hệ thống phải tiếp nhận thông tin vị trí phục vụ theo dõi và lưu dấu hành trình vận đơn. | UC04 |
| **BREQ-05** | Gián đoạn kết nối thiết bị không được làm mất dữ liệu vị trí cần đồng bộ theo chính sách của hệ thống. | UC04 |
| **BREQ-06** | Khách hàng và điều phối viên phải theo dõi được tiến trình vận đơn với thông tin mới nhất sẵn có. | UC05 |
| **BREQ-07** | Người dùng có quyền phải truy vấn được lịch sử trạng thái và hành trình liên quan đến vận đơn. | UC06 |
| **BREQ-08** | Tài xế phải có khả năng ghi nhận lý do khi giao hàng không thành công. | UC07 |
| **BREQ-09** | Điều phối viên phải được cung cấp thông tin về vận đơn thất bại hoặc có nguy cơ chậm trễ. | UC07 |
| **BREQ-10** | Khách hàng phải được thông báo về các mốc giao hàng và sự cố được xác định trong chính sách thông báo. | UC08 |
| **BREQ-11** | Việc gửi thông báo thất bại không được làm mất hoặc đảo ngược kết quả nghiệp vụ giao hàng đã được xác nhận. | UC08 |
| **BREQ-12** | Hệ thống phải kiểm soát người thực hiện và phạm vi truy cập đối với thông tin vận đơn, tài xế và khách hàng. | Xuyên suốt |
| **BREQ-13** | Các thao tác hoặc sự kiện gửi lại không được gây ra kết quả nghiệp vụ trùng hoặc mâu thuẫn. | Xuyên suốt |
| **BREQ-14** | Những thay đổi quan trọng của vận đơn phải có lịch sử phục vụ tra cứu và truy vết. | UC01–UC03, UC06–UC08 |


## 8. Các quy tắc nghiệp vụ ở cấp BRD

1. **Quyền thao tác:** Người dùng chỉ thực hiện tác vụ tương ứng với vai trò và phạm vi vận đơn được phép.
2. **Nhận diện duy nhất:** Mỗi vận đơn được nhận diện bằng mã theo dõi duy nhất.
3. **Trình tự giao hàng:** Việc phân công, lấy hàng, vận chuyển và hoàn tất phải tuân theo trình tự hợp lệ.
4. **Một kết quả nghiệp vụ nhất quán:** Yêu cầu bị gửi lặp hoặc xử lý đồng thời không được tạo kết quả mâu thuẫn.
5. **Lịch sử có thể truy vết:** Các thay đổi quan trọng phải được ghi nhận để phục vụ đối chiếu.
6. **Tách biệt sự cố kỹ thuật và nghiệp vụ:** Mất mạng hoặc dịch vụ thông báo gặp lỗi không đồng nghĩa vận đơn giao thất bại.
7. **Cảnh báo khác kết quả giao hàng:** Nguy cơ giao trễ là thông tin cảnh báo; giao thất bại hoặc giao thành công là kết quả nghiệp vụ của vận đơn.
8. **Bảo vệ thông tin:** Dữ liệu cá nhân và vị trí tài xế chỉ được cung cấp theo quyền truy cập đã xác lập.


## 9. Các tình huống nghiệp vụ và sự cố cần đáp ứng

| Tình huống | Kết quả nghiệp vụ mong đợi | Use Case liên quan |
|---|---|---|
| Tài xế mất kết nối di động | Có khả năng lưu tạm và đồng bộ bù vị trí, không tự suy diễn rằng vận đơn giao thất bại. | UC04, UC05 |
| Dữ liệu vị trí hoặc thao tác bị gửi trùng | Không tạo ra trạng thái sai hoặc cập nhật trùng không mong muốn. | UC03, UC04 |
| Điểm GPS cũ đến sau điểm mới | Lịch sử được xử lý phù hợp, vị trí hiện tại không bị ghi đè bằng dữ liệu cũ. | UC04, UC05, UC06 |
| Tiến trình xử lý sự kiện gián đoạn | Dữ liệu đã tiếp nhận theo cam kết phải có khả năng được tiếp tục xử lý khi hệ thống phục hồi. | UC04, UC08 |
| Dịch vụ thông báo không sẵn sàng | Trạng thái giao hàng vẫn được giữ đúng; thông báo được xử lý theo chính sách phục hồi. | UC08 |
| Khách không nhận được hàng | Tài xế ghi nhận lý do, điều phối viên có thông tin để xử lý ngoại lệ. | UC07 |
| Dự kiến hoặc thực tế giao trễ | Hệ thống cung cấp thông tin/cảnh báo phù hợp với thời hạn giao hàng. | UC07, ETA mở rộng |


## 10. Tiêu chí thành công ở cấp nghiệp vụ

| Mã | Tiêu chí | Minh chứng nghiệp vụ dự kiến |
|---|---|---|
| **BAC-01** | Có thể thực hiện luồng tạo đơn → phân công → lấy hàng → giao hàng → tra cứu lịch sử. | Kịch bản nghiệp vụ end-to-end |
| **BAC-02** | Người dùng được cấp quyền theo dõi được tiến trình giao hàng và vị trí hiện tại có thể cung cấp. | Kịch bản live tracking |
| **BAC-03** | Dữ liệu GPS trùng, đến muộn hoặc gửi bù không làm sai lệch trạng thái theo dõi. | Kịch bản dữ liệu ngoại lệ |
| **BAC-04** | Giao hàng thất bại và cảnh báo trễ được thể hiện theo đúng quy tắc nghiệp vụ. | Kịch bản failed/late delivery |
| **BAC-05** | Sự cố xử lý sự kiện hoặc dịch vụ thông báo không làm mất tính đúng đắn của giao dịch vận đơn. | Kịch bản failure/recovery |
| **BAC-06** | Người dùng không được cấp quyền không thể truy cập hoặc sửa dữ liệu vận đơn ngoài phạm vi. | Kịch bản kiểm tra phân quyền |


## 11. Ràng buộc và giả định nghiệp vụ

- Phạm vi là **Production-oriented MVP** của bài toán giao nhận chặng cuối, với tám Use Case bắt buộc.
- Hệ thống phục vụ bốn nhóm người dùng: Customer, Driver, Dispatcher và Administrator.
- Các quy trình quan trọng phải có khả năng trình diễn từ đầu đến cuối và xử lý tình huống lỗi đại diện.
- Dữ liệu GPS có thể đến không liên tục hoặc sai thứ tự do điều kiện mạng và thiết bị; nghiệp vụ theo dõi cần phản ánh tính mới của dữ liệu.
- Kênh thông báo có thể sử dụng nhà cung cấp hoặc dịch vụ giả lập trong phạm vi MVP; không yêu cầu tích hợp thương mại thực tế.
- Các quyết định về công nghệ, cấu trúc hệ thống, giải pháp triển khai và chỉ tiêu NFR được quản lý ở tài liệu tương ứng, không xem là quy tắc nghiệp vụ mới.

## 12. Truy vết sang các tài liệu khác

| Nội dung từ BRD | Tài liệu chi tiết tương ứng |
|---|---|
| Mục tiêu nghiệp vụ và phạm vi UC01–UC08 | `FRD-Logistics-Delivery-Platform.md` và `Use-Case-Diagram.md` |
| Chỉ tiêu chất lượng và khối lượng xử lý | `NFR-Logistics-Delivery-Platform.md` |
| Phân rã thành phần và chiến lược xử lý sự cố | `../architecture/System-Architecture.md` |
| Tương tác xuyên thành phần | `../architecture/Sequence-Diagrams.md` |
| Hợp đồng giao tiếp | `../api/API-Documentation.md`, `../api/openapi.yaml`, `../api/event-contract.md` |
| Mô hình dữ liệu | `../database/Database-Design.md` |
| Kiểm chứng nghiệp vụ | `../testing/Test-Plan.md`, `../testing/Test-Cases.md` |
| Yêu cầu, thiết kế và nhiệm vụ theo chức năng | `../features/<feature>/requirements.md`, `design.md`, `tasks.md` |

## 13. Thuật ngữ

| Thuật ngữ | Ý nghĩa |
|---|---|
| **Shipment / Vận đơn** | Đối tượng nghiệp vụ đại diện cho yêu cầu giao nhận hàng. |
| **Tracking Code** | Mã duy nhất dùng để nhận diện và tra cứu vận đơn theo quyền cho phép. |
| **Dispatcher** | Người điều phối vận đơn và tài xế. |
| **Delivery History** | Lịch sử thay đổi trạng thái và hành trình vận đơn. |
| **Near-real-time Tracking** | Theo dõi thông tin vị trí/trạng thái với độ trễ nhỏ, không đồng nghĩa cập nhật tức thời tuyệt đối. |
| **ETA** | Estimated Time of Arrival – thời gian hoặc thời điểm đến dự kiến. |
| **Late Risk** | Thông tin cảnh báo nguy cơ vượt thời hạn giao, không phải trạng thái kết thúc vận đơn. |
| **MVP** | Minimum Viable Product – sản phẩm tối thiểu có luồng nghiệp vụ có thể sử dụng và kiểm chứng. |

---
