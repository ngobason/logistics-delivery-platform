# Bàn giao giao diện cổng vận hành LMS

Phạm vi: thiết kế lại giao diện theo yêu cầu trực tiếp của người dùng, căn cứ mã nguồn `main` tại `5827c9f`. Phần giao diện không tạo task ID trong spec. Các yêu cầu bổ sung sau đó gồm tài khoản cá nhân (`IA-TASK-11`, đã duyệt API/backend), sửa cách mô tả lịch sử và script tạo dữ liệu demo local. Không sửa file migration hoặc cấu hình dịch vụ.

## Các màn hình

- Đăng nhập hai cột, minh họa kiện hàng SVG, logo/favicon mới, hiện/ẩn mật khẩu; mobile chỉ có logo và form. Giữ phiên trong bộ nhớ, autocomplete, chống gửi trùng, hết phiên và lỗi an toàn.
- Khung LMS: sidebar navy 240px/72px, topbar, tên/vai trò tiếng Việt, điều hướng hash có Back và bảo vệ đường dẫn theo vai trò. Mobile có drawer, backdrop, Escape, giữ/trả focus; tablet mặc định thu gọn.
- Tổng quan của Dispatcher/Admin: tổng lấy từ API, hàng chờ và tài xế dùng chung với Điều phối, hai đơn chờ, hai tài xế, bốn vận đơn gần đây. Admin chỉ xem; Customer/Driver không gọi API tài xế/điều phối.
- Danh sách sáu cột, lọc/phân trang phía máy chủ, chỉ số ghi rõ phạm vi trang. Lối tắt trạng thái dùng cùng danh sách. Mobile chuyển thành từng đơn; mã dài được xuống dòng.
- Chi tiết thành trang riêng: quay lại bộ lọc/trang/vị trí, ETA và cảnh báo, thông tin giao nhận, timeline, tracking và GPS journey. Rời chi tiết hủy stream; thu/mở sidebar không mở lại stream.
- Tạo đơn: hai cột, UUID khách hàng cho Dispatcher, một bản đồ có hai ghim khác hình dạng/nhãn, tọa độ thu gọn, lỗi sát trường và focus lỗi đầu. Giữ nhập địa chỉ thủ công khi geocoding lỗi; bỏ qua kết quả tra cứu cũ. Giữ body/Idempotency-Key khi retry. Bản nháp giữ khi chuyển màn; cảnh báo khi hủy/đăng xuất/rời trang.
- Điều phối: hai thẻ mỗi hàng trên desktop, một thẻ trên mobile, đủ trang tài xế, chọn và xác nhận phân công. Giữ expectedVersion, khóa retry, xử lý 409; thành công làm mới badge/tổng quan/danh sách. Tài xế khả dụng là danh sách chỉ xem, có phân trang.
- Driver giữ màn thao tác trạng thái/GPS hiện có và có menu danh sách/chi tiết được giao.
- Tài khoản cá nhân mở từ avatar hoặc cuối sidebar: sửa họ tên/số điện thoại, xem email/vai trò, đổi mật khẩu bằng mật khẩu hiện tại. Tên topbar cập nhật mà không hủy phiên; chỉ được sửa chính JWT subject.
- Lịch sử vận đơn mô tả từng loại sự kiện thay vì hiển thị “— → —” khi không có chuyển trạng thái. Giữ phân trang, thời gian và số sự kiện.

## Kiểm chứng

Chạy tại `apps/frontend`:

| Lệnh | Kết quả cuối |
|---|---|
| `npm ci` | PASS, sau khi dừng Vite để giải phóng thư viện native bị Windows khóa |
| `npm run lint` | PASS |
| `npm test` | PASS: 14 file, 97 tests |
| `npm run build` | PASS: TypeScript và Vite production |
| `node scripts/verify-ui.cjs` | PASS: Chromium với fixture, 1440×900, 1366×768, 390×844, 320×844 |
| `git diff --check` | PASS |

Core API: `npm run build`, `npm test` (370 tests), `npm run typecheck`, `npm run typecheck:integration:core` và `npx tsx --test test/account.integration.ts` đều PASS trong lượt kiểm chứng tương ứng. Integration tài khoản dùng PostgreSQL/PostGIS test riêng, gồm kiểm tra hai yêu cầu đổi mật khẩu đồng thời. Script `node scripts/verify-account.cjs` PASS tại 1366×768, 390×844 và 320×844 với browser fixture.

Vitest giữ các assertion nghiệp vụ hiện có và bổ sung: quyền bốn vai trò/đường dẫn trực tiếp; chuyển màn; tổng API; không mount bản đồ/form khi vào Tổng quan lần đầu; giữ form/chọn tài xế khi thu menu hoặc chuyển màn; retry tạo/phân công; badge sau phân công; lọc một lần và bỏ phản hồi cũ; Back và quay lại bộ lọc trực tiếp; cảnh báo bỏ bản nháp; đổi ghim nhanh; thu sidebar không reconnect tracking.

Kiểm chứng Chromium: đăng nhập, sidebar mở/thu, menu mobile và focus, tổng quan, danh sách, chi tiết, tạo, điều phối, mã dài, rỗng, đang tải và lỗi. Không tràn ngang ở bốn kích thước. 1366×768 thấy đủ hai đơn hàng chờ/hai tài xế và ít nhất hai hàng gần đây; danh sách thấy ít nhất bốn hàng. Đã chụp, xem và chỉnh lại khoảng cách, cột Xem, bản đồ hai ghim, vị trí chụp toàn trang và nút tạo ở 320px.

## Ảnh và cách chạy lại

Ảnh được lưu local, không đưa vào Git, toàn bộ dữ liệu trong ảnh là fixture ở tầng trình duyệt:

- [Đăng nhập desktop](artifacts/ui/login-1440x900.png)
- [Tổng quan 1366×768](artifacts/ui/overview-1366x768.png)
- [Sidebar thu gọn](artifacts/ui/overview-collapsed-1366x768.png)
- [Menu mobile](artifacts/ui/menu-390x844.png)
- [Danh sách desktop](artifacts/ui/shipments-1366x768.png)
- [Danh sách mobile](artifacts/ui/shipments-390x844.png)
- [Tạo đơn desktop](artifacts/ui/create-1440x900.png)
- [Tạo đơn 320px](artifacts/ui/create-320x844.png)
- [Điều phối desktop](artifacts/ui/dispatch-1366x768.png)
- [Chi tiết mobile](artifacts/ui/detail-390x844.png)

Các ảnh khác và kết quả ma trận nằm trong `artifacts/ui/`. Chạy Vite bằng `npm run dev -- --host 127.0.0.1 --strictPort`, sau đó chạy script Chromium. Script dùng Playwright đã có ở `apps/core-api/node_modules`; cần Chromium đã cài. Không cài UI library mới, không gọi DB. Map tiles trong kiểm thử cũng được thay bằng fixture.

## File thay đổi

- Khung/điều hướng/dữ liệu: `src/App.tsx`, `src/WorkspaceShell.tsx`, `src/shipment-data.ts`, `src/use-dispatch-data.ts`, `src/ShipmentTable.tsx`.
- Thành phần nghiệp vụ: `src/LoginForm.tsx`, `src/CreateShipmentForm.tsx`, `src/LocationPicker.tsx`, `src/DispatcherDashboard.tsx`, `src/DriverDashboard.tsx`, `src/TrackingMap.tsx`, `src/MapResize.tsx`, `src/EtaDisplay.tsx`.
- Giao diện/nhãn: `src/ui.tsx`, `src/ui-format.ts`, `src/index.css`, `src/App.css`, `src/DispatcherDashboard.css`, `src/ShipmentDeliveryAssessment.css`, `index.html`, `public/favicon.svg`.
- Kiểm thử: `src/App.test.tsx`, `src/App.navigation.test.tsx`, `src/CreateShipmentForm.test.tsx`, `src/LocationPicker.test.tsx`, `src/EtaDisplay.test.tsx`, `src/test/setup.ts`, `scripts/verify-ui.cjs`.
- Bằng chứng: `.gitignore` bỏ qua `artifacts/`, tài liệu bàn giao này.
- Bổ sung tài khoản: `src/AccountPage.tsx`, `AccountPage.css`, `AccountPage.test.tsx`, `scripts/verify-account.cjs`; Core API `src/account.ts`, đăng ký/cleanup trong `server.ts`, `test/account.test.ts`, `test/account.integration.ts`, `tsconfig.integration.json`; OpenAPI và ba spec Identity & Access.
- Bổ sung lịch sử: `src/ShipmentHistory.tsx`, `ShipmentHistory.test.tsx`. Script dữ liệu: `apps/core-api/scripts/seed-ui-demo.ts`.

## Dữ liệu demo local

Chạy tại `apps/core-api`, với database local đã áp dụng các migration hiện có 001–005 và Core API đang chạy:

```powershell
npm run worker:gps
# Terminal khác:
npx tsx scripts/seed-ui-demo.ts --local --live-minutes 30
```

Script tạo 18 vận đơn đủ sáu trạng thái qua API nghiệp vụ, hai khách hàng và 14 tài xế giả; sau phân công có năm tài xế mẫu khả dụng. Bốn vận đơn đang vận chuyển có GPS mô phỏng được cập nhật mỗi 10 giây tối đa 30 phút. Không reset tài khoản/dữ liệu sẵn có; các lệnh tạo có idempotency key cố định để tránh nhân đôi vận đơn khi chạy lại. Các bước còn dang dở do lỗi giữa chừng cần được kiểm tra trước khi tiếp tục. Script không tự áp dụng migration hoặc in JWT/credential. Dữ liệu, manifest trong `reports/` và ảnh local không được đưa vào Git.

## Giới hạn và điểm cần lưu ý

- Bộ ảnh và kiểm thử Chromium dùng fixture của Dispatcher. Quyền cả bốn vai trò được kiểm tra bằng Vitest; chưa thực hiện E2E với API thật cho tạo/gán, GPS thiết bị thật, SSE liên tục, OSRM hoặc nhà cung cấp geocoding. Chưa chứng nhận WCAG AA bằng audit đầy đủ hay kiểm thử trình đọc màn hình thật; đã kiểm tra nhãn, focus, Escape và thao tác bàn phím trong phạm vi nêu trên.
- `npm ci` cảnh báo Node 24.11.1 thấp hơn engine mà jsdom 31 khai báo và audit báo 12 vulnerabilities (10 moderate, 2 critical). Các lệnh kiểm tra ở trên vẫn chạy thành công; không đổi dependency/lockfile trong yêu cầu giao diện này.
- `docs/features/identity-access/requirements.md` phần phạm vi và `design.md` vẫn mô tả token thử nghiệm/chưa có đăng nhập, trong khi mã ở mốc tham chiếu đã có `LoginForm.tsx` và `auth-session.ts`. Theo yêu cầu người dùng, giữ hành vi mã hiện tại; không sửa spec hoặc contract để giải quyết điểm lệch này.
