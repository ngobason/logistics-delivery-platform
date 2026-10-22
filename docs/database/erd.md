# Entity Relationship Diagram – Logistics & Delivery Platform

![ER Diagram](./erd.png)

## Các bảng chính

| Bảng | Chức năng |
|---|---|
| `users` | Tài khoản và vai trò của người dùng |
| `drivers` | Hồ sơ và trạng thái sẵn sàng của tài xế |
| `shipments` | Vận đơn, người nhận, điểm giao nhận và trạng thái hiện tại |
| `shipment_events` | Lịch sử sự kiện nghiệp vụ của vận đơn |
| `driver_location_history` | Lịch sử tọa độ GPS của tài xế |
| `outbox_messages` | Sự kiện nghiệp vụ chờ phát qua RabbitMQ |

## Quan hệ dữ liệu

- Một tài khoản `users` có thể có tối đa một hồ sơ `drivers`.
- Một khách hàng có thể tạo nhiều `shipments`.
- Một tài xế có thể được phân công nhiều vận đơn theo thời gian; một vận đơn có thể chưa có tài xế.
- Một vận đơn có nhiều bản ghi `shipment_events` và `outbox_messages`.
- Một tài xế có nhiều bản ghi `driver_location_history`; bản ghi GPS có thể không gắn với vận đơn.

## Quy ước quan trọng

- `driver_location_history` dùng khóa chính ghép `(id, recorded_at)` và phân vùng theo `recorded_at`.
- Chống trùng GPS ở mức bảng lịch sử sử dụng `UNIQUE(gps_event_id, recorded_at)`.
- Tọa độ PostGIS dùng `GEOGRAPHY(POINT,4326)`.
- Ràng buộc và chỉ mục PostgreSQL đặc thù được triển khai trong `database/migrations/001_initial_schema.sql`.
