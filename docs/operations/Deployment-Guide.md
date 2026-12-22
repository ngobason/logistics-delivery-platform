# HƯỚNG DẪN TRIỂN KHAI VÀ VẬN HÀNH HỆ THỐNG

## 1. Môi trường và điều kiện triển khai

Logistics & Delivery Platform sử dụng Docker Compose để triển khai các thành phần ứng dụng và dịch vụ phụ thuộc. Môi trường chạy container sử dụng Node.js 22 cho Core API và các worker, Nginx phục vụ Frontend, PostgreSQL 16/PostGIS 3.4, Redis 7.4 và RabbitMQ 4.

Máy triển khai cần có Docker Engine, Docker Compose V2 và quyền chạy Docker. Khi phát triển hoặc kiểm thử ngoài container, sử dụng Node.js 22 và npm. Các lệnh dưới đây được thực hiện tại thư mục gốc của repository; ví dụ sử dụng PowerShell trên Windows.

Hệ thống cung cấp hai cấu hình Compose:

| Tệp cấu hình | Thành phần |
|---|---|
| `compose.yaml` | PostgreSQL, Redis, RabbitMQ, Core API, Outbox Publisher và Frontend |
| `compose.gps.yaml` | Cấu hình mở rộng Core API, bổ sung GPS Worker và health check cho các phụ thuộc |

Cấu hình GPS được sử dụng cùng cấu hình cơ sở và yêu cầu mã nguồn tương ứng với các tiến trình `gps-worker` và API GPS/Tracking.

## 2. Cấu hình môi trường

Tạo tệp `.env` tại thư mục gốc của repository với các biến sau:

```dotenv
POSTGRES_USER=logistics_user
POSTGRES_PASSWORD=replace-with-a-strong-password
POSTGRES_DB=logistics_db
RABBITMQ_USER=logistics_user
RABBITMQ_PASSWORD=replace-with-another-strong-password
JWT_SECRET=replace-with-a-long-random-secret
```

| Biến | Chức năng |
|---|---|
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Tài khoản và tên cơ sở dữ liệu PostgreSQL |
| `RABBITMQ_USER`, `RABBITMQ_PASSWORD` | Tài khoản kết nối RabbitMQ và truy cập Management UI |
| `JWT_SECRET` | Khóa dùng để xác minh chữ ký JWT của Core API |

Mật khẩu và khóa bí mật phải là giá trị riêng của từng môi trường. Không commit `.env`, token đăng nhập hoặc bản sao cơ sở dữ liệu lên repository. Cấu hình ứng dụng trong Docker sử dụng hostname nội bộ `postgres`, `redis` và `rabbitmq`; không thay các tên này bằng `localhost` bên trong container.

### 2.1. Cấu hình Outbox Publisher

Outbox Publisher nhận các biến cấu hình tùy chọn qua Compose:

| Biến | Giá trị mặc định | Ý nghĩa |
|---|---:|---|
| `OUTBOX_BATCH_SIZE` | `10` | Số bản ghi Outbox xử lý mỗi lô |
| `OUTBOX_MAX_RETRIES` | `5` | Giới hạn số lần thử phát lại |
| `OUTBOX_BASE_BACKOFF_MS` | `1000` | Thời gian chờ cơ sở (ms) |
| `OUTBOX_MAX_BACKOFF_MS` | `60000` | Thời gian chờ tối đa (ms) |
| `OUTBOX_POLL_INTERVAL_MS` | `1000` | Chu kỳ đọc Outbox (ms) |
| `OUTBOX_PUBLISH_TIMEOUT_MS` | `10000` | Thời gian chờ Publisher Confirm (ms) |

### 2.2. Cấu hình GPS/Tracking

Khi sử dụng `compose.gps.yaml`, Core API và GPS Worker cùng nhận cấu hình PostgreSQL, RabbitMQ, `JWT_SECRET` và `REDIS_URL=redis://redis:6379`. GPS Worker cung cấp endpoint health nội bộ qua cổng `3001`; cổng này không được publish ra máy host.

Frontend có thể cấu hình dịch vụ chỉ đường bằng `VITE_ROUTING_URL` tại `apps/frontend/.env.example`. Biến có tiền tố `VITE_` được đưa vào bản build Frontend; không sử dụng các biến này để lưu khóa bí mật.

### 2.3. Cấu hình Reverse Geocoding của Core API

Cấu hình dưới đây thuộc môi trường của tiến trình Core API. Các cấu hình Docker Compose hiện tại chưa truyền các biến này vào container Core. Chỉ thêm biến vào tệp `.env` của Compose không bật provider trong container.

| Biến | Ý nghĩa |
|---|---|
| `GEOCODING_PROVIDER` | `disabled` (mặc định) hoặc `nominatim` |
| `GEOCODING_PROVIDER_URL` | Bắt buộc khi enabled. Endpoint HTTPS có path `/reverse`. Từ chối userinfo, query và fragment có sẵn. |
| `GEOCODING_ALLOWED_ORIGINS` | Bắt buộc khi enabled. Danh sách origin HTTPS, phân cách bằng dấu phẩy. Origin của endpoint phải khớp chính xác. |
| `GEOCODING_LANGUAGE` | Mặc định `vi`. Mã ngôn ngữ gửi cho provider. |
| `GEOCODING_USER_AGENT` | Bắt buộc khi enabled. User-Agent do server cấu hình. |

Giữ provider ở chế độ mặc định trong triển khai hiện tại. Sau auth và validation, disabled trả `503 GEOCODE_UNAVAILABLE`. Cấu hình sai trả `500 SERVER_CONFIG_ERROR`. Không có URL provider mặc định hoặc fallback. Kiểm chứng dùng mock fetch. Trước khi bật provider thật cần xác minh điều khoản, approval, privacy, attribution, hạn chế egress tới mạng riêng/metadata và quota toàn ứng dụng khi có nhiều replica. Adapter hiện hỗ trợ `Retry-After` dạng số giây trong miền cho phép. HTTP-date và giá trị ngoài miền dùng fallback, cần xử lý phù hợp trước khi bật provider thật.

## 3. Khởi tạo hạ tầng và cơ sở dữ liệu

### 3.1. Kiểm tra cấu hình Compose

```powershell
docker compose version
docker compose config --quiet
```

Đối với cấu hình GPS mở rộng:

```powershell
docker compose -f compose.yaml -f compose.gps.yaml config --quiet
```

### 3.2. Khởi động các dịch vụ phụ thuộc

```powershell
docker compose up -d postgres redis rabbitmq
docker compose ps
```

Chờ PostgreSQL đạt trạng thái `healthy` trước khi chạy migration. Redis và RabbitMQ có thể được kiểm tra trực tiếp:

```powershell
docker compose exec redis redis-cli ping
docker compose exec rabbitmq rabbitmq-diagnostics -q ping
```

Kết quả Redis hợp lệ là `PONG`; lệnh kiểm tra RabbitMQ phải kết thúc thành công.

### 3.3. Áp dụng migration PostgreSQL

Trên cơ sở dữ liệu mới, khởi động riêng PostgreSQL rồi áp dụng migration `001`–`006` theo thứ tự trước khi khởi động ứng dụng. Các lệnh dưới đây dùng tài khoản và tên database từ tệp `.env` mẫu ở mục 2.

```powershell
docker compose up -d --wait postgres
if ($LASTEXITCODE -ne 0) { throw "PostgreSQL chưa sẵn sàng" }
foreach ($migration in @(
    "001_initial_schema.sql", "002_gps_tracking.sql", "003_notification_delivery.sql",
    "004_notification_handoff.sql", "005_notification_triggers.sql", "006_customer_notification_inbox.sql"
)) {
    docker compose cp ".\database\migrations\$migration" "postgres:/tmp/$migration"
    if ($LASTEXITCODE -ne 0) { throw "Không thể sao chép $migration" }
    docker compose exec -T postgres psql -X -w -v ON_ERROR_STOP=1 -U logistics_user -d logistics_db -f "/tmp/$migration"
    if ($LASTEXITCODE -ne 0) { throw "Không thể áp dụng $migration" }
}
```

Nếu thay đổi `POSTGRES_USER` hoặc `POSTGRES_DB` trong `.env`, thay các đối số `-U`, `-d` tương ứng. Migration `001` tạo PostGIS, các bảng nghiệp vụ, lịch sử GPS và Outbox; migration `002` bổ sung sổ chống trùng GPS và bảng vị trí mới nhất bền vững.

Các migration này tạo cấu trúc dữ liệu và không sinh sẵn tài khoản hoặc vận đơn mẫu. Chỉ áp dụng trên database chưa có schema tương ứng; không chạy lại vô điều kiện trên database đang sử dụng. Compose không tự thực thi migration.

#### Cấp tài khoản và mật khẩu qua CLI

Chạy từ `apps/core-api` trên máy quản trị có quyền ghi vào database đích. CLI dùng cấu hình PostgreSQL của Core API. Kiểm tra lại môi trường đích trước khi chạy và áp dụng các migration cần thiết cho stack. CLI dùng cột `users.password_hash` từ migration `001`.

CLI đọc chính xác nội dung UTF-8 từ stdin, gồm cả khoảng trắng. Dùng nguồn bí mật hoặc tệp bí mật chỉ người vận hành đọc được, không BOM, không có ký tự xuống dòng do công cụ tự thêm. Mật khẩu phải dài từ 12 đến 128 ký tự. Tránh đưa mật khẩu vào tham số, biến môi trường, câu lệnh shell hoặc Git.

Ví dụ trên Linux với tệp bí mật đã được cấp quyền đọc riêng cho người vận hành:

```bash
npm run --silent account:provision -- create --email driver@example.invalid --full-name "Demo Driver" --role DRIVER < /run/secrets/account-password
npm run --silent account:provision -- set-password --email customer@example.invalid < /run/secrets/account-password
npm run --silent account:provision -- replace-password --email customer@example.invalid < /run/secrets/replacement-password
```

Ví dụ trên Windows PowerShell. Dùng `cmd.exe` để chuyển hướng nguyên byte từ tệp có ACL giới hạn:

```powershell
cmd.exe --% /d /c npm.cmd run --silent account:provision -- create --email driver@example.invalid --full-name "Demo Driver" --role DRIVER < "C:\Secure\account-password"
cmd.exe --% /d /c npm.cmd run --silent account:provision -- set-password --email customer@example.invalid < "C:\Secure\account-password"
cmd.exe --% /d /c npm.cmd run --silent account:provision -- replace-password --email customer@example.invalid < "C:\Secure\replacement-password"
```

`create` hỗ trợ `CUSTOMER`, `DRIVER`, `DISPATCHER`, `ADMIN`. Tài khoản tài xế mới được tạo cùng hồ sơ `OFFLINE` trong một giao dịch. `set-password` dành cho tài khoản chưa có mật khẩu và `replace-password` dành cho tài khoản đã có mật khẩu. Cả hai giữ nguyên danh tính và trạng thái hoạt động. Nếu email có khoảng trắng bao quanh trong dữ liệu cũ hoặc nhiều tài khoản trùng sau khi chuẩn hóa, rà soát dữ liệu trước khi cấp thông tin đăng nhập. Chạy CLI từ bản mã nguồn của Core API có cài công cụ phát triển. Runtime image chỉ chứa ứng dụng đã build.

Kiểm tra các bảng sau khi áp dụng:

```powershell
docker compose exec postgres psql -U logistics_user -d logistics_db -c "\dt"
docker compose exec postgres psql -U logistics_user -d logistics_db -c "SELECT PostGIS_Version();"
```

## 4. Khởi động ứng dụng

### 4.1. Cấu hình cơ sở

```powershell
docker compose up -d --build
docker compose ps
```

Compose khởi động Core API, Outbox Publisher, Frontend và các dịch vụ dữ liệu. Frontend được build thành tài nguyên tĩnh và phục vụ qua Nginx; Nginx chuyển tiếp các yêu cầu `/api/` tới `core-api:3000` và tắt proxy buffering cho luồng cập nhật SSE.

### 4.2. Cấu hình có GPS Worker

Áp dụng migration `001` đến `006` cho stack demo đầy đủ. Với database đã có migration, chỉ chạy các file còn thiếu theo thứ tự bằng lệnh ở mục 3.

GPS Worker kiểm tra index của migration `005` trước khi nhận GPS. Để demo inbox và Mock Provider, dùng thêm `-f compose.notification.yaml` cùng cấu hình Notification, hai HMAC key và RabbitMQ vhost `/`. Dùng Outbox Publisher và Notification Worker cùng phiên bản rồi gửi điểm GPS. Với browser E2E dùng container worker, chạy `npx tsx test/helpers/prepare-gps-schema.ts` từ `apps/core-api` sau khi PostgreSQL fixture sẵn sàng và trước khi khởi động container worker.

Với Cloud đã ở `005`, làm theo quy trình nâng cấp và kiểm tra schema ở mục 10.6.

Phiên trình duyệt yêu cầu frontend và đường dẫn `/api/` cùng origin. Local demo qua `http://127.0.0.1:5173` hoặc `http://localhost:5173` dùng chế độ loopback. Với Azure HTTPS managed, ingress chuyển Host công khai chuẩn đến Core để kiểm tra Origin. Với deployment cần override, thêm `-f compose.browser-session.yaml` vào cấu hình Compose và đặt `BROWSER_SESSION_ORIGIN` bằng origin HTTPS của frontend, không có dấu gạch chéo cuối. Override là thay đổi cấu hình runtime và cần quy trình riêng ngoài cutover chỉ đổi image. Cùng một phiên dùng chung Redis và JWT secret trên các instance Core. Khi kiểm tra staging, đăng nhập, tải lại trang chi tiết, kiểm tra cookie Secure/HttpOnly/SameSite và thử logout rồi tải lại.

Migration `006` tạo inbox rỗng và không nạp lại sự kiện đã xử lý. Các sự kiện hợp lệ mới được Worker xử lý, kể cả sự kiện từ seed demo, có thể tạo thông báo. Khi kiểm thử demo, ghi lại số chưa đọc ban đầu và kiểm tra phần tăng sau các mốc mới, hoặc dùng thao tác đánh dấu tất cả đã đọc từ chuông Customer trước khi kích hoạt mốc kiểm thử.

```powershell
docker compose -f compose.yaml -f compose.gps.yaml up -d --build --wait
docker compose -f compose.yaml -f compose.gps.yaml ps
```

Cấu hình mở rộng sử dụng chung image Core API cho `core-api` và `gps-worker`. GPS Worker chạy `node dist/gps-worker.js`, tiếp nhận sự kiện GPS từ RabbitMQ, ghi dữ liệu vào PostgreSQL/PostGIS và cập nhật vị trí vào Redis.

Không chạy hai bộ Compose cùng tên dự án như hai môi trường độc lập trên một máy. Nếu đã khởi động cấu hình cơ sở, lệnh kết hợp ở trên sẽ cập nhật các service của cùng dự án Compose.

### 4.3. Cổng dịch vụ

| Thành phần | Địa chỉ từ máy chạy Docker | Ghi chú |
|---|---|---|
| Frontend | `http://localhost:5173` | Nginx phục vụ ứng dụng React |
| Core API | `http://localhost:3000` | REST API |
| API Health | `http://localhost:3000/health` | Kiểm tra tiến trình HTTP |
| PostgreSQL Health | `http://localhost:3000/health/db` | Kiểm tra kết nối database |
| RabbitMQ Management | `http://localhost:15672` | Đăng nhập bằng tài khoản RabbitMQ |
| PostgreSQL | `127.0.0.1:5433` | Cổng truy cập từ host |
| Redis | `127.0.0.1:6379` | Cổng truy cập từ host |
| RabbitMQ AMQP | `127.0.0.1:5672` | Cổng broker từ host |

Các cổng được publish trên `127.0.0.1` theo cấu hình hiện có, vì vậy không thể truy cập trực tiếp từ máy khác qua IP mạng LAN hoặc IP công khai.

## 5. Kiểm tra sau triển khai

### 5.1. Health checks

```powershell
curl.exe -i http://localhost:3000/health
curl.exe -i http://localhost:3000/health/db
curl.exe -i http://localhost:5173/health
```

Core API trả `200` khi tiến trình HTTP hoạt động; `/health/db` trả `200` khi kết nối PostgreSQL thành công và `503` khi database không khả dụng. Endpoint `/health` của Frontend được cung cấp bởi Nginx.

Với cấu hình GPS, có thể xem health trạng thái container `gps-worker` bằng:

```powershell
docker compose -f compose.yaml -f compose.gps.yaml ps gps-worker
```

Health check nội bộ của worker trả `200` khi tiến trình sẵn sàng tiêu thụ sự kiện và `503` khi chưa sẵn sàng.

### 5.2. Kiểm tra luồng sự kiện

Outbox Publisher đọc `outbox_messages` trong PostgreSQL và phát lên exchange `logistics.events` của RabbitMQ. Queue `logistics.notifications` được bind với routing key `shipment.#`.

```powershell
docker compose exec postgres psql -U logistics_user -d logistics_db -c "SELECT status, COUNT(*) FROM outbox_messages GROUP BY status ORDER BY status;"
docker compose logs --tail=100 outbox-publisher
```

Theo dõi queue tại RabbitMQ Management UI. Một bản ghi Outbox chỉ được đánh dấu `PUBLISHED` sau khi Publisher nhận xác nhận phát sự kiện. Việc message đã vào queue không đồng nghĩa consumer nghiệp vụ đã xử lý xong.

Đối với GPS, worker tiêu thụ queue `tracking.locations` và sử dụng hàng đợi retry/DLQ theo cấu hình broker. Trạng thái GPS hiện tại được cập nhật vào Redis; các điểm lịch sử được ghi vào PostgreSQL/PostGIS. Core API sử dụng Redis Pub/Sub để chuyển cập nhật tới các kết nối SSE.

## 6. Kiểm thử ứng dụng

### 6.1. Core API và Frontend

Chạy từ thư mục gốc dự án:

```powershell
Push-Location apps/core-api
npm ci
npm run build
npm test
Pop-Location

Push-Location apps/frontend
npm ci
npm run lint
npm run build
Pop-Location
```

### 6.2. Integration tests cho GPS

Bộ kiểm thử GPS sử dụng hạ tầng biệt lập tại `apps/core-api/test/compose.yaml` với các cổng và thông tin đăng nhập dành riêng cho kiểm thử.

```powershell
Push-Location apps/core-api
npm ci
npm run typecheck
npm run build
docker compose -f test/compose.yaml up -d --wait
npm run test:integration:gps
Pop-Location
```

Bộ kiểm thử trình duyệt dùng Playwright/Chromium. Giữ PostgreSQL/Redis/RabbitMQ của stack test hoạt động sau integration tests. Playwright tự khởi động Core API và Vite trong chế độ local, nhưng không tự khởi động các dịch vụ dữ liệu. Trước khi chạy browser E2E, cài dependencies của Frontend và Chromium; lệnh `up` dưới đây cũng cho phép chạy bước E2E riêng khi các bước typecheck/build ở trên đã hoàn tất:

```powershell
Push-Location apps/core-api
npm ci --prefix ../frontend
npx playwright install chromium
docker compose -f test/compose.yaml up -d --wait
npm run test:e2e:gps
Pop-Location
```

Sau khi hoàn tất integration tests và browser E2E (hoặc sau khi thu thập log nếu kiểm thử lỗi), dừng stack test riêng:

```powershell
Push-Location apps/core-api
docker compose -f test/compose.yaml down
Pop-Location
```

Không thêm `-v` vào lệnh cleanup; không dùng cấu hình Compose nghiệp vụ cho bước này.

Không sử dụng cơ sở dữ liệu nghiệp vụ hoặc môi trường Cloud cho những phép thử có thao tác khởi tạo, thay đổi hay xóa dữ liệu.

### 6.3. Core HTTP/DB và lifecycle cô lập

Dùng PostgreSQL/PostGIS test tại `127.0.0.1:55433`, tách khỏi database ứng dụng. Từ `apps/core-api`, dùng cấu hình `test/compose.core.yaml` khi chưa có PostgreSQL của GPS test trên cổng đó. Nếu fixture GPS đã chạy thì dùng lại fixture đã xác minh, không khởi động thêm container tranh cổng. Harness xác minh danh tính server, tạo database disposable riêng và chỉ dọn database do chính harness tạo. Tài xế AVAILABLE được tạo bởi fixture Dispatch.

```powershell
docker compose -f test/compose.core.yaml up -d --wait
npm run typecheck:integration:core
npm run test:integration:core
npm run build
node --import tsx --test --test-concurrency=1 --test-reporter=spec test/geocoding-entrypoint.lifecycle.ts
```

Core Integration không cần Redis, RabbitMQ hoặc provider thật. Lifecycle chạy compiled entry point trong child process, với mock fetch và signal mô phỏng qua IPC trên Windows. Khi cần kiểm tra riêng import probe mà không khởi tạo fixture DB, lọc bằng `--test-name-pattern '^import constructs objects without listeners, signal handlers or connections$'`.

## 7. Vận hành dịch vụ

### 7.1. Xem trạng thái và log

```powershell
docker compose ps
docker compose logs --tail=100 core-api
docker compose logs --tail=100 outbox-publisher
docker compose logs --tail=100 postgres redis rabbitmq
```

Với cấu hình GPS:

```powershell
docker compose -f compose.yaml -f compose.gps.yaml logs --tail=100 gps-worker
```

Để theo dõi log liên tục, sử dụng `docker compose logs -f <service>` và dừng theo dõi bằng `Ctrl+C`.

### 7.2. Khởi động lại service

```powershell
docker compose restart core-api
docker compose restart outbox-publisher
```

```powershell
docker compose -f compose.yaml -f compose.gps.yaml restart gps-worker
```

`restart` khởi động lại container đang tồn tại; thay đổi source code hoặc image cần dùng `docker compose up -d --build` để tạo lại ứng dụng.

### 7.3. Dừng hệ thống

```powershell
docker compose down
```

Với cấu hình GPS:

```powershell
docker compose -f compose.yaml -f compose.gps.yaml down
```

Các named volumes `postgres_data`, `redis_data`, `rabbitmq_data` được giữ khi chạy `down` thông thường. **Không dùng `docker compose down -v` trên môi trường cần bảo toàn dữ liệu**, vì tùy chọn `-v` xóa các volumes gắn với dự án.

Khi entry point Core nhận yêu cầu shutdown, shared guard ngăn cleanup lặp. Core dừng HTTP intake rồi force-close các socket, gồm SSE. Client có thể nhận response hoàn chỉnh hoặc mất kết nối. Mốc 10 giây chỉ báo trạng thái quan sát cleanup Geocoding. Cleanup thật vẫn được theo dõi. Lỗi cleanup được ghi bằng nhãn tài nguyên và đặt exit code lỗi nếu chưa có mã khác 0. Quy trình này chưa được kiểm chứng với signal POSIX thật, Docker signal forwarding hoặc tải GPS/Redis/RabbitMQ đang hoạt động.

## 8. Sao lưu và khôi phục

PostgreSQL là nguồn lưu trữ dữ liệu nghiệp vụ, lịch sử sự kiện và các bảng GPS bền vững. Trước khi nâng cấp hoặc áp dụng migration trên cơ sở dữ liệu có dữ liệu quan trọng, cần sao lưu và thử khả năng phục hồi.

Ví dụ sao lưu PostgreSQL trong môi trường Compose:

```powershell
New-Item -ItemType Directory -Force ..\logistics-backups | Out-Null
docker compose exec postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f /tmp/logistics-db.dump'
$pgContainer = (docker compose ps -q postgres).Trim()
docker cp "${pgContainer}:/tmp/logistics-db.dump" "..\logistics-backups\logistics-db.dump"
```

Bản sao lưu phải được lưu bên ngoài repository, giới hạn quyền truy cập và kiểm tra khả năng đọc trước khi sử dụng. Việc khôi phục bằng `pg_restore` có thể ghi đè dữ liệu; chỉ thực hiện trong cửa sổ bảo trì, sau khi xác định database đích, dừng các tiến trình ghi và có phương án quay lui.

Redis dùng AOF và named volume cho dữ liệu lưu trữ; RabbitMQ cũng dùng named volume. Các volumes này không nằm trong tệp sao lưu `pg_dump`. Đối với môi trường yêu cầu khôi phục đầy đủ, cần chính sách sao lưu, kiểm tra và khôi phục riêng cho các dữ liệu đó.

## 9. Xử lý sự cố thường gặp

| Biểu hiện | Nguyên nhân cần kiểm tra | Hướng xử lý |
|---|---|---|
| Core API không khởi động | `.env`, build lỗi, phụ thuộc hoặc cổng `3000` bị chiếm | Kiểm tra `docker compose config --quiet`, `ps`, `logs core-api` |
| `/health/db` trả `503` | PostgreSQL chưa sẵn sàng, cấu hình đăng nhập hoặc DB sai | Kiểm tra `postgres` health, biến môi trường và kết nối |
| Request API trả `401`/`403` | JWT không hợp lệ, hết hạn, vai trò hoặc quyền sở hữu dữ liệu không phù hợp | Kiểm tra token, `JWT_SECRET`, role và quan hệ vận đơn |
| Không thấy bảng dữ liệu | Chưa áp dụng migration hoặc áp dụng sai database | Kiểm tra `\dt`, áp dụng migration đúng thứ tự |
| Outbox tồn đọng `PENDING` | Publisher không chạy hoặc RabbitMQ không sẵn sàng | Xem log Publisher, kiểm tra RabbitMQ và kết nối |
| GPS API trả `503` | Không thể xác nhận phát message tới RabbitMQ hoặc phụ thuộc GPS không sẵn sàng | Kiểm tra RabbitMQ, log Core API và thử gửi lại cùng `eventId` |
| GPS Worker không `healthy` | Consumer chưa sẵn sàng hoặc mất kết nối RabbitMQ/Redis/PostgreSQL | Xem log `gps-worker`, kiểm tra health các phụ thuộc |
| Bản đồ không cập nhật | GPS chưa đến Worker, lỗi Redis Pub/Sub hoặc mất kết nối SSE | Kiểm tra queue, logs, dữ liệu vị trí và kết nối `/tracking/stream` theo hợp đồng API |
| Frontend không gọi được API | Nginx `/api/` proxy hoặc Core API không sẵn sàng | Kiểm tra `nginx.conf`, `core-api` health và log Frontend |

Khi gửi lại cùng một sự kiện, giữ nguyên `eventId` hoặc `Idempotency-Key` tương ứng để các cơ chế chống xử lý trùng hoạt động đúng. Không tự xóa hàng đợi hoặc dữ liệu Outbox để xử lý sự cố kết nối.

## 10. Triển khai trên máy chủ và bảo mật vận hành

Khi triển khai trên máy chủ ngoài môi trường phát triển, cần thực hiện các biện pháp sau:

1. Sử dụng phiên bản image cố định và lưu vết phiên bản mã nguồn tương ứng với bản phát hành.
2. Đặt Nginx hoặc reverse proxy có HTTPS/TLS ở điểm truy cập công khai; chỉ công bố cổng Web cần thiết.
3. Không mở trực tiếp PostgreSQL, Redis, RabbitMQ AMQP hoặc RabbitMQ Management UI ra Internet.
4. Quản lý mật khẩu, JWT secret và khóa triển khai bằng cơ chế secret phù hợp; không ghi trong repository hoặc image.
5. Giới hạn quyền mạng và hệ điều hành; duy trì backup định kỳ và kiểm tra phục hồi.
6. Theo dõi log, trạng thái container, sức khỏe PostgreSQL, RabbitMQ queue và độ trễ của pipeline GPS.
7. Kiểm tra tương thích database migration trước khi thay image hoặc quay về bản ứng dụng cũ.

Các cổng ứng dụng trong `compose.yaml` hiện được bind vào loopback (`127.0.0.1`). Để truy cập từ bên ngoài máy chủ, phải cấu hình lớp reverse proxy và chính sách mạng thích hợp; không nên đổi trực tiếp các cổng dịch vụ dữ liệu sang public.

### 10.1. Docker Compose trên Azure VM (D2.4)

Dùng project cố định `logistics-delivery-cloud` cho cả hai chế độ trên cùng VM. Project giữ ba named volume `postgres_data`, `redis_data`, `rabbitmq_data` trên OS disk và dùng RabbitMQ node `rabbit@rabbitmq`. Dùng cùng project khi cập nhật hoặc đổi chế độ. Lớp `compose.cloud.yaml` luôn đứng cuối và bỏ các cổng host của PostgreSQL, Redis, RabbitMQ và Core. Frontend chỉ bind `127.0.0.1:5173`, phục vụ `/api/` và SSE qua Nginx hiện có. Truy cập riêng qua SSH tunnel, ví dụ `ssh -N -L 127.0.0.1:5173:127.0.0.1:5173 <vm-user>@<vm-host>`, rồi mở `http://127.0.0.1:5173` trên máy quản trị. Giữ HTTP/HTTPS ingress trên Azure tắt trong bước này.

Chuẩn bị `/etc/logistics-delivery/cloud.env` từ [mẫu cloud](../../.env.cloud.example) với quyền đọc giới hạn cho quản trị viên. Điền `CLOUD_CORE_IMAGE_TAG` bằng mã phiên bản bản phát hành, thông tin đăng nhập PostgreSQL và RabbitMQ, `JWT_SECRET` và hai khóa HMAC Notification ổn định. Dùng `RABBITMQ_VHOST=/` và tài khoản broker có quyền cần thiết trên vhost này. Các giá trị trống bắt buộc sẽ làm Compose báo lỗi. Giữ tệp runtime ngoài repository và build context. Compose truyền các giá trị này qua môi trường container, vì vậy giới hạn quyền truy cập Docker và không in cấu hình đã render vào log.

Chạy từ thư mục gốc repository trên Ubuntu. Chọn `rule` cho tám service hoặc `shadow` cho chín service.

```bash
mode=rule
cloud=(sudo docker compose --env-file /etc/logistics-delivery/cloud.env \
  -p logistics-delivery-cloud -f compose.yaml -f compose.gps.yaml -f compose.notification.yaml)
build_services=(core-api frontend)
if [ "$mode" = shadow ]; then
  cloud+=(-f compose.ai-eta.yaml -f compose.cloud.ai-eta.yaml)
  build_services+=(ai-eta)
fi
cloud+=(-f compose.cloud.yaml)
"${cloud[@]}" config --quiet
```

- **Rule:** Core chỉ dùng Rule ETA. **Shadow:** Lớp cloud riêng cho AI bổ sung chính sách restart/log, cố định `AI_ETA_MODE=shadow` và URL inference nội bộ. Rule ETA vẫn quyết định ETA trả về. Trước khi khởi động shadow, cung cấp `AI_ETA_MODEL_HOST_PATH` tuyệt đối đến artifact `v2-mae/hgb-b-mae` đã xác minh kích thước và SHA-256, cho UID `10001` quyền đọc. Compose mount file chỉ đọc và inference tiếp tục kiểm tra artifact khi khởi động. Xác nhận `/readyz` trong mạng nội bộ.
- **Database mới:** Dùng `"${cloud[@]}" up -d --wait postgres redis rabbitmq` để chuẩn bị hạ tầng. Từ gốc archive đã duyệt, áp dụng đủ migration `001`–`006` theo thứ tự bằng lệnh dưới đây, xác minh schema và AMQP/vhost, rồi chuẩn bị tài khoản và dữ liệu demo tổng hợp theo mục 3. Probe hạ tầng chỉ kiểm tra khả dụng của service. Với database đang sử dụng, làm theo quy trình nâng cấp ở mục 10.6. Compose không thực thi migration hoặc tự cấp tài khoản.
- **Khởi động ứng dụng:** Trong quy trình build tại chỗ, dùng `"${cloud[@]}" build "${build_services[@]}"` rồi `"${cloud[@]}" up -d --no-build --remove-orphans`. Core là build duy nhất của image dùng chung cho API, Outbox, GPS và Notification. `--remove-orphans` dọn container AI nếu chuyển từ shadow về rule trong cùng project. Sau khi VM khởi động lại, chạy lại `up` với đúng cấu hình và image đã chuẩn bị, kiểm tra `ps`, login, GPS/SSE, tiến độ Outbox/Mock Notification và readiness AI nếu dùng shadow.
- **Vận hành:** Notification giữ `NODE_ENV=test`, Mock Provider, 75 giây dừng và `restart: "no"`. Lệnh `up` toàn stack khởi động runner dưới sự kiểm soát của người vận hành sau khi schema và broker sẵn sàng. Kiểm tra lỗi startup trước khi khởi động lại runner. Các service còn lại dùng `unless-stopped`. Log `json-file` giới hạn `10m` mỗi file và tối đa `3` file cho từng container. Core giữ 30 giây dừng có kiểm soát.
- **Dừng trước khi deallocate:** Dừng frontend và Core bằng `"${cloud[@]}" stop frontend core-api`, sau đó chạy `"${cloud[@]}" stop` để dừng các thành phần còn lại với thời gian shutdown đã cấu hình. Kiểm tra service đã dừng trước khi deallocate. Giữ named volumes, sao lưu ngoài VM và kiểm thử khôi phục trước khi nâng cấp.

Reverse geocoding phía Core được cố định ở chế độ tắt. Sau D2.5c.2, Frontend Cloud build với `VITE_EXTERNAL_PROVIDERS=azure` qua `compose.cloud.yaml` hoặc `infra/deploy/release-images.sh`. Tile/attribution/tuyến tham khảo đi qua same-origin Core API; Core mặc định `MAPS_PROVIDER=disabled` cho đến cửa sổ cấu hình Azure được phê duyệt. Dùng địa chỉ và tọa độ nhập thủ công. Hành trình GPS, vị trí, trạng thái và ETA vẫn hiển thị khi provider lỗi hoặc tắt. CSP hiện tại tiếp tục áp dụng. Local Vite và Docker build thông thường mặc định `enabled` (OSM/OSRM/reverse geocoding như trước); build `disabled` vẫn hỗ trợ chế độ không gọi provider. Chế độ frontend là build input; Azure credential chỉ là runtime input cho Core.

#### Azure Maps Gen2 (D2.5c.2)

Trong cửa sổ được operator duyệt, đăng ký resource provider `Microsoft.Maps`, tạo một Azure Maps account Gen2 (SKU G2) ở Global trong subscription Azure for Students. Endpoint data-plane cố định `https://atlas.microsoft.com`, dùng Render `2024-04-01` và Route `2025-01-01`. Xác nhận region/offer, điều khoản attribution/retention và quota trước khi gọi API thật. [Azure Maps REST API](https://learn.microsoft.com/en-us/azure/azure-maps/rest-api-azure-maps) · [Azure Maps Gen2](https://learn.microsoft.com/en-us/azure/azure-maps/how-to-manage-pricing-tier).

Điền vào file root-only `/etc/logistics-delivery/cloud.env` (theo quy trình baseline ở §10.6):

| Variable | Value |
|---|---|
| `MAPS_PROVIDER` | `azure` để bật; mặc định `disabled` |
| `AZURE_MAPS_SUBSCRIPTION_KEY` | Key từ account, giữ ngoài source/build/manifest/log; chỉ inject `core-api` |
| `AZURE_MAPS_TILE_MONTHLY_LIMIT` | 60000 upstream attempts / tháng UTC |
| `AZURE_MAPS_ROUTE_MONTHLY_LIMIT` | 800 upstream attempts / tháng UTC |
| `AZURE_MAPS_TILE_PER_MINUTE` | 120 / actor, burst tối đa 30 |

Attribution 30/minute burst 8 và route 6/minute burst 2 per actor. Redis persistent AOF giữ counters; provider tắt, Redis lỗi hoặc hết quota trả lỗi có kiểm soát. Reservation ngay trước outbound tính cả lỗi có khả năng billable; hủy sau reservation có thể tính thừa một attempt. Không ghi tile, route, key hay tọa độ vào log; không tạo cache dùng chung cho Maps results. Không xóa Redis counters để reset quota. Quay vòng key trong cửa sổ runtime baseline được phê duyệt, không qua build args.

Gen2 miễn phí 5.000 basemap transactions (15 tiles/transaction, 75.000 tiles) và 1.000 routing transactions/tháng; attribution không tính phí. Ước lượng 50 demo × 240 tiles/12 routes + dev 6.000 tiles/120 routes = 18.000 tiles (1.200 transactions), 720 routes, trong free tier nếu quota chưa bị dùng ở nơi khác. Giá retail tham khảo $4.50/1.000 transactions vượt mức miễn phí; kiểm tra offer thực tế. Tổng dự kiến $27.25–31.45/tháng theo baseline 80–100 giờ VM và $2 Blob, chưa tính mức vượt quota/usage khác. [Pricing](https://azure.microsoft.com/en-us/pricing/details/azure-maps/) · [Counting rules](https://learn.microsoft.com/en-us/azure/azure-maps/understanding-azure-maps-transactions).

Azure Maps account provisioning và isolated acceptance đã hoàn tất. Tile, attribution, routing, no-route và Live Tracking qua Core đã được xác minh; disabled fallback cũng đạt. Browser dùng same-origin proxy và không gửi request trực tiếp tới Azure. Kiểm tra thủ công chi tiết header và response body để xác nhận credential safety còn chưa hoàn tất. Final Azure VM deployment vẫn pending và phải tuân theo coordinated four-Core-service baseline transition/rollback bên dưới. Local validation dùng mock upstream và Redis test riêng, không gọi Azure Maps data API.

Bootstrap Ubuntu cho database mới, sau khi PostgreSQL đã healthy. Dừng khởi động ứng dụng nếu lệnh này lỗi.

```bash
(
  set -e
  for migration in database/migrations/{001,002,003,004,005,006}_*.sql; do
    "${cloud[@]}" exec -T postgres sh -ec \
      'exec psql -X -w -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$migration"
  done
)
```

### 10.2. Kết quả nghiệm thu Cloud Runtime (D2.4)

Ngày kiểm thử: 2026-12-21.

- Release revision: `ae7ebdb`.
- Môi trường: Azure East Asia, Standard_B4as_v2.
- Docker Engine 29.10.2, Docker Compose v5.8.1.
- Rule ETA stack: 8/8 service chạy thành công.
- Private frontend truy cập được qua SSH tunnel.
- Runtime secrets được bảo vệ ngoài repository.
- Database migrations 001–005: PASS.

| Hạng mục | Kết quả |
|---|---|
| Infrastructure và application startup | PASS |
| Synthetic role accounts | 4/4 PASS |
| Shipment creation và assignment | PASS |
| Shipment lifecycle đến DELIVERED | PASS |
| GPS ingestion và Journey persistence | 2/2 events |
| Tracking, SSE và Rule ETA | PASS |
| Outbox | 5/5 PUBLISHED, không retry |
| Mock Notification | 3/3 SENT, mỗi milestone một successful attempt |
| Controlled stack stop/start | 8/8 services phục hồi |
| Durable database state | Không thay đổi sau restart |
| RabbitMQ consumer recovery | PASS |
| Retry/DLQ queues | Trống tại thời điểm lấy mẫu |

Smoke run ID: `9f0c93a0-4522-411b-8aeb-98d31cfbad23`.

Smoke shipment ID: `15646d7c-5ad6-47c2-b0cf-b17d020bbc24`.

Demo driver được chuẩn bị bằng SQL có giới hạn phạm vi, sau khi được phê duyệt; đây là test fixture, không phải chức năng thay đổi availability qua API.

Kết quả nghiệm thu chỉ áp dụng cho private Rule ETA runtime và Mock Notification. AI Shadow runtime, HTTPS công khai, live notification provider, backup/restore và NFR dưới tải thực tế chưa được nghiệm thu. Recovery test thực hiện khi stack không có workload đang xử lý.

### 10.3. HTTPS giới hạn trên Azure VM (D2.5)

Thực hiện trong cửa sổ đã được phê duyệt. Giữ SSH `/32`, tunnel và project `logistics-delivery-cloud`. Nginx host kết thúc TLS, chuyển web tới `127.0.0.1:5173` và `/api/` trực tiếp tới Core qua bridge `https-edge`. Không công bố cổng Core. Với Shadow, giữ các lớp AI hiện có và thêm `compose.https.yaml` ngay trước `compose.cloud.yaml`. Ví dụ dưới đây dùng stack Rule.

**Archive phát hành từ Windows.** Hook `infra/nginx/reload-after-renewal.sh` phải giữ LF để Ubuntu thực thi shebang. [Git attributes](../../.gitattributes) áp dụng `text eol=lf` riêng cho hook, kể cả khi `core.autocrlf=true`. Tạo archive từ revision phát hành có chứa attribute này. Trước khi chuyển archive, kiểm tra byte của chính entry trong archive, vì blob Git hoặc working tree dùng LF vẫn có thể bị Git archive chuyển sang CRLF nếu thiếu attribute. Ví dụ với ZIP trên PowerShell, đặt `$release` là revision đã duyệt và `$archivePath` là đường dẫn ZIP mới ngoài repository.

```powershell
git archive --format=zip "--output=$archivePath" $release
if ($LASTEXITCODE -ne 0) { throw 'Release archive failed.' }
@'
import sys
from zipfile import ZipFile

with ZipFile(sys.argv[1]) as archive:
    hook = archive.read("infra/nginx/reload-after-renewal.sh")
if not hook.startswith(b"#!/bin/sh\n") or b"\r" in hook or not hook.endswith(b"\n"):
    sys.exit("Renewal hook in archive must contain LF only.")
print("Renewal hook archive bytes verified.")
'@ | python - $archivePath
if ($LASTEXITCODE -ne 0) { throw 'Release archive has invalid hook bytes.' }
```

**Bridge và làm mới upstream.** Kiểm tra `ip -4 route`, tuyến VNet/VPN và dải Docker network. Chọn subnet RFC1918 không chồng lấn và hai IP khác nhau cho gateway và Core. Điền ba biến bridge trong tệp runtime được bảo vệ. Để `CLOUD_HTTPS_GATEWAY_VERIFIED` trống. Dùng cùng hàm dưới đây cho mọi lần tạo lại Core, kể cả quay lui. Khởi động lại frontend để Nginx phân giải IP mới của Core. `restart frontend` có thể trả về trước khi frontend sẵn sàng. Chờ HTTP 200 từ API health qua frontend nội bộ bằng tối đa 10 lần thử, mỗi lần có timeout 3 giây và nghỉ 1 giây giữa các lần thử (tối đa khoảng 39 giây cho mỗi probe). Dừng quy trình nếu hết thời gian. HTTPS edge trả 404 cho health, vì vậy dùng đúng đường dẫn loopback nội bộ `127.0.0.1:5173/api/v1/health`.

```bash
base=(sudo env LOGIN_TRUSTED_PROXY_IP= docker compose \
  --env-file /etc/logistics-delivery/cloud.env -p logistics-delivery-cloud \
  -f compose.yaml -f compose.gps.yaml -f compose.notification.yaml)
https=("${base[@]}" -f compose.https.yaml -f compose.cloud.yaml)
private=("${base[@]}" -f compose.cloud.yaml)

wait_http_code() {
  local expected="$1" attempt code
  shift
  for attempt in {1..10}; do
    if code=$(curl --noproxy '*' --silent --show-error --connect-timeout 2 --max-time 3 \
      -o /dev/null -w '%{http_code}' "$@") && [ "$code" = "$expected" ]; then
      return 0
    fi
    if [ "$attempt" -lt 10 ]; then sleep 1; fi
  done
  printf 'Readiness probe did not return HTTP %s within the retry window.\n' "$expected" >&2
  return 1
}

refresh_core_path() {
  "$@" config --quiet || return 1
  "$@" up -d --no-deps --no-build --pull never --wait --wait-timeout 60 core-api || return 1
  "$@" restart frontend || return 1
  wait_http_code 200 http://127.0.0.1:5173/api/v1/health
}

refresh_core_path "${https[@]}" || exit 1
```

**Kích hoạt site Nginx.** Cài Nginx, Certbot và dnsutils khi TCP 80/443 trên NSG còn đóng. FQDN dài `logistics-delivery-platform.eastasia.cloudapp.azure.com` cần bucket hash lớn hơn cấu hình mặc định trên VM. Sao lưu `/etc/nginx/nginx.conf` và dùng `sudoedit /etc/nginx/nginx.conf` để đặt directive sau bên trong khối `http { ... }`, trước khi kích hoạt site HTTP đầu tiên. Giá trị 128 đã được xác nhận trên VM. Nếu directive đã tồn tại, sửa giá trị hiện có để tránh khai báo trùng.

```nginx
server_names_hash_bucket_size 128;
```

Cài mỗi bản site mới vào tệp riêng, giữ tệp của site đang hoạt động để quay lui. Hàm sau gỡ symlink mặc định của Ubuntu trước khi chạy `nginx -t`. `systemctl reload nginx` có thể trả về trước khi worker mới phục vụ request. Sau start hoặc reload, chờ phản hồi mong đợi qua socket loopback với đúng hostname, dùng `wait_http_code` đã định nghĩa ở trên. Site challenge-only phải trả 404 cho trang gốc. Site HTTPS phải trả 200 cho frontend, 401 cho API chưa xác thực và 308 cho HTTP redirect. Mỗi probe có cửa sổ thử lại hữu hạn và TLS luôn xác minh hostname/chứng chỉ. Các probe xác nhận readiness của đường phục vụ. Gate renewal ở dưới tiếp tục kiểm chứng thế hệ worker và chứng chỉ thực tế. Nếu kích hoạt hoặc readiness thất bại, khôi phục symlink và trạng thái dịch vụ trước đó. Kiểm tra lại cấu hình và probe phù hợp với site cũ trước khi tiếp tục, khôi phục bản sao `nginx.conf` nếu lỗi nằm ở cấu hình chính.

```bash
fqdn=logistics-delivery-platform.eastasia.cloudapp.azure.com

probe_challenge_site() {
  wait_http_code 404 --resolve "$fqdn:80:127.0.0.1" "http://$fqdn/"
}

probe_https_site() {
  wait_http_code 200 --resolve "$fqdn:443:127.0.0.1" "https://$fqdn/" &&
    wait_http_code 401 --resolve "$fqdn:443:127.0.0.1" "https://$fqdn/api/v1/shipments?limit=1" &&
    wait_http_code 308 --resolve "$fqdn:80:127.0.0.1" "http://$fqdn/"
}

activate_cloud_site() (
  set -u
  local candidate="$1" readiness="$2" site=/etc/nginx/sites-enabled/logistics-cloud.conf
  local packaged=/etc/nginx/sites-enabled/default old_site='' old_default=''
  local was_active=0 reload_attempted=0 start_attempted=0 packaged_target

  sudo test -f "$candidate" || exit 1
  if sudo test -L "$site"; then
    old_site=$(sudo readlink -- "$site") || exit 1
  elif sudo test -e "$site"; then
    printf '%s\n' 'Existing cloud site is not a symlink' >&2
    exit 1
  fi
  if sudo test -L "$packaged"; then
    old_default=$(sudo readlink -- "$packaged") || exit 1
    packaged_target=$(sudo readlink -f -- "$packaged") || exit 1
    if [ "$packaged_target" != /etc/nginx/sites-available/default ]; then
      printf '%s\n' 'Unexpected default site; review it before activation' >&2
      exit 1
    fi
  elif sudo test -e "$packaged"; then
    printf '%s\n' 'Existing default site is not a symlink' >&2
    exit 1
  fi
  if sudo systemctl is-active --quiet nginx; then was_active=1; fi

  restore_link() {
    if [ -n "$2" ]; then sudo ln -sfn -- "$2" "$1"; else sudo rm -f -- "$1"; fi
  }

  restore_on_failure() {
    rc=$?
    trap - EXIT
    if [ "$rc" -ne 0 ]; then
      restored=1
      restore_link "$site" "$old_site" || restored=0
      restore_link "$packaged" "$old_default" || restored=0
      if [ "$restored" = 0 ]; then
        printf '%s\n' 'Nginx rollback failed; verify enabled sites before restarting' >&2
        exit 1
      fi
      if [ "$reload_attempted" = 1 ]; then
        sudo nginx -t && sudo systemctl reload nginx ||
          printf '%s\n' 'Previous site restored on disk; confirm Nginx service state' >&2
      elif [ "$start_attempted" = 1 ]; then
        sudo systemctl stop nginx ||
          printf '%s\n' 'Previous site restored on disk; confirm Nginx is stopped' >&2
      fi
    fi
    exit "$rc"
  }

  trap restore_on_failure EXIT
  if [ -n "$old_default" ]; then sudo unlink -- "$packaged" || exit 1; fi
  sudo ln -sfn -- "$candidate" "$site" || exit 1
  sudo nginx -t || exit 1
  if [ "$was_active" = 1 ]; then
    reload_attempted=1
    sudo systemctl reload nginx || exit 1
  else
    start_attempted=1
    sudo systemctl start nginx || exit 1
  fi
  "$readiness" || exit 1
)

sudo install -d -m 0755 /var/www/logistics-acme/.well-known/acme-challenge || exit 1
sudo install -m 0644 infra/nginx/cloud-http.conf /etc/nginx/sites-available/logistics-cloud.http.conf || exit 1
activate_cloud_site /etc/nginx/sites-available/logistics-cloud.http.conf probe_challenge_site || exit 1
```

**Lập plan ingress trên PowerShell.** Dùng thư mục Terraform của VM đã triển khai, state hiện hữu và tệp tfvars được bảo vệ. Thư mục lưu plan phải tồn tại ngoài repository và có ACL giới hạn. Chọn `AcmeOnly` để mở 80 và đóng 443, `AdminHttps` để mở 443 cho quản trị viên, hoặc `Closed` để đóng cả hai. Tạo và duyệt riêng từng saved plan. Đoạn dưới không áp dụng plan.

```powershell
function New-D25IngressPlan {
    param(
        [Parameter(Mandatory)][ValidateSet('AcmeOnly', 'AdminHttps', 'Closed')][string]$Phase,
        [Parameter(Mandatory)][string]$Tfvars,
        [Parameter(Mandatory)][string]$PlanDirectory,
        [string]$AdminHttpsSshTarget
    )
    $ErrorActionPreference = 'Stop'
    $PSNativeCommandUseErrorActionPreference = $false
    $root = (Resolve-Path -LiteralPath 'infra/terraform').Path
    $state = Join-Path $root 'terraform.tfstate'
    if (-not (Test-Path -LiteralPath $state -PathType Leaf)) { throw 'Existing deployment state is required.' }
    $tfvarsPath = (Resolve-Path -LiteralPath $Tfvars).Path
    $protectedDir = (Resolve-Path -LiteralPath $PlanDirectory).Path
    if (-not (Test-Path -LiteralPath $tfvarsPath -PathType Leaf) -or
        -not (Test-Path -LiteralPath $protectedDir -PathType Container)) {
        throw 'Use an existing protected tfvars file and plan directory.'
    }
    $repo = (Resolve-Path -LiteralPath '.').Path.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $planDir = $protectedDir.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if ($planDir.StartsWith($repo, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The protected plan directory must be outside the repository.'
    }

    if ($Phase -eq 'AdminHttps') {
        if ($AdminHttpsSshTarget -cnotmatch '^(?:[A-Za-z0-9._][A-Za-z0-9._-]*@)?logistics-delivery-platform\.eastasia\.cloudapp\.azure\.com$') {
            throw 'Provide the canonical Azure SSH hostname, optionally prefixed with the VM user.'
        }
        $receipt = @(& ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -n -- $AdminHttpsSshTarget `
            'sudo -n /etc/letsencrypt/renewal-hooks/deploy/logistics-reload-nginx --verify' 2>$null)
        if ($LASTEXITCODE -ne 0 -or $receipt.Count -ne 1 -or $receipt[0] -cne 'D25_RENEWAL_HOOK_VERIFIED') {
            throw 'AdminHttps blocked: fresh deploy-hook validation and reload evidence is required.'
        }
    }

    $stateAddresses = @(& terraform "-chdir=$root" state list 2>$null)
    if ($LASTEXITCODE -ne 0 -or $stateAddresses -cnotcontains 'azurerm_network_security_group.app' -or
        $stateAddresses -cnotcontains 'azurerm_linux_virtual_machine.app') {
        throw 'State does not contain the expected NSG and VM.'
    }

    $http = ($Phase -ne 'Closed').ToString().ToLowerInvariant()
    $https = ($Phase -eq 'AdminHttps').ToString().ToLowerInvariant()
    $planPath = Join-Path $protectedDir ("d25-{0}-{1}.tfplan" -f $Phase, [guid]::NewGuid())
    $planArgs = @(
        "-chdir=$root", 'plan', '-input=false', '-detailed-exitcode', '-no-color',
        "-var-file=$tfvarsPath", "-out=$planPath", "-var=enable_http_ingress=$http",
        "-var=enable_https_ingress=$https", '-var=https_admin_only=true'
    )
    & terraform @planArgs *> "$planPath.log"
    if ($LASTEXITCODE -notin 0, 2) { throw 'Terraform plan failed; inspect the protected log.' }

    $json = @(& terraform "-chdir=$root" show -json $planPath 2>$null)
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the saved plan.' }
    $plan = ($json -join [Environment]::NewLine) | ConvertFrom-Json
    $changes = @($plan.resource_changes | Where-Object { ($_.change.actions -join ',') -ne 'no-op' })
    if ($plan.errored -or $plan.complete -ne $true -or ($changes.Count -gt 0 -and $plan.applyable -ne $true) -or
        $changes.Count -gt 1 -or @($plan.resource_drift | Where-Object { $_ }).Count -gt 0 -or
        ($changes.Count -eq 1 -and ($changes[0].address -cne 'azurerm_network_security_group.app' -or
         ($changes[0].change.actions -join ',') -ne 'update'))) {
        throw 'Only a complete in-place NSG update or no-op is permitted.'
    }
    if ($changes.Count -eq 1) {
        $change = $changes[0].change
        foreach ($property in $change.before.PSObject.Properties) {
            if ($property.Name -eq 'security_rule') { continue }
            $afterValue = $change.after.PSObject.Properties[$property.Name].Value
            if ((ConvertTo-Json -InputObject $property.Value -Depth 20 -Compress) -cne
                (ConvertTo-Json -InputObject $afterValue -Depth 20 -Compress)) {
                throw 'An NSG setting other than security rules changed; review the protected plan.'
            }
        }
        $webRules = @('PublicHttp', 'DenyOtherHttp', 'PublicHttps', 'DenyOtherHttps')
        $beforeOther = @($change.before.security_rule | Where-Object { $_.name -notin $webRules } | Sort-Object name)
        $afterOther = @($change.after.security_rule | Where-Object { $_.name -notin $webRules } | Sort-Object name)
        # AzureRM can represent an unset rule description as null or an empty string.
        foreach ($rule in ($beforeOther + $afterOther)) {
            $description = $rule.PSObject.Properties['description']
            if ($null -ne $description -and $null -eq $description.Value) {
                $description.Value = ''
            }
        }
        if ((ConvertTo-Json -InputObject $beforeOther -Depth 20 -Compress) -cne
            (ConvertTo-Json -InputObject $afterOther -Depth 20 -Compress)) {
            throw 'Existing non-web NSG rules changed; review the protected plan.'
        }
    }
    Write-Host "Saved $Phase plan for separate review: $planPath"
}
```

Chạy `New-D25IngressPlan` với phase và đường dẫn đã xác nhận. Riêng `AdminHttps` cần thêm `-AdminHttpsSshTarget` là đích quản trị VM có host key đã kiểm tra và quyền `sudo -n` cho trình xác minh đã cài. Hàm yêu cầu bằng chứng mới qua phiên SSH này trước khi lập plan. Kết quả đã lưu, hook bị bỏ qua, hoặc dry-run/hook thất bại đều không cho qua. Review plan và log trong thư mục được bảo vệ, gồm source, priority, SSH và các rule deny. Nếu bước kiểm tra báo lỗi, không dùng plan đó. Chỉ sau quyết định riêng mới áp dụng đúng plan đã duyệt. Không in JSON hoặc secrets của plan vào log chia sẻ.

**Đồng bộ state khi AzureRM chuẩn hóa giá trị.** Nếu `New-D25IngressPlan` báo drift, dừng và xem plan/log trong thư mục được bảo vệ. Trong quá trình D2.5 đã sử dụng quy trình lập, duyệt và áp dụng riêng saved plan `-refresh-only` để đồng bộ state khi AzureRM chuẩn hóa biểu diễn giá trị. Ví dụ AzureRM có thể trả description NSG chưa đặt dưới dạng `null` hoặc chuỗi rỗng. So sánh với cấu hình và trạng thái tài nguyên dự kiến, xác nhận từng thay đổi chỉ là chuẩn hóa của provider, gồm cả những thay đổi output nếu có. Nếu phát hiện thay đổi thực tế ngoài dự kiến (source, port, priority, rule, NIC, VM hoặc tài nguyên khác), dừng để điều tra và xử lý theo quyết định riêng.

Dùng đúng subscription, state, provider đã khóa phiên bản và tfvars của deployment. Đặt `$Tfvars` và `$PlanDirectory` như khi gọi `New-D25IngressPlan` (thư mục ngoài repository, ACL hạn chế). Xác định `$CurrentPhase` theo ingress đang triển khai đã xác minh, ví dụ `AdminHttps` khi HTTPS quản trị đang hoạt động. Không có thao tác Terraform đồng thời trong khi sao lưu, duyệt và đồng bộ state. Đoạn dưới chỉ sao lưu state cục bộ và lập plan riêng.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = (Resolve-Path -LiteralPath 'infra/terraform').Path
$tfvarsPath = (Resolve-Path -LiteralPath $Tfvars).Path
$protectedDir = (Resolve-Path -LiteralPath $PlanDirectory).Path
$repo = (Resolve-Path -LiteralPath '.').Path.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
$planDir = $protectedDir.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
if ($planDir.StartsWith($repo, [StringComparison]::OrdinalIgnoreCase) -or
    -not (Test-Path -LiteralPath $protectedDir -PathType Container) -or
    -not (Test-Path -LiteralPath $tfvarsPath -PathType Leaf)) {
    throw 'Use a protected tfvars file and external plan directory.'
}
if ($CurrentPhase -cnotin @('Closed', 'AcmeOnly', 'AdminHttps')) {
    throw 'Confirm the currently deployed ingress phase before refreshing state.'
}
$state = Join-Path $root 'terraform.tfstate'
if (-not (Test-Path -LiteralPath $state -PathType Leaf)) { throw 'Existing deployment state is required.' }
$refreshPlan = Join-Path $protectedDir ("d25-refresh-{0}.tfplan" -f [guid]::NewGuid())
Copy-Item -LiteralPath $state -Destination "$refreshPlan.state-backup"

$http = ($CurrentPhase -ne 'Closed').ToString().ToLowerInvariant()
$https = ($CurrentPhase -eq 'AdminHttps').ToString().ToLowerInvariant()
& terraform "-chdir=$root" plan -refresh-only -input=false -detailed-exitcode -no-color `
    "-var-file=$tfvarsPath" "-var=enable_http_ingress=$http" `
    "-var=enable_https_ingress=$https" "-var=https_admin_only=true" `
    "-out=$refreshPlan" *> "$refreshPlan.log"
$refreshExit = $LASTEXITCODE
if ($refreshExit -notin 0, 2) { throw 'Refresh-only plan failed; inspect the protected log.' }

& terraform "-chdir=$root" show -no-color $refreshPlan *> "$refreshPlan.review.log"
if ($LASTEXITCODE -ne 0) { throw 'Could not read refresh-only plan.' }
$json = @(& terraform "-chdir=$root" show -json $refreshPlan 2>$null)
if ($LASTEXITCODE -ne 0) { throw 'Could not read refresh-only plan JSON.' }
$json | Set-Content -LiteralPath "$refreshPlan.review.json" -Encoding utf8
$refresh = ($json -join [Environment]::NewLine) | ConvertFrom-Json
if ($refresh.errored -or $refresh.complete -ne $true -or
    ($refreshExit -eq 2 -and $refresh.applyable -ne $true) -or
    @($refresh.resource_changes | Where-Object { ($_.change.actions -join ',') -ne 'no-op' }).Count -gt 0) {
    throw 'Refresh-only plan is incomplete or contains infrastructure changes.'
}
```

Duyệt nội dung `resource_drift`, `output_changes` và log ở thư mục được bảo vệ, đối chiếu từng thay đổi như trên. Nếu exit code bằng 0 thì state không cần đồng bộ. Chỉ khi exit code bằng 2 và saved refresh-only plan đã được duyệt riêng là đồng bộ chuẩn hóa state, người vận hành mới áp dụng chính tệp đó. Thao tác này cập nhật state/outputs. Giữ bản sao state và plan trong vùng bảo vệ vì có thể chứa giá trị nhạy cảm.

```powershell
# Chỉ chạy sau phê duyệt riêng saved refresh-only plan.
if ($refreshExit -ne 2) { throw 'No refresh-only state synchronization is required.' }
& terraform "-chdir=$root" apply -input=false $refreshPlan *> "$refreshPlan.apply.log"
if ($LASTEXITCODE -ne 0) { throw 'State synchronization failed; inspect the protected log.' }
```

Sau đồng bộ, bỏ qua mọi ingress plan đã tạo trước đó và chạy lại `New-D25IngressPlan` với phase đích để tạo saved plan mới. Hàm vẫn phải từ chối mọi `resource_drift`, plan không hoàn chỉnh, thay đổi ngoài NSG, thay thế tài nguyên và thay đổi rule ngoài bốn rule web, giữ nguyên ngoại lệ biểu diễn description `null`/chuỗi rỗng trong phép so sánh. Gate renewal mới vẫn bắt buộc cho `AdminHttps`. Nếu drift hoặc thay đổi ngoài phạm vi vẫn còn, dừng. Không dùng `-refresh=false`, `-target`, sửa state thủ công hoặc nới điều kiện guard để vượt qua review.

**Cấp chứng chỉ trước khi mở 443.** Sau khi site HTTP challenge-only đã hoạt động, xác minh DNS A trỏ đúng IPv4 và không có AAAA ngoài cấu hình. Chỉ tiếp tục sau khi plan `AcmeOnly` đã được duyệt và thực hiện. Kiểm tra một tệp ACME mẫu qua HTTP từ ngoài mạng rồi gỡ tệp. Dry-run phải thành công trước khi yêu cầu chứng chỉ production.

```bash
fqdn=logistics-delivery-platform.eastasia.cloudapp.azure.com
dig +short A "$fqdn"
dig +short AAAA "$fqdn"

issue_cloud_certificate() {
  sudo certbot certonly --webroot -w /var/www/logistics-acme --cert-name "$fqdn" -d "$fqdn" \
    --dry-run || return 1
  sudo certbot certonly --webroot -w /var/www/logistics-acme --cert-name "$fqdn" -d "$fqdn"
}

issue_cloud_certificate || exit 1
```

**Render và kích hoạt TLS.** Chuẩn bị log vòng đời của Nginx master trên VM trước khi kích hoạt TLS. Tạo thư mục bằng `sudo install -d -o root -g root -m 0700 /var/log/nginx/logistics-reload`. Sao lưu `/etc/nginx/nginx.conf` và thêm `error_log /var/log/nginx/logistics-reload/master.log notice;` ở cấp main, bên ngoài `http`. Giữ cấu hình error log hiện tại trong `http` để log riêng chỉ theo dõi master. Chạy `sudo nginx -t` trước khi kích hoạt site và khôi phục bản sao nếu kiểm tra lỗi. Site activation bên dưới nạp cấu hình log cùng site TLS. Sắp xếp đổi cấu hình, reload thủ công và xoay log riêng vào thời điểm hook không chạy.

Export riêng các giá trị IP đã kiểm tra, không `source` tệp chứa secrets. Đặt `HTTPS_ADMIN_CIDR` đúng bằng `admin_ssh_cidr` đã được phê duyệt.

```bash
export CLOUD_HTTPS_SUBNET CLOUD_HTTPS_GATEWAY CLOUD_HTTPS_CORE_IP HTTPS_ADMIN_CIDR
rendered=$(mktemp) || exit 1
if python3 - "$rendered" <<'PY'
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
import os
import sys

try:
    subnet = IPv4Network(os.environ["CLOUD_HTTPS_SUBNET"])
    gateway = IPv4Address(os.environ["CLOUD_HTTPS_GATEWAY"])
    core = IPv4Address(os.environ["CLOUD_HTTPS_CORE_IP"])
    admin = IPv4Network(os.environ["HTTPS_ADMIN_CIDR"])
    if (admin.prefixlen != 32 or gateway == core or
            any(ip not in subnet or ip in (subnet.network_address, subnet.broadcast_address)
                for ip in (gateway, core))):
        raise ValueError
except (KeyError, ValueError):
    sys.exit("Invalid bridge IPv4 settings or administrator /32")

site = Path("infra/nginx/cloud-https.conf.template").read_text()
for key, value in (("CLOUD_HTTPS_GATEWAY", gateway), ("CLOUD_HTTPS_CORE_IP", core),
                   ("HTTPS_ADMIN_CIDR", admin)):
    site = site.replace("${" + key + "}", str(value))
Path(sys.argv[1]).write_text(site)
PY
then
  site="/etc/nginx/sites-available/logistics-cloud.https.${rendered##*.}.conf"
  sudo install -m 0644 "$rendered" "$site" || { rm -f -- "$rendered"; exit 1; }
else
  rm -f -- "$rendered"
  exit 1
fi
rm -f -- "$rendered" || exit 1
python3 - <<'PY' || exit 1
from pathlib import Path
hook = Path("infra/nginx/reload-after-renewal.sh").read_bytes()
if not hook.startswith(b"#!/bin/sh\n") or b"\r" in hook or not hook.endswith(b"\n"):
    raise SystemExit("Invalid renewal-hook line endings; use the verified release archive.")
PY
activate_cloud_site "$site" probe_https_site || exit 1
sudo install -m 0755 infra/nginx/reload-after-renewal.sh \
  /etc/letsencrypt/renewal-hooks/deploy/logistics-reload-nginx || exit 1
sudo systemctl enable --now certbot.timer || exit 1
sudo systemctl list-timers --all certbot.timer || exit 1
```

Trình xác minh chạy `certbot renew --dry-run --run-deploy-hooks` với đúng tên chứng chỉ. Mỗi lần chạy tạo thư mục mới dưới `/run` chỉ root truy cập. Sau `nginx -t`, hook ghi nhận PID và thời điểm bắt đầu của master và thế hệ worker hiện tại. Trong cửa sổ 15 giây, hook đối chiếu log mới của chính master với các worker mới đang chạy. Master phải ghi nhận reconfigure và khởi động cả thế hệ worker mới. Worker cũ đang đóng kết nối SSE có thể tiếp tục drain. Master đổi, reload bị từ chối, thiếu bằng chứng hoặc hết thời gian đều chặn gate.

Hook còn mở kết nối TLS mới đến `127.0.0.1:443` với SNI và xác minh hostname, chuỗi tin cậy và chứng chỉ leaf khớp `cert.pem` của lineage. Dry-run dùng chứng chỉ hiện hành. Hook chỉ ghi `nginx-reload-confirmed` và `tls-peer-ok` sau khi cả hai kiểm tra đạt. Receipt phải là file thường chỉ root truy cập và có đúng một chuỗi kết quả cho lần chạy hiện tại. Hàm `AdminHttps` tự chạy gate này. Trước khi mở 443, xác nhận trên Ubuntu bằng `sudo /etc/letsencrypt/renewal-hooks/deploy/logistics-reload-nginx --verify`. Chỉ lập plan khi lần kiểm tra mới trả về `D25_RENEWAL_HOOK_VERIFIED`.

**Kiểm tra khi NSG 443 còn đóng.** Probe từ VM với đúng hostname sau khi `probe_https_site` thành công. Health route chỉ dùng qua đường nội bộ. Frontend `/health` và API health trả 404 tại HTTPS edge theo thiết kế, nên các probe readiness dùng cổng riêng của frontend hoặc Core trong mạng nội bộ. HTTP giữ challenge và redirect cố định cho authority hợp lệ.

```bash
tls_code() {
  curl --noproxy '*' --silent --show-error --max-time 5 \
    --resolve "$fqdn:443:127.0.0.1" -o /dev/null -w '%{http_code}' "$@"
}
[ "$(tls_code "https://$fqdn/")" = 200 ] || exit 1
[ "$(tls_code "https://$fqdn/api/v1/shipments?limit=1")" = 401 ] || exit 1
for path in /health /health/db /api/v1/health; do
  [ "$(tls_code "https://$fqdn$path")" = 404 ] || exit 1
done
[ "$(tls_code -H 'Host:' "https://$fqdn/")" = 400 ] || exit 1
[ "$(tls_code -H "Host: $fqdn:8443" "https://$fqdn/")" = 400 ] || exit 1
[ "$(tls_code --request-target "https://$fqdn/" -H 'Host: other.invalid' "https://$fqdn/")" = 400 ] || exit 1
[ "$(tls_code --request-target "https://$fqdn:8443/" "https://$fqdn/")" = 421 ] || exit 1
redirect=$(curl --noproxy '*' --silent --show-error --max-time 5 --resolve "$fqdn:80:127.0.0.1" \
  -o /dev/null -w '%{http_code} %{redirect_url}' "http://$fqdn/?d25=probe") || exit 1
[ "$redirect" = "308 https://$fqdn/?d25=probe" ] || exit 1

ip -4 route get "$CLOUD_HTTPS_CORE_IP" || exit 1
curl --noproxy '*' --fail --interface "$CLOUD_HTTPS_GATEWAY" \
  "http://$CLOUD_HTTPS_CORE_IP:3000/health" || exit 1
core_id=$("${https[@]}" ps -q core-api) || exit 1
core_pid=$(sudo docker inspect --format '{{.State.Pid}}' "$core_id") || exit 1
sudo nsenter -t "$core_pid" -n ss -Hnt state established '( sport = :3000 )'
```

Chạy `ss` khi SSE tổng hợp qua HTTPS đang mở và xác nhận peer Core đúng gateway. Nếu dùng quan sát SYN thay thế, chỉ lọc cổng 3000 và không ghi payload. Sau khi xác minh peer **và phê duyệt bật tin cậy**, đặt đúng giá trị `CLOUD_HTTPS_GATEWAY_VERIFIED=1` trong tệp runtime rồi chạy `refresh_core_path "${https[@]}" || exit 1`. Mọi giá trị khác đều giữ trust trống. Xác minh header giả mạo không đổi IP bucket bằng số request tổng hợp tối thiểu và đối chiếu counter Redis theo chế độ chỉ đọc. Login và SSE phải giữ hành vi cũ. Browser phải tải được SPA và thực thi CSP đối với tile/routing bên ngoài. Ghi riêng những request provider thực tế đã được kích hoạt và kết quả quan sát. Không in token, header xác thực hoặc snapshot vào log.

**Kiểm thử qua NSG giới hạn.** Chỉ chạy hàm lập plan `AdminHttps` sau khi kiểm tra loopback đạt. Duyệt plan nếu gate renewal thành công. Kiểm tra chứng chỉ và redirect từ IP quản trị, và xác nhận IP ngoài allowlist không truy cập được 443. Giữ 80 cho ACME và lên lịch VM hoạt động trước kỳ gia hạn. Mở HTTPS cho Internet hoặc bỏ ACL Nginx cần quyết định phát hành riêng.

**Quay lui bảo mật.** Chọn `Closed` để bỏ edge hoặc `AcmeOnly` để giữ HTTP-01. Dừng edge ngay để cắt HTTPS/SSE đang mở, vì NSG có trạng thái kết nối. Tắt timer, dừng Certbot đang chạy và gỡ hook reload trước khi đổi site. Sau đó xác minh cấu hình trên đĩa và cổng thực tế trước khi bỏ bridge. Tạo và duyệt riêng plan NSG tương ứng. `Closed` đóng cả hai cổng. `AcmeOnly` chỉ giữ 80. Không dùng plan cũ để quay lui.

```bash
rollback_mode=Closed # hoặc AcmeOnly
enabled=/etc/nginx/sites-enabled
edge_site="$enabled/logistics-cloud.conf"
challenge_site=/etc/nginx/sites-available/logistics-cloud.http.conf
deploy_hook=/etc/letsencrypt/renewal-hooks/deploy/logistics-reload-nginx

verify_no_tls_sockets() {
  local live_tls tls_listener
  live_tls=$(sudo ss -Htn state established '( sport = :443 )') || return 1
  tls_listener=$(sudo ss -Hltn '( sport = :443 )') || return 1
  [ -z "$live_tls" ] && [ -z "$tls_listener" ]
}

verify_edge_disk() {
  local sites effective
  sites=$(sudo find "$enabled" -mindepth 1 -maxdepth 1 -printf '%f\n') || return 1
  sudo test ! -e "$deploy_hook" && sudo test ! -L "$deploy_hook" || return 1
  case "$rollback_mode" in
    Closed) [ -z "$sites" ] || return 1 ;;
    AcmeOnly)
      [ "$sites" = logistics-cloud.conf ] && sudo test -L "$edge_site" &&
        [ "$(sudo readlink -f -- "$edge_site")" = "$challenge_site" ] &&
        sudo cmp -s -- infra/nginx/cloud-http.conf "$challenge_site" || return 1 ;;
    *) return 1 ;;
  esac
  effective=$(sudo nginx -T) || return 1
  printf '%s\n' "$effective" | awk -v mode="$rollback_mode" '
    { sub(/#.*/, ""); config = config " " $0 }
    END {
      while (match(config, /(^|[;{}])[[:space:]]*listen[[:space:]]+[^;]*;/)) {
        directive = substr(config, RSTART, RLENGTH)
        config = substr(config, RSTART + RLENGTH - 1)
        sub(/^[;{}]?[[:space:]]*/, "", directive)
        gsub(/[[:space:]]+/, " ", directive)
        if (directive != "listen 80;" && directive != "listen 80 default_server;") exit 1
        count++
      }
      exit (count != (mode == "Closed" ? 0 : 2))
    }'
}

verify_acme_webroot() {
  local renewal=/etc/letsencrypt/renewal cli=/etc/letsencrypt/cli.ini other_hooks lineages
  lineages=$(sudo find "$renewal" -maxdepth 1 -name '*.conf' -printf '%f\n') || return 1
  [ "$lineages" = logistics-delivery-platform.eastasia.cloudapp.azure.com.conf ] || return 1
  other_hooks=$(sudo find -L /etc/letsencrypt/renewal-hooks -type f -perm /111 -print -quit) || return 1
  [ -z "$other_hooks" ] || return 1
  if ! sudo test -e "$cli"; then cli=/dev/null; fi
  sudo awk '
    /^[[:space:]]*(pre|post|renew|deploy)[_-]hook[[:space:]]*=/ { exit 1 }
    /^[[:space:]]*installer[[:space:]]*=/ && !/=[[:space:]]*(None)?[[:space:]]*$/ { exit 1 }
    /^[[:space:]]*authenticator[[:space:]]*=/ {
      if (FILENAME != ARGV[1] || $0 !~ /=[[:space:]]*webroot[[:space:]]*$/) exit 1
      webroot++
    }
    END { if (webroot != 1) exit 1 }
  ' "$renewal/$lineages" "$cli"
}

verify_edge_rollback() {
  local listeners
  verify_edge_disk && verify_no_tls_sockets || return 1
  listeners=$(sudo ss -Hltn '( sport = :80 )') || return 1
  if [ "$rollback_mode" = Closed ]; then
    [ -z "$listeners" ] &&
      [ "$(sudo systemctl is-enabled nginx.service 2>/dev/null)" = disabled ] &&
      [ "$(sudo systemctl is-active nginx.service 2>/dev/null)" = inactive ] &&
      [ "$(sudo systemctl is-enabled certbot.timer 2>/dev/null)" = disabled ] &&
      [ "$(sudo systemctl is-active certbot.timer 2>/dev/null)" = inactive ] &&
      [ "$(sudo systemctl is-active certbot.service 2>/dev/null)" = inactive ] || return 1
  else
    verify_acme_webroot && [ -n "$listeners" ] &&
      [ "$(sudo systemctl is-enabled nginx.service 2>/dev/null)" = enabled ] &&
      [ "$(sudo systemctl is-enabled certbot.timer 2>/dev/null)" = enabled ] &&
      sudo systemctl is-active --quiet nginx.service &&
      sudo systemctl is-active --quiet certbot.timer || return 1
    [ "$(curl --noproxy '*' --silent --show-error --max-time 5 -o /dev/null -w '%{http_code}' \
      --resolve logistics-delivery-platform.eastasia.cloudapp.azure.com:80:127.0.0.1 \
      http://logistics-delivery-platform.eastasia.cloudapp.azure.com/)" = 404 ] || return 1
  fi
  curl --noproxy '*' --fail --silent --show-error --max-time 5 \
    http://127.0.0.1:5173/api/v1/health >/dev/null
}

rollback_cloud_edge() {
  case "$rollback_mode" in Closed|AcmeOnly) ;; *) return 1 ;; esac
  if sudo systemctl is-active --quiet nginx; then
    sudo systemctl kill --kill-whom=all --signal=SIGTERM nginx.service || return 1
  fi
  sudo systemctl disable --now nginx.service || return 1
  verify_no_tls_sockets || return 1
  sudo systemctl disable --now certbot.timer || return 1
  sudo systemctl stop certbot.service || return 1
  sudo rm -f -- "$deploy_hook" || return 1
  if sudo test -L "$edge_site"; then
    sudo unlink -- "$edge_site" || return 1
  elif sudo test -e "$edge_site"; then
    return 1
  fi

  if [ "$rollback_mode" = AcmeOnly ]; then
    sudo install -m 0644 infra/nginx/cloud-http.conf "$challenge_site" || return 1
    sudo ln -s -- "$challenge_site" "$edge_site" || return 1
    verify_acme_webroot || return 1
  fi
  verify_edge_disk || return 1
  if [ "$rollback_mode" = AcmeOnly ]; then
    sudo systemctl enable --now nginx.service || return 1
    sudo systemctl enable --now certbot.timer || return 1
  fi
  refresh_core_path "${private[@]}" || return 1
  verify_edge_rollback
}

rollback_cloud_edge || exit 1
```

`Closed` để Nginx và timer tắt cả khi boot. `AcmeOnly` chỉ bật lại site HTTP challenge-only và timer cho webroot. Cả hai gỡ hook reload và TLS site đang bật trước khi bỏ bridge. Không cài lại TLS site hoặc hook bằng job khởi động. Sau lần reboot được phê duyệt, nạp lại các hàm kiểm tra với đúng `rollback_mode` và chạy riêng `verify_edge_rollback`. Không chạy lại hàm sửa cấu hình để chứng minh cấu hình đã tồn tại qua reboot. Kiểm tra private API qua SSH tunnel. Giữ nguyên project, volume và broker. Không dùng `down -v` trong quy trình quay lui.

### 10.4. Kết quả nghiệm thu HTTPS giới hạn (D2.5)

Ngày kiểm thử: 2026-12-21. Môi trường Azure East Asia dùng application image revision `ae7ebdb` và HTTPS configuration release `9b10f0c`. FQDN `logistics-delivery-platform.eastasia.cloudapp.azure.com`. HTTPS chỉ dành cho IP quản trị được allowlist trong NSG và ACL của Nginx. Core tin cậy peer gateway `172.30.42.1`.

| Hạng mục | Kết quả đã xác minh trên live VM |
|---|---|
| TLS | PASS — chứng chỉ Let's Encrypt hợp lệ, hostname và chuỗi tin cậy được xác minh |
| Renewal deploy hook | PASS — dry-run và gate xác minh reload trả `D25_RENEWAL_HOOK_VERIFIED` |
| HTTPS ingress giới hạn | PASS — truy cập từ IP quản trị, frontend HTTP 200, API thiếu xác thực HTTP 401, HTTP redirect |
| Đăng nhập qua HTTPS từ IP quản trị bên ngoài | PASS |
| Truy cập 443 từ mạng mobile-data ngoài allowlist | PASS — kết nối bị chặn |
| CSP | PASS — browser thực thi chính sách CSP tại HTTPS edge |
| Forwarded-header spoofing | PASS — header giả mạo không thay đổi danh tính IP dùng cho login rate limit |
| Authenticated SSE qua host Nginx | PASS — stream theo dõi tổng hợp được nhận qua HTTPS |
| Health tại HTTPS edge | PASS — `/health`, `/health/db` và `/api/v1/health` trả 404 |

Phạm vi và giới hạn của bằng chứng:

- CSP được kiểm chứng trong trình duyệt. Không có request thực tế tới OSRM provider được kích hoạt trong lần kiểm thử, vì vậy hành vi của OSRM khi request routing phát sinh chưa được nghiệm thu.
- Kiểm tra forwarded headers xác minh danh tính rate-limit. Chưa kiểm thử đạt ngưỡng rate limit hoặc hành vi HTTP 429 khi vượt ngưỡng.
- Backend reverse geocoding vẫn tắt. Frontend health `/health` bị chặn tại HTTPS edge theo thiết kế, dùng đường nội bộ cho monitoring/readiness.
- Native rollback qua reboot chưa hoàn thành. Cần cửa sổ được phê duyệt để thực hiện rollback theo mục 10.3, xác minh cổng 443 đã đóng và cấu hình trên đĩa, sau đó reboot và chạy riêng `verify_edge_rollback` cùng private API probe.
- Kết quả áp dụng cho HTTPS giới hạn quản trị viên. Trạng thái phát hành công khai vẫn chưa được phê duyệt hoặc nghiệm thu.

### 10.5. Kết quả nghiệm thu Azure AI ETA Shadow (D2.6.6)

Release runtime `9b10f0c`, project Compose `logistics-delivery-cloud`. Core dùng image `logistics-core-api:ae7ebdb`, AI dùng image `logistics-ai-eta:9b10f0c`. Smoke run ID `fac93d0b-fd67-40e0-b9be-0cf272f9c756`. Shipment tổng hợp `66efa6c0-bb40-423e-9cf8-a0ab4580ffe5`.

| Hạng mục | Kết quả nghiệm thu |
|---|---|
| Runtime và readiness | PASS — 9 service chạy, 7 service có trạng thái health `healthy`, bao gồm frontend và AI |
| Frozen model và cô lập | PASS — xác minh tính toàn vẹn của frozen model, bind mount chỉ đọc, tiến trình inference chạy bằng UID non-root và bridge inference riêng |
| Cấu hình hiệu lực | PASS — Shadow, Rule ETA quyết định kết quả trả về, ngân sách inference 50 ms và tối đa 1 yêu cầu đang xử lý |
| Inference trực tiếp | PASS — model thật xử lý batch 2 dòng, cả 4 request không hợp lệ đều trả HTTP 422 |
| Core Shadow | PASS — quan sát Core thực sự gửi `POST /predict` trên mạng riêng. Bắt đầu nhận HTTP 200 sau 7,05 ms khi AI khỏe và 6,94 ms sau khôi phục |
| Tracking REST | PASS — quan sát thời gian đầu cuối 12,9 ms khi AI khỏe, 4,7 ms khi AI bị pause và 5,6 ms sau khôi phục. API công khai chỉ trả Rule ETA |
| Tài khoản và vận đơn | PASS — xác thực 4 vai trò demo, vận đơn tổng hợp hoàn tất đến `DELIVERED` |
| GPS và SSE | PASS — điểm GPS được lưu đúng một lần, SSE đã xác thực chuyển điểm GPS và Rule ETA |
| Outbox và Mock Notification | PASS — 5 bản ghi Outbox đúng kỳ vọng được publish, không ghi nhận lần retry. 3 mốc Mock Notification đúng kỳ vọng được gửi một lần mỗi mốc |
| Gián đoạn và khôi phục AI | PASS — chỉ pause AI, Core tiếp tục trả Rule ETA, khôi phục cùng container AI và kiểm tra readiness cuối đạt |
| HTTPS giới hạn | Quan sát của người vận hành — máy trạm quản trị truy cập được, điện thoại qua dữ liệu di động không truy cập được. Chưa có phép đo độc lập để quy kết kết quả cho NSG |

**Harness đã chạy trên VM.** SHA-256 `14a61b124491ea05a5a18ccacece0d3d6e5c535c0cc85d7fb3ff161c82709b58`. Ba hiệu chỉnh trên VM áp dụng cho bản thực thi này.

1. Xử lý trường `Health` tùy chọn trong kết quả `docker inspect` để đọc được cả container có và không có health check.
2. Kiểm tra thư mục release theo từng service. Core và AI đến từ `9b10f0c`. Bảy service còn lại được tái sử dụng từ `ae7ebdb`. Bốn file Compose dùng chung được xác minh giống nhau giữa hai release gồm `compose.yaml`, `compose.gps.yaml`, `compose.notification.yaml` và `compose.cloud.yaml`.
3. Kiểm tra đủ 7 trạng thái health. Thông báo thành công của harness vẫn ghi 6, trong khi bản đã chạy thực sự bắt buộc và xác minh 7 trạng thái `healthy`.

**Giới hạn nghiệm thu.**

- Chưa quan sát được Core kiểm tra toàn bộ response body, kết quả hoàn tất nội bộ hay kết quả timeout nội bộ. Mốc HTTP 200 trên mạng chỉ đo đến khi phản hồi bắt đầu. Tổng thời gian inference chưa được đo.
- Chưa đo tải hoặc xác lập độ chính xác của AI trên dữ liệu giao hàng thực tế. F05 về paired telemetry còn mở.
- Tại nghiệm thu D2.6.6, F06 vẫn mở. Review độc lập D2.7 xác nhận production lockfile Core lúc đó thuộc dải ảnh hưởng của `GHSA-rfgr-cjwv-66j6`. Xem mục 13 về bản vá đã commit và gate xác minh image trước publication.
- Native rollback HTTPS an toàn qua reboot vẫn hoãn đến D5. Chưa xác lập mức sẵn sàng phát hành công khai.

### 10.6. Phát hành image và rollout thủ công (D2.7.1–D2.7.4)

Release cho một VM Azure dùng ba image `linux/amd64` trong GHCR riêng tư. Core API, GPS Worker, Outbox và Notification dùng chung image Core. Frontend và AI ETA dùng hai image riêng. Giữ nguyên Rule hoặc Shadow và cấu hình HTTPS giới hạn đang chạy trong suốt rollout. Shadow vẫn trả ETA do Rule quyết định, dùng model đã chốt từ D2.6 và tiếp tục dùng Mock Notification.

#### Quyền GitHub và gate phát hành

[Workflow Azure](../../.github/workflows/azure-release.yml) chỉ nhận tag push trên repository chính, kiểm tra tag được bảo vệ, tên dạng `azure-vX.Y.Z` và commit thuộc lịch sử `origin/main`. Các workflow CI, GPS và AI ETA chạy lại trên cùng commit. Chỉ job `publish` có `packages: write` và dùng environment `azure-ghcr-publication`. Job build lại đúng revision, chạy smoke trên chính ba image sẽ push, sau đó mới đăng nhập GHCR bằng `GITHUB_TOKEN`. Mỗi package có tag là toàn bộ SHA commit. Dùng digest của manifest registry để rollout. Artifact Actions duy nhất của job publish là `release-manifest.json` với revision, ba image theo digest và identity của model (version, SHA-256, số byte). Tải artifact từ run đã được phê duyệt trong thời hạn 14 ngày và lưu cùng release. Một lần push dở dang có thể để lại package hoặc tag nhưng chưa tạo release có thể dùng để deploy. Chỉ dùng manifest từ run hoàn tất và đã được phê duyệt.

Repository operator cần cấu hình các mục sau trong GitHub **trước khi tạo tag**.

| GitHub UI | Cấu hình cần có |
| --- | --- |
| **Settings → Rules → Rulesets** | Bảo vệ `main`, yêu cầu PR, review và các check hiện hành. Đưa quy trình này vào `main` qua PR đã duyệt trước khi tag. Với tag `azure-v*`, tạo rule Active giới hạn creation, chỉ cho operator phát hành bypass rule này. Dùng rule Active riêng để chặn update và deletion, với bypass list trống. |
| **Settings → Environments** | Tạo sẵn `azure-ghcr-publication`. Thêm required reviewer độc lập, bật prevent self-review và tắt bypass của admin khi UI hỗ trợ. Chọn **Selected branches and tags**, thêm rule loại **Tag** `azure-v*` và bỏ tất cả branch rules. Kiểm tra publication job thực sự chờ phê duyệt. |
| **Settings → Actions → General** | Đặt `GITHUB_TOKEN` mặc định read-only. Giữ fork PR ở quyền đọc, không cấp secrets hoặc token ghi cho PR. Yêu cầu full-length SHA pin cho actions nếu có tùy chọn. |
| **Packages → Package settings** | Xác minh cả ba package dưới namespace `ngobason` có visibility **Private**. Kiểm tra trước với package đã tồn tại và ngay sau lần push đầu tiên với package mới. Chỉ cấp repository này quyền GitHub Actions cần thiết để publish. Giới hạn quyền đọc riêng cho danh tính pull của VM, kiểm tra lại chính sách kế thừa từ repository công khai. Giữ version/digest của release hiện tại và release trước. |

Tham chiếu [GitHub Rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository), [GitHub Environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments), [Actions settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository) và [GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

Frontend trong cả CI và Azure publication của revision D2.5c.2 trở đi được build với `--build-arg VITE_EXTERNAL_PROVIDERS=azure`. Smoke kiểm tra label `org.logistics-delivery.external-providers=azure` của chính image ứng viên trước khi chạy stack với runtime Maps disabled. Controller kiểm tra label của release frontend theo build input trong Compose source đã được fingerprint (hỗ trợ release lịch sử `disabled`). Workflow publish dùng image đã qua smoke và ghi digest vào manifest theo quy trình hiện có.

#### Chuẩn bị release trên VM

1. Security reviewer xử lý gate F06 cho đúng commit và dependencies của runtime theo mục 13. Bản vá lockfile Core đã commit; còn phải xác minh image theo digest được duyệt và ghi quyết định security trước publication/rollout. F05 về paired telemetry vẫn mở. Repository operator chỉ tạo tag và yêu cầu reviewer duyệt publication sau khi có phê duyệt phát hành riêng. Output CI và phê duyệt publication là đầu vào cho phê duyệt triển khai riêng của VM operator.
2. VM operator xác minh run thành công, tag, revision và ba digest. Tính SHA-256 chữ thường của chính file manifest đã duyệt trước khi chuyển staging và ghi checksum trong hồ sơ phê duyệt. Tạo source archive từ đúng commit qua `git archive` như mục 10.3. Kiểm tra cả `infra/deploy/release-images.sh` và hook Nginx trong archive đều dùng LF. Chuyển archive và manifest cùng run qua SSH giới hạn hiện có. Kiểm tra entry của archive trước khi giải nén. Chỉ cài cây source được duyệt, root-owned, dưới `/var/lib/logistics-delivery/releases/<full-source-sha>/`, cùng `release-manifest.json` ở gốc cây release. Giữ `/var/lib/logistics-delivery` ở mode `0700`. Các đường dẫn do root quản lý phải là đường dẫn thật, với file/thư mục không cho group hoặc other ghi. Ở lần chuyển từ source build, đặt archive của **revision đang chạy đã được nghiệm thu** ở thư mục tương tự và truyền revision này qua `--baseline`. Baseline cần các lớp Compose gốc tương ứng. Xác minh revision của baseline với hồ sơ rollout hiện tại.
3. Duy trì `/etc/logistics-delivery/cloud.env` ở quyền chỉ root đọc và ghi. Ở lần chuyển đầu tiên, xác minh nội dung file này với bản baseline đã duyệt trong nơi lưu bí mật trước khi cho phép controller ghi nhận baseline. Với Shadow, kiểm tra file model theo mount đã duyệt, root-owned, nằm ngoài release archive, với UID `10001` đọc được. Giữ model, dữ liệu và runtime env ngoài archive, source, image và artifact. Quy trình chạy trong quyền Docker root hiện có và chỉ cần GHCR pull auth. Sau một lần phê duyệt cấp quyền riêng, dùng danh tính có quyền đọc ba package và token classic chỉ có `read:packages` theo GHCR. Dùng `docker login ghcr.io --password-stdin` với Docker credential store được bảo vệ, hoặc đăng xuất ngay sau khi pull và apply hoàn tất. Truyền giá trị từ nơi lưu bí mật. Tránh shell history, tham số dòng lệnh và log cho credential.
4. Database owner xác nhận schema đang dùng tương thích với **cả hai** release, đặc biệt khi có migration. Xác minh backup và phương án khôi phục ngoài VM. Ký duyệt từng lần apply hoặc rollback trước khi dùng `--schema-compatible`. Quy trình image chỉ làm việc với schema hiện có.
5. Trong cửa sổ rollout đã duyệt, dành đủ chỗ cho các image đích, image hiện tại và image quay lui. Giữ nguyên project, topology, TLS policy và NSG. Tạm dừng các thao tác Compose thủ công, chỉnh runtime env/model, restart VM và image prune trong cùng cửa sổ. Chạy controller qua phiên SSH ổn định. Script dùng lock chung trên VM và Docker socket cục bộ. Thay đổi có chủ đích đối với credentials, model, mạng, mount hoặc cấu hình runtime cần cửa sổ và quy trình phê duyệt riêng cùng phương án cập nhật baseline đã xác minh. Quy trình rollout image sẽ chặn khi phát hiện drift.

#### Thay runtime baseline để bật Azure Maps (D2.5c.2)

Thay năm biến Maps ở Core là thay đổi cấu hình có chủ đích, không phải rollout chỉ đổi image. Controller tiếp tục từ chối runtime fingerprint khác, effective Compose khác và mọi delta runtime giữa hai slot. Không chỉnh hash trong `state.json`, không dùng flag bỏ qua hoặc sửa archive được duyệt.

1. Trong cửa sổ bảo trì và phê duyệt riêng, nếu controller đã có state, chạy `verify` với runtime cũ; hoàn tất rollback/recovery nếu có journal pending. Lưu root-only bản sao `cloud.env`, state.json, archive Compose, manifest/digest/image ID của release hiện hành và rollback target. Với source-built baseline, xác minh revision và image ID tương ứng. Xác minh backup dữ liệu và infrastructure container/volume inventory. Giữ các image rollback.
2. Chuẩn bị archive revision Maps đã review và image đã qua smoke, xác nhận SHA-256 manifest, source/revision label, platform và provider label. Dùng đúng project, Shadow/Rule và HTTPS layer đã duyệt. So sánh Compose render cũ/mới trong môi trường root bảo vệ (không in credential); chỉ chấp nhận năm biến Maps bổ sung/thay đổi ở Core cùng frontend build/digest được duyệt. Không thay đổi database, volume, mạng, TLS, model hay cấu hình dịch vụ khác.
3. Ngoài quy trình image-only, dưới quyền operator và lock bảo trì, cập nhật file runtime và hội tụ application containers theo cấu hình và digest đã duyệt. Triển khai `core-api`, `gps-worker`, `outbox-publisher` và `notification-runner` với cùng Core image đã duyệt. Xác minh cả bốn container dùng cùng Docker image ID tương ứng với revision hoặc manifest digest đã duyệt. Chỉ truyền năm biến Maps, gồm subscription key, vào môi trường của `core-api`. Sau khi bốn dịch vụ Core hội tụ, tạo lại frontend để phân giải lại upstream. Kiểm tra infrastructure IDs, readiness, Maps fallback/smoke và chức năng hiện hữu. Khi lỗi, khôi phục file runtime cũ, Compose và image cũ theo inventory, gồm cùng Core image ID cũ cho cả bốn dịch vụ, rồi xác minh baseline cũ.
4. Khi baseline Maps mới đã được operator xác minh và phê duyệt, lưu trữ (không xóa hoặc thay nội dung) state cũ ở vị trí root-only cùng hồ sơ transition; giữ archive, runtime inputs và image cũ để rollback xuyên baseline. Dùng quy trình first managed cutover của §10.6 với `--baseline <approved-source-revision>`, manifest SHA-256 đã duyệt và preflight để bind **baseline đang chạy** cùng runtime mới. Sau đó apply/verify theo controller; các lần rollout tiếp theo dùng cùng fingerprint. Nếu đã có state mới, rollback thông thường chỉ dùng các slot cùng runtime baseline.
5. Rollback xuyên baseline đòi hỏi cửa sổ cấu hình riêng: phục hồi đồng bộ runtime file, image/Compose và state đã lưu của baseline trước, xác minh với controller tương ứng. Giữ hồ sơ state Maps đã lưu nếu phải phục hồi lại. Không kết hợp rollback image thông thường với thay credential/configuration.

#### Nâng schema Cloud từ 005 lên 006 (D2.5b.6.3c)

Trước cutover, **chạy controller mới từ archive release đã duyệt trên VM**, gồm `infra/deploy/deploy.py` và `infra/deploy/check-inbox-schema.sql`. Controller cũ chỉ nhận xác nhận vận hành `--schema-compatible` và thiếu kiểm tra Inbox tự động. Không cần cài dịch vụ hoặc thay controller toàn hệ thống. Giữ baseline, journal và `cloud.env` đã duyệt. Nếu còn journal pending từ đợt deploy trước `006`, hoàn tất recovery bằng controller đã duyệt của đợt đó trước khi nâng schema.

1. Database owner xác minh database đang chạy đúng project `logistics-delivery-cloud`, đã có đủ `001`–`005`, chưa có `006`, và tương thích với image hiện tại và image quay lui. Xác minh backup ngoài VM và phương án phục hồi trên database riêng. Dành cửa sổ thay đổi được phê duyệt, tạm dừng các rollout và thay đổi schema khác.
2. Dùng mảng `cloud` của mục 10.1 trỏ vào project đang chạy, cùng topology hiện có, và nhập `revision` là SHA đầy đủ của release đã duyệt. Áp dụng đúng file `006` từ archive đã staging. Chỉ tiếp tục nếu pipeline trả về thành công. Nếu trạng thái chưa rõ, kiểm tra schema thực tế trước khi cân nhắc chạy lại.

   ```bash
   set -o pipefail
   sudo cat "/var/lib/logistics-delivery/releases/$revision/database/migrations/006_customer_notification_inbox.sql" |
     "${cloud[@]}" exec -T postgres sh -ec \
       'exec psql -X -w -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
   ```

3. Migration thêm bảng Inbox, ràng buộc và hai index trong một transaction. Dữ liệu vận đơn được giữ nguyên và inbox bắt đầu rỗng. Chạy `preflight` của controller mới để kiểm tra schema đã commit. Controller chạy SQL chỉ đọc với timeout trên container PostgreSQL đã xác minh, kiểm tra các cột Inbox, hai index hợp lệ và quyền ghi cần thiết của tài khoản ứng dụng dùng chung. `apply` kiểm tra trước pull và lặp lại ngay trước khi ghi journal cutover. `verify` và rollback thủ công cũng yêu cầu giữ schema `006`. Vẫn cần database owner duyệt `--schema-compatible` cho cả hai image. Lỗi schema dừng thao tác trước khi thay container. Việc áp dụng migration là thao tác riêng của database owner.

Gate Inbox chấp nhận cấu trúc bảng bền vững sáu cột của migration `006`, gồm đúng năm ràng buộc và hai index thực thi khóa chính và khóa duy nhất. Gate chấp nhận đổi tên ràng buộc và index, cũng như thêm index thường. Ràng buộc bổ sung và index unique hoặc exclusion bổ sung có thể chặn thao tác ghi hoặc khiến `ON CONFLICT DO NOTHING` bỏ qua thông báo hợp lệ, nên gate từ chối các cấu trúc này. Biểu thức CHECK phải dùng dạng danh sách mốc mà PostgreSQL tạo từ migration. Thứ tự các mốc có thể thay đổi. Các dạng biểu thức khác, kể cả chuỗi điều kiện `OR` tương đương, nằm ngoài phạm vi tương thích.

Tài khoản ứng dụng cần SELECT trên sáu cột Inbox, INSERT trên `event_id`, `shipment_id`, `customer_id`, `kind`, `occurred_at` và UPDATE trên `read_at`. Có thể cấp INSERT theo từng cột. SQL gate kiểm tra quyền trên bảng Inbox. Các truy vấn nghiệp vụ vẫn cần quyền hiện có trên các bảng liên quan.

#### Preflight, apply, verify và rollback

Ví dụ cho VM đang ở Shadow và có HTTPS giới hạn. Nhập SHA của hai revision đã duyệt. Với Rule, dùng `--mode rule`. Với cấu hình chỉ dùng SSH tunnel, bỏ `--https-host`. Giữ cùng lựa chọn trên mọi lệnh của đợt rollout và các lần chạy tiếp theo.

```bash
read -r -p 'Approved release commit SHA: ' revision
read -r -p 'Deployed baseline commit SHA: ' baseline
read -r -p 'Approved manifest SHA-256: ' manifest_sha256
controller=(sudo python3 -B "/var/lib/logistics-delivery/releases/$revision/infra/deploy/deploy.py"
  --mode shadow --https-host logistics-delivery-platform.eastasia.cloudapp.azure.com)
"${controller[@]}" preflight "$revision" --baseline "$baseline" --manifest-sha256 "$manifest_sha256"
```

Sau khi preflight thành công và có phê duyệt vận hành và schema, chạy apply rồi verify.

```bash
"${controller[@]}" apply "$revision" --baseline "$baseline" --manifest-sha256 "$manifest_sha256" --schema-compatible
"${controller[@]}" verify
```

Sau lần chuyển đầu tiên, bỏ `--baseline` trên cả `preflight` và `apply`. Tiếp tục nhập `--manifest-sha256` từ hồ sơ phê duyệt. Dùng controller từ source đã được review và cài đặt trong cây release do root kiểm soát. Preflight kiểm tra manifest, cấu hình Compose có hiệu lực và trạng thái hiện tại trước mọi lần pull. Controller đối chiếu cấu hình Docker đang chạy với baseline đã duyệt, gồm environment và credential trong bộ nhớ, mặc định image cộng với override Compose, command, restart, mount, cổng và mạng. Shadow còn đối chiếu checksum file model tại host và bản bind mount bên trong container. Sau khi pull, controller xác minh revision, source label, platform `linux/amd64` và các mặc định runtime của image đích. Các biến metadata phiên bản của base image có thể thay đổi giữa hai image.

Với mọi container ứng dụng, controller đối chiếu `HostConfig` trước pull, trước khi tạo lại container trong apply hoặc rollback thông thường, và sau khi hội tụ. Khi recovery từ trạng thái pending, controller kiểm tra container ứng dụng sau khi hội tụ vì một số container có thể chưa tồn tại. Phép kiểm tra bao phủ memory limit, reservation, swap và swappiness, giới hạn và affinity CPU, PID, OOM, shared memory, ulimit và trọng số block I/O. Controller dùng giới hạn CPU, memory và PID cùng memory reservation từ `deploy.resources` theo cách Docker Compose cục bộ ánh xạ. Khi có memory limit, swap mặc định là tổng memory và swap bằng hai lần memory limit. Các cấu hình không thể đối chiếu an toàn, như giới hạn block I/O cho từng thiết bị, NUMA affinity và CPU reservation dành cho Swarm, dừng rollout. Phép kiểm tra đọc cấu hình Docker và cần nghiệm thu riêng cho khả năng thực thi giới hạn của kernel trên VM.

Trong mỗi thao tác, controller giữ bản sao env và Compose đã render ở thư mục tạm chỉ root truy cập, rồi dùng cấu hình đã kiểm tra cho apply và tự rollback. Controller giữ checksum cùng ba digest đã duyệt trong journal root-only và xác thực lại staging trước khi thay container. Journal chỉ lưu identity và digest. Nếu phiên bị kill, chỉ dọn thư mục tạm root-only còn sót sau khi xác nhận thao tác Docker cũ đã kết thúc. Giữ bản sao cấu hình env đã duyệt trong nơi lưu bí mật để có thể khôi phục đúng nội dung khi recovery cần.

Apply chỉ pull các digest ứng dụng trong mode đang chạy. Controller ghi journal trước khi thay container, chỉ chạy các service ứng dụng với `--no-deps --no-build --pull never`, rồi tạo lại frontend sau Core để làm mới DNS upstream. PostgreSQL, Redis và RabbitMQ tiếp tục chạy với các container, dữ liệu và phiên bản hiện có. Trong Shadow, readiness của AI được kiểm tra từ Core trên bridge riêng.

Sau apply hoặc rollback, kiểm tra riêng từ địa chỉ quản trị trong allowlist qua HTTPS và xác minh bên ngoài allowlist vẫn bị chặn theo mục 10.3. Khi chạy tunnel-only, kiểm tra qua tunnel hiện có. Dùng dữ liệu demo tổng hợp đã duyệt để kiểm tra login, GPS/SSE, Outbox và Mock Notification trong cửa sổ vận hành. Probe loopback trong controller xác minh đường đi TLS và Core qua Host Nginx, còn NSG cần kiểm tra từ các nguồn mạng tương ứng.

Sau khi hội tụ vào release có Inbox, đăng nhập qua frontend bằng Customer tổng hợp đã duyệt và mở chuông. Xác minh `GET /api/v1/notifications` trả `200` với `data` và `unreadCount`, rồi dùng vận đơn tổng hợp để xác minh mục mới và trạng thái đã đọc. Health của Core không kiểm tra được đường dẫn này. Chỉ ghi kết quả và số đếm tổng hợp. Giữ mật khẩu, Bearer, cookie và nội dung phản hồi ngoài log, shell history, ảnh và artifact. Nếu probe thất bại, dừng nghiệm thu và dùng quy trình rollback đã duyệt khi cần.

Khi readiness thất bại, controller thử tự quay về release đã được xác minh trước đó. Nếu phiên bị gián đoạn hoặc tự rollback thất bại, `state.json` giữ release đang xử lý và apply mới bị chặn. Sau khi lệnh Docker còn chạy đã kết thúc và có phê duyệt tương thích schema, dùng controller đã duyệt với cùng lựa chọn topology.

```bash
"${controller[@]}" rollback --schema-compatible
"${controller[@]}" verify
```

Rollback từ trạng thái pending khôi phục release đã xác minh gần nhất. Rollback thông thường chuyển về release trước và giữ cả hai để có thể chuyển lại khi được duyệt. Controller dùng các digest hoặc image ID đã ghi nhận và kiểm tra lại manifest, source Compose cùng fingerprint cấu hình hiệu lực của đích quay lui. Nếu manifest, Compose hoặc env bị thay thế, phục hồi đúng bản đã duyệt từ nơi lưu bảo vệ trước khi chạy lại rollback. Một lần build khác của cùng source SHA có digest khác cần revision mới để phát hành. Giữ source archive, manifest, journal, frozen model và các image được giữ lại cho hai release. Tránh `docker image prune -a` trong thời gian cần rollback. Giữ nguyên journal khi recovery thất bại để VM operator và database owner xử lý. Nếu thiếu image đã xác minh, cần khôi phục đúng digest hoặc image ID đã ghi nhận theo quy trình riêng được duyệt. Native rollback HTTPS qua reboot tiếp tục thuộc D5.

Quay lui image với schema `006` đã commit và giữ nguyên volume PostgreSQL, các hàng thông báo và `read_at`. Khôi phục backup trước `006` hoặc xóa bảng sẽ làm mất những thay đổi này và nằm ngoài rollback image. Release cũ có thể chưa hiển thị Inbox. Các event mà Worker cũ đã ACK trong thời gian rollback không được tự phát lại vào Inbox khi nâng image lại.

## 11. Kiểm tra tự động qua CI

[CI](../../.github/workflows/ci.yml) chạy build, unit test và integration Core, Auth, Notification, cùng lint/test/build Frontend. Workflow GPS giữ typecheck, integration và Playwright E2E ở cả chế độ test thông thường và production containers. Workflow AI ETA giữ inference tests và kiểm tra runtime image cô lập. Cả ba tái sử dụng qua `workflow_call` trên tag phát hành.

Release candidate checks dùng Compose thật với digest tổng hợp khác nhau để kiểm tra preflight và apply cho cả lần chuyển đầu tiên và lần nâng cấp đã có journal. Ma trận bao phủ Rule và Shadow, mỗi mode có và không có HTTPS. Các test này mô phỏng thao tác Engine và kiểm tra drift, lỗi readiness, khôi phục và thay thế input. CI chạy thêm test lock thật trên Linux. Rule smoke dùng stack CI cô lập, áp dụng lần lượt `001`–`006`, xác nhận SQL gate thất bại ở `005` và đạt ở `006`. Sau khi khởi động, probe đăng nhập Customer tổng hợp và đọc Inbox qua frontend Nginx, với kết quả inbox rỗng ở database mới. Mật khẩu sinh trong tiến trình probe và Bearer giữ trong bộ nhớ. Image AI kiểm tra dependencies, import và từ chối khởi động khi thiếu model. Readiness với frozen model thật và allowlist HTTPS thuộc gate triển khai được phê duyệt riêng.

## 12. D3 – Single-VM monitoring and observability

The [monitoring utility](../../infra/monitoring/monitor.py) provides an on-demand, read-only snapshot of the `logistics-delivery-cloud` project for NFR25–NFR28. It uses Python 3, the local Docker socket, Linux `/proc` and filesystem statistics, existing private health endpoints, RabbitMQ CLI and PostgreSQL aggregate queries. It requires no additional packages, agents, containers, credentials file or exposed ports. Use the reviewed, operator-owned source on the Ubuntu VM during an approved operational window. The implementation baseline was `a3f62209c12766088305a141990954bd8f270449` on `feature/azure-cloud-deployment`, with the Core dependency and Shadow test fixes committed. Live VM acceptance remains pending.

### 12.1. Routine checks

From the root of the reviewed source tree on the VM, select the mode of the running release. Docker access requires the existing authorized operator privilege. These commands also work with the digest-pinned release because discovery uses the Compose project and service labels, excluding Compose one-off containers.

```bash
sudo python3 -B infra/monitoring/monitor.py --mode rule
sudo python3 -B infra/monitoring/monitor.py --mode shadow
# Choose only the command matching the running deployment.

# Machine-readable snapshot, with restrictive permissions on the local output file
umask 077
sudo python3 -B infra/monitoring/monitor.py --mode shadow --json > monitoring-snapshot.json
echo $?

# Example threshold overrides (adjust to the approved workload)
sudo python3 -B infra/monitoring/monitor.py --mode shadow \
  --cpu-warn 90 --memory-warn 90 --disk-warn 85 --container-cpu-warn 200 \
  --backlog-warn 200 --retry-warn 20 --failed-warn 1 --age-warn 600 --timeout 15
```

| Exit | Meaning | Operator action |
|---|---|---|
| `0` | All requested observations succeeded and no threshold was reached | Record the snapshot in the approved test window |
| `1` | Warning, such as resource pressure, queue depth, historical failed records, starting health or unexpected AI container | Repeat after a suitable interval and investigate trends |
| `2` | Confirmed failed check, such as missing/stopped required container, unhealthy Docker state, wrong Core mode or Shadow origin, HTTP non-200, missing expected queue or work queue without a consumer | Investigate the affected component before accepting readiness. CLI argument errors also return 2 with a fixed error message (stderr in text mode, JSON on stdout with `status` and `exit_code` in JSON mode) |
| `3` | Observation unknown due to timeout, command failure, unavailable probe or malformed output, with no confirmed failure | Verify operator access, tool/runtime availability and dependencies, then repeat |

Precedence is failure, unknown, warning, healthy. JSON snapshots include the mode, UTC completion time, exit code and per-check status, fixed diagnostic message and numeric metrics. Text shows the same observations. A Docker discovery failure leaves container observations unavailable. The monitor discards command stderr, limits captured stdout to 1 MiB, rejects oversized or excessively nested JSON (maximum 32 nesting levels), and emits only fixed messages and selected aggregates. Invalid CLI argument values, environment variables, database names, event identifiers, coordinates, message payloads and log lines are excluded from output.

Each Docker command has an outer deadline of 10 seconds by default (`--timeout` accepts 4–300 seconds). Container exec commands use the image's `timeout -s KILL` at one second below that deadline, including Redis and RabbitMQ probes. RabbitMQ also uses the native CLI `-t` deadline at two seconds below the outer deadline. PostgreSQL sets `PGCONNECT_TIMEOUT` (at most three seconds) and a server statement timeout (the remaining container-side budget), with `default_transaction_read_only=on`. Core/GPS HTTP clients have an internal deadline and a bounded response body. The Core `/health/db` check is deferred when the direct PostgreSQL probe cannot establish readiness, avoiding repeated DB requests during a known dependency outage. The monitor bounds its client request and subprocess; the existing HTTP handler owns its database query and can finish separately after a disconnect. Recheck after dependency recovery rather than looping health requests during an outage.

Local image capability checks used cached `redis:7.4-alpine` (Redis CLI 7.4.11), `rabbitmq:4-management` (uutils timeout 0.10.0) and `postgis/postgis:16-3.4` (psql 16.4, GNU timeout 8.32), plus the representative cached Core image `logistics-core-api:local-demo-aaa18b4` (GNU timeout 9.1). All provided the required timeout executable and terminated an isolated sleeping command at its one-second deadline (exit 124 or 137). RabbitMQ CLI `-t` was accepted for both diagnostic tools. A separate temporary PostgreSQL instance used RAM-backed synthetic data and a Unix socket to verify a read-only session, rejected writes and cancellation of a sleeping statement by the one-second server deadline. The checks used network-disabled cached images and temporary containers without image pulls, persistent application data or deployed services. [PostgreSQL 16 connection parameters](https://www.postgresql.org/docs/16/libpq-envars.html) · [PostgreSQL 16 statement timeout](https://www.postgresql.org/docs/16/runtime-config-client.html) · [RabbitMQ CLI options](https://www.rabbitmq.com/docs/man/rabbitmqctl.8). Verify the deployed image capabilities during live acceptance. A snapshot makes sequential observations which may span several seconds or longer during a failure. Repeat after convergence if a rollout or restart overlaps the sample.

### 12.2. Metrics and thresholds

| Observation | Source and interpretation |
|---|---|
| VM CPU | One-second `/proc/stat` sample, warning at 85% by default |
| VM RAM | `MemTotal` and `MemAvailable`, warning at 85% used |
| Disk | Root filesystem and Docker data-root filesystem, total/available bytes and utilization, warning at 80%. On the approved single OS disk they can report the same capacity. |
| Containers | Docker state, health, uptime since last start, restart count, CPU and approximate memory usage/limit. CPU warning defaults to 100% (one logical CPU; Docker CPU percentages may exceed 100). Memory warning defaults to 85% of the Docker-reported limit. |
| Core and frontend | Core loopback `/health` and `/health/db`; frontend `/health` and `/api/v1/health` through the internal Compose network from Core. The expected JSON fields or frontend `ok` body are validated. The frontend image's own Docker health check adds an independent liveness signal. |
| PostgreSQL, Redis and RabbitMQ | Read-only `SELECT 1`, Redis `PING`, `rabbitmq-diagnostics -q ping`, plus SQL and broker queue queries; no host-published dependency port required |
| GPS worker | Container-local `/health` verifies `consuming && !stopping`; five-minute count of committed `gps_processed_events` ledger entries measures durable unique processing activity. Zero can be normal without input. |
| AI ETA | Rule expects AI to be absent. Shadow requires the AI container and `/readyz` from Core across the existing inference network. The existing compiled Core configuration parser must resolve Shadow with the approved internal origin `http://ai-eta:8000` before the readiness request is permitted. A mismatching origin is a confirmed configuration failure; an unverifiable configuration leaves readiness unknown. Only a fixed diagnostic is emitted. No prediction is requested. |
| Outbox | Counts of `PENDING`, pending with retries and `FAILED`, plus age of oldest pending row in seconds. A failed Outbox row is distinct from a broker DLQ entry. |
| GPS broker queues | `tracking.locations`, `.retry.1`–`.retry.3`, `.dead` |
| Notification broker queues | `logistics.notifications`, `.ready`, `.retry.1`–`.retry.3`, `.dlq` |
| Notification DB | Delivery counts by state, expired processing leases, pending/initial-active/retrying handoff counts, and five-minute finished/abandoned attempt outcomes. A first publication with a valid claim lease is initial-active. A first attempt whose claim was released or expired, or a subsequent publication attempt, is retrying. Confirmed handoffs are excluded from these counts. Runner uses the existing Mock Provider. |

RabbitMQ queries use the approved root vhost `/`, with ready/unacknowledged messages and consumer counts for the known durable queues. Validate each known queue independently within a successful, parseable listing. An invalid row makes that queue unknown unless a valid work queue consumer count confirms zero consumers with depth unavailable. Duplicate observations are ambiguous and unknown. Other confirmed failures and observations are preserved. An unidentifiable row makes absence uncertain; a queue missing from a complete inventory is a confirmed failure. A failed command or invalid, oversized or excessively nested whole response leaves the broker listing unknown. Retry and dead-letter queues need no active consumers. Other queues (including temporary tracking SSE subscribers) are excluded. Work/retry/dead-letter depth is ready plus unacknowledged. The default backlog warning is 100 messages or pending rows, retries warn at 10, failed/dead/unknown/expired records warn at 1, and oldest pending Outbox age warns at 300 seconds. All comparisons are inclusive and adjustable via the command options above. Historical failed deliveries and expired leases warrant investigation even if services are currently ready. Counts overlap in places and should be interpreted per check. These are initial operational thresholds, not NFR acceptance limits.

Run a snapshot after VM start and release convergence, before demonstrations, periodically during bounded tests (for example every 1–5 minutes, avoiding overlap), and before controlled shutdown. Compare queue ready/unacknowledged counts, age, five-minute ledger/attempt activity and restart counts across snapshots. Increasing age/depth with no progress indicates a stalled pipeline. The SQL aggregates may scan existing tables, so use the bounded timeouts and choose a sampling interval appropriate for the data volume. No cleanup, replay, queue consumption, synthetic login, GPS submission or provider call is performed by the monitor.

### 12.3. Troubleshooting and protected log diagnostics

The existing cloud overlays define Docker `json-file` logging with rotation at `10m`, retaining at most three files per container, including optional AI. This is a bounded local diagnostic window. Review of the current source identifies these diagnostic markers and checks. Actual VM log content has not been inspected during D3 implementation.

| Signal | Investigation |
|---|---|
| Core `/health/db` or PostgreSQL probe fails | Check DB readiness, schema migrations and connection configuration in the protected operator session. Core logs include `Database connection failed`. |
| Outbox age/depth increases | Check RabbitMQ ping, queue availability and publisher state. Logs include `Outbox publisher cycle failed` and `Outbox publisher stopped`. |
| GPS readiness fails or retry/DLQ increases | Check Redis/PostgreSQL/broker health and GPS worker state. Logs include `GPS worker unavailable` and `GPS processing failed; scheduling retry/DLQ`. Compare committed GPS count with known test input. |
| Notification queue has no consumers or handoff/lease/dead counts increase | Check runner state and the persisted delivery/attempt/handoff aggregates. Logs include `RUNNER_STARTUP_FAILED` and `RUNNER_SHUTDOWN_INCOMPLETE`. The runner has `restart: no` by design. Follow the approved recovery procedure before restarting. |
| AI readiness fails | Check Shadow mode, private DNS/connection, model mount, artifact approval and AI container health. The AI service can log `ETA estimator prediction failed.` during inference. Shadow readiness does not measure model accuracy or actual inference latency. |
| Frontend private health/proxy fails | Check frontend Docker health and Core readiness. Verify internal Nginx upstream resolution after an approved rollout. External HTTPS allowlist and TLS remain separate acceptance checks. |
| VM resource pressure | Compare host CPU/RAM and per-container utilization, Docker storage and cloud CPU credits/disk I/O. Review GPS/history retention and disk headroom with the database owner before any cleanup. |

For bounded troubleshooting, an authorized operator can count known log messages without emitting raw lines. Example on the VM for the Outbox Publisher, using the fixed project and service labels:

```bash
set -o pipefail
id=$(sudo docker --host unix:///var/run/docker.sock ps -a -q \
  --filter label=com.docker.compose.project=logistics-delivery-cloud \
  --filter label=com.docker.compose.service=outbox-publisher \
  --filter label=com.docker.compose.oneoff=False)
if [[ $id =~ ^[a-f0-9]{12,64}$ ]]; then
  sudo docker --host unix:///var/run/docker.sock logs --since 15m --tail 1000 "$id" 2>&1 |
    awk 'index($0,"Outbox publisher cycle failed"){n++} END{print "outbox_cycle_errors=" n+0}'
fi
```

Use the same procedure for the relevant service and fixed marker from the table. Check the pipeline exit status; a failed log command makes the count unavailable. A zero count only describes the retained time/line window. Raw system and application logs can contain sensitive error details or request metadata. Keep any authorized detailed inspection in the restricted operator session, with redaction before sharing findings. Avoid publishing raw logs, environment dumps, full Docker inspection objects, queue message bodies, database records or GPS/customer data in acceptance reports.

### 12.4. Azure-native monitoring and remaining acceptance

The [cloud architecture decision](../architecture/Cloud-Deployment-Decision.md) requires Azure Monitor and application metrics covering VM health, CPU credits, disk I/O, network traffic, latency, errors, queue backlog and failure counts. In a later approved VM window, use the Azure portal VM **Monitoring / Metrics** to review platform CPU, availability, CPU credits remaining/consumed for the burstable B-series host, disk I/O and network traffic. Azure platform host metrics and the Activity Log are collected by default. Resource Health and Service Health can report platform disruptions or maintenance. Review the existing configuration first. [Microsoft Learn – VM monitoring](https://learn.microsoft.com/en-us/azure/azure-monitor/vm/monitor-vm) · [B-series CPU credit model](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/b-family) · [Azure Monitor alert types](https://learn.microsoft.com/azure/azure-monitor/alerts/alerts-types).

VM guest metrics, log centralization, retention and continuous alerting may require Azure Monitor Agent, data collection rules and a metrics/log workspace, depending on the selected configuration. Review the need, cost, retention, access and redaction policy with the Azure owner before enabling any collection or alert/action-group resources. Confirm actual metric availability, alert delivery and all-in costs against NFR11 (USD 45/month). [Microsoft Learn – VM data collection](https://learn.microsoft.com/en-us/azure/azure-monitor/vm/monitor-virtual-machine-data-collection) · [VM alerts](https://learn.microsoft.com/en-us/azure/azure-monitor/vm/monitor-virtual-machine-alerts).

The snapshot supplies health and aggregate evidence for NFR25–NFR28. NFR26 additionally requires measured event ingress/processing and retry/error rates, HTTP p95 latency and GPS-to-SSE latency under defined workloads. Snapshot counts and GPS/Notification five-minute measures provide partial evidence. Core ETA diagnostics are currently in-process (`readAiEtaShadowDiagnostics`), without a supported operational exporter. During combined D3–D5 live acceptance, use controlled synthetic workloads with declared input counts, duration, valid-request denominators and end-to-end timestamp measurements to establish throughput, latency, retry/error rates and availability. NFR27 requires useful, protected traceability across API, workers, broker and Notification. Use targeted inspection of bounded logs and synthetic event evidence to verify traceability and redaction. Propose application instrumentation only for demonstrated gaps that the existing workload measurements and protected diagnostics cannot address. NFR28 also requires configuration, service-state and rollback/recovery evidence. Full end-to-end measurements, traceability/redaction, retention, alert delivery and recovery remain live acceptance gates. The monitoring tool provides on-demand snapshots.

During combined D3–D5 live acceptance, the VM operator should run approved Rule and Shadow snapshots against their deployed modes, check missing optional AI behavior in Rule and private readiness in Shadow, compare aggregates with isolated synthetic workload evidence, verify resource and CPU-credit behavior during warm-up and sustained tests, and capture warning/unavailable observations during authorized failure/recovery tests. Verify the container-side deadlines and PostgreSQL connection/statement budgets under dependency failure, bounded logs and no sensitive output, monitor duration and thresholds, existing TLS/NSG behavior, recovery, and the Azure Monitoring/cost evidence above. Reuse existing platform metrics, alert rules and action groups where sufficient. Check guest filesystem capacity alarms against the shared disk; seek separate approval only if current monitoring cannot satisfy the collection or alert requirements. Coordinate test windows and log access with the VM operator, data/schema checks with the database owner, and workload/alert acceptance with the project owner. Frontend checks exercise the existing Nginx endpoints and do not depend on the redesign.

Local regression validation uses synthetic fixtures, an isolated in-memory handoff table, actual local subprocess deadline tests and mocked Node HTTP/configuration probes. No application service or external provider is contacted:

```powershell
python -B -m unittest discover -s infra/monitoring -p 'test_*.py' -v
python -B -c "import ast,pathlib; [ast.parse(p.read_text(encoding='utf-8')) for p in pathlib.Path('infra/monitoring').glob('*.py')]"
python -B -c "import sys,subprocess; sys.path.insert(0,'infra/monitoring'); import monitor; [subprocess.run(['node','--check'],input=script,text=True,check=True) for script in (monitor.HTTP,monitor.MODE)]"
git diff --check
```

## 13. D4 – Single-VM security audit and live acceptance preparation

Audit date 2026-12-21. Starting branch `feature/azure-cloud-deployment`, HEAD `9f00744ed2bfa077846f181a29caa174224ce68e` (committed D3), clean working tree. The review covers the existing restricted HTTPS deployment, Rule and optional Shadow modes, and the gated release workflow. No Azure access or runtime mutation was performed. Use three evidence levels: source inspection (S), locally executed checks (L), and previously recorded live acceptance (P). New live acceptance remains pending. Prior results apply to the revisions and test conditions documented in sections 10.2, 10.4 and 10.5. The source diff from `ae7ebdb` to the audit HEAD contains no Core application changes; the Core lockfile and one Shadow test changed. The HTTPS templates, renewal hook and proxy-trust code are unchanged from `9b10f0c`. Reuse prior evidence within those boundaries, and verify the actual running revision and configuration before relying on it.

The final academic demo remediation started from the same HEAD with this audit as the existing uncommitted documentation change. It limits application edits to fixed error diagnostics and adds synthetic security regressions. The deployed revision, release approval and current Azure configuration remain live acceptance items.

### 13.1. Requirement-to-evidence mapping

Primary requirements are [NFR21–NFR24 and NFR27–NFR28](../requirements/NFR-Logistics-Delivery-Platform.md), [BREQ-12–14](../requirements/BRD-Logistics-Delivery-Platform.md), [FR-COM-01–05/10](../requirements/FRD-Logistics-Delivery-Platform.md), the [Identity & Access requirements](../features/identity-access/requirements.md), [design](../features/identity-access/design.md), [tasks](../features/identity-access/tasks.md) and [TC-SEC-01–05](../testing/Test-Cases.md). The [system architecture](../architecture/System-Architecture.md) and [cloud decision](../architecture/Cloud-Deployment-Decision.md) establish the trust and deployment boundaries. Identity & Access explicitly excludes token issuance and [OpenAPI](../api/openapi.yaml) lacks `POST /api/v1/auth/login`, although `login.ts`, the frontend and local integration tests implement that operation. Record this contract/documentation discrepancy for the project and Core owners to adjudicate separately; login evidence here is from implementation and tests.

| Requirement / acceptance criteria | Audit baseline and demo remediation evidence | Remaining acceptance |
| --- | --- | --- |
| NFR21, FR-COM-01/02/05, IA-AC-01–04, TC-SEC-01/02 | **S/L** JWT verification in `tracking-auth.ts`, shipment/read/list/history/status/dispatch handlers and `geocoding-auth.ts`; HS256, UUID subject, active account and DB role. `geocoding-auth.test.ts`, `delivery-history.integration.ts`, `dispatch.integration.ts` and Core integration passed. **P** four synthetic roles and unauthorized HTTPS API in §§10.4–10.5. | Confirm deployed revisions, reject missing/invalid/expired tokens and inactive users using synthetic accounts. |
| NFR21/22; FR-COM-03/04/10; IA-AC-05–11, 16, 19–20; TC-SEC-02/03; FR-UC01/02/03/06 | **S/L** `shipments.integration.ts` (SM-AC-02/03, 07–10), `dispatch.integration.ts` (DP-AC-04/10), `status.integration.ts` (SS-AC-06, DE-F01), `delivery-history.integration.ts` (DH-AC-02/03/07/10/13), `geocoding.integration.ts` and `journey-tracking.integration.ts`; role, ownership, no unauthorized writes, safe history response. Prior Test Plan §12 records related passing integration evidence. | Exercise positive and negative role/object cases on approved synthetic data if runtime differs or before public release. Reverse geocoding disabled in cloud. |
| NFR21/22; FR-UC04/05, FR-COM-04/05/10; IA-AC-12–15, 19; TC-SEC-03/04 | **S/L** `tracking-auth.ts`, `gps-routes.ts`, `tracking-routes.ts`; the final `gps.integration.ts` and `tracking-updates.integration.ts` run passed JWT/ownership, immutable driver identity, nearby role, SSE expiry and account revocation cases, retry/DLQ, recovery and tracking broadcasts. **P** authenticated GPS/SSE and Rule ETA in §§10.4–10.5; four-role smoke. | Verify equivalent deployed revision/configuration and repeat approved synthetic security smoke before live acceptance. |
| Login and credential protection (NFR21/23, implemented login operation) | **S/L** `login.ts`, `login-limiter.ts`, `password.ts`, `account-provisioning.ts`; `login.test.ts`, `password.test.ts`, `provision-account.test.ts`, `login.integration.ts`, `account-provisioning.integration.ts` passed. **P** HTTPS login and forwarded-header identity check §10.4. | Live 429/Retry-After and Redis fail-closed evidence under controlled synthetic load, account provisioning/secret policy, and contract documentation decision. |
| NFR23 and IA-AC-17, TC-SEC-05 | **S/L** history/ignore/build/CI review §13.3, login/geocoding/provisioning error tests and history safe-log test. The audit demonstrated raw PostgreSQL error detail exposure; the demo remediation replaces affected logs with fixed diagnostic markers and tests synthetic errors (§13.4). | Verify the remediated image, protected runtime file permissions, credential quality, infrastructure log redaction/retention and actual artifact review. Partial live acceptance. |
| NFR24 and IA-AC-13 | **S/L** Terraform, HTTPS templates, Compose and release guard inspection; Terraform format/validate and four synthetic Compose combinations passed. **P** §10.4 TLS, renewal hook, restricted access, proxy spoof protection, CSP, private health; §10.5 isolated AI and read-only model. | Effective NSG and host listeners, SSH, TLS, protected files, Docker runtime inspection and independent outside-allowlist check. |
| NFR21, IA-AC-18, TC-SEC-04 | **S** frontend `auth-session.ts`, `TrackingMap.tsx`, `tracking-stream.ts` use Bearer header via fetch, and session token is held in application state. **P** HTTPS login and authenticated SSE §10.4. | Frontend owner verifies current build, session expiry/logout, no token persistence/URL and CSP/routing after redesign. |
| NFR25, NFR27/28 (security-related observability and operational controls) | **S/L** D3 §12, bounded container logs, private readiness, `infra/deploy/runtime.py`, `manifest.py` and `test_deploy.py`; existing redaction/manifest/drift tests passed locally. D4 fixed diagnostic markers retain D3 log count compatibility. | Verify protected diagnostics, safe deployed logs, retention and correlation through existing authorized structured data, exact runtime/digest, supply-chain gates, alert/recovery evidence in D3–D5. |

### 13.2. Prioritized findings and source review

Priority is based on practical exposure in the restricted single-VM deployment. P1 requires disposition before public release or publication as applicable. P2 is material hardening to plan with the responsible owner. P3 is a follow-up control or acceptance check. The demo remediation addresses the confirmed application log exposure. Shared infrastructure and frontend findings remain documented for the responsible owners.

| Priority | Finding and evidence | Proposed remediation / owner |
| --- | --- | --- |
| P1 | **F06 at runtime.** Core production lockfile now pins patched `semver` 7.8.6, while the representative cached older Core image still has 7.8.5. Deployed source-build image may predate the patch. | Security reviewer checks the exact candidate image, records F06 disposition before publication, and VM operator approves a separate digest rollout and verifies deployed version. See §13.3. |
| P1 | **Frontend/build and Nginx dependencies.** Frontend full npm graph has critical build/development advisories, and cached Nginx 1.27.5 falls in upstream advisory ranges. Restricted ingress lowers exposure but requests still reach the frontend proxy. | Frontend owner and release reviewer assess the exact versions/path reachability, update and retest under their own scope before candidate publication. VM operator checks host Nginx distro security package status. |
| P1 — remediated in source | **Sensitive error logging (NFR23/27).** The original `shipments.ts:230` emitted a PostgreSQL constraint failure's row detail with synthetic recipient and geographic data. Other Core, GPS and Outbox handlers printed raw error objects or messages. The demo remediation emits only fixed operation markers in those handlers. HTTPS access format omits URI and headers but retains client IP; HTTP/ACME and frontend Nginx default access/error logs can contain request paths/query strings and upstream errors. | Security reviewer checks the exact candidate and deployed image with synthetic failures. Operator restricts access to logs and verifies retention/rotation and Nginx, PostgreSQL and broker diagnostics independently. No production logs were read. |
| P2 | **Shared trust and credentials.** `compose.yaml`, GPS and Notification overlays use a shared PostgreSQL role (also used for DB initialization), broker credentials and root vhost `/`; GPS worker inherits JWT secret despite its narrower purpose. Redis uses unauthenticated private TCP. Main bridge is shared and egress-capable; a compromised service can reach peers. | Core/database/broker owners review least-privilege service identities, grants, broker permissions, Redis authentication/network segmentation and worker environment minimization. These require coordinated compatibility and migration/rollback decisions. |
| P2 | **Container/host defense in depth.** Core image uses `USER node`, AI uses UID 10001; frontend Nginx master uses image defaults. No privileged mode, host networking, Docker socket mounts or extra capabilities are declared. Default root FS is writable; no explicit cap-drop/no-new-privileges or CPU/memory/PID ceilings are set. Infrastructure images retain upstream startup users. Single VM shares disk and resources. | Operator verifies actual users, capabilities, seccomp/AppArmor, volume protections, and resource saturation. Agree limits from D3/D5 workload data and validate hardening in a separate change. Treat Docker socket/group access as root-equivalent. |
| P2 | **Build-context and secret hygiene gaps.** Root `.dockerignore` covers root env and AI artifacts; it does not explicitly exclude nested frontend `.env*`, generic keys/certs or Terraform state/plan files. Frontend Dockerfile copies its whole directory in build stage. Root Git ignore lacks generic key/certificate rules. Release builds use `git archive` of only selected tracked application trees and ignore file, reducing local-file exposure. | Operator uses reviewed clean archives only. Frontend/infra owners propose scoped recursive excludes and review public build-time variables (Vite values become client-visible). Keep state, plans, keys, env and model outside any build context. Secret-management policy and scoped ignore changes need separate review. |
| P2 | **Supply chain and repository controls.** Three application references are digest-bound by manifest and approved checksum, but Dockerfile base images and PostGIS/Redis/RabbitMQ infrastructure tags float; AI's direct requirements are pinned without fully locked/hashed transitives. GitHub settings are external, and manifest integrity depends on trusted reviewed run and checksum transfer. | Release reviewer records exact base/infra digests and transitive inventory, assesses upgrade/rebuild process, and verifies repository gates per §10.6. No additional signing service or scanner is required for current preparation. |
| P3 | **Ingress and browser hardening.** Terraform explicitly allows admin `/32` SSH then denies other SSH, controls HTTP and restricted HTTPS and denies other web traffic, associates NIC NSG before VM; secure boot/vTPM and password auth disabled. Azure default VNet allow applies to other ports; source validation alone cannot establish effective network exposure. HTTPS template verifies original and normalized authority, rejects unknown SNI, enforces TLS 1.2/1.3 and overwrites forwarded headers. Core trusts only verified dedicated gateway; private frontend proxy does not confer this trust. Health aliases denied at edge. CSP limits to self/data/blob with inline styles, no framing, no referrer; HSTS is absent. External OSRM routing is blocked by same-origin connect policy and frontend may require map/routing coordination. | VM operator records effective NSG/listeners and host SSH policy. Recheck authority, proxy spoofing, private health and browser rendering. Frontend owner tests routing and CSP with synthetic coordinates and reviews any external data transfer. Consider HSTS when HTTPS/public release policy is approved. |
| P3 | **JWT and login scope.** Login issues 30-minute HS256 JWT; most HTTP verifiers accept a correctly signed token without `exp` per IA design. Tracking caps stream lifetime at 15 minutes and rechecks authorization. Login uses Argon2id, bounded JSON (8 KiB), dummy verification, concurrency default 4, atomic Redis limits (5/account and 30/IP per 15 minutes), HMAC account keys, no-store, 429/Retry-After and fail-closed dependency errors. | Keep issuance controlled and secret strong; review legacy token expiry/revocation policy with Core owner before altering contract. Verify actual gateway peer, rate-limit thresholds and denied SSE under synthetic tests. |

### 13.3. Dependencies, repository history and publication evidence

Queries run on the audit date using public registries and package/version metadata. Advisory results are time-bounded; cached image inventories and source lockfiles are different evidence.

| Scope | Inventory / executed result | Disposition |
| --- | --- | --- |
| Core npm | 183 package-lock entries excluding root, 116 production. `npm.cmd audit --json --package-lock-only --ignore-scripts --no-fund --registry=https://registry.npmjs.org/` with and without `--omit=dev` returned exit 0 and zero advisories in both. `b029072ade5df73a622bbbacf36861c04c163227` is an ancestor of HEAD; sole Core semver lock entry is 7.8.6 (production). [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) confirms patched 7.x starts at 7.8.6. | F06 source remediation verified. Candidate and deployed image acceptance pending. |
| Representative cached Core | `logistics-core-api:local-demo-aaa18b4` (`2369a399bf51`), Linux/amd64, USER node; Node 22.24.0, Express 5.3.0, jsonwebtoken 9.0.3, semver 7.8.5. | Vulnerable semver version confirmed in older local cache. Do not approve this cache as a patched release. |
| Frontend npm (read-only owner handoff) | 254 lock entries, 6 production. React/React DOM 19.3.1, Leaflet 1.9.4, React Leaflet 5.0.0. Production-only audit exit 0, zero advisories. Full audit exit 1, **12 affected package entries (2 critical, 10 moderate)**. Direct Vite 8.3.5 ([GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)); transitive cross-spawn 7.0.6 ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), [GHSA-m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh), [GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f)); minimatch 10.2.6 ([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4)); semver 6.3.1 and 7.8.5; remaining propagated entries are eslint, typescript-eslint, @eslint/config-array and five @typescript-eslint packages (eslint-plugin, parser, type-utils, typescript-estree, utils). | Owner to remediate/adjudicate dev/build advisories and rerun full and production audit, lint, test, build and CSP checks on their branch. Vite patched range starts 8.3.7, cross-spawn 7.1.1, minimatch 11.0.8 for the listed advisories; select compatible versions after review. Build-time exposure matters for CI, including public fork PRs. No frontend files or packages changed. |
| Representative cached frontend | `logistics-frontend:local-demo-aaa18b4` (`56b627ece549`), Nginx 1.27.5 (Dockerfile uses `nginx:1.27-alpine`). Upstream [Nginx advisories](https://nginx.org/en/security_advisories.html) include CVE-2026-137663 and CVE-2026-141133 in this version range; configuration/module reachability and distro backports need verification. | Owner and operator check exact candidate and host builds against supported security-fixed releases. Neither a full OS image scan nor a host patch assessment was performed. |
| AI inference | Nine pinned direct requirements in `apps/ai-eta/requirements-inference.txt`; representative `logistics-ai-eta:c4.6.3a` (`1b054431d3ea`), Linux/amd64, USER app, 21 installed distributions. All nine cached direct versions match pins. OSV querybatch of 21 exact PyPI versions returned no matching advisory for the nine direct packages and 11 other distributions; pip 26.0.1 matched four GHSAs plus PYSEC aliases: GHSA-58qw-9mgm-455v, GHSA-jp4c-xjxw-mgf9, GHSA-qwm4-qh6w-59xr, GHSA-wf93-45jw-7689. [Example pip advisory](https://github.com/advisories/GHSA-qwm4-qh6w-59xr). | Review pip/build-chain exposure and update approved base/build tooling before publication. Inference network is internal and runtime does not install packages. Verify actual candidate transitive inventory, Python/base OS patch status, model checksum and read-only mount. No vulnerability scanner installed. |

**Secret exposure review.** Local `git rev-list --objects --all HEAD` and batched `git cat-file` inspected 800 distinct reachable text blobs (4 binary blobs excluded, no size exclusions above 5 MB), including historical/deleted files reachable from local refs. Patterns for private-key headers, common GitHub/AWS/Slack credentials and JWT shape returned zero matches. Broader credential-URI/assignment patterns returned 78/213 matches, respectively. Context review identified environment interpolation, placeholders, empty cloud example fields and CI/test fixtures. The seven initially unclassified matches were six empty cloud-example password/JWT fields across two historical blobs and one Notification environment/interpolation context. Tracked/historical secret-like filenames found only the three env examples (`.env.example`, `.env.cloud.example`, `apps/frontend/.env.example`). No likely live credential was established by this limited heuristic review. Raw values were suppressed; ignored local `.env` contents were excluded from the scan. Public remote-only refs, unreachable objects, forks, GitHub secret scanning alerts, historical artifacts and binary contents remain outside this result. Repository owner should review those surfaces and enable available secret scanning/push protection. Escalate any confirmed exposure for separately approved credential incident handling.

`git check-ignore` confirmed root and nested env files, Terraform tfvars/state/plan patterns are ignored. Example env files are intentionally versioned; generic key paths were not ignored. The release script builds only `git archive` content from the exact SHA, archives selected application directories, uses synthetic smoke data, uploads only the manifest in the publication job and authenticates to GHCR via stdin using a temporary Docker config deleted on exit. Live config is outside source at `/etc/logistics-delivery/cloud.env`; Compose injects credentials via container environment. Protect Docker access, root-managed release tree and state/journal, GHCR credentials, Nginx key/hook, Terraform state/plans/backups and frozen model. Never include rendered Compose, full Docker inspect, raw logs, SSH keys, password files, plan JSON or production payloads in artifacts or acceptance evidence.

**CI/CD review.** All external `uses:` in the four workflows are full 40-character commit pins and checkout disables credential persistence. Reusable workflows are same-revision local files; default permissions `contents: read` and PR triggers have no write publication grant. `azure-release.yml` requires the canonical repository, protected semantic version tag, non-forced/non-deleted push, exact SHA and main ancestry. Publish depends on CI/GPS/AI gates, environment approval and candidate smoke, with only `contents: read` and `packages: write`. Manifest validation checks size, duplicate keys, exact schema, full SHA, approved three repository/digest formats and frozen model identity; controller compares approved SHA-256, runtime baseline and image labels/platform, rejects drift and verifies/rolls back using retained references. SHA-256 binds approved bytes to the controller's input; preserve the independent approval record. Actual settings and package visibility remain repository-owner acceptance items (§10.6). Do not create a tag or publish as part of D4.

### 13.4. Local validation record

Initial audit evidence (committed baseline):

| Executed command / method | Result |
| --- | --- |
| `git status --short`, branch and HEAD, ancestry/diff review | Clean at start, D3 committed; F06 patch present. |
| `terraform -chdir=infra/terraform fmt -check -diff` and `terraform -chdir=infra/terraform validate -no-color` | PASS using existing installed provider; no plan or refresh. Initial sandbox execution denied, rerun locally succeeded. |
| `python -B infra/deploy/release-checks.py` | PASS, all four synthetic Rule/Shadow × private/HTTPS combinations. |
| `python -B -m unittest discover -s infra/deploy -v` | 49 tests, 48 passed, 1 platform-specific skip (Linux lock test). Includes manifest, port, network/mount, runtime privilege/resource drift and rollback guards. |
| `python -B -m unittest discover -s infra/monitoring -v` | 22/22 PASS including redacted failures and bounded output. |
| In `apps/core-api`: `node --import tsx --test test/login.test.ts test/password.test.ts test/geocoding-auth.test.ts test/provision-account.test.ts` | 19/19 PASS. Initial tsx invocation hit Windows sandbox user-info failure; rerun succeeded. |
| `npm.cmd run test:integration:auth`, `npm.cmd run test:integration:core` | 8/8 and 83/83 PASS, respectively, using new loopback-only local PostgreSQL/Redis cached images, synthetic schema/records and temporary RAM-backed storage. Containers stopped on completion. The constraint-error test confirmed the raw-log finding above. |
| `npm.cmd run test:integration:gps` preparation | BLOCKED before test execution during the initial audit. The subsequent disposable local PostgreSQL/Redis/RabbitMQ startup and readiness checks stalled; that attempt was cancelled. |
| Core and frontend npm lockfile audits, OSV package query, local cached image metadata/package checks and Git history patterns | Results in §13.3. Cached image probes used `--pull never --network none --read-only --cap-drop ALL` with no mounts. Registry queries used dependency metadata only. |

**Final demo remediation (2026-12-21, uncommitted on the same HEAD).**

- `shipments.ts`, `dispatch.ts`, `shipments-read.ts`, `shipments-list.ts` and `server.ts` emit fixed failure markers without passing the database/driver error object to `console.error`. `gps-routes.ts`, `gps-worker.ts` and `outbox-publisher.ts` also omit arbitrary error messages and objects, including startup/cycle/fatal errors. The existing D3 markers remain searchable. Authorization checks, HTTP responses including unique-conflict handling, SQL/rollback and connection release, GPS batch split/retry/DLQ and Outbox commit/retry semantics are preserved. Notification and AI Shadow business logic, stored Outbox failure messages and all deployment/runtime configuration remain unchanged.
- `test/security-logging.test.ts` exercises the real application HTTP routes with a synthetic PostgreSQL-shaped error containing private message, row detail, hint and query fields; it checks the eight failure responses and requires exactly one fixed log argument for each route. `shipments.integration.ts` checks a real PostgreSQL rejected-row constraint error, the existing 500 response and absence of writes. `gps.integration.ts` adds a synthetic failed worker DB login check and injects a data-class error with private message/detail for a single poison event using a temporary test-database trigger; it checks fixed logs while preserving healthy batch processing, retries across restart and dead-letter assertions. `outbox-publisher.test.ts` injects a database connection failure and checks its fixed log and shutdown cleanup. Synthetic sensitive fixture values are excluded from shared diagnostic output.

| Executed command in `apps/core-api` unless noted | Result |
| --- | --- |
| `node --import tsx --test test/security-logging.test.ts test/outbox-publisher.test.ts` | 21/21 PASS including sanitized HTTP and Outbox diagnostics. |
| `npm.cmd test` | 364/364 PASS, zero failures/skips, including Notification, Outbox, GPS-related logic, AI Shadow and new logging tests. |
| `npm.cmd run build` | PASS. |
| `npm.cmd run typecheck` | PASS (production and tools). |
| `npm.cmd run typecheck:integration:core` | PASS including modified GPS and Shipment integration tests. |
| `node --import tsx --test test/gps.integration.ts test/tracking-updates.integration.ts` | PASS, exit 0. Previously blocked GPS/SSE regressions now executed. Includes forged/expired/unsupported JWT, inactive account, object scope, immutable driver ID, SSE expiry/revocation and safe GPS failure logging. |
| `node --import tsx --test --test-concurrency=1 test/shipments.integration.ts test/dispatch.integration.ts test/status.integration.ts test/geocoding.integration.ts test/delivery-history.integration.ts test/journey-tracking.integration.ts` | PASS, exit 0. Includes actual rejected-row redaction, role/ownership, transaction rollback, replay, Outbox and ETA regressions. |
| `node --import tsx --test --test-concurrency=1 test/login.integration.ts test/account-provisioning.integration.ts` | PASS, exit 0. Login and provisioning regressions with PostgreSQL and Redis. |
| From repository root, `git -c core.whitespace=cr-at-eol diff --check` | PASS. Three existing tracked Core files use CRLF; plain `git diff --check` reports their CR on modified lines, so the whitespace check accepts tracked CRLF without changing Git settings or rewriting file endings. |

The integration rerun used three uniquely named disposable containers from cached `postgis/postgis:16-3.4`, `redis:7.4-alpine` and `rabbitmq:4-management` images (`--pull never`), with RAM-backed storage and exclusively the existing loopback test ports 55433, 56379 and 55672. Ports were checked before startup. Each container start was bounded to 45 seconds, followed by a 90-second protocol-readiness deadline (PostGIS query, Redis PING, AMQP authenticated channel open, individual probe deadline). Test-only CPU/memory bounds and RabbitMQ Erlang scheduler limits reduced local initialization load. The existing GPS and Core suites had 145-second outer deadlines, auth 60 seconds. The same synthetic accounts and test schema fixtures served only the local tests. All three containers were removed and the fixture-label inventory was empty after cleanup. No runtime Compose change or new permanent test tooling was needed.

The fixed diagnostics resolve the demonstrated application error-log exposure for the academic demo source. They retain operation-level markers without customer/location/credential fields. Broader production traceability, underlying database/broker/Nginx logs and historical log retention still require protected operational review. Review F06 against the exact candidate and deployed image, keep the earlier frontend/build and Nginx advisory handoff, and retain §13.2 hardening observations for their owners. Full OS image scanning and additional live/publication gates remain pending.

No new scanner or verification program is needed. `release-checks.py`, controller `verify`, D3 `monitor.py` and the existing D2.5 TLS gate supply most recurring checks. Host/NSG/GitHub controls are covered by the operator checklist below. Full image CVE scanning, frontend tests/build and live Azure checks were outside the local audit and remediation.

### 13.5. Live Azure security acceptance checklist (pending)

Run during an approved operator window. Record date, reviewed revision, deployed image digest/ID, mode, equivalent configuration identity and pass/fail/unknown per check. Record only safe metadata and aggregate results. Use the existing deployment and monitoring procedures; do not run a rollout, infrastructure plan/apply, credential rotation, restart or security setting change as part of these observations.

| Check / owner | Expected result and practical read-only evidence |
| --- | --- |
| Effective network policy / Azure operator | Independently inspect NIC and subnet effective NSG rules via Azure Portal effective security rules. Port 22 only approved admin `/32`; 80 only approved ACME/redirect; 443 only approved admin source. No public Core, DB, Redis, AMQP, management, frontend loopback, GPS worker or AI ports. Check default VNet allow and any additional effective rules, public IP and guest firewall. Repeat from allowlisted and separate non-allowlisted networks against approved host using connection/status only. |
| Host listeners and SSH / VM operator | In restricted SSH session, use `sudo ss -lntup`, `sudo sshd -t`, `sudo sshd -T` (also evaluate relevant `Match` contexts using `-C`), inspect only listener/expected authentication settings. Expect SSH key auth, password and keyboard-interactive disabled, root direct login disabled, approved users/keys only; inspect permissions of `authorized_keys` and membership of sudo/docker groups without key contents. Host Nginx 80/443 as approved, frontend 127.0.0.1:5173, no exposed private data/application ports. Confirm current package/security patch status for OS, Docker, OpenSSH, Nginx and Certbot. |
| TLS, authority and edge / VM operator | Use §10.3/10.4 positive and negative probes, `sudo nginx -t`, `systemctl is-enabled certbot.timer`, `systemctl list-timers certbot.timer`, TLS peer chain/hostname/expiry, inspect approved hook ownership/mode. Recheck TLS 1.2/1.3 and rejection of obsolete protocols/invalid SNI, HTTP 308 and ACME-only path, mismatched Host and absolute-form authority/port rejection, spoofed forwarding, no public `/health`, `/health/db`, `/api/v1/health` (404), authenticated SSE, CSP/Referrer-Policy/nosniff. Inspect config only in protected session. Current certificate/renewal status is read-only; the existing `--verify` renewal dry-run invokes reload and needs an approved active test window if prior D2.5 receipt is stale. |
| Protected files / VM and deployment operators | Use `sudo stat -c '%a %U:%G %h %F' -- <approved-path>` and `sudo namei -l <approved-path>` for env, root-owned controller/staged trees, `/var/lib/logistics-delivery` (0700), state/journal, credential stores, Nginx hook, resolved Certbot private key, TLS configuration/log directory and model (root-controlled, readable by UID 10001). Runtime env root-only (0600), parents not group/other writable, cert symlinks resolve to protected archive files; confirm stable unique high-entropy secrets against approved secret store without echoing them. Confirm state/plan/backups protected on operator workstation. |
| Runtime isolation / VM operator | Use existing section 10.6 controller `verify` where initialized and section 12 D3 snapshot. For existing source-built baseline, use section 10.3/10.5 checks with approved Compose layers. Inspect only selected Docker fields (ports, User, Privileged, CapAdd/CapDrop, SecurityOpt, read-only filesystem, PidMode, NetworkMode, mounts/volume names, memory/CPU/PIDs, logging driver/rotation); do not emit full inspection JSON. Inspect exact project network membership: main bridge for existing services, dedicated internal HTTPS edge bridge Core only, optional internal inference bridge Core+AI only. One loopback frontend publication; DB/Redis/RabbitMQ named volumes; no unexpected host bind, socket, host network or privilege; AI model read-only and non-root, no AI in Rule. Check actual settings for infra containers too, because controller's complete application privilege/resource comparison is scoped to application services. |
| Identity and logs / Core and VM owners | Repeat approved synthetic role/ownership/expiry/inactive/forged-role tests, login 429/Retry-After and proxy identity, GPS driver relationship and SSE revocation, verify no changes/events from denied writes. Confirm the deployed Core image contains the D4 fixed diagnostics. Follow §12.3 bounded log checks and inspect synthetic markers in protected session. NFR27 remains partial until live redaction, protected traceability and log retention/permissions are verified. |
| Publication / repository owner, frontend owner, security reviewer | Verify active `main` and `azure-v*` creation/update/deletion rulesets, required reviewers/CI and environment tag restrictions with no self-review, read-only fork PR, no secrets/write token on untrusted PR, private GHCR packages and pull-only VM access, action SHA pins, approved exact run/digest/manifest checksum. Obtain frontend dependency/CSP disposition, Core F06 exact candidate/deployed verification, AI pip/base image and OS advisory review. Record approvals separately before publication and VM rollout. |

D4 source audit and local acceptance preparation cover the reviewed baseline and the demo logging remediation. New live security acceptance, exact image verification, publication/public release approval and D3/D5 workload/recovery acceptance remain pending. Coordinate the frontend findings through its owner, production hardening through Core and database/broker owners, and host/NSG/TLS/repository settings through the respective operators.

## 14. D5.1 – Azure Blob artifact storage and D5.2 preparation

### 14.1. Storage infrastructure and authorized access

Review [the separate Terraform root](../../infra/terraform-storage/README.md) and [cloud deployment decision](../architecture/Cloud-Deployment-Decision.md) before provisioning. `logistics-stage-d-storage-rg` contains a single East Asia Standard LRS StorageV2 Hot account and two private containers. Its Terraform state is independent of the compute root. The Storage firewall allows only the approved public IPv4 egress of the operator workstation, with HTTPS/TLS 1.2 required, anonymous and Shared Key access disabled, and no trusted-service bypass. Use the existing SSH path for VM transfer and an interactive Entra Azure CLI session for Blob access. The VM is in the same region, where a public IP allowlist cannot authorize its direct Storage traffic. [Storage firewall limitations](https://learn.microsoft.com/en-us/azure/storage/common/storage-network-security-limitations)

Provisioning, firewall changes, role assignment and live transfers require the approved D5.2 window, Azure owner, VM operator and database owner. Confirm actual subscription, region, globally unique account name, provider registration, policy, budget and restricted state directory. The Azure owner grants the existing uploader `Storage Blob Data Contributor` at the appropriate individual container scope and retrieval-only operators `Storage Blob Data Reader`. Role assignment commands and validation are in the Terraform README. Retire temporary grants or workstation IP changes through the approved access process. [Entra authorization](https://learn.microsoft.com/en-us/azure/storage/blobs/assign-azure-role-data-access)

### 14.2. Protected operator workspace and artifact transfer

Run the reviewed `infra/storage/artifacts.py` with Python 3.11+, Azure CLI and OpenSSH on the approved workstation. Use an encrypted, local NTFS or Linux filesystem supporting hard links. Create a new private workspace per operation outside the repository and synchronized folders. On Linux use `umask 077` and `mktemp -d` in a protected local directory. On Windows use an encrypted volume and verify the directory DACL before writing any artifact. Example from PowerShell, assuming the operator's profile is on an approved encrypted filesystem.

```powershell
$workspace = Join-Path $env:LOCALAPPDATA ('logistics-artifacts-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $workspace -ErrorAction Stop | Out-Null
$operator = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
icacls $workspace /grant:r "${operator}:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Workspace grant failed' }
icacls $workspace /inheritance:r | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Workspace inheritance change failed' }
icacls $workspace
```

Confirm the owner and ACL allow only the authorized operator and approved system administrators, and newly created files inherit that ACL. Use a canonical real directory without reparse points. On POSIX the tool checks workspace ownership and denies group/other access. Windows ACL verification is an operator prerequisite. Protect the Azure CLI configuration/cache and Terraform state, avoid shell tracing, `--debug`, transcripts and raw command logs. Use the existing authenticated Azure CLI session (`az login` if expired), verify the selected tenant/subscription privately, and set `$subscription` and `$account` to the reviewed storage-root values. The transfer tool explicitly uses `--auth-mode login` and discards raw Azure CLI diagnostics. It validates account, subscription, kind and artifact identity before executing the CLI. It uses a private temporary subdirectory, checks bytes and SHA-256, performs a conditional non-overwriting block blob upload, downloads the stored blob for readback verification, and publishes a verified download under a new local filename atomically. A failed transfer can leave a remotely committed blob after a timeout or failed readback. Use a fresh download and verify the existing approved identity before deciding to retry. Do not rename mismatched content to bypass verification.

Backup names are derived from the UTC capture timestamp, SHA-256 and byte count as `backups/postgres/<YYYYMMDDTHHMMSSZ>/<sha256>-<bytes>.dump`. Record these values, the source environment, PostgreSQL/PostGIS version, approved release/schema revision and completion status in a separate protected operator record. Use the identity independently measured at the dump source for retrieval. Model names are `models/v2-mae/hgb-b-mae/<sha256>-<bytes>.joblib`, derived from the reviewed [inference configuration](../../apps/ai-eta/inference/config.py). The script accepts simple local `.dump` or `.joblib` filenames in the private workspace and derives the remote path itself. A different model requires the corresponding approved source revision. SHA-256 authenticates bytes against the independently approved identity. Preserve this record outside Blob Storage and restrict changes to it.

### 14.3. PostgreSQL/PostGIS backup and off-VM transfer

Perform a logical backup during an approved low-load window. Check free disk on VM and workstation (including temporary upload/readback copies) and confirm the operational PostgreSQL container, database and release with the database owner. Use the existing restricted SSH session on Ubuntu. In Bash, the following sequence selects exactly one running PostgreSQL container from the established cloud Compose project by label and creates a new private directory. It uses the database account already configured within that container and does not emit its password. Redirect diagnostics to the protected directory for inspection by the database owner if needed.

```bash
set -euo pipefail
umask 077
mapfile -t pg_ids < <(sudo docker ps --no-trunc \
  --filter label=com.docker.compose.project=logistics-delivery-cloud \
  --filter label=com.docker.compose.service=postgres --format '{{.ID}}')
test "${#pg_ids[@]}" -eq 1
pg="${pg_ids[0]}"
backup_dir=$(mktemp -d /var/tmp/logistics-backup.XXXXXXXX)
version=$(date -u +%Y%m%dT%H%M%SZ)
printf 'Private staging directory: %s\nVersion: %s\n' "$backup_dir" "$version"
sudo docker exec "$pg" sh -ec 'exec pg_dump --no-password --format=custom --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' \
  > "$backup_dir/db.dump" 2> "$backup_dir/dump.log"
sudo docker exec -i "$pg" pg_restore --list < "$backup_dir/db.dump" \
  > /dev/null 2> "$backup_dir/archive.log"
test -s "$backup_dir/db.dump"
sha256sum < "$backup_dir/db.dump"
stat -c 'Bytes: %s' "$backup_dir/db.dump"
```

Use the existing SSH host key trust and approved VM address. From the workstation's new private directory, confirm `db.dump` is absent and copy the exact VM file using SCP. `$vm`, `$remoteDir`, `$version`, `$sha` and `$bytes` are the approved SSH target, staging directory and independently recorded capture identity. Never copy the runtime env file or use PowerShell text redirection for the binary archive.

```powershell
if (Test-Path -LiteralPath (Join-Path $workspace 'db.dump')) { throw 'Destination exists' }
scp "${vm}:${remoteDir}/db.dump" (Join-Path $workspace 'db.dump')
if ($LASTEXITCODE -ne 0) { throw 'SCP failed' }
python -B infra/storage/artifacts.py upload backup --account $account --subscription $subscription --workspace $workspace --file db.dump --version $version --sha256 $sha --size $bytes
if ($LASTEXITCODE -ne 0) { throw 'Backup upload or readback failed' }
python -B infra/storage/artifacts.py download backup --account $account --subscription $subscription --workspace $workspace --file restore.dump --version $version --sha256 $sha --size $bytes
if ($LASTEXITCODE -ne 0) { throw 'Backup retrieval failed' }
```

Use the retrieved `restore.dump` for the isolated restore test. The custom dump covers a consistent logical snapshot of one PostgreSQL database, including schema, data and extension declarations. Cluster roles/passwords, server settings, WAL/PITR, Redis and RabbitMQ are separate recovery concerns. Keep controlled migration files and approved role/credential provisioning instructions available. Listing the archive confirms format readability. D5.2 must restore it and verify data/schema to establish recoverability.

For D5.2, arrange a quiesced-writer test window with the database owner if exact source-to-restore counts are required. Capture the same aggregate queries used in §14.5 on the source before the dump, using `psql -X -v ON_ERROR_STOP=1` with `PGOPTIONS='-c default_transaction_read_only=on'` inside the identified PostgreSQL container, and keep the protected result with the backup identity. If writes continue during capture, compare known synthetic test records and schema checks against the dump's snapshot and document the timing instead of asserting count equality.

### 14.4. Frozen AI ETA model

Obtain the approved `v2-mae/hgb-b-mae` artifact from the trusted model owner or approved protected VM path. Copy it into a new private workstation directory as `frozen.joblib` using the same restricted access and SCP precautions. The current inference config specifies 815,539 bytes and SHA-256 `81b7f01f3c094598d4e6409161a6c0939ba580a3acd30f15b4e6f0265416e5e9`. The transfer tool compares against that configuration without executing or deserializing the model.

```powershell
python -B infra/storage/artifacts.py upload model --account $account --subscription $subscription --workspace $workspace --file frozen.joblib
if ($LASTEXITCODE -ne 0) { throw 'Model upload or readback failed' }
python -B infra/storage/artifacts.py download model --account $account --subscription $subscription --workspace $workspace --file retrieved.joblib
if ($LASTEXITCODE -ne 0) { throw 'Model retrieval failed' }
```

For eventual VM recovery, create a fresh mode-0700 staging directory over SSH and SCP the retrieved model into that directory. Recheck `sha256sum` and `stat -c %s` on the VM against the independently approved inference config. The existing root-managed, read-only bind mount and UID 10001 access procedure (§10.1, §10.5 and §10.6) apply when separately approving a release. Stage a new protected versioned host path, preserving the deployed and rollback model paths. Verify `/readyz` in Shadow after authorized deployment.

### 14.5. D5.2 isolated restore rehearsal (pending execution)

Prefer a protected separate Linux Docker host/workstation with adequate disk and a trusted locally available `postgis/postgis:16-3.4` image matching the source's PostgreSQL/PostGIS version. A VM rehearsal requires explicit capacity and test-window approval. Transfer only the verified `restore.dump` to a fresh private directory on that host. Reconfirm the recorded SHA-256 and bytes after any transfer. Use a disposable Docker container with no networking, ports, Compose project, host mount or operational volume. Docker creates its own anonymous PostgreSQL volume and removes it when the isolated container stops. Local trust authentication is limited to this isolated test container. Keep logs (potentially containing database details) private. Set `approved_image` to the locally verified image ID, and `restore_file` to the verified unique file in the private workspace. Run the following in Bash after confirming backup identity and available space.

```bash
(
set -euo pipefail
umask 077
test -s "$restore_file"
test -n "$approved_image"
test_dir=$(mktemp -d /var/tmp/logistics-restore.XXXXXXXX)
printf 'Private restore diagnostics directory: %s\n' "$test_dir"
cid=$(sudo docker run --detach --rm --pull=never --network none \
  --label logistics.purpose=d5-isolated-restore \
  --log-driver none -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_USER=postgres -e POSTGRES_DB=postgres "$approved_image")
trap 'sudo docker stop "$cid" > /dev/null 2>&1 || true' EXIT
ready=false
for attempt in $(seq 1 60); do
  if sudo docker exec "$cid" sh -ec '[ "$(cat /proc/1/comm)" = postgres ] && pg_isready -U postgres -d postgres' > /dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 2
done
test "$ready" = true
sudo docker exec "$cid" createdb -U postgres --template=template0 restore_test \
  > "$test_dir/create.log" 2>&1
sudo docker exec -i "$cid" pg_restore -U postgres --dbname=restore_test \
  --no-owner --no-acl --exit-on-error --single-transaction < "$restore_file" \
  > "$test_dir/restore.log" 2>&1
sudo docker exec "$cid" psql -X -U postgres -d restore_test -v ON_ERROR_STOP=1 -At \
  -c "SELECT extversion FROM pg_extension WHERE extname='postgis';" \
  -c 'SELECT count(*) FROM public.shipments;' \
  -c 'SELECT count(*) FROM public.shipment_events;' \
  -c 'SELECT count(*) FROM public.driver_location_history;' \
  -c "SELECT count(*) FROM public.driver_location_history WHERE ST_SRID(location::geometry) <> 4326 OR GeometryType(location::geometry) <> 'POINT';" \
  > "$test_dir/checks.log" 2>&1
)
```

The container ID comes from the fresh `docker run`; all restore commands target that ID and the newly created `restore_test` database. Do not substitute a Compose service or operational database connection, use `--clean`, mount existing volumes or attach an existing network. Inspect the protected checks, compare expected counts and schema/migration objects for the recorded source snapshot, spatial extension and data checks (including representative synthetic shipment/GPS data and geometry/SRID checks), constraints/indexes and restore elapsed time. Use approved aggregates and record only pass/fail or safe counts in evidence. `pg_restore --no-owner --no-acl` intentionally exercises recovery into a disposable database with its own local role. An actual recovery requires separate role and permission restoration and validation. Stop the disposable container by its captured ID when verified or on failure (the EXIT trap covers normal shell exit). Confirm that the test container and anonymous volume have been removed before cleanup. Never restore into the operational database.

### 14.6. Retention, cleanup and cost

- Take a backup at least weekly while the demo environment is active, before material schema/release changes and before long deallocation. The database owner defines the recovery point and confirms the last verified backup remains within the 30-day window. For deallocation exceeding that window, obtain approval for extended retention or a protected independent retained copy before stopping. The lifecycle rule deletes only backup block blobs under `backups/postgres/` older than 30 days by modification time, including aged snapshots. Seven-day blob/container soft delete adds recovery time and billed bytes. Lifecycle processing is asynchronous, so regularly check age and capacity. [Azure lifecycle behavior](https://learn.microsoft.com/en-us/azure/storage/blobs/lifecycle-management-policy-faq)
- Keep the approved model and rollback versions as long as referenced. Review the exact blob name, SHA-256 and size, release references, verified independent copy and deletion approval before removing an obsolete model or exceptional backup. The default cleanup mechanism for backups is the lifecycle policy. For an individually approved exceptional deletion, retrieve the current ETag using `az storage blob show --account-name $account --subscription $subscription --container-name $approvedContainer --name $approvedBlob --auth-mode login --query properties.etag -o tsv` in the protected session and confirm the identity. Use `az storage blob delete` with the same exact account/container/name, `--auth-mode login --if-match $approvedEtag --only-show-errors --output none` only after approval. Avoid batch deletion, wildcard paths, container/account deletion and permanent-delete options. Soft-deleted blobs can be recovered during the seven-day window by the authorized owner. [Blob CLI](https://learn.microsoft.com/en-us/cli/azure/storage/blob) · [Soft delete](https://learn.microsoft.com/en-us/azure/storage/blobs/soft-delete-blob-overview)
- After successful verified upload/readback and retrieval, clear unnecessary workstation and VM staging files by their exact paths, including partial files, restricted diagnostics and isolated restore logs. Review the retained recovery copy and operational record before clearing a dump. Remove empty staging directories explicitly. Use encrypted local storage throughout, restrict logs and shell history, and never publish backups, model bytes, credentials, raw CLI/Docker output, full SQL or row payloads in Git or CI evidence.
- Reserve USD 2/month for initial demo artifact storage. At an illustrative USD 0.03/GiB-month, six retained 1 GiB backups cost USD 0.18/month of capacity and forty cost USD 1.20/month. Account for soft-deleted copies, read/write/list operations and transferred bytes (including VM-to-workstation SCP and upload readback). Azure's lifecycle policy has no separate fee. Confirm current East Asia pricing and actual charges before and during D5.2. The preexisting USD 25.25–29.45/month basic infrastructure estimate plus USD 2 gives USD 27.25–31.45 before remaining traffic, disk, registry and monitoring costs. Compare the total against NFR11 (USD 45/month) and available credit. [Official Blob pricing](https://azure.microsoft.com/en-us/pricing/details/storage/blobs/) · [Lifecycle billing](https://learn.microsoft.com/en-us/azure/storage/blobs/lifecycle-management-overview)

For example, after the backup and restore checks have been accepted, a VM operator can remove the exact generated dump and its two diagnostic files with `rm -- "$backup_dir/db.dump" "$backup_dir/dump.log" "$backup_dir/archive.log"`, then `rmdir -- "$backup_dir"` after confirming the directory is empty. On Windows, use `Remove-Item -LiteralPath (Join-Path $workspace 'db.dump')` and the equivalent for the specific retrieved copy, then remove the directory without recursion after confirming it is empty. Inspect any abandoned `transfer-*` subdirectory from a forcibly interrupted process and remove only its known staging files. Do not reuse or clean a directory containing an active transfer or another operator's artifacts.

### 14.7. Local and live acceptance evidence

Local verification uses the Terraform README commands and `python -B -m unittest discover -s infra/storage -p 'test_*.py' -v` with synthetic bytes and a fake Blob service. During D5.2, record an approved storage-only plan and independently verify the effective account kind/SKU, TLS, firewall and private container settings, Shared Key disabled, scoped RBAC and lifecycle/soft-delete settings. Verify login-based upload/download from an allowed external IP and rejection from an unapproved IP, rejection of anonymous and unauthorized principals, correct artifact identity and collision rejection for an existing exact blob name. Record the backup timestamp, size/checksum, validated download, isolated restore results and timing, model checksum/readiness evidence when deployed under separate approval, cleanup criteria and measured costs. D5.1 is local preparation. Azure resource provisioning, live Blob transfer, recovery and NFR acceptance remain pending.
