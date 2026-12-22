# ADR 0002 — Phân tầng model T1/T2/T3 theo năng lực đo được

**Trạng thái:** Đã duyệt (19/12/2026) · **Liên quan:** [04 §A.3–A.4](../04-proposed-architecture.md), [05](../05-provider-and-local-llm-strategy.md)

## Bối cảnh

- Harness hiện coi model là "cục bộ" hay "đám mây" theo giao thức và địa chỉ (cổng 11434, `apiFormat: ollama`). LM Studio hay vLLM trên máy nội bộ nói giao thức OpenAI nên bị coi là đám mây; ngược lại, khả năng gọi công cụ và trả JSON không được xét.
- Model cục bộ hiện chưa được tinh chỉnh. Các lần đánh giá cục bộ cũ đạt 7–8/14 ca, so với 14/14 của Gemini trên cùng bộ (`artifacts/live-eval`, 26–27/10).
- Vòng công cụ tự do cần model rất vững; hợp đồng có schema thì model yếu hơn vẫn làm được.

## Quyết định

1. Mỗi model có một hồ sơ năng lực, gộp theo lớp: mặc định → họ model → dò tự động → số đo → quản trị ghi đè. Mỗi trường ghi rõ nguồn.
2. Tầng suy ra từ hồ sơ, không do giao thức quyết định:
   - **T1:** công cụ gốc và JSON đáng tin, ngữ cảnh ≥ 32k. Được dùng mọi chiến lược, kể cả vòng công cụ.
   - **T2:** JSON có ràng buộc schema, ngữ cảnh ≥ 8k. Dùng hợp đồng, không dùng vòng công cụ tự do.
   - **T3:** còn lại. Dùng hợp đồng hai giai đoạn, mỗi bước nhỏ.
3. Chưa có số đo thì xếp tầng tạm và vết ghi rõ là tầng tạm. Ngưỡng là giả thuyết, chỉnh theo nhóm đo B4.
4. Nơi chạy (`local` / `private` / `cloud`) là một trường riêng, mặc định suy từ địa chỉ, quản trị sửa được.

## Lý do

- Model cục bộ hỏng chủ yếu vì phải làm việc vượt sức (vòng công cụ, JSON tự do). Phân tầng cho nó việc vừa sức thay vì đổi cả kiến trúc.
- Tách nơi chạy khỏi giao thức sửa lỗi phân loại hiện nay (05, P2), và quan trọng cho quản trị dữ liệu: nguồn "chỉ AI cục bộ" phải nhận diện đúng model chạy nội bộ.

## Hệ quả

- Cần bộ đánh giá năng lực (05 §4) để có số đo. Đo model cục bộ (B4) chỉ chạy khi người dùng yêu cầu.
- Tầng chỉ có tác dụng khi bộ định tuyến bật (Phase 4, chạy bóng trước). Mặc định mọi bước vẫn dùng model người dùng chọn.

## Phương án đã loại

- **Một danh sách model cố định trong mã:** lỗi thời ngay khi thêm model.
- **Để quản trị tự chọn chiến lược cho từng model:** khó dùng, dễ chọn sai; vẫn cho ghi đè ở lớp cuối.
