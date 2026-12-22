# Rà soát UI/UX toàn ứng dụng và tìm kiếm phân trang

Phạm vi được người dùng duyệt: cải thiện UI/UX toàn app; được bổ sung Backend cần thiết cho UI, giữ nguyên các chức năng core theo tài liệu. Nhánh `feature/fe-upgrade`, chưa commit/push lượt này. Báo cáo này tiếp nối và thay thế các mô tả giao diện đã thay đổi trong `FE-ROLE-POLISH.md`.

## Tham chiếu sản phẩm

Đã đọc tài liệu chính thức, không tuyên bố đã đăng nhập hoặc vận hành các sản phẩm này:

- [GrabExpress — cập nhật giao diện chuyến xe](https://www.grab.com/vn/en/blog/driver/grabexpress-capnhat/): tài liệu năm 2023 mô tả xem chi tiết tuyến đường, mở thông tin đúng điểm giao và nhóm lịch sử. Áp dụng ngữ cảnh và trình tự thao tác; không thêm đổi lộ trình/ghép đơn vào nghiệp vụ dự án.
- [SPX — trang công khai](https://spx.vn/vi): tra cứu bằng mã đơn và các lối vào tạo đơn rõ mục đích. Áp dụng đường vào theo tác vụ; không tuyên bố đã xem dashboard điều phối sau đăng nhập.
- [J&T — hướng dẫn app và website](https://jntexpress.vn/bai-viet/huong-dan-len-don-app-va-website-cho-khach-moi): hướng dẫn năm 2022 theo trình tự Đơn hàng của tôi → Tạo đơn → nhập thông tin → xác nhận. Áp dụng bố cục theo bước; không thêm lưu nháp phía server/COD hay dịch vụ của J&T.

- [Bringg — Assign a Different Driver](https://help.bringg.com/docs/assign-a-different-driver-for-orders-on-a-planned-route): chọn đúng đơn, tìm tài xế bằng thanh tìm kiếm và giữ ngữ cảnh đơn trong cửa sổ chọn. Áp dụng phần tìm/chọn theo ngữ cảnh; không sao chép logic team, skills, route hoặc reassignment của Bringg.
- [Onfleet — Filters and Search](https://support.onfleet.com/hc/en-us/articles/360023910071-Filters-and-Search): tìm và lọc dữ liệu vận hành. Áp dụng tìm kiếm có phạm vi và kết hợp phân trang/trạng thái.
- [Onfleet — Table View](https://onfleet.com/blog/the-new-onfleet-table-view/): trình bày danh sách cho lượng dữ liệu lớn và đặt thao tác gần dữ liệu. Giữ dữ liệu/trạng thái gốc của dự án; không thêm bulk assignment/optimization.

## Rà soát từng màn hình

Điều chỉnh tiếp theo theo phản hồi người dùng: các section Tổng quan, Tạo vận đơn, Chi tiết/Tracking/History, Điều phối, Việc của tôi và Tài khoản xếp dọc. Trường dữ liệu của từng vận đơn cũng đọc từ trên xuống. Các bộ đếm tóm tắt, thanh công cụ và điều hướng vẫn là nhóm thao tác gọn.

`DP-DETAIL-TASK`: hồ sơ tài xế mở được từ preview Tổng quan, danh sách và hộp chọn. API đọc riêng lấy trạng thái thật, cập nhật hồ sơ, công việc active và đếm kết quả; không gọi provider hoặc sửa schema/availability. Người dùng đã xác nhận điều phối viên tự xem dữ liệu để quyết định, không thêm duyệt tài xế. Có giải thích rõ AVAILABLE không phải điểm chất lượng/GPS online; thống kê theo driver_id hiện tại, không giả làm lịch sử mọi lần phân công. Mở hồ sơ không tự chọn/phân công; refresh không giữ dữ liệu cũ khi bị từ chối.

| Màn hình | Vấn đề/cách xử lý |
|---|---|
| Login | Giữ form rõ ràng, hiện/ẩn mật khẩu, autocomplete, loading/error và session trong bộ nhớ. Không tạo cơ chế lưu JWT mới. Kiểm tra cùng các màn khác trên desktop/mobile. |
| Navigation bốn vai trò | Một mục Theo dõi với ba tab trạng thái; gỡ tiêu đề/mô tả đầu trang bị lặp; giữ đường dẫn, Back, điều hướng theo quyền và khôi phục danh sách. |
| Tổng quan Dispatcher/Admin | Tổng lấy từ API, không lấy độ dài trang đầu làm tổng tài xế. Tổng/badge hàng chờ giữ phạm vi toàn bộ hàng chờ ngay cả khi người dùng tìm trong Điều phối. Preview gọn, nút dẫn đến phần xử lý tương ứng. |
| Danh sách Customer/Driver/Dispatcher/Admin | Có tìm phía server theo mã vận đơn/tên/SĐT người nhận; phối hợp status và phân trang. Query nằm trong URL, được giữ khi đổi trạng thái, sang trang, xem chi tiết rồi quay lại. Không tìm giả chỉ trong trang đang tải. |
| Theo dõi | Ba tab trong một bảng; tìm dùng cùng API và giữ query khi đổi tab. Không thêm trạng thái hoặc thay quy tắc tracking. |
| Điều phối | Mỗi đơn chọn riêng tài xế, giữ nút xác nhận của đúng đơn. Hộp chọn hiện mã đơn, tìm theo tên/biển số, lọc loại xe, hiển thị 10 kết quả/trang. Không tạo hàng nghìn option và không quét tải tất cả trang API. Gỡ luồng chọn tài xế chung/điền sẵn nhiều đơn đã thêm trước đó. |
| Tài xế khả dụng | Cùng mẫu tìm kiếm/phân trang server, nhãn loại xe tiếng Việt. Danh sách tra cứu không tự phân công hoặc mở quyền mới. |
| Việc của tôi — Driver | Tìm vận đơn phía server, ghi rõ thống kê thuộc trang hiện tại, trình bày dữ liệu/thời gian/thao tác gọn hơn; phân biệt màu nút giao thất bại. Giữ xác nhận, lý do, version/key và GPS gốc. Lỗi tải không đồng thời bị mô tả như không có đơn. |
| Tạo vận đơn | Giữ hai nhóm giao nhận/kiện hàng, lỗi sát trường, focus lỗi đầu, nhập tọa độ và địa chỉ khi dịch vụ bản đồ/geocoding không khả dụng. Dispatcher vẫn nhập customerId theo chức năng hiện có; không tự thêm quyền danh mục tài khoản khách hàng. |
| Chi tiết, Tracking, ETA | Giữ dữ liệu giao nhận, ETA/nguồn/thời điểm, GPS realtime/stale và lịch sử. Không thêm tab làm tắt stream ngoài thao tác rời trang vốn có. Không lấy thời gian OSRM làm ETA nghiệp vụ. |
| History | Giữ phân trang và mô tả sự kiện; có trạng thái tải/lỗi/thử lại. Dịch các thông báo lỗi dự phòng GPS phía client sang tiếng Việt. |
| Tài khoản | Giữ sửa hồ sơ/đổi mật khẩu của chính mình, lỗi theo trường và tên topbar. Không mở quản trị tài khoản/vai trò khác. |

## Backend được bổ sung

- `GET /api/v1/drivers/available`: query `q` (tên/biển số) và `vehicleType` tùy chọn, lọc trước total/page; điều kiện DRIVER active/AVAILABLE và quyền Dispatcher/Admin giữ nguyên.
- `GET /api/v1/shipments`: query `q` cho mã vận đơn/tên/SĐT người nhận, kết hợp status và quyền sở hữu/phân công trước total/page. Final read của ETA AI-first áp dụng lại cùng bộ lọc, không đổi cách tính/chọn ETA.
- Tìm literal không phân biệt hoa/thường/dấu tiếng Việt; q rỗng là không lọc; độ dài tối đa 100 ký tự Unicode; query lặp/mảng/object/control bị từ chối. Wildcard SQL được escape, giá trị dùng parameter binding.
- Response, route ghi, state machine, expectedVersion, idempotency, ACK/COMMIT, Outbox, auth/RBAC và các dịch vụ GPS/ETA giữ nguyên. Không sửa schema/migration/index, không bật provider hoặc thay chính sách Cloud.
- OpenAPI, API Documentation và ba spec của Dispatch/Shipment Management có phần bổ sung riêng, không đánh dấu hoàn thành vào spec.

## Kiểm chứng và giới hạn

Dùng dependencies sẵn có. Chạy kiểm tra thực tế, dữ liệu thử là giả:

| Lệnh/nhóm kiểm tra | Kết quả |
|---|---|
| Frontend `npm run lint`, `npm run build`, `npm test` | PASS; 18 file, 122 tests |
| `node scripts/verify-ui.cjs` | PASS; 4 kích thước, 4 vai trò, fleet 2.000 desktop/mobile |
| `node scripts/verify-account.cjs` | PASS; 3 kích thước |
| Core `npm run build`, `npm run typecheck:integration:core` | PASS |
| Core `npm test` | PASS; 371 unit tests |
| Dispatch/Shipment/List-search/ETA integration regression | PASS; 44 tests ở lượt regression; 7 tests tập trung sau bổ sung fleet/Unicode (có phần chạy lại, không cộng thành số test độc lập) |


- Frontend: lint/build và Vitest; browser fixture qua `scripts/verify-ui.cjs` tại 1440×900, 1366×768, 390×844, 320×844; cả bốn vai trò ở desktop/mobile. Account được kiểm tra riêng qua `scripts/verify-account.cjs`.
- Fleet giả 2.000 tài xế: chỉ tải một trang xem trước và trang đang chọn; tìm FLEET-2000 từ trang đầu, kết quả đúng, không fetch tuần tự tới offset cuối. Modal có 10 ứng viên tối đa, tìm tên/biển số và lọc ở server, debounce 300ms; Escape trả focus, chọn không gửi PATCH.
- Core: build/typecheck integration; 371 unit tests; regression HTTP/DB Dispatch, Shipment và ETA AI-first cùng tests tìm kiếm riêng. Tất cả integration tạo/drop DB ngẫu nhiên trên test PostGIS cổng 55433, không dùng DB demo ở 5433.
- Integration tìm kiếm kiểm tra Unicode/không dấu, wildcard literal, query sai, cùng count/page, quyền bốn vai trò và không phát sinh business writes; fixture 2.000 tài xế kiểm tra trả đúng 10 dòng trước lọc và đúng kết quả sau lọc. Frontend kiểm tra stale response, hủy request, lựa chọn riêng, URL/status/page và tổng hàng chờ không bị thay bằng tổng kết quả tìm.
- Ảnh/báo cáo browser local ở `artifacts/ui/` (không đưa vào Git), gồm `driver-picker-*`, `fleet-search-*`, `tracking-tabs-*` và các màn bốn vai trò. Đã xem ảnh hộp chọn desktop/mobile, danh sách và Driver mobile.

Kiểm chứng bổ sung DP-DETAIL: Frontend 126 tests/19 files PASS; lint/build PASS. Core build/typecheck integration PASS; 371 unit tests PASS (tsx cần chạy ngoài sandbox do uv_os_get_passwd ENOMEM). Integration chi tiết 3 tests PASS trên DB test biệt lập, gồm dữ liệu BUSY/OFFLINE, đếm và active work, allowlist response, no writes, role/inactive/target đổi role. Hồi quy Dispatch/Shipment/search/AI-ETA không có lỗi; lần đầu fixture DELIVERED thiếu delivered_at đã bị constraint từ chối, sửa fixture và chạy lại bài chi tiết PASS. Browser đã kiểm tra hồ sơ trong hộp chọn ở bốn kích thước; sửa xử lý close của dialog lồng nhau để không đóng nhầm hộp chọn. Account browser PASS tại 1366, 390 và 320px.

Lượt cuối chạy chung driver-detail/dispatch/list-search/shipments/shipment-eta-resolver: **48 tests PASS, 0 FAIL**. Frontend lint/build/**126 tests PASS** sau các thay đổi cuối. Browser kiểm tra thứ tự dọc Tổng quan/Chi tiết/Điều phối, thao tác hồ sơ trong modal, bốn role, các kích thước 1440/1366/390/320 và fixture fleet 2.000 đều PASS. `/` và `/health/db` qua Vite local trả 200. Tên ảnh hồ sơ mới dùng `driver-profile-*` để tránh trùng tên với ảnh chi tiết vận đơn của role Driver.

Các số đo p95/tải đồng thời quy mô production chưa được chứng nhận. Tìm substring hiện dùng điều kiện SQL trên các dòng đủ quyền, chưa thêm index chuyên dụng; test 2.000 dòng không phải cam kết cho hàng triệu dòng. Chưa có E2E Cloud với GPS thiết bị thật/SSE kéo dài; không tự động bật geocoding, OSM/OSRM bị CSP vẫn dùng UI dự phòng. Bộ phận đăng nhập và tài khoản đã có UX phù hợp được giữ để tránh sửa đổi không cần thiết.
