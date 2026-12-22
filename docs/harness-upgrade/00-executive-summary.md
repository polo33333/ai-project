# 00 — Tóm tắt và định hướng nâng cấp Harness

> Ngày 19/12/2026 · Commit `0845339` · Giai đoạn nghiên cứu và lập kế hoạch: **không sửa mã nguồn, không chạy model thật, không đổi dữ liệu.**
> Số liệu trong tài liệu này lấy từ nhật ký chat thật 60 ngày (874 lượt, chỉ đọc) và `npm test`. Không có con số cải thiện nào được giả định; mọi cải thiện sẽ được chứng minh bằng benchmark ở [06](06-benchmark-and-evaluation.md).

## Kết luận một dòng

**Giữ lõi, xây lại lớp nền.** Lõi "hợp đồng trước" (v2) đã đúng hướng và đo được tốt; điểm yếu nằm ở lớp nhà cung cấp, model cục bộ, ngữ cảnh, độ tin cậy và đường dự phòng. Không chuyển sang framework nào, không viết lại toàn bộ.

## 1. Harness hiện tại yếu ở đâu?

Số đo thật (01 §1):

| Đường xử lý | Thành công | Lần gọi model p50 | Thời gian p50 |
|---|---|---|---|
| v2 trả lời trọn | **88,6%** | 1 | 3,6 s |
| Vòng gọi công cụ | 60,3% | 4 | 13,1 s |
| v2 hỏng → rơi về vòng công cụ | **7,5%** | 6 | 21,0 s |

- Thời gian của model chiếm ~97% thời gian một lượt; phần còn lại (harness + SQL + tìm lược đồ) p50 ~0,2 s. **Tốc độ code không phải vấn đề**; số lần gọi, token suy luận và đường dự phòng mới là vấn đề.
- Ở bước lập hợp đồng, token suy luận (747) gấp ~7 lần token trả lời (110); lưu đệm prompt gần như không có tác dụng (0,1%).

Điểm yếu đã xác nhận từ mã nguồn (01 §4):

1. **Không có sổ năng lực model.** "Cục bộ" được đoán theo cổng 11434 và giao thức, nên LM Studio, vLLM và llama.cpp chạy trong máy nội bộ bị coi là đám mây.
2. **Adapter không đồng đều.** Adapter OpenAI không gửi `response_format`. Adapter Anthropic không stream. Lỗi chỉ là chuỗi, được phân loại bằng regex.
3. **Có 8 nơi gọi model ngoài harness.** Trong đó `text2sql_agent.js` tự viết HTTP, không đi qua hàng đợi và không che PII.
4. **Model cục bộ bị thiệt.**
   - Ràng buộc schema chỉ có ở Ollama và chỉ cho bước `plan_query`.
   - Model không gọi công cụ gốc thì không thấy schema của hợp đồng.
   - Model cục bộ không bao giờ được thử lại.
   - Một hàng đợi 4 chỗ dùng chung cho mọi model, nên model chậm chặn cả model nhanh.
   - Từ 24/10 không có lượt chat nào dùng model cục bộ, nên chất lượng của v2 trên model cục bộ gần như chưa được đo.
5. **Ngữ cảnh.**
   - Token được đếm bằng ký tự/3,2 cho mọi model.
   - Khi tràn thì bỏ cuộc: 27 lần `CONTEXT_BUDGET_EXCEEDED` trong 60 ngày.
   - Prompt được ghép chuỗi ở nhiều nơi.
6. **Độ tin cậy.** Chỉ thử lại 1 lần và chỉ với model đám mây. Không có cầu dao, không có dự phòng chéo provider. 92% lưu lượng chạy trên một provider.
7. **Bảo trì.** Trạng thái dùng chung kiểu "túi đồ" có khoảng 35 trường. Có hai sổ công cụ song song. Hàm điều phối dài khoảng 400 dòng. Mã đọc 144 biến môi trường.

Phần mạnh, cần giữ:
- Hợp đồng JSON cùng 10 bước kiểm và vòng sửa có định hướng.
- Biên dịch SQL theo quan hệ đã xác minh.
- Kiểm SQL theo cây cú pháp.
- Quản trị dữ liệu theo nguồn, che PII, chống chèn lệnh.
- Kiểm số liệu và trích dẫn sau khi model trả lời.
- Ngân sách theo yêu cầu.
- Luồng câu trả lời đã kiểm.
- Bộ nhớ dài hạn có duyệt.
- Cách dùng PostgreSQL cùng Qdrant.

## 2. Kiến trúc nào trên thế giới giải tốt hơn?

Đã đọc mã nguồn của Harness², LangGraph, OpenAI Agents SDK, PydanticAI, smolagents, Letta, Mastra và Vercel AI SDK, cùng tài liệu API của Ollama, llama.cpp và vLLM. AutoGen đã ngừng bảo trì (chi tiết ở [02](02-research-and-references.md)).

**Không có framework nào tốt hơn toàn bộ.** Mỗi framework tốt hơn ở một phần:

| Vấn đề | Giải pháp tốt nhất đã thấy |
|---|---|
| Năng lực model khác nhau | PydanticAI: hồ sơ năng lực gộp theo lớp và 3 chế độ đầu ra có cấu trúc |
| Lỗi, thử lại, rào chắn, truy vết | OpenAI Agents SDK: lời khuyên thử lại do adapter cung cấp |
| Thử lại theo bước, trạng thái có kiểu | LangGraph |
| Kiểm tra cắt ngang, sửa JSON, giới hạn token | Mastra (chuỗi bộ xử lý), Vercel AI SDK (middleware) |
| Model không gọi công cụ gốc | smolagents: trích lời gọi công cụ từ văn bản |
| Nén ngữ cảnh, tầng bộ nhớ | Letta |
| Cải tiến harness có bằng chứng | Harness²: harness là dữ liệu, vòng Đề xuất → Thăm dò → Ghép |
| Đầu ra đúng cấu trúc trên model nhỏ | Máy chủ cục bộ: Ollama, llama.cpp, vLLM đều ràng buộc được JSON schema |

Các framework mạnh ở lớp nền và yếu ở chỗ khó nhất của dự án (SQL có kiểm, quản trị dữ liệu). Harness hiện tại thì ngược lại (bảng so sánh 14 tiêu chí ở [03](03-architecture-comparison.md)).

## 3. Nên học và tích hợp gì?

| Nhóm | Thành phần |
|---|---|
| **Tích hợp ngay** | Ràng buộc JSON schema ở mọi máy chủ hỗ trợ; dò năng lực tự động (`/api/show`, `/props`, `/v1/models`); hiệu chỉnh đếm token bằng `usage` thật |
| **Học và tự làm** | Sổ năng lực model; 3 chế độ đầu ra + trích/sửa JSON; lỗi chuẩn hóa + lời khuyên thử lại; cầu dao + sức khỏe; chuỗi trung gian bắt buộc; trạng thái chạy có kiểu; dựng ngữ cảnh theo phần + thang xử lý tràn; span theo quy ước OpenTelemetry GenAI; gói prompt theo họ model |
| **Thư viện, chỉ khi đo thấy cần** | `jsonrepair`; `@opentelemetry/api` (mặc định tắt) |
| **Không tích hợp** | LangGraph, Mastra, Letta, AutoGen làm khung chính; cơ chế để model viết mã được thực thi; tối ưu tự động trên lưu lượng thật; SDK chính thức của từng nhà cung cấp |
| **Thay hẳn** | Adapter cũ cùng các heuristic đoán loại provider; phân loại lỗi bằng regex; hàng đợi chung; ước lượng token ký tự/3,2; hai sổ công cụ; túi trạng thái; 8 nơi gọi model trực tiếp |
| **Để sau** | Vercel AI SDK: làm thử nghiệm nhỏ sau Phase 4, khi giao diện nội bộ đã ổn |

## 4. Harness mới thiết kế thế nào?

Chi tiết ở [04](04-proposed-architecture.md) và [05](05-provider-and-local-llm-strategy.md).

- **`llm/` — một cửa duy nhất tới model.** Gồm:
  - Giao diện `generate`/`stream` với phần tin nhắn chuẩn.
  - Adapter theo giao thức: `openai_chat` (dùng chung cho vLLM, llama.cpp, LM Studio), `openai_responses`, `gemini`, `anthropic`, `ollama`.
  - **Sổ năng lực** gộp 5 lớp: mặc định < họ model < dò < đo < quản trị ghi đè. Trường "nơi chạy" (`deployment`) tách khỏi giao thức.
  - **Phân tầng model T1/T2/T3.**
  - Chiến lược đầu ra có cấu trúc dùng chung, theo thứ tự native → tool → prompted, kèm sửa JSON và kiểm Ajv.
  - Chuỗi trung gian bắt buộc: quản trị → PII → hạn mức → ngân sách → hàng đợi → cầu dao → vết.
- **Bộ định tuyến.**
  - Lọc theo chính sách dữ liệu trước, rồi mới chấm điểm theo chất lượng, chi phí, độ trễ và sức khỏe.
  - Mặc định vẫn dùng model người dùng chọn. Chỉ chuyển model trong "nhóm model" do quản trị định nghĩa.
  - Chạy bóng trước khi áp dụng.
- **Bộ chạy mới.**
  - `RunContext` bất biến, `RunState` có kiểu, mỗi bước có thời gian chờ, chính sách thử lại và ngân sách riêng.
  - Bốn chiến lược: `contract` (lõi v2), `tool_loop` (chỉ cho T1), `stepwise` (cho T3), `chat`/`document`/`workflow`.
  - **Dự phòng 3 nhánh** thay cho kiểu rơi về vòng công cụ (hiện đạt 7,5%): lập lại hợp đồng trên model mạnh hơn → vòng công cụ có giới hạn (chỉ T1) → làm rõ trung thực.
- **Lập kế hoạch.**
  - Giữ hợp đồng làm kế hoạch; gom các bước kiểm thành sổ bộ kiểm có mã.
  - Chạy song song các phần độc lập.
  - Schema hợp đồng động có enum tên bảng/cột, và hợp đồng 2 giai đoạn cho model yếu (cả hai sau cờ, cần đo).
- **Công cụ.**
  - Một sổ `ToolSpec` duy nhất.
  - Ba chế độ gọi: gốc / ràng buộc schema / giả lập bằng prompt. Model không gọi công cụ gốc vẫn dùng được.
  - Chỉ tự thử lại công cụ chỉ-đọc và an toàn khi lặp.
- **Ngữ cảnh.**
  - Dựng theo phần, có mức ưu tiên và ngân sách.
  - Phần ổn định đặt trước để tận dụng lưu đệm.
  - Thang xử lý tràn: gộp trùng → nén theo ưu tiên → tóm tắt tất định, không gọi model → chuyển sang model ngữ cảnh lớn hơn → báo rõ cho người dùng.
- **Bộ nhớ.** Giữ nguyên quy trình có duyệt; đặt tên 6 tầng; PostgreSQL là nguồn sự thật, Qdrant là chỉ mục dựng lại được.
- **Độ tin cậy và quan sát.**
  - 11 lớp lỗi, mỗi lớp có chính sách thử lại riêng (kể cả model cục bộ).
  - Cầu dao, sức khỏe provider, hàng đợi theo provider.
  - Span chuẩn và chỉ số theo model, theo công cụ, và chi phí riêng của harness.

## 5. Chứng minh tốt hơn thế nào?

Chi tiết ở [06](06-benchmark-and-evaluation.md).

- **11 nhóm benchmark (B1–B11)**, chạy theo 4 chế độ:
  - `live`: model thật.
  - `replay`: phát lại băng ghi.
  - `oracle`: model giả trả hợp đồng đúng, để đo phần tất định và chi phí harness.
  - `fault`: đi qua proxy bơm lỗi với kịch bản F1–F9.
- **Tách thời gian:** chi phí harness = tổng − thời gian model − thời gian SQL − thời gian công cụ ngoài. TTFT đo bằng chế độ stream.
- **So sánh theo cặp, cùng điều kiện:** cùng model, cùng ca, cùng dữ liệu, cùng "ngày hôm nay". Ghim ngày là điều kiện tiên quyết và cần một thay đổi nhỏ ở Phase 1.
- **Quy tắc "không kém hơn"** phải đạt trước khi bật mặc định:
  - Thành công ≥ cũ − 2 điểm.
  - Kiểm SQL giữ 100%.
  - Độ trễ p50 ≤ +5%.
  - Token ≤ +5%.
  - Chi phí harness tăng ≤ 50 ms.
- **"Tốt hơn"** chỉ được ghi khi số đo cho thấy.
- **7 giả thuyết cần đo (CĐ1–CĐ7)**, mỗi giả thuyết có sẵn quy tắc quyết định cho cả hai kết quả. Ví dụ: giảm mức suy luận ở bước hợp đồng; schema động giảm `V2_CONTRACT_INVALID`; model cục bộ T2 đạt ≥ 80%.
- **Chi phí có kiểm soát:**
  - Chạy model thật theo mốc, khoảng 40 ca mỗi lần, chỉ trên "Google Gemini - Payment", người dùng duyệt từng lần.
  - Model cục bộ chỉ chạy khi người dùng yêu cầu.

## 6. Lộ trình và rủi ro

Lộ trình 8 phase, ước lượng ~13–15 tuần (gồm ~4 tuần đo và chứng minh), chi tiết ở [07](07-migration-roadmap.md):

1. Số nền và hạ tầng đo.
2. Thiết kế chi tiết.
3. Lõi `llm/` và bộ chạy.
4. Adapter và model cục bộ.
5. Lập kế hoạch, công cụ, ngữ cảnh.
6. Độ tin cậy và quan sát.
7. Benchmark và bật mặc định.
8. Gỡ thành phần cũ.

Mọi thay đổi nằm sau cờ, mặc định giữ hành vi cũ; lui lại chỉ cần đổi cờ. Phase 8 chỉ bắt đầu khi người dùng xác nhận bản mới ổn định trên máy chủ.

Rủi ro lớn nhất:
- Hồi quy chất lượng v2 khi tách hàm lõi.
- Lọt kiểm tra bảo mật khi chuyển 8 nơi gọi model.
- Thiếu số đo model cục bộ.

Mỗi rủi ro có cách phòng và cách lui ([08](08-risk-and-compatibility.md)). Danh sách 90+ đầu việc có cách kiểm cụ thể ở [09](09-implementation-checklist.md).

## Bản đồ tài liệu

| File | Nội dung |
|---|---|
| [01-current-architecture-audit.md](01-current-architecture-audit.md) | Audit từ mã nguồn, số nền, sơ đồ, mã vấn đề P/R/T/C/E, giả thuyết CĐ1–CĐ7 |
| [02-research-and-references.md](02-research-and-references.md) | Nghiên cứu 9 dự án + máy chủ suy luận cục bộ, kiểm chứng qua mã |
| [03-architecture-comparison.md](03-architecture-comparison.md) | Bảng 14 tiêu chí, khoảng cách, 4 phương án, đề xuất công nghệ theo 5 nhóm |
| [04-proposed-architecture.md](04-proposed-architecture.md) | Thiết kế module A–H, giao diện, bảng truy vết vấn đề → giải pháp |
| [05-provider-and-local-llm-strategy.md](05-provider-and-local-llm-strategy.md) | 7 tình huống model cục bộ, đánh giá 9 phương án, bộ đo năng lực, gói prompt |
| [06-benchmark-and-evaluation.md](06-benchmark-and-evaluation.md) | Hạ tầng đo, 11 nhóm, chỉ số, quy tắc quyết định, cửa kiểm |
| [07-migration-roadmap.md](07-migration-roadmap.md) | 8 phase: mục tiêu, file, phụ thuộc, rủi ro, test, nghiệm thu |
| [08-risk-and-compatibility.md](08-risk-and-compatibility.md) | 17 rủi ro, cam kết tương thích, kế hoạch lui |
| [09-implementation-checklist.md](09-implementation-checklist.md) | Đầu việc theo phase, có file và cách kiểm |

## Việc cần người dùng quyết

1. Duyệt hướng "tiến hóa: giữ lõi, xây lại lớp nền".
2. Cho phép bắt đầu Phase 1. Phase này gồm sửa mã nhỏ để ghim ngày khi chạy đánh giá và ghi thêm thời gian SQL/công cụ vào vết, cùng các script đo.
3. Duyệt lần chạy số nền live khoảng 40 ca trên "Google Gemini - Payment".
4. Khi nào chạy đo model cục bộ (B4).
