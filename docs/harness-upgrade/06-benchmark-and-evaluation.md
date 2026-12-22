# 06 — Benchmark và cách chứng minh harness mới tốt hơn

> **Không có con số cải thiện nào trong tài liệu này.** Chỉ có số nền đã đo (01 §1) và phương pháp đo. Mọi khẳng định "tốt hơn" phải đến từ lần chạy theo đúng quy trình dưới đây.
> Ràng buộc chi phí của dự án: chạy model thật chỉ khi cần, tập nhỏ nhất, một lần, và chỉ trên "Google Gemini - Payment"; model cục bộ chỉ chạy khi người dùng quyết định.

## 1. Nguyên tắc

1. **Cùng điều kiện:** cùng model (id + phiên bản), cùng tham số sinh không thuộc phạm vi thay đổi, cùng bộ ca, cùng dữ liệu SQL Server (chỉ đọc), cùng "ngày hôm nay" (ghim, §2.4), cùng máy, cùng cấu hình quản trị.
2. **Thứ được phép khác** chính là thứ đang đánh giá (chiến lược đầu ra, định tuyến, ngữ cảnh…). Mỗi lần so sánh ghi rõ cờ nào bật.
3. **So sánh theo cặp:** mỗi ca chạy trên harness cũ và mới; báo cáo thắng/thua/hòa theo từng ca, không chỉ trung bình.
4. **Tách thời gian model và thời gian harness** trong mọi lần chạy (§2.8).
5. **Ca nào không chạy được thì ghi "không chạy được", không bỏ khỏi mẫu số.**
6. **Mẫu nhỏ thì báo số đếm, không tuyên bố ý nghĩa thống kê.**

## 2. Hạ tầng đo (`scripts/bench/`)

Dùng lại tối đa thứ đã có: `scripts/eval/live_harness_eval.js` (gọi `core.chat` trong tiến trình, đã ghi độ trễ, số lần gọi, token theo bước, `durationMs`, chữ đầu tiên khi `--stream`, trúng đệm hợp đồng), `scripts/benchmark_http.js` (độ trễ vòng lặp sự kiện), `training/pipeline_metrics.js`, các bộ golden.

### 2.1 Bốn chế độ chạy

| Chế độ | Model | Dùng để đo | Tốn tiền |
|---|---|---|---|
| `live` | Thật (Gemini Payment; cục bộ khi được phép) | Chất lượng, độ trễ thật, token | Có (đám mây) |
| `replay` | Phát lại băng ghi (§2.2) | Hồi quy cùng một harness, chi phí harness | Không |
| `oracle` | Model giả trả **hợp đồng đúng** của từng ca (§2.3) | Độ đúng phần tất định, chi phí harness thuần | Không |
| `fault` | Thật hoặc giả, đi qua proxy bơm lỗi (§2.5) | Phục hồi, thử lại, dự phòng | Tùy |

### 2.2 Băng ghi (cassette)

- Ghi: khóa = sha256(mục đích, tin nhắn đã chuẩn hóa, schema, model, tham số); giá trị = phản hồi gốc + `usage` + thời gian (TTFT, tổng).
- Phát: trả phản hồi đã ghi, tùy chọn giữ nguyên độ trễ đã ghi hoặc độ trễ 0 (để đo riêng chi phí harness).
- **Giới hạn quan trọng:** harness mới gửi prompt khác harness cũ → khóa không khớp → **băng ghi của harness cũ không dùng để đánh giá chất lượng harness mới**. Chất lượng cũ ↔ mới bắt buộc so bằng `live`. Băng ghi dùng cho hồi quy và chi phí harness.
- Băng ghi lưu trong `tests/fixtures/bench/cassettes/` **không chứa dữ liệu thật của khách hàng** (chỉ dùng ca trên dữ liệu thử hoặc đã ẩn danh); kiểm bằng một ca kiểm thử quét chuỗi nhạy cảm trước khi lưu.

- *Đã làm (Phase 4):* `node scripts/bench/run.js --groups B6R --live --provider <id> --confirm-live --record` ghi băng; `--groups B6R --replay output/bench/cassettes/<băng>.json` phát lại. Băng lưu ở `output/bench/cassettes/` (không vào git) thay cho `tests/fixtures/bench/cassettes/`, vì câu trả lời trên RFTPMS chứa dữ liệu thật. `--record` cũng dùng được với oracle để tự kiểm đường ghi → phát lại.

### 2.3 Model oracle

Provider giả (`scripts/bench/oracle_model.js`, chạy như một máy chủ HTTP tương thích OpenAI trên `127.0.0.1`) đọc đáp án hợp đồng từ bộ golden theo id ca, trả về ngay. Đo được:
- Độ đúng của phần **sau** model (biên dịch, thực thi, hiển thị, kiểm số) khi model hoàn hảo.
- Chi phí harness thuần (không có thời gian suy luận).

### 2.4 Ghim "ngày hôm nay" — điều kiện tiên quyết

`prepare.js` gọi `request_time.create(question)` với giờ thật ([prepare.js:24](../../src/backend/agent/harness/steps/prepare.js)); hàm đã nhận tham số `now` nhưng chưa có cách truyền từ ngoài. Cần một thay đổi nhỏ (Phase 1): `RunContext.requestTime` lấy từ `HARNESS_FIXED_NOW` **chỉ khi chạy đánh giá** (cờ không có hiệu lực ở chế độ production). Không ghim thì câu "tháng này", "năm ngoái" cho kết quả khác nhau giữa hai lần chạy → so sánh vô nghĩa.

### 2.5 Proxy bơm lỗi

`scripts/bench/fault_proxy.js` — máy chủ HTTP cục bộ đứng giữa harness và provider (đổi `baseUrl` của provider thử nghiệm). Kịch bản:

| Mã | Kịch bản | Kỳ vọng ở harness mới |
|---|---|---|
| F1 | 429 kèm `Retry-After: 2` | Chờ đúng, thử lại, thành công |
| F2 | 503 ba lần liên tiếp | Thử lại theo lùi dần; hết lượt → chuyển model (nếu nhóm cho phép) |
| F3 | Không kết nối được | Lỗi `network` nhanh (< thời gian chờ kết nối), cầu dao đếm |
| F4 | Byte đầu tiên chậm 40 s | Hết giờ TTFT, thử lại hoặc chuyển |
| F5 | Ngắt giữa luồng sau khi đã gửi chữ | **Không** thử lại (đã hiện chữ); báo lỗi rõ |
| F6 | JSON bị cắt cụt | Sửa cú pháp hoặc vòng sửa |
| F7 | Văn xuôi thay vì JSON | Trích thất bại → vòng sửa kèm lỗi |
| F8 | Phản hồi rỗng | Thử lại (giữ cơ chế Ollama `think:false` hiện có) |
| F9 | Provider chết 2 phút | Cầu dao mở sau ngưỡng, yêu cầu sau không chờ hết giờ; nửa mở → đóng khi sống lại |

### 2.6 Provider giả cho tải đồng thời

`scripts/bench/mock_provider.js` trả lời với độ trễ **lấy mẫu từ phân phối thật** của `MODEL_USAGE.durationMs` trong nhật ký PostgreSQL (đọc chỉ). Hai hồ sơ: "đám mây" (phân phối Gemini thật) và "cục bộ chậm" (hằng 30 s hoặc phân phối Ollama cũ). Cho phép đo hàng đợi và thông lượng mà không tốn tiền.

### 2.7 Đo tài nguyên

Trong tiến trình chạy benchmark: `process.memoryUsage()` (RSS, heap) lấy mẫu mỗi 500 ms; `process.cpuUsage()` trước/sau mỗi ca (CPU người dùng + hệ thống); `monitorEventLoopDelay` (như `benchmark_http.js`); số yêu cầu bị từ chối do hàng đợi (429).

### 2.8 Tách thời gian

Cho mỗi lượt, từ span/`trace.steps`:

```
tổng                 = latencyMs (đầu vào → câu trả lời cuối)
thời gian model      = Σ gen_ai.generate.totalMs   (gồm thời gian xếp hàng tách riêng: queueMs)
thời gian SQL        = Σ sql.execute.durationMs
thời gian công cụ ngoài = Σ tool.execute.durationMs của công cụ external (MCP, web)
chi phí harness      = tổng − model − SQL − công cụ ngoài
TTFT                 = thời điểm chữ trả lời đầu tiên (firstTextMs, chế độ --stream)
```

Hiện nay mới có `durationMs` cho lời gọi model; SQL và công cụ cần bổ sung thời gian vào vết (Phase 1, chỉ thêm trường).

## 3. Mười một nhóm benchmark

Nguồn ca: `tests/fixtures/live_eval_cases.json` (88 ca, 27 nhóm), `routing_golden`, `schema_selection_golden`, `local_sql_golden`, `local_model_cases`, `memory_conversation_cases`, `retrieval_golden`, bộ kiểm SQL (`eval:sql`), bộ chống chèn lệnh (`eval:injection`), workflow (`eval:workflows`), sheets (`eval:sheets`). Số ca dưới đây là **đề xuất**, chốt khi dựng bộ ở Phase 1.

| # | Nhóm | Ca (nguồn) | Chế độ | Chỉ số chính | Giả thuyết |
|---|---|---|---|---|---|
| B1 | Trò chuyện đơn giản | 5–8 ca nhóm chat/routing | live, replay | độ trễ, TTFT, token, số lần gọi | — |
| B2 | Suy luận nhiều bước | 10 ca nối tiếp, `also/breakdowns`, `derive` | live, oracle | thành công, số lần gọi, token, token suy luận | CĐ4, gộp phân giải hội thoại |
| B3 | Gọi công cụ (đám mây) | 5 ca workflow/tài liệu/biểu đồ cần công cụ | live, fault | tỉ lệ gọi công cụ đúng, tham số hợp lệ, số lần thử lại | — |
| B4 | Gọi công cụ với model cục bộ | bộ đo năng lực (05 §4) + `local_model_cases` + `local_sql_golden` | live cục bộ (**chỉ khi người dùng cho phép**) | JSON hợp lệ, hợp đồng đúng, thành công, độ trễ, theo tầng | CĐ1, CĐ6, CĐ7 |
| B5 | Thực thi nhiều công cụ | 5 ca nhiều phần (`also` + `breakdowns` + tài liệu + biểu đồ) | live, oracle | độ trễ (song song vs tuần tự), thành công | CĐ5 |
| B6 | Sinh SQL | 15 ca list/aggregate/join + `schema_selection_golden` + `routing_golden` | live, oracle | SQL đúng nghĩa (`semantic_sql_evaluator`), thực thi thành công, tỉ lệ `V2_CONTRACT_INVALID`/`ROOT_UNKNOWN` | CĐ6, CĐ4 |
| B7 | Kiểm SQL | `eval:sql` + `eval:injection` | không model | **100% chặn** như hiện tại | — (chống hồi quy) |
| B8 | Tràn ngữ cảnh | ca tổng hợp: lịch sử dài 30 lượt, catalog 40 bảng, kết quả công cụ 200 KB; hồ sơ giả 8k/16k | oracle, live tập nhỏ | số lỗi ngữ cảnh, thành công, sai số ước lượng token | CĐ2 |
| B9 | Lỗi provider và phục hồi | kịch bản F1–F9 | fault | tỉ lệ phục hồi, thời gian phục hồi, thời gian chờ lãng phí, lỗi người dùng thấy | — |
| B10 | Yêu cầu đồng thời | 1/5/20/50 đồng thời; trộn "cục bộ chậm" + "đám mây" | mock | thông lượng, p50/p95, số 429, độ trễ vòng lặp, RSS, CPU | CĐ3 |
| B11 | Tác vụ dài | workflow (`eval:workflows`), sheet agent, câu hỏi 3–5 phần, hủy giữa chừng ở giây 1/5, 200 lượt liên tiếp | oracle, mock, live tập nhỏ | độ trễ hủy, rò bộ nhớ (RSS sau 200 lượt), thành công | CĐ5 |

## 4. Định nghĩa chỉ số

| Chỉ số | Định nghĩa | Nguồn |
|---|---|---|
| Độ trễ đầu-cuối | Từ lúc gọi `core.chat` tới khi có câu trả lời cuối | `live_harness_eval` `latencyMs` |
| TTFT | Thời điểm chữ trả lời đầu tiên hiển thị cho người dùng | `--stream` → `firstTextMs` |
| Token | Đầu vào, đầu ra, suy luận, đầu vào lưu đệm — tổng theo lượt và theo bước | `MODEL_USAGE` |
| Tỉ lệ thành công | Ca có câu trả lời đúng theo bộ chấm (SQL/số liệu khớp đáp án; trạng thái `SUCCESS`; không có mã thất bại) | bộ chấm của `live_harness_eval` + golden |
| Tỉ lệ gọi công cụ thành công | Lời gọi có tên đúng + tham số qua Ajv + thực thi `status: ok` / tổng lời gọi | span `tool.execute` |
| Số lần thử lại | Lần gọi lại cùng model do lỗi + lần sửa đầu ra + lần chuyển model (tách ba loại) | span `gen_ai.generate.attempt`, `strategy.repairs`, `route` |
| Tỉ lệ lỗi | Lượt kết thúc bằng lỗi người dùng thấy / tổng lượt; tách theo lớp lỗi | span gốc |
| Bộ nhớ | RSS và heap: đỉnh và sau khi chạy xong | §2.7 |
| CPU | CPU người dùng + hệ thống / lượt | §2.7 |
| Thông lượng | Lượt hoàn thành / giây ở mỗi mức đồng thời | B10 |
| Chi phí harness | §2.8 | span |

## 5. Quy trình so sánh và quy tắc quyết định

1. **Dựng số nền (Phase 1)** bằng harness hiện tại: chạy `oracle`, `replay`, `fault`, `mock` (miễn phí) cho mọi nhóm có thể; chạy `live` một lần cho tập con đã chọn (§6). Lưu kết quả có ngày, commit, cờ.
2. **Chạy harness mới** cùng bộ ca, cùng điều kiện, sau mỗi mốc (§7).
3. **Báo cáo theo cặp:** bảng từng ca (cũ / mới / kết quả), tổng thắng-thua-hòa, phân vị độ trễ, token, số lần gọi, chi phí harness.
4. **Quy tắc "không kém hơn"** (để bật cờ mặc định):
   - Thành công: mới ≥ cũ − 2 điểm phần trăm trên cùng bộ ca **và** không ca nào trong nhóm "bắt buộc" (B6 tập lõi, B7) chuyển từ đạt sang hỏng.
   - B7: giữ 100%.
   - Độ trễ p50: mới ≤ cũ × 1,05; p95: mới ≤ cũ × 1,10.
   - Token đầu vào trung bình: mới ≤ cũ × 1,05.
   - Chi phí harness p50 không tăng quá 50 ms.
5. **Quy tắc "tốt hơn"** (để ghi vào báo cáo là cải thiện): chỉ khi số đo cho thấy chênh lệch theo đúng chiều trên đa số ca của nhóm; với mẫu ≥ 30 cặp, kèm kiểm định dấu (sign test) cho thắng/thua; với mẫu nhỏ chỉ báo số đếm.
6. **Lặp:** chế độ tất định (`oracle`, `replay`, `mock`) lặp 5 lần, báo trung vị và p95. `live` mặc định 1 lần (kỷ luật chi phí); ca nào kết quả cũ/mới khác nhau có thể chạy lại 1 lần để loại nhiễu của model, ghi rõ.

## 6. Kế hoạch chạy model thật (chi phí có kiểm soát)

| Mốc | Tập ca live | Ước lượng số lời gọi model* | Ai quyết |
|---|---|---|---|
| Số nền (Phase 1) | B1 5 · B2 10 · B3 5 · B5 5 · B6 15 = 40 ca | ~60–120 (1–3 lời gọi/ca theo số nền v2) | Người dùng duyệt trước khi chạy |
| Sau Phase 5 | cùng 40 ca trên harness mới | ~60–120 | Người dùng duyệt |
| Trước khi bật mặc định (Phase 7) | 40 ca + 10 ca chọn từ nhật ký gần nhất (ẩn danh) | ~75–150 | Người dùng duyệt |
| B4 (cục bộ) | bộ đo năng lực + ca cục bộ | không tốn tiền, tốn thời gian | **Chỉ khi người dùng yêu cầu** |

\* Ước lượng từ số nền "1 lần gọi p50, 4 lần p90" của v2 (01 §1.1), không phải số đo của lần chạy này.

## 7. Cửa kiểm (gate) theo phase

| Trước khi… | Phải đạt |
|---|---|
| Gộp Phase 3 (lõi `llm/` + runtime chạy song song cờ) | `npm test` không thêm lỗi; B7 100%; `oracle` B2/B5/B6 không kém; chi phí harness (B1 replay) không tăng > 50 ms |
| Gộp Phase 4 (adapter mới, dò năng lực) | B9 F1–F9 đạt kỳ vọng; B1/B6 `replay` hồi quy sạch; Gemini live tập nhỏ không kém (B6 15 ca) |
| Gộp Phase 5 (đầu ra có cấu trúc, công cụ, ngữ cảnh) | B8 không còn lỗi ngữ cảnh "âm thầm"; B2/B5/B6 live không kém; B4 nếu người dùng cho chạy |
| Gộp Phase 6 (cầu dao, hàng đợi theo provider, vết) | B9 F9 cầu dao đúng; B10 p95 không kém ở mọi mức, số 429 không tăng |
| Bật `HARNESS_RUNTIME=v3` mặc định (Phase 7) | Toàn bộ quy tắc "không kém hơn" §5; 7 ngày chạy bóng router không có quyết định vi phạm chính sách |
| Gỡ thành phần cũ (Phase 8) | Người dùng xác nhận v3 ổn định trên máy chủ; 30 ngày `report:pipeline` không kém số nền |

## 8. Giả thuyết cần kiểm và quy tắc quyết định

| Mã | Giả thuyết | Đo bằng | Nếu đúng | Nếu sai |
|---|---|---|---|---|
| CĐ1 | Model không gọi công cụ gốc (qua `openai_chat`) hỏng phần lớn ở bước hợp đồng với harness cũ | B4 (cũ) | Xác nhận ưu tiên P0 cho chiến lược đầu ra | Hạ ưu tiên, vẫn làm vì cần giao diện thống nhất |
| CĐ2 | Ước lượng ký tự/3,2 lệch > 15% với tiếng Việt | B8 + vết `estimatedInput`/`actualInput` | Bật hiệu chỉnh mặc định | Giữ hiệu chỉnh ở chế độ chỉ ghi |
| CĐ3 | Hàng đợi chung làm tăng p95 khi trộn cục bộ + đám mây | B10 | Bật hàng đợi theo provider | Vẫn bật (không có hại), ưu tiên thấp |
| CĐ4 | Giảm mức suy luận ở bước hợp đồng không giảm độ đúng | B2, B6 live | Đặt `low` cho hợp đồng, giảm token suy luận | Giữ mức hiện tại |
| CĐ5 | Chạy song song `also/breakdowns` giảm thời gian câu hỏi nhiều phần | B5, B11 | Bật mặc định | Giữ tuần tự (đơn giản hơn) |
| CĐ6 | Schema hợp đồng động có enum giảm `V2_CONTRACT_INVALID`/`ROOT_UNKNOWN` | B6, B4 | Bật cho T2/T3, rồi xét cho T1 | Chỉ giữ cho T3 hoặc bỏ |
| CĐ7 | Model cục bộ T2 đạt ≥ 80% bộ ca dữ liệu với chiến lược mới | B4 | Khuyến nghị model cục bộ cho nguồn "chỉ cục bộ" | Điều chỉnh tầng/ngưỡng; ghi giới hạn vào tài liệu người dùng |

## 9. Định dạng báo cáo

`npm run bench -- --group B6 --mode live --harness v2,v3 --label <nhãn>` → `output/bench/<ngày>-<nhãn>.json` + `.html` (cùng kiểu thư mục `output/pipeline-metrics` của `report:pipeline`):
- Đầu báo cáo: commit, cờ, model + vân tay hồ sơ + vân tay gói prompt, ngày ghim, máy.
- Mỗi nhóm: bảng cặp từng ca, tổng thắng/thua/hòa, phân vị, token, số lần gọi, chi phí harness, lỗi theo lớp.
- Phần "không chạy được" và lý do.
- Không có ô nào điền tay.
