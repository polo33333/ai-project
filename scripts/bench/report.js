'use strict';

// One-page HTML report of a benchmark result (output/bench/<date>-<label>.html). Plain HTML,
// no scripts or outside files, so it opens anywhere. Numbers are shown as measured; a group
// that was not run says why. Usage numbers from a mock model are estimates and marked so.

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const ms = value => (Number.isFinite(value) ? `${Math.round(value).toLocaleString('vi-VN')} ms` : '–');
const num = value => (Number.isFinite(value) ? value.toLocaleString('vi-VN') : '–');
const pct = value => (Number.isFinite(value) ? `${Math.round(value * 1000) / 10}%` : '–');

function table(headers, rows) {
  if (!rows.length) return '<p class="muted">Không có dòng nào.</p>';
  return `<table><thead><tr>${headers.map(header => `<th>${escape(header)}</th>`).join('')}</tr></thead><tbody>${
    rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
const stat = summary => summary && summary.n ? `${ms(summary.p50)} / ${ms(summary.p95)}` : '–';
const MODE = { mock: 'Model giả (độ trễ lấy từ nhật ký thật)', oracle: 'Model oracle (hợp đồng đã ghi từ lần chạy thật đạt)', fault: 'Bơm lỗi provider', suite: 'Bộ kiểm thử có sẵn', live: 'Model thật' };

function summaryBlock(summary) {
  if (!summary) return '';
  return table(['Lượt', 'Tổng thời gian p50 / p95', 'Chữ đầu tiên p50 / p95', 'Thời gian model p50 / p95', 'Thời gian SQL p50 / p95', 'Thời gian harness p50 / p95', 'Số lần gọi model p50', 'Lỗi'],
    [[num(summary.turns), stat(summary.latencyMs), stat(summary.ttftMs), stat(summary.modelMs), stat(summary.sqlMs), stat(summary.harnessMs),
      num(summary.modelCalls?.p50), summary.errors ? `<b class="bad">${summary.errors}</b> ${escape(summary.errorCodes.map(([code, count]) => `${code}×${count}`).join(', '))}` : '0']]);
}
function resourcesBlock(resources) {
  if (!resources) return '';
  return `<p class="muted">Tài nguyên tiến trình: RSS đỉnh ${num(resources.rssPeakMb)} MB, heap đỉnh ${num(resources.heapPeakMb)} MB, CPU ${pct(resources.cpuShare)} của thời gian chạy, độ trễ vòng sự kiện p95 ${num(resources.eventLoopP95Ms)} ms (tối đa ${num(resources.eventLoopMaxMs)} ms).</p>`;
}

function groupBody(name, group) {
  if (group.status === 'skipped') return `<p class="muted">Không chạy: ${escape(group.reason)}.</p>`;
  if (group.status === 'error') return `<p class="bad">Lỗi khi chạy nhóm: ${escape(group.error)}</p><pre>${escape(group.stack)}</pre>`;
  const parts = [`<p class="muted">${escape(MODE[group.mode] || group.mode)}${group.pinnedNow ? ` · thời điểm cố định ${escape(group.pinnedNow)}` : ''}${group.durationMs ? ` · chạy ${Math.round(group.durationMs / 1000)} giây` : ''}</p>`];
  if (group.suites) parts.push(table(['Bộ', 'Số test', 'Đạt', 'Hỏng', 'Bỏ qua', 'Thời gian'], group.suites.map(suite =>
    [escape(suite.name), num(suite.tests), num(suite.pass), suite.fail ? `<b class="bad">${suite.fail}</b>` : '0', num(suite.skipped), ms(suite.durationMs)])));
  if (group.accuracy !== undefined) {
    parts.push(`<p><b>${group.passed}/${group.cases}</b> ca đạt (${pct(group.accuracy)})${group.harnessFailures ? ` · do harness hỏng: <b>${group.harnessFailures.length}</b>${group.harnessFailures.length ? ` (${escape(group.harnessFailures.join(', '))})` : ''}` : group.failedIds?.length ? ` · hỏng: ${escape(group.failedIds.join(', '))}` : ''}${
      group.dataChanged?.length ? ` · <span class="muted">SQL giống hệt lần ghi nhưng số khác vì dữ liệu nguồn đã đổi: ${escape(group.dataChanged.join(', '))}</span>` : ''}${
      group.skipped?.length ? ` · không chạy được: ${escape(group.skipped.map(item => `${item.id} (${item.reason})`).join(', '))}` : ''}</p>`);
    if (group.oracle) parts.push(`<p class="muted">Oracle trả hợp đồng ${group.oracle.hits} lần, không khớp câu hỏi ${group.oracle.misses} lần, tổng ${group.oracle.modelRequests} lượt gọi model.</p>`);
  }
  if (group.summary) parts.push(summaryBlock(group.summary));
  if (group.runs) parts.push(table(['Cửa sổ ngữ cảnh', 'Đạt', 'Trạng thái', 'Lỗi', 'Thời gian', 'Token gửi', 'Bước ngữ cảnh'], group.runs.map(run =>
    [num(run.contextWindow), run.passed ? 'có' : '<b class="bad">không</b>', escape(run.status), escape(run.error || ''), ms(run.latencyMs), num(run.inputTokens), escape((run.contextSteps || []).join(', '))])));
  if (group.tokenEstimate) {
    const rows = ['cloud', 'local'].filter(kind => group.tokenEstimate[kind]).map(kind => {
      const drift = group.tokenEstimate[kind];
      return [kind === 'cloud' ? 'Đám mây' : 'Cục bộ', num(drift.n), `${drift.actualOverEstimate.p10} / ${drift.actualOverEstimate.p50} / ${drift.actualOverEstimate.p90}`, `${pct(drift.absoluteError.p50)} / ${pct(drift.absoluteError.p90)}`, pct(drift.shareOver15Percent)];
    });
    parts.push('<h4>Sai số ước lượng token (từ nhật ký thật)</h4>', table(['Loại model', 'Số lần gọi', 'Thật ÷ ước lượng p10 / p50 / p90', 'Sai số tuyệt đối p50 / p90', 'Tỉ lệ lệch quá 15%'], rows));
  }
  if (group.scenarios) parts.push(table(['Kịch bản', 'Lần đầu đạt', 'Thời gian', 'Trạng thái / lỗi', 'Gọi model', 'Hồi phục', 'Yêu cầu tới model', 'Proxy'], group.scenarios.map(item =>
    [escape(item.scenario), item.firstAttempt.passed ? 'có' : '<b class="bad">không</b>', ms(item.firstAttempt.latencyMs), escape([item.firstAttempt.status, item.firstAttempt.error].filter(Boolean).join(' · ')),
      num(item.firstAttempt.modelCalls), item.recovered ? `có (${item.attempts.length} lần hỏi)` : '<b class="bad">không</b>', num(item.upstreamRequests), escape((item.proxyOutcomes || []).join(', '))])));
  if (group.levels) {
    parts.push(table(['Đồng thời', 'Yêu cầu', 'Thông lượng /giây', 'Thời gian p50 / p95', 'Harness p50 / p95', 'Lỗi', 'Độ trễ vòng sự kiện p95'], group.levels.map(level =>
      [num(level.concurrency), num(level.requests), num(level.throughputPerSec), stat(level.latencyMs), stat(level.harnessMs), level.errors ? `<b class="bad">${level.errors}</b> ${escape(level.errorCodes.join(', '))}` : '0', `${num(level.resources?.eventLoopP95Ms)} ms`])));
    if (group.mixed) parts.push(`<h4>Trộn ${group.mixed.localRequests} yêu cầu model cục bộ chậm (${ms(group.mixed.localLatencyMs)}) với ${group.mixed.cloudRequests} yêu cầu đám mây</h4>`,
      table(['Loại', 'Thời gian p50 / p95', 'Tối đa', 'Lỗi'], [
        ['Đám mây', stat(group.mixed.cloud.latencyMs), ms(group.mixed.cloud.latencyMs.max), group.mixed.cloud.errors ? `<b class="bad">${group.mixed.cloud.errors}</b> ${escape(group.mixed.cloud.errorCodes.join(', '))}` : '0'],
        ['Cục bộ', stat(group.mixed.local.latencyMs), ms(group.mixed.local.latencyMs.max), group.mixed.local.errors ? `<b class="bad">${group.mixed.local.errors}</b> ${escape(group.mixed.local.errorCodes.join(', '))}` : '0']]));
  }
  if (group.cancellations) parts.push(table(['Hủy sau', 'Trả về sau', 'Độ trễ hủy', 'Trạng thái', 'Lỗi', 'Gọi model'], group.cancellations.map(item =>
    [ms(item.cancelAtMs), ms(item.returnedAfterMs), item.finishedBeforeCancel ? 'xong trước khi hủy' : ms(item.cancelLatencyMs), escape(item.status), escape(item.error || ''), num(item.modelCalls)])));
  if (group.sequential) {
    const seq = group.sequential;
    parts.push(`<p>${num(seq.turns)} lượt liên tiếp: heap ${num(seq.before.heapMb)} → ${num(seq.after.heapMb)} MB (${seq.heapGrowthMb >= 0 ? '+' : ''}${num(seq.heapGrowthMb)}), RSS ${num(seq.before.rssMb)} → ${num(seq.after.rssMb)} MB${seq.gcAvailable ? '' : ' <span class="muted">(chạy không có --expose-gc: số heap kém tin cậy)</span>'}. Thời gian 10 lượt đầu p50 ${ms(seq.firstTenLatencyMs.p50)}, 10 lượt cuối p50 ${ms(seq.lastTenLatencyMs.p50)}. Lỗi: ${num(seq.errors)}.</p>`);
  }
  parts.push(resourcesBlock(group.resources));
  return parts.join('\n');
}

function render(result) {
  const groups = Object.entries(result.groups || {});
  const overview = table(['Nhóm', 'Tên', 'Trạng thái', 'Kết quả chính'], groups.map(([name, group]) => [escape(name), escape(group.title), escape(group.status),
    escape(group.status !== 'ran' ? (group.reason || group.error || '') : group.accuracy !== undefined ? `${group.passed}/${group.cases} đạt` : group.suites ? group.suites.map(suite => `${suite.name} ${suite.pass}/${suite.tests}`).join(', ')
      : group.scenarios ? `${group.scenarios.filter(item => item.firstAttempt.passed).length}/${group.scenarios.length} kịch bản đạt ngay lần đầu` : group.levels ? `p95 ở mức đồng thời cao nhất ${ms(group.levels.at(-1)?.latencyMs?.p95)}`
        : group.runs ? `${group.runs.filter(run => run.passed).length}/${group.runs.length} cửa sổ đạt` : group.summary ? `harness p50 ${ms(group.summary.harnessMs.p50)}` : '')]));
  return `<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><title>Benchmark harness · ${escape(result.label)}</title>
<style>
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:1100px;margin:24px auto;padding:0 16px;color:#1f2328;background:#fff}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 6px;border-bottom:1px solid #d0d7de;padding-bottom:4px}h4{margin:14px 0 4px;font-size:14px}
table{border-collapse:collapse;width:100%;margin:6px 0 10px;font-size:13px}th,td{border:1px solid #d0d7de;padding:4px 8px;text-align:left;vertical-align:top}th{background:#f6f8fa;font-weight:600}
.muted{color:#656d76}.bad{color:#cf222e}pre{background:#f6f8fa;padding:8px;overflow:auto;font-size:12px}
@media (prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}th{background:#161b22}th,td{border-color:#30363d}.muted{color:#8d96a0}.bad{color:#ff7b72}pre{background:#161b22}h2{border-color:#30363d}}
</style></head><body>
<h1>Benchmark harness · ${escape(result.label)}</h1>
<p class="muted">Lần chạy ${escape(result.runId)} · ${escape(result.startedAt)} → ${escape(result.finishedAt)} · commit ${escape(result.commit || '?')} · nguồn SQL ${escape(result.source || 'mặc định')} · pipeline ${escape(result.harnessPipeline)} · Node ${escape(result.node)} · ${escape(result.platform)}${result.live ? ' · <b>model thật</b>' : ' · không gọi model thật'}</p>
<p class="muted">Thời gian harness = tổng thời gian lượt trừ thời gian gọi model, SQL và công cụ bên ngoài. Số token của model giả là ước lượng (ký tự ÷ 3,2), không phải số của nhà cung cấp.${result.oracleRun ? ` Oracle lấy từ ${escape(result.oracleRun.file)} (${num(result.oracleRun.cases)} ca đạt).` : ''}</p>
<h2>Tổng quan</h2>
${overview}
${groups.map(([name, group]) => `<h2>${escape(name)} · ${escape(group.title)}</h2>\n${groupBody(name, group)}`).join('\n')}
</body></html>
`;
}

module.exports = { render };
