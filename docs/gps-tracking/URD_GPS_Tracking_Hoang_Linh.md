# URD GPS Tracking

## Tài liệu yêu cầu người dùng

**Dự án:** Logistics & Delivery Platform

**Phân hệ:** GPS Tracking

**Người thực hiện:** Hoàng Linh

**Phiên bản:** 1.1

**Ngày:** 26/11/2026

## 1 Mục đích và phạm vi

Phân hệ GPS Tracking cho phép tiếp nhận vị trí tài xế, xác định vị trí mới nhất hợp lệ và cung cấp thông tin theo dõi vận đơn gần thời gian thực. Người có quyền có thể xem tài xế trên bản đồ, nhận biết tín hiệu cũ, xem đường đi dự kiến tới điểm giao và theo dõi kết quả giao hàng.

Tài liệu quy định yêu cầu người dùng đối với phần GPS Tracking do Hoàng Linh thực hiện. Yêu cầu kỹ thuật, hợp đồng API, cấu trúc dữ liệu và quy tắc xử lý được trình bày trong [SRS GPS Tracking](SRS_GPS_Tracking_Hoang_Linh.md).

### 1.1 Chức năng thuộc phạm vi

- Tiếp nhận GPS của tài xế có xác thực, hỗ trợ một điểm hoặc nhiều điểm trong cùng yêu cầu.
- Hỗ trợ gửi bù khi mất kết nối thông qua công cụ mô phỏng tài xế.
- Lưu lịch sử, chống xử lý trùng và bảo vệ vị trí mới nhất trước dữ liệu đến muộn.
- Đọc trạng thái và vị trí của một vận đơn được phép truy cập.
- Theo dõi trực tiếp trên web bằng kết nối SSE, đồng bộ trạng thái liên quan trên danh sách và chi tiết vận đơn.
- Hiển thị biểu tượng shipper, điểm giao, tốc độ, thời gian ghi nhận và cảnh báo vị trí cũ.
- Hiển thị tuyến đường dự kiến bám đường giao thông từ tài xế tới điểm giao, cùng quãng đường và thời gian tham khảo.
- Tự kết nối lại khi mất mạng; kết thúc theo dõi khi vận đơn đã giao hoặc giao thất bại.
- Tìm tài xế khả dụng gần một vị trí thông qua API dành cho điều phối viên và quản trị viên.

### 1.2 Ranh giới với các phân hệ khác

Việc tạo vận đơn, phân công tài xế và xác nhận lấy hàng hoặc kết quả giao thuộc nghiệp vụ vận đơn. GPS Tracking sử dụng kết quả của các nghiệp vụ này để kiểm tra quyền, gắn vị trí với đúng đơn, cập nhật thông tin theo dõi và nhận biết thời điểm đơn kết thúc. Tài liệu này không đặc tả lại UC01, UC02, UC03 hoặc toàn bộ UC07.

Không bao gồm đăng nhập và cấp tài khoản; ứng dụng di động lấy GPS từ thiết bị thật; màn hình riêng để tìm tài xế gần nhất; xem lại toàn bộ hành trình đã đi; điều hướng từng chặng; tối ưu tuyến nhiều điểm; giao thông trực tiếp; ETA bằng AI; SMS, email hoặc thông báo đẩy; phân công tài xế tự động.

Lịch sử GPS đã được lưu ở backend, nhưng chưa có chức năng trên web để truy vấn và phát lại toàn bộ lịch sử đó. Tuyến màu xanh là đường **dự kiến còn đi tới điểm giao**, không phải vệt hành trình đã đi.

## 2 Đối tượng sử dụng

### 2.1 Tài xế

Gửi vị trí của chính mình và theo dõi vận đơn được phân công. Trong phiên bản hiện tại, nguồn gửi GPS được thực hiện bằng API và công cụ mô phỏng; chưa phải ứng dụng tài xế trên điện thoại.

### 2.2 Khách hàng

Theo dõi trạng thái, vị trí tài xế và đường đi dự kiến của vận đơn thuộc chính khách hàng. Khách hàng không được xem vận đơn của người khác hoặc truy vấn danh sách tài xế gần một vị trí.

### 2.3 Điều phối viên

Theo dõi vận đơn phục vụ điều phối và truy vấn tài xế khả dụng trong một bán kính xác định. Kết quả truy vấn vị trí không tự tạo quyết định phân công.

### 2.4 Quản trị viên

Có quyền đọc tracking và sử dụng API tìm tài xế gần vị trí. Quyền này không thay thế điều kiện vai trò tài xế khi gửi GPS.

## 3 Điều kiện và dữ liệu đầu vào chung

1. Tài khoản sử dụng phải đang hoạt động và có thông tin xác thực hợp lệ.
2. Vận đơn cần theo dõi phải tồn tại; quyền xem được xác định theo vai trò và quan hệ với vận đơn.
3. GPS gắn với một vận đơn phải do tài xế đang được phân công cho vận đơn đó gửi.
4. Mỗi lần ghi nhận GPS phải có mã sự kiện riêng, tọa độ, thời điểm ghi nhận và số thứ tự.
5. Muốn hiển thị đường đi dự kiến, hệ thống phải có cả vị trí tài xế và tọa độ điểm giao hợp lệ.
6. Nền bản đồ và dịch vụ tìm đường cần kết nối Internet. Sự cố tìm đường không được làm mất khả năng xem GPS đã nhận.

## 4 Yêu cầu chức năng người dùng

Các yêu cầu dưới đây là yêu cầu bắt buộc trong phạm vi phiên bản hiện tại. Với chức năng chỉ có API hoặc công cụ mô phỏng, phạm vi nghiệm thu dừng ở hình thức cung cấp đã nêu, không bao hàm một giao diện riêng.

### URD-GPS-01 Gửi vị trí tài xế

**Liên hệ nghiệp vụ:** UC04 Submit Driver Location.

**Tác nhân chính:** Tài xế hoặc công cụ mô phỏng sử dụng danh tính tài xế.

**Mục tiêu:** Cung cấp vị trí của đúng tài xế để phục vụ theo dõi và lưu lịch sử.

**Tiền điều kiện:** Tài xế có tài khoản đang hoạt động, có hồ sơ tài xế và thông tin xác thực hợp lệ. Nếu gửi GPS cho một vận đơn, tài xế phải được phân công cho vận đơn đó.

**Luồng chính:**

1. Nguồn gửi ghi nhận tọa độ, thời gian, số thứ tự và mã sự kiện GPS.
2. Nguồn gửi gửi một hoặc nhiều điểm GPS tới hệ thống.
3. Hệ thống kiểm tra quyền gửi, tính hợp lệ của dữ liệu và quan hệ phân công.
4. Hệ thống đưa dữ liệu hợp lệ vào hàng đợi xử lý.
5. Sau khi hàng đợi xác nhận tiếp nhận, hệ thống trả kết quả tiếp nhận cho nguồn gửi.
6. Hệ thống xử lý dữ liệu bất đồng bộ, lưu lịch sử và cập nhật vị trí mới nhất khi điểm nhận được mới hơn.

**Ngoại lệ:**

- Sai thông tin xác thực hoặc tài khoản không hoạt động: từ chối yêu cầu.
- Người gửi không phải tài xế, chưa có hồ sơ tài xế hoặc gửi cho đơn không được phân công: từ chối yêu cầu.
- Dữ liệu thiếu, sai định dạng hoặc vượt giới hạn: từ chối yêu cầu và không coi đó là GPS hợp lệ.
- Không xác nhận được việc đưa dữ liệu vào hàng đợi: báo tiếp nhận không thành công; nguồn gửi giữ nguyên mã sự kiện khi gửi lại.

**Hậu điều kiện:** Dữ liệu đã được xác nhận tiếp nhận có thể được xử lý sau phản hồi API. Phản hồi tiếp nhận không đồng nghĩa lịch sử đã được ghi xong hoặc trình duyệt đã cập nhật.

**Tiêu chí nghiệm thu:** Gửi được GPS hợp lệ; không thể giả danh tài xế khác bằng dữ liệu yêu cầu; GPS không tự làm thay đổi trạng thái hoặc phiên bản nghiệp vụ của vận đơn.

### URD-GPS-02 Gửi bù GPS khi có lại kết nối

**Liên hệ nghiệp vụ:** Phần hỗ trợ UC04.

**Tác nhân chính:** Tài xế qua công cụ mô phỏng.

**Mục tiêu:** Giữ lại các điểm chưa gửi được và đồng bộ sau khi kết nối phục hồi.

**Tiền điều kiện:** Công cụ mô phỏng đã được cấu hình cho một vận đơn và tài xế hợp lệ; bộ đệm cục bộ còn khả năng lưu trữ.

**Luồng chính:**

1. Công cụ lưu điểm GPS vào bộ đệm trước khi gửi.
2. Khi không gửi được hoặc đang mô phỏng mất mạng, các điểm tiếp tục nằm trong bộ đệm.
3. Khi gửi được trở lại, công cụ gửi các điểm đang chờ theo từng lô.
4. Công cụ chỉ loại điểm khỏi bộ đệm sau phản hồi tiếp nhận thành công.
5. Nếu công cụ chạy lại, bộ đệm đã lưu được đọc để tiếp tục đồng bộ.
6. Hệ thống lưu các điểm hợp lệ vào lịch sử nhưng chỉ dùng điểm mới hơn để cập nhật vị trí hiện tại.

**Ngoại lệ:** Bộ đệm sai định dạng, chứa dữ liệu của vận đơn khác hoặc đã đầy thì công cụ phải dừng và báo lỗi, không tự bỏ dữ liệu để tiếp tục.

**Hậu điều kiện:** Điểm đã đồng bộ không bị ghi lịch sử nhiều lần do gửi lại. Dữ liệu gửi bù không làm biểu tượng tài xế lùi về một vị trí cũ.

**Tiêu chí nghiệm thu:** Mô phỏng mất mạng, chạy lại công cụ, gửi trùng và gửi đảo thứ tự vẫn bảo toàn lịch sử hợp lệ và vị trí mới nhất. Yêu cầu này áp dụng cho công cụ mô phỏng hiện có, không khẳng định đã có bộ đệm offline trên ứng dụng di động.

### URD-GPS-03 Xem trạng thái và vị trí vận đơn trực tiếp

**Liên hệ nghiệp vụ:** Phần GPS của UC05 Track Shipment Status.

**Tác nhân chính:** Khách hàng, điều phối viên, quản trị viên hoặc tài xế có quyền với vận đơn.

**Mục tiêu:** Theo dõi thông tin mới nhất mà không phải liên tục tải lại trang.

**Tiền điều kiện:** Vận đơn tồn tại và người xem có quyền truy cập.

**Luồng chính:**

1. Người dùng mở chi tiết vận đơn và khu vực theo dõi tài xế.
2. Hệ thống kiểm tra quyền và trả trạng thái, vị trí mới nhất hiện có.
3. Khi đơn chưa kết thúc, hệ thống duy trì kết nối cập nhật trực tiếp.
4. Khi có GPS mới hợp lệ, vị trí và thời gian cập nhật trên giao diện thay đổi.
5. Khi trạng thái hoặc phiên bản vận đơn thay đổi, khung theo dõi cập nhật và phần chi tiết, dòng tương ứng trong danh sách được làm mới theo dữ liệu vận đơn.

**Ngoại lệ:**

- Chưa có GPS: hiển thị thông báo chưa nhận được vị trí, không tự đặt tài xế tại một tọa độ giả.
- Không có cache nhưng còn lịch sử: sử dụng vị trí hợp lệ đã lưu để trả thông tin.
- Không tồn tại vận đơn hoặc không có quyền: dừng theo dõi và hiển thị lỗi.

**Hậu điều kiện:** Người xem thấy trạng thái và vị trí thuộc đúng vận đơn đang mở. GPS của nhiệm vụ khác không được hiển thị thay cho vị trí của vận đơn này.

**Tiêu chí nghiệm thu:** Nhận được cập nhật qua kết nối đang mở; không phải tải lại toàn trang; danh sách, chi tiết và khung tracking đồng bộ sau khi lấy thành công thông tin phiên bản mới.

### URD-GPS-04 Nhận biết tài xế và độ mới của vị trí trên bản đồ

**Tác nhân chính:** Người xem tracking có quyền.

**Mục tiêu:** Nhận biết tài xế, điểm giao và chất lượng cập nhật GPS.

**Tiền điều kiện:** Người xem đã truy cập được tracking và hệ thống đã có ít nhất một điểm GPS hợp lệ.

**Luồng chính:**

1. Khi có GPS, hệ thống hiển thị nền bản đồ và biểu tượng shipper đi xe máy tại vị trí nhận được.
2. Người dùng bấm vào tài xế để xem tốc độ; nếu thiếu tốc độ, giao diện thể hiện chưa có dữ liệu.
3. Nếu có tọa độ điểm giao, hệ thống hiển thị ghim điểm giao và địa chỉ khi mở popup.
4. Hệ thống hiển thị thời điểm ghi nhận GPS gần nhất.
5. Khi thời gian từ lúc ghi nhận vượt 30 giây và đơn chưa kết thúc, hệ thống cảnh báo vị trí đã cũ và đổi biểu tượng tài xế sang màu cam.
6. Khi nhận GPS mới, hệ thống đánh giá lại độ mới và cập nhật biểu tượng tương ứng.

**Ngoại lệ:** GPS cũ vẫn được giữ để tham khảo, không được mô tả như vị trí đang được cập nhật mới. Biểu tượng tài xế và ghim điểm giao chồng nhau không được chặn việc mở thông tin tài xế.

**Hậu điều kiện:** Bản đồ thể hiện vị trí nhận được cùng thông tin độ mới; thao tác xem popup không làm thay đổi dữ liệu GPS hoặc trạng thái vận đơn.

**Tiêu chí nghiệm thu:** Có biểu tượng shipper thay cho chấm tròn; popup tốc độ và điểm giao hoạt động; phân biệt được vị trí cũ; xem được trên desktop và các kích thước mobile đã kiểm thử. Marker cập nhật theo điểm GPS nhận được, chưa có nội suy chuyển động mượt giữa các điểm.

### URD-GPS-05 Xem đường đi dự kiến tới điểm giao

**Tác nhân chính:** Người xem tracking có quyền.

**Mục tiêu:** Biết tuyến đường tham khảo từ vị trí tài xế tới điểm giao.

**Tiền điều kiện:** Có vị trí tài xế và tọa độ điểm giao hợp lệ; vận đơn chưa kết thúc; dịch vụ tìm đường truy cập được.

**Luồng chính:**

1. Hệ thống yêu cầu dịch vụ tìm đường tính tuyến giữa vị trí tài xế và điểm giao.
2. Khi nhận được tuyến hợp lệ, hệ thống vẽ đường màu xanh theo hình học đường giao thông trả về.
3. Hệ thống hiển thị quãng đường và số phút ước tính của tuyến.
4. Bản đồ tự căn để xem được tuyến, tài xế và điểm giao khi có tuyến mới hoặc kích thước màn hình thay đổi.
5. Hệ thống xem xét tính lại tuyến mỗi 15 giây; chỉ tính lại sau một lần thành công nếu tài xế đã dịch chuyển ít nhất khoảng 30 mét.

**Ngoại lệ:**

- Chưa có tọa độ điểm giao: thông báo chưa đủ dữ liệu để tính đường.
- Dịch vụ lỗi, quá thời gian chờ hoặc không tìm được tuyến: thông báo phù hợp và thử lại; GPS vẫn hiển thị.
- Không có tuyến hợp lệ: không thay thế bằng đường thẳng nối hai điểm.

**Hậu điều kiện:** Tuyến dự kiến gắn với điểm giao của vận đơn đang xem, không bị nhầm với lịch sử hành trình.

**Tiêu chí nghiệm thu:** Đường xanh bám hình học dịch vụ trả về; hiển thị quãng đường và thời gian; cập nhật tuyến có giới hạn tần suất; lỗi dịch vụ không làm ngừng tracking.

**Giới hạn nghiệp vụ:** Phiên bản hiện tại dùng tuyến ô tô tham khảo từ OSRM, chưa tối ưu riêng cho xe máy và chưa tính giao thông trực tiếp. Số phút của tuyến không phải cam kết giờ giao hàng và không phải kết quả ETA bằng AI.

### URD-GPS-06 Khôi phục theo dõi sau gián đoạn

**Tác nhân chính:** Người xem tracking có quyền.

**Mục tiêu:** Tiếp tục xem thông tin mới nhất khi mạng trở lại.

**Tiền điều kiện:** Người dùng đã mở tracking của vận đơn chưa kết thúc; kết nối cập nhật bị gián đoạn.

**Luồng chính:**

1. Khi kết nối cập nhật bị ngắt hoặc lỗi, hệ thống chuyển sang trạng thái đang kết nối lại.
2. Hệ thống thực hiện các lần thử lại với khoảng chờ tăng dần và có giới hạn.
3. Sau khi kết nối thành công, hệ thống kiểm tra lại quyền và gửi thông tin hiện tại của vận đơn.
4. Giao diện hiển thị vị trí mới nhất đã có, thay vì buộc người dùng tải lại trang hoặc phát lại từng điểm đã lỡ.

**Ngoại lệ:** Khi nhận kết quả không được xác thực, không có quyền hoặc không tìm thấy vận đơn, hệ thống dừng tự thử lại và thông báo lỗi. Kết nối đang mở cũng phải được kiểm tra lại quyền định kỳ; hết hạn xác thực hoặc bị thu hồi quyền thì không được tiếp tục nhận tracking.

**Hậu điều kiện:** Người dùng nhận được snapshot hiện tại sau khi kết nối phục hồi, hoặc phiên theo dõi dừng rõ ràng nếu quyền không còn hợp lệ.

**Tiêu chí nghiệm thu:** Tắt mạng trình duyệt, gửi GPS trong lúc trình duyệt offline rồi bật mạng lại phải nhận được trạng thái và vị trí mới nhất; không duy trì nhiều kết nối cũ do mỗi lần thử lại.

### URD-GPS-07 Kết thúc theo dõi khi vận đơn đóng

**Tác nhân kích hoạt:** Phân hệ vận đơn ghi nhận giao thành công hoặc giao thất bại.

**Tác nhân sử dụng:** Người đang xem tracking.

**Mục tiêu:** Không tiếp tục gán di chuyển sau đó của tài xế vào một đơn đã kết thúc.

**Tiền điều kiện:** Vận đơn đã tồn tại; phân hệ vận đơn đã ghi nhận một trạng thái kết thúc hợp lệ.

**Luồng chính:**

1. Hệ thống nhận biết trạng thái Đã giao hoặc Giao thất bại.
2. Giao diện cập nhật nhãn trạng thái và thông báo đã kết thúc giao hàng.
3. Hệ thống kết thúc kết nối theo dõi trực tiếp và ngừng tính lại tuyến dự kiến.
4. Tuyến dự kiến được ẩn; vị trí cuối hợp lệ của vận đơn được giữ để tham khảo.
5. Khi người dùng mở lại vận đơn đã đóng, hệ thống trả thông tin kết thúc và chọn vị trí trong lịch sử thuộc đúng đơn, không sau thời điểm đóng đơn.

**Ngoại lệ:** Chưa từng có GPS thì đơn vẫn kết thúc bình thường và không tạo ra vị trí cuối giả. GPS ghi nhận sau thời điểm đóng không được nhận như GPS thuộc đơn đã đóng.

**Hậu điều kiện:** Không còn phiên cập nhật trực tiếp hoặc yêu cầu tính tuyến dự kiến cho đơn đã đóng; thông tin kết thúc và vị trí hợp lệ vẫn có thể được đọc lại theo quyền.

**Tiêu chí nghiệm thu:** Áp dụng được cho cả giao thành công và giao thất bại; GPS của tài xế sau đó hoặc của nhiệm vụ khác không thay đổi vị trí đang hiển thị của đơn đã kết thúc.

### URD-GPS-08 Tìm tài xế khả dụng gần một vị trí

**Tác nhân chính:** Điều phối viên hoặc quản trị viên.

**Mục tiêu:** Có danh sách tài xế khả dụng theo khoảng cách địa lý để hỗ trợ quyết định điều phối.

**Tiền điều kiện:** Người truy vấn có quyền; có tọa độ trung tâm và bán kính hợp lệ; Redis đang truy cập được.

**Luồng chính:**

1. Người sử dụng chức năng qua API cung cấp vị trí trung tâm và bán kính tìm kiếm.
2. Hệ thống tìm các ứng viên gần vị trí trong dữ liệu GPS hiện tại.
3. Hệ thống lọc tài xế có tài khoản hoạt động, trạng thái khả dụng và vị trí không quá 120 giây.
4. Hệ thống trả danh sách kết quả theo thứ tự khoảng cách tăng dần, cùng thông tin tài xế và vị trí.

**Ngoại lệ:** Không có tài xế phù hợp thì trả danh sách rỗng. Vai trò không được phép hoặc dữ liệu tìm kiếm sai thì từ chối yêu cầu.

**Hậu điều kiện:** Trả kết quả tìm kiếm hoặc danh sách rỗng; không tự thay đổi trạng thái tài xế hay quan hệ phân công.

**Tiêu chí nghiệm thu:** Bán kính mặc định 5 km, cho phép bán kính lớn hơn 0 và không quá 50 km; không trả tài xế đang bận, tài khoản không hoạt động hoặc vị trí quá cũ; kết quả dựa trên tối đa 100 ứng viên địa lý gần nhất được truy vấn. Đây là API backend, chưa có màn hình tìm kiếm riêng và không tự phân công tài xế.

## 5 Quy tắc nghiệp vụ chung

- **BR-GPS-01:** Người dùng chỉ được truy cập tracking trong phạm vi vai trò và quan hệ với vận đơn; mã vận đơn hoặc mã tài xế không thay thế xác thực.
- **BR-GPS-02:** Danh tính tài xế gửi GPS được xác định từ tài khoản đã xác thực, không lấy từ trường do bên gửi tự khai báo.
- **BR-GPS-03:** Một mã sự kiện GPS đại diện cho một lần ghi nhận. Gửi lại cùng mã không được tạo thêm lịch sử hoặc sửa nội dung lần đã ghi nhận đầu tiên.
- **BR-GPS-04:** Độ mới được xác định trước hết theo thời điểm ghi nhận; nếu cùng thời điểm thì xét số thứ tự. Thời điểm server nhận không được dùng để khiến GPS cũ trở thành GPS mới.
- **BR-GPS-05:** Điểm GPS cũ hợp lệ có thể được lưu lịch sử, nhưng không được ghi đè vị trí mới hơn.
- **BR-GPS-06:** Cảnh báo vị trí cũ trên bản đồ dùng ngưỡng 30 giây; API tìm tài xế dùng giới hạn tuổi vị trí 120 giây. Hai ngưỡng phục vụ hai mục đích khác nhau.
- **BR-GPS-07:** GPS là dữ liệu vị trí, không phải thao tác thay đổi trạng thái vận đơn; việc nhận GPS không tự tạo sự kiện nghiệp vụ vận đơn.
- **BR-GPS-08:** Thời gian ước tính từ tuyến đường và thời điểm giao dự kiến do phân hệ vận đơn cung cấp là hai thông tin khác nhau; phải thể hiện rõ ý nghĩa khi hiển thị.

## 6 Yêu cầu chất lượng trong phạm vi

- **Bảo mật:** Thực thi quyền ở backend cho cả truy vấn một lần và kết nối trực tiếp; không đưa thông tin tracking ra ngoài phạm vi cho phép.
- **Tính đúng:** Không ghi lịch sử trùng theo mã sự kiện; không làm lùi vị trí mới nhất; không trộn vị trí giữa các vận đơn.
- **Khả năng phục hồi:** Cho phép gửi lại sự kiện; có xử lý lại khi worker lỗi; có phương án đọc từ lịch sử khi thiếu cache; tự nối lại phía trình duyệt khi phù hợp.
- **Khả dụng của giao diện:** Phân biệt được chưa có GPS, đang nhận trực tiếp, đang kết nối lại, vị trí cũ và đã kết thúc; lỗi tìm đường không che mất vị trí tài xế.
- **Khả năng sử dụng:** Tiếng Việt rõ nghĩa; tài xế và điểm giao có popup; thao tác bàn phím mở được popup tài xế; bản đồ và thông tin thích ứng màn hình desktop, mobile đã kiểm thử.

Các kết quả kiểm thử chức năng không được dùng để kết luận đã đạt khả năng phục vụ tải lớn, độ sẵn sàng production hoặc độ trễ p95 của toàn hệ thống.

## 7 Điều kiện nghiệm thu tổng thể

Phân hệ được nghiệm thu về chức năng khi thỏa các điều kiện sau:

1. Tài xế hợp lệ gửi GPS thành công; các yêu cầu sai quyền và sai dữ liệu bị chặn.
2. Gửi bù, gửi trùng và đảo thứ tự không tạo lịch sử trùng hoặc làm lùi vị trí.
3. Người được phép xem nhận được snapshot và cập nhật trực tiếp của đúng vận đơn.
4. Bản đồ có shipper, điểm giao, popup, cảnh báo GPS cũ và tuyến đường dự kiến khi đủ điều kiện.
5. Mất kết nối rồi khôi phục vẫn tiếp tục nhận thông tin hiện tại.
6. Giao thành công và giao thất bại đều kết thúc tracking, không đi theo di chuyển sau đó của tài xế.
7. Thay đổi trạng thái được đồng bộ vào phần theo dõi, chi tiết và dòng vận đơn tương ứng khi việc đọc dữ liệu mới thành công.
8. API tìm tài xế thực thi đúng quyền, điều kiện khả dụng và độ mới của vị trí.
9. Các chức năng chỉ có API, công cụ mô phỏng hoặc lưu trữ backend được mô tả đúng mức hiện thực, không được nghiệm thu như một giao diện chưa xây dựng.

## 8 Căn cứ đối chiếu

- [Yêu cầu chức năng chung của dự án](../requirements/FRD-Logistics-Delivery-Platform.md), đặc biệt UC04 và UC05.
- [Đặc tả phần mềm GPS Tracking](SRS_GPS_Tracking_Hoang_Linh.md).
- [Bằng chứng và giới hạn kiểm chứng](SRS_GPS_Tracking_Hoang_Linh.md#92-kiểm-thử-và-bằng-chứng).

Ngày 26/11/2026 đã kiểm tra hai tệp local `reports/gps-flow-video/result.json` và `reports/gps-flow-video/luong-gps-thuc-te.webm` có tồn tại. Đây là artifact của lần chạy ngày 16/11/2026, nằm trong thư mục bị ignore và không có trong bản clone Git; chưa có URL chia sẻ video cho người review. JSON ghi PASS nhưng nội dung video chưa được xem lại trong lần rà soát này, và kết quả cũ không xác nhận code hiện tại đã vượt integration/E2E. Kết quả chạy lại và các mục chưa xác minh được ghi trong SRS mục 9.2–9.3; các điều kiện ở mục 7 vẫn là tiêu chí nghiệm thu.
