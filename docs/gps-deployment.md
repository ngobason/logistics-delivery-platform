# GPS tracking và bàn giao triển khai tuần 10

UC04–UC05 tiếp nhận GPS qua RabbitMQ, lưu lịch sử PostGIS, cập nhật Redis Geo và phát snapshot qua SSE. Core API và GPS worker dùng cùng image, chạy ở hai container riêng. Phạm vi tuần 10 của module là container, cấu hình kết nối, kiểm tra JWT/RBAC và hướng dẫn tích hợp. AWS, HTTPS, secrets manager và pipeline triển khai thuộc hạ tầng chung; kiểm tra local/CI không chứng minh đã triển khai AWS hoặc đạt NFR tải.

## Local và demo

Yêu cầu Node.js 24 và Docker. Sao chép `.env.example` thành `.env`, đặt mật khẩu và JWT secret riêng. Từ thư mục gốc:

```powershell
docker compose up -d --wait
# Chỉ trên database mới: chạy 001 trước.
Get-Content database/migrations/001_initial_schema.sql -Raw | docker compose exec -T postgres psql -U logistics_user -d logistics_db -v ON_ERROR_STOP=1
# Chạy 002 một lần sau 001; bỏ qua nếu database đã có schema GPS.
Get-Content database/migrations/002_gps_tracking.sql -Raw | docker compose exec -T postgres psql -U logistics_user -d logistics_db -v ON_ERROR_STOP=1
```

Tại `apps/core-api`: `npm ci`, `npm run dev`; terminal khác chạy `npm run worker:gps`. Tại `apps/frontend`: `npm ci`, `npm run dev`. Frontend tại `http://localhost:5173` dùng JWT thử nghiệm, chưa có đăng nhập sản phẩm.

Tạo fixture mới bằng `npm run demo:seed -- --local` tại `apps/core-api`; lệnh in JWT Customer/Driver/Dispatcher hết hạn sau 2 giờ. Dán JWT Customer/Dispatcher vào UI, chọn **Tải vận đơn → Xem**. Chạy simulator:

```powershell
$env:GPS_DRIVER_TOKEN = '<driverToken>'
npm run simulate:gps -- --shipment <shipmentId> --count 10 --interval 1000 --offline 3 --duplicate --reverse
```

Simulator ghi buffer trước khi gửi, giữ `eventId` khi retry, xóa các điểm đã được API chấp nhận. Không commit token, `.env` hay buffer. `202` xác nhận broker nhận bản tin; worker xử lý bất đồng bộ trước khi bản đồ nhận SSE.

## API và worker trong container

Image multi-stage chứa runtime dependencies và JavaScript đã build, chạy bằng user `node`. `.dockerignore` giới hạn build context, không đưa `.env`, token demo hay test artifacts vào image. Sau khi chuẩn bị migrations:

```powershell
docker compose -f compose.yaml -f compose.gps.yaml up -d --build --wait
docker compose -f compose.yaml -f compose.gps.yaml ps
docker compose -f compose.yaml -f compose.gps.yaml logs --tail=100 core-api gps-worker
```

API bind `127.0.0.1:3000`; đặt `GPS_API_PORT` nếu cổng bị chiếm và chỉnh proxy frontend tương ứng. Kết nối trong container dùng DNS `postgres`, `redis`, `rabbitmq`. Overlay đợi healthcheck dependency trước khi khởi động ứng dụng ([Docker startup order](https://docs.docker.com/compose/how-tos/startup-order/)).

`/health/db` kiểm tra API/PostgreSQL. `GPS_WORKER_HEALTH_PORT=3001` bật probe chỉ tại `127.0.0.1:3001/health` bên trong container: 200 sau đăng ký consumer, 503 khi mất broker hoặc đang dừng. Probe không chứng minh toàn bộ PostGIS/Redis hoạt động; theo dõi thêm lỗi xử lý, retry và DLQ. Worker không public cổng. SIGTERM đóng kết nối broker để bản tin chưa ACK được giao lại; `init: true` hỗ trợ chuyển tiếp signal.

Biến cấu hình:

- `DB_HOST`, `DB_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`: PostgreSQL/PostGIS.
- `RABBITMQ_URL`: URL đầy đủ, ưu tiên cao nhất. Nếu bỏ qua, dùng `RABBITMQ_HOST` (mặc định 127.0.0.1), `RABBITMQ_PORT` (5672), `RABBITMQ_USER`, `RABBITMQ_PASSWORD`; username/password được URL encode.
- `REDIS_URL`: Redis. Dùng `amqps://`/`rediss://` khi hạ tầng yêu cầu TLS.
- `JWT_SECRET`: cùng khóa HS256 của Core API, chỉ cấp ở runtime.
- `PORT`: cổng API (3000); `GPS_WORKER_HEALTH_PORT`: probe nội bộ tùy chọn.

Trên AWS, thay bằng endpoints riêng và inject secrets ở runtime. Chỉ ingress public qua HTTPS; PostgreSQL, Redis, AMQP và RabbitMQ Management nằm trong mạng riêng, giới hạn Security Group theo dịch vụ. Compose overlay phục vụ tích hợp local, chưa thay thế Terraform, IAM hay pipeline deploy của nhóm.

## Reverse proxy SSE

Giữ đường dẫn stream và Authorization header; tắt cache/buffering, idle timeout lớn hơn heartbeat 15 giây. Ví dụ location trong Nginx hiện có, thay upstream theo hạ tầng:

```nginx
location ~ ^/api/v1/shipments/[^/]+/tracking/stream$ {
    proxy_pass http://core-api:3000;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 60s;
}
```

API trả `X-Accel-Buffering: no` và `Cache-Control: private, no-store, no-transform`; proxy cần giữ hành vi này ([Nginx proxy module](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)). Frontend dùng fetch streaming với JWT qua header, không qua query string. Reconnect nhận snapshot mới nhất, không replay toàn bộ lịch sử theo `Last-Event-ID`.

## Quyền truy cập và xử lý sự kiện

Ingestion chỉ cho DRIVER đang hoạt động, `driverId` lấy từ database. GPS gắn vận đơn phải thuộc tài xế được giao, nằm trong thời gian tồn tại của đơn và không quá 60 giây trong tương lai. Mỗi batch 1–100 điểm; thêm `driverId` trong payload bị từ chối.

Tracking cho Customer chủ đơn, Driver được phân công, Dispatcher/Admin. Vai trò lấy từ database, không tin claim `role`. JWT cần UUID `sub`, chữ ký HS256 và còn hiệu lực nếu có `exp`. SSE đóng khi token hết hạn, tối đa 15 phút hoặc đơn kết thúc; đối chiếu lại quyền/tài khoản mỗi 5 giây. Token không có `exp` vẫn tương thích Core API hiện có; nơi cấp token triển khai cần đặt hạn dùng. Nearby chỉ cho Dispatcher/Admin.

Ledger chống trùng toàn cục theo `eventId`. Điểm đến muộn vẫn lưu lịch sử, vị trí hiện tại chỉ tiến theo `(recordedAt, sequenceNumber)`. Worker gom 50 điểm/250 ms, ACK sau commit PostgreSQL và cập nhật Redis. Retry 2/4/8 giây, sau bốn lần thất bại vào `tracking.locations.dead`; sai JSON/schema vào DLQ ngay. Publisher confirm và `mandatory` từ chối bản tin không route được. Nếu publish retry lỗi, giữ bản gốc chưa ACK để broker giao lại. GPS không thay state machine, version, shipment events hay outbox nghiệp vụ.

Classic retry queues dùng TTL/DLX chưa bảo đảm at-least-once trong mọi lỗi broker/queue đích; thống nhất nâng topology cùng DevOps trước khi cam kết RPO. Không tự động xóa/replay DLQ. Chưa đo tải 1.000 GPS/s, p95 latency/freshness hoặc khả năng chịu lỗi broker node.

## Kiểm thử

Chạy tuần tự để không tranh consumer/queue. Test dùng cổng 55433/56379/55672 và database `logistics_gps_test`, không lấy database cá nhân trong `.env`:

```powershell
# Từ thư mục gốc
docker compose -f apps/core-api/test/compose.yaml up -d --wait
# Từ apps/core-api
npm run typecheck
npm run build
npm test
npm run test:integration:gps
npx playwright install chromium
npm run test:e2e:gps
# Sau suite process local, từ thư mục gốc
docker compose -f apps/core-api/test/compose.yaml -f apps/core-api/test/compose.containers.yaml up -d --build --wait
# Từ apps/core-api: cùng browser suite, dùng API/worker production container
$env:GPS_E2E_CONTAINERS = '1'
npm run test:e2e:gps
Remove-Item Env:GPS_E2E_CONTAINERS
# Từ apps/frontend
npm run build
npm run lint
# Từ thư mục gốc, dừng bộ test sau khi xong
docker compose -f apps/core-api/test/compose.yaml -f apps/core-api/test/compose.containers.yaml stop
```

Integration kiểm tra JWT/RBAC, query token bị từ chối, tài khoản bị khóa/thu hồi stream, no-store, dedup/thứ tự, cache fallback, worker restart, retry/DLQ và terminal snapshot. Chromium chạy Core API thật → simulator offline/duplicate/reverse → RabbitMQ → worker → PostGIS/Redis → React SSE map. Chạy lại cùng suite với API/worker container. Kiểm tra desktop, viewport 390/320px, nhãn/màu trạng thái, reconnect, DELIVERED/FAILED_DELIVERY và không lộ vị trí nhiệm vụ sau.

Ảnh/trace trong `apps/core-api/test-results/gps`, không commit. E2E thay tile OpenStreetMap bằng ảnh local; nền bản đồ thực tế cần Internet. Repo chưa có Figma hoặc bộ chuẩn UI riêng; dashboard trên main là chuẩn đối chiếu hiện tại. CI chạy typecheck, unit/integration, E2E process/container và frontend build/lint; chưa deploy AWS.
