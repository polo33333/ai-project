# 10 — Tài liệu vận hành (Phase 6, cập nhật Phase 8)

Ngày 20/12/2026, cập nhật 21/12/2026 sau Phase 8. Tài liệu này dành cho người vận hành máy chủ. Nó gồm:
- các cờ bật tính năng mới của Phase 3–6;
- số biến môi trường đếm lại;
- các biến trong `.env` không còn được đọc;
- cách đọc trang sức khỏe model.

Từ 20/12/2026 các cờ đã duyệt ở mục 7.4/7.9 được bật mặc định. **Từ 21/12/2026 (Phase 8) các cờ đó đã bị gỡ khỏi mã:** phần chúng bật nay luôn chạy, không tắt riêng được nữa (§2, §6). Số đo dẫn trong tài liệu lấy từ bộ đo trong `output/bench/` ngày 19–20/12. Phần lớn là đo trên model giả, chỗ nào như vậy đều ghi rõ.

## 1. Phase 6 thêm gì

| Phần | File | Cờ (mặc định) | Việc làm |
|---|---|---|---|
| Thử lại | `llm/reliability/retry.js` | luôn bật (cờ `RETRY_POLICY` đã gỡ) | Thử lại theo loại lỗi. Model cloud được tối đa 3 lần (lần đầu + 2), chờ 0,5 s rồi 1 s, 2 s (±20%, tối đa 4 s), và tôn trọng `Retry-After` nếu còn kịp giờ. Model cục bộ được 2 lần, chỉ khi lỗi mạng hoặc hết giờ. Không bao giờ thử lại khi chữ đã hiện cho người dùng, hoặc khi lỗi quyền truy cập, yêu cầu sai, bị lọc nội dung, hết hạn mức. |
| Cầu dao | `llm/reliability/circuit_breaker.js`, `llm/middleware/breaker.js` | luôn bật (cờ `CIRCUIT_BREAKER` đã gỡ) | Luôn đếm lỗi của từng model. Một model lỗi liên tục (3 lần liền, hoặc ≥ 50% của ≥ 5 lần gọi trong 60 s) bị tạm dừng 30 s (model cục bộ 15 s). Trong thời gian đó yêu cầu chuyển ngay sang model khác thay vì chờ hết giờ. Sau 30 s cho 1 lần gọi thử: thành công thì mở lại, thất bại thì dừng tiếp. |
| Sức khỏe | `llm/reliability/health.js`, `GET /api/admin/ai/health` | luôn có (chỉ quản trị viên đọc) | 15 phút gần nhất cho từng model: số lần gọi, lỗi theo loại, độ trễ, thử lại, chuyển model, trạng thái cầu dao. Xem §5. |
| Hàng đợi theo model | `llm/reliability/admission.js` | luôn theo model (cờ `ADMISSION_MODE` đã gỡ) | Mỗi model có hàng riêng, nên model cục bộ chậm không giữ chỗ của model cloud. Số chỗ: trường `concurrency` của provider, nếu trống thì 1 cho model cục bộ và 8 cho cloud. Tổng mọi model ≤ 16 (`GOVERNED_MODEL_GLOBAL_CONCURRENCY`). Hàng chung cũ `GOVERNED_MODEL_CONCURRENCY` đã gỡ ở Phase 8. |
| Model dự phòng | `llm/router/chain.js` | nhóm model luôn bật (cờ `MODEL_GROUP_FALLBACK` đã gỡ); `ROUTER_MODE=active` | Xem §3. |
| Span | `observability/spans.js` | không cần cờ | Dựng span từ vết sẵn có (`trace.steps`) theo quy ước OpenTelemetry GenAI. Không lưu thêm gì, không đổi trường cũ. |
| Chỉ số | `training/pipeline_metrics.js`, `npm run report:pipeline` | không cần cờ | Thêm các bảng: theo model, theo công cụ, theo mục đích gọi; thời gian riêng của harness; sai số ước lượng token; tỉ lệ trúng đệm hợp đồng. |
| Xuất OTLP | `observability/exporters/otlp.js` | `OTEL_EXPORTER` (tắt) | Xem §4. Không cài gói nào mới. |

## 2. Bảng cờ (sau Phase 8)

**Phase 8 (21/12/2026) gỡ các cờ của Phase 3–7.** Các cờ này đã bật mặc định từ 20/12 (người dùng duyệt báo cáo `11-benchmark-results.md`); nay phần chúng bật luôn chạy và nhánh cũ đã bị xóa khỏi mã. File `agent/harness/flag_defaults.js` và biến `HARNESS_DEFAULTS` cũng đã gỡ.

Cờ đã gỡ (dòng còn sót trong `.env` không còn tác dụng): `HARNESS_RUNTIME`, `LLM_CLIENT`, `LLM_ADAPTERS`, `STRUCTURED_OUTPUT_V3`, `TOOL_EXECUTOR_V3`, `TOOL_MODES_V3`, `CONTEXT_OVERFLOW_V3`, `V2_PARALLEL_SQL`, `V2_FALLBACK_POLICY`, `CONTRACT_RANKING_CHECK`, `CONTRACT_KEEP_ROOT`, `CONTRACT_REPAIR_ECHO`, `CONTRACT_RULES_TRIM`, `RETRY_POLICY`, `CIRCUIT_BREAKER`, `ADMISSION_MODE`, `MODEL_GROUP_FALLBACK`, `HARNESS_DEFAULTS`; cùng `AI_PROVIDER_RETRY_WAIT_MS` (thử lại cũ) và `GOVERNED_MODEL_CONCURRENCY` (hàng đợi chung cũ).

Những gì nay luôn chạy:
- Mọi lời gọi model đi qua cổng `llm/` (chuỗi trung gian, giới hạn thời gian, cầu dao), qua bộ chuyển giao thức `llm/adapters`. `assistant/adapters/index.js` chỉ còn là cửa vào cổng; `text2sql_agent` cũng gọi qua cổng (`llm.dispatch('text_to_sql')`).
- Các bước harness chạy trên bộ thực thi `agent/runtime` (`strategies/contract.js`).
- Đầu ra có cấu trúc (native → json → prompt), chế độ gọi công cụ cho model cloud không có công cụ gốc, bộ chạy công cụ mới, thang xử lý tràn ngữ cảnh (lỗi `CONTEXT_TOO_LARGE` thay cho `CONTEXT_BUDGET_EXCEEDED`), SQL song song, chính sách dự phòng 3 nhánh, kiểm xếp hạng, giữ bảng gốc, đưa lại hợp đồng lỗi khi sửa, bớt quy tắc hợp đồng.
- Thử lại theo loại lỗi, cầu dao, hàng đợi theo model, chuyển model trong nhóm.

Model cục bộ vẫn giữ đường riêng (`local_*`, biến `LOCAL_MODEL_*`), chưa gỡ (mục 8.6).

Cờ còn lại:

| Cờ | Giá trị | Mặc định | Ý nghĩa |
|---|---|---|---|
| `HARNESS_PIPELINE` | `v1` / `v2` | `v1` khi không đặt (`.env` đặt `v2`) | Đường hợp đồng trước, vòng tác tử làm dự phòng. Giữ nguyên nghĩa. |
| `ROUTER_MODE` | `off` / `shadow` / `active` | **`shadow`** | `shadow` chỉ ghi model mà bộ định tuyến sẽ chọn. `active` dùng bộ định tuyến để dựng chuỗi model dự phòng (§3). |
| `TOKEN_CALIBRATION` | `off` / `log` / `on` | `log` | `on`: ước lượng token được hiệu chỉnh theo số thật của từng model (đang chờ người dùng quyết định, mục 5.13). |
| `CONTRACT_SCHEMA` | `dynamic` / `staged` | cố định (`static`) | **Không bật cho model cloud** (quyết định 20/12: +364 token mỗi câu, chưa thấy lợi ích). Schema hợp đồng theo catalog; `staged` cho model yếu (`CONTRACT_STAGED_TIERS`, `CONTRACT_SCHEMA_MAX_ENUM`=200). |
| `V2_CONTRACT_CACHE`, `V2_CONTRACT_CACHE_SCOPE` | `off` | bật | Tắt đệm hợp đồng; bỏ phạm vi quyền khỏi khóa đệm. |
| `OTEL_EXPORTER` | `otlp` | tắt | §4. |
| `AI_TTFT_TIMEOUT_MS`, `AI_STREAM_IDLE_TIMEOUT_MS` | số ms | tắt | Giới hạn thời gian tới chữ đầu tiên và khoảng im lặng giữa luồng. Nên đặt: B9 F4 (model treo) hiện chờ hết 30 s rồi mới thử lại. |

`ROUTER_MODE` và `TOKEN_CALIBRATION` được kiểm giá trị trong `llm/config.js`. Nếu đặt sai, lời gọi qua cổng `llm/` và trang sức khỏe báo lỗi `LLM_CONFIG_INVALID`, thay vì lặng lẽ bỏ qua.

## 3. Model dự phòng

Khung chat khóa vào model người dùng chọn (`lockProvider`). Trước Phase 6, nếu model đó lỗi thì câu hỏi thất bại sau 1 lần thử lại.

- **Nhóm model (luôn bật từ Phase 8):** model bị khóa có thể chuyển sang các model **cùng nhóm** (trường "Nhóm model" / `modelGroup` của provider), theo thứ tự ưu tiên. Model cục bộ chỉ chuyển sang model cục bộ, trừ khi `LOCAL_MODEL_ALLOW_CLOUD_FALLBACK=true`. Provider không có nhóm thì không đổi gì.
- **`ROUTER_MODE=active`:** chuỗi dự phòng do bộ định tuyến dựng, theo các luật cứng của `llm/router/policies.js`:
  - nguồn dữ liệu chỉ cho AI cục bộ thì không bao giờ tới model cloud;
  - model bị khóa chỉ chuyển trong nhóm của nó;
  - model cục bộ ở lại cục bộ;
  - model chưa cấu hình thì bị loại;
  - model thiếu khả năng thì bị loại.
  Model được chọn luôn đứng đầu; các model còn lại xếp theo điểm.
- Chỉ chuyển model khi lỗi thuộc loại "chuyển được": quá tải, mạng, hết giờ, giới hạn tốc độ (sau khi hết lượt thử lại), cầu dao đang dừng. **Không** chuyển khi chữ đã hiện cho người dùng, hoặc khi lỗi quyền truy cập, yêu cầu sai, bị lọc nội dung.
- Mỗi lượt có chuỗi dự phòng thì vết ghi bước `ROUTE_CHAIN` (chế độ, chuỗi model, model bị loại và lý do).

Đo B9, có nhóm 2 model giả (`--fallback-group`, model giả, không tốn tiền), số ca đạt ngay lần hỏi đầu:

| Chế độ | F1–F9 đạt ngay lần đầu |
|---|---|
| Trước Phase 7 (đường cũ, đã gỡ) | 4/9 (F1, F6, F7, F8) |
| Thử lại, cầu dao, hàng đợi theo model, nhóm model (nay luôn bật) + `ROUTER_MODE=active`, không có model dự phòng | 6/9 (thêm F4 sau ~31 s, F5 sau ~1 s) |
| Như trên, có model dự phòng cùng nhóm | 9/9 |

Riêng F2 (3 lần 503) và F9 (provider sập 20 s): mặc định cả hai lỗi ở lần đầu, và F9 chỉ hồi phục sau ~21 s. Khi bật nhóm dự phòng, cả hai đạt ngay: F2 sau 1,9 s, F9 sau 1,9 s.

**Lưu ý chi phí:** khi chuyển sang model khác, câu hỏi được tính tiền theo giá của model đó.

## 4. Xuất span ra OpenTelemetry (tùy chọn)

```
OTEL_EXPORTER=otlp
OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20xxx   (tùy chọn)
OTEL_SERVICE_NAME=ai-project                            (tùy chọn)
```

- Mỗi câu hỏi gửi 1 lần tới `<endpoint>/v1/traces` theo định dạng OTLP/HTTP JSON.
- Mã gửi tự viết bằng `fetch`, không cài gói `@opentelemetry/*`.
- Khi tắt, file xuất không được nạp.
- Span chỉ chứa: mã model, mục đích gọi, số token, thời gian, loại lỗi, tên công cụ, số dòng. **Không** chứa nội dung tin nhắn, câu SQL hay dữ liệu dòng.
- Collector không trả lời thì bỏ qua sau 2 s và chỉ ghi log 1 lần; câu hỏi không bị chậm hay lỗi theo.
- Bật cờ này là gửi số liệu ra một máy khác, nên chỉ trỏ tới collector của chính tổ chức.

Các loại span: `chat.request` (gốc), `harness.step`, `gen_ai.generate`, `route.decision`, `route.shadow`, `tool.execute`, `sql.execute`. Thuộc tính theo bảng 04 §H.6.

## 5. Cách đọc trang sức khỏe

`GET /api/admin/ai/health` (chỉ quản trị viên; tài khoản khác nhận 403). Trả về JSON:

```json
{ "windowMinutes": 15, "generatedAt": "...",
  "settings": { "routerMode": "shadow", "admission": { "...": "hàng đợi theo model: đang chạy / đang chờ" },
      "harness": { "version": "v3", "since": "2026-12-21", "pipeline": "v2", "text": "v3 · pipeline dữ liệu v2" } },
  "models": [ { "providerName": "...", "model": "...", "calls": 42, "ok": 40,
      "errors": { "timeout": 1, "overloaded": 1 }, "errorRate": 0.048,
      "latencyMs": { "p50": 2100, "p95": 5400 }, "ttftMs": { "p50": 600 }, "outputTokensPerSecond": 85.2,
      "retries": 3, "switches": 1, "rejectedByCircuit": 0,
      "circuit": { "state": "closed", "recentCalls": 20, "recentFailures": 2, "streak": 0, "opened": 0, "retryInMs": null } } ] }
```

| Trường | Đọc thế nào |
|---|---|
| `calls`, `ok`, `errors` | Số lần gọi trong 15 phút và lỗi theo loại: `timeout` hết giờ, `overloaded` quá tải/5xx, `network` mạng, `rate_limit` 429, `auth` khóa/quyền, `invalid_request` yêu cầu sai. |
| `errorRate` | Dưới 0,05 là bình thường. Trên 0,2 kéo dài thì kiểm tra provider (khóa API, hạn mức, mạng). |
| `latencyMs.p50/p95` | Độ trễ cả lời gọi. p95 tiến gần 30 000 nghĩa là đang chạm giới hạn thời gian. |
| `ttftMs`, `outputTokensPerSecond` | Thời gian tới chữ đầu tiên và tốc độ sinh chữ. Chỉ có khi model trả luồng. |
| `retries`, `switches` | Số lần thử lại và chuyển model. |
| `rejectedByCircuit` | Số yêu cầu bị chuyển ngay vì cầu dao đang dừng model này. |
| `circuit.state` | `closed` hoạt động bình thường; `open` đang tạm dừng (`retryInMs` là thời gian còn lại); `half_open` đang cho 1 lần gọi thử. |

Giới hạn hiện tại:
- Số liệu nằm trong bộ nhớ của tiến trình máy chủ, mất khi khởi động lại.
- Chạy nhiều tiến trình thì mỗi tiến trình có số riêng.
- Chưa có trang giao diện; hiện đọc bằng JSON.

## 6. Việc còn lại trên máy chủ và cách quay về

Bước 1–4 của thứ tự bật cũ (hàng đợi theo model, thử lại mới, cổng `llm/` + cầu dao, nhóm model) đã bật mặc định ngày 20/12 và thành mã cố định ngày 21/12 (Phase 8). Việc còn lại để vận hành:
- ~~đặt `AI_TTFT_TIMEOUT_MS`~~ — **đã đặt 20 000 trong `.env` ngày 21/12/2026** (người dùng duyệt). Áp dụng cả model cục bộ: nếu model cục bộ nạp chậm hoặc prompt dài làm chữ đầu tiên ra sau 20 s, lời gọi bị cắt;
- gán "Nhóm model" cho các provider tương đương; provider không có nhóm thì không chuyển model;
- nếu provider giới hạn tốc độ chặt, đặt trường `concurrency` của provider thấp hơn 8;
- `ROUTER_MODE=active` sau 7 ngày chạy bóng (mục 7.7).

**Quay về sau Phase 8:** không còn cờ để tắt. Nếu có sự cố phải dùng bản sao lưu mã:
- Mã trước Phase 8: `backups/code-before-phase8-20261221/` (git bỏ qua) gồm `src`, `tests`, `scripts`, `package.json`, `.env.example` và `env.copy` (bản `.env` lúc đó). Chép đè lại các thư mục đó rồi khởi động lại máy chủ; khi đó các cờ cũ trong `env.copy` lại có tác dụng.
- `.env` trước khi xóa các dòng cờ: `.env.backup-20261221-173315`.
- Phase 8 chưa được commit; `git diff` cho thấy toàn bộ thay đổi.

Số đo của thứ tự bật cũ, để tham khảo: B10 trên model giả, 4 câu model cục bộ chậm (15 s) chạy cùng 12 câu model cloud: p50 câu cloud từ 19 524 ms còn 3 096 ms khi chia hàng theo model; 20 yêu cầu đồng thời: p95 từ 13 532 ms còn 7 374 ms.

## 7. Đếm lại biến môi trường

**Đếm lại sau Phase 8 (21/12/2026),** cùng cách đếm (tên khác nhau sau `process.env.` trong `src/`):

| Thời điểm | Số biến |
|---|---|
| Trước nâng cấp (commit `HEAD`, mốc của tài liệu 01) | 144 |
| Trước Phase 8 (có các cờ Phase 3–7) | 165 |
| Sau Phase 8 | **149** |

So với mốc 144: bớt `AI_PROVIDER_RETRY_WAIT_MS`, `GOVERNED_MODEL_CONCURRENCY`; thêm 7 biến tùy chọn mới của dự án (`CONTRACT_SCHEMA`, `CONTRACT_SCHEMA_MAX_ENUM`, `CONTRACT_STAGED_TIERS`, `V2_CONTRACT_CACHE_SCOPE`, `HARNESS_PROMPT_OVERRIDES`, `GOVERNED_MODEL_GLOBAL_CONCURRENCY`, `OTEL_EXPORTER`). Cách đếm rộng hơn (gồm cả đọc qua tham số `env`): 202 → 182. **Chưa xuống dưới 144**; phần lớn còn lại là `LOCAL_MODEL_*` (giữ lại, mục 8.6) và biến ngoài harness. `.env.example` có 154 dòng biến (153 ở `HEAD`; bỏ 20 dòng cờ ở Phase 8), `.env` có 92 dòng biến sau khi bỏ 17 dòng cờ.

Đếm ngày 20/12/2026, trước Phase 8:

| Mục | Số |
|---|---|
| Biến khác nhau mà `src/` đọc qua `process.env.TÊN` | 163 |
| Trong đó thuộc nhóm AI/harness (`AI_`, `LOCAL_MODEL_`, `LLM_`, `ROUTER_`, `TOKEN_`, `RETRY_`, `CIRCUIT_`, `ADMISSION_`, `HARNESS_`, `V2_`, `CONTRACT_`, `STRUCTURED_`, `TOOL_`, `CONTEXT_`, `GOVERNED_`, `MODEL_GROUP_`, `OTEL_`) | 71 |
| Đã gom về `llm/config.js` (có kiểm giá trị) | 39 |
| Đọc qua tham số `env` (`MODEL_GROUP_FALLBACK`, `ROUTER_MODE`, 4 biến `OTEL_*`) | 6 |
| Biến có trong `.env` | 109 lúc đếm; 106 sau khi dọn ngày 20/12 (bỏ 20, thêm 19 cờ harness ghi rõ); 107 sau khi thêm `CONTRACT_RULES_TRIM` (sao lưu `.env.backup-20261220-171552`) |

## 8. Biến trong `.env` không còn được đọc

**Đã xóa khỏi `.env` ngày 20/12/2026** theo yêu cầu của người dùng. Bản sao lưu đầy đủ là `.env.backup-20261220-085605` (git bỏ qua). Trước khi xóa, từng biến được tìm lại trong `server.js`, `src/`, `scripts/` và `public/`.

- **17 biến không file nào đọc:** danh sách dưới đây.
- **3 biến chỉ được nhắc tới chứ không được đọc,** cũng đã xóa:
  - `CHAT_ROUTING_MODE`: chỉ có trong script ghi mô tả `scripts/add_env_descriptions.js`;
  - `CHAT_ROUTING_MIN_PROBABILITY`, `CHAT_ROUTING_MIN_MARGIN`: chỉ có trong danh sách bước nhập số của trang cài đặt, backend không đọc.
- **Giữ lại `CHAT_ROUTING_RETRIEVAL_COLLECTION`,** vì `scripts/backup_all.js` còn dùng.

`.env.example` không có biến nào trong số này.

- 6 biến `LOCAL_MODEL_*` (harness cục bộ cũ): `LOCAL_MODEL_DATE_COLUMN_HINTS`, `LOCAL_MODEL_HARNESS_ENABLED`, `LOCAL_MODEL_MAX_ITERATIONS`, `LOCAL_MODEL_MAX_REPAIRS`, `LOCAL_MODEL_SCHEMA_SELECTOR_ENABLED`, `LOCAL_MODEL_TABLE_PREFIX`.
- 7 biến định tuyến chat cũ: `CHAT_ROUTING_LOCAL_BASE_URL`, `CHAT_ROUTING_LOCAL_MODEL`, `CHAT_ROUTING_RETRIEVAL_MODE`, `CHAT_ROUTING_RETRIEVAL_TASK_TARGET_TOKENS`, `CHAT_ROUTING_RETRIEVAL_TIMEOUT_MS`, `CHAT_ROUTING_RETRIEVAL_TOP_K`, `CHAT_ROUTING_TIMEOUT_MS`.
- 4 biến khác: `AGENT_CORE_ENABLED`, `AI_MAX_TOOL_ITERATIONS`, `CHAT_QUICK_GREETING_ENABLED`, `MODEL_DATA_INTENT_PLANNER_ENABLED`.

Các tên này vẫn còn trong bản sao cũ dưới `artifacts/agent-releases/`. Đó là bản lưu trữ, không phải mã đang chạy.

## 9. Trang duyệt kế hoạch mẫu (22/12/2026)

Thanh bên → Chất lượng & giám sát → **Đánh giá AI** → thẻ **Kế hoạch mẫu**, chỉ quản trị viên thấy. Mã: `src/backend/training/example_review.js`, `js/modules/example_review.js`; kiểm thử: `tests/example_review.test.js`.

- **Gợi ý**: câu hỏi dữ liệu trong 60 ngày, gom câu gần giống có cùng kế hoạch. Tên riêng, mã số thành X, Y…; ngày tương đối thành ngày cụ thể. Câu nối tiếp, câu bị chê, câu trả lời lỗi không duyệt được.
- **Duyệt**: máy chủ luôn tự chạy thử SQL (chỉ đọc) trước khi lưu. Bị chặn khi còn giá trị thật, trùng hoặc mâu thuẫn với mẫu đang có, đủ 200 mẫu, hoặc danh sách vừa được người khác sửa (409). Từ không có trong danh mục phải được xác nhận.
- **Đang có**: số lần dùng, số lần vẫn phải sửa kế hoạch, số lượt bị chê trong 60 ngày; Tắt, Bật, Xóa. Mẫu đã tắt không đưa cho model.
- **Xuất/Nhập**: file JSON chỉ có câu hỏi và kế hoạch của mẫu đang bật. Khi nhập, từng mẫu qua lại đủ các bước kiểm tra; nhận cả file của `npm run learn:approve`.
- Lưu trong bản ghi nguồn dữ liệu (`learnedExamples`, `learnedReview`), không có bảng mới. API: `/api/governance/examples` (GET; `export`; POST `test`, `approve`, `reject`, `update`, `import`).
- Che giá trị dựa vào điều kiện lọc của kế hoạch và danh mục: tên riêng mà kế hoạch bỏ sót chỉ được cảnh báo khi có từ lạ, nên người duyệt vẫn phải đọc câu hỏi.
