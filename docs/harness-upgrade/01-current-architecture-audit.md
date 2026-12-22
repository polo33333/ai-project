# 01 — Audit kiến trúc Harness hiện tại

> Ngày audit: 19/12/2026 · Nhánh `main`, commit `0845339` · Phạm vi: `src/backend` (38.090 dòng JS).
> Mọi nhận định có nhãn mức chắc chắn:
> - **[XÁC NHẬN]** — đã đọc trong mã nguồn hoặc đo bằng dữ liệu thật, có dẫn file/dòng.
> - **[SUY LUẬN]** — rút ra từ thiết kế, chưa có số đo trực tiếp.
> - **[CẦN ĐO]** — chỉ kết luận được sau khi chạy benchmark ở [06-benchmark-and-evaluation.md](06-benchmark-and-evaluation.md).

---

## 1. Số nền đo thật (không gọi model)

Số liệu lấy bằng chính công cụ của dự án (`scripts/report_pipeline_metrics.js`, chỉ đọc nhật ký chat trong PostgreSQL), cửa sổ 60 ngày đến 19/12/2026, loại các phiên `eval-*`.

### 1.1 Toàn hệ thống

| Chỉ số | Toàn kỳ (874 lượt) | Từ khi có v2 (527 lượt, từ 24/10) |
|---|---|---|
| Tỉ lệ thành công (SUCCESS) | 74,3% | 83,3% |
| Số lần gọi model / lượt (p50 · p90 · p95) | 2 · 8 · 9 | 1 · 4 · 8 |
| Thời gian (p50 · p90 · p95) | 5,7 s · 20,7 s · 26,2 s | 3,6 s · 13,0 s · 22,0 s |
| Token đầu vào / lượt (trung bình · p50 · p90) | 22.800 · 9.052 · 58.533 | 17.508 · 7.349 · 23.278 |
| Token suy luận / lượt (trung bình) | 584 | 968 |
| Tỉ lệ token đầu vào được lưu đệm (cache) | 4,6% | 9,9% |

### 1.2 Theo đường xử lý (toàn kỳ)

| Đường | Lượt | Thành công | Gọi model p50/p90 | Thời gian p50/p90 | Token vào TB |
|---|---|---|---|---|---|
| `v2` (hợp đồng truy vấn, trả lời trọn) | 422 | **88,6%** | 1 / 2 | 3,6 s / 8,6 s | 8.149 |
| `agent_loop` (vòng gọi công cụ) | 345 | **60,3%** | 4 / 8 | 13,1 s / 23,2 s | 30.855 |
| `v2_fallback` (v2 thất bại → vòng công cụ) | 40 | **7,5%** | 6 / 11 | 21,0 s / 31,5 s | 56.886 |
| `legacy` (đường cũ, chưa có vết) | 64 | 100%* | 5 / 20 | 0,9 s / 22,0 s | 54.930 |

\* `legacy` là bản ghi cũ không có vết đánh giá đầy đủ, không dùng để so sánh chất lượng.

**Kết luận số liệu [XÁC NHẬN]:** chất lượng và tốc độ sụp ở đường dự phòng. Khi v2 trả lời được, 88,6% thành công với 1 lần gọi; khi v2 rơi về vòng công cụ, chỉ còn 7,5% thành công và mất ~21 giây.

### 1.3 Lý do v2 rơi về dự phòng và các lỗi hay gặp

| Mã rơi dự phòng | Lượt | | Mã thất bại (đánh giá câu trả lời) | Lượt |
|---|---|---|---|---|
| `V2_CONTRACT_INVALID` | 19 | | `CONTRACT_FIELDS_NOT_QUERIED` | 57 |
| `V2_ERROR` | 9 | | `MISSING_SQL` | 48 |
| `ETIMEOUT` | 5 | | `V2_NO_DATA` | 31 |
| `AI_ACCOUNT_QUOTA` | 3 | | `SQL_EXECUTION_FAILED` | 29 |
| khác (`ROOT_UNKNOWN`, `LOOKUP_*`…) | 4 | | `CONTEXT_BUDGET_EXCEEDED` | 27 |
| | | | `REPAIR_BUDGET_EXCEEDED` | 26 |

### 1.4 Theo bước gọi model (stage)

| Bước | Số lần gọi | Token vào TB | Token ra TB | Token suy luận TB | Lưu đệm |
|---|---|---|---|---|---|
| `agent` (vòng công cụ) | 892 | 8.603 | 97 | 40 | 5% |
| `v2_contract` | 409 | 6.850 | 110 | **747** | 0,1% |
| `semantic_intent_review` | 313 | 8.625 | 190 | 150 | 0% |
| `memory_resolution` | 271 | 2.509 | 90 | 25 | 0% |
| `schema_scope_resolution` | 130 | 2.304 | 9 | 137 | 0% |
| `v2_chat` | 110 | 1.168 | 80 | 0 | 0% |
| `v2_contract_repair` | 108 | 7.913 | 282 | 852 | 58,4% |
| `final_synthesis` | 29 | 13.500 | 184 | 131 | 0% |

Có **~16 mục đích gọi model khác nhau** bên trong harness (xem §4.4).

Nhận xét [XÁC NHẬN]: ở bước lập hợp đồng, token suy luận (747) gấp ~7 lần token trả lời (110) — suy luận chiếm phần lớn chi phí và độ trễ của lần gọi quan trọng nhất. Lưu đệm prompt gần như không có tác dụng ở bước này (0,1%); mã nguồn ghi rõ nguyên nhân: phần đầu prompt cố định (~3.300 token) dưới ngưỡng 4.096 token mà Gemini Flash cần để tự lưu đệm ([gemini.js](../../src/backend/llm/adapters/gemini.js), chú thích `AI_GEMINI_STABLE_SYSTEM`).

### 1.5 Thời gian của model so với thời gian của harness

Tách từ các bước `MODEL_USAGE` có trường `durationMs` (124 lượt có đủ dữ liệu, chủ yếu Gemini; script đọc-chỉ trong thư mục nháp):

| Nhóm | n | Tổng p50 / p90 | Thời gian model p50 / p90 | Phần còn lại p50 / p90 | Model chiếm (p50) |
|---|---|---|---|---|---|
| Tất cả | 124 | 4,8 s / 10,3 s | 3,8 s / 9,3 s | **0,19 s / 1,97 s** | 96,7% |
| `agent_loop` | 107 | 5,4 s / 10,3 s | 4,4 s / 9,3 s | 0,19 s / 2,04 s | 97,1% |
| `v2` | 17 | 3,5 s / 11,1 s | 3,3 s / 9,8 s | 0,24 s / 1,83 s | 93,2% |

"Phần còn lại" gồm harness + SQL Server + tìm lược đồ + nhúng vector. Mẫu nhỏ và lệch về `agent_loop` vì nhiều bản ghi v2 cũ chưa lưu `durationMs`, nên đây là **chỉ dấu**, chưa phải số nền chính thức [CẦN ĐO lại bằng benchmark §06].

**Ý nghĩa:** tối ưu "tốc độ của code harness" gần như không có giá trị (p50 ~0,2 s). Đòn bẩy thật là **số lần gọi model, số token (nhất là token suy luận) và tỉ lệ rơi dự phòng**. Kết luận này khớp với đánh giá 16/12/2026 (không chuyển sang Rust).

### 1.6 Model cục bộ (Ollama)

| Nhà cung cấp | Lượt | Thành công | Thời gian p50 / p90 | Gọi model p50 | Đường |
|---|---|---|---|---|---|
| Google Gemini - Payment | 803 | 75,3% | 5,7 s / 20,3 s | 2 | v2 418 · agent_loop 283 |
| Ollama Local | 63 | 69,8% | 6,0 s / 29,2 s | 2 | agent_loop 56 · v2 4 · v2_fallback 3 |

Các lượt Ollama rơi vào 20–22/10 (trước v2) và 7 lượt ngày 24/10. **Từ 24/10 đến nay không có lượt nào dùng model cục bộ** [XÁC NHẬN]. Nghĩa là chất lượng của v2 với model cục bộ **gần như chưa được đo** (7 lượt) [CẦN ĐO].

### 1.7 Bộ kiểm thử tự động

`npm test` ngày 19/12/2026: **1.643 ca, 1.628 đạt, 1 lỗi, 14 bỏ qua, 28,3 giây**. Ca lỗi là kiểm tra phiên bản file giao diện (`every page loads the updated scripts` chờ `page_chat.js?v=20261112-web-retry`), không liên quan harness. Bộ đánh giá live có 88 ca trong `tests/fixtures/live_eval_cases.json` (27 nhóm: list, aggregate, join, followup, workflow, document, routing…).

---

## 2. Kiến trúc tổng thể

```mermaid
flowchart TB
  subgraph HTTP["routes/router.js"]
    R1["/api/intelligent-core/chat(/stream)"]
    R2["/api/v1/integrations/chat"]
    R3["/api/embed/chat"]
    R4["/api/chat/attachments"]
  end
  R1 & R2 & R3 --> CORE["assistant/core.js · IntelligentCore.chat (616 dòng)\nkiểm tra đầu vào · hạn mức · ngữ cảnh quản trị · RAG · bộ nhớ · prompt hệ thống"]
  R4 --> ATT["services/attachment_processing.js\n+ services/sheets/sheet_agent.js"]
  CORE --> H["agent/harness/guarded_agent_harness.js\n(10 dòng điều phối, 11 bước)"]
  H --> S1["prepare"] --> S2["dispatch (gọi model)"] --> S3["contract_stage → pipeline v2"]
  S3 -- "trả lời được" --> OUT["Kết quả"]
  S3 -- "fallback" --> S4["direct_list"] --> S5["memory_resolution"] --> S6["agent_loop (≤6 vòng)"] --> S7["outputs"] --> S8["finalize"] --> OUT
  S2 --> AD["assistant/adapters/index.js · dispatchToProvider"]
  AD --> PII["pii_pseudonymizer"] --> CHK["dispatchChecked: hạn mức · hàng đợi (4 slot chung) · ngân sách"] --> ADP["ollama · openai · openai_responses · gemini · anthropic · ollama_decision"]
  S3 & S6 --> TM["agent/tools/tool_manager.js (BaseTool)\n↔ assistant/tool_registry.js"]
  TM --> SQL["services/sql_connector.js → SQL Server (chỉ đọc)"]
  TM --> QD["Qdrant (vector)"]
  CORE --> MEM["memory/* → PostgreSQL (kho tài liệu JSON)"]
  ATT & WEB["assistant/web_chat.js"] & AUTH["automation/authoring_assist.js"] & WI["automation/workflow_interpreter.js"] & AP["integrations/action_planner.js"] & PCH["services/page_chat_history_service.js"] --> AD
  T2S["services/text2sql_agent.js"] -. "fetch thẳng, bỏ qua adapter" .-> LLM[("Nhà cung cấp model")]
  ADP --> LLM
```

## 3. Luồng xử lý một yêu cầu chat (đường chính)

```mermaid
sequenceDiagram
  autonumber
  participant U as Người dùng
  participant RT as router.js
  participant C as core.js
  participant H as GuardedAgentHarness
  participant V2 as contract_pipeline
  participant M as dispatch → adapter
  participant T as ToolManager
  participant DB as SQL Server
  U->>RT: POST /chat/stream (SSE)
  RT->>C: chat(question, {signal, onProgress, onAnswer})
  C->>C: validateInput · quota check · governance.createContext (khóa provider)
  C->>C: (tùy) RAG retrieve/pack · memory.route · resolutionContext · glossary
  C->>C: dựng system prompt (persona + controller instruction + memory)
  C->>H: run({messages, provider, context{lockProvider:true,...}})
  H->>H: prepare: plan, request_time, toolDefs theo quyền, budget
  H->>V2: runContractStage (HARNESS_PIPELINE=v2)
  V2->>T: search_schema + list_workflows + documentSignal (song song, không model)
  V2->>M: plan_query (1 lần gọi có schema)
  M-->>V2: hợp đồng JSON
  V2->>V2: Ajv + ~10 bước kiểm (coverage, unavailable, followup, roles…)
  alt hợp đồng hỏng
    V2->>M: v2_contract_repair (≤2–3 lần)
  end
  V2->>V2: compile → T-SQL (JOIN đã xác minh)
  V2->>T: execute_sql_query (kiểm quyền AST, bộ lọc bắt buộc)
  T->>DB: SELECT
  DB-->>V2: rows
  V2->>V2: render tất định · derived · chart/export
  opt bản tóm tắt có số
    V2->>M: v2_narration (lời nhận xét được kiểm số)
  end
  V2-->>H: reply | fallback
  H-->>C: kết quả
  C->>C: kiểm trích dẫn · lọc link · che dữ liệu nhạy cảm
  C-->>RT: answer envelope + trace
  RT-->>U: SSE events + câu trả lời đã kiểm
```

Khi v2 trả `fallback`, luồng tiếp tục ở `direct_list → memory_resolution → agent_loop → outputs → finalize`, nơi model tự chọn công cụ trong tối đa 6 vòng.

---

## 4. Phân tích từng thành phần

Mỗi mục: *giải quyết vấn đề gì · có cần không · điểm yếu · mức chắc chắn*.

### 4.1 Lớp trừu tượng nhà cung cấp (provider abstraction) và adapter

**File:** [adapters/index.js](../../src/backend/assistant/adapters/index.js), `openai.js`, `openai_responses.js`, `gemini.js`, `anthropic.js`, `ollama.js`, `ollama_decision.js`, `stream_reader.js`; cấu hình ở [ai_provider_manager.js](../../src/backend/services/ai_provider_manager.js).

**Đang làm:** định dạng nội bộ là tin nhắn kiểu OpenAI Chat; mỗi adapter chuyển sang định dạng của nhà cung cấp, đọc stream, chuẩn hóa `usage`. `dispatchToProvider` bọc thêm bộ che PII, kiểm hạn mức tài khoản, hàng đợi, ngân sách token/chi phí và ghi mức dùng.

**Điểm tốt:** chuỗi bọc (PII → hạn mức → hàng đợi → ngân sách → adapter) đúng hướng; Gemini giữ nguyên `thought_signature` cho gọi công cụ nhiều lượt; thống kê token chi tiết (lưu đệm, suy luận) cho Gemini và Anthropic.

**Điểm yếu:**

| # | Vấn đề | Mức |
|---|---|---|
| P1 | **Không có sổ đăng ký năng lực model.** Năng lực là các cờ khai tay (`supportsToolCalling`, `supportsJsonToolCalling`, `supportsStreaming`, `supportsVision`…) cộng heuristic theo chuỗi: `adapterKind()` đoán theo `apiFormat`/`type`/URL chứa `11434` ([index.js:20](../../src/backend/assistant/adapters/index.js)); `isLocalProvider()` đoán theo cổng `11434` ([provider_classifier.js](../../src/backend/agent/harness/provider_classifier.js)); `testConnection`, `text2sql_agent`, `attachment_processing` mỗi nơi tự đoán lại. Chỉ riêng khả năng đọc ảnh của Ollama là được dò tự động (`/api/show`, [attachment_processing.js](../../src/backend/services/attachment_processing.js)). | XÁC NHẬN |
| P2 | **"Cục bộ" bị suy ra từ giao thức, không từ nơi chạy.** `executionClass` mặc định là `local` chỉ khi `apiFormat=ollama` hoặc `type` chứa "local" ([ai_provider_manager.js:175](../../src/backend/services/ai_provider_manager.js)). LM Studio, vLLM, llama.cpp chạy trên máy nội bộ nhưng dùng giao thức OpenAI sẽ bị coi là đám mây: thời gian chờ 30 s thay vì 180 s, không có prompt cục bộ, không có đầu ra ràng buộc schema. | XÁC NHẬN |
| P3 | **Adapter không đồng đều.** `callAnthropic(provider, messages, tools, signal)` bỏ qua `options` → không stream, không suy luận, không `onAnswer` (`anthropic.js:74` (nay ở [src/backend/llm/adapters](../../src/backend/llm/adapters))); nhiệt độ cố định 0,3 ở OpenAI và Anthropic; **adapter OpenAI không gửi `response_format`** nên mọi máy chủ tương thích OpenAI (kể cả LM Studio, vLLM, llama.cpp vốn hỗ trợ JSON schema) không được dùng đầu ra ràng buộc. Chỉ Ollama (`format`) và Gemini (`responseJsonSchema`) dùng được. | XÁC NHẬN |
| P4 | **Định dạng tin nhắn nội bộ rò rỉ chi tiết nhà cung cấp**: `rawParts` (Gemini), `responseItems` (Responses API), `reasoning_content`, `backendGenerated`. Không có kiểu dữ liệu chuẩn cho phần văn bản/ảnh/lời gọi công cụ/kết quả công cụ/suy luận. Gemini nối `functionResponse` bằng tên công cụ, không bằng id. | XÁC NHẬN |
| P5 | **Lỗi không được chuẩn hóa**: mỗi adapter ném `Error` với chuỗi khác nhau; `recoverable()` phân loại bằng regex trên `message` ([common.js](../../src/backend/agent/harness/steps/common.js)). Không đọc `Retry-After`. | XÁC NHẬN |
| P6 | **~8 nơi gọi model ngoài harness**: `web_chat.js`, `authoring_assist.js`, `workflow_interpreter.js`, `action_planner.js`, `attachment_processing.js`, `page_chat_history_service.js`, `sheet_agent.js` (qua `callModel`), và `text2sql_agent.js` **tự viết lại HTTP cho Ollama/Gemini/OpenAI**, không qua adapter, không qua hàng đợi, không qua bộ che PII ([text2sql_agent.js:50](../../src/backend/services/text2sql_agent.js)). Mỗi nơi tự đặt thời gian chờ, không có thử lại và vết chung. | XÁC NHẬN |

### 4.2 Bộ định tuyến model (model router)

**Hiện trạng [XÁC NHẬN]:** không có bộ định tuyến theo nghĩa chọn model theo năng lực. Model là provider người dùng chọn (hoặc provider đang kích hoạt). `governance/controller.createContext` đóng băng một bản sao provider cho cả yêu cầu. `core.js` luôn truyền `lockProvider: true` ([core.js:419](../../src/backend/assistant/core.js)) nên đoạn mã chuyển provider dự phòng trong `dispatch.js` (`candidates` sắp theo `priority`) **không bao giờ chạy cho chat**. Mọi bước (lập hợp đồng, diễn giải, hội thoại, phân giải bộ nhớ…) dùng cùng một model.

**Hệ quả:** không tách được model rẻ cho bước nhẹ (kế hoạch 12/11 mục 3.1 đang chờ vì "hệ thống chỉ dùng một model"); một provider chết làm hỏng mọi yêu cầu; không có định tuyến cục bộ ↔ đám mây theo chính sách dữ liệu ở cấp model (quản trị dữ liệu hiện chỉ *chặn*, không *chọn*).

### 4.3 Bộ chạy (agent runtime), lập kế hoạch và thực thi

**File:** [guarded_agent_harness.js](../../src/backend/agent/harness/guarded_agent_harness.js), `steps/*.js`, `steps/loop/*.js`, [contract_pipeline.js](../../src/backend/agent/pipeline/contract_pipeline.js), [query_compiler.js](../../src/backend/agent/pipeline/query_compiler.js).

**Điểm rất tốt — cần giữ [XÁC NHẬN]:**
- **Hợp đồng trước (contract-first):** model chỉ điền một hợp đồng JSON (`plan_query`, schema ~25 thuộc tính, kiểm bằng Ajv); backend biên dịch SQL theo quan hệ đã xác minh, JOIN chỉ theo hướng nhiều-một nên tổng không bị nhân bản. Đây là lý do v2 đạt 88,6% với 1 lần gọi.
- **Kiểm tra độc lập sau model:** mọi mã/ngày/năm trong câu hỏi phải nằm trong bộ lọc (`uncovered`, `coverage.check`), thuật ngữ không có trong dữ liệu được nói thẳng (`unavailableTerms`), câu hỏi nối tiếp được hoàn thiện có kiểm soát (`completeFollowup`, `keepMeasures`, `carryFilters`).
- **Sửa có định hướng:** lỗi hợp đồng có mã và gợi ý sửa (`repair_hints.js`), tự nạp thêm bảng còn thiếu vào catalog cho vòng sửa.
- **Câu trả lời tất định từ dữ liệu thật**, lời nhận xét của model chỉ được giữ nếu mọi con số có trong bảng (`narration.js`).
- **Bộ nhớ đệm hợp đồng** theo băm của toàn bộ prompt ([contract_pipeline.js:83](../../src/backend/agent/pipeline/contract_pipeline.js)).

**Điểm yếu:**

| # | Vấn đề | Mức |
|---|---|---|
| R1 | **Hai bộ máy điều phối song song** (v2 và vòng công cụ) với logic hoàn thành riêng; đường dự phòng chất lượng thấp (7,5% thành công khi v2 rơi). | XÁC NHẬN (số đo §1.2) |
| R2 | **Trạng thái dùng chung kiểu "túi đồ" có thể sửa:** `prepare()` trả về một đối tượng ~35 trường; mỗi bước bóc ~30 trường, chép `reply/finishReason/stopReason` ra biến cục bộ rồi ghi lại trong `finally`. `common.js` xuất lại ~35 ký hiệu và mọi bước nhập toàn bộ dù chỉ dùng vài cái. Khó kiểm thử độc lập, dễ lỗi thứ tự. | XÁC NHẬN |
| R3 | `contract_pipeline.run` dài ~400 dòng (dòng 316–720), trộn định tuyến, kiểm tra, biên dịch, thực thi, hiển thị, xuất file, tài liệu. `core._chat` ~400 dòng trộn RAG, bộ nhớ, prompt. Hàng trăm `require()` nằm giữa hàm → phụ thuộc ẩn. | XÁC NHẬN |
| R4 | **Các phần độc lập chạy tuần tự:** luồng `also[]` và các góc nhìn `breakdowns[]` được thực thi bằng vòng `for … await` ([contract_pipeline.js:640, 658](../../src/backend/agent/pipeline/contract_pipeline.js)) dù đều là truy vấn chỉ đọc độc lập. Vòng công cụ chỉ chạy song song cho nhóm `semantic-group-*` do backend tạo. | XÁC NHẬN |
| R5 | Vòng công cụ (tối đa 6 vòng, tới 20 công cụ) không phù hợp model nhỏ: prompt dài, nhiều định nghĩa công cụ, nhiều lần gọi. | SUY LUẬN (khớp số đo cục bộ p90 29 s) |
| R6 | Không có kế hoạch nhiều bước tổng quát (ngoài hợp đồng dữ liệu); phân rã câu hỏi nhiều phần dựa vào `also[]`, `breakdowns[]`, `documentQuery` trong cùng một hợp đồng. Đủ cho miền hiện tại. | SUY LUẬN |

### 4.4 Gọi công cụ và đầu ra có cấu trúc

**File:** [tool_manager.js](../../src/backend/agent/tools/tool_manager.js), [base_tool.js](../../src/backend/agent/tools/base_tool.js), [tool_result.js](../../src/backend/agent/tools/tool_result.js), [builtins/index.js](../../src/backend/agent/tools/builtins/index.js), [tool_registry.js](../../src/backend/assistant/tool_registry.js), [tool_call_normalizer.js](../../src/backend/agent/harness/tool_call_normalizer.js), [tool_argument_validator.js](../../src/backend/agent/harness/tool_argument_validator.js), [local_stage_prompt.js](../../src/backend/agent/harness/local_stage_prompt.js).

**Điểm tốt [XÁC NHẬN]:** `BaseTool.execute` có kiểm quyền, kiểm tham số Ajv, thời gian chờ, hủy theo `AbortSignal`, giới hạn kích thước đầu ra, kiểm schema đầu ra; phong bì kết quả v1 có `status`, `completeness`, `effectState`, `retryable`; chặn hành động có tác động (workflow, MCP chưa duyệt) khi trong yêu cầu đã có nội dung bên ngoài (chống chèn lệnh).

**Điểm yếu:**

| # | Vấn đề | Mức |
|---|---|---|
| T1 | **Hai sổ công cụ trùng trách nhiệm:** `assistant/tool_registry.js` (định nghĩa + thực thi 7 công cụ lõi, 879 dòng) và `agent/tools` (`BaseTool`/`ToolManager`), trong đó lớp builtin bọc lại registry. `core.js` lấy danh sách công cụ từ registry, harness lấy từ `ToolManager`. | XÁC NHẬN |
| T2 | **Đầu ra có cấu trúc xử lý theo từng chỗ gọi**: có ~16 mục đích gọi model; loại có cấu trúc dùng định nghĩa công cụ (`plan_query`, `resolve_conversation`, `assess_workflow`, `assess_calculation`, biểu đồ…), loại khác dùng chữ "Return JSON only" không có schema (`schema_review.js`). Chỉ riêng `plan_query` có đường ràng buộc schema cho model cục bộ (`structuredRequest`, chỉ khi `isLocalProvider`). | XÁC NHẬN |
| T3 | **Model không gọi công cụ gốc và không phải Ollama sẽ hỏng ở bước lập hợp đồng:** adapter chỉ gửi `tools` khi `supportsToolCalling`; nếu không, model nhận prompt "Call plan_query only" nhưng **không thấy schema** (chèn định nghĩa vào prompt chỉ xảy ra khi `supportsJsonToolCalling`) → trả văn xuôi → `V2_CONTRACT_INVALID`. | XÁC NHẬN (đọc mã), CẦN ĐO (tỉ lệ) |
| T4 | Trích JSON từ văn bản có nhưng sơ sài (thử nguyên văn, khối \`\`\`json, cặp `{…}` ngoài cùng); không sửa JSON hỏng (dấu phẩy thừa, nháy đơn, cắt cụt), không có vòng sửa dùng thông báo lỗi Ajv cho các bước ngoài `plan_query`. | XÁC NHẬN |
| T5 | Không chọn công cụ theo năng lực model: model nhỏ vẫn nhận đủ bộ định nghĩa (mô tả dài). | XÁC NHẬN |

### 4.5 Dựng ngữ cảnh và quản lý prompt

**File:** [context_budget.js](../../src/backend/agent/harness/context_budget.js), [context_lifecycle.js](../../src/backend/agent/harness/context_lifecycle.js), [local_result_compactor.js](../../src/backend/agent/harness/local_result_compactor.js), [local_prompt_builder.js](../../src/backend/agent/harness/local_prompt_builder.js), `core.js`, `prepare.js`, `dispatch.js`.

| # | Vấn đề | Mức |
|---|---|---|
| C1 | **Đếm token bằng ước lượng ký tự/3,2 cho mọi model** ([context_budget.js:8](../../src/backend/agent/harness/context_budget.js)); không hiệu chỉnh theo `usage` thật dù đã có số liệu từ nhà cung cấp. Tiếng Việt có dấu, tokenizer Gemini/Qwen/Llama khác nhau. | XÁC NHẬN; độ lệch CẦN ĐO |
| C2 | **Tràn ngữ cảnh = bỏ cuộc:** sau khi bỏ bớt lịch sử cũ và gộp kết quả công cụ trùng hệt, nếu vẫn vượt thì ném `CONTEXT_BUDGET_EXCEEDED` và bỏ qua provider ([dispatch.js:72](../../src/backend/agent/harness/steps/dispatch.js)) — 27 lần thất bại trong 60 ngày. Không nén theo mức ưu tiên, không tóm tắt, không chuyển model ngữ cảnh lớn hơn. | XÁC NHẬN |
| C3 | Prompt được ghép bằng chuỗi ở nhiều nơi (persona, controller instruction, visible answer, agent context, join path, page context, clock, memory, knowledge, web…), không có cấu trúc phần (section) với ngân sách riêng. Thứ tự "phần ổn định trước, phần thay đổi sau" được làm thủ công từng nơi. | XÁC NHẬN |
| C4 | Catalog lược đồ cho hợp đồng nằm trong tin nhắn người dùng, thay đổi theo câu hỏi → không lưu đệm được; phần cố định < 4.096 token. | XÁC NHẬN |

### 4.6 Lịch sử hội thoại và bộ nhớ

**File:** [memory_service.js](../../src/backend/memory/memory_service.js), [conversation_resolver.js](../../src/backend/memory/conversation_resolver.js), [durable_memory.js](../../src/backend/memory/durable_memory.js), [semantic_recall.js](../../src/backend/memory/semantic_recall.js), [reference_store.js](../../src/backend/memory/reference_store.js), `steps/memory_resolution.js`.

**Điểm tốt [XÁC NHẬN]:** nhật ký lượt (`session.turns[]`) với ảnh chụp bộ nhớ, lượt chờ bổ sung; bộ phân giải tham chiếu có schema và kiểm id; bộ nhớ dài hạn chỉ lưu khi có trích dẫn đúng câu người dùng và phải được duyệt; nhớ ngữ nghĩa giới hạn 34 ứng viên, vector lấy qua dịch vụ nhúng có kiểm quản trị; bỏ qua lời gọi phân giải khi hợp đồng v2 đã cho biết câu hỏi độc lập.

**Điểm yếu:** phân giải tham chiếu là một lần gọi model riêng (271 lần, ~2,5k token) cho câu nối tiếp [XÁC NHẬN]; không có tóm tắt lịch sử cho model ngữ cảnh nhỏ (chỉ cắt bớt) [XÁC NHẬN]; tầng bộ nhớ (làm việc / hội thoại / dài hạn / tri thức) chưa được đặt tên và ranh giới rõ trong mã [SUY LUẬN].

**PostgreSQL và Qdrant [XÁC NHẬN]:** PostgreSQL là kho chính, dạng "kho tài liệu JSON trong PG" qua `storage/` với danh sách kho phải khai báo theo yêu cầu (`request_stores.js`); Qdrant chỉ dùng cho vector tài liệu/lược đồ và nhúng; nhớ ngữ nghĩa tính cosine trong tiến trình. Cách phối hợp này đúng hướng (PG là nguồn sự thật, Qdrant là chỉ mục dựng lại được) và **không cần thay**.

### 4.7 Sinh SQL và kiểm tra SQL

**File:** [query_compiler.js](../../src/backend/agent/pipeline/query_compiler.js), [query_catalog.js](../../src/backend/agent/pipeline/query_catalog.js), [governance/sql_policy.js](../../src/backend/governance/sql_policy.js), [sql_join_validator.js](../../src/backend/services/sql_join_validator.js), [security_guard.js](../../src/backend/assistant/security_guard.js).

**Đánh giá [XÁC NHẬN]:** đây là phần mạnh nhất. SQL do backend biên dịch; kiểm quyền bằng cây cú pháp (`node-sql-parser`, T-SQL) theo gói bảng và mức cột; JOIN phải theo quan hệ đã xác minh; lớp chặn từ khóa (`SELECT INTO`, `WAITFOR`, `OPENQUERY`, bảng hệ thống…) có bộ kiểm thử 30+ mẫu (`npm run eval:sql`). Không cần thiết kế lại; chỉ cần đưa các bước kiểm của hợp đồng về một sổ "bộ kiểm" có mã thống nhất (xem 04 §D).

### 4.8 Xử lý lỗi, thử lại và dự phòng

| # | Vấn đề | Mức |
|---|---|---|
| E1 | Thử lại cùng provider **một lần** sau 1,2 s cho 429/5xx, **chỉ với model đám mây**; model cục bộ không bao giờ được thử lại ([dispatch.js:151](../../src/backend/agent/harness/steps/dispatch.js)). | XÁC NHẬN |
| E2 | Không có cầu dao (circuit breaker), không theo dõi sức khỏe provider: provider chết vẫn nhận yêu cầu tiếp theo và chờ đủ thời gian chờ (5 lần `ETIMEOUT` trong 60 ngày). | XÁC NHẬN |
| E3 | Không có dự phòng chéo provider cho chat (`lockProvider: true`, §4.2). | XÁC NHẬN |
| E4 | Có cơ chế tốt nên giữ: lỗi đầu ra có cấu trúc của model cục bộ → thử lại bằng gọi công cụ gốc; ngân sách sửa theo pha, dừng khi sửa không tiến triển (`REPAIR_NO_PROGRESS`); giữ lần gọi cuối cho câu trả lời (`FINALIZE_BUDGET_RESERVED`). | XÁC NHẬN |

### 4.9 Token và cửa sổ ngữ cảnh

Ngân sách theo yêu cầu ([request_execution_budget.js](../../src/backend/agent/harness/request_execution_budget.js)): 12 lần gọi model, 3 lần SQL, 20 lần công cụ, 128k token, trần chi phí, đặt trước/đối soát mức dùng — **tốt, giữ lại**. Thiếu: ngân sách theo từng bước, theo phần ngữ cảnh; ước lượng chi phí đặt trước dùng ký tự/3 [XÁC NHẬN].

### 4.10 Stream và hủy

**Điểm tốt [XÁC NHẬN]:** SSE; luồng câu trả lời chỉ hiện chữ trong thẻ `<final_answer>`, che dữ liệu nhạy cảm theo từng từ, thay bằng bản đã kiểm khi khác ([chat_answer_stream.js](../../src/backend/services/chat_answer_stream.js)); `AbortSignal` từ kết nối HTTP đi xuống adapter, công cụ (proxy `signal` trong `BaseTool`), hàng đợi; `boundedCall` chặn cả adapter không tôn trọng tín hiệu hủy.

**Điểm yếu:** stream được viết riêng trong từng adapter (Anthropic không có); không có sự kiện chuẩn (đầu chữ, đầu suy luận, bắt đầu gọi công cụ, kết thúc) dùng chung; chưa đo thời gian đến chữ đầu (TTFT) theo provider ngoài `answerStream.metrics.firstAnswerMs` [XÁC NHẬN].

### 4.11 Ghi nhật ký, chỉ số, truy vết

**Điểm tốt [XÁC NHẬN]:** vết từng bước (`trace.steps`: `MODEL_USAGE` với thời gian, token chi tiết, dấu chân ngữ cảnh; `V2_*`; `ROUTING_DECISION`…) lưu cùng lịch sử chat; `npm run report:pipeline` tổng hợp; bộ đánh giá live, golden, retrieval, routing, schema.

**Điểm yếu:** định dạng vết tự chế, không theo chuẩn span (OpenTelemetry GenAI); không có chỉ số sức khỏe provider, độ trễ/thất bại theo công cụ trong báo cáo; không tách thời gian harness; bộ nhớ đệm hợp đồng không báo tỉ lệ trúng; **144 biến môi trường** được đọc trong `src/` và **6 biến `LOCAL_MODEL_*` trong `.env` không còn được dùng** (`LOCAL_MODEL_HARNESS_ENABLED`, `LOCAL_MODEL_SCHEMA_SELECTOR_ENABLED`, `LOCAL_MODEL_MAX_ITERATIONS`, `LOCAL_MODEL_TABLE_PREFIX`, `LOCAL_MODEL_DATE_COLUMN_HINTS`, `LOCAL_MODEL_MAX_REPAIRS`) [XÁC NHẬN].

### 4.12 Bảo mật và phân quyền

**Điểm tốt [XÁC NHẬN]:** quản trị dữ liệu theo nguồn (chia sẻ AI: tất cả / chỉ cục bộ / tắt), gói bảng theo nhóm chức năng, kiểm điểm đến của model (`modelDestination`, `MODEL_DESTINATION_DENIED`), che PII (số điện thoại, CCCD, tọa độ) trước khi gửi model đám mây, bọc nội dung ngoài bằng thẻ không tin cậy, gắn cờ chèn lệnh, giữ lại hành động có tác động khi có nội dung ngoài, kiểm SQL theo cây cú pháp, hạn mức token theo tài khoản và model, lọc link lạ.

**Điểm yếu:** `text2sql_agent.js` đi đường riêng không qua bộ che PII và hàng đợi [XÁC NHẬN]; các bước kiểm an ninh gắn vào `dispatchToProvider` — nơi nào gọi thẳng adapter sẽ lọt [XÁC NHẬN cho text2sql_agent, SUY LUẬN cho tương lai].

### 4.13 Hàng đợi và đồng thời

`governance/admission.js` có **một hàng đợi chung 4 chỗ cho mọi lần gọi model**, bất kể provider ([admission.js:21](../../src/backend/governance/admission.js)); chờ tối đa `min(10 s, thời gian còn lại)` rồi trả 429. Một model cục bộ mất 30 s/lần gọi với 4 yêu cầu song song sẽ chặn luôn các lần gọi Gemini (nghẽn đầu hàng). [XÁC NHẬN cơ chế; mức ảnh hưởng CẦN ĐO bằng benchmark đồng thời.]

---

## 5. Trả lời các câu hỏi đánh giá

| Câu hỏi | Trả lời ngắn |
|---|---|
| Thành phần nào đang giải quyết đúng vấn đề và cần giữ? | Pipeline hợp đồng v2 + trình biên dịch SQL, kiểm SQL theo cây cú pháp, quản trị dữ liệu, che PII, kiểm số liệu/trích dẫn sau model, ngân sách theo yêu cầu, luồng câu trả lời đã kiểm, phong bì kết quả công cụ. |
| Có thiết kế chưa hợp lý? | Trạng thái dùng chung kiểu túi đồ, hai sổ công cụ, đầu ra có cấu trúc rải rác, adapter không đồng đều, "cục bộ" suy từ giao thức. |
| Điểm nghẽn hiệu năng? | Không phải code harness (p50 ~0,2 s). Nghẽn ở: số lần gọi model ở đường dự phòng, token suy luận bước hợp đồng, hàng đợi chung 4 chỗ, phần `also/breakdowns` chạy tuần tự. |
| Phụ thuộc một provider? | Có, trên thực tế: 92% lượt chạy "Google Gemini - Payment"; không có dự phòng chéo, không có cầu dao. Về mã thì không khóa cứng Gemini. |
| Có khiến model cục bộ hoạt động kém? | Có: đầu ra ràng buộc chỉ cho `plan_query` và chỉ trên Ollama; không phân tầng năng lực; vòng công cụ dài; không thử lại; hàng đợi chung; LM Studio/vLLM bị coi là đám mây. |
| Trùng lặp trách nhiệm? | `tool_registry` ↔ `ToolManager`; 4–5 chỗ tự đoán loại provider; `text2sql_agent` tự viết HTTP; ước lượng token ở `context_budget` và `dispatchChecked` (ký tự/3). |
| Còn thiếu gì? | Sổ năng lực model, bộ định tuyến, chuẩn hóa lỗi, cầu dao + sức khỏe, đầu ra có cấu trúc tập trung, nén/tóm tắt ngữ cảnh, đếm token hiệu chỉnh, truy vết chuẩn, benchmark so sánh harness có kiểm soát (ghi/phát lại, bơm lỗi). |

## 6. Danh sách vấn đề cần benchmark xác minh

| Mã | Giả thuyết | Benchmark (06) |
|---|---|---|
| CĐ1 | Model không gọi công cụ gốc (qua adapter OpenAI-compat) thất bại phần lớn ở bước hợp đồng | B4, B6 |
| CĐ2 | Ước lượng ký tự/3,2 lệch >15% so với token thật với tiếng Việt | B8 |
| CĐ3 | Hàng đợi chung làm tăng p95 khi trộn model cục bộ và đám mây | B10 |
| CĐ4 | Giảm mức suy luận ở bước hợp đồng không làm giảm độ đúng | B2, B6 |
| CĐ5 | Chạy song song `also/breakdowns` giảm thời gian câu hỏi nhiều phần | B5, B11 |
| CĐ6 | Schema hợp đồng động (enum tên bảng/cột) giảm `V2_CONTRACT_INVALID`/`ROOT_UNKNOWN` | B6, B4 |
| CĐ7 | Model cục bộ tầng T2 đạt ≥ 80% bộ ca dữ liệu với chiến lược mới | B4 |
