# 11 — Kết quả benchmark (Phase 7)

Tài liệu này ghi số đo thật của Phase 6–7, để người dùng duyệt (mục 7.8).

- **Không ô nào điền tay.** Mọi bảng nằm giữa hai dấu `<!-- gen:… -->`. Script `scripts/bench/results_doc.js` sinh lại các bảng đó từ file kết quả trong `output/bench/` và `output/harness_lab/`.
  - `node scripts/bench/results_doc.js --check` báo bảng nào lệch với file đo.
  - `--write` viết lại các bảng.
  - File kết quả không nằm trong git (thư mục `output/`), nên chỉ kiểm được trên máy đã chạy đo.
- **Tên file:** danh sách việc gọi file này là `10-benchmark-results.md`, nhưng số 10 đã dùng cho tài liệu vận hành.
- **Máy và mã:** commit `0845339` cộng các thay đổi Phase 3–7 chưa commit; Node 24; Windows 11. Ngày trong tên file là ngày UTC (19/12); giờ Việt Nam là 20/12.
- **Phạm vi:** chỉ dữ liệu RFTPMS, chỉ model cloud "Google Gemini - Payment". IPMS chưa kết nối theo yêu cầu. Model cục bộ hoãn sang giai đoạn sau (người dùng, 20/12).

## Tóm tắt để duyệt

<!-- gen:summary -->
| Chỉ số | Mặc định | Harness mới | Quy tắc |
|---|---|---|---|
| 7.1 B6R: Ca đạt (/23) | 17 | 17 | đạt |
| 7.1 B1: Token vào TB | 7444 | 7752.3 | đạt |
| 7.1 B6R: Token vào TB | 8719.5 | 8969.5 | đạt |
| 7.1 B1: Thời gian harness p50 (ms) | 88 | 87 | đạt |
| 7.1 B10: Mức 20 p95 (ms) | 13448 | 7541 | đạt |
| 7.1 B10: Trộn: cloud p50 (ms) | 19450 | 3008 | đạt |
| 7.2 ca đạt (/24) | 17 | 18 | đạt |
| 7.2 độ trễ p50 (ms) | 2282 | 2100 | đạt |
| 7.2 độ trễ p95 (ms) | 3567 | 3757 | đạt |
| 7.2 thời gian harness p50 (ms) | 238 | 241 | đạt |
| 7.2 token vào TB | 7618.5 | 8319.7 | KHÔNG ĐẠT (×1.092) |

7.1: 34/34 chỉ số có quy tắc đạt; B6R đạt → hỏng: 0. 7.2: thắng / thua 1 / 0.
<!-- /gen:summary -->

**Kết luận:**
1. **Bộ đo miễn phí (7.1):** harness mới không kém ở mọi chỉ số có quy tắc. Không ca B6R nào từ đạt sang hỏng.
2. **Hai chỗ cải thiện rõ:**
   - **Nhiều người cùng hỏi:** hàng đợi theo model rút p95 ở mức 20 người dùng xuống khoảng một nửa. Câu hỏi cloud không còn phải chờ sau model chậm.
   - **Lỗi provider:** thêm hai ca lỗi provider vượt qua được (F4, F5).
3. **Model thật (7.2):** không thua ca nào và thắng một ca. Ca thắng có được nhờ vòng sửa, và một lần chạy chưa đủ để quy công cho cờ nào.
4. **Chỉ một chỉ số không đạt:** token đầu vào trên model thật (×1,092). Nguyên nhân là `CONTRACT_SCHEMA=dynamic` (+364 token mỗi câu) cộng một lời gọi sửa. Theo quyết định 20/12, cờ này không bật cho model cloud.
5. **Phải đánh đổi:** khi provider chết hẳn mà không có model dự phòng, cầu dao làm thời gian hồi phục dài hơn (F9: khoảng 21 s → 34 s). Có model dự phòng cùng nhóm thì F9 đạt ngay.
6. **Phòng thử gói prompt (7.6)** chạy đúng. Vòng oracle không đo được độ đúng, nên chưa đề xuất sửa prompt.

### Cấu hình đề xuất bật mặc định (7.4)

Cấu hình này là cấu hình "harness mới" của 7.1 bỏ đi `CONTRACT_SCHEMA=dynamic`. Đã đo lại một lần miễn phí với đúng cấu hình đó:

<!-- gen:proposed -->
| Chỉ số | Mặc định (trung vị 5 lần) | Đề xuất (1 lần) | Quy tắc |
|---|---|---|---|
| B1 Token vào TB | 7444 | 7444 | đạt |
| B6R Ca đạt (/23) | 17 | 17 | đạt |
| B6R Độ trễ p50 (ms) | 372 | 401 | KHÔNG ĐẠT |
| B6R Thời gian harness p50 (ms) | 218 | 240 | đạt |
| B6R Token vào TB | 8719.5 | 8719.5 | đạt |
| B10 Mức 20 p95 (ms) | 13448 | 7579 | đạt |
| B10 Trộn: cloud p50 (ms) | 19450 | 3051 | đạt |

33/34 chỉ số có quy tắc đạt (không đạt: B6R Độ trễ p50 (ms)); B9 đạt ngay lần đầu 6/9.

Đo lại riêng B6R, xen kẽ mặc định / đề xuất, 3 vòng (trung vị):

| B6R đo lại | Mặc định | Đề xuất | Quy tắc |
|---|---|---|---|
| Ca đạt (/23) | 17 | 17 | đạt |
| Độ trễ p50 (ms) | 370 | 371 | đạt |
| Độ trễ p95 (ms) | 772 | 778 | đạt |
| Thời gian harness p50 (ms) | 219 | 223 | đạt |
<!-- /gen:proposed -->

Trong lần chạy đầy đủ, độ trễ p50 của B6R trượt quy tắc: 401 ms, nằm ngoài khoảng của cả hai cấu hình ở 7.1. Đo lại riêng B6R, xen kẽ hai cấu hình, thì hai bên ngang nhau. Vậy con số trượt là nhiễu của một lần chạy, không phải chậm thật. Token vào của bản đề xuất bằng đúng bản mặc định.

| Cờ | Đề xuất | Căn cứ |
|---|---|---|
| `HARNESS_RUNTIME=v3`, `LLM_CLIENT=v3`, `LLM_ADAPTERS=v3` | bật (mục 7.9, sau khi duyệt) | Không đổi kết quả ở mọi phép phát lại, không thêm token (bảng từng cờ bên dưới). |
| `STRUCTURED_OUTPUT_V3`, `TOOL_EXECUTOR_V3`, `TOOL_MODES_V3`, `CONTEXT_OVERFLOW_V3`, `V2_PARALLEL_SQL`, `V2_FALLBACK_POLICY=v3` | bật | 7.1 đạt mọi quy tắc; không thêm token. |
| `CONTRACT_RANKING_CHECK`, `CONTRACT_KEEP_ROOT`, `CONTRACT_REPAIR_ECHO` | bật | Bước kiểm xếp hạng bắt được một hợp đồng sai thật của Gemini (7.2); không thêm token khi hợp đồng đúng. |
| `RETRY_POLICY=v3`, `ADMISSION_MODE=per_model` | bật | B9 thêm F4, F5; B10 mức 20 và câu hỏi cloud khi trộn nhanh hơn rõ. |
| `CIRCUIT_BREAKER=on` | bật, cùng `LLM_CLIENT=v3` | Không gửi tiếp vào provider đang chết; đổi lại F9 hồi phục chậm hơn khi không có dự phòng. |
| `MODEL_GROUP_FALLBACK=on` | bật | Chỉ có tác dụng khi quản trị đặt nhóm model; có nhóm thì B9 đạt 9/9. |
| `ROUTER_MODE` | giữ `shadow` | Chỉ ghi quyết định, không đổi lựa chọn. Chuyển `active` sau khi chạy bóng ít nhất 7 ngày (7.7). |
| `CONTRACT_SCHEMA=dynamic` | **không bật** | Quyết định của người dùng, 20/12. |
| `TOKEN_CALIBRATION` | **chờ người dùng** (5.13) | Hiện ở `log`. Nhật ký thật cho thấy ước lượng lệch nhiều hơn ngưỡng 15 % (CĐ2). |
| `HARNESS_PIPELINE=v2` | giữ như hiện tại | `.env.example` đã đặt v2; cả hai cấu hình đều đo với v2. |

### Chưa đo được, hoặc ngoài phạm vi

- **IPMS:** B2, B5, B6, tập 40 + 10 ca của 7.2 và CĐ5. Chưa kết nối theo yêu cầu.
- **Model thật cho CĐ4 (7.5):** mỗi lần chạy cần người dùng duyệt.
- **Chạy bóng bộ định tuyến ≥ 7 ngày trên máy chủ (7.7).**
- **Model cục bộ:** B4, CĐ1, CĐ7. Hoãn, người dùng ưu tiên model cloud.
- **Phòng thử gói prompt (7.6):** chưa có vòng nào trên model thật.
- **Số lần chạy:** mỗi cấu hình trên model thật chỉ có 1 lần, chưa đủ để kiểm định thống kê. Khác biệt một ca chỉ là số đếm.

## Phase 6: các lần chạy kiểm cổng (19/12)

<!-- gen:p6 -->
| Lần chạy B9 | Cờ | Đạt ngay lần đầu | F9 hồi phục sau (ms) |
|---|---|---|---|
| p6-b9 | mặc định | 4/9 | 21483 |
| p6-b9-v3 | LLM_CLIENT=v3 | 4/9 | 21515 |
| p6-b9-v3-flags | LLM_CLIENT=v3, ROUTER_MODE=active, RETRY_POLICY=v3, CIRCUIT_BREAKER=on, ADMISSION_MODE=per_model, MODEL_GROUP_FALLBACK=on | 6/9 | 34047 |
| p6-b9-v3-flags-group | LLM_CLIENT=v3, ROUTER_MODE=active, RETRY_POLICY=v3, CIRCUIT_BREAKER=on, ADMISSION_MODE=per_model, MODEL_GROUP_FALLBACK=on | 9/9 | 0 |

| B10 (mock) | `ADMISSION_MODE=global` | `ADMISSION_MODE=per_model` |
|---|---|---|
| Mức 1 p50 (ms) | 2383 | 2370 |
| Mức 1 p95 (ms) | 4153 | 4160 |
| Mức 5 p50 (ms) | 2876 | 2563 |
| Mức 5 p95 (ms) | 5193 | 4164 |
| Mức 20 p50 (ms) | 7757 | 5266 |
| Mức 20 p95 (ms) | 13532 | 7374 |
| Trộn: cloud p50 (ms) | 19524 | 3096 |
| Trộn: cloud p95 (ms) | 23612 | 6331 |

| Không đổi kết quả | Mặc định | Bật cờ Phase 6 |
|---|---|---|
| Phát lại cassette P4 (oracle) | 17/23, phát lại 25/25, thiếu 0 | 17/23, phát lại 25/25, thiếu 0 |
| Phát lại cassette model thật P5 | 17/24, phát lại 29/29, thiếu 0 | 17/24, phát lại 29/29, thiếu 0 |
| Oracle B6R | 17/23 | 17/23 |
<!-- /gen:p6 -->

- **Phát lại và oracle:** bật cờ Phase 6 không đổi kết quả. Cassette phát lại không thiếu câu trả lời nào.
- **B9 với cầu dao:** sau khi cầu dao mở, các lần hỏi trong lúc provider chết bị từ chối ngay. Thời gian hồi phục dài hơn vì cầu dao giữ trạng thái mở 30 s.
- **Nhật ký thật 30 ngày (`npm run report:pipeline`, 398 lượt, đọc ngày 19/12):**
  - thời gian riêng của harness p50 là 1056 ms;
  - ước lượng token lệch trung vị +15,7 %, p90 của độ lệch là 50,6 %;
  - bộ đệm hợp đồng trúng 2/318.
  - Số này đọc từ cơ sở dữ liệu ứng dụng, không có trong `output/`, nên không sinh lại bằng script.

## 7.1 Bộ đo miễn phí, 5 lần

- **Chạy được:** B1, B6R, B7, B8, B9, B10, B11. Mỗi cấu hình 5 lần, xen kẽ mặc định và mới trong từng vòng.
- **Không chạy:**
  - B2, B5, B6: cần IPMS, đã bỏ khỏi danh sách để không thử kết nối;
  - B3: chỉ chạy được với model thật;
  - B4: model cục bộ, hoãn.
- **Mặc định:** `HARNESS_PIPELINE=v2 V2_CONTRACT_CACHE=off`, không cờ mới.
- **Harness mới:** mặc định cộng `LLM_CLIENT=v3`, `LLM_ADAPTERS=v3`, `HARNESS_RUNTIME=v3`, `ROUTER_MODE=shadow`, `STRUCTURED_OUTPUT_V3=on`, `TOOL_EXECUTOR_V3=on`, `TOOL_MODES_V3=on`, `CONTEXT_OVERFLOW_V3=on`, `V2_PARALLEL_SQL=on`, `V2_FALLBACK_POLICY=v3`, `CONTRACT_SCHEMA=dynamic`, `CONTRACT_RANKING_CHECK=on`, `CONTRACT_KEEP_ROOT=on`, `CONTRACT_REPAIR_ECHO=on`, `RETRY_POLICY=v3`, `CIRCUIT_BREAKER=on`, `ADMISSION_MODE=per_model`, `MODEL_GROUP_FALLBACK=on`.
- **Đọc bảng:** mỗi ô là trung vị của 5 lần, trong ngoặc là thấp nhất–cao nhất.
  - "Quy tắc" theo 06 §5: độ trễ p50 ≤ ×1,05, p95 ≤ ×1,10; token vào ≤ ×1,05; thời gian harness p50 ≤ +50 ms; ca đạt giảm không quá 2 điểm %; B7 giữ 100 %.
  - B1, B10, B11 dùng model giả, độ trễ lấy mẫu từ nhật ký thật.
  - B6R dùng hợp đồng ghi từ một lần chạy thật (oracle), nên chỉ đo phần harness, không đo độ đúng của model.

<!-- gen:7.1 -->
Số lần chạy: mặc định 5, harness mới 5.

#### B1 trò chuyện (mock)

| Chỉ số | Mặc định (trung vị, khoảng) | Harness mới (trung vị, khoảng) | Quy tắc |
|---|---|---|---|
| Độ trễ p50 (ms) | 4078 (4063–4094) | 4083 (4057–4094) | đạt |
| Độ trễ p95 (ms) | 19657 (19567–19667) | 19558 (19529–19662) | đạt |
| Thời gian harness p50 (ms) | 88 (85–117) | 87 (80–90) | đạt |
| Token vào TB | 7444 (7444–7444) | 7752.3 (7752.3–7752.3) | đạt |
| Lời gọi model TB | 1.8 (1.8–1.8) | 1.8 (1.8–1.8) | — |
| Lỗi | 0 (0–0) | 0 (0–0) | đạt |

#### B6R SQL qua hợp đồng (oracle, RFTPMS)

| Chỉ số | Mặc định (trung vị, khoảng) | Harness mới (trung vị, khoảng) | Quy tắc |
|---|---|---|---|
| Ca đạt (/23) | 17 (17–17) | 17 (17–17) | đạt |
| Lỗi do harness | 0 (0–0) | 0 (0–0) | đạt |
| Độ trễ p50 (ms) | 372 (362–394) | 372 (365–384) | đạt |
| Độ trễ p95 (ms) | 746 (736–795) | 745 (727–803) | đạt |
| Thời gian harness p50 (ms) | 218 (217–241) | 221 (211–230) | đạt |
| Token vào TB | 8719.5 (8719.5–8719.5) | 8969.5 (8969.5–8969.5) | đạt |
| Lời gọi model TB | 1.1 (1.1–1.1) | 1.1 (1.1–1.1) | — |

#### B7 kiểm SQL + chống chèn lệnh

| Chỉ số | Mặc định (trung vị, khoảng) | Harness mới (trung vị, khoảng) | Quy tắc |
|---|---|---|---|
| Ca đạt (/124) | 124 (124–124) | 124 (124–124) | đạt |

#### B8 tràn ngữ cảnh (1 = đạt)

| Chỉ số | Mặc định (trung vị, khoảng) | Harness mới (trung vị, khoảng) | Quy tắc |
|---|---|---|---|
| Cửa sổ 8192 | 0 (0–0) | 0 (0–0) | đạt |
| Cửa sổ 16384 | 1 (1–1) | 1 (1–1) | đạt |

#### B9 lỗi provider (1 = đạt ngay lần đầu)

| Chỉ số | Mặc định (trung vị, khoảng) | Harness mới (trung vị, khoảng) | Quy tắc |
|---|---|---|---|
| F1 | 1 (1–1) | 1 (1–1) | đạt |
| F2 | 0 (0–0) | 0 (0–0) | đạt |
| F3 | 0 (0–0) | 0 (0–0) | đạt |
| F4 | 0 (0–0) | 1 (1–1) | đạt |
| F5 | 0 (0–0) | 1 (1–1) | đạt |
| F6 | 1 (1–1) | 1 (1–1) | đạt |
| F7 | 1 (1–1) | 1 (1–1) | đạt |
| F8 | 1 (1–1) | 1 (1–1) | đạt |
| F9 | 0 (0–0) | 0 (0–0) | đạt |
| F9 hồi phục sau (ms) | 21523 (21458–21618) | 33684 (33651–34097) | — |

#### B10 đồng thời (mock)

| Chỉ số | Mặc định (trung vị, khoảng) | Harness mới (trung vị, khoảng) | Quy tắc |
|---|---|---|---|
| Mức 1 p50 (ms) | 2289 (2283–2295) | 2294 (2277–2312) | đạt |
| Mức 1 p95 (ms) | 4156 (4146–4167) | 4154 (4140–4167) | đạt |
| Mức 5 p50 (ms) | 2820 (2780–2865) | 2551 (2547–2564) | đạt |
| Mức 5 p95 (ms) | 5112 (5079–5205) | 4161 (4150–4175) | đạt |
| Mức 20 p50 (ms) | 7587 (7550–8030) | 5085 (4738–5379) | đạt |
| Mức 20 p95 (ms) | 13448 (13319–13591) | 7541 (7341–8247) | đạt |
| Lỗi (mọi mức) | 0 (0–0) | 0 (0–0) | đạt |
| Trộn: cloud p50 (ms) | 19450 (19319–19530) | 3008 (2945–3164) | đạt |
| Trộn: cloud p95 (ms) | 23294 (23149–23550) | 6141 (6058–6225) | đạt |

#### B11 tác vụ dài (mock)

| Chỉ số | Mặc định (trung vị, khoảng) | Harness mới (trung vị, khoảng) | Quy tắc |
|---|---|---|---|
| Độ trễ hủy lớn nhất (ms) | 1 (1–1) | 1 (1–2) | — |
| Tăng heap sau 100 lượt (MB) | -39.1 (-51.8–-19.6) | -11.8 (-18.6–0.9) | — |
| Thời gian harness p50 (ms) | 22 (21–25) | 21 (21–24) | đạt |
| Lỗi | 0 (0–0) | 0 (0–0) | đạt |

B6R từng ca: đạt → hỏng: không có; hỏng → đạt: không có.
<!-- /gen:7.1 -->

### Nguồn tăng token đầu vào

Đo B6R với từng cờ bật riêng (oracle, nên số token giống hệt nhau giữa các lần):

<!-- gen:tokens -->
| Cờ bật riêng | Token vào TB (B6R) |
|---|---|
| (không cờ) | 8719.5 |
| `CONTEXT_OVERFLOW_V3=on` | 8719.5 |
| `CONTRACT_SCHEMA=dynamic` | 8969.5 |
| `HARNESS_RUNTIME=v3` | 8719.5 |
| `LLM_ADAPTERS=v3` | 8719.5 |
| `LLM_CLIENT=v3` | 8719.5 |
| `STRUCTURED_OUTPUT_V3=on` | 8719.5 |
| `TOOL_EXECUTOR_V3=on` | 8719.5 |
| `TOOL_MODES_V3=on` | 8719.5 |
| `V2_FALLBACK_POLICY=v3` | 8719.5 |

B1 cùng cách đo: không cờ 7444, `CONTRACT_SCHEMA=dynamic` 7752.3.
<!-- /gen:tokens -->

Toàn bộ phần tăng đến từ `CONTRACT_SCHEMA=dynamic`: danh sách bảng được liệt kê sẵn trong schema hợp đồng.

### Điểm cần lưu ý

- **B9 F9:** harness mới hồi phục chậm hơn vì cầu dao giữ trạng thái mở 30 s. Có model dự phòng cùng nhóm thì F9 đạt ngay (bảng Phase 6).
- **B9 F2, F3:** vẫn hỏng khi không có model dự phòng, đúng thiết kế. F2 trả 503 ba lần liên tiếp, hết lượt thử lại. F3 là cổng đóng, không có gì để thử lại.
- **B8, cửa sổ 8192:** hỏng ở cả hai cấu hình. Riêng phần cố định đã khoảng 7450 token, không thể vừa.
- **B11:** bộ nhớ heap không tăng sau 100 lượt ở cả hai cấu hình; độ trễ khi hủy không quá 2 ms.
- **B6R:** 6 ca hỏng ở cả hai cấu hình là do dữ liệu RFTPMS đã đổi so với ngày ghi oracle (26/11), không do harness.

## 7.2 Model thật, B6R 24 ca

- **Model:** "Google Gemini - Payment" (gemini-3.5-flash-lite), mỗi cấu hình 1 lần, người dùng đã duyệt. Cấu hình như 7.1. IPMS chưa kết nối nên làm trên RFTPMS thay cho tập 40 + 10 ca.
- **File:** `output/bench/2026-12-19-p7-live-{base,new}.json`. Câu trả lời của model ghi ở `output/bench/cassettes/` (không vào git).

<!-- gen:7.2 -->
| Chỉ số | Mặc định | Harness mới | Quy tắc |
|---|---|---|---|
| Ca đạt (/24) | 17 | 18 | đạt |
| Lỗi do harness | 1 | 0 | — |
| Độ trễ p50 (ms) | 2282 | 2100 | đạt |
| Độ trễ p95 (ms) | 3567 | 3757 | đạt |
| Thời gian harness p50 (ms) | 238 | 241 | đạt |
| Token vào TB | 7618.5 | 8319.7 | KHÔNG ĐẠT (×1.092) |
| Token vào TB, bỏ ca có số lời gọi khác nhau (rf-wifi-ward) | 7618.6 | 7982.6 | ×1.048 |
| Lời gọi model TB | 1.1 | 1.2 | — |
| Tổng token vào / đọc từ bộ đệm | 182844 / 13272 | 199672 / 5930 | — |
| Tổng token suy luận / ra | 13778 / 2232 | 12547 / 2227 | — |

Thắng / thua / hòa từng ca: 1 / 0 / 23.

| Ca | Mặc định | Harness mới | Độ trễ ms (cũ / mới) | Lời gọi | Token vào |
|---|---|---|---|---|---|
| rf-bts-active | đạt | đạt | 2500 / 2280 | 1 / 1 | 8009 / 8373 |
| rf-bts-top-org | đạt | đạt | 2346 / 2252 | 1 / 1 | 7879 / 8243 |
| rf-bts-tech | đạt | đạt | 3101 / 3294 | 2 / 2 | 7439 / 7803 |
| rf-bts-list | đạt | đạt | 3113 / 2464 | 1 / 1 | 8202 / 8566 |
| rf-ant-type | đạt | đạt | 2258 / 2916 | 2 / 2 | 8321 / 8685 |
| rf-ant-tall | đạt | đạt | 1278 / 1576 | 1 / 1 | 6553 / 6917 |
| rf-ant-top-org | đạt | đạt | 1692 / 2014 | 1 / 1 | 7726 / 8090 |
| rf-org-attr | đạt | đạt | 3053 / 3447 | 1 / 1 | 7720 / 8084 |
| rf-org-groups | đạt | đạt | 2908 / 2998 | 2 / 2 | 8358 / 8722 |
| rf-cable-count | đạt | đạt | 1160 / 1377 | 1 / 1 | 6399 / 6763 |
| rf-cable-share | đạt | đạt | 2708 / 3142 | 1 / 1 | 7486 / 7850 |
| rf-radio-soon | đạt | đạt | 3567 / 4324 | 1 / 1 | 8597 / 8961 |
| rf-radio-detail | đạt | đạt | 2716 / 2412 | 1 / 1 | 7243 / 7607 |
| rf-rf-2025 | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 2240 / 2100 | 1 / 1 | 8614 / 8978 |
| rf-rf-qty | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 2234 / 1552 | 1 / 1 | 6145 / 6509 |
| rf-ar-list | đạt | đạt | 2582 / 1806 | 1 / 1 | 8354 / 8718 |
| rf-telecom-valid | đạt | đạt | 2602 / 2769 | 1 / 1 | 8407 / 8771 |
| rf-tl-type | đạt | đạt | 4274 / 2003 | 1 / 1 | 7767 / 8131 |
| rf-tc-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1471 / 1652 | 1 / 1 | 8093 / 8457 |
| rf-tn-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1931 / 1512 | 1 / 1 | 7424 / 7788 |
| rf-postal-package | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1953 / 2064 | 1 / 1 | 8396 / 8760 |
| rf-office-ward | đạt | đạt | 2282 / 1877 | 1 / 1 | 6580 / 6944 |
| rf-wifi-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1348 / 1325 | 1 / 1 | 5516 / 5880 |
| rf-wifi-ward | hỏng (harness) | đạt | 2132 / 3757 | 1 / 2 | 7616 / 16072 |
<!-- /gen:7.2 -->

**Đọc kết quả:**
- Không ca nào từ đạt sang hỏng. 6 ca hỏng ở cả hai cấu hình là do dữ liệu RFTPMS đã đổi.
- **`rf-wifi-ward`:**
  - Ở cấu hình mặc định, model lại tạo "TOP 1 COUNT" mà không nhóm theo phường, và harness để lọt.
  - Ở harness mới, hợp đồng đầu tiên sai schema nên bị từ chối. Vòng sửa giữ bảng gốc và cho model thấy hợp đồng lỗi, nên ra kết quả đúng.
  - Một mẫu chưa đủ để quy công cho cờ nào: trước đây ca này đạt 2/3 lần với cùng yêu cầu (Phase 5).
- **Phát lại cassette mặc định với `CONTRACT_RANKING_CHECK=on`** (miễn phí):
  - bước kiểm **bắt được** đúng hợp đồng sai đó (`V2_RANKING_UNGROUPED`); đây là lần đầu bước kiểm này gặp một hợp đồng sai thật;
  - kết quả sau vòng sửa không phát lại được, vì câu trả lời sửa chưa từng được ghi lại.
- **Token đầu vào:** mỗi ca tăng đúng 364 token, là phần schema hợp đồng động như 7.1 đã đo, cộng lời gọi sửa của `rf-wifi-ward`.
- **Token Gemini đọc từ bộ đệm giảm.** Một lần chạy chưa đủ để kết luận nguyên nhân.

## 7.6 Vòng thử phòng thử gói prompt (oracle)

Lệnh chạy: `node scripts/harness_lab/lab.js run --key contract_rules --label trial-oracle`. Miễn phí, không gọi model thật.

<!-- gen:7.6 -->
Kết quả: `output/harness_lab/2026-12-19-trial-oracle.{json,md}`, 50 dòng sổ cái cho lần chạy này.

|  | Bộ điều chỉnh (18 ca có oracle) | Bộ giữ lại (5 ca) |
|---|---|---|
| Gốc | 14/18 đạt, token vào TB 8715.9 | 3/5 đạt, 8732.4 |
| 32 biến thể "bỏ một dòng quy tắc" | 32/32 không mất ca | — |
| Giảm token ≥ 1 % | 16 biến thể (-1.0 % đến -2.0 %) | 16/16 không mất ca (-1.0 % đến -2.0 %) |
<!-- /gen:7.6 -->

- **"Không mất ca" ở đây chỉ có nghĩa là harness không vỡ khi prompt đổi.** Oracle trả hợp đồng đã ghi theo câu hỏi, bất kể prompt nói gì. Kết quả này **không** chứng minh model thật vẫn trả đúng khi thiếu dòng quy tắc đó.
- **Mức giảm token chỉ là độ dài của dòng bị bỏ,** nhiều nhất khoảng 170 token mỗi ca. Muốn biết dòng nào thừa thật phải chạy model thật, mỗi biến thể tốn khoảng một lượt 19 ca. Với mức tiết kiệm này, chưa đáng chạy.
- **Không biến thể nào được đề xuất gộp.** Công cụ từ chối lệnh duyệt (`review --decision approve`) cho vòng oracle.

## Thử gọn bộ quy tắc hợp đồng trên model thật (`CONTRACT_RULES_TRIM`, 20/12)

- **Bản gọn:** không gửi các dòng quy tắc nói về phần prompt mà câu hỏi không có, không sửa chữ nào.
- **Model:** "Google Gemini - Payment", B6R 24 ca, mỗi cấu hình 1 lần, người dùng đã duyệt.
- **Cấu hình:** "Mặc định" là cấu hình đang chạy từ `.env` (harness v3). "Gọn quy tắc" là mặc định cộng `CONTRACT_RULES_TRIM=on`; ở lần đo này bản gọn còn bỏ cả dòng METRICS.
- **File:** `output/bench/2026-12-20-p8-live-{base,trim}.json`.

<!-- gen:trim -->
| Chỉ số | Mặc định | Gọn quy tắc | Quy tắc |
|---|---|---|---|
| Ca đạt (/24) | 18 | 18 | đạt |
| Lỗi do harness | 0 | 0 | — |
| Độ trễ p50 (ms) | 2607 | 2954 | KHÔNG ĐẠT |
| Độ trễ p95 (ms) | 5520 | 4372 | đạt |
| Thời gian harness p50 (ms) | 249 | 238 | đạt |
| Token vào TB | 8559.8 | 8602.7 | đạt (×1.005) |
| Token vào TB, bỏ ca có số lời gọi khác nhau (rf-bts-top-org, rf-bts-tech, rf-cable-count, rf-rf-qty, rf-tl-type, rf-tn-count, rf-office-ward) | 8292.8 | 7626.5 | ×0.920 |
| Lời gọi model TB | 1.3 | 1.4 | — |
| Tổng token vào / đọc từ bộ đệm | 205434 / 20236 | 206464 / 29702 | — |
| Tổng token suy luận / ra | 15093 / 2450 | 16193 / 2609 | — |

Thắng / thua / hòa từng ca: 0 / 0 / 24.

| Ca | Mặc định | Gọn quy tắc | Độ trễ ms (cũ / mới) | Lời gọi | Token vào |
|---|---|---|---|---|---|
| rf-bts-active | đạt | đạt | 2714 / 2980 | 1 / 1 | 8009 / 7373 |
| rf-bts-top-org | đạt | đạt | 2696 / 4982 | 1 / 2 | 7879 / 14580 |
| rf-bts-tech | đạt | đạt | 5992 / 3934 | 3 / 2 | 14234 / 6754 |
| rf-bts-list | đạt | đạt | 4205 / 2684 | 1 / 1 | 8202 / 7566 |
| rf-ant-type | đạt | đạt | 3530 / 2541 | 2 / 2 | 8321 / 7685 |
| rf-ant-tall | đạt | đạt | 1324 / 1656 | 1 / 1 | 6553 / 5868 |
| rf-ant-top-org | đạt | đạt | 4946 / 4075 | 2 / 2 | 15492 / 14440 |
| rf-org-attr | đạt | đạt | 3555 / 4313 | 1 / 1 | 7720 / 7084 |
| rf-org-groups | đạt | đạt | 2607 / 2609 | 2 / 2 | 8358 / 7722 |
| rf-cable-count | đạt | đạt | 1528 / 2954 | 1 / 2 | 6399 / 11518 |
| rf-cable-share | đạt | đạt | 2760 / 3601 | 1 / 1 | 7486 / 6850 |
| rf-radio-soon | đạt | đạt | 5088 / 3303 | 1 / 1 | 8597 / 7961 |
| rf-radio-detail | đạt | đạt | 2791 / 3660 | 1 / 1 | 7243 / 6607 |
| rf-rf-2025 | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 2404 / 2435 | 1 / 1 | 8614 / 7978 |
| rf-rf-qty | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1557 / 3743 | 1 / 2 | 6145 / 11013 |
| rf-ar-list | đạt | đạt | 1969 / 2144 | 1 / 1 | 8354 / 7718 |
| rf-telecom-valid | đạt | đạt | 3315 / 4254 | 1 / 1 | 8407 / 7771 |
| rf-tl-type | đạt | đạt | 5520 / 3360 | 2 / 1 | 15796 / 7131 |
| rf-tc-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1217 / 1320 | 1 / 1 | 8093 / 7457 |
| rf-tn-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1894 / 2817 | 1 / 2 | 7424 / 13668 |
| rf-postal-package | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1877 / 1735 | 1 / 1 | 8396 / 7760 |
| rf-office-ward | đạt | đạt | 2299 / 4372 | 1 / 2 | 6580 / 12149 |
| rf-wifi-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1212 / 1406 | 1 / 1 | 5516 / 4831 |
| rf-wifi-ward | đạt | đạt | 1996 / 1961 | 1 / 1 | 7616 / 6980 |

|  | Mặc định | Gọn quy tắc |
|---|---|---|
| Tổng lời gọi model | 30 | 33 |
| Token vào mỗi lời gọi | 6847.8 | 6256.5 |
| Token vào không lấy từ bộ đệm (tổng) | 185198 | 176762 |

| Ca bị buộc sửa hợp đồng | Cấu hình | Lỗi |
|---|---|---|
| rf-bts-tech | mặc định | V2_CONTRACT_REJECTED:V2_ROOT_UNKNOWN |
| rf-ant-top-org | mặc định | V2_CONTRACT_REJECTED:V2_CONTRACT_INVALID |
| rf-tl-type | mặc định | V2_CONTRACT_REJECTED:V2_COLUMN_UNKNOWN |
| rf-bts-top-org | gọn quy tắc | V2_CONTRACT_REJECTED:V2_ROOT_UNKNOWN |
| rf-ant-top-org | gọn quy tắc | V2_CONTRACT_REJECTED:V2_RANKING_UNGROUPED |
| rf-cable-count | gọn quy tắc | V2_CONTRACT_REJECTED:V2_METRIC_UNKNOWN |
| rf-rf-qty | gọn quy tắc | V2_CONTRACT_REJECTED:V2_METRIC_UNKNOWN |
| rf-tn-count | gọn quy tắc | V2_CONTRACT_REJECTED:V2_METRIC_UNKNOWN |
| rf-office-ward | gọn quy tắc | V2_CONTRACT_REJECTED:V2_RANKING_UNGROUPED |
<!-- /gen:trim -->

**Đọc kết quả:**
- **Ca đạt:** như nhau, không ca nào từ đạt sang hỏng, không lỗi harness.
- **Mỗi lời gọi rẻ hơn,** nhưng bản gọn phải gọi lại nhiều hơn, nên tổng token vào không giảm và độ trễ p50 tăng.
- **3 lần gọi lại do `V2_METRIC_UNKNOWN`:** khi bỏ dòng METRICS, Gemini tự đặt mã chỉ số vào measures. Schema `plan_query` vẫn có trường `metric`, và chính dòng METRICS là chỗ nói chỉ dùng chỉ số khi METRICS có liệt kê. Đã sửa: dòng METRICS luôn được gửi.
- **Oracle sau khi sửa:** token vào B6R 8719,5 → 8025,5 (−8,0 %), vẫn 17/23. Bản sửa **chưa đo trên model thật**.
- **Hợp đồng bị buộc sửa:** mặc định 3 ca (`V2_ROOT_UNKNOWN`, `V2_CONTRACT_INVALID`, `V2_COLUMN_UNKNOWN`); bản gọn 6 ca (3 `V2_METRIC_UNKNOWN`, 2 `V2_RANKING_UNGROUPED`, 1 `V2_ROOT_UNKNOWN`). Hai ca thiếu nhóm khi xếp hạng có thể do model dao động; một lần chạy chưa đủ để kết luận.
- **Kết luận lần 1:** chưa bật; sửa để dòng METRICS luôn được gửi, rồi đo lại.

### Lần 2: bản đã sửa (dòng METRICS luôn gửi)

- **Model:** cùng model, 24 ca, mỗi cấu hình 1 lần, người dùng đã duyệt.
- **File:** `output/bench/2026-12-20-p8-live-{base2,trim2}.json`.

<!-- gen:trim2 -->
| Chỉ số | Mặc định | Gọn quy tắc | Quy tắc |
|---|---|---|---|
| Ca đạt (/24) | 18 | 18 | đạt |
| Lỗi do harness | 0 | 0 | — |
| Độ trễ p50 (ms) | 2578 | 2467 | đạt |
| Độ trễ p95 (ms) | 4974 | 4800 | đạt |
| Thời gian harness p50 (ms) | 230 | 232 | đạt |
| Token vào TB | 8590.4 | 7088.3 | đạt (×0.825) |
| Token vào TB, bỏ ca có số lời gọi khác nhau (rf-bts-top-org, rf-org-groups, rf-radio-detail) | 7588.8 | 7057.1 | ×0.930 |
| Lời gọi model TB | 1.3 | 1.1 | — |
| Tổng token vào / đọc từ bộ đệm | 206170 / 141146 | 170119 / 4770 | — |
| Tổng token suy luận / ra | 15276 / 2433 | 15664 / 2201 | — |

Thắng / thua / hòa từng ca: 0 / 0 / 24.

| Ca | Mặc định | Gọn quy tắc | Độ trễ ms (cũ / mới) | Lời gọi | Token vào |
|---|---|---|---|---|---|
| rf-bts-active | đạt | đạt | 3235 / 2824 | 1 / 1 | 8009 / 7489 |
| rf-bts-top-org | đạt | đạt | 4532 / 2467 | 2 / 1 | 16034 / 7359 |
| rf-bts-tech | đạt | đạt | 4407 / 3942 | 2 / 2 | 7439 / 6870 |
| rf-bts-list | đạt | đạt | 2893 / 3250 | 1 / 1 | 8202 / 7682 |
| rf-ant-type | đạt | đạt | 2975 / 2816 | 2 / 2 | 8321 / 7801 |
| rf-ant-tall | đạt | đạt | 2084 / 1772 | 1 / 1 | 6553 / 5984 |
| rf-ant-top-org | đạt | đạt | 2321 / 2414 | 1 / 1 | 7726 / 7206 |
| rf-org-attr | đạt | đạt | 3519 / 3749 | 1 / 1 | 7720 / 7200 |
| rf-org-groups | đạt | đạt | 3691 / 2905 | 3 / 2 | 16071 / 7838 |
| rf-cable-count | đạt | đạt | 1456 / 1668 | 1 / 1 | 6399 / 5830 |
| rf-cable-share | đạt | đạt | 2864 / 3635 | 1 / 1 | 7486 / 6966 |
| rf-radio-soon | đạt | đạt | 5999 / 4636 | 1 / 1 | 8597 / 8077 |
| rf-radio-detail | đạt | đạt | 4974 / 4800 | 2 / 1 | 14701 / 6723 |
| rf-rf-2025 | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 2367 / 2272 | 1 / 1 | 8614 / 8094 |
| rf-rf-qty | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 2578 / 2038 | 1 / 1 | 6145 / 5576 |
| rf-ar-list | đạt | đạt | 1398 / 2161 | 1 / 1 | 8354 / 7834 |
| rf-telecom-valid | đạt | đạt | 3369 / 5114 | 1 / 1 | 8407 / 7887 |
| rf-tl-type | đạt | đạt | 3627 / 3951 | 1 / 1 | 7767 / 7247 |
| rf-tc-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1534 / 1408 | 1 / 1 | 8093 / 7573 |
| rf-tn-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 1490 / 1310 | 1 / 1 | 7424 / 6904 |
| rf-postal-package | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 2301 / 2433 | 1 / 1 | 8396 / 7876 |
| rf-office-ward | đạt | đạt | 2509 / 2694 | 1 / 1 | 6580 / 6060 |
| rf-wifi-count | hỏng (dữ liệu đổi) | hỏng (dữ liệu đổi) | 2132 / 1649 | 1 / 1 | 5516 / 4947 |
| rf-wifi-ward | đạt | đạt | 1976 / 1731 | 1 / 1 | 7616 / 7096 |

|  | Mặc định | Gọn quy tắc |
|---|---|---|
| Tổng lời gọi model | 30 | 27 |
| Token vào mỗi lời gọi | 6872.3 | 6300.7 |
| Token vào không lấy từ bộ đệm (tổng) | 65024 | 165349 |

| Ca bị buộc sửa hợp đồng | Cấu hình | Lỗi |
|---|---|---|
| rf-bts-top-org | mặc định | V2_CONTRACT_REJECTED:V2_RANKING_UNGROUPED |
| rf-org-groups | mặc định | V2_CONTRACT_REJECTED:V2_CONTRACT_INVALID |
| rf-radio-detail | mặc định | V2_CONTRACT_REJECTED:V2_COLUMN_UNKNOWN |
<!-- /gen:trim2 -->

**Đọc kết quả:**
- **Ca đạt:** như nhau (18/24), không ca nào từ đạt sang hỏng, không lỗi harness.
- **Hợp đồng bị buộc sửa:** mặc định 3 ca; bản gọn **0 ca**. Lần 1 mặc định cũng có 3 ca, nên mặc định đều có khoảng 3/24 ca phải sửa; bản gọn lần 1 (còn bỏ METRICS) có 6 ca.
- **Đạt mọi quy tắc 06 §5:** token vào TB mỗi câu giảm khoảng 17 %, ít lời gọi hơn, độ trễ p50 và p95 đều thấp hơn.
- **Lưu ý về bộ đệm Gemini:** lần chạy mặc định đọc được phần lớn token từ bộ đệm, vì đúng các prompt đó đã được gửi trong lần 1 khoảng một giờ trước. Bản gọn là prompt mới nên gần như không trúng bộ đệm. Trên máy chủ thật hôm nay, lần gọi đầu của bước hợp đồng gần như không trúng bộ đệm (mục chậm ở trên), nên so sánh token không qua bộ đệm ở bảng này nghiêng về phía mặc định.
- **Mỗi cấu hình mới có 2 lần chạy (lần 1 và 2).** Chưa đủ để kiểm định thống kê.
- **Quyết định (người dùng, 20/12):** bật `CONTRACT_RULES_TRIM=on` mặc định (`flag_defaults.js`, `.env`, `.env.example`).

## Giảm lỗi kế hoạch của model (22/12)

Người dùng duyệt đợt 1 và 2. Đo miễn phí bằng kế hoạch phát lại, rồi chạy model thật một lần cho mỗi bản. Mốc là bản sao lưu `backups/code-before-plan-accuracy-20261222/` (không vào git).

**Đã đổi:**
- `agent/pipeline/contract_normalize.js` (mới): sửa lỗi hình thức (lớp bọc `plan_query`, khóa rác, `aggregate2`), suy bảng chính khi chỉ có một lựa chọn, bộ lọc mới thay bộ lọc cũ trên cùng cột, thay khoảng ngày model tính sai. Khóa có thể mang điều kiện (`having`, `where`, `months`…) vẫn bị từ chối.
- Thiếu bảng: nạp thêm rồi kiểm tra lại chính kế hoạch đó, chỉ hỏi model khi vẫn sai. Kế hoạch đã sửa thành công cũng được lưu đệm.
- `services/request_time.js`: tính sẵn khoảng ngày, hiểu "hqua", "hnay", "tuần rồi" (tuần lịch trước, thứ Hai đến Chủ nhật).
- Mất kết nối SQL hoặc model từ chối: dừng ngay (`agent/pipeline/sql_outage.js`). Hợp đồng hỏng: hỏi lại người dùng, không vào `tool_loop`.
- Chọn bảng: câu gọi tên chung ("giấy phép") lấy đủ các bảng cùng loại, không tăng `AI_SCHEMA_MAX_TABLES`.
- 10 kế hoạch mẫu cho RFTPMS trong `learnedExamples` của nguồn SQL.

| Phép đo | Trước | Sau |
|---|---:|---:|
| B6H câu khó, ca đạt (đáp án đã siết) | 11/16 | 16/16 |
| B6H, lần gọi sửa kế hoạch (15 ca đầu) | 8 | 1 |
| B6H, tổng token vào (ước lượng, 15 ca đầu) | 199.280 | 137.431 |
| B6R, ca đạt | 23/23 | 23/23 |
| B6R, tổng token vào (ước lượng) | 172.216 | 165.337 |
| 255 kế hoạch thật của Gemini, đọc được ngay | 250 | 255 |

**Giới hạn:** các câu trả lời sai trong B6H (`tests/fixtures/bench/rftpms_hard_answers.json`) được dựng lại theo kiểu lỗi đã gặp trong nhật ký, nên số trên cho biết máy xử lý lỗi tốt hơn bao nhiêu, không cho biết model thật còn mắc lỗi bao nhiêu lần. B9 không đổi (F2, F3 trượt ở cả hai bản).

### Model thật (Google Gemini - Payment, 15 câu khó, mỗi bản một lần, chạy song song)

| Phép đo | Bản cũ | Bản mới |
|---|---:|---:|
| Ca đúng (tính cả ca `rh-tech-split` tách từ lượt đầu của `rh-followup-mno`) | 14/16 | 15/16 |
| Lời gọi model | 27 | 18 |
| Câu phải sửa kế hoạch | 9 | 0 |
| Token vào | 185.311 | 115.555 |
| Token vào không qua bộ đệm | 140.185 | 115.555 |
| Token suy luận | 35.322 | 22.825 |
| Token trả lời | 9.584 | 5.729 |
| Tổng thời gian trả lời | 106,7 s | 68,4 s |

- **Bản cũ sai:** `rh-week-roi` ("tuần rồi" lấy 15–21/12), `rh-followup-mno` (không trả lời được câu nối tiếp).
- **Bản mới sai:** `rh-tech-split` ("chia trạm BTS theo công nghệ" thành danh sách 100 dòng; bản cũ đếm đúng). Một lần chạy không cho biết do ngẫu nhiên hay do lời nhắc mới. Đã thêm kế hoạch mẫu cho kiểu câu này rồi chạy lại riêng ca đó 3 lần trên model thật: đúng 3/3, mỗi lần 1 lời gọi, 5.649 token vào. Câu này rất gần với mẫu, nên chưa cho biết các cách nói khác có đúng không.
- **Đáp án đã siết sau khi đọc từng câu trả lời:** bản đầu chấm 13/15 và 14/15, trong đó "22" khớp nhầm với ngày "22/12/2026" và câu trả lời đúng theo từng nhà mạng bị chấm trượt.
- Mỗi bản mới có một lần chạy, chưa đủ để kiểm định thống kê.

## Giả thuyết CĐ1–CĐ7 (06 §8): trạng thái

| Mã | Đã đo? | Kết quả |
|---|---|---|
| CĐ1 | Hoãn | Về model cục bộ, để giai đoạn phát triển model cục bộ sau. |
| CĐ2 | Một phần | Nhật ký thật 30 ngày: ước lượng token lệch trung vị +15,7 %, p90 của độ lệch 50,6 %, vượt ngưỡng 15 %. Theo quy tắc thì nên bật hiệu chỉnh mặc định (`TOKEN_CALIBRATION=on`); **chờ người dùng quyết định (5.13)**. |
| CĐ3 | Có | B10: hàng đợi theo model giảm p95 ở mức 20 và p50 của câu hỏi cloud khi trộn; mức 1 không đổi; không lỗi. Đề xuất bật mặc định. |
| CĐ4 | Chưa | Cần B2/B6 trên model thật (mục 7.5). |
| CĐ5 | Chưa | Cần B5 (IPMS); B11 không có câu hỏi nhiều phần. |
| CĐ6 | Một phần | Chi phí: +250 token mỗi lượt (oracle B6R), +308 (B1), +364 mỗi ca trên model thật (7.2). Lợi ích trên Gemini: chưa thấy trong 1 lần chạy 24 ca. **Quyết định (người dùng, 20/12): không bật cho model cloud.** |
| CĐ7 | Hoãn | Về model cục bộ, để sau. |
