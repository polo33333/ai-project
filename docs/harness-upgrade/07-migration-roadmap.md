# 07 — Lộ trình nâng cấp 8 phase

> Phương pháp: **thay dần (strangler)** sau cờ. Harness hiện tại (v1/v2) chạy bình thường suốt quá trình; harness mới bật theo cờ, chạy bóng, rồi mới thành mặc định. Không gỡ thành phần cũ trước khi người dùng xác nhận ổn định trên máy chủ.
> Thời lượng là **ước lượng kỹ thuật** cho một người làm toàn thời gian có AI hỗ trợ, chưa phải cam kết.

## Tổng quan

```mermaid
flowchart LR
  P1["P1 Số nền + hạ tầng đo<br/>~2 tuần"] --> P2["P2 Thiết kế chi tiết<br/>~1 tuần"]
  P2 --> P3["P3 Lõi llm/ + runtime<br/>~3 tuần"]
  P3 --> P4["P4 Adapter + model cục bộ<br/>~2 tuần"]
  P4 --> P5["P5 Kế hoạch, công cụ, ngữ cảnh<br/>~3 tuần"]
  P4 --> P6["P6 Độ tin cậy, bảo mật, quan sát<br/>~2 tuần"]
  P5 --> P7["P7 Benchmark + bật mặc định<br/>~2 tuần"]
  P6 --> P7
  P7 --> P8["P8 Gỡ thành phần cũ<br/>~2 tuần, sau khi người dùng xác nhận"]
```

P6 chạy song song với P5 vì chạm file khác nhau. Đường dài nhất P1 → P2 → P3 → P4 → P5 → P7 ≈ 13 tuần; cộng P8 ≈ 15 tuần. Trong đó ~4 tuần là đo và chứng minh (P1, P7).

**Cờ dùng trong lộ trình**

| Cờ | Giá trị | Mặc định | Ý nghĩa |
|---|---|---|---|
| `HARNESS_PIPELINE` | `v1` / `v2` | như hiện nay | Giữ nguyên |
| `HARNESS_RUNTIME` | `legacy` / `v3` | `legacy` | Bộ chạy mới (04 §C) |
| `LLM_CLIENT` | `legacy` / `v3` | `legacy` → `v3` ở P4 | Đường gọi model qua `llm/` (dùng cho cả harness cũ qua lớp tương thích) |
| `ROUTER_MODE` | `off` / `shadow` / `active` | `off` → `shadow` ở P4 | Bộ định tuyến (04 §B) |
| `STRUCTURED_OUTPUT_V3` | `0` / `1` | `0` → `1` ở P5 sau B6 | Chiến lược đầu ra dùng chung |
| `CONTRACT_SCHEMA` | `static` / `dynamic` / `staged` | `static` | Schema hợp đồng (04 §D.2, D.3) |
| `TOKEN_CALIBRATION` | `off` / `log` / `on` | `log` ở P3 | Đếm token hiệu chỉnh |
| `ADMISSION_MODE` | `global` / `per_provider` | `global` → `per_provider` ở P6 sau B10 | Hàng đợi |

---

## Phase 1 — Audit và số nền

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Có số nền đo được, tái lập được cho cả 11 nhóm benchmark; có hạ tầng đo trước khi đổi bất kỳ hành vi nào |
| **Module** | Hạ tầng benchmark; vết (chỉ thêm trường) |
| **File** | MỚI: `scripts/bench/{run.js, cassette.js, oracle_model.js, fault_proxy.js, mock_provider.js, resources.js, report.js}`, `tests/fixtures/bench/*`. SỬA nhỏ: `services/request_time.js` + `steps/prepare.js` (nhận `now` từ ngữ cảnh khi chạy đánh giá), `governance/sql*` hoặc chỗ thực thi SQL (ghi `durationMs`), `agent/tools/base_tool.js` (ghi `durationMs` công cụ), `package.json` (script `bench`) |
| **Phụ thuộc** | Không |
| **Rủi ro** | Ghim ngày lọt sang production → cờ chỉ có hiệu lực khi `NODE_ENV=test` hoặc tiến trình đánh giá đặt cờ riêng; kiểm thử chứng minh |
| **Hoàn thành khi** | `npm run bench -- --mode oracle|replay|fault|mock` chạy đủ nhóm B1–B11 có thể chạy miễn phí; số nền live tập 40 ca đã chạy **sau khi người dùng duyệt**; báo cáo lưu `output/bench/` |
| **Test** | Kiểm thử đơn vị cho băng ghi (khóa ổn định), proxy (từng kịch bản F1–F9), oracle (trả đúng hợp đồng theo ca), ghim ngày (không có hiệu lực ngoài chế độ đánh giá) |
| **Nghiệm thu** | Hai lần chạy `oracle` liên tiếp cho kết quả giống hệt; báo cáo số nền có đủ chỉ số §4 của 06; `npm test` không thêm lỗi |

## Phase 2 — Thiết kế chi tiết

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Chốt giao diện (JSDoc) cho `llm/`, `RunContext`/`RunState`/`Step`, `ToolSpec`, `Section`, `Validator`, `ModelProfile`; chốt bảng mục đích (purpose) và bảng lớp lỗi |
| **Module** | Tài liệu + file kiểu |
| **File** | MỚI: `src/backend/llm/types.js`, `src/backend/agent/runtime/types.js` (chỉ kiểu + hàm tạo), `docs/harness-upgrade/adr/*.md` (quyết định kiến trúc ngắn) |
| **Phụ thuộc** | P1 (số nền để chốt ngưỡng) |
| **Rủi ro** | Thiết kế quá rộng → chỉ đưa vào giao diện thứ có người dùng ngay trong P3–P5 |
| **Hoàn thành khi** | Kiểu được duyệt; danh sách ~16 mục đích gọi model hiện có ánh xạ sang bảng purpose; danh sách 8 nơi gọi model trực tiếp có kế hoạch chuyển |
| **Test** | Kiểm thử hình dạng (shape) cho hàm tạo phần tin nhắn, chuyển tin nhắn cũ ↔ mới (không mất `rawParts`, `responseItems`, `thoughtSignature`) |
| **Nghiệm thu** | Người dùng duyệt ADR; chuyển đổi tin nhắn hai chiều không mất dữ liệu trên toàn bộ lịch sử thử nghiệm |

## Phase 3 — Lõi `llm/` và bộ chạy (song song cờ)

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Có một cửa gọi model với chuỗi trung gian bắt buộc; có bộ chạy mới chạy được chiến lược `contract` tương đương v2; harness cũ chưa đổi hành vi |
| **Module** | A (giao diện, lỗi, trung gian, đếm token chế độ ghi), C (runtime), D.4 (sổ bộ kiểm — bọc logic cũ, không đổi thứ tự) |
| **File** | MỚI: `llm/{index,messages,errors,config,tokens}.js`, `llm/middleware/*`, `llm/reliability/timeouts.js`, `agent/runtime/*`, `agent/validators/*`. SỬA: `assistant/adapters/index.js` → lớp tương thích gọi `llm` khi `LLM_CLIENT=v3`; `steps/dispatch.js` dùng `llm` qua lớp tương thích |
| **Phụ thuộc** | P2 |
| **Rủi ro** | Thứ tự trung gian sai làm lọt PII/hạn mức → kiểm thử thứ tự bắt buộc; hồi quy v2 khi tách bộ kiểm → chạy oracle + replay B2/B5/B6 sau mỗi lần tách |
| **Hoàn thành khi** | `LLM_CLIENT=v3` chạy toàn bộ `npm test` + oracle/replay không kém; `HARNESS_RUNTIME=v3` chạy chiến lược `contract` trên oracle cho kết quả giống v2 từng ca |
| **Test** | Đơn vị: từng trung gian, phân loại lỗi theo từng adapter (bảng H.1), `RunState.apply` từ chối khóa lạ, executor (thời gian chờ bước, hủy, ngân sách bước). Tích hợp: oracle B2/B5/B6, replay B1, `eval:sql`, `eval:injection`. Quét mã: không file nào ngoài `llm/` `require` adapter |
| **Nghiệm thu** | Cửa kiểm P3 (06 §7) |

## Phase 4 — Adapter và model cục bộ

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Adapter theo giao thức đầy đủ; sổ năng lực gộp theo lớp + dò tự động; `deployment` tách khỏi giao thức; 8 nơi gọi model trực tiếp chuyển sang `llm`; bộ định tuyến chạy bóng |
| **Module** | A.2, A.3, A.4, A.6, B (chế độ bóng) |
| **File** | MỚI: `llm/adapters/{openai_chat,openai_responses,gemini,anthropic,ollama,sse}.js`, `llm/profiles/*`, `llm/router/*`. SỬA: `services/ai_provider_manager.js` (trường `deployment`, `protocol`, `profileOverrides`, `modelGroup`, `concurrency`; đọc bản ghi cũ), `services/text2sql_agent.js`, `assistant/web_chat.js`, `automation/authoring_assist.js`, `automation/workflow_interpreter.js`, `integrations/action_planner.js`, `services/attachment_processing.js`, `services/page_chat_history_service.js`, `services/sheets/sheet_agent.js` (qua `callModel`) |
| **Phụ thuộc** | P3 |
| **Rủi ro** | Adapter mới khác hành vi tinh tế (Gemini `thoughtSignature`, Responses `responseItems`) → replay + live tập nhỏ trên Gemini Payment; bản ghi provider cũ đọc sai → kiểm thử chuyển đổi trên bản sao dữ liệu, không sửa dữ liệu thật |
| **Hoàn thành khi** | Mọi lời gọi model đi qua `llm`; hồ sơ hiển thị nguồn từng trường trong trang quản trị; LM Studio/vLLM trên `localhost` nhận `deployment: local`; `ROUTER_MODE=shadow` ghi quyết định |
| **Test** | Đơn vị: build/parse/parseChunk/classifyError từng adapter với mẫu phản hồi ghi sẵn; dò năng lực với máy chủ giả (`/api/show`, `/props`, `/v1/models`); biến đổi schema theo dialect. Tích hợp: B9 F1–F9; replay B1/B6; live B6 15 ca (duyệt trước) |
| **Nghiệm thu** | Cửa kiểm P4; `grep` không còn `fetch(` tới provider ngoài `llm/` |

## Phase 5 — Lập kế hoạch, công cụ, ngữ cảnh

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Đầu ra có cấu trúc dùng chung cho mọi bước; ba chế độ gọi công cụ; một sổ công cụ; bộ dựng ngữ cảnh theo phần + thang xử lý tràn; dự phòng 3 nhánh; thực thi phần độc lập song song; schema hợp đồng động/2 giai đoạn (sau cờ) |
| **Module** | A.5, A.7 (bật), C.3, C.4, D.2, D.3, D.5–D.8, E, F, G (cải tiến) |
| **File** | MỚI: `llm/strategies/*`, `agent/tools/{registry,tool_spec,executor}.js`, `agent/tools/modes/*`, `agent/context/*`, `agent/runtime/strategies/{tool_loop,stepwise,chat,document}.js`, `harness_profiles/default/*`. SỬA: `agent/pipeline/contract_pipeline.js` (tách `run()` thành bước; RULES chuyển sang gói prompt; song song phần độc lập), `steps/schema_review.js`, `steps/memory_resolution.js`, `steps/outputs.js`, `steps/workflow_assessment.js` (dùng chiến lược đầu ra), `assistant/tool_registry.js` (thành lớp chuyển tiếp), `agent/tools/builtins/*` |
| **Phụ thuộc** | P4 |
| **Rủi ro** | Đây là phase đụng lõi v2 nhiều nhất → mỗi thay đổi một cờ riêng, mỗi cờ có cửa kiểm riêng; gói prompt `default` phải tái tạo đúng prompt hiện tại (so sánh băm) trước khi được sửa |
| **Hoàn thành khi** | Mọi bước có cấu trúc dùng `structured_output`; `CONTEXT_BUDGET_EXCEEDED` âm thầm không còn; model không gọi công cụ gốc qua `openai_chat` thấy schema; dự phòng ghi `fallbackReason` |
| **Test** | Đơn vị: trích/sửa JSON (bộ ca chuỗi hỏng), ba chế độ công cụ, thang xử lý tràn (từng nấc), tóm tắt tất định, sổ công cụ lọc theo quyền/tầng. Tích hợp: oracle B2/B5/B6/B8; live B2/B5/B6 (duyệt trước); B4 nếu người dùng cho chạy |
| **Nghiệm thu** | Cửa kiểm P5 |

## Phase 6 — Độ tin cậy, bảo mật, quan sát

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Thử lại theo lớp lỗi; cầu dao; sức khỏe provider; hàng đợi theo provider; span chuẩn; chỉ số model/công cụ trong báo cáo; cấu hình một chỗ |
| **Module** | H, §9 (bảo mật), A.6 |
| **File** | MỚI: `llm/reliability/{retry,circuit_breaker,health,admission}.js`, `observability/{spans,metrics}.js`, `observability/exporters/otlp.js` (tùy chọn, tải lười), route chỉ đọc `GET /api/admin/ai/health`. SỬA: `governance/admission.js` (phần model chuyển sang `llm/reliability/admission.js`; giữ hàng đợi SQL), `training/pipeline_metrics.js`, `scripts/report_pipeline_metrics.js`, tài liệu vận hành (liệt kê 6 biến `LOCAL_MODEL_*` lỗi thời trong `.env` để người dùng tự xóa; không tự sửa `.env`) |
| **Phụ thuộc** | P4 (một phần chạy song song P5) |
| **Rủi ro** | Cầu dao mở nhầm chặn provider tốt → ngưỡng tối thiểu 5 lời gọi, nửa mở thăm dò, chỉ số theo dõi số lần mở; đổi định dạng vết làm vỡ báo cáo → giữ trường cũ, thêm trường mới |
| **Hoàn thành khi** | B9 F9 đúng kỳ vọng; B10 không kém; báo cáo có bảng theo model, theo công cụ, chi phí harness, sai số token |
| **Test** | Đơn vị: chính sách thử lại (lùi dần, `Retry-After`, không thử lại khi đã stream), máy trạng thái cầu dao, hàng đợi theo provider + trần toàn cục. Tích hợp: B9, B10 |
| **Nghiệm thu** | Cửa kiểm P6 |

## Phase 7 — Benchmark, hồi quy, tối ưu, bật mặc định

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Chứng minh "không kém hơn" trên mọi nhóm và đo cải thiện thật; quyết định các giả thuyết CĐ1–CĐ7; bật `HARNESS_RUNTIME=v3` mặc định nếu đạt |
| **Module** | Toàn bộ; vòng cải tiến gói prompt ngoại tuyến (`scripts/harness_lab/`, 05 §6) |
| **File** | `output/bench/*` (kết quả), `docs/harness-upgrade/10-benchmark-results.md` (MỚI — chỉ số đo thật), `.env.example` (mặc định mới) |
| **Phụ thuộc** | P5, P6 |
| **Rủi ro** | Kết quả live dao động do model → chạy lại ca lệch 1 lần, báo cáo theo cặp; tối ưu quá khớp bộ ca → bộ ca giữ lại không dùng khi tối ưu |
| **Hoàn thành khi** | Báo cáo 06 §9 đủ 11 nhóm (B4 nếu người dùng cho chạy); mỗi CĐ có kết luận và quyết định cờ |
| **Test** | Toàn bộ 06; `npm test`; `eval:*` hiện có |
| **Nghiệm thu** | Quy tắc "không kém hơn" (06 §5); người dùng duyệt báo cáo trước khi bật mặc định |

## Phase 8 — Chuyển đổi và gỡ thành phần cũ

| Mục | Nội dung |
|---|---|
| **Mục tiêu** | Gỡ mã trùng lặp sau khi v3 ổn định; giảm biến môi trường; tài liệu vận hành |
| **Module** | Gỡ: `assistant/adapters/*` cũ, `adapterKind`, `provider_classifier.isLocalProvider`, `steps/common.js` + túi trạng thái, `assistant/tool_registry.js` (lớp chuyển tiếp), `context_budget.estimateTokens`, `recoverable()`, phần model của `governance/admission.js`, HTTP riêng trong `text2sql_agent.js`, harness cục bộ cũ (`local_*` nếu đã thay hết) |
| **File** | Các file trên + kiểm thử tương ứng; `docs/` vận hành |
| **Phụ thuộc** | P7 + **người dùng xác nhận v3 ổn định trên máy chủ** |
| **Rủi ro** | Gỡ nhầm đường còn dùng → trước khi gỡ: tìm mọi `require`, chạy toàn bộ kiểm thử, giữ bản sao lưu; gỡ theo từng PR nhỏ |
| **Hoàn thành khi** | Không còn đường gọi model nào ngoài `llm/`; một sổ công cụ; số biến môi trường giảm (đếm lại so với 144) |
| **Test** | `npm test`, toàn bộ `eval:*`, replay B1–B11 |
| **Nghiệm thu** | 30 ngày `report:pipeline` sau khi bật mặc định không kém số nền; người dùng duyệt từng PR gỡ |

---

## Thứ tự ưu tiên nếu phải cắt phạm vi

1. **Bắt buộc:** P1 (đo), `llm/` một cửa + lỗi chuẩn + ràng buộc schema mọi máy chủ + dò năng lực (P3–P4 phần lõi), dự phòng 3 nhánh, thang xử lý tràn.
2. **Nên có:** hàng đợi theo provider, cầu dao, một sổ công cụ, bộ dựng ngữ cảnh theo phần, song song phần độc lập.
3. **Có thì tốt:** bộ định tuyến chế độ `active`, hợp đồng 2 giai đoạn, gói prompt theo họ, OTLP, vòng cải tiến gói prompt.
