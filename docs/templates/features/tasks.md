# [Feature] – Implementation Tasks

## 1. Nguyên tắc thực hiện

Đọc `requirements.md`, `design.md`, `AGENTS.md`, rồi đối chiếu code/test trong nhánh hiện hành trước khi sửa. Chỉ triển khai phần chưa đáp ứng. Thực hiện một task tại một thời điểm; không tự thay đổi hợp đồng API, sự kiện hoặc database.

## 2. Phụ thuộc giữa các task

`XX-T01` → `XX-T02` → `XX-T03` (thứ tự ví dụ; thay bằng quan hệ thực tế).

## 3. Danh sách task

### XX-T01 – [Mục tiêu độc lập và kiểm thử được]

**Yêu cầu:** `XX-REQ-01`.

**Acceptance Criteria:** `XX-AC-01`.

**Phụ thuộc:** [Task prerequisite hoặc “Không”].

**File liên quan:** `apps/.../src/file.ts` (hiện có) và `apps/.../test/feature.integration.ts` (dự kiến nếu chưa có).

**Thực hiện:**

1. Đọc hiện trạng code và test, ghi nhận phần đã đáp ứng.
2. Chỉ bổ sung hoặc sửa [hành vi cụ thể] nếu chưa đúng.
3. Thêm hoặc cập nhật test cho trường hợp hợp lệ và trường hợp lỗi.

**Kiểm thử:** `XX-TC-01` và [test riêng nếu có].

**Lệnh kiểm tra:**

```powershell
cd apps/core-api
npm run build
npm test
# Chỉ chạy lệnh test tích hợp riêng khi file test và test DB đã được chuẩn bị.
```

**Giới hạn thay đổi:** [Những contract/module/file không được tự ý chỉnh sửa].

**Hoàn thành khi:** [Đúng đầu ra, dữ liệu, lỗi, test PASS và không có hồi quy; không tự đánh dấu PASS].

## 4. Ma trận truy vết

| Task | Requirement | Acceptance Criteria | Test ID |
|---|---|---|---|
| `XX-T01` | `XX-REQ-01` | `XX-AC-01` | `XX-TC-01` |

## 5. Điều kiện nghiệm thu feature

Các AC được kiểm chứng với dữ liệu thích hợp; build, unit và integration test tương ứng đạt; không có thay đổi hợp đồng ngoài phạm vi được phê duyệt.
