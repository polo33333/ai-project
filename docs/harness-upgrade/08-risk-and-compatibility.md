# 08 — Rủi ro và tương thích

> Thang đánh giá: **Khả năng** (Thấp / Trung bình / Cao) × **Ảnh hưởng** (Thấp / Trung bình / Cao). Mỗi rủi ro có cách phòng, dấu hiệu phát hiện và cách lui.

## 1. Bảng rủi ro

| # | Rủi ro | Khả năng | Ảnh hưởng | Phòng ngừa | Phát hiện | Cách lui |
|---|---|---|---|---|---|---|
| K1 | **Hồi quy chất lượng v2** khi tách `contract_pipeline.run` thành bước, chuyển RULES sang gói prompt | Trung bình | Cao | Gói prompt `default` phải tái tạo đúng prompt cũ (so băm) trước mọi sửa; tách từng bước kèm oracle + replay; cờ riêng | B2/B5/B6 oracle/replay khác kết quả; `report:pipeline` tỉ lệ thành công v2 giảm | Tắt cờ → đường cũ |
| K2 | **Lọt kiểm tra bảo mật** (PII, điểm đến model, hạn mức) khi chuyển 8 nơi gọi model | Trung bình | Cao | Chuỗi trung gian bắt buộc, kiểm thử thứ tự; ca quét mã cấm `require` adapter ngoài `llm/`; chuyển từng nơi một | `eval:injection`; ca kiểm "mọi lời gọi có span trung gian PII khi `deployment≠local`" | Lớp tương thích trả về đường cũ cho nơi đó |
| K3 | **Adapter mới khác hành vi tinh tế** (Gemini `thoughtSignature`, Responses `responseItems`, stream) | Trung bình | Cao | Kiểm thử bằng phản hồi ghi sẵn; replay; live tập nhỏ Gemini Payment | B6 live; lỗi 400 tăng trong chỉ số theo lớp lỗi | `LLM_CLIENT=legacy` |
| K4 | **Ràng buộc schema làm chậm hoặc bị máy chủ từ chối** (schema lớn, enum dài, từ khóa không hỗ trợ) | Trung bình | Trung bình | Biến đổi schema theo dialect; giới hạn `maxEnum`; chế độ dự phòng native → tool → prompted; đo ở bộ đo năng lực | TTFT tăng; lỗi 400 schema; `strategy.outputMode` dự phòng tăng | `CONTRACT_SCHEMA=static`; tắt `STRUCTURED_OUTPUT_V3` |
| K5 | **Bộ định tuyến chọn model khác** làm kết quả khó đoán hoặc vi phạm chính sách dữ liệu | Thấp | Cao | Lọc chính sách trước chấm điểm; mặc định = model người dùng chọn; chạy bóng ≥ 7 ngày; khóa theo lựa chọn | Span `route.shadow` có quyết định vi phạm; kiểm thử chính sách | `ROUTER_MODE=off` |
| K6 | **Cầu dao mở nhầm** chặn provider tốt | Thấp | Trung bình | Ngưỡng tối thiểu 5 lời gọi; chỉ lỗi `overloaded/timeout/network`; nửa mở thăm dò | Chỉ số số lần mở; khiếu nại "provider không dùng được" | Tắt cầu dao bằng cấu hình (giữ thử lại) |
| K7 | **Thử lại làm tăng chi phí** hoặc lặp tác động | Thấp | Trung bình | Không thử lại sau khi đã stream; không thử lại công cụ `write/external`; ngân sách yêu cầu vẫn trừ mỗi lần thử | Chỉ số thử lại/lượt; chi phí/lượt | Giảm `maxAttempts` |
| K8 | **Hàng đợi theo provider** làm tăng tải đồng thời lên Gemini (8 thay vì 4) → 429 nhiều hơn | Trung bình | Trung bình | `concurrency` theo hồ sơ, đặt theo hạn mức tài khoản; trần toàn cục 16; đo B10 | 429 `rate_limit` tăng | `ADMISSION_MODE=global` |
| K9 | **Đếm token hiệu chỉnh sai** (ít mẫu, lệch theo loại nội dung) → tràn hoặc bỏ ngữ cảnh quá tay | Thấp | Trung bình | Chế độ `log` trước; kẹp [2,0; 5,0]; biên an toàn 8% | Sai số ước lượng trong báo cáo | `TOKEN_CALIBRATION=log` |
| K10 | **Thang xử lý tràn bỏ nhầm thông tin quan trọng** | Trung bình | Trung bình | Phần `priority: 0` không bao giờ bị bỏ; tóm tắt tất định từ ảnh chụp lượt; ghi `footprint` trước/sau | B8; câu nối tiếp sai tăng (B2) | Tắt nấc nén tương ứng |
| K11 | **Bộ nhớ đệm hợp đồng trả kết quả cho người dùng khác quyền** khi đổi khóa đệm | Thấp | Cao | Khóa đệm gồm định danh gói bảng/quyền/catalog; kiểm thử hai người dùng khác quyền cùng câu hỏi | Ca kiểm thử quyền | Tắt đệm hợp đồng |
| K12 | **Phạm vi phình** (làm hết mọi mục 04 cùng lúc) | Cao | Trung bình | Thứ tự ưu tiên 07 cuối; mỗi phase có cửa kiểm; PR nhỏ | Phase kéo dài > 1,5 lần ước lượng | Cắt theo danh sách "có thì tốt" |
| K13 | **Thiếu số đo model cục bộ** → thiết kế tầng T2/T3 dựa trên giả thuyết | Cao | Trung bình | Bộ đo năng lực sẵn sàng; ngưỡng tầng là tham số; B4 khi người dùng cho chạy | — | Giữ model cục bộ ở chế độ thử nghiệm, không khuyến nghị production |
| K14 | **Chi phí đánh giá live vượt dự kiến** | Thấp | Thấp | Tập 40 ca; chạy theo mốc; người dùng duyệt từng lần | Số lời gọi thực tế trong báo cáo | Giảm tập ca |
| K15 | **Ghim ngày lọt sang production** | Thấp | Cao | Cờ chỉ có hiệu lực trong tiến trình đánh giá; ca kiểm thử chứng minh | Ca kiểm thử | Gỡ cờ |
| K16 | **Hai bộ chạy song song lâu ngày** làm tăng gánh bảo trì | Trung bình | Trung bình | Mốc gỡ rõ ở Phase 8; sửa lỗi chỉ ở v3 sau khi bật mặc định (trừ lỗi nghiêm trọng) | Số PR sửa cả hai đường | Đẩy nhanh Phase 8 sau khi người dùng xác nhận |
| K17 | **Phụ thuộc mới** (`jsonrepair`, OpenTelemetry) mang lỗi hoặc rủi ro chuỗi cung ứng | Thấp | Trung bình | Chỉ thêm sau khi tự viết không đạt; đọc mã trước khi thêm; khóa phiên bản; OTel tải lười, mặc định tắt | `npm audit` | Gỡ, dùng bản tự viết |

## 2. Tương thích

### 2.1 API HTTP và giao diện

| Thành phần | Cam kết |
|---|---|
| `POST /api/chat`, `/api/chat/stream`, tích hợp, nhúng | Không đổi hình dạng yêu cầu/phản hồi. Sự kiện SSE hiện có giữ nguyên; sự kiện mới (nếu có) là sự kiện thêm, trình duyệt cũ bỏ qua được |
| Luồng câu trả lời (`<final_answer>`, xem trước/chốt/đặt lại) | Giữ nguyên `chat_answer_stream.js` |
| `trace` lưu cùng lịch sử chat | Giữ mọi trường cũ (`MODEL_USAGE`, `V2_*`, `ROUTING_DECISION`…); trường mới là trường thêm → `report:pipeline` và trang lịch sử không vỡ |
| Trang quản trị provider | Trường mới (`deployment`, `protocol`, `modelGroup`, `concurrency`, ghi đè hồ sơ) là tùy chọn; bản ghi cũ hiển thị giá trị suy ra |
| Route mới | `GET /api/admin/ai/health` (chỉ đọc, quyền quản trị) |

### 2.2 Dữ liệu

| Dữ liệu | Cam kết |
|---|---|
| PostgreSQL (kho tài liệu JSON) | Không đổi định dạng kho hiện có. Kho mới (nếu cần): `llm_profiles_measured`, `llm_token_calibration` — khai báo trong `request_stores` như quy ước hiện tại |
| Bản ghi provider | Đọc được bản ghi cũ không cần chuyển đổi; ghi trường mới chỉ khi quản trị lưu lại. **Không chạy chuyển đổi hàng loạt** trên dữ liệu thật; nếu cần, chạy trên bản sao lưu trước và được người dùng duyệt |
| Qdrant | Không đổi bộ sưu tập, không đổi mô hình nhúng |
| IPMS SQL Server | **Chỉ đọc**, như hiện nay; benchmark dùng cùng quyền chỉ đọc |
| Lịch sử chat cũ | Đọc được bằng bộ chuyển tin nhắn cũ ↔ phần chuẩn (P2 kiểm hai chiều) |
| Bản sao lưu `ai-project-19122026_harness_v1.rar` | Không đụng tới |

### 2.3 Cấu hình

| Biến | Cam kết |
|---|---|
| `HARNESS_PIPELINE`, `AI_PROVIDER_MAX_REPAIRS`, `AI_GEMINI_STABLE_SYSTEM`, các `AI_*` hiện có | Giữ nghĩa; `llm/config.js` đọc chúng như cũ |
| `LOCAL_MODEL_THINK`, `LOCAL_MODEL_STRUCTURED_CONTRACT`, `LOCAL_MODEL_SKILL_CORE_ENABLED`, `LOCAL_MODEL_FEW_SHOT_ENABLED`, `LOCAL_MODEL_ALLOW_CLOUD_FALLBACK` | Giữ nghĩa trong giai đoạn chuyển tiếp; ánh xạ sang hồ sơ/chính sách mới; đánh dấu lỗi thời ở Phase 8 khi hồ sơ thay thế hoàn toàn |
| 6 biến `LOCAL_MODEL_*` đã không còn dùng (chỉ có trong `.env`) | Liệt kê trong tài liệu vận hành; người dùng tự xóa |
| Cờ mới (07 "Cờ dùng trong lộ trình") | Mặc định = hành vi cũ |

### 2.4 Nhà cung cấp và model

| Trường hợp | Hành vi |
|---|---|
| Provider người dùng đã cấu hình (Gemini Payment, Ollama Local…) | Chạy như cũ; hồ sơ suy ra từ bản ghi + dò |
| Provider tương thích OpenAI trên máy nội bộ (LM Studio, vLLM, llama.cpp) | **Thay đổi có chủ đích:** được coi là `local` (thời gian chờ cục bộ, không che PII, hàng đợi 1 chỗ). Quản trị đặt lại `deployment` nếu muốn |
| Người dùng chọn model cụ thể | Không chuyển sang model khác, trừ nhóm model do quản trị định nghĩa |
| Nguồn dữ liệu "chỉ cục bộ" | Chỉ model `local`/`private`, như quy tắc quản trị hiện tại |

## 3. Kế hoạch lui (rollback)

1. Mọi thay đổi hành vi nằm sau cờ (07); lui = đổi cờ, khởi động lại tiến trình, không cần triển khai lại.
2. Mã cũ giữ nguyên tới Phase 8; Phase 8 chỉ bắt đầu khi người dùng xác nhận.
3. Trước Phase 8: sao lưu bằng `scripts/backup_all.js` (hiện có); gỡ theo PR nhỏ, mỗi PR lui được bằng `git revert`.
4. Không có thay đổi dữ liệu không đảo ngược trong toàn lộ trình.

## 4. Điều kiện dừng lộ trình

Dừng và báo người dùng nếu:
- Sau Phase 5, B6 live kém số nền quá biên "không kém hơn" và không tìm được nguyên nhân trong 1 tuần.
- Phát hiện lỗ bảo mật do kiến trúc mới mà không vá được trong cùng phase.
- Chi phí harness (B1 replay) tăng > 200 ms p50 mà không giảm được.
