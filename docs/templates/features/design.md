# [Feature] – Technical Design

## 1. Ranh giới và trách nhiệm thành phần

| Thành phần | Trách nhiệm | Vị trí mã nguồn hoặc giao tiếp |
|---|---|---|
| [Component] | [Responsibility] | `path/to/file.ts` |

## 2. Hợp đồng giao tiếp

| Operation/Event | Đầu vào | Đầu ra | Xác thực/phân quyền | Hợp đồng áp dụng |
|---|---|---|---|---|
| [API/Message] | [Fields] | [Response] | [Role] | [OpenAPI/Event Contract] |

Chỉ mô tả những giao tiếp đã được chốt. Phần thiết kế mới chưa có quyết định phải được thống nhất trước khi ghi thành hợp đồng chính thức.

## 3. Thiết kế dữ liệu và tính nhất quán

- Bảng/collection và khóa liên quan: [...].
- Transaction và thứ tự ghi dữ liệu: [...].
- Unique constraints, locking, idempotency: [...].
- Redis/cache, event delivery và các ranh giới đồng bộ: [...].

## 4. Luồng xử lý

Mô tả thứ tự xử lý chính và nhánh lỗi. Dùng Mermaid Sequence Diagram nếu có nhiều thành phần tương tác; không tạo lại sơ đồ hệ thống chung.

## 5. Ngoại lệ, bảo mật và khả năng phục hồi

| Tình huống | Xử lý | Bất biến phải giữ | Yêu cầu/AC |
|---|---|---|---|
| [Failure] | [Response/Retry/Rollback] | [Invariant] | `XX-AC-yy` |

## 6. Điểm triển khai và giới hạn thay đổi

| Mục đích | File/function | Ràng buộc |
|---|---|---|
| [Component] | `path/to/file.ts` | [Không đổi contract/...] |

## 7. Thiết kế kiểm thử

| Acceptance Criteria | Kỹ thuật kiểm thử | Dữ liệu/môi trường cần | Test ID |
|---|---|---|---|
| `XX-AC-01` | [Unit/Integration/E2E] | [Fixture/DB/Broker] | `XX-TC-01` |
