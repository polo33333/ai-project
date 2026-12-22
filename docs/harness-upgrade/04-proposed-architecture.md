# 04 — Kiến trúc Harness mới (v3)

> Tài liệu thiết kế để giao cho người hoặc AI lập trình triển khai trực tiếp. Mỗi mục ghi rõ **giải quyết vấn đề nào ở [01](01-current-architecture-audit.md)** và **học từ đâu ở [02](02-research-and-references.md)**.
> Phương án đã chọn: **tiến hóa** — giữ lõi hợp đồng v2, SQL, quản trị, kiểm số liệu; **xây lại lớp nền** (03 §3).
> Quy ước: mã CommonJS, Node ≥ 24, JSDoc cho kiểu; file trong `src/` dùng xuống dòng CRLF.

## 0. Nguyên tắc thiết kế

1. **Model là thành phần không tin cậy, có năng lực khác nhau.** Harness hỏi "model này làm được gì, chắc tới mức nào" rồi chọn chiến lược, không giả định mọi model như nhau.
2. **Giảm quyền tự do của model khi model yếu.** Model mạnh được nhiều lựa chọn hơn; model yếu được schema chặt hơn, bước nhỏ hơn, ít công cụ hơn. Backend làm phần tất định.
3. **Một cửa duy nhất tới model.** Mọi lời gọi model trong toàn hệ thống đi qua `llm/`, có cùng chuỗi kiểm tra (quản trị, PII, hạn mức, ngân sách, hàng đợi, cầu dao, vết). Không còn đường vòng.
4. **Đo trước, bật sau.** Mọi thay đổi hành vi nằm sau cờ, có chế độ chạy bóng (shadow) hoặc benchmark ghi/phát lại trước khi bật mặc định.
5. **Không thêm tầng trừu tượng vô nghĩa.** Mỗi lớp mới phải thay được ít nhất một chỗ trùng lặp hoặc heuristic hiện có (bảng truy vết §10).

## 1. Tổng quan

```mermaid
flowchart TB
  subgraph Entry["Lối vào"]
    HTTP["routes/router.js<br/>chat · stream · tích hợp · nhúng"]
    OTHER["web_chat · sheets · automation · attachments<br/>action_planner · text2sql (cũ)"]
  end

  subgraph Runtime["agent/runtime — Bộ chạy"]
    RC["RunContext (bất biến)<br/>người dùng · quản trị · ngân sách · giờ yêu cầu · tín hiệu hủy"]
    EX["Executor<br/>bước · thời gian chờ · ngân sách · sự kiện"]
    ST1["Chiến lược contract<br/>(lõi v2)"]
    ST2["Chiến lược tool_loop<br/>(chỉ model T1)"]
    ST3["Chiến lược stepwise<br/>(model T3)"]
    ST4["chat · document · workflow"]
  end

  subgraph Plan["Lập kế hoạch và kiểm tra"]
    CT["Hợp đồng JSON<br/>schema động theo catalog"]
    VAL["agent/validators<br/>sổ bộ kiểm có mã"]
    QC["query_compiler + sql_policy<br/>(giữ nguyên)"]
  end

  subgraph Ctx["agent/context"]
    CB["ContextBuilder<br/>phần có ưu tiên + ngân sách"]
    OV["Thang xử lý tràn"]
  end

  subgraph Tools["agent/tools"]
    TR["ToolRegistry (một sổ)"]
    TM["Chế độ gọi: gốc · giả lập · ràng buộc"]
  end

  subgraph LLM["llm — Lớp model"]
    API["generate() · stream()"]
    RT["Router<br/>lọc chính sách → chấm điểm"]
    MW["Trung gian: quản trị → PII → hạn mức →<br/>ngân sách → hàng đợi → cầu dao → vết"]
    SO["Chiến lược đầu ra:<br/>native · tool · prompted + sửa"]
    PR["Sổ năng lực<br/>khai báo < dò < đo < quản trị"]
    AD["Adapter theo giao thức<br/>openai_chat · responses · gemini · anthropic · ollama"]
  end

  subgraph Obs["observability"]
    SP["Span (quy ước OTel GenAI)"]
    MT["Chỉ số + báo cáo"]
  end

  HTTP --> RC --> EX
  EX --> ST1 & ST2 & ST3 & ST4
  ST1 --> CT --> VAL --> QC
  ST1 & ST2 & ST3 & ST4 --> CB
  CB --> OV
  ST2 --> TR --> TM
  ST1 & ST2 & ST3 & ST4 --> API
  OTHER --> API
  API --> RT --> MW --> SO --> AD
  RT -.-> PR
  SO -.-> PR
  MW --> SP --> MT
  EX --> SP
```

### 1.1 Cấu trúc thư mục

```
src/backend/llm/                     # MỚI — một cửa tới model
  index.js                           # createLlmClient(ctx) → { generate, stream, countTokens, profileFor, route }
  types.js                           # JSDoc typedef + hàm tạo phần tin nhắn
  messages.js                        # chuyển tin nhắn cũ ↔ phần chuẩn
  errors.js                          # ProviderError + phân loại
  config.js                          # đọc + kiểm cấu hình một chỗ
  tokens.js                          # đếm token hiệu chỉnh theo usage
  adapters/  openai_chat.js openai_responses.js gemini.js anthropic.js ollama.js sse.js
  profiles/  registry.js families.json detect.js measured.js tiers.js schema_dialect.js
  strategies/ structured_output.js tool_calling.js json_extract.js json_repair.js reasoning.js
  router/    router.js policies.js scoring.js
  reliability/ retry.js circuit_breaker.js health.js admission.js timeouts.js
  middleware/ index.js governance.js pii.js quota.js budget.js cost.js trace.js
src/backend/agent/runtime/           # MỚI — thay túi trạng thái + common.js
  run_context.js run_state.js step.js executor.js events.js
  strategies/ contract.js tool_loop.js stepwise.js chat.js document.js workflow.js
src/backend/agent/context/           # MỚI — thay context_budget + context_lifecycle
  builder.js sections.js overflow.js summarizer.js
src/backend/agent/validators/        # MỚI — gom các bước kiểm hợp đồng
  index.js coverage.js unavailable_terms.js followup.js roles.js ...
src/backend/agent/tools/             # SỬA — gộp tool_registry vào đây
  registry.js tool_spec.js executor.js modes/{native,emulated,constrained}.js
src/backend/observability/           # MỚI
  spans.js metrics.js exporters/otlp.js
src/backend/harness_profiles/        # MỚI — gói prompt theo họ model (dữ liệu)
  default/ qwen/ llama/ gemma/ ...
scripts/bench/                       # MỚI — benchmark so sánh (06)
```

## A. Lớp trừu tượng model (`src/backend/llm/`)

**Giải quyết:** P1–P6, T2, T3, C1, E1, §4.13. **Học từ:** PydanticAI (hồ sơ, chế độ đầu ra), OpenAI Agents SDK (lỗi + lời khuyên thử lại), AI SDK (đặc tả chung, middleware).

### A.1 Giao diện thống nhất

```js
/**
 * @typedef {'system'|'user'|'assistant'|'tool'} Role
 * @typedef {{type:'text', text:string}
 *   | {type:'image', mime:string, data:string}
 *   | {type:'tool_call', id:string, name:string, args:object}
 *   | {type:'tool_result', callId:string, name:string, content:any, isError?:boolean}
 *   | {type:'reasoning', text?:string, signature?:string}
 *   | {type:'opaque', provider:string, data:any}} Part      // opaque: thoughtSignature của Gemini, item của Responses API…
 * @typedef {{role:Role, parts:Part[]}} Message
 *
 * @typedef {Object} LlmRequest
 * @property {string} purpose            // 'contract' | 'contract_repair' | 'narration' | 'resolve_conversation' | 'chat' | 'tool_loop' | ...
 * @property {Message[]} messages
 * @property {Array<{id:string, text:string, stable?:boolean}>} [system]   // phần hệ thống, stable = tiền tố lưu đệm được
 * @property {ToolSpecLite[]} [tools]
 * @property {'auto'|'none'|'required'|{name:string}} [toolChoice]
 * @property {{name:string, schema:object, mode?:'auto'|'native'|'tool'|'prompted', strict?:boolean}} [output]
 * @property {'off'|'low'|'medium'|'high'|'auto'} [reasoning]
 * @property {number} [maxOutputTokens]
 * @property {number} [temperature]       // không còn cố định 0,3 trong adapter
 * @property {object} [route]             // yêu cầu định tuyến (B)
 *
 * @typedef {Object} LlmResponse
 * @property {Part[]} parts
 * @property {string} text                // ghép các phần text (đã bỏ thẻ suy nghĩ theo hồ sơ)
 * @property {Array<{id,name,args}>} toolCalls
 * @property {any} [output]               // đối tượng đã kiểm Ajv nếu có request.output
 * @property {'stop'|'length'|'tool_calls'|'content_filter'|'error'} finishReason
 * @property {{input:number, output:number, reasoning:number, cachedInput:number}} usage
 * @property {{queueMs:number, ttftMs:number|null, totalMs:number}} timings
 * @property {{providerId:string, model:string, profileFingerprint:string, tier:'T1'|'T2'|'T3'}} model
 * @property {{outputMode?:string, toolMode?:string, repairs:number}} strategy
 * @property {Array<{providerId, model, errorClass?, ms}>} attempts
 */

// llm/index.js
createLlmClient(runCtx) → {
  generate(request) : Promise<LlmResponse>,
  stream(request)   : AsyncIterable<LlmEvent> & { final: Promise<LlmResponse> },
  countTokens(messagesOrText, modelRef) : number,
  profileFor(modelRef) : ModelProfile,
  route(routeRequest) : RouteDecision,
}
```

`runCtx` mang `signal`, `deadline`, `budget`, ngữ cảnh quản trị, người dùng, span cha. **Không có hàm nào trong `llm/` chạy được mà thiếu `runCtx`** → không đường nào lọt kiểm tra (vá lỗ `text2sql_agent`, P6).

Sự kiện stream chuẩn (thay cho stream viết riêng trong từng adapter):

```js
/** @typedef {{type:'start', model}
 *  | {type:'text_delta', text}
 *  | {type:'reasoning_delta', text}
 *  | {type:'tool_call_start', id, name} | {type:'tool_call_delta', id, argsText} | {type:'tool_call_end', id, args}
 *  | {type:'usage', usage}
 *  | {type:'finish', finishReason}
 *  | {type:'error', error: ProviderError}} LlmEvent */
```

Model không stream được → adapter **giả lập stream** (một `text_delta` duy nhất sau khi có kết quả) để lớp trên chỉ có một đường xử lý (học AI SDK `simulate-streaming`). `chat_answer_stream.js` (thẻ `<final_answer>`, che dữ liệu, kiểm rồi mới chốt) **giữ nguyên**, chỉ đổi nguồn sự kiện.

### A.2 Adapter theo giao thức

Adapter chỉ lo **giao thức**, không lo chính sách:

```js
/** @typedef {Object} ProtocolAdapter
 * @property {'openai_chat'|'openai_responses'|'gemini'|'anthropic'|'ollama'} protocol
 * @property {(req:LlmRequest, profile:ModelProfile, plan:StrategyPlan) => HttpRequest} build
 * @property {(httpRes, profile) => LlmResponse} parse
 * @property {(chunk, state) => LlmEvent[]} parseChunk
 * @property {(httpStatus:number|null, body:any, err:Error|null) => ProviderError} classifyError
 * @property {(endpoint, credentials, signal) => Promise<DetectedCapabilities>} [detect]
 */
```

| Giao thức | Dùng cho | Đầu ra có cấu trúc | Ghi chú |
|---|---|---|---|
| `openai_chat` | OpenAI, **vLLM, llama.cpp, LM Studio, LiteLLM, OpenRouter**, mọi máy chủ tương thích | `response_format: {type:'json_schema', json_schema:{name, schema, strict}}` hoặc `json_object` theo hồ sơ | **Mới**: hiện adapter không gửi `response_format` (P3) |
| `openai_responses` | OpenAI Responses API | `text.format` json_schema | Giữ `responseItems` trong phần `opaque` |
| `gemini` | Google Gemini | `responseJsonSchema` | Giữ `thoughtSignature` trong phần `opaque`; nối `functionResponse` theo id nội bộ |
| `anthropic` | Anthropic | công cụ ép buộc (`tool_choice`) | **Mới**: stream + suy nghĩ (hiện bỏ qua `options`, P3) |
| `ollama` | Ollama API gốc | `format: <schema>` | Giữ `num_ctx`, `keep_alive`, `think`; `ollama_decision.js` gộp vào chiến lược đầu ra |

Nơi chạy **không** suy ra từ giao thức: hồ sơ có trường `deployment: 'local'|'private'|'cloud'` do quản trị khai báo (mặc định suy từ địa chỉ: `localhost`/IP nội bộ → `local`). Sửa P2: LM Studio/vLLM trên máy nội bộ là `local` dù dùng giao thức `openai_chat`.

### A.3 Sổ năng lực model (`llm/profiles/`)

```js
/** @typedef {Object} ModelProfile
 * @property {string} id                       // `${providerId}:${model}`
 * @property {string} family                   // 'gemini-flash' | 'qwen3' | 'llama3' | 'gemma3' | ...
 * @property {'local'|'private'|'cloud'} deployment
 * @property {string} protocol
 * @property {number} contextWindow
 * @property {number} maxOutputTokens
 * @property {{native:boolean, parallel:boolean, forcedChoice:boolean, reliability:number|null}} tools
 * @property {{constrained:'none'|'json_object'|'json_schema'|'grammar', dialect:SchemaDialect, reliability:number|null}} structured
 * @property {{supported:boolean, control:'none'|'toggle'|'effort'|'budget', tags:[string,string]|null}} reasoning
 * @property {{text:boolean, toolCalls:boolean}} streaming
 * @property {boolean} vision
 * @property {{implicit:boolean, minPrefixTokens:number|null}} caching
 * @property {{charsPerToken:number, samples:number}} tokenizer     // hiệu chỉnh (A.7)
 * @property {{ttftMsP50:number|null, outputTokPerSec:number|null}} speed   // đo được
 * @property {{inputPer1M:number, outputPer1M:number, cachedPer1M:number}|null} cost
 * @property {{concurrency:number}} limits
 * @property {string} promptPack                // thư mục trong harness_profiles/
 * @property {'T1'|'T2'|'T3'} tier             // suy ra (A.4)
 * @property {Record<string,'default'|'family'|'detected'|'measured'|'admin'>} sources
 * @property {string} fingerprint              // sha256 của hồ sơ đã gộp, ghi vào mọi span
 */
```

**Gộp theo lớp**, lớp sau ghi đè lớp trước:

1. `default` — giá trị an toàn (không công cụ, không schema, ngữ cảnh 8k, `deployment` theo địa chỉ).
2. `family` — `families.json`, khớp tên model bằng mẫu (vd. `^qwen3` → suy nghĩ dạng bật/tắt, thẻ `<think>`, gói prompt `qwen`).
3. `detected` — dò khi lưu provider và định kỳ (`detect.js`): Ollama `/api/show` (`capabilities`, `model_info.*.context_length`), llama.cpp `/props` (`n_ctx`), OpenAI-compat `/v1/models`. Lỗi dò không chặn; ghi `sources`.
4. `measured` — kết quả bộ đánh giá năng lực (05 §4) lưu trong PostgreSQL: tỉ lệ JSON hợp lệ, tỉ lệ gọi công cụ đúng, tốc độ, TTFT.
5. `admin` — ghi đè trong cấu hình provider (giao diện quản trị hiện có, thêm trường).

`SchemaDialect` mô tả máy chủ chấp nhận gì trong JSON schema (`anyOf/oneOf`, `$ref`, `enum` tối đa bao nhiêu giá trị, `pattern`, `format`, `additionalProperties`). `schema_dialect.js` **biến đổi schema** trước khi gửi (bỏ từ khóa không hỗ trợ, trải `$ref`), còn Ajv vẫn kiểm bằng schema gốc (học `json_schema_transformer` của PydanticAI).

### A.4 Phân tầng model

| Tầng | Điều kiện (trên hồ sơ đã gộp) | Ý nghĩa |
|---|---|---|
| **T1** | `tools.native` và `tools.reliability ≥ 0,95` (hoặc chưa đo nhưng là model đám mây khai báo hỗ trợ), `structured.reliability ≥ 0,98` hoặc có `json_schema` gốc, `contextWindow ≥ 32k` | Được dùng mọi chiến lược, kể cả vòng công cụ |
| **T2** | `structured.constrained ∈ {json_schema, grammar}` và `structured.reliability ≥ 0,95` (hoặc chưa đo), `contextWindow ≥ 8k` | Hợp đồng có ràng buộc schema; không vòng công cụ tự do |
| **T3** | Còn lại | Hợp đồng 2 giai đoạn, bước nhỏ, không công cụ tự do |

Chưa có số đo → tầng tạm (ghi `sources.tier = 'default'`) và vết ghi rõ để báo cáo tách riêng. Ngưỡng là **giả thuyết ban đầu**, chỉnh theo benchmark B4 (06).

### A.5 Chiến lược đầu ra có cấu trúc (`strategies/structured_output.js`)

Một hàm dùng chung cho **mọi** lần gọi cần JSON (hiện ~7 chỗ dùng định nghĩa công cụ, vài chỗ dùng chữ "Return JSON only", T2):

```
chọn chế độ (request.output.mode = 'auto'):
  native   nếu profile.structured.constrained = json_schema/grammar   → gửi schema (đã biến đổi theo dialect)
  tool     nếu profile.tools.forcedChoice                              → một công cụ duy nhất, ép gọi
  prompted còn lại                                                     → chèn schema rút gọn + ví dụ vào prompt (gói prompt theo họ)

sau khi nhận:
  1. trích JSON: phần output gốc → tool_call args → khối ```json → cặp {…} cân bằng đầu tiên (bỏ thẻ suy nghĩ theo profile.reasoning.tags)
  2. sửa cú pháp (json_repair): dấu phẩy thừa, nháy đơn, chú thích, chuỗi bị cắt, ngoặc thiếu — CHỈ cú pháp
  3. kiểm Ajv bằng schema gốc
  4. hỏng → gọi lại tối đa `repairs` lần (mặc định 1, hợp đồng dùng vòng sửa riêng): gửi lỗi Ajv dạng ngắn + đầu ra cũ
  5. ghi strategy.outputMode, strategy.repairs, lý do hỏng vào span
```

Chế độ dự phòng khi chế độ chính lỗi (giữ cơ chế tốt E4): `native` lỗi do máy chủ (400 schema không hỗ trợ) → `tool` → `prompted`; ghi vào `measured` để lần sau chọn đúng.

### A.6 Cấu hình

- `llm/config.js` đọc toàn bộ biến môi trường liên quan model **một chỗ**, kiểm bằng schema, xuất đối tượng đóng băng. Thay 43 lần đọc `process.env.AI_*` (30 biến khác nhau, rải trong 20 file — đếm ngày 19/12). Liệt kê và đánh dấu biến lỗi thời (6 biến `LOCAL_MODEL_*`).
- Bản ghi provider (PostgreSQL, `ai_provider_manager`) thêm trường: `deployment`, `protocol` (thay `apiFormat`/`type` mơ hồ, có ánh xạ ngược), `profileOverrides`, `modelGroup`, `concurrency`. Bản ghi cũ đọc được không cần chuyển đổi (giá trị mặc định suy ra như hiện nay).

### A.7 Đếm token hiệu chỉnh (`llm/tokens.js`)

- Ước lượng = `chars / profile.tokenizer.charsPerToken`, mặc định 3,2 (giữ hành vi cũ khi chưa có mẫu).
- Sau mỗi phản hồi có `usage.input`: cập nhật trung bình trượt mũ (α = 0,1) của `charsGửi / usage.input`, giới hạn trong [2,0; 5,0]; lưu theo model, ghi định kỳ vào PostgreSQL.
- Ngân sách dùng ước lượng × (1 + biên an toàn 8%).
- Vết ghi `estimatedInput` và `actualInput` → đo được CĐ2 (sai số) mà không cần thêm lời gọi.
- Gộp ước lượng ký tự/3 trong `dispatchChecked` (đặt trước chi phí) vào cùng hàm (C1).

## B. Bộ định tuyến model (`src/backend/llm/router/`)

**Giải quyết:** §4.2 (không có định tuyến), E2, E3, C2 (chuyển model ngữ cảnh lớn). **Học từ:** PydanticAI `FallbackModel`, Mastra `model-selection`.

### B.1 Đầu vào và quyết định

```js
/** @typedef {Object} RouteRequest
 * @property {string} purpose
 * @property {{output?:boolean, tools?:boolean, vision?:boolean, minContext:number, minTier?:'T1'|'T2'|'T3'}} needs
 * @property {{allowed:('local'|'private'|'cloud')[]}} dataPolicy     // từ quản trị dữ liệu theo nguồn
 * @property {{providerId:string, model?:string, locked:boolean}|null} userChoice
 * @property {'quality'|'balanced'|'economy'} profile                  // quản trị đặt
 * @property {{remainingMs:number, remainingCost:number|null}} limits
 *
 * @typedef {Object} RouteDecision
 * @property {ModelRef[]} chain          // [chính, dự phòng 1, …]
 * @property {Array<{model, excludedBy:string}>} excluded
 * @property {string} reason
 */
```

### B.2 Thuật toán

1. **Ứng viên** = provider đang bật ∩ quyền vai trò ∩ `dataPolicy.allowed` (quản trị theo nguồn: nguồn "chỉ cục bộ" → chỉ `local`/`private`). Nếu `userChoice.locked`: chỉ model đã chọn **và** các model cùng `modelGroup` do quản trị định nghĩa (mặc định nhóm rỗng → giữ đúng hành vi `lockProvider: true` hiện nay). Cờ hiện có `LOCAL_MODEL_ALLOW_CLOUD_FALLBACK` (mặc định `false`, [prepare.js:18](../../src/backend/agent/harness/steps/prepare.js)) được giữ nghĩa: model cục bộ chỉ được dự phòng sang model đám mây khi cờ bật **và** chính sách dữ liệu cho phép.
2. **Lọc cứng:** `contextWindow ≥ needs.minContext`; tầng ≥ `needs.minTier`; ảnh nếu cần; cầu dao không mở; còn hạn mức.
3. **Chấm điểm:** `score = wQ·quality(purpose, model) − wC·chiPhíDựKiến − wL·độTrễDựKiến + wH·sứcKhỏe`. `quality` lấy từ kết quả đo theo mục đích (05 §4); chưa có → giá trị theo tầng. Trọng số theo `profile`.
4. **Chuỗi:** sắp giảm dần theo điểm; model người dùng chọn luôn đứng đầu nếu qua lọc.

### B.3 Định tuyến theo mục đích

Bảng mục đích (dữ liệu, không phải mã):

| Mục đích | Nhu cầu | Mặc định |
|---|---|---|
| `contract`, `contract_repair` | output, tầng ≥ T3, chất lượng quan trọng | model người dùng chọn |
| `resolve_conversation`, `workflow_preference`, `assess_*` | output, nhẹ | model người dùng chọn; quản trị có thể gán "model nhẹ" cùng chính sách dữ liệu |
| `narration`, `v2_chat`, `final_synthesis` | văn bản, stream | model người dùng chọn |
| `vision_extract` | ảnh | model có `vision` |
| `tool_loop` | công cụ, tầng T1 | chỉ T1 |

**Mặc định không đổi hành vi**: mọi mục đích dùng model người dùng chọn. Tách "model nhẹ" cho bước nhẹ (kế hoạch 12/11 mục 3.1) chỉ bật khi quản trị cấu hình và benchmark chứng minh không giảm chất lượng.

### B.4 Dự phòng

Bộ điều phối thử theo `chain` khi lỗi thuộc lớp "chuyển được" (H.1): `rate_limit` (sau khi hết lượt thử lại), `overloaded`, `network`, `timeout`, `breaker_open`, `context_overflow` (chỉ sang model ngữ cảnh lớn hơn), `quota`. **Không** chuyển khi `responseStarted = true` (đã hiện chữ cho người dùng), khi lỗi `auth`/`invalid_request`/`content_filter`, hoặc khi chuyển sẽ vi phạm `dataPolicy`.

### B.5 Chạy bóng

`ROUTER_MODE=shadow` (mặc định ở Phase 4–5): tính `RouteDecision`, ghi span `route.shadow` (chuỗi đề xuất, lý do), **không áp dụng**. Báo cáo so sánh "nếu áp dụng thì khác gì" trước khi bật `ROUTER_MODE=active`.

## C. Bộ chạy tác tử (`src/backend/agent/runtime/`)

**Giải quyết:** R1–R4, §4.10. **Học từ:** LangGraph (trạng thái có kiểu, chính sách theo bước), OpenAI Agents SDK (vòng chạy gọn, hủy), smolagents (tổng kết khi hết bước).

### C.1 Ngữ cảnh và trạng thái

```js
/** RunContext — tạo một lần mỗi yêu cầu, đóng băng (Object.freeze)
 * @property {string} requestId
 * @property {object} user, session
 * @property {object} governance           // từ governance/controller.createContext (giữ)
 * @property {RequestExecutionBudget} budget  // giữ lớp hiện có
 * @property {AbortSignal} signal          // AbortSignal.any([client, deadline])
 * @property {number} deadline
 * @property {Date} requestTime            // "hôm nay" cố định cho cả lượt — benchmark ghim được (06 §2.4)
 * @property {ReturnType<createLlmClient>} llm
 * @property {ToolView} tools              // sổ công cụ đã lọc theo quyền + tầng
 * @property {Span} span
 * @property {Readonly<object>} config
 * @property {ModelProfile} primaryProfile
 */

/** RunState — trạng thái có kiểu, chỉ đổi qua hàm apply(patch) có kiểm khóa
 * @property {'prepare'|'plan'|'validate'|'execute'|'render'|'answer'|'done'} phase
 * @property {Message[]} messages
 * @property {object|null} contract
 * @property {Evidence[]} evidence          // kết quả SQL/công cụ, có id
 * @property {object} outputs               // biểu đồ, file xuất
 * @property {{draft:string, status:string, finishReason:string}} answer
 * @property {{modelCalls:number, repairs:number, fallbacks:string[]}} counters
 * @property {string|null} stopReason
 */
```

`apply(patch)` từ chối khóa lạ → hết lỗi "bước A ghi nhầm trường bước B" của túi trạng thái hiện tại (R2).

### C.2 Bước và bộ thực thi

```js
/** @typedef {Object} Step
 * @property {string} name
 * @property {(ctx, state) => boolean} [when]
 * @property {(ctx, state) => Promise<StepResult>} run
 * @property {{maxAttempts:number, on:string[]}} [retry]     // lớp lỗi được thử lại ở cấp bước
 * @property {number} [timeoutMs]
 * @property {{modelCalls?:number, tokens?:number}} [budget] // phần ngân sách dành cho bước
 *
 * @typedef {{status:'continue'|'done'|'handoff'|'fail', patch?:object, next?:string, error?:HarnessError}} StepResult
 */
```

`executor.run(strategy, ctx, state)`:
1. Với mỗi bước: kiểm `when`; tạo span `harness.step`; tạo `AbortSignal.any([ctx.signal, AbortSignal.timeout(step.timeoutMs)])`; trừ ngân sách bước.
2. Lỗi → phân loại (H.1) → thử lại theo `step.retry` nếu lớp lỗi cho phép → không được thì trả về chiến lược để quyết dự phòng.
3. Phát sự kiện (`step_start`, `step_end`, `model_call`, `tool_call`, `progress`) cho stream tiến độ hiện có (`progress_events.js`).
4. Hủy: khi `ctx.signal` bị hủy, bộ thực thi không khởi động bước mới, đóng span với `cancelled`, đo **độ trễ hủy** (từ lúc hủy tới khi dừng hẳn).

### C.3 Chiến lược

| Chiến lược | Khi dùng | Thành phần |
|---|---|---|
| `contract` | mặc định cho câu hỏi dữ liệu, mọi tầng | lõi v2: tìm lược đồ ∥ workflow ∥ tài liệu → lập hợp đồng (D) → bộ kiểm → biên dịch → **thực thi các phần song song** → hiển thị tất định → nhận xét (đã kiểm số) → biểu đồ/xuất file |
| `tool_loop` | chỉ T1, khi hợp đồng không biểu diễn được câu hỏi và còn ngân sách | vòng hiện tại (`agent_loop` + `loop/*`), tối đa 6 vòng, giữ ngân sách sửa theo pha, `REPAIR_NO_PROGRESS`, `FINALIZE_BUDGET_RESERVED` |
| `stepwise` | T3, hoặc câu hỏi nhiều phần với model ngữ cảnh nhỏ | hợp đồng 2 giai đoạn (D.3), mỗi bước một prompt nhỏ, backend ghép kết quả |
| `chat`, `document` | câu hỏi hội thoại, tài liệu | `conversation_answer` hiện có |
| `workflow` | chuyển giao sang bộ chạy quy trình | `automation/` (giữ, có bộ chạy bền vững riêng) |

### C.4 Thiết kế lại đường dự phòng

Hiện nay v2 rơi về vòng công cụ đạt **7,5%** thành công với 6–11 lần gọi (01 §1.2). Thứ tự mới khi hợp đồng vẫn hỏng sau vòng sửa:

1. Nếu lỗi là **năng lực model** (hợp đồng sai schema/tham chiếu sau khi sửa) và bộ định tuyến cho phép model mạnh hơn cùng chính sách dữ liệu → lập lại hợp đồng trên model đó (1 lần).
2. Nếu model là T1 và còn ≥ 3 lần gọi trong ngân sách → `tool_loop` có giới hạn, nhận sẵn catalog + lỗi hợp đồng làm gợi ý.
3. Còn lại → **làm rõ trung thực**: nói phần đã hiểu, phần chưa hiểu, gợi ý câu hỏi cụ thể (dùng `suggestions.js`). Không âm thầm trả lời sai.

Mỗi nhánh ghi `fallbackReason` để `report:pipeline` tách số. Nghiệm thu: tỉ lệ thành công của nhóm "dự phòng" tăng, số lần gọi trung bình giảm (06, B2/B6).

### C.5 Thời gian chờ

| Cấp | Mặc định đám mây | Mặc định cục bộ | Nguồn |
|---|---|---|---|
| Kết nối | 5 s | 3 s | `reliability/timeouts.js` |
| Chữ đầu tiên (TTFT) | 20 s | theo `speed.ttftMsP50 × 4`, tối thiểu 30 s | hồ sơ |
| Im lặng giữa luồng | 15 s | 30 s | |
| Toàn lời gọi | 60 s | 150 s | |
| Toàn yêu cầu | 120 s | 180 s | `RequestExecutionBudget` (giữ) |

Hạn chót yêu cầu luôn thắng: mỗi lời gọi nhận `min(thời gian chờ lời gọi, thời gian còn lại)`.

### C.6 Phục hồi và cô lập

- Trong một yêu cầu: kết quả công cụ/SQL được lưu theo băm tham số (`context_result_store.js` hiện có), bước được thử lại không chạy lại truy vấn đã có.
- Không lưu điểm khôi phục giữa các bước của lượt chat (lượt ngắn, không đáng chi phí I/O); quy trình dài vẫn dùng `automation/`.
- Không có trạng thái theo yêu cầu ở cấp module. Bộ nhớ đệm dùng chung (hợp đồng, hồ sơ, sức khỏe) có khóa rõ, giới hạn kích thước, không chứa dữ liệu người dùng khác quyền (khóa đệm hợp đồng phải gồm định danh gói bảng/quyền — kiểm lại ở Phase 5).

## D. Lập kế hoạch và suy luận

**Giải quyết:** T3 (model yếu ở bước hợp đồng), R4, CĐ4–CĐ6. **Giữ:** hợp đồng v2, `repair_hints`, mở rộng catalog khi sửa.

### D.1 Kế hoạch = hợp đồng

Hợp đồng JSON hiện tại **là** kế hoạch khai báo (loại, bảng gốc, phép tính, bộ lọc kèm bằng chứng, `also[]`, `breakdowns[]`, `derive`, `output`). Không thêm bộ lập kế hoạch tự do: miền hỏi đáp dữ liệu có lợi khi model chỉ điền chỗ trống.

### D.2 Schema hợp đồng động (sau cờ, cần đo CĐ6)

Mỗi yêu cầu dựng schema từ catalog đã chọn: `root.enum = [bảng ứng viên]`, tham chiếu cột `enum = [cột của bảng gốc + bảng nối được]`. Model có giải mã ràng buộc **không thể** sinh tên bảng/cột không tồn tại → giảm `ROOT_UNKNOWN`, `V2_CONTRACT_INVALID`. Rủi ro: schema lớn làm chậm máy chủ cục bộ, vượt giới hạn `enum` của dialect → giới hạn theo `profile.structured.dialect.maxEnum`, quá thì bỏ enum cho trường đó.

### D.3 Hợp đồng 2 giai đoạn cho T3

- **Giai đoạn A** (schema nhỏ, ~10 trường): `kind`, `root` (enum ≤ 8 bảng điểm cao nhất), `operation`, `needs` (lọc theo thời gian? nhóm? so sánh?).
- **Giai đoạn B** (schema dựng theo `root` đã chọn): `measures`, `filters`, `breakdowns`, `output` với enum cột của bảng gốc và bảng nối.
- Mỗi giai đoạn qua bộ kiểm riêng; prompt mỗi giai đoạn < 2.500 token (mục tiêu cho model 8k).
- Đánh đổi: thêm 1 lần gọi; chỉ bật cho T3 hoặc khi T2 hỏng hợp đồng 1 giai đoạn (đo B4).

### D.4 Kiểm tra kế hoạch — sổ bộ kiểm (`agent/validators/`)

Các bước kiểm hiện nằm rải trong `contract_pipeline.run` (uncovered/coverage, unavailableTerms, completeFollowup, keepMeasures, carryFilters, applyRoles…) chuyển thành bộ kiểm có giao diện:

```js
/** @typedef {{code:string, severity:'block'|'repair'|'warn', check:(contract, catalog, ctx) => Issue[]}} Validator
 *  @typedef {{code:string, path:string, message:string, hint?:string, extendCatalog?:string[]}} Issue */
```

Thứ tự chạy và mã lỗi giữ nguyên (không đổi hành vi); lợi ích: kiểm thử từng bộ kiểm, đo tỉ lệ kích hoạt theo mã, thêm bộ kiểm mới không sửa hàm 400 dòng (R3).

### D.5 Phụ thuộc bước và song song

Phần chính, `also[]`, `breakdowns[]` là các truy vấn chỉ đọc độc lập → thực thi bằng `Promise.all` có giới hạn (hàng đợi SQL 8 chỗ hiện có), `derive` chờ các phần nó cần. Không đổi ngân sách SQL (vẫn đếm từng truy vấn). Sửa R4; đo CĐ5 bằng B5/B11.

### D.6 Lập lại kế hoạch

= vòng sửa hợp đồng hiện có (tối đa `AI_PROVIDER_MAX_REPAIRS`, mặc định 2), gửi danh sách `Issue` có gợi ý, dừng khi không tiến triển. Thêm: lần sửa thứ hai trên model T2/T3 dùng **schema hẹp hơn** (chỉ trường bị lỗi) thay vì gửi lại cả hợp đồng.

### D.7 Ngân sách theo bước

Ngân sách yêu cầu (12 lần gọi, 3 SQL, 20 công cụ, 128k token, trần chi phí) **giữ**. Thêm phân bổ mặc định: hợp đồng ≤ 3 lần gọi, phân giải hội thoại ≤ 1, nhận xét ≤ 1, biểu đồ ≤ 1, giữ 1 lần cho câu trả lời cuối. Bước vượt phần của mình được mượn phần còn lại nếu không đụng phần giữ cho câu trả lời.

### D.8 Mức suy luận theo model và bước

`strategies/reasoning.js` đổi `request.reasoning` thành tham số của từng giao thức (`thinkingConfig` Gemini, `reasoning_effort` OpenAI, `think` Ollama, `thinking.budget_tokens` Anthropic) theo `profile.reasoning.control`. Mặc định giữ như hiện nay (bước nhẹ `low`). **Đề xuất cần đo (CĐ4):** bước hợp đồng hiện tốn 747 token suy luận / 110 token trả lời; thử `low` cho hợp đồng trên bộ ca dữ liệu, chỉ bật nếu tỉ lệ đúng không giảm quá biên (06 §5). Với model cục bộ có chế độ suy nghĩ (vd. Qwen3): tắt suy nghĩ ở bước có cấu trúc khi có ràng buộc schema, trừ khi đo thấy tốt hơn.

## E. Bộ thực thi công cụ (`src/backend/agent/tools/`)

**Giải quyết:** T1, T3, T5. **Học từ:** PydanticAI (chế độ), smolagents (trích từ văn bản), Mastra (`tool-search`, `tool-call-filter`).

### E.1 Đặc tả công cụ

```js
/** @typedef {Object} ToolSpec
 * @property {string} name
 * @property {string} version
 * @property {{full:string, compact:string}} description   // compact ≤ 160 ký tự cho model nhỏ
 * @property {object} inputSchema
 * @property {object} [outputSchema]
 * @property {'read'|'write'|'external'} effect
 * @property {boolean} idempotent
 * @property {boolean} requiresUserRequest   // = needsUserRequest hiện có (chặn khi có nội dung ngoài)
 * @property {(ctx) => boolean} permitted    // quyền + quản trị dữ liệu
 * @property {number} timeoutMs
 * @property {number} maxOutputBytes
 * @property {'parallel'|'serial'|'sql'} concurrency
 * @property {{maxAttempts:number}} [retry]  // chỉ cho idempotent + read
 * @property {(result, budgetTokens) => any} [compact]
 * @property {Array<{input:object, note?:string}>} [examples]
 * @property {(args, ctx) => Promise<ToolResultEnvelope>} execute
 */
```

`BaseTool` hiện có (kiểm quyền, Ajv, thời gian chờ, hủy, giới hạn đầu ra, kiểm schema đầu ra) trở thành phần thực thi chung của `executor.js`; phong bì kết quả v1 (`status`, `completeness`, `effectState`, `retryable`) **giữ nguyên**.

### E.2 Một sổ công cụ

`assistant/tool_registry.js` (879 dòng, 7 công cụ lõi) chuyển định nghĩa vào `agent/tools/builtins/*` dạng `ToolSpec`; `core.js` và harness cùng lấy từ `registry.forRun(ctx)`. Giữ `tool_registry.js` làm lớp chuyển tiếp mỏng đến khi gỡ (Phase 8).

### E.3 Chọn công cụ theo tầng

| Tầng | Công cụ đưa cho model | Mô tả |
|---|---|---|
| T1 | Mọi công cụ được phép | `full`; đổi sang `compact` khi ngữ cảnh chật |
| T2 | Tối đa 5 công cụ theo mục đích + điểm khớp câu hỏi | `compact` + 1 ví dụ |
| T3 | Không chọn tự do; backend gọi công cụ theo bước của `stepwise` | — |

### E.4 Ba chế độ gọi công cụ (`modes/`)

| Chế độ | Khi nào | Cách làm |
|---|---|---|
| `native` | `profile.tools.native` và độ tin cậy đạt | `tools` của nhà cung cấp; kiểm tham số bằng Ajv như hiện nay |
| `constrained` | có `json_schema`/`grammar` nhưng không có công cụ gốc ổn định | đầu ra ràng buộc bằng schema hợp: `oneOf: [{tool:{const:'A'}, arguments:schemaA}, …, {final:{type:'string'}}]`; nếu dialect không hỗ trợ `oneOf` → hai bước: chọn công cụ (`enum`) rồi điền tham số (schema của công cụ đó) |
| `emulated` | không có cả hai | chèn danh mục công cụ rút gọn vào prompt hệ thống theo gói prompt của họ model; yêu cầu đúng một khối JSON `{"tool":…, "arguments":…}` hoặc `{"final":…}`; trích + sửa cú pháp + Ajv; sai → 1 lần sửa kèm lỗi |

Kết quả cả ba chế độ chuẩn hóa về `tool_call` part → phần còn lại của bộ chạy không biết model gọi công cụ bằng cách nào. Sửa T3: model không phải Ollama, không gọi công cụ gốc vẫn **thấy schema** và được kiểm.

### E.5 Thực thi, thử lại, song song, phục hồi

- Song song theo `concurrency`: `parallel` chạy cùng lúc; `sql` qua hàng đợi SQL; `serial` tuần tự.
- Thử lại tự động **chỉ** công cụ `read` + `idempotent`, lỗi `timeout`/tạm thời, tối đa 1 lần. Công cụ `write`/`external` không bao giờ tự thử lại.
- Lỗi công cụ → phong bì `status:'error'`, mã lỗi, `retryable`; model nhận bản rút gọn + gợi ý (`repair_hints`). Ba lỗi liên tiếp cùng công cụ → dừng vòng, chuyển sang câu trả lời trung thực.
- Kết quả lớn → `compact(result, budget)` theo ngân sách ngữ cảnh của model (gộp `local_result_compactor.js`).

## F. Kỹ thuật ngữ cảnh (`src/backend/agent/context/`)

**Giải quyết:** C1–C4. **Học từ:** Mastra `token-limiter`, Letta (nén chủ động).

### F.1 Bộ dựng theo phần

```js
/** @typedef {Object} Section
 * @property {string} id                 // 'persona' | 'policy' | 'contract_rules' | 'catalog' | 'knowledge' | 'memory' | 'page' | 'history' | 'clock' | 'user'
 * @property {0|1|2|3} priority          // 0 = bắt buộc, không bao giờ bỏ
 * @property {boolean} stable            // thuộc tiền tố lưu đệm được
 * @property {string|Message[]} content
 * @property {number} [maxTokens]
 * @property {(level:1|2|3) => string|Message[]} [compress]   // mức nén tăng dần
 */
builder.build(sections, profile, { reserveOutput, reserveReasoning }) → { system, messages, footprint }
```

Thứ tự cố định: phần `stable` trước (persona, chính sách, quy tắc hợp đồng, từ điển catalog sắp xếp tất định), phần thay đổi sau (tri thức, bộ nhớ, trang, lịch sử, giờ, câu hỏi). `footprint` (token theo phần) ghi vào span → thay "dấu chân ngữ cảnh" hiện có.

Ngân sách khả dụng = `contextWindow − maxOutputTokens − dựTrữSuyLuận − 5%`.

### F.2 Thang xử lý tràn (dừng ngay khi vừa)

1. Gộp trùng (giữ cơ chế hiện có).
2. Nén theo ưu tiên từ thấp lên: lịch sử → **tóm tắt tất định** (F.3); tri thức → bớt đoạn theo điểm; kết quả công cụ → `compact`; catalog → bớt bảng/cột điểm thấp (điểm từ tìm lược đồ).
3. Hỏi bộ định tuyến model ngữ cảnh lớn hơn cùng chính sách dữ liệu (B.4).
4. Trả thông báo rõ `CONTEXT_TOO_LARGE` kèm gợi ý thu hẹp câu hỏi. Không còn `CONTEXT_BUDGET_EXCEEDED` âm thầm bỏ qua provider (C2, 27 lần/60 ngày).

### F.3 Tóm tắt lịch sử không gọi model

Lượt cũ đã có ảnh chụp trong `session.turns[]` (hợp đồng, bộ lọc, thực thể, kết quả). Tóm tắt = giữ nguyên văn N lượt cuối (mặc định 2 cho T3, 4 cho T2, 8 cho T1) + một khối có cấu trúc liệt kê chủ đề/bộ lọc/thực thể của các lượt trước. Không tốn lời gọi, không rủi ro bịa.

### F.4 Lưu đệm prompt

Gemini Flash chỉ tự lưu đệm khi tiền tố ổn định ≥ 4.096 token; tiền tố hợp đồng hiện ~3.300 (01 §1.4). Thử nghiệm (cần đo, B2/B6): đưa phần từ điển catalog ổn định của gói bảng lên tiền tố hệ thống để vượt ngưỡng. Chỉ giữ nếu tỉ lệ lưu đệm tăng **và** độ đúng không giảm.

## G. Bộ nhớ và tri thức

**Giải quyết:** §4.6. **Giữ:** toàn bộ quy trình bộ nhớ có duyệt. **Học từ:** Letta (đặt tên tầng, xử lý ngoài lượt — chỉ khái niệm).

| Tầng | Lưu ở | Vòng đời | Thành phần |
|---|---|---|---|
| Làm việc | `RunState` (trong tiến trình) | một yêu cầu | `agent/runtime` |
| Hội thoại | PostgreSQL `session.turns[]` + ảnh chụp | phiên | `memory_service`, `conversation_resolver` |
| Dài hạn | PostgreSQL (`durable_memory`), có trích dẫn + duyệt | lâu dài | giữ nguyên |
| Nhớ ngữ nghĩa | vector bge-m3, cosine trong tiến trình (≤ 34 ứng viên) | lâu dài | giữ; chỉ chuyển sang Qdrant khi số ứng viên vượt ngưỡng đo được |
| Tri thức tài liệu | Qdrant (vector) + PostgreSQL (siêu dữ liệu) | theo tài liệu | `knowledge/rag` |
| Tri thức lược đồ | PostgreSQL (từ điển) + Qdrant (vector lược đồ) | theo catalog | tìm lược đồ |

**Quy tắc:** PostgreSQL là nguồn sự thật, Qdrant là chỉ mục dựng lại được; model **không** tự ghi bộ nhớ; mọi lần ghi qua `memory_service`.

**Cải tiến:**
- Gộp phân giải hội thoại vào lần gọi hợp đồng cho T1/T2 khi hợp đồng đã có `kind: resume|previous` → giảm lời gọi `memory_resolution` (271 lần, ~2,5k token mỗi lần). Cần đo B2 (độ đúng câu nối tiếp không giảm).
- Tóm tắt tất định (F.3) cho model ngữ cảnh nhỏ.
- Ghim `requestTime` trong `RunContext` và lưu vào lượt → câu nối tiếp "tháng trước" hiểu nhất quán.

## H. Độ tin cậy và quan sát

**Giải quyết:** P5, E1–E3, §4.11, §4.13. **Học từ:** OpenAI Agents SDK (lỗi chuẩn + lời khuyên thử lại), LangGraph (`RetryPolicy`), OTel GenAI.

### H.1 Phân loại lỗi (`llm/errors.js`)

| Lớp | Nhận diện (theo adapter) | Thử lại cùng model | Chuyển model | Ghi cầu dao |
|---|---|---|---|---|
| `rate_limit` | 429, `RESOURCE_EXHAUSTED` | Có, theo `Retry-After` / lùi dần | Có, sau khi hết lượt | Không |
| `overloaded` | 503, 529, `UNAVAILABLE` | Có | Có | Có |
| `timeout` | kết nối / TTFT / im lặng / toàn lời gọi | Có, nếu chưa nhận byte nào | Có | Có |
| `network` | `ECONNRESET`, `ECONNREFUSED`, DNS | Có | Có | Có |
| `auth` | 401, 403 | Không | Không (lỗi cấu hình) | Không; báo quản trị |
| `quota` | hết hạn mức tài khoản (`AI_ACCOUNT_QUOTA`) | Không | Có (trong nhóm) | Không |
| `invalid_request` | 400 khác | Không | Không | Không |
| `context_overflow` | 400 + thông báo vượt ngữ cảnh | Không | Sang model ngữ cảnh lớn hơn | Không |
| `content_filter` | chặn an toàn | Không | Không | Không |
| `output_invalid` | hỏng schema sau khi trích/sửa | Không (vòng sửa xử lý) | Theo C.4 | Không |
| `cancelled` | tín hiệu hủy | Không | Không | Không |

Mỗi `ProviderError` có: `class`, `status`, `code`, `retryAfterMs`, `responseStarted`, `replaySafe`, `providerId`, `model`. `recoverable()` dùng regex hiện tại được thay hoàn toàn.

### H.2 Chính sách thử lại

- Đám mây: tối đa 3 lần (1 + 2), lùi `500 ms × 2ⁿ` ± 20% ngẫu nhiên, trần 4 s, tôn trọng `Retry-After` nếu còn trong hạn chót.
- Cục bộ: tối đa 2 lần (1 + 1), chỉ khi `network` hoặc `timeout` **trước byte đầu tiên** (không thử lại sau một lần sinh dài). Hiện nay cục bộ không bao giờ được thử lại (E1).
- Không bao giờ thử lại khi `responseStarted` (đã hiện chữ cho người dùng).

### H.3 Cầu dao theo provider + model

Cửa sổ 20 lời gọi hoặc 60 s; **mở** khi tỉ lệ lỗi (`overloaded`, `timeout`, `network`) ≥ 50% với ≥ 5 lời gọi, hoặc 3 lỗi `network`/`timeout` liên tiếp; mở 30 s (đám mây) / 15 s (cục bộ); **nửa mở**: cho 1 lời gọi thăm dò, thành công → đóng. Trạng thái trong tiến trình (một tiến trình máy chủ); có giao diện để thay bằng kho chung nếu sau này chạy nhiều tiến trình.

### H.4 Sức khỏe provider

`reliability/health.js` giữ theo model: trạng thái cầu dao, tỉ lệ lỗi theo lớp, p50/p95 độ trễ, TTFT, token/giây trong 15 phút gần nhất. Bộ định tuyến dùng cho điểm `sứcKhỏe`; trang quản trị đọc qua một route chỉ đọc mới (`GET /api/admin/ai/health`, quyền quản trị).

### H.5 Hàng đợi theo provider

Thay hàng đợi chung 4 chỗ cho mọi model (`admission.js:21`) bằng: hàng đợi theo model với số chỗ = `profile.limits.concurrency` (cục bộ mặc định 1, đám mây mặc định 8) + trần toàn cục 16. Giữ chờ tối đa `min(10 s, thời gian còn lại)` và hàng đợi SQL 8 chỗ. Model cục bộ chậm không còn chặn lời gọi Gemini (CĐ3, đo bằng B10).

### H.6 Truy vết

Span theo quy ước OpenTelemetry GenAI, lưu vào `trace.steps` hiện có (giữ trường cũ để `report:pipeline` không vỡ) và xuất OTLP nếu bật:

| Span | Thuộc tính chính |
|---|---|
| `chat.request` (gốc) | `request.id`, `route`, `strategy`, `status`, `fallbackReason`, `durationMs`, `cancelLatencyMs` |
| `harness.step` | `step.name`, `attempt`, `status`, `durationMs` |
| `gen_ai.generate` | `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `output_tokens`, `harness.reasoning_tokens`, `harness.cached_tokens`, `harness.purpose`, `harness.output_mode`, `harness.tool_mode`, `harness.tier`, `harness.profile_fingerprint`, `queueMs`, `ttftMs`, `totalMs`, `estimatedInput`, `errorClass` |
| `route.decision` / `route.shadow` | chuỗi model, lý do, loại trừ |
| `tool.execute` | `tool.name`, `effect`, `status`, `durationMs`, `bytes`, `retried` |
| `sql.execute` | `durationMs`, `rows`, `policyDecision` |

### H.7 Chỉ số

Mở rộng `training/pipeline_metrics.js` + `report:pipeline`:
- Theo model: số lời gọi, tỉ lệ lỗi theo lớp, p50/p95 độ trễ, TTFT, token/giây, số lần thử lại, số lần chuyển model, số lần cầu dao mở.
- Theo công cụ: số lần gọi, thành công, p95, hết giờ.
- Theo mục đích: thành công, số lần sửa, chế độ đầu ra đã dùng.
- **Chi phí của harness** = tổng − Σ thời gian model − Σ thời gian SQL − Σ thời gian công cụ ngoài.
- Tỉ lệ trúng bộ nhớ đệm hợp đồng; sai số ước lượng token.

## 9. Bảo mật trong kiến trúc mới

Chuỗi trung gian bắt buộc của `llm/` (thứ tự cố định, có kiểm thử thứ tự):

1. Làm mới quản trị + kiểm điểm đến model (`MODEL_DESTINATION_DENIED`) — giữ logic `dispatchUnchecked`.
2. Chính sách dữ liệu theo nguồn (nguồn "chỉ cục bộ" → chặn model `cloud`).
3. Che PII (`pii_pseudonymizer`) khi model không phải `local`.
4. Hạn mức token theo tài khoản/model.
5. Đặt trước ngân sách (token ước lượng hiệu chỉnh, chi phí).
6. Hàng đợi theo provider.
7. Kiểm cầu dao.
8. → Adapter.
9. Đối soát mức dùng, chi phí, bỏ che PII ở đầu ra.
10. Ghi span.

`llm/adapters/*` **không** được `require` từ ngoài `llm/` — kiểm bằng một ca kiểm thử quét mã (giống cách dự án đã kiểm phiên bản script giao diện). Nội dung ngoài vẫn bọc thẻ không tin cậy; công cụ có tác động vẫn bị giữ khi có nội dung ngoài; SQL vẫn qua `sql_policy` theo cây cú pháp.

## 10. Bảng truy vết: vấn đề → giải pháp

| Mã (01) | Giải pháp | Mục |
|---|---|---|
| P1 | Sổ năng lực gộp theo lớp + dò tự động | A.3 |
| P2 | Trường `deployment` tách khỏi `protocol` | A.2 |
| P3 | Adapter theo giao thức, `response_format`, stream Anthropic, bỏ nhiệt độ cố định | A.2 |
| P4 | Phần tin nhắn chuẩn, phần `opaque` cho dữ liệu riêng nhà cung cấp | A.1 |
| P5 | `ProviderError` + phân loại | H.1 |
| P6 | Một cửa `llm.generate/stream`, adapter không xuất ra ngoài | A.1, §9 |
| R1 | Dự phòng 3 nhánh có đo | C.4 |
| R2 | `RunContext` / `RunState.apply` | C.1 |
| R3 | Bước có giao diện + sổ bộ kiểm | C.2, D.4 |
| R4 | Thực thi phần độc lập song song | D.5 |
| R5 | `tool_loop` chỉ cho T1; `stepwise` cho T3 | C.3 |
| T1 | Một sổ công cụ | E.2 |
| T2 | Chiến lược đầu ra dùng chung | A.5 |
| T3 | Ba chế độ gọi công cụ | E.4 |
| T4 | Trích + sửa cú pháp + Ajv + sửa có lỗi | A.5 |
| T5 | Chọn công cụ theo tầng | E.3 |
| C1 | Đếm token hiệu chỉnh | A.7 |
| C2 | Thang xử lý tràn | F.2 |
| C3 | Bộ dựng theo phần | F.1 |
| C4 | Thử nghiệm tiền tố ổn định | F.4 |
| E1 | Thử lại theo lớp lỗi, cả cục bộ | H.2 |
| E2 | Cầu dao + sức khỏe | H.3, H.4 |
| E3 | Bộ định tuyến + nhóm model | B.2, B.4 |
| §4.13 | Hàng đợi theo provider | H.5 |
| §4.11 | Span chuẩn, chỉ số model/công cụ, cấu hình một chỗ | H.6, H.7, A.6 |

## 11. Những gì cố ý không làm

- Không thêm bộ lập kế hoạch tự do hay đa tác tử: miền hiện tại có lợi khi giảm tự do của model.
- Không lưu điểm khôi phục từng bước cho lượt chat.
- Không cho model viết SQL hoặc mã được thực thi; không thêm `CodeAgent`.
- Không cho model tự sửa bộ nhớ.
- Không đổi định dạng lưu trữ PostgreSQL/Qdrant.
- Không gỡ v1, harness cục bộ cũ hay đường cũ trước khi người dùng xác nhận v3 ổn định trên máy chủ (08).
