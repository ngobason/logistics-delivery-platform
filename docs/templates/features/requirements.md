# [Feature] – Functional Requirements

## 1. Mục đích và phạm vi

Mô tả nghiệp vụ của feature, các Use Case được đáp ứng và các ranh giới với feature khác. Không ghi tiến độ triển khai.

## 2. Actor, quyền truy cập và điều kiện tiên quyết

| Actor | Thao tác được phép | Điều kiện |
|---|---|---|
| [Role] | [Action] | [Precondition] |

## 3. Dữ liệu đầu vào và đầu ra

| Trường | Kiểu | Bắt buộc | Điều kiện/giới hạn | Nguồn dữ liệu |
|---|---|---|---|---|
| [name] | [type] | [Có/Không] | [validation] | [API/DB/client] |

Đầu ra thành công, các thay đổi dữ liệu và những hiệu ứng bên ngoài phải được mô tả chính xác theo contract đã chốt.

## 4. Yêu cầu chức năng

| Mã | Yêu cầu kiểm thử được | Mã FRD |
|---|---|---|
| `XX-REQ-01` | Hệ thống phải [...] | `FR-UCxx-yy` |

## 5. Quy tắc nghiệp vụ và ràng buộc

1. [Quy tắc có thể kiểm chứng bằng điều kiện, dữ liệu hoặc kết quả.]
2. [Các bất biến được bảo toàn; xác định nguyên tắc khi retry/rollback.]

## 6. Luồng chính và luồng ngoại lệ

1. [Actor gửi yêu cầu với điều kiện trước xác định.]
2. [Hệ thống kiểm tra và xử lý.]
3. [Kết quả, dữ liệu và sự kiện.]

| Tình huống ngoại lệ | Phản ứng hệ thống | Thay đổi dữ liệu |
|---|---|---|
| [Lỗi] | [Status/Error hoặc hiệu ứng tương ứng] | [Có/Không] |

## 7. Acceptance Criteria

| Mã | Given (điều kiện) | When (thao tác) | Then (kết quả quan sát được) | Yêu cầu | Test ID |
|---|---|---|---|---|---|
| `XX-AC-01` | [Dữ liệu ban đầu] | [Một hành động] | [Kết quả chính xác, có thể đo/test] | `XX-REQ-01` | `XX-TC-01` |

Tiêu chí phải xác định được kết quả đúng/sai. Không dùng các từ mơ hồ như “tốt”, “nhanh” nếu không gắn với ngưỡng NFR.
