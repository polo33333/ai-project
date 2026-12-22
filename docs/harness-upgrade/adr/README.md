# Quyết định kiến trúc (ADR)

Mỗi trang ghi một quyết định lớn của bản nâng cấp harness: bối cảnh, quyết định, lý do, hệ quả, phương án đã loại. Trạng thái **Đề xuất** nghĩa là chờ người dùng duyệt; duyệt xong đổi thành **Đã duyệt** kèm ngày.

| Số | Quyết định | Trạng thái |
|---|---|---|
| [0001](0001-mot-cua-goi-model.md) | Mọi lời gọi model đi qua một cửa `llm/` | Đã duyệt (19/12/2026) |
| [0002](0002-phan-tang-model.md) | Phân tầng model T1/T2/T3 theo năng lực đo được | Đã duyệt (19/12/2026) |
| [0003](0003-du-phong-ba-nhanh.md) | Đường dự phòng ba nhánh thay cho rơi về vòng công cụ | Đã duyệt (19/12/2026) |
| [0004](0004-khong-dung-framework.md) | Không dùng framework tác tử bên ngoài | Đã duyệt (19/12/2026) |

Số liệu dẫn trong các trang lấy từ số nền ngày 19/12/2026 (`output/bench/2026-12-19-*.json`, xem [09](../09-implementation-checklist.md) mục 1.11–1.12) và bản kiểm tra hiện trạng [01](../01-current-architecture-audit.md).
