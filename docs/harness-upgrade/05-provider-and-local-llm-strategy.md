# 05 — Chiến lược nhà cung cấp đám mây và model cục bộ

> Bổ sung cho [04](04-proposed-architecture.md) §A, §B, §E. Mục tiêu: model cục bộ nhỏ làm được câu hỏi dữ liệu phức tạp **một cách ổn định**, không cần model rất lớn.
> **Hiện trạng đo được:** từ 24/10 không có lượt chat nào dùng model cục bộ; v2 với model cục bộ mới có 7 lượt (01 §1.6). Mọi kết luận về chất lượng model cục bộ dưới đây là **giả thuyết cần đo** (B4, 06), trừ khi ghi khác.
> Theo quyết định trước đây của người dùng, **chưa chạy đánh giá model cục bộ** cho tới khi người dùng yêu cầu; tài liệu này chuẩn bị sẵn phương pháp.

## 1. Vì sao model cục bộ không chỉ là "một provider khác"

| Khác biệt | Hệ quả cho harness |
|---|---|
| Năng lực rất khác nhau giữa các model, kể cả cùng họ, cùng kích thước nhưng khác mức lượng tử hóa | Không thể khai báo tĩnh; phải dò và đo (04 §A.3) |
| Cửa sổ ngữ cảnh do máy chủ cấu hình (`num_ctx`, `n_ctx`), không phải do model quyết | Phải đọc từ máy chủ và gửi `num_ctx` rõ ràng; không dựa mặc định máy chủ |
| Tốc độ thấp (vài chục token/giây trên GPU phổ thông, thấp hơn nhiều trên CPU) | Mỗi lần gọi thêm là vài giây; token suy luận đắt hơn cả token trả lời |
| Thường chạy 1 yêu cầu/lúc | Cần hàng đợi riêng; không được chặn các model khác (04 §H.5) |
| Nhiều model không có gọi công cụ gốc, hoặc có nhưng không ổn định | Cần chế độ giả lập và ràng buộc (04 §E.4) |
| Máy chủ hỗ trợ **giải mã ràng buộc theo JSON schema** (Ollama, llama.cpp, vLLM; LM Studio cần xác minh) | Lợi thế lớn: cấu trúc đầu ra có thể đúng gần như tuyệt đối, kể cả với model nhỏ |
| Dữ liệu không rời máy chủ nội bộ | Là đích hợp lệ cho nguồn dữ liệu "chỉ cục bộ" (quản trị theo nguồn) |

## 2. Bảy tình huống và cách xử lý

| Tình huống | Nhận biết | Cách harness xử lý |
|---|---|---|
| **Model nhỏ, ngữ cảnh thấp** (≤ 8k) | `contextWindow` từ dò/khai báo | Tầng T3 hoặc T2 → hợp đồng 2 giai đoạn (04 §D.3); catalog tối đa 8 bảng, cột rút gọn; tóm tắt lịch sử tất định (04 §F.3) giữ 2 lượt; mô tả công cụ `compact`; giới hạn đầu ra nhỏ |
| **Không có gọi công cụ** | `tools.native = false` | Không cần công cụ cho đường chính: hợp đồng là **đầu ra có cấu trúc**, không phải lời gọi công cụ. Khi cần công cụ → chế độ `constrained` hoặc `emulated` (04 §E.4) |
| **Có gọi công cụ nhưng không ổn định** | `tools.reliability < 0,95` (đo) | Không dùng gọi công cụ gốc; dùng `constrained` (máy chủ ép schema); kiểm Ajv; ghi hồ sơ đo được |
| **Có JSON nhưng không đảm bảo schema** (`json_object` chỉ đảm bảo JSON hợp lệ) | `structured.constrained = json_object` | Chế độ `prompted` + `json_object`: chèn schema rút gọn + ví dụ; trích, sửa cú pháp, Ajv, sửa 1 lần kèm lỗi; ưu tiên schema phẳng, ít lồng |
| **Suy luận chậm** (model có chế độ suy nghĩ) | `reasoning.supported` | Tắt suy nghĩ ở bước có cấu trúc khi có ràng buộc schema (`think:false`), trừ khi đo thấy tốt hơn; bật cho bước khó nếu ngân sách cho phép; bỏ thẻ `<think>` theo hồ sơ; thời gian chờ TTFT lấy từ tốc độ đo |
| **Tốc độ suy luận thấp** | `speed.outputTokPerSec` thấp | Giảm số lần gọi (gộp phân giải hội thoại vào hợp đồng, 04 §G); hiển thị câu trả lời tất định từ dữ liệu, bỏ lần gọi nhận xét khi chậm; stream tiến độ cho người dùng |
| **Phần cứng giới hạn** | `limits.concurrency`, độ trễ đo | Hàng đợi 1 chỗ/model; `keep_alive` đủ dài để không nạp lại model; làm ấm (warm-up) khi khởi động nếu quản trị bật; hết hàng đợi → trả lời "đang bận" sớm thay vì chờ hết giờ |

## 3. Đánh giá chín phương án

| Phương án | Là gì | Hiệu quả khi | Chi phí | Rủi ro | Kết luận | Triển khai ở |
|---|---|---|---|---|---|---|
| **Gọi công cụ bằng prompt** | Mô tả công cụ trong prompt, model trả văn bản theo mẫu | Model không có công cụ gốc lẫn ràng buộc schema | Thấp | Model nhỏ hay lệch mẫu; tốn token mô tả | **Dùng làm tầng cuối** (`emulated`) | `tools/modes/emulated.js` |
| **Giả lập gọi công cụ** | Harness đổi kết quả văn bản/JSON thành `tool_call` chuẩn, lớp trên không biết khác biệt | Mọi model không gốc | Thấp | Trích nhầm → luôn kiểm Ajv | **Dùng** (bắt buộc cho giao diện thống nhất) | `tools/modes/*`, `strategies/tool_calling.js` |
| **Đầu ra ràng buộc theo JSON schema** | Máy chủ chỉ cho sinh token hợp lệ theo schema/ngữ pháp | Máy chủ hỗ trợ (Ollama `format`, llama.cpp `json_schema`/`grammar`, vLLM) | Thấp (tham số có sẵn) | Schema phức tạp làm chậm sinh hoặc không được hỗ trợ đủ từ khóa; đúng cấu trúc ≠ đúng nghĩa | **Ưu tiên số 1** cho mọi bước có cấu trúc; biến đổi schema theo dialect | `strategies/structured_output.js`, `profiles/schema_dialect.js` |
| **Trích và sửa đầu ra** | Lấy JSON từ văn bản, sửa lỗi cú pháp, kiểm, sửa có lỗi | Chế độ `prompted`/`json_object`; phòng hờ cho mọi chế độ | Thấp | Sửa quá tay làm sai ý → chỉ sửa cú pháp | **Dùng** cho mọi chế độ | `strategies/json_extract.js`, `json_repair.js` |
| **Mẫu prompt theo họ model** | Gói prompt riêng (định dạng, ví dụ, cách tắt suy nghĩ, dấu dừng) | Model nhỏ nhạy với định dạng | Trung bình (mỗi họ một gói + đo) | Bùng số gói → chỉ thêm gói khi đo thấy hơn gói mặc định | **Dùng**, bắt đầu với `default` + 1–2 họ được dùng thật | `harness_profiles/` (§6) |
| **Lập kế hoạch thích ứng** | Đổi chiến lược theo tầng: T1 hợp đồng 1 giai đoạn + vòng công cụ dự phòng, T2 hợp đồng ràng buộc, T3 hai giai đoạn | Luôn | Trung bình | Chọn sai tầng → hồ sơ đo được sửa dần | **Dùng** | `agent/runtime/strategies/*` |
| **Thực thi từng bước** | Chia câu hỏi thành bước nhỏ, mỗi bước một prompt ngắn, backend ghép | T3; câu hỏi nhiều phần với ngữ cảnh nhỏ | Thêm lần gọi | Chậm hơn trên model nhanh → chỉ bật cho T3 hoặc khi 1 giai đoạn hỏng | **Dùng có điều kiện** | `strategies/stepwise.js` |
| **Nén ngữ cảnh** | Thang xử lý tràn, tóm tắt tất định, rút gọn catalog/kết quả | Ngữ cảnh ≤ 16k | Thấp | Bỏ nhầm thông tin → phần bắt buộc không bỏ | **Dùng** | `agent/context/*` |
| **Chọn model động** | Định tuyến theo mục đích, năng lực, sức khỏe, chính sách dữ liệu | Có ≥ 2 model được phép | Trung bình | Đổi model làm kết quả khó đoán → chạy bóng trước; khóa theo lựa chọn người dùng | **Dùng**, chạy bóng trước | `llm/router/*` |

**Điểm mấu chốt:** đường chính của dự án (hợp đồng v2) chỉ cần model **trả đúng một đối tượng JSON**. Với giải mã ràng buộc, đây là việc model nhỏ làm được về cấu trúc; phần khó còn lại là **chọn đúng bảng, cột, bộ lọc** — được hỗ trợ bằng schema động có enum (04 §D.2), hợp đồng 2 giai đoạn và bộ kiểm có gợi ý sửa. Model không cần gọi công cụ gốc cho đường chính.

## 4. Bộ đo năng lực model (để điền hồ sơ "đo được")

Chạy **ngoại tuyến**, theo yêu cầu của quản trị (nút "Đo năng lực" hoặc `npm run bench:profile -- --provider <id>`), không chạy tự động trên lưu lượng thật.

| Phép đo | Cách làm | Kết quả ghi vào hồ sơ |
|---|---|---|
| Đầu ra có cấu trúc | 20 yêu cầu với 5 schema đại diện (phẳng, lồng, enum lớn, mảng, tùy chọn), thử lần lượt `native` / `tool` / `prompted` | `structured.constrained` thực tế, `structured.reliability` theo chế độ, từ khóa schema bị từ chối (→ `dialect`) |
| Gọi công cụ gốc | 20 yêu cầu chọn 1 trong 5 công cụ + điền tham số | `tools.native`, `tools.reliability`, `parallel` |
| Bước hợp đồng | Tập con ca dữ liệu có đáp án (`local_sql_golden`, `live_eval_cases` nhóm list/aggregate/join) | `quality.contract` (cho bộ định tuyến) |
| Tốc độ | 5 lần sinh 200 token | `speed.ttftMsP50`, `speed.outputTokPerSec` |
| Ngữ cảnh thật | Dò `num_ctx`/`n_ctx`; một phép "kim trong đống rơm" ở 50% và 90% cửa sổ | `contextWindow` hiệu dụng |
| Token | So ước lượng với `usage` | `tokenizer.charsPerToken` |

Bộ ca đo nằm trong `tests/fixtures/model_probe/`. Kết quả có ngày, phiên bản gói prompt và vân tay hồ sơ; hồ sơ đo được hết hạn sau 30 ngày hoặc khi đổi model/lượng tử hóa.

**Chi phí:** chạy model cục bộ không tốn tiền nhưng tốn thời gian (ước lượng vài phút đến vài chục phút tùy phần cứng — cần đo). Đo model đám mây tốn lượt gọi → chỉ chạy trên "Google Gemini - Payment", tập nhỏ nhất, một lần, khi thật cần (kỷ luật chi phí đánh giá của dự án).

## 5. Luồng xử lý câu hỏi dữ liệu theo tầng

```mermaid
flowchart TD
  Q["Câu hỏi dữ liệu"] --> S["Tìm lược đồ ∥ workflow ∥ tài liệu<br/>(tất định, không gọi model)"]
  S --> T{"Tầng model?"}
  T -->|T1| C1["Hợp đồng 1 giai đoạn<br/>schema gốc / công cụ ép buộc"]
  T -->|T2| C2["Hợp đồng 1 giai đoạn<br/>ràng buộc schema động (enum)"]
  T -->|T3| C3A["Giai đoạn A: loại · bảng gốc · phép tính<br/>(schema nhỏ, enum ≤ 8 bảng)"]
  C3A --> C3B["Giai đoạn B: cột · bộ lọc · nhóm<br/>(schema theo bảng gốc)"]
  C1 & C2 & C3B --> V["Bộ kiểm (coverage, thuật ngữ, nối tiếp…)"]
  V -->|lỗi, còn lượt sửa| R["Sửa có gợi ý<br/>T2/T3: chỉ gửi trường lỗi"]
  R --> V
  V -->|đạt| X["Biên dịch SQL → thực thi các phần song song"]
  X --> A["Câu trả lời tất định từ dữ liệu"]
  A --> N{"Model đủ nhanh<br/>và còn ngân sách?"}
  N -->|có| NR["Nhận xét (kiểm số)"]
  N -->|không| OUT["Trả lời"]
  NR --> OUT
  V -->|hết lượt sửa| F["Dự phòng 3 nhánh (04 §C.4)<br/>model mạnh hơn → vòng công cụ (chỉ T1) → làm rõ trung thực"]
```

## 6. Gói prompt theo họ model (`src/backend/harness_profiles/`)

Học ý tưởng "harness là dữ liệu" của Harness²: gói prompt là **dữ liệu có phiên bản**, không rải trong mã.

```
harness_profiles/
  default/
    manifest.json        # { id, version, matches: ["*"], thinking: {...}, stop: [...], fingerprint }
    contract.md          # quy tắc hợp đồng (hiện là RULES trong contract_pipeline.js)
    contract_stage_a.md
    contract_stage_b.md
    tool_emulation.md    # mẫu chèn danh mục công cụ + định dạng trả lời
    repair.md            # cách trình bày lỗi Ajv / Issue cho vòng sửa
    examples/contract.jsonl   # ví dụ ít-mẫu (few-shot), đã ẩn danh, không chứa giá trị thật của khách hàng
  qwen/      manifest.json (matches: ["qwen*"], thinking: {control:"toggle", off:{think:false}, tags:["<think>","</think>"]}) + phần ghi đè
  llama/ …
```

Quy tắc:
- Gói con chỉ ghi đè file cần khác; còn lại kế thừa `default`.
- `fingerprint` = sha256 nội dung gói → ghi vào span (`harness.profile_fingerprint`); báo cáo so sánh được giữa các phiên bản gói.
- Ví dụ trong gói **không** chứa giá trị dữ liệu thật (quy tắc ánh xạ lược đồ của dự án).
- Thêm gói mới chỉ khi benchmark (B4) cho thấy hơn `default` trên cùng model.

**Vòng cải tiến ngoại tuyến** (học Harness², phiên bản nhỏ, Phase 7): `scripts/harness_lab/` đề xuất biến thể gói prompt → chạy trên bộ ca có đáp án (dự án có oracle: SQL đúng, số liệu đúng) → giữ biến thể thắng có ý nghĩa → **người duyệt** trước khi gộp. Có trần chi phí, sổ cái số lần chạy, tách bộ ca giữ lại để tránh quá khớp.

## 7. Chiến lược theo nhà cung cấp đám mây

| Nhà cung cấp | Đầu ra có cấu trúc | Suy luận | Lưu đệm | Lưu ý triển khai |
|---|---|---|---|---|
| Google Gemini | `responseJsonSchema` (đang dùng) | `thinkingConfig` (mức/ngân sách) | Tự động khi tiền tố ≥ 4.096 token (Flash) — hiện chưa đạt ở bước hợp đồng | Giữ `thoughtSignature` khi gửi lại lượt có gọi công cụ; thử tiền tố ổn định lớn hơn (04 §F.4); 92% lưu lượng hiện tại → mọi thay đổi trên Gemini phải qua benchmark B2/B6 |
| OpenAI (Chat / Responses) | `response_format` / `text.format` json_schema `strict` | `reasoning_effort` | Tự động theo tiền tố | Bỏ nhiệt độ cố định 0,3 (một số model suy luận không nhận `temperature`) — lấy từ hồ sơ |
| Anthropic | Công cụ ép buộc (`tool_choice`) | `thinking.budget_tokens` | `cache_control` tường minh | Thêm stream + suy nghĩ vào adapter (hiện thiếu, P3); đánh dấu tiền tố ổn định bằng `cache_control` |
| Cổng tương thích OpenAI (OpenRouter, LiteLLM…) | Tùy model phía sau → **dò + đo** | Tùy | Tùy | Đối xử như máy chủ chưa biết: hồ sơ mặc định thận trọng cho tới khi đo |

**Một provider chiếm 92% lưu lượng** (01 §5): đề xuất quản trị cấu hình ít nhất một model dự phòng cùng chính sách dữ liệu trong `modelGroup` để bộ định tuyến có chỗ chuyển khi Gemini lỗi (04 §B.4). Không bật tự động; người dùng/quản trị quyết.

## 8. Chiến lược theo máy chủ cục bộ

| Máy chủ | Giao thức trong harness | Ràng buộc đầu ra | Dò năng lực | Tham số luôn gửi |
|---|---|---|---|---|
| Ollama | `ollama` (API gốc) | `format: <schema>` | `/api/show` (`capabilities`, độ dài ngữ cảnh) | `num_ctx` (từ hồ sơ), `keep_alive`, `think` theo bước, `options.temperature` |
| llama.cpp server | `openai_chat` hoặc API gốc `/completion` | `json_schema` / `grammar` (GBNF); `response_format` qua API tương thích | `/props` (`n_ctx`) | Bật `--jinja` phía máy chủ nếu muốn gọi công cụ gốc |
| vLLM | `openai_chat` | JSON schema qua structured outputs | `/v1/models` (`max_model_len`) | — |
| LM Studio | `openai_chat` | `response_format` json_schema *(cần xác minh khi tích hợp)* | `/v1/models` | — |

Mọi máy chủ cục bộ mặc định `deployment: 'local'` khi địa chỉ là `localhost`/IP nội bộ → thời gian chờ cục bộ, hàng đợi 1 chỗ, không che PII (dữ liệu không rời mạng nội bộ — quản trị có thể bật lại nếu muốn).

## 9. Gợi ý cấu hình khởi điểm theo phần cứng

> **Chỉ là điểm xuất phát để đo**, không phải cam kết chất lượng. Lựa chọn cuối cùng theo kết quả B4.

| Phần cứng | Cỡ model gợi ý | Tầng kỳ vọng (cần đo) | Chiến lược mặc định |
|---|---|---|---|
| Chỉ CPU | ≤ 4B, lượng tử 4-bit | T3 | Hai giai đoạn, không nhận xét, ngữ cảnh 8k |
| GPU 8 GB | 7–9B, 4-bit | T2–T3 | Một giai đoạn ràng buộc; hai giai đoạn khi hỏng |
| GPU 16–24 GB | 14–32B, 4–8-bit | T2 (có thể T1 nếu công cụ gốc ổn định) | Một giai đoạn ràng buộc; nhận xét nếu đủ nhanh |
| Máy chủ nhiều GPU (vLLM) | ≥ 32B | T1–T2 | Như đám mây, hàng đợi theo `concurrency` đo được |

## 10. Không nên làm

- Không cho model cục bộ chạy vòng công cụ tự do 6 vòng (số đo cũ: p90 29 s, 01 §1.6).
- Không tin cờ "có hỗ trợ công cụ" của máy chủ mà không đo.
- Không gửi schema chứa từ khóa máy chủ không hỗ trợ (máy chủ có thể bỏ qua âm thầm → mất ràng buộc).
- Không tăng `num_ctx` vượt bộ nhớ GPU (máy chủ chuyển sang CPU, chậm hẳn) — lấy giá trị từ quản trị/dò.
- Không tạo gói prompt riêng cho từng model khi chưa có số đo cho thấy cần.
