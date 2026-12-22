# ADR 0003 — Đường dự phòng ba nhánh thay cho rơi về vòng công cụ

**Trạng thái:** Đã duyệt (19/12/2026) · **Liên quan:** [04 §C.4](../04-proposed-architecture.md), [01 §1.2](../01-current-architecture-audit.md)

## Bối cảnh

- Khi hợp đồng v2 hỏng hẳn, harness rơi về vòng công cụ v1. Theo nhật ký (01 §1.2), nhánh này chỉ thành công 7,5% và tốn 6–11 lần gọi model.
- Số nền 19/12 (nhóm B9): lỗi đường truyền (503 lặp, model treo, luồng bị cắt) cũng đi thẳng sang vòng v1 thay vì thử lại lời gọi hợp đồng. Hợp đồng hỏng do nội dung (JSON cụt, câu văn, rỗng) thì vòng sửa xử lý được trong 2 lần gọi.

## Quyết định

Khi hợp đồng vẫn hỏng sau vòng sửa, xét theo thứ tự:

1. **Do năng lực model** và có model mạnh hơn cùng chính sách dữ liệu → lập lại hợp đồng trên model đó, một lần.
2. **Model T1** và ngân sách còn ít nhất 3 lần gọi → vòng công cụ có giới hạn, nhận sẵn danh mục bảng và lỗi hợp đồng làm gợi ý.
3. **Còn lại** → làm rõ trung thực: nói phần đã hiểu, phần chưa hiểu, gợi ý câu hỏi cụ thể. Không âm thầm trả lời sai.

Lỗi đường truyền **không** đi vào ba nhánh này. Chúng được thử lại ở cửa `llm/` theo lớp lỗi (ADR 0001), trước khi tới tầng chiến lược.

Mỗi nhánh ghi `fallbackReason` để báo cáo tách số.

## Lý do

- Rơi về vòng công cụ là nhánh đắt nhất và kém nhất. Nhánh 3 tốn ít nhất và trung thực với người dùng.
- Tách lỗi đường truyền khỏi lỗi nội dung thì một lần 503 không còn đổi cả chiến lược trả lời.

## Hệ quả

- Nghiệm thu bằng benchmark: tỉ lệ thành công của nhóm "dự phòng" phải tăng, số lần gọi trung bình phải giảm (B2, B6, B9). Đo trên RFTPMS khi chưa kết nối IPMS.
- Nhánh 1 phụ thuộc bộ định tuyến (Phase 4); trước đó chỉ có nhánh 2 và 3.

## Phương án đã loại

- **Bỏ hẳn vòng công cụ:** một số câu hỏi hợp đồng chưa biểu diễn được vẫn cần nó, với model T1.
- **Luôn hỏi lại người dùng:** khó chịu khi model mạnh hơn trả lời được ngay.
