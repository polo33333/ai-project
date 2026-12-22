# ADR 0004 — Không dùng framework tác tử bên ngoài

**Trạng thái:** Đã duyệt (19/12/2026) · **Liên quan:** [02](../02-research-and-references.md), [03](../03-architecture-comparison.md)

## Bối cảnh

- Đã đọc mã nguồn của LangGraph, AutoGen, OpenAI Agents SDK, PydanticAI, smolagents, Letta, Mastra (02). Mỗi framework giải quyết tốt một phần: trạng thái có kiểu, hủy, lời khuyên thử lại, hồ sơ model, phần mềm trung gian.
- Phần có giá trị nhất của hệ thống không có trong framework nào: hợp đồng truy vấn được kiểm, biên dịch SQL tất định, quản trị dữ liệu theo nguồn, che PII, bộ kiểm SQL. Đây cũng là phần đã đạt 57/57 ca IPMS và 23/24 ca RFTPMS khi chạy thật.
- Dự án dùng Node 24, CommonJS, ít phụ thuộc. Phần lớn framework mạnh viết bằng Python hoặc TypeScript ESM.

## Quyết định

Tự viết bộ chạy (`agent/runtime/`) và cửa gọi model (`llm/`) bằng JS của dự án, học ý tưởng chứ không nhập thư viện:

- trạng thái có kiểu, từ chối khóa lạ (LangGraph) → `agent/runtime/types.js`;
- hủy và hạn chót đi xuyên qua mọi bước, cùng lời khuyên thử lại theo lỗi (OpenAI Agents SDK);
- hồ sơ model và chế độ đầu ra (PydanticAI);
- chuỗi trung gian quanh lời gọi model (AI SDK, Mastra).

Thư viện nhỏ, không phụ thuộc, vẫn được cân nhắc từng cái khi có lý do đo được (ví dụ `jsonrepair` cho model nhỏ, 03).

## Lý do

- Nhập framework thì phải bọc lại quản trị dữ liệu, PII, hạn mức và hợp đồng, tức vẫn viết phần khó, cộng thêm một lớp phải theo kịp phiên bản ngoài.
- Bộ chạy cần cho miền này nhỏ: các bước cố định, không đa tác tử. Tự viết thì kiểm soát được thời gian chờ, hủy và vết, những thứ đã đo được ở Phase 1 (hủy dừng trong khoảng 1 ms ở B11).

## Hệ quả

- Tự chịu trách nhiệm bảo trì bộ chạy; bù lại bằng kiểm thử đơn vị và benchmark B1–B11.
- Xem lại quyết định nếu sau Phase 5 xuất hiện nhu cầu framework làm tốt hơn hẳn, ví dụ đa tác tử thật hay quy trình dài có điểm khôi phục. Quy trình dài hiện đã có `automation/`.

## Phương án đã loại

- **LangGraph.js / Mastra:** gần nhất về ý tưởng nhưng kéo theo ESM, nhiều phụ thuộc và mô hình trạng thái riêng chồng lên quản trị dữ liệu hiện có.
- **Đa tác tử (AutoGen):** miền hiện tại có lợi khi giảm tự do của model (04 §11).
