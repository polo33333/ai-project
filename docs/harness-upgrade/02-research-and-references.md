# 02 — Nghiên cứu các kiến trúc Harness tham khảo

> Ngày tra cứu: 19/12/2026. Nguồn: mã nguồn trên GitHub (đọc trực tiếp file, không chỉ README), số sao và ngày cập nhật lấy qua GitHub API cùng ngày.
> Mỗi dự án có dòng **"Đã kiểm chứng qua"** liệt kê file đã đọc. Dự án nào chỉ đọc README được ghi rõ.

## 0. Tổng quan

| Dự án | Ngôn ngữ | Sao | Cập nhật gần nhất | Trạng thái | Bản chất |
|---|---|---|---|---|---|
| google-research/harness2 | Python | 30.166 | 02/11/2026 | Hoạt động, Apache-2.0 | **Khung tối ưu harness** (không phải bộ chạy tác tử) |
| langchain-ai/langgraph | Python (có bản JS) | 46.503 | 18/12/2026 | Hoạt động, MIT | Bộ chạy đồ thị trạng thái, điểm lưu, ngắt chờ người |
| openai/openai-agents-python | Python | 31.368 | 19/12/2026 | Hoạt động, MIT | Vòng tác tử gọn, chuyển giao, rào chắn, truy vết |
| pydantic/pydantic-ai | Python | 21.791 | 19/12/2026 | Hoạt động, MIT | Tác tử có kiểu, **hồ sơ năng lực model**, 3 chế độ đầu ra có cấu trúc |
| huggingface/smolagents | Python | 30.897 | 19/12/2026 | Hoạt động, Apache-2.0 | Tác tử tối giản, tác tử viết code, gọi công cụ từ văn bản |
| letta-ai/letta → letta-code | TS (mới) | 25.772 / 4.034 | 18/10 / 19/12/2026 | Bản V1 đã lưu trữ, mã mới ở `letta-code` | Tác tử có bộ nhớ, nén hội thoại |
| mastra-ai/mastra | TypeScript | 30.281 | 19/12/2026 | Hoạt động | Khung tác tử TS đầy đủ: bộ xử lý vào/ra, bộ nhớ, workflow |
| vercel/ai (AI SDK) | TypeScript | 28.642 | 18/12/2026 | Hoạt động | Lớp nhà cung cấp + đầu ra có cấu trúc + middleware |
| microsoft/autogen | Python | 62.006 | 12/11/2026 | **Đã lưu trữ, ngừng bảo trì** | Đa tác tử hội thoại → thay bằng Microsoft Agent Framework |
| Ollama / llama.cpp / vLLM | Go / C++ / Python | — | — | Hoạt động | Máy chủ suy luận cục bộ có **giải mã ràng buộc JSON schema** |

---

## 1. Google Research Harness² (`google-research/harness2`)

**Đã kiểm chứng qua:** `README.md`, `docs/BENCHMARKS.md`, `harness2/core/spec.py`, `core/tree.py`, `core/ledger.py`, `core/library.py`, `core/recursion.py` (danh sách hàm), `harness2/substrate/base.py`, cây thư mục đầy đủ (183 file). Bài báo: arXiv 2610.14224.

**Kiến trúc nổi bật.** Harness² coi *harness* là một **tệp cấu hình có thể sửa** quanh một model cố định, gồm 8 thành phần: system prompt, guardrails, memory, tool guidance, subagents, skills, scripts, plugins (cây `c1..c8`, kiểm hợp lệ bằng `SurfaceSpec`). Nó **không chạy tác tử** — việc chạy giao cho "substrate" bên ngoài (OpenCode hoặc Codex) qua giao diện `Substrate { surface, materialise, execute, read_trajectory, preflight }`. Phần lõi là hai tầng đệ quy:
- *Đệ quy cấp nhiệm vụ* — **Đề xuất → Thăm dò → Ghép (Propose–Probe–Compose)**: một "biên tập viên harness" đề xuất các sửa đổi (bất biến và theo miền), chạy thử các ứng viên trên cùng nhiệm vụ, rồi ghép harness tốt hơn từ *đối chiếu hành vi* giữa các lần chạy, **không cần đáp án đúng**.
- *Đệ quy cấp tối ưu* — một "thư viện kinh nghiệm" theo miền (`library.py`: `INDEX.md`, harness đã chọn, `EXPERIENCE.md` gồm *cue / lesson / evidence*) dẫn hướng các lần tối ưu sau.
- **Sổ cái ngân sách** (`ledger.py`): mỗi chế độ phải đúng `R = 4k` lần chạy và `P = 3k` phiên cải tiến, kiểm trùng nhãn để không có ứng viên "được đếm mà không tồn tại".
- Quy tắc đáng chú ý: lời nhắc cho bộ tối ưu **cấm chứa từ "benchmark/rubric/score"** để tránh tối ưu theo thước đo thay vì theo công việc (`spec.py`, `BenchPrompts.__post_init__`).

| | |
|---|---|
| **Ưu điểm** | Biến harness thành dữ liệu có phiên bản và dấu vân tay; quy trình cải tiến có bằng chứng; sổ cái ngân sách chặt; tách rời phương pháp / substrate / benchmark. Báo cáo cải thiện tới 11,5 điểm (WorkBuddy), 4,5 điểm (JobBench) với Gemini 3.5 Flash và GLM-5 *(số liệu của tác giả, chưa tự kiểm)*. |
| **Nhược điểm** | Chi phí cao (4k lần chạy + 3k phiên tối ưu cho mỗi nhiệm vụ); thiết kế cho tác vụ dài, mở (văn phòng, pháp lý, code), chạy trên Linux + Python + Vertex; không có lớp nhà cung cấp, không lo đầu ra có cấu trúc, không lo model cục bộ. |
| **Giải quyết tốt** | Tự cải thiện prompt/hướng dẫn công cụ/skill khi gặp nhiệm vụ mới; tích lũy bài học có bằng chứng. |
| **Chưa giải quyết** | Thời gian thực, độ trễ, chi phí theo lượt chat, an toàn dữ liệu, quyền truy cập. |
| **Đáng học** | (1) "Harness là dữ liệu": gói prompt + mô tả công cụ + ví dụ + quy tắc theo họ model, có phiên bản và vân tay. (2) Vòng **Đề xuất → Thăm dò → Ghép** chạy *ngoại tuyến* trên bộ đánh giá. (3) Thư viện bài học dạng *cue/lesson/evidence*. (4) Sổ cái ngân sách cho mỗi lần tối ưu. |
| **Có thể tích hợp** | Không tích hợp mã (Python, gắn với OpenCode/Codex). Tự triển khai ý tưởng ở dạng nhỏ: `scripts/harness_lab/` dùng bộ ca có đáp án sẵn của dự án (lợi thế: dự án **có** oracle SQL, nên dùng được đáp án đúng thay vì chỉ đối chiếu). |
| **Không nên dùng** | Tối ưu tự động ngay trên lưu lượng thật; để model tự sửa harness đang chạy production. |
| **Chi phí áp dụng** | Thấp nếu chỉ lấy ý tưởng (định dạng gói prompt + script thử nghiệm). Mỗi vòng tối ưu tốn lượt gọi model → phải tuân thủ kỷ luật chi phí đánh giá của dự án. |

## 2. LangGraph (`langchain-ai/langgraph`)

**Đã kiểm chứng qua:** `libs/langgraph/langgraph/types.py` (`Durability`, `RetryPolicy`, `CachePolicy`, `Interrupt`, `Send`, `Command`, `StateSnapshot`, `interrupt()`).

**Kiến trúc nổi bật.** Mô hình Pregel/BSP: đồ thị các nút đọc/ghi một trạng thái có kiểu (kênh + hàm gộp), chạy theo "siêu bước"; điểm lưu (checkpointer) sau mỗi bước với ba mức bền vững `sync | async | exit`; `interrupt()` dừng chờ người rồi `Command(resume=…)`; `Send` để phân nhánh song song kiểu map-reduce; `RetryPolicy` (khoảng chờ đầu, hệ số lùi, số lần, điều kiện thử) và `CachePolicy` **gắn theo từng nút**.

| | |
|---|---|
| **Ưu điểm** | Trạng thái tường minh có kiểu; tiếp tục chạy sau sự cố; người duyệt giữa chừng; thử lại/lưu đệm theo nút; quan sát tốt (LangSmith). |
| **Nhược điểm** | Trừu tượng nặng; điểm lưu mỗi bước tốn I/O; hệ sinh thái LangChain kéo nhiều phụ thuộc; bản JS đi sau bản Python. |
| **Giải quyết tốt** | Tác vụ dài, nhiều bước, cần dừng-chờ-tiếp tục, đa tác tử. |
| **Chưa tốt** | Lượt chat ngắn (p90 dự án ~13 s) không cần điểm lưu giữa bước; không có sẵn chiến lược cho model không gọi công cụ. |
| **Đáng học** | Trạng thái có kiểu + hàm gộp thay cho "túi đồ" sửa tự do; **chính sách thử lại theo bước**; phân biệt mức bền vững. |
| **Có thể tích hợp** | Không. Workflow dài của dự án đã có bộ chạy riêng bền vững trong `automation/`. |
| **Không nên dùng** | Điểm lưu từng bước cho lượt chat. |
| **Chi phí** | Cao (thêm runtime, đổi mô hình lập trình). |

## 3. OpenAI Agents SDK (`openai/openai-agents-python`)

**Đã kiểm chứng qua:** cây `src/agents/` (run loop, run_internal/*, models/*, memory/*), `models/interface.py`, `retry.py`, `guardrail.py`, `extensions/models/litellm_model.py` (tên/kích thước).

**Kiến trúc nổi bật.** Giao diện `Model { get_response, stream_response, get_retry_advice }` và `ModelProvider`; `MultiProvider` + mở rộng LiteLLM/any-llm cho nhà cung cấp khác. **Lời khuyên thử lại do adapter cung cấp** (`ModelRetryAdvice`: `suggested`, `retry_after`, `replay_safety`, `response_started`, lỗi chuẩn hóa `status_code / error_code / is_network_error / is_timeout`). Rào chắn đầu vào/đầu ra kiểu "dây ngắt" (`tripwire_triggered` dừng lượt chạy). Phiên (session) SQLite/nén hội thoại; hủy lượt chạy; truy vết theo span với bộ xử lý xuất.

| | |
|---|---|
| **Ưu điểm** | Vòng chạy gọn, dễ hiểu; chuẩn hóa lỗi và lời khuyên thử lại rất thực dụng (biết khi nào **không** được thử lại vì đã stream cho người dùng); rào chắn chạy song song với model; truy vết tích hợp. |
| **Nhược điểm** | Tối ưu cho API OpenAI (Responses); nhà cung cấp khác qua lớp phụ; không có chiến lược cho model không gọi công cụ; Python. |
| **Đáng học** | `get_retry_advice` + lỗi chuẩn hóa + `replay_safety`; rào chắn dạng dây ngắt; kiểu span (agent, generation, tool, guardrail, handoff). |
| **Có thể tích hợp** | Không (Python). Tự triển khai các khái niệm trên. |
| **Chi phí** | Thấp nếu chỉ học khái niệm. |

## 4. PydanticAI (`pydantic/pydantic-ai`)

**Đã kiểm chứng qua:** `pydantic_ai_slim/pydantic_ai/profiles/__init__.py` (toàn bộ trường `ModelProfile`), `output.py` (`StructuredOutputMode = 'tool' | 'native' | 'prompted'`, `ToolOutput`, `NativeOutput`, `PromptedOutput`), `models/fallback.py`, `usage.py` (`UsageLimits`).

**Kiến trúc nổi bật.**
- **`ModelProfile` — sổ năng lực model tách khỏi lớp nhà cung cấp**: `supports_tools`, `supports_json_schema_output`, `supports_json_object_output`, `default_structured_output_mode`, `prompted_output_template`, `json_schema_transformer` (biến đổi schema cho hợp từng nhà cung cấp), `supports_thinking`, `thinking_tags` (mặc định `<think>…</think>`), `supports_forced_tool_choice`, `context_window`, `supports_cache`, `tool_call_id_length`, `supports_system_prompts_before_user_turn`… Hồ sơ được gộp theo lớp (mặc định → họ model → nhà cung cấp → người dùng ghi đè).
- **Ba chế độ đầu ra có cấu trúc** chọn theo hồ sơ: *tool* (đầu ra là một công cụ), *native* (JSON schema gốc của nhà cung cấp), *prompted* (chèn schema vào prompt + kiểm lại).
- `FallbackModel` với chuỗi dự phòng, điều kiện dự phòng theo ngoại lệ hoặc theo phản hồi bị từ chối, hạn chót theo yêu cầu.
- `UsageLimits`: giới hạn số yêu cầu, số lần gọi công cụ, token vào/tổng, token vào mỗi yêu cầu (có thể đếm trước khi gửi).

| | |
|---|---|
| **Ưu điểm** | Thiết kế sổ năng lực tốt nhất trong các dự án đã đọc; đầu ra có cấu trúc thích ứng theo model; dự phòng có kiểm soát; kiểu dữ liệu chặt. |
| **Nhược điểm** | Python + Pydantic; hồ sơ là *khai báo tĩnh*, không tự đo năng lực thật của model cục bộ. |
| **Giải quyết tốt** | "Không giả định mọi model như nhau" — đúng mục tiêu số 1 của nhiệm vụ này. |
| **Đáng học (ưu tiên cao)** | Cấu trúc `ModelProfile`; ba chế độ đầu ra + mặc định theo hồ sơ; biến đổi JSON schema theo nhà cung cấp; thẻ suy nghĩ cấu hình được. |
| **Có thể tích hợp** | Không (Python). Chép *thiết kế dữ liệu* sang JS. |
| **Bổ sung của dự án** | Thêm tầng **năng lực đo được** (từ bộ đánh giá) lên trên năng lực khai báo — điều PydanticAI không có. |

## 5. smolagents (`huggingface/smolagents`)

**Đã kiểm chứng qua:** `src/smolagents/agents.py` (`MultiStepAgent`, `planning_interval`, `max_steps`, `provide_final_answer`, `ToolCallingAgent`), `models.py` (`get_tool_call_from_text`, `parse_json_if_needed`, `VLLMModel` dùng `StructuredOutputsParams`, MLX/Transformers không hỗ trợ đầu ra có cấu trúc).

**Kiến trúc nổi bật.** Vòng nhiều bước tối giản; bước lập kế hoạch định kỳ (`planning_interval`); khi hết số bước vẫn gọi model một lần để **tổng kết câu trả lời cuối** thay vì trả lỗi; `CodeAgent` để model viết code Python làm hành động (cần sandbox); với model không có gọi công cụ gốc, **trích lời gọi công cụ từ văn bản** theo khóa cấu hình (`tool_name_key`, `tool_arguments_key`); dùng đầu ra có cấu trúc của vLLM khi có.

| | |
|---|---|
| **Ưu điểm** | Đơn giản, chạy tốt với model mở; chấp nhận thực tế "model không gọi công cụ chuẩn". |
| **Nhược điểm** | Tác tử viết code = thực thi mã do model sinh → rủi ro bảo mật lớn; quản lý ngữ cảnh đơn giản. |
| **Đáng học** | Trích lời gọi công cụ từ văn bản có khóa cấu hình; tổng kết khi hết bước; lập kế hoạch định kỳ cho tác vụ dài. |
| **Không nên dùng** | `CodeAgent` — trái nguyên tắc cốt lõi của dự án "model không viết SQL/code được thực thi". |

## 6. Letta (MemGPT) → `letta-ai/letta-code`

**Đã kiểm chứng qua:** README `letta-ai/letta` (ghi rõ bản V1 đã chuyển sang nhánh `archive`, mã hiện hành ở `letta-code`), cây file `letta-code` (75 file về memory/compaction: `memory-git.ts`, `memory-sync.ts`, `memory-worker-session.ts`, `backend/local/compaction.ts`…).

**Kiến trúc nổi bật.** Tác tử có trạng thái lâu dài: bộ nhớ chia tầng (lõi luôn trong ngữ cảnh / lưu trữ tìm kiếm được), tác tử tự sửa bộ nhớ qua công cụ, nén hội thoại khi đầy, tác tử phụ xử lý bộ nhớ ngoài lượt (bản mới lưu bộ nhớ dạng cây file có git).

| | |
|---|---|
| **Ưu điểm** | Bộ nhớ dài hạn có cấu trúc; nén ngữ cảnh chủ động; xử lý bộ nhớ ngoài đường nóng. |
| **Nhược điểm** | Là cả một nền tảng (máy chủ, CLI); kiến trúc đổi lớn (V1 bị lưu trữ) → rủi ro phụ thuộc; **model tự sửa bộ nhớ** xung đột với quy trình duyệt bộ nhớ dài hạn hiện có. |
| **Đáng học** | Đặt tên và ranh giới tầng bộ nhớ; nén/tóm tắt khi ngữ cảnh gần đầy; xử lý bộ nhớ *ngoài* lượt trả lời. |
| **Không nên dùng** | Tích hợp nền tảng; cho model tự ghi bộ nhớ không qua duyệt. |

## 7. Mastra (`mastra-ai/mastra`)

**Đã kiểm chứng qua:** cây `packages/core/src` (nhóm thư mục và số file), danh sách bộ xử lý `processors/processors/*.ts`, `llm/model/server-side-fallback.ts`, kích thước file lõi.

**Kiến trúc nổi bật.** Khung TS đầy đủ dựa trên AI SDK: agent, workflow có tạm dừng/tiếp tục, bộ nhớ (lịch sử, bộ nhớ làm việc, nhớ ngữ nghĩa), **chuỗi bộ xử lý vào/ra** (`token-limiter`, `tool-call-filter`, `pii-detector`, `prompt-injection-detector`, `structured-output`, `model-selection`, `model-error-strategy`, `response-cache`, `token-cost-control`, `tool-search`, `unicode-normalizer`…), bộ định tuyến model và sổ nhà cung cấp sinh tự động.

| | |
|---|---|
| **Ưu điểm** | Cùng hệ JS/TS; mẫu "bộ xử lý" rõ ràng cho các mối quan tâm cắt ngang; nhiều tính năng sẵn. |
| **Nhược điểm** | **Rất lớn và nặng**: `agent/agent.ts` ~731 KB, `thread-stream-runtime.ts` ~550 KB, 837 file trong `agent/`, 485 trong `loop/`; có lớp lưu trữ, bộ nhớ, quan sát riêng trùng với PostgreSQL + quản trị dữ liệu của dự án; giấy phép không chuẩn SPDX ("NOASSERTION") → cần kiểm pháp lý. |
| **Đáng học** | Mẫu **chuỗi bộ xử lý** (processor pipeline) cho PII, chèn lệnh, giới hạn token, chọn model, lưu đệm phản hồi; "structured-output processor" dùng một model phụ để định dạng lại đầu ra của model yếu. |
| **Không nên dùng** | Tích hợp như khung chính: thay thế quá nhiều phần đang tốt, tăng phụ thuộc. |

## 8. Vercel AI SDK (`vercel/ai`)

**Đã kiểm chứng qua:** danh sách gói (`packages/*`, gồm `openai-compatible`, `google`, `anthropic`, `otel`, `policy-opa`…), `packages/ai/src/middleware/*` (`extract-json`, `extract-reasoning`, `simulate-streaming`, `add-tool-input-examples`, `default-settings`, `wrap-language-model`), `generate-object/inject-json-instruction.ts`, `repair-text.ts`, `output-strategy.ts`. Mã hiện dùng đặc tả `LanguageModelV4`.

**Kiến trúc nổi bật.** Đặc tả mô hình ngôn ngữ chung cho hàng chục nhà cung cấp; `generateObject` với chiến lược đầu ra và **hàm sửa văn bản** khi JSON hỏng; middleware bọc model: trích suy luận từ thẻ, trích JSON khỏi rào \`\`\`, giả lập stream cho model không stream, thêm ví dụ đầu vào công cụ.

| | |
|---|---|
| **Ưu điểm** | Cùng hệ JS; độ phủ nhà cung cấp lớn; middleware gọn, đúng mẫu; được bảo trì tích cực. |
| **Nhược điểm** | API thay đổi nhanh (đặc tả đã lên V4); Ollama chỉ có qua gói cộng đồng hoặc chế độ tương thích OpenAI (mất `keep_alive`, `num_ctx`, `think` của API gốc); dự án hiện là CommonJS với 9 phụ thuộc — thêm SDK lớn làm đổi phong cách. |
| **Đáng học** | Middleware bọc model; chèn chỉ dẫn JSON + sửa văn bản; giả lập stream. |
| **Có thể tích hợp** | Có thể *sau này* thay các adapter bằng AI SDK nếu giao diện nội bộ được thiết kế tương thích. **Không đề xuất trong lộ trình chính**; làm thử nghiệm nhỏ (spike) ở Phase 4 để quyết. |

## 9. Microsoft AutoGen (`microsoft/autogen`)

**Đã kiểm chứng qua:** README (biểu ngữ "Project archived and no longer maintained", khuyến nghị chuyển sang Microsoft Agent Framework) và trạng thái `archived: true` qua GitHub API. Không đọc sâu mã vì dự án đã ngừng.

**Kết luận:** **không dùng**. Ý tưởng đa tác tử hội thoại không phù hợp bài toán (hỏi đáp dữ liệu có quản trị, cần tất định). Microsoft Agent Framework (kế nhiệm) chỉ được ghi nhận, chưa đánh giá.

## 10. Máy chủ suy luận cục bộ — giải mã ràng buộc

**Đã kiểm chứng qua:** `ollama/docs/api.md` (`format` nhận `json` hoặc **một JSON schema**, `tools`, `think`, `num_ctx`, `/api/show` trả `capabilities`), `llama.cpp/tools/server/README.md` (`json_schema` và `grammar` cho lấy mẫu theo ngữ pháp, `--jinja` cho gọi công cụ với hầu hết model, `n_ctx`, `/props`), `smolagents/models.py` (vLLM nhận `StructuredOutputsParams(json=schema)`).

| Máy chủ | Ràng buộc đầu ra | Gọi công cụ | Dò năng lực / ngữ cảnh |
|---|---|---|---|
| Ollama (API gốc) | `format: <JSON schema>` | `tools` (tùy model) | `/api/show` → `capabilities` (tools, vision, thinking…), tham số model |
| llama.cpp server | `json_schema`, `grammar` (GBNF) | qua mẫu Jinja (`--jinja`) | `/props` (n_ctx, model) |
| vLLM | JSON schema qua structured outputs | trình phân tích lời gọi công cụ theo model | `/v1/models` |
| LM Studio | tương thích OpenAI, hỗ trợ `response_format` JSON schema *(theo tài liệu nhà cung cấp — **chưa kiểm trong phiên này**, cần xác minh khi tích hợp)* | tùy model | `/v1/models` |

**Ý nghĩa với dự án:** cả bốn máy chủ cục bộ phổ biến đều **ràng buộc được đầu ra theo JSON schema ở mức giải mã**. Vì pipeline v2 chỉ cần model trả một hợp đồng JSON, model cục bộ nhỏ có thể đạt độ ổn định cấu trúc gần 100% nếu harness gửi schema đúng cách — điều hiện nay chỉ làm cho Ollama và chỉ cho `plan_query` (01 §4.4).

## 11. Ghi nhận khác (chưa đánh giá sâu)

| Dự án | Ghi nhận | Mức đánh giá |
|---|---|---|
| BoundaryML/BAML (9.702 sao, Rust) | Ngôn ngữ định nghĩa hàm LLM có kiểu, phân tích đầu ra "nới lỏng theo schema" cho model không có JSON mode | Chỉ siêu dữ liệu |
| LiteLLM | Proxy chuẩn hóa >100 nhà cung cấp, dự phòng, giới hạn tần suất | Kiến thức chung; Python sidecar → thêm một tầng mạng |
| Microsoft Agent Framework | Kế nhiệm AutoGen | Chỉ ghi nhận |
| OpenTelemetry GenAI semantic conventions | Quy ước tên thuộc tính span cho lời gọi model/công cụ | Kiến thức chung, dùng làm chuẩn đặt tên vết |

## 12. Kết luận nghiên cứu

1. **Không có framework nào giải đúng bài toán của dự án tốt hơn lõi v2 hiện có.** Các framework tối ưu cho tác tử tổng quát nhiều bước; dự án là hỏi đáp dữ liệu có quản trị, nơi *giảm quyền tự do của model* (hợp đồng + biên dịch tất định) cho kết quả tốt hơn *tăng quyền tự do* (vòng công cụ). Số đo 01 §1.2 xác nhận điều này.
2. **Thứ dự án thiếu là lớp nền**, và các framework có lời giải tốt cho từng phần: sổ năng lực + 3 chế độ đầu ra (PydanticAI), lời khuyên thử lại + rào chắn + truy vết (OpenAI Agents SDK), chính sách thử lại theo bước + trạng thái có kiểu (LangGraph), chuỗi bộ xử lý (Mastra), middleware + sửa JSON (AI SDK), trích công cụ từ văn bản (smolagents), tầng bộ nhớ + nén (Letta), harness là dữ liệu + vòng cải tiến có bằng chứng (Harness²).
3. **Học thiết kế, tự triển khai gọn bằng JS** là phương án có tỉ lệ lợi ích/chi phí cao nhất; không phụ thuộc framework lớn nào (chi tiết ở 03 và 04).
