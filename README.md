
# Logistics & Delivery Platform

Cloud Application Development – Project 2

## Overview

Production-oriented MVP for shipment management,
driver dispatching and near-real-time delivery tracking.

## Architecture

Hybrid Modular Monolith Core + Event-Driven Workers.

## Technology Stack

- Backend: Node.js, TypeScript, Express
- Frontend: React, TypeScript
- Database: PostgreSQL / PostGIS
- Cache & Geospatial: Redis Geo
- Message Broker: RabbitMQ
- Infrastructure: Docker Compose, AWS EC2
- Real-time Tracking: SSE

## Project Structure

- `apps/` – Application source code
- `database/` – Database schema and migrations
- `docs/` – Shared technical documentation
- `infra/` – Infrastructure configuration


**Cấu hình môi trường**

Tạo file `.env` tại thư mục gốc dự án. Nếu repository đã có `.env.example`, sao chép file đó thành `.env` và điều chỉnh các giá trị phù hợp với máy của mình.


### Cấu hình môi trường (.env)

Mỗi thành viên tạo file `.env` tại thư mục gốc dự án và cấu hình các biến sau:

| Biến | Giá trị | Ghi chú |
|---|---|---|
| `POSTGRES_USER` | `logistics_user` | Thống nhất trong nhóm |
| `POSTGRES_DB` | `logistics_db` | Thống nhất trong nhóm |
| `RABBITMQ_USER` | `logistics_user` | Thống nhất trong nhóm |
| `POSTGRES_PASSWORD` | Tự thiết lập | Mật khẩu PostgreSQL |
| `RABBITMQ_PASSWORD` | Tự thiết lập | Mật khẩu RabbitMQ |
| `JWT_SECRET` | Tự thiết lập | Khóa bí mật dùng cho JWT |

**Lưu ý:**
- Giữ nguyên giá trị của 3 biến được thống nhất trong nhóm.
- Mỗi thành viên có thể tự thiết lập mật khẩu và JWT secret riêng.
- Không commit file `.env` lên GitHub.
- Đảm bảo cấu hình giữa Docker và Backend nhất quán.


**Khởi động các dịch vụ hạ tầng**

```bash
docker compose up -d
```

**4. Khởi tạo Database**

Ở lần chạy đầu tiên trên Database mới, thực thi `database/migrations/001_initial_schema.sql` trên PostgreSQL của Docker Compose để tạo các bảng, ràng buộc và index. Migration tạo **cấu trúc**, không tự tạo tài khoản hay dữ liệu thử nghiệm.

> Hiện chưa có quy trình seed dữ liệu mẫu dùng chung. Để kiểm thử các Use Case cần Customer, Dispatcher và Driver, hãy chuẩn bị dữ liệu tương ứng trong Database local.

**Cài dependencies và khởi chạy hai ứng dụng**

Backend (trong `apps/core-api`):

```bash
npm ci
npm run dev
```

Frontend (trong `apps/frontend`):

```bash
npm ci
npm run dev
```

### Địa chỉ kiểm tra

| Thành phần | Địa chỉ |
| --- | --- |
| Frontend | http://localhost:5173 |
| Backend Health | http://localhost:3000/health |
| Database Health | http://localhost:3000/health/db |
| RabbitMQ Management | http://localhost:15672 |


> Frontend hiện dùng JWT thử nghiệm thay vì chức năng đăng nhập. Token phải được ký bằng `JWT_SECRET` của Backend đang chạy và thuộc người dùng có trong Database local.

## GPS và theo dõi thời gian thực (tuần 6–10)

Phần GPS được phát triển trên nhánh `feature/gps-tracking`: GPS Ingestion → RabbitMQ → Worker → PostGIS/Redis Geo → Tracking API/SSE. Giao diện chi tiết vận đơn hiển thị bản đồ tài xế và tự kết nối lại khi gián đoạn.

Xem [hướng dẫn GPS/tracking, container và kiểm thử E2E](docs/gps-deployment.md) để chạy migration 002, worker, dữ liệu demo, simulator, retry/DLQ và kiểm thử trình duyệt. API GPS/tracking được đặc tả trong [Tracking OpenAPI](docs/api/tracking-openapi.yaml).

Tuần 10 bổ sung image dùng chung cho Core API/GPS worker, Compose overlay và kiểm tra JWT/RBAC phục vụ bàn giao triển khai. AWS, HTTPS và CI/CD triển khai cần tích hợp với cấu hình hạ tầng của nhóm.

## API vận đơn

| Method | Endpoint | Chức năng |
| --- | --- | --- |
| POST | `/api/v1/shipments` | Tạo vận đơn (UC01) |
| GET | `/api/v1/shipments` | Xem danh sách vận đơn |
| GET | `/api/v1/shipments/{shipmentId}` | Xem chi tiết vận đơn |
| PATCH | `/api/v1/shipments/{shipmentId}/assignment` | Phân công tài xế (UC02) |
| PATCH | `/api/v1/shipments/{shipmentId}/status` | Cập nhật trạng thái (UC03) |

Chi tiết request, response và lỗi API xem tại `docs/api/openapi.yaml`.
