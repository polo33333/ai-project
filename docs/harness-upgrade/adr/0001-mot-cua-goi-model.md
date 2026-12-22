# ADR 0001 — Mọi lời gọi model đi qua một cửa `llm/`

**Trạng thái:** Đã duyệt (19/12/2026) · **Liên quan:** [04 §A, §H](../04-proposed-architecture.md), [01 P1–P6](../01-current-architecture-audit.md)

## Bối cảnh

- Có 6 adapter (`assistant/adapters/*`), mỗi cái tự đọc trường riêng của tin nhắn (`rawParts`, `responseItems`, `reasoning_content`, `thinking`) và tự báo lỗi bằng chuỗi; lớp trên đoán lỗi bằng biểu thức chính quy.
- Có 8 nơi gọi model không qua bước điều phối của harness (danh sách trong `src/backend/llm/purposes.js` → `DIRECT_CALLERS`). Kiểm tra quản trị dữ liệu, che PII, hạn mức và hàng đợi gắn ở `dispatchToProvider`; nơi nào đi đường khác sẽ lọt.
- Số nền 19/12: lỗi provider được xử lý không đều. 429 có thời gian chờ thì tự thử lại được; còn 503 lặp lại, model treo, hay luồng trả lời bị cắt thì pipeline v2 bỏ dở và chuyển sang vòng cũ. Model treo bắt người dùng chờ đủ 30 giây.
- Cách ước lượng token hiện tại (ký tự ÷ 3,2) lệch trung bình 27% so với số nhà cung cấp báo (2.314 lần gọi Gemini).

## Quyết định

1. Tạo gói `src/backend/llm/` là cửa duy nhất gọi model: `createLlmClient(runCtx)` → `generate`, `stream`.
2. Thiếu `runCtx` (tín hiệu hủy, hạn chót, ngữ cảnh quản trị, người dùng) thì không gọi được.
3. Các kiểm tra hiện có (quản trị dữ liệu, PII, hạn mức, ngân sách, chi phí, vết) thành chuỗi trung gian bắt buộc, theo đúng thứ tự hiện nay.
4. Tin nhắn dạng phần (`llm/types.js`). Dữ liệu riêng của nhà cung cấp là phần "opaque", chỉ adapter đó đọc.
5. Lỗi phân 11 lớp có cấu trúc (04 §H.1), thay cho regex.
6. Adapter chỉ lo giao thức. Việc model chạy ở đâu (`deployment`) tách khỏi giao thức nó nói.

## Lý do

- Một cửa thì kiểm tra bảo mật không thể bị bỏ qua, và có kiểm thử quét mã để giữ điều đó (09 mục 3.8).
- Lỗi có lớp thì quyết định thử lại hay chuyển model được viết một lần, đo được bằng proxy bơm lỗi (B9).
- Đã kiểm được việc chuyển tin nhắn cũ ↔ mới không mất dữ liệu: 18 dạng mẫu từ các adapter và 124 tin nhắn harness thật (`tests/llm_types.test.js`, `npm run bench -- --check-messages`).

## Hệ quả

- Giai đoạn chuyển: `LLM_CLIENT=v3` bật đường mới; mặc định giữ đường cũ (09 mục 3.7).
- 8 nơi gọi trực tiếp chuyển ở Phase 4; `text2sql_agent.js` chuyển trước (đi HTTP riêng).
- Adapter cũ chỉ gỡ sau khi người dùng xác nhận đường mới ổn định trên máy chủ.

## Phương án đã loại

- **Giữ adapter, chỉ vá từng chỗ:** không bịt được đường gọi trực tiếp, lỗi vẫn là chuỗi.
- **Dùng thư viện gateway ngoài (LiteLLM proxy, AI SDK):** thêm tiến trình hoặc phụ thuộc lớn. Thư viện không biết quản trị dữ liệu theo nguồn của hệ thống, nên kiểm tra vẫn phải viết lại ở ngoài.
