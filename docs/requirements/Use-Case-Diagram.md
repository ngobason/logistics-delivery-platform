# USE CASE DIAGRAM

## 1. Sơ đồ Use Case tổng thể

![Use Case Diagram – Logistics & Delivery Platform](./Use-Case-Diagram.svg)

## 2. Các tác nhân và chức năng

| Tác nhân | Chức năng tương tác |
|---|---|
| **Customer (Khách hàng)** | UC01 – Tạo vận đơn; UC05 – Theo dõi vận đơn; UC06 – Tra cứu lịch sử giao hàng; UC08 – Nhận thông báo. |
| **Driver (Tài xế)** | UC03 – Cập nhật trạng thái lấy/giao hàng; UC04 – Gửi vị trí GPS; UC06 – Tra cứu lịch sử của vận đơn được phân công; UC07 – Ghi nhận giao hàng thất bại. |
| **Dispatcher (Điều phối viên)** | UC01 – Tạo vận đơn cho khách hàng; UC02 – Phân công tài xế; UC05 – Theo dõi vận đơn; UC06 – Tra cứu lịch sử; UC07 – Theo dõi và xử lý thông tin giao thất bại hoặc giao trễ. |
| **Administrator (Quản trị viên)** | UC03 – Cập nhật trạng thái trong phạm vi quyền quản trị; UC06 – Tra cứu lịch sử giao hàng. |

## 3. Danh mục Use Case

| Mã | Use Case | Nội dung |
|---|---|---|
| UC01 | Create Shipment | Khởi tạo vận đơn và mã theo dõi duy nhất. |
| UC02 | Assign Shipment to Driver | Phân công tài xế hợp lệ cho vận đơn. |
| UC03 | Update Pickup / Delivery Status | Cập nhật trạng thái theo vòng đời vận đơn. |
| UC04 | Submit Driver Location | Tiếp nhận vị trí GPS và dữ liệu gửi bù. |
| UC05 | Track Shipment Status | Theo dõi trạng thái và vị trí gần thời gian thực. |
| UC06 | Delivery History | Tra cứu lịch sử trạng thái và hành trình giao hàng. |
| UC07 | Failed / Late Delivery | Ghi nhận giao thất bại và thông tin giao trễ. |
| UC08 | Customer Notifications | Gửi thông báo đến khách hàng theo sự kiện nghiệp vụ. |
