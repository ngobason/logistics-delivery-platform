# Bàn giao Frontend bốn vai trò

Báo cáo các lượt trước. Thay đổi mới nhất sau khi người dùng duyệt bổ sung Backend phục vụ UI được mô tả tại [UIUX-REVIEW.md](UIUX-REVIEW.md).

Nhánh: `feature/fe-upgrade`, bắt đầu từ `9ef4698`. Yêu cầu trực tiếp của người dùng về hoàn thiện Frontend; không tạo task nghiệp vụ mới, không sửa Backend, contract, database hoặc cấu hình Cloud. Commit trực tiếp trên nhánh này theo yêu cầu người dùng; chưa push.

## Điều chỉnh theo phản hồi về mục đích giao diện

- Sidebar chỉ còn một mục Theo dõi. Ba trạng thái Đang vận chuyển / Đã giao / Giao thất bại là tab trong cùng bảng, dùng bộ lọc/phân trang API hiện có; giữ URL, Back và quay lại chi tiết. Không lặp các thẻ thống kê của danh sách chung ở trang Theo dõi.
- Bỏ trang tài xế độc lập. Đường dẫn cũ `/drivers` chuyển về tab Tài xế khả dụng trong Điều phối. Tab tài xế chỉ hiển thị thông tin như chức năng gốc. Chọn tài xế và xác nhận phân công riêng trong từng vận đơn; không có lựa chọn tài xế chung hoặc điền sẵn nhiều đơn. Admin không có thao tác phân công.
- Điều phối gộp hàng chờ, tài xế, tổng số và làm mới trong cùng một khung có tab. Bỏ tiêu đề/mô tả đầu trang bị lặp và nhãn nhóm sidebar; giữ mã vận đơn, nhãn dữ liệu, form và tiêu đề vùng nội dung cần thiết.
- Tab hỗ trợ phím mũi tên/Home/End; mobile 320px hiển thị đủ nhãn. Đã xem ảnh tab Theo dõi và danh sách tài xế trên mobile, điều phối desktop; sửa thanh công cụ tạo vận đơn để tránh nút bị xuống dòng nhiều lần.
- Kiểm chứng lượt này: lint, build, 117 tests PASS; Chromium PASS tại bốn kích thước và cả bốn vai trò. Script kiểm tra lựa chọn tài xế riêng từng vận đơn, đổi tab không làm thay đổi lựa chọn và đổi tab theo dõi. Kiểm tra tài khoản ba kích thước cũng PASS. Dữ liệu trình duyệt là fixture, không thay Backend/Cloud.
- Điều chỉnh bổ sung theo giới hạn chỉ sửa giao diện: gỡ luồng chọn tài xế chung đã thêm; bỏ banner lựa chọn chung; trình bày mỗi vận đơn thành một hàng gọn trên desktop, với hành trình/người nhận bên trái và thời gian/lựa chọn phân công bên phải. Mobile xếp dọc; giữ các dữ liệu và hành vi API gốc.
- Thay đổi lượt này đang ở working tree của `feature/fe-upgrade`, chưa commit.

## Căn cứ và phạm vi

Giữ giao diện đã có cho Login, Navigation, Customer, Driver, Dispatcher, Admin, Shipment Detail, Tracking, History và tài khoản. Đối chiếu các spec Identity & Access, Shipment Management, Dispatch, Shipment Status, Live Tracking, Delivery History, ETA Estimation và OpenAPI hiện hành. Các liên kết chính: IA-TASK-08 (Bearer/quyền), LT frontend/SSE (LT-REQ-11/12, LT-AC-11/13), ETA-TASK-08 (tuyến tham khảo), SS-REQ-01/02/03/05/09 (lệnh cập nhật trạng thái). Không thay state machine hoặc quyền API.

## Thay đổi

- Customer/Dispatcher: tọa độ hai điểm nhập được, kiểm tra rỗng/phạm vi, tự mở phần tọa độ và focus khi lỗi. Tọa độ chưa hợp lệ không được đưa vào Leaflet/geocoding; địa chỉ thủ công vẫn dùng được khi geocoding trả 503.
- Bản đồ tạo đơn/tracking có thông báo khi tile lỗi hoặc bị chặn. Tracking vẫn hiển thị tọa độ dạng chữ. Khi trình duyệt báo CSP chặn OSRM, ngừng tự gọi lặp dịch vụ đó trong lượt theo dõi hiện tại; GPS/SSE và ETA Backend tiếp tục độc lập.
- Admin: thêm thao tác trạng thái ở chi tiết theo quyền API đã có. Chỉ đưa ra bước chuyển tiếp hợp lệ, xác nhận trước gửi, yêu cầu lý do giao thất bại, giữ `expectedVersion` và body/key khi retry không rõ kết quả. 409 tải lại dữ liệu và thông báo; thành công đọc lại ETA thay vì dùng ETA trong command response. Customer/Dispatcher không thấy các nút này.
- Khi stream, journey, history hoặc refresh chi tiết báo mất quyền/không còn tài nguyên: gỡ dữ liệu liên quan, dừng stream/journey, không để phản hồi cũ dựng lại GPS. Driver cũng gỡ thẻ vận đơn mất quyền và vô hiệu hóa list response đang chờ.
- Tránh request ban đầu trùng trong StrictMode ở danh sách/hàng chờ/tài xế/SSE. Gom refresh chi tiết do thay đổi version và ETA cùng lượt. History có nút thử lại; nhãn số điểm GPS dùng tiếng Việt; thẻ Driver xử lý mã dài trên mobile.
- Giữ JWT trong bộ nhớ và Authorization header hiện hành; không thêm lưu token vào browser storage.

## File chính

`src/App.tsx`, `CreateShipmentForm.tsx`, `LocationPicker.tsx`, `TrackingMap.tsx`, `ShipmentHistory.tsx`, `DriverDashboard.tsx`/CSS, `ShipmentStatusActions.tsx`, `shipment-data.ts`, `use-dispatch-data.ts`, `use-delivery-route.ts`, `GpsJourneyPanel.tsx`; các test tương ứng và `scripts/verify-ui.cjs`.

## Kiểm chứng của lượt trước

Chạy tại `apps/frontend` với dependencies đã có sẵn; không thay dependency hoặc lockfile.

| Lệnh | Kết quả |
|---|---|
| `npm test` | PASS: 17 file, 113 tests |
| `npm run lint` | PASS |
| `npm run build` | PASS: TypeScript và Vite production |
| `node scripts/verify-ui.cjs` | PASS: màn hình chung tại 1440×900, 1366×768, 390×844, 320×844; cả bốn vai trò tại 1366×768 và 320×844 |
| `node scripts/verify-account.cjs` | PASS: 1366×768, 390×844, 320×844 |

Test bổ sung kiểm tra retry idempotency/lý do/409/403/404, mất quyền SSE/journey, hủy request song song, StrictMode, tọa độ rỗng/vượt giới hạn, geocoding 503, tile lỗi, CSP và stale routing response. Chromium kiểm tra điều hướng/chi tiết/history/thao tác theo role; mô phỏng CSP chặn tile và geocoding 503 cho Customer/Dispatcher; không tràn ngang. Đã xem ảnh Admin desktop, Driver mobile và nhập tọa độ Customer mobile. Bằng chứng fixture nằm ở `artifacts/ui/` (không đưa vào Git).

## Cloud: giới hạn và quyết định còn lại

- **Health badge Offline:** source tại `9ef4698` không có health badge hoặc request health trong UI hiện tại. `nginx.conf` của Frontend trả `200 text/plain` tại `/health`, trong khi Vite proxy và Core API có cách trả health khác. Chưa đủ bằng chứng để kết luận nguyên nhân badge trên bản Cloud; cần đối chiếu phiên bản triển khai và response thực tế. Không gắn nhãn Backend offline dựa vào việc parse JSON của health Frontend thất bại.
- **Geocoding disabled:** UI xử lý 503 bằng đường nhập thủ công. Việc bật provider/credential/quota cần quyết định riêng của người dùng; chưa bật.
- **OSM/OSRM bị CSP chặn:** đã xử lý dự phòng phía UI, chưa mở CSP hoặc dựng proxy vòng qua chính sách. Nếu muốn hiển thị nền bản đồ/tuyến trên Cloud, cần duyệt nguồn ảnh/kết nối được phép theo chính sách triển khai; việc đó chưa thực hiện.
- Chưa thử E2E Cloud với API thật, thiết bị GPS thật, geocoding/OSRM thật hoặc SSE kéo dài. Test trình duyệt dùng fixture; không phải bằng chứng đã nghiệm thu môi trường Cloud. Không chạy kiểm thử Backend vì không thay Backend.
