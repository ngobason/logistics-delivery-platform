# Logistics & Delivery Platform – Hướng dẫn AI Coding Agent

## Phạm vi dự án

Dự án sử dụng Node.js/TypeScript, Express, PostgreSQL/PostGIS, Redis, RabbitMQ, React/Vite và Docker Compose. Core Backend xử lý nghiệp vụ vận đơn theo hướng Modular Monolith; các xử lý bất đồng bộ sử dụng Worker. Không tự chuyển kiến trúc sang microservices hoặc thay đổi công nghệ chỉ vì thuận tiện khi thực hiện task.

## Nguồn căn cứ và thứ tự làm việc

1. Đọc `docs/features/<feature>/requirements.md` để xác định hành vi và Acceptance Criteria.
2. Đọc `docs/features/<feature>/design.md` để xác định giải pháp kỹ thuật, dữ liệu, API/Event và ranh giới module.
3. Đọc `docs/features/<feature>/tasks.md` để xác định đúng task được giao và các phép kiểm chứng.
4. Đối chiếu trực tiếp mã nguồn, tests, migration và các hợp đồng liên quan trong **nhánh đang làm việc**. Không coi tài liệu là bằng chứng chức năng đã được viết code; không coi sự tồn tại của code là bằng chứng đã vượt kiểm thử.
5. Chỉ thực hiện task hoặc phạm vi mà người dùng chỉ định. Nếu yêu cầu là khảo sát/đánh giá, chỉ báo cáo, không sửa file.

Nguồn yêu cầu nghiệp vụ: `docs/requirements/BRD-Logistics-Delivery-Platform.md`, `docs/requirements/FRD-Logistics-Delivery-Platform.md`, `docs/requirements/NFR-Logistics-Delivery-Platform.md`. Nguồn thiết kế toàn hệ thống: `docs/architecture/System-Architecture.md`. Nguồn hợp đồng kỹ thuật: `docs/api/openapi.yaml`, `docs/api/event-contract.md`, `docs/database/schema.dbml` và `database/migrations/`. Tham chiếu các nguồn này khi task tác động tới giao diện hoặc dữ liệu tương ứng.

**Nếu các nguồn mâu thuẫn:** xác định chính xác đường dẫn, biểu hiện và ảnh hưởng; đề xuất phương án; yêu cầu quyết định của người dùng trước khi thay đổi contract hoặc nghiệp vụ. Không tự ý lấy code hay tài liệu làm nguồn ưu tiên tuyệt đối để sửa bên còn lại.

## Quy trình thực hiện một task

1. Xác nhận task ID, yêu cầu/Acceptance Criteria, các phụ thuộc và file dự kiến tác động.
2. Kiểm tra `git status --short`, tên nhánh và code/test hiện có; không ghi đè sửa đổi của người khác.
3. Xác định phần đã tồn tại, phần còn thiếu và lỗi cụ thể. Không viết lại code đã đáp ứng yêu cầu.
4. Nêu kế hoạch thay đổi tối thiểu, các file dự định sửa và cách kiểm thử. Với thay đổi hợp đồng hoặc dữ liệu phải xin phép trước.
5. Chỉnh sửa trong phạm vi task, thêm/chỉnh sửa tests phù hợp; tránh thay đổi module không liên quan.
6. Chạy các lệnh kiểm tra thực sự khả dụng; báo cáo chính xác lệnh nào PASS/FAIL/chưa chạy và vì sao.
7. Báo cáo kết quả: task ID, yêu cầu/AC đáp ứng, file đã thay đổi, hành vi trước/sau, tests, rủi ro còn lại. Không tự commit, push hoặc merge trừ khi được yêu cầu.

## Giới hạn bắt buộc

- Không tự thêm endpoint, thuộc tính request/response, routing key, enum trạng thái, bảng/cột/index, quyền RBAC hoặc Use Case ngoài đặc tả.
- Không sửa `docs/api/openapi.yaml`, `docs/api/event-contract.md`, `database/migrations/`, `docs/database/schema.dbml` hay interface công khai nếu chưa có quyết định thay đổi contract.
- Không thay đổi state machine, `Idempotency-Key`, `expectedVersion`, Transactional Outbox, thứ tự ACK/COMMIT hoặc cơ chế phân quyền đối tượng nếu không có yêu cầu được duyệt.
- Không đưa thông tin nhạy cảm, token, `.env`, private key hoặc dữ liệu cá nhân thật vào code, tài liệu hay output kiểm thử. Dùng `.env.example` với giá trị giả khi cần mô tả cấu hình.
- Không tự đổi cấu trúc source hoặc chuyển file sang thư mục feature mới nếu task không yêu cầu refactor.
- Không đánh dấu test PASS nếu chưa chạy và không gán tình trạng hoàn thành vào các tài liệu đặc tả (`requirements.md`, `design.md`).
- GPS/Tracking có thể tồn tại ở nhánh riêng. Trước khi sửa file như `tracking-routes.ts`, phải kiểm tra nó có ở nhánh hiện hành; không tạo lại hoặc cherry-pick tùy ý.

## Lệnh kiểm tra của repository

Thực hiện tại đúng thư mục, dùng PowerShell hoặc terminal thích hợp trên Windows:

```powershell
cd apps/core-api
npm ci
npm run build
npm test
```

`npm test` của Core API hiện chạy `test/*.test.ts`; nó **không mặc nhiên bao phủ** đầy đủ Shipment/Dispatch, GPS integration hoặc E2E. Bài test tích hợp riêng cần môi trường PostgreSQL/Redis/RabbitMQ và lệnh chạy phù hợp với test được tạo, chẳng hạn `npx tsx --test test/shipments.integration.ts`.

```powershell
cd apps/frontend
npm ci
npm run lint
npm run build
```

Không chạy lệnh phá hủy dữ liệu như `docker compose down -v`, `git reset --hard` hay xóa volume nếu không được phép. Khi kiểm thử yêu cầu cơ sở dữ liệu, dùng test DB riêng và không tái sử dụng dữ liệu thật.

## Quy tắc chất lượng spec

- `requirements.md`: mô tả hành vi và Acceptance Criteria kiểm thử được (Given–When–Then), có mã liên kết tới FRD.
- `design.md`: mô tả kiến trúc chi tiết, hợp đồng, dữ liệu, transaction, lỗi và ranh giới chức năng. Không thêm quyết định thiết kế mới không có căn cứ.
- `tasks.md`: gồm task ID, yêu cầu, AC, phụ thuộc, file liên quan, bước thực hiện, phép kiểm thử và điều kiện hoàn thành. Tasks là hướng dẫn triển khai, **không phải bảng báo cáo tiến độ**.
- Khi thay đổi một spec, phải rà soát ảnh hưởng tới hai spec còn lại và hợp đồng chung; không sao chép lại toàn bộ nội dung FRD/OpenAPI vào feature.
