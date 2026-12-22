# 03 — So sánh kiến trúc và đề xuất công nghệ

> Đầu vào: [01](01-current-architecture-audit.md) (audit, mã vấn đề P/R/T/C/E) và [02](02-research-and-references.md) (nghiên cứu).
> **Cách chấm:** ★★★ mạnh · ★★ khá · ★ yếu · — không có hoặc không thuộc phạm vi. Đây là **đánh giá định tính** dựa trên phần mã đã đọc, **không phải số đo**. Ô có dấu ⁽ʳ⁾ chỉ dựa trên README hoặc kiến thức chung, chưa kiểm mã.
> Cột "Harness hiện tại" được chấm theo bằng chứng ở 01, kèm mã vấn đề.

## 1. Bảng so sánh theo 14 tiêu chí

| Tiêu chí | Harness hiện tại | Harness² | LangGraph | OpenAI Agents SDK | PydanticAI | smolagents | Letta (code) | Mastra | Vercel AI SDK |
|---|---|---|---|---|---|---|---|---|---|
| **Kiến trúc** (module, mở rộng, bảo trì) | ★★ lõi v2 tách bạch; túi trạng thái, `common.js` ôm đồm (R2, R3) | ★★★ tách phương pháp/substrate/benchmark | ★★★ đồ thị + trạng thái có kiểu | ★★★ vòng chạy gọn | ★★★ kiểu chặt | ★★ tối giản | ★★ nền tảng, vừa đổi kiến trúc | ★★ đủ tính năng nhưng file lõi 500–700 KB | ★★★ đặc tả + gói nhỏ |
| **Trừu tượng nhà cung cấp** | ★ 5 adapter không đồng đều, lỗi không chuẩn, đoán theo cổng (P1–P5) | — giao cho substrate | ★★ qua LangChain⁽ʳ⁾ | ★★ `Model` + LiteLLM/any-llm | ★★★ nhiều nhà cung cấp + hồ sơ | ★★ nhiều lớp model | ★★⁽ʳ⁾ | ★★★ bộ định tuyến model qua AI SDK | ★★★ đặc tả chung, hàng chục gói |
| **Model cục bộ** | ★ ràng buộc schema chỉ Ollama + chỉ `plan_query`; LM Studio/vLLM bị coi là đám mây (P2, T2) | — | ★⁽ʳ⁾ không có chiến lược riêng | ★ qua lớp phụ | ★★ hồ sơ + chế độ `prompted` | ★★★ Transformers/MLX/vLLM, trích công cụ từ văn bản | ★⁽ʳ⁾ | ★★⁽ʳ⁾ qua gói AI SDK | ★★ `openai-compatible`, middleware trích JSON, giả lập stream |
| **Gọi công cụ** | ★★ `BaseTool` tốt; hai sổ công cụ; model không gọi công cụ gốc hỏng (T1, T3) | — | ★★⁽ʳ⁾ | ★★★ công cụ hàm, MCP, rào chắn công cụ | ★★★ | ★★ trích từ văn bản | ★★⁽ʳ⁾ | ★★★ + `tool-search`, `tool-call-filter` | ★★★ + sửa lời gọi |
| **Lập kế hoạch** | ★★★ cho miền: hợp đồng JSON + biên dịch tất định; không có kế hoạch tổng quát (R6) | ★★ tối ưu harness, không lập kế hoạch nhiệm vụ | ★★ người dùng tự vẽ đồ thị | ★ chuyển giao giữa tác tử | ★ | ★★ `planning_interval` | ★ | ★★ workflow | — |
| **Thực thi** | ★★ ngân sách theo yêu cầu tốt; hai bộ máy; phần độc lập chạy tuần tự (R1, R4) | ★★ sổ cái, substrate cô lập | ★★★ siêu bước, `Send`, ngắt chờ, điểm lưu | ★★ `max_turns`, hủy | ★★ | ★★ tổng kết khi hết bước | ★★ | ★★★ workflow tạm dừng/tiếp tục | ★★ vòng nhiều bước cơ bản⁽ʳ⁾ |
| **Kỹ thuật ngữ cảnh** | ★ ký tự/3,2; tràn = bỏ cuộc; prompt ghép chuỗi (C1–C4) | ★ | ★ do người dùng tự làm | ★★ phiên + nén | ★ bộ xử lý lịch sử⁽ʳ⁾ | ★ | ★★★ nén chủ động | ★★★ `token-limiter`, bộ xử lý | ★ |
| **Bộ nhớ** | ★★★ phân giải tham chiếu có schema, bộ nhớ dài hạn có duyệt, nhớ ngữ nghĩa; thiếu tóm tắt | ★★ thư viện kinh nghiệm | ★★★ checkpointer + store | ★★ phiên | ★ | ★ | ★★★ tầng bộ nhớ (nhưng tự sửa không duyệt) | ★★★ | — |
| **Định tuyến model** | — không có; khóa provider (§4.2) | — | ★ cạnh điều kiện | ★ | ★★ `FallbackModel` | — | ★ | ★★ `model-selection`, dự phòng phía máy chủ | ★⁽ʳ⁾ |
| **Độ tin cậy** | ★ thử lại 1 lần chỉ đám mây; không cầu dao; không dự phòng (E1–E3) | ★★ sổ cái, `preflight` | ★★★ `RetryPolicy` theo nút, tiếp tục từ điểm lưu | ★★★ lời khuyên thử lại, lỗi chuẩn hóa | ★★ dự phòng + thử lại khi kiểm schema sai | ★ | ★★⁽ʳ⁾ | ★★ `model-error-strategy` | ★★ `maxRetries`⁽ʳ⁾ |
| **Hiệu năng** | ★★ code harness ~0,2 s p50; nhưng hàng đợi chung 4 chỗ, đường dự phòng 6–11 lần gọi | ★ rất tốn (4k lần chạy/nhiệm vụ) | ★★ chi phí điểm lưu | ★★ | ★★ | ★★ | ★ nền tảng nặng | ★★ | ★★★ lớp mỏng |
| **Quan sát** | ★★ vết từng bước + báo cáo; định dạng tự chế; thiếu sức khỏe provider, chỉ số công cụ | ★★★ quỹ đạo + sổ cái | ★★★⁽ʳ⁾ (LangSmith, dịch vụ ngoài) | ★★★ span có kiểu, bộ xử lý xuất | ★★★⁽ʳ⁾ OTel/Logfire | ★⁽ʳ⁾ | ★★⁽ʳ⁾ | ★★★ | ★★ gói `otel` |
| **Bảo mật** | ★★★ quản trị theo nguồn, SQL theo cây cú pháp, PII, chống chèn lệnh; lỗ `text2sql_agent` | ★★ substrate trong container | ★ không phải trọng tâm | ★★ rào chắn | ★★ | ★ `CodeAgent` chạy mã model viết | ★ model tự sửa bộ nhớ | ★★ `pii-detector`, `prompt-injection-detector` | ★ (`policy-opa` mới) |
| **Khả năng mở rộng** | ★ thêm provider phải sửa 4–5 chỗ; 144 biến môi trường | ★★★ | ★★★ | ★★★ | ★★★ | ★★ | ★★ | ★★ bề mặt API rất rộng | ★★★ |
| **Ngôn ngữ / phù hợp dự án** | JS (CommonJS) | Python — chỉ học ý tưởng | Python/JS — không hợp | Python — chỉ học | Python — chỉ học | Python — chỉ học | TS — chỉ học | TS — hợp ngôn ngữ, không hợp quy mô | TS — hợp nhất, cân nhắc sau |

AutoGen không được chấm: dự án **đã lưu trữ và ngừng bảo trì** (02 §9).

**Đọc bảng:** không framework nào mạnh đều ở mọi tiêu chí. Harness hiện tại **mạnh nhất ở đúng chỗ khó nhất của miền** (lập kế hoạch có kiểm soát, SQL, bảo mật, bộ nhớ có duyệt) và **yếu nhất ở lớp nền** (nhà cung cấp, model cục bộ, ngữ cảnh, định tuyến, độ tin cậy, mở rộng). Các framework thì ngược lại.

## 2. Phân tích khoảng cách theo tiêu chí

| Tiêu chí | Hiện trạng (01) | Cách làm tốt nhất đã thấy | Khoảng cách | Quyết định |
|---|---|---|---|---|
| Kiến trúc | Túi trạng thái ~35 trường, `common.js` xuất ~35 ký hiệu, hàm 400 dòng (R2, R3) | Trạng thái có kiểu + bước thuần (LangGraph); vòng chạy gọn (Agents SDK) | Lớn về bảo trì, nhỏ về chức năng | **Tự làm lại** bộ chạy: `RunContext` có kiểu, bước có giao diện rõ (04 §C) |
| Nhà cung cấp | Adapter không đồng đều, lỗi dạng chuỗi, 8 nơi gọi model ngoài harness (P3–P6) | Đặc tả chung (AI SDK), `Model` + lời khuyên thử lại (Agents SDK) | Lớn | **Thay toàn bộ** bằng gói `llm/` một cửa (04 §A) |
| Năng lực model | Cờ khai tay + đoán theo cổng 11434 (P1, P2) | `ModelProfile` gộp theo lớp (PydanticAI) | Lớn | **Học và tự làm**, thêm tầng "năng lực đo được" (04 §A.3) |
| Model cục bộ | Ràng buộc schema chỉ Ollama + `plan_query` (T2) | 4 máy chủ cục bộ đều có ràng buộc JSON schema (02 §10); trích công cụ từ văn bản (smolagents) | Lớn | **Tự làm** chiến lược đầu ra 3 chế độ + phân tầng model (05) |
| Gọi công cụ | Hai sổ công cụ; model không gọi công cụ gốc không thấy schema (T1, T3) | Ba chế độ đầu ra (PydanticAI); `extract-json`, sửa văn bản (AI SDK) | Trung bình | **Gộp một sổ** + giả lập gọi công cụ có schema (04 §E) |
| Lập kế hoạch | Hợp đồng JSON + 10 bước kiểm + sửa có định hướng | Không framework nào làm tốt hơn cho hỏi đáp dữ liệu | Nhỏ | **Giữ**, thêm: schema động theo catalog, hợp đồng 2 giai đoạn cho model yếu (04 §D) |
| Thực thi | `also/breakdowns` tuần tự; dự phòng sang vòng công cụ 7,5% thành công (R1, R4) | `Send` song song (LangGraph); tổng kết khi hết bước (smolagents) | Trung bình | **Sửa**: chạy song song phần độc lập; dự phòng thông minh hơn (04 §C.4) |
| Ngữ cảnh | Ước lượng ký tự/3,2; tràn = lỗi (C1, C2) | `token-limiter` (Mastra), nén chủ động (Letta) | Lớn | **Tự làm** bộ dựng ngữ cảnh theo phần + thang xử lý tràn (04 §F) |
| Bộ nhớ | Tốt; thiếu tóm tắt cho model ngữ cảnh nhỏ | Tầng bộ nhớ + nén (Letta) | Nhỏ | **Giữ**, đặt tên tầng rõ, thêm tóm tắt tất định (04 §G) |
| Định tuyến | Không có (khóa provider) | `FallbackModel` (PydanticAI), `model-selection` (Mastra) | Lớn | **Tự làm** bộ định tuyến theo chính sách, chạy bóng trước (04 §B) |
| Độ tin cậy | 1 lần thử lại, không cầu dao (E1–E3) | `RetryPolicy` (LangGraph), lời khuyên thử lại (Agents SDK) | Lớn | **Tự làm** phân loại lỗi + chính sách thử lại + cầu dao + sức khỏe (04 §H) |
| Hiệu năng | Hàng đợi chung 4 chỗ; nhiều lần gọi ở dự phòng | Hàng đợi theo nhà cung cấp (thực hành chung) | Trung bình | **Thay** hàng đợi chung bằng hàng đợi theo provider (04 §H.5) |
| Quan sát | Vết tự chế | Span có kiểu (Agents SDK), quy ước OTel GenAI | Trung bình | **Tự làm** span theo quy ước OTel, xuất OTLP tùy chọn (04 §H.6) |
| Bảo mật | Mạnh; lỗ ở đường gọi model trực tiếp | Rào chắn dạng dây ngắt (Agents SDK), bộ xử lý (Mastra) | Nhỏ | **Giữ**, chuyển các kiểm tra thành chuỗi trung gian (middleware) bắt buộc trong `llm/` để không đường nào lọt |
| Mở rộng | Thêm provider sửa 4–5 chỗ; 144 biến môi trường | Gói adapter độc lập + hồ sơ dữ liệu | Lớn | Hồ sơ năng lực là dữ liệu; cấu hình gom về một chỗ có kiểm (04 §A.6) |

## 3. Bốn phương án tổng thể

| Tiêu chí | A. Vá tại chỗ | **B. Tiến hóa: giữ lõi, xây lại lớp nền** | C. Chuyển sang framework (Mastra / AI SDK + LangGraph.js) | D. Viết lại toàn bộ |
|---|---|---|---|---|
| Giải quyết P1–P6, C1–C2, E1–E3 | Một phần, chắp vá | **Đầy đủ** | Phần lớn (nhà cung cấp, ngữ cảnh) | Đầy đủ |
| Giữ chất lượng v2 (88,6%, 1 lần gọi) | Có | **Có** (lõi không đổi) | Rủi ro: phải chuyển hợp đồng, bộ kiểm, quản trị vào mô hình của framework | Rủi ro cao |
| Quản trị dữ liệu, PII, SQL theo cây cú pháp | Giữ | **Giữ và bịt lỗ** | Phải viết lại thành bộ xử lý/middleware của framework | Viết lại |
| Phụ thuộc mới | 0 | **0–2 gói nhỏ** (tùy chọn) | Lớn (hàng chục gói, ESM, API đổi nhanh) | 0 |
| Chi phí ước tính (chưa gồm đo) | 2–3 tuần | **~9–11 tuần** (+ ~4 tuần đo và chứng minh ở P1, P7 → tổng ~13–15 tuần) | 12–20 tuần + chi phí học | 16–24 tuần |
| Rủi ro hồi quy | Thấp | **Trung bình, kiểm soát bằng cờ + benchmark ghi/phát lại** | Cao | Rất cao |
| Model cục bộ | Cải thiện ít | **Cải thiện lớn** (05) | Trung bình (vẫn phải tự làm phân tầng) | Lớn |
| Kết luận | Không đủ | **Chọn** | Không chọn | Không chọn |

Các con số chi phí là **ước lượng kỹ thuật**, không phải số đo; chia nhỏ ở [07](07-migration-roadmap.md).

**Lý do chọn B:**
1. Số đo cho thấy lõi v2 đã đúng hướng (88,6% với 1 lần gọi). Vấn đề chất lượng nằm ở dự phòng (7,5%), ở các lần gọi phụ và ở lớp nền, không phải ở lõi.
2. Code harness chỉ chiếm ~3% thời gian (01 §1.5). Viết lại toàn bộ không làm nhanh hơn; giảm số lần gọi và token mới làm nhanh hơn.
3. Framework không có thứ dự án khó làm nhất (biên dịch SQL có kiểm, quản trị theo nguồn); chuyển sang framework là thay phần mạnh để lấy phần dễ.
4. Nguyên tắc 5 "không giữ thành phần cũ chỉ vì đã có": phương án B **thay hẳn** lớp nhà cung cấp, sổ công cụ, hàng đợi chung, ước lượng token, túi trạng thái; chỉ giữ phần có số đo chứng minh tốt.

## 4. Đề xuất công nghệ

### 4.1 Nên tích hợp ngay

| Thành phần | Lý do | Lợi ích | Chi phí | Rủi ro | Ưu tiên |
|---|---|---|---|---|---|
| Ràng buộc JSON schema ở **mọi** máy chủ hỗ trợ: Ollama `format`, OpenAI-compat `response_format.json_schema` (vLLM, llama.cpp, LM Studio⁽ʳ⁾), Gemini `responseJsonSchema`, llama.cpp `json_schema` | Đã có sẵn ở máy chủ suy luận, chỉ cần adapter gửi đúng tham số (P3, T2) | Đầu ra hợp lệ về cấu trúc gần như luôn đúng cho mọi bước có cấu trúc; mở đường cho model cục bộ | Thấp (sửa adapter + chiến lược đầu ra) | Một số máy chủ không hỗ trợ từ khóa schema nâng cao → cần biến đổi schema theo hồ sơ | **P0** |
| Dò năng lực tự động: Ollama `/api/show`, llama.cpp `/props`, OpenAI-compat `/v1/models` | API có sẵn, đã dùng một phần cho ảnh | Bỏ đoán theo cổng 11434; biết cửa sổ ngữ cảnh thật, có công cụ/suy nghĩ/ảnh hay không | Thấp | Máy chủ trả thông tin thiếu → vẫn cần lớp khai báo và quản trị ghi đè | **P0** |
| Dùng `usage` thật để hiệu chỉnh đếm token | Số liệu đã có trong mọi phản hồi | Giảm sai số ngân sách và tràn ngữ cảnh | Thấp | Lần đầu chưa có số → dùng ước lượng hiện tại | **P1** |

### 4.2 Nên học nhưng tự triển khai

| Thành phần | Học từ | Lý do tự làm | Lợi ích | Chi phí | Rủi ro | Ưu tiên |
|---|---|---|---|---|---|---|
| Sổ năng lực model gộp theo lớp | PydanticAI `ModelProfile` | Python; cần thêm tầng "đo được" và quản trị ghi đè | Bỏ heuristic; thích nghi theo model | Trung bình | Hồ sơ sai → hành vi sai; giảm bằng dò + đo | P0 |
| Ba chế độ đầu ra có cấu trúc + trích, sửa JSON + thử lại bằng lỗi Ajv | PydanticAI, AI SDK (`inject-json-instruction`, `repair-text`, `extract-json`) | Phải gắn với Ajv, ngân sách và vết của dự án | Mọi bước có cấu trúc dùng chung một đường đáng tin | Trung bình | Sửa JSON quá tay có thể "đoán" sai ý model → chỉ sửa cú pháp, ngữ nghĩa vẫn do Ajv + bộ kiểm | P0 |
| Lỗi chuẩn hóa + lời khuyên thử lại (`retryAfter`, đã stream hay chưa, an toàn khi phát lại) | OpenAI Agents SDK | Đơn giản, không cần thư viện | Thử lại đúng chỗ, không thử lại khi đã hiện chữ cho người dùng | Thấp | — | P0 |
| Chính sách thử lại theo bước, cầu dao, sức khỏe provider | LangGraph `RetryPolicy`, thực hành chung | Cần trạng thái dùng chung giữa các yêu cầu trong tiến trình | Provider chết không làm treo yêu cầu | Trung bình | Cầu dao mở nhầm → chặn provider tốt; giảm bằng ngưỡng tối thiểu + thăm dò nửa mở | P1 |
| Chuỗi trung gian (middleware) quanh lời gọi model | Mastra processors, AI SDK middleware | Đã có các bước (PII, hạn mức, ngân sách, chi phí) nhưng rải rác | Mọi lời gọi model đi qua cùng kiểm tra, không lọt | Thấp | Thứ tự trung gian sai → kiểm thử thứ tự bắt buộc | P0 |
| Trạng thái chạy có kiểu, bước có giao diện | LangGraph, Agents SDK | Mô hình đồ thị đầy đủ là thừa cho lượt chat ngắn | Kiểm thử từng bước độc lập; dễ thêm chiến lược | Trung bình–cao | Hồi quy trong bộ máy chính → chạy song song bằng cờ | P1 |
| Trích lời gọi công cụ từ văn bản, tổng kết khi hết bước | smolagents | Nhỏ, dễ tự viết | Model không gọi công cụ gốc vẫn dùng được | Thấp | Trích nhầm → luôn kiểm bằng schema | P1 |
| Dựng ngữ cảnh theo phần có ngân sách, nén theo ưu tiên, tóm tắt tất định | Mastra `token-limiter`, Letta nén | Phải theo định dạng phần của dự án và quy tắc "phần ổn định trước" cho lưu đệm | Hết `CONTEXT_BUDGET_EXCEEDED` vô lý; chạy được trên model 8k | Trung bình | Bỏ nhầm thông tin quan trọng → mức ưu tiên + phần "bắt buộc" không được bỏ | P1 |
| Span theo quy ước OpenTelemetry GenAI | Agents SDK tracing, OTel | Vết hiện có đã đủ dữ liệu, chỉ cần chuẩn hóa | Xem được bằng công cụ chuẩn (Jaeger, Grafana Tempo) nếu muốn | Thấp | Đổi định dạng vết làm hỏng `report:pipeline` → giữ trường cũ, thêm trường mới | P2 |
| Harness là dữ liệu: gói prompt theo họ model, có phiên bản + vân tay; vòng cải tiến ngoại tuyến có ngân sách | Harness² | Python, gắn OpenCode/Codex; dự án có oracle đáp án nên làm gọn hơn | Cải thiện model cục bộ có bằng chứng, không đoán | Trung bình | Tối ưu quá khớp bộ ca → tách bộ ca kiểm giữ lại | P2 |

### 4.3 Có thể dùng dưới dạng thư viện (tùy chọn, quyết sau khi đo)

| Thư viện | Dùng cho | Lý do cân nhắc | Rủi ro | Ưu tiên |
|---|---|---|---|---|
| `jsonrepair` (JS, không phụ thuộc) | Sửa cú pháp JSON hỏng từ model nhỏ | Nhiều trường hợp biên (cắt cụt, nháy đơn, chú thích) mà tự viết tốn công | Thêm 1 phụ thuộc; cần đọc mã trước khi thêm. Phương án thay: tự viết bộ sửa tối thiểu + bộ ca kiểm | P1 (chỉ thêm nếu bộ ca sửa JSON tự viết không đạt) |
| `@opentelemetry/api` + bộ xuất OTLP | Xuất span ra hệ thống quan sát ngoài | Chuẩn công nghiệp; chỉ tải khi bật | Kéo thêm gói khi bật; mặc định tắt | P3 |
| Vercel AI SDK (gói provider) | Thay adapter đám mây | Độ phủ nhà cung cấp lớn | API đổi nhanh (V4), ESM, Ollama chỉ qua gói cộng đồng, mất tham số gốc | **Spike sau Phase 4**, không trong lộ trình chính |
| LiteLLM (sidecar Python) | Cổng thống nhất >100 provider | Hữu ích nếu khách hàng có nhiều provider lạ | Thêm một dịch vụ, một tầng mạng, một ngôn ngữ | Chỉ khi có nhu cầu thật; adapter OpenAI-compat đã nói chuyện được với LiteLLM |

### 4.4 Không nên tích hợp

| Thành phần | Lý do |
|---|---|
| LangGraph (Python/JS) làm bộ chạy | Điểm lưu mỗi bước thừa cho lượt chat ~4 s; workflow dài đã có bộ chạy riêng; đổi mô hình lập trình |
| Mastra làm khung chính | Quá lớn (file lõi 550–730 KB), trùng lưu trữ/bộ nhớ/quan sát với PostgreSQL + quản trị; giấy phép cần kiểm |
| Letta | Là nền tảng; V1 đã lưu trữ; model tự sửa bộ nhớ trái quy trình duyệt |
| AutoGen | Ngừng bảo trì |
| smolagents `CodeAgent` / mọi cơ chế thực thi mã do model sinh | Trái nguyên tắc "model không viết SQL/mã được thực thi" |
| Tối ưu harness tự động trên lưu lượng thật (kiểu Harness² chạy online) | Không kiểm soát được chi phí và chất lượng; chỉ làm ngoại tuyến có duyệt |
| Bất kỳ SDK chính thức theo từng nhà cung cấp (openai, @google/genai, @anthropic-ai/sdk) | Adapter `fetch` hiện tại đủ dùng, mỏng, không phụ thuộc; SDK kéo theo phiên bản và kiểu riêng |

### 4.5 Nên thay thế hoàn toàn thành phần hiện tại

| Thành phần hiện tại | Thay bằng | Lý do (mã vấn đề) |
|---|---|---|
| `assistant/adapters/*` + `adapterKind()` + `isLocalProvider()` + HTTP riêng của `text2sql_agent.js` | Gói `src/backend/llm/` (giao diện thống nhất, adapter theo giao thức, hồ sơ năng lực) | P1–P6 |
| `recoverable()` phân loại lỗi bằng regex | `llm/errors.js` với lớp lỗi chuẩn | P5, E1 |
| Hàng đợi chung 4 chỗ cho mọi model (`governance/admission.js` phần model) | Hàng đợi theo provider + trần toàn cục | §4.13, CĐ3 |
| `context_budget.estimateTokens` (ký tự/3,2) và ước lượng ký tự/3 trong `dispatchChecked` | `llm/tokens.js` hiệu chỉnh theo `usage` | C1 |
| `assistant/tool_registry.js` + `agent/tools/ToolManager` song song | Một sổ công cụ `agent/tools/registry.js` | T1 |
| Túi trạng thái `s` + `steps/common.js` | `RunContext` có kiểu + bước có giao diện | R2, R3 |
| 8 nơi gọi model trực tiếp | `llm.generate()` / `llm.stream()` | P6 |
| 6 biến `LOCAL_MODEL_*` không dùng (chỉ có trong `.env` thật, không có trong `.env.example`) | Ghi vào tài liệu vận hành để người dùng tự xóa khỏi `.env`; không tự sửa `.env` | §4.11 |

**Giữ nguyên (đã chứng minh tốt):** hợp đồng v2 + 10 bước kiểm + sửa có định hướng, `query_compiler`, `governance/sql_policy`, quản trị theo nguồn, che PII, kiểm số liệu/trích dẫn sau model, `RequestExecutionBudget`, luồng câu trả lời đã kiểm, phong bì kết quả công cụ v1, bộ nhớ có duyệt, PostgreSQL + Qdrant.

## 5. Trả lời câu hỏi 2 và 3 của nhiệm vụ

**Câu 2 — Kiến trúc nào có giải pháp tốt hơn?** Không có kiến trúc nào tốt hơn *toàn bộ*. Tốt hơn *từng phần*: PydanticAI (năng lực model, đầu ra có cấu trúc), OpenAI Agents SDK (lỗi, thử lại, rào chắn, truy vết), LangGraph (chính sách thử lại theo bước, trạng thái có kiểu), Mastra và AI SDK (chuỗi trung gian, sửa JSON, quản lý token), smolagents (model không gọi công cụ gốc), Letta (nén ngữ cảnh, tầng bộ nhớ), Harness² (harness là dữ liệu, cải tiến có bằng chứng), và chính các máy chủ suy luận cục bộ (ràng buộc JSON schema).

**Câu 3 — Nên học và tích hợp gì?** Tích hợp ngay: ràng buộc schema ở mọi máy chủ, dò năng lực tự động, hiệu chỉnh token bằng `usage`. Học và tự làm: sổ năng lực, ba chế độ đầu ra, lỗi chuẩn hóa, thử lại + cầu dao, chuỗi trung gian, trạng thái có kiểu, dựng ngữ cảnh theo phần, span chuẩn, gói prompt theo họ model. Thư viện chỉ cân nhắc sau khi đo: `jsonrepair`, OpenTelemetry. Không tích hợp framework nào làm khung chính.
