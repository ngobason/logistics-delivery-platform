# System Context – Logistics & Delivery Platform

> **Loại tài liệu:** System Context (C4 Level 1)
> **Phạm vi:** Production-oriented MVP
> **Lưu ý:** Sơ đồ mô tả **ranh giới và các tương tác thuộc phạm vi thiết kế**, không khẳng định mọi chức năng đã được triển khai hoặc tích hợp.
> **Tài liệu liên quan:** [Functional Requirements](<../requirements/Functional Requirements.md>) · [Workload & NFR](<../requirements/Workload & NFR.md>) · [Container Architecture](<Container Architecture.md>) · [ADR-01 – Hybrid Architecture](<../adr/ADR-01 - Hybrid Architecture.md>)

## 1. Mục đích

Xác định các **nhóm người dùng**, **hệ thống Logistics & Delivery Platform**, **hệ thống bên ngoài** và những tương tác chính giữa chúng.


## 2. System Context Diagram

```mermaid
flowchart LR
    CUSTOMER["Customer"]
    DRIVER["Driver / Delivery Staff"]
    DISPATCHER["Dispatcher / Operator"]
    ADMIN["Administrator"]

    PLATFORM["Logistics & Delivery Platform"]
    PROVIDER["External Notification Provider<br/>(Mock Provider trong MVP)"]

    CUSTOMER <-->|"Tạo, theo dõi vận đơn; xem lịch sử"| PLATFORM
    DRIVER <-->|"Xem nhiệm vụ; cập nhật trạng thái; gửi GPS"| PLATFORM
    DISPATCHER <-->|"Tạo/gán vận đơn; giám sát; xử lý sự cố"| PLATFORM
    ADMIN <-->|"Quản lý người dùng; giám sát hệ thống"| PLATFORM

    PLATFORM -.->|"Yêu cầu gửi thông báo (UC08, dự kiến)"| PROVIDER
    PROVIDER -.->|"Gửi thông báo cho khách (dự kiến)"| CUSTOMER

    classDef system fill:#e9f5ee,stroke:#2b7458,stroke-width:2px,color:#1a3328
    classDef external fill:#fff4e5,stroke:#aa7428,color:#3a2b18
    class PLATFORM system
    class PROVIDER external
```

## 3. Nhóm người dùng và phạm vi tương tác

| Actor | Tương tác với hệ thống | Use Case liên quan |
|---|---|---|
| **Customer** | Tạo vận đơn, theo dõi trạng thái/vị trí, xem lịch sử, nhận thông báo | UC01, UC05, UC06, UC08 |
| **Driver / Delivery Staff** | Xem nhiệm vụ được phân công, cập nhật tiến trình giao hàng, gửi GPS, báo giao thất bại | UC03, UC04, UC07 |
| **Dispatcher / Operator** | Tạo/quan sát vận đơn, phân công tài xế, theo dõi tiến độ, xử lý ngoại lệ | UC01, UC02, UC05, UC07 |
| **Administrator** | Quản lý tài khoản/quyền truy cập, giám sát hoạt động và xem dữ liệu trong phạm vi quản trị | Chức năng hỗ trợ và quản trị |


## 4. Hệ thống chính

**Tên:** Logistics & Delivery Platform.

**Trách nhiệm ở mức hệ thống:**

- Quản lý vận đơn và phân công tài xế (UC01–UC03).
- Tiếp nhận sự kiện GPS, cung cấp theo dõi gần thời gian thực và lịch sử hành trình (UC04–UC06).
- Ghi nhận sự cố giao hàng thất bại/nguy cơ trễ và thực hiện thông báo bất đồng bộ (UC07–UC08).
- Bảo vệ dữ liệu theo vai trò và hỗ trợ các cơ chế xử lý sự kiện tin cậy.

## 5. Hệ thống bên ngoài

### External Notification Provider

- **Vai trò trong thiết kế:** Tiếp nhận yêu cầu từ hệ thống để gửi Email, Webhook hoặc thông báo được cấu hình tới người dùng.
- **Phương án MVP:** Có thể dùng **Mock Provider** để kiểm thử độc lập với dịch vụ gửi thật.
- **Nguyên tắc:** Lỗi gửi thông báo không được làm đảo ngược giao dịch vận đơn đã commit; chi tiết nằm trong [Event Contract](../api/event-contract.md) và thiết kế Notification Worker khi có.

**Dịch vụ bản đồ/geocoding:** Chưa đưa vào sơ đồ vì tài liệu gốc chưa chốt nhà cung cấp và cách tích hợp. Chỉ bổ sung khi có quyết định kỹ thuật cụ thể.

## 6. Ranh giới hệ thống

Các thành phần sau nằm **bên trong** Logistics & Delivery Platform, nên **không được vẽ thành hệ thống bên ngoài** tại C4 Level 1:

- React Frontend, Core Backend và các API xử lý GPS/tracking.
- Outbox Publisher, Tracking Worker và Notification Worker.
- RabbitMQ, PostgreSQL/PostGIS và Redis Geo.

Ranh giới module, container và luồng tương tác nội bộ được mô tả trong [Container Architecture](<Container Architecture.md>) và các ADR liên quan.
