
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

Để build và chạy toàn bộ stack bằng Docker (PostgreSQL, RabbitMQ, Redis, Core API
và Frontend):

```bash
docker compose up -d --build
```

Frontend Docker chạy tại `http://localhost:5173` và chuyển tiếp `/api` tới Core
API trong mạng Compose. Core API chạy tại `http://localhost:3000`.

Dừng các container mà không xóa dữ liệu:

```bash
docker compose down
```

Các named volume hiện có (`postgres_data`, `redis_data`, `rabbitmq_data`) được
giữ nguyên. Compose không tự chạy migration hoặc tạo dữ liệu mẫu; thực hiện
các migration `001`–`006` theo thứ tự khi dùng database mới.

**4. Khởi tạo Database**

Ở lần chạy đầu tiên, áp dụng các migration trong `database/migrations/` theo [hướng dẫn triển khai](docs/operations/Deployment-Guide.md). Với stack đã áp dụng đến `005`, chỉ áp dụng `006_customer_notification_inbox.sql` trước khi chạy Core API và Notification Worker mới. Migration tạo inbox rỗng. Các sự kiện mới được xử lý, kể cả sự kiện hợp lệ từ seed demo, có thể tạo thông báo.

> Hiện chưa có quy trình seed dữ liệu mẫu dùng chung. Để kiểm thử các Use Case cần Customer, Dispatcher và Driver, hãy chuẩn bị dữ liệu tương ứng trong Database local.

**Cài dependencies và khởi chạy hai ứng dụng**

Backend (trong `apps/core-api`):

```bash
npm ci
npm run dev
```

Outbox Publisher chạy thành tiến trình riêng (local Windows, sau khi PostgreSQL
và RabbitMQ đang chạy):

```bash
cd apps/core-api
npm run build
npm run outbox
```

Publisher đọc các bản ghi `PENDING` đến hạn theo lô, dùng `FOR UPDATE SKIP LOCKED`,
RabbitMQ Publisher Confirm và retry backoff có giới hạn. Sự kiện giữ nguyên
`eventId` khi phát lại; việc giao nhận được thiết kế theo at-least-once.
Lỗi envelope không hợp lệ được đánh dấu `FAILED`; lỗi channel, connection hoặc
confirm/timeout sẽ rollback batch, ghi retry riêng cho các message đã thử và
buộc Publisher tái kết nối để giữ message chưa xác nhận ở trạng thái có thể phát lại.

Chạy Publisher cùng Docker Compose:

```bash
docker compose up -d --build outbox-publisher
```

Publisher khai báo exchange `logistics.events` (topic, durable) và queue
`logistics.notifications` với binding `shipment.#` để chuẩn bị cho UC08.
Notification Worker chưa thuộc checkpoint này. Kiểm thử unit:

```bash
cd apps/core-api
npm test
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

## 4. API đã triển khai

| Method | Endpoint | Chức năng |
| --- | --- | --- |
| POST | `/api/v1/shipments` | Tạo vận đơn (UC01) |
| GET | `/api/v1/shipments` | Xem danh sách vận đơn |
| GET | `/api/v1/shipments/{shipmentId}` | Xem chi tiết vận đơn |
| PATCH | `/api/v1/shipments/{shipmentId}/assignment` | Phân công tài xế (UC02) |
| PATCH | `/api/v1/shipments/{shipmentId}/status` | Cập nhật trạng thái (UC03) |

Chi tiết request, response và lỗi API xem tại `docs/api/openapi.yaml`.
