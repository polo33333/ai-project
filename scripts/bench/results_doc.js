'use strict';

// Checklist 7.8: the tables of docs/harness-upgrade/11-benchmark-results.md come from the
// result files, never from typing. Each table sits between <!-- gen:NAME --> and
// <!-- /gen:NAME --> and is rebuilt here from output/bench/ and output/harness_lab/.
//
//   node scripts/bench/results_doc.js --check   exit 1 when a table differs from its files
//   node scripts/bench/results_doc.js --write   rewrite the tables in place (text outside the markers is kept)
//
// The result files are not in git (output/ is ignored): run this on the machine that holds them.

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const BENCH = path.join(root, 'output', 'bench');
const LAB = path.join(root, 'output', 'harness_lab');
const DOC = path.join(root, 'docs', 'harness-upgrade', '11-benchmark-results.md');
const DATE = '2026-12-19';   // the day the Phase 6–7 runs were made (UTC file names)

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// A run by its label: the latest file of that label (a run can end past midnight UTC).
const bench = label => {
  const name = fs.readdirSync(BENCH).filter(file => file.endsWith(`-${label}.json`) && /^\d{4}-\d{2}-\d{2}-/.test(file) && file.slice(11) === `${label}.json`).sort().at(-1);
  if (!name) throw new Error(`No result file for ${label} in output/bench`);
  return read(path.join(BENCH, name));
};
const series = kind => fs.readdirSync(BENCH).filter(name => new RegExp(`^${DATE}-p7-${kind}-\\d\\.json$`).test(name)).sort().map(name => read(path.join(BENCH, name)));

const median = values => { const v = values.filter(Number.isFinite).sort((a, b) => a - b); if (!v.length) return null; const m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
const range = values => { const v = values.filter(Number.isFinite); return v.length ? [Math.min(...v), Math.max(...v)] : null; };
const fmt = v => (v === null || v === undefined ? '—' : Number.isInteger(v) ? String(v) : v.toFixed(1));
const ratioText = v => `×${v.toFixed(3)}`;
const mean = values => values.length ? +(values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1) : null;
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n');

// 06 §5, "not worse".
const RULE = { ratio: limit => (a, b) => b <= a * limit, plus: limit => (a, b) => b <= a + limit, atLeast: drop => (a, b) => b >= a - drop,
  same: (a, b) => b >= a, noMore: (a, b) => b <= a };
const verdict = (rule, a, b) => (rule && a !== null && b !== null ? (rule(a, b) ? 'đạt' : 'KHÔNG ĐẠT') : '—');

const g = name => run => run.groups[name];
const b9first = id => run => (g('B9')(run).scenarios.find(item => item.scenario === id)?.firstAttempt.passed ? 1 : 0);
const f9recovery = run => g('B9')(run).scenarios.find(item => item.scenario === 'F9').attempts.find(item => item.passed)?.atMs ?? null;
const b10 = (level, field) => run => g('B10')(run).levels.find(item => item.concurrency === level).latencyMs[field];

// ── 7.1: five free runs per configuration ────────────────────────────────────
function metrics71() {
  return [
    { group: 'B1 trò chuyện (mock)', rows: [
      ['Độ trễ p50 (ms)', r => g('B1')(r).summary.latencyMs.p50, RULE.ratio(1.05)],
      ['Độ trễ p95 (ms)', r => g('B1')(r).summary.latencyMs.p95, RULE.ratio(1.10)],
      ['Thời gian harness p50 (ms)', r => g('B1')(r).summary.harnessMs.p50, RULE.plus(50)],
      ['Token vào TB', r => g('B1')(r).summary.inputTokens.mean, RULE.ratio(1.05)],
      ['Lời gọi model TB', r => g('B1')(r).summary.modelCalls.mean],
      ['Lỗi', r => g('B1')(r).summary.errors, RULE.noMore]] },
    { group: 'B6R SQL qua hợp đồng (oracle, RFTPMS)', rows: [
      ['Ca đạt (/23)', r => g('B6R')(r).passed, RULE.atLeast(23 * 0.02)],
      ['Lỗi do harness', r => g('B6R')(r).harnessFailures.length, RULE.noMore],
      ['Độ trễ p50 (ms)', r => g('B6R')(r).summary.latencyMs.p50, RULE.ratio(1.05)],
      ['Độ trễ p95 (ms)', r => g('B6R')(r).summary.latencyMs.p95, RULE.ratio(1.10)],
      ['Thời gian harness p50 (ms)', r => g('B6R')(r).summary.harnessMs.p50, RULE.plus(50)],
      ['Token vào TB', r => g('B6R')(r).summary.inputTokens.mean, RULE.ratio(1.05)],
      ['Lời gọi model TB', r => g('B6R')(r).summary.modelCalls.mean]] },
    { group: 'B7 kiểm SQL + chống chèn lệnh', rows: [
      ['Ca đạt (/124)', r => g('B7')(r).suites.reduce((sum, item) => sum + item.pass, 0), RULE.same]] },
    { group: 'B8 tràn ngữ cảnh (1 = đạt)', rows: [8192, 16384].map(window =>
      [`Cửa sổ ${window}`, r => (g('B8')(r).runs.find(item => item.contextWindow === window)?.passed ? 1 : 0), RULE.same]) },
    { group: 'B9 lỗi provider (1 = đạt ngay lần đầu)', rows: [
      ...['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9'].map(id => [id, b9first(id), RULE.same]),
      ['F9 hồi phục sau (ms)', f9recovery]] },
    { group: 'B10 đồng thời (mock)', rows: [
      ...[1, 5, 20].flatMap(level => [[`Mức ${level} p50 (ms)`, b10(level, 'p50'), RULE.ratio(1.05)], [`Mức ${level} p95 (ms)`, b10(level, 'p95'), RULE.ratio(1.10)]]),
      ['Lỗi (mọi mức)', r => g('B10')(r).levels.reduce((sum, item) => sum + item.errors, 0) + g('B10')(r).mixed.cloud.errors, RULE.noMore],
      ['Trộn: cloud p50 (ms)', r => g('B10')(r).mixed.cloud.latencyMs.p50, RULE.ratio(1.05)],
      ['Trộn: cloud p95 (ms)', r => g('B10')(r).mixed.cloud.latencyMs.p95, RULE.ratio(1.10)]] },
    { group: 'B11 tác vụ dài (mock)', rows: [
      ['Độ trễ hủy lớn nhất (ms)', r => Math.max(...g('B11')(r).cancellations.map(item => item.cancelLatencyMs))],
      ['Tăng heap sau 100 lượt (MB)', r => g('B11')(r).sequential.heapGrowthMb],
      ['Thời gian harness p50 (ms)', r => g('B11')(r).sequential.harnessMs.p50, RULE.plus(50)],
      ['Lỗi', r => g('B11')(r).sequential.errors, RULE.noMore]] }];
}

function compute71() {
  const base = series('base'), next = series('new');
  if (!base.length || base.length !== next.length) throw new Error(`7.1 needs as many p7-base-N as p7-new-N runs (${base.length}/${next.length})`);
  const pick = (runs, fn) => runs.map(run => { try { return fn(run); } catch { return null; } });
  const sections = metrics71().map(section => ({ group: section.group, rows: section.rows.map(([label, fn, rule]) => {
    const a = pick(base, fn), b = pick(next, fn), ma = median(a), mb = median(b);
    return { label, base: ma, baseRange: range(a), next: mb, nextRange: range(b), verdict: verdict(rule, ma, mb), ruled: Boolean(rule) };
  }) }));
  const states = runs => { const map = new Map(); for (const run of runs) for (const item of g('B6R')(run).results || []) map.set(item.id, [...(map.get(item.id) || []), Boolean(item.passed)]); return map; };
  const sb = states(base), sn = states(next);
  const lost = [...sb].filter(([id, list]) => list.every(Boolean) && (sn.get(id) || []).some(value => !value)).map(([id]) => id);
  const gained = [...sb].filter(([id, list]) => list.some(value => !value) && (sn.get(id) || []).length && sn.get(id).every(Boolean)).map(([id]) => id);
  return { base, next, sections, lost, gained };
}

function block71() {
  const { base, next, sections, lost, gained } = compute71();
  const range2 = r => (r ? `${fmt(r[0])}–${fmt(r[1])}` : '—');
  return [`Số lần chạy: mặc định ${base.length}, harness mới ${next.length}.`,
    ...sections.map(section => `#### ${section.group}\n\n${table(['Chỉ số', 'Mặc định (trung vị, khoảng)', 'Harness mới (trung vị, khoảng)', 'Quy tắc'],
      section.rows.map(row => [row.label, `${fmt(row.base)} (${range2(row.baseRange)})`, `${fmt(row.next)} (${range2(row.nextRange)})`, row.verdict]))}`),
    `B6R từng ca: đạt → hỏng: ${lost.join(', ') || 'không có'}; hỏng → đạt: ${gained.join(', ') || 'không có'}.`].join('\n\n');
}

// ── the proposed defaults (7.4): the new configuration without CONTRACT_SCHEMA=dynamic ──
// One free run (p7-proposed-1), read against the median of the five default runs of 7.1.
function blockProposed() {
  const { base } = compute71();
  const run = bench('p7-proposed-1');
  const rows = [];
  let failed = 0, ruled = 0;
  for (const section of metrics71()) for (const [label, fn, rule] of section.rows) {
    if (!rule) continue;
    let value = null; try { value = fn(run); } catch { /* group missing */ }
    const ma = median(base.map(item => { try { return fn(item); } catch { return null; } }));
    const result = verdict(rule, ma, value);
    ruled++; if (result === 'KHÔNG ĐẠT') failed++;
    rows.push([`${section.group.split(' ')[0]} ${label}`, fmt(ma), fmt(value), result]);
  }
  const keep = ['B1 Token vào TB', 'B6R Ca đạt (/23)', 'B6R Token vào TB', 'B6R Thời gian harness p50 (ms)', 'B10 Mức 20 p95 (ms)', 'B10 Trộn: cloud p50 (ms)'];
  const failures = rows.filter(row => row[3] === 'KHÔNG ĐẠT');
  const shown = rows.filter(row => keep.includes(row[0]) || row[3] === 'KHÔNG ĐẠT');
  const b9 = run.groups.B9.scenarios;
  // A rule missed in this single run is measured again: B6R alone, default and proposed in turn (p7-recheck-*).
  const recheck = kind => fs.readdirSync(BENCH).filter(name => new RegExp(`-p7-recheck-${kind}-\\d\\.json$`).test(name)).sort().map(name => read(path.join(BENCH, name)).groups.B6R);
  const rb = recheck('base'), rp = recheck('prop');
  const again = rb.length && rb.length === rp.length ? [
    ['Ca đạt (/23)', item => item.passed, RULE.atLeast(23 * 0.02)],
    ['Độ trễ p50 (ms)', item => item.summary.latencyMs.p50, RULE.ratio(1.05)],
    ['Độ trễ p95 (ms)', item => item.summary.latencyMs.p95, RULE.ratio(1.10)],
    ['Thời gian harness p50 (ms)', item => item.summary.harnessMs.p50, RULE.plus(50)]]
    .map(([label, fn, rule]) => { const a = median(rb.map(fn)), b = median(rp.map(fn)); return [label, fmt(a), fmt(b), verdict(rule, a, b)]; }) : null;
  const recheckText = again ? `\n\nĐo lại riêng B6R, xen kẽ mặc định / đề xuất, ${rb.length} vòng (trung vị):\n\n${table(['B6R đo lại', 'Mặc định', 'Đề xuất', 'Quy tắc'], again)}` : '';
  return `${table(['Chỉ số', 'Mặc định (trung vị 5 lần)', 'Đề xuất (1 lần)', 'Quy tắc'], shown)}\n\n${ruled - failed}/${ruled} chỉ số có quy tắc đạt${failures.length ? ` (không đạt: ${failures.map(row => row[0]).join(', ')})` : ''}; B9 đạt ngay lần đầu ${b9.filter(item => item.firstAttempt.passed).length}/${b9.length}.${recheckText}`;
}

// ── where the extra input tokens come from: one flag at a time ───────────────
function blockTokens() {
  const files = fs.readdirSync(BENCH).filter(name => new RegExp(`^${DATE}-p7-tok-.+\\.json$`).test(name)).sort();
  const nameOf = label => {
    const rest = label.replace(/^p7-tok-/, '');
    if (rest === 'none') return '(không cờ)';
    const at = rest.lastIndexOf('-');
    return `\`${rest.slice(0, at).toUpperCase()}=${rest.slice(at + 1)}\``;
  };
  const rows = files.map(name => read(path.join(BENCH, name))).map(run => [nameOf(run.label), fmt(run.groups.B6R.summary.inputTokens.mean)])
    .sort((a, b) => (a[0] === '(không cờ)' ? -1 : b[0] === '(không cờ)' ? 1 : 0));
  const b1 = label => bench(label).groups.B1.summary.inputTokens.mean;
  return `${table(['Cờ bật riêng', 'Token vào TB (B6R)'], rows)}\n\nB1 cùng cách đo: không cờ ${fmt(b1('p7-tokb1-none'))}, \`CONTRACT_SCHEMA=dynamic\` ${fmt(b1('p7-tokb1-contract_schema-dynamic'))}.`;
}

// ── 7.2: one live run per configuration ──────────────────────────────────────
function compute72(baseLabel = 'p7-live-base', newLabel = 'p7-live-new') {
  const base = bench(baseLabel).groups.B6R, next = bench(newLabel).groups.B6R;
  const byId = group => new Map(group.results.filter(item => !item.round).map(item => [item.id, item]));
  const a = byId(base), b = byId(next);
  const ids = [...a.keys()].filter(id => b.has(id));
  const last = item => item.turns.at(-1);
  const wins = ids.filter(id => !a.get(id).passed && b.get(id).passed), losses = ids.filter(id => a.get(id).passed && !b.get(id).passed);
  // Cases where the two runs made a different number of calls (a repair in one of them): the token rule read without them.
  const repaired = ids.filter(id => last(b.get(id)).modelCalls !== last(a.get(id)).modelCalls);
  const tokensWithout = (map, skip) => mean(ids.filter(id => !skip.includes(id)).map(id => last(map.get(id)).inputTokens));
  return { base, next, ids, a, b, last, wins, losses, repaired, tokensWithout, tokenRatio: next.summary.inputTokens.mean / base.summary.inputTokens.mean };
}

function block72(baseLabel, newLabel, newName = 'Harness mới') {
  const { base, next, ids, a, b, last, wins, losses, repaired, tokensWithout, tokenRatio } = compute72(baseLabel, newLabel);
  const row = (label, fa, rule) => { const va = fa(base), vb = fa(next); return [label, fmt(va), fmt(vb), rule ? verdict(rule, va, vb) : '—']; };
  const tokenRow = ['Token vào TB', fmt(base.summary.inputTokens.mean), fmt(next.summary.inputTokens.mean), tokenRatio <= 1.05 ? `đạt (${ratioText(tokenRatio)})` : `KHÔNG ĐẠT (${ratioText(tokenRatio)})`];
  const wa = tokensWithout(a, repaired), wb = tokensWithout(b, repaired);
  const rows = [
    row(`Ca đạt (/${ids.length})`, group => group.passed, RULE.atLeast(ids.length * 0.02)),
    row('Lỗi do harness', group => group.harnessFailures.length),
    row('Độ trễ p50 (ms)', group => group.summary.latencyMs.p50, RULE.ratio(1.05)),
    row('Độ trễ p95 (ms)', group => group.summary.latencyMs.p95, RULE.ratio(1.10)),
    row('Thời gian harness p50 (ms)', group => group.summary.harnessMs.p50, RULE.plus(50)),
    tokenRow,
    [`Token vào TB, bỏ ca có số lời gọi khác nhau (${repaired.join(', ') || 'không có'})`, fmt(wa), fmt(wb), ratioText(wb / wa)],
    row('Lời gọi model TB', group => group.summary.modelCalls.mean),
    ['Tổng token vào / đọc từ bộ đệm', `${base.tokens.input} / ${base.tokens.cachedInput}`, `${next.tokens.input} / ${next.tokens.cachedInput}`, '—'],
    ['Tổng token suy luận / ra', `${base.tokens.reasoning} / ${base.tokens.output}`, `${next.tokens.reasoning} / ${next.tokens.output}`, '—']];
  const state = item => (item.passed ? 'đạt' : item.cause === 'data_changed' ? 'hỏng (dữ liệu đổi)' : item.cause === 'harness' ? 'hỏng (harness)' : `hỏng (${item.cause || '?'})`);
  const cases = ids.map(id => { const x = a.get(id), y = b.get(id); return [id, state(x), state(y), `${last(x).latencyMs} / ${last(y).latencyMs}`, `${last(x).modelCalls} / ${last(y).modelCalls}`, `${last(x).inputTokens} / ${last(y).inputTokens}`]; });
  return [table(['Chỉ số', 'Mặc định', newName, 'Quy tắc'], rows),
    `Thắng / thua / hòa từng ca: ${wins.length} / ${losses.length} / ${ids.length - wins.length - losses.length}.`,
    table(['Ca', 'Mặc định', newName, 'Độ trễ ms (cũ / mới)', 'Lời gọi', 'Token vào'], cases)].join('\n\n');
}

// ── Phase 6 gate runs ────────────────────────────────────────────────────────
function blockP6() {
  const flagsOf = run => Object.entries(run.flags || {}).filter(([name, value]) => value && !['HARNESS_PIPELINE', 'V2_CONTRACT_CACHE'].includes(name)).map(([name, value]) => `${name}=${value}`).join(', ') || 'mặc định';
  const b9 = ['p6-b9', 'p6-b9-v3', 'p6-b9-v3-flags', 'p6-b9-v3-flags-group'].map(label => {
    const run = bench(label), scenarios = run.groups.B9.scenarios;
    const backup = scenarios.some(item => (item.attempts || []).some(attempt => (attempt.p6 || []).some(step => step.type === 'ROUTE_CHAIN' && step.mode === 'model_group')));
    return [label, flagsOf(run) + (backup ? ' + model dự phòng cùng nhóm' : ''), `${scenarios.filter(item => item.firstAttempt.passed).length}/${scenarios.length}`, fmt(f9recovery(run))];
  });
  const global = bench('p6-b10-global').groups.B10, perModel = bench('p6-b10-permodel').groups.B10;
  const level = (group, c, field) => group.levels.find(item => item.concurrency === c).latencyMs[field];
  const b10 = [[1, 'p50'], [1, 'p95'], [5, 'p50'], [5, 'p95'], [20, 'p50'], [20, 'p95']].map(([c, field]) => [`Mức ${c} ${field} (ms)`, fmt(level(global, c, field)), fmt(level(perModel, c, field))])
    .concat([['Trộn: cloud p50 (ms)', fmt(global.mixed.cloud.latencyMs.p50), fmt(perModel.mixed.cloud.latencyMs.p50)], ['Trộn: cloud p95 (ms)', fmt(global.mixed.cloud.latencyMs.p95), fmt(perModel.mixed.cloud.latencyMs.p95)]]);
  const replay = [['p6-replay-p4', 'p6-replay-p4-flags', 'Phát lại cassette P4 (oracle)'], ['p6-replay-live', 'p6-replay-live-flags', 'Phát lại cassette model thật P5'], ['p6-oracle', 'p6-oracle-flags', 'Oracle B6R']]
    .map(([off, on, name]) => { const x = bench(off).groups.B6R, y = bench(on).groups.B6R; const cassette = group => (group.cassette ? `, phát lại ${group.cassette.replayed}/${group.cassette.entries}, thiếu ${group.cassette.missing}` : '');
      return [name, `${x.passed}/${x.cases}${cassette(x)}`, `${y.passed}/${y.cases}${cassette(y)}`]; });
  return [table(['Lần chạy B9', 'Cờ', 'Đạt ngay lần đầu', 'F9 hồi phục sau (ms)'], b9),
    table(['B10 (mock)', '`ADMISSION_MODE=global`', '`ADMISSION_MODE=per_model`'], b10),
    table(['Không đổi kết quả', 'Mặc định', 'Bật cờ Phase 6'], replay)].join('\n\n');
}

// ── 7.6: prompt lab trial ────────────────────────────────────────────────────
function block76() {
  const file = fs.readdirSync(LAB).filter(name => /-trial-oracle\.json$/.test(name)).sort().at(-1);
  const report = read(path.join(LAB, file));
  const done = report.results.filter(item => !item.skipped);
  const kept = done.filter(item => item.decision.keep);
  const pct = values => { const v = values.filter(Number.isFinite); return v.length ? `${(Math.max(...v) * 100).toFixed(1)} % đến ${(Math.min(...v) * 100).toFixed(1)} %` : '—'; };
  const ledger = fs.existsSync(path.join(LAB, 'ledger.jsonl')) ? fs.readFileSync(path.join(LAB, 'ledger.jsonl'), 'utf8').split('\n').filter(line => line.includes(report.runId)).length : 0;
  return `Kết quả: \`output/harness_lab/${file.replace(/\.json$/, '')}.{json,md}\`, ${ledger} dòng sổ cái cho lần chạy này.\n\n${table(['', `Bộ điều chỉnh (${report.baseline.total} ca có oracle)`, `Bộ giữ lại (${report.holdoutBase?.total ?? 0} ca)`], [
    ['Gốc', `${report.baseline.passed}/${report.baseline.total} đạt, token vào TB ${fmt(report.baseline.inputTokensMean)}`, report.holdoutBase ? `${report.holdoutBase.passed}/${report.holdoutBase.total} đạt, ${fmt(report.holdoutBase.inputTokensMean)}` : '—'],
    [`${done.length} biến thể "bỏ một dòng quy tắc"`, `${done.filter(item => !item.comparison.lost.length).length}/${done.length} không mất ca`, '—'],
    ['Giảm token ≥ 1 %', `${kept.length} biến thể (${pct(kept.map(item => item.comparison.tokenChange))})`,
      `${kept.filter(item => item.holdout?.comparison && !item.holdout.comparison.lost.length).length}/${kept.length} không mất ca (${pct(kept.map(item => item.holdout?.comparison?.tokenChange))})`]])}`;
}

// ── summary for the reviewer ─────────────────────────────────────────────────
function blockSummary() {
  const { sections, lost } = compute71();
  const find = (group, label) => sections.find(section => section.group.startsWith(group)).rows.find(row => row.label === label);
  const r71 = [['B6R', 'Ca đạt (/23)'], ['B1', 'Token vào TB'], ['B6R', 'Token vào TB'], ['B1', 'Thời gian harness p50 (ms)'], ['B10', 'Mức 20 p95 (ms)'], ['B10', 'Trộn: cloud p50 (ms)']]
    .map(([group, label]) => { const row = find(group, label); return [`7.1 ${group}: ${label}`, fmt(row.base), fmt(row.next), row.verdict]; });
  const failed = sections.flatMap(section => section.rows.filter(row => row.verdict === 'KHÔNG ĐẠT').map(row => `${section.group.split(' ')[0]} ${row.label}`));
  const live = compute72();
  const r72 = [[`7.2 ca đạt (/${live.ids.length})`, live.base.passed, live.next.passed, verdict(RULE.atLeast(live.ids.length * 0.02), live.base.passed, live.next.passed)],
    ['7.2 độ trễ p50 (ms)', live.base.summary.latencyMs.p50, live.next.summary.latencyMs.p50, verdict(RULE.ratio(1.05), live.base.summary.latencyMs.p50, live.next.summary.latencyMs.p50)],
    ['7.2 độ trễ p95 (ms)', live.base.summary.latencyMs.p95, live.next.summary.latencyMs.p95, verdict(RULE.ratio(1.10), live.base.summary.latencyMs.p95, live.next.summary.latencyMs.p95)],
    ['7.2 thời gian harness p50 (ms)', live.base.summary.harnessMs.p50, live.next.summary.harnessMs.p50, verdict(RULE.plus(50), live.base.summary.harnessMs.p50, live.next.summary.harnessMs.p50)],
    ['7.2 token vào TB', live.base.summary.inputTokens.mean, live.next.summary.inputTokens.mean, live.tokenRatio <= 1.05 ? `đạt (${ratioText(live.tokenRatio)})` : `KHÔNG ĐẠT (${ratioText(live.tokenRatio)})`]]
    .map(row => [row[0], fmt(row[1]), fmt(row[2]), row[3]]);
  const total = sections.reduce((sum, section) => sum + section.rows.filter(row => row.ruled).length, 0);
  return `${table(['Chỉ số', 'Mặc định', 'Harness mới', 'Quy tắc'], [...r71, ...r72])}\n\n7.1: ${total - failed.length}/${total} chỉ số có quy tắc đạt${failed.length ? ` (không đạt: ${failed.join(', ')})` : ''}; B6R đạt → hỏng: ${lost.length}. 7.2: thắng / thua ${live.wins.length} / ${live.losses.length}.`;
}

// ── CONTRACT_RULES_TRIM on a real model (p8-live-base / p8-live-trim) ─────────
function blockTrim(baseLabel = 'p8-live-base', newLabel = 'p8-live-trim') {
  const { base, next, a, b, last, ids } = compute72(baseLabel, newLabel);
  const calls = map => ids.reduce((sum, id) => sum + last(map.get(id)).modelCalls, 0);
  const perCall = (group, map) => fmt(+(group.tokens.input / calls(map)).toFixed(1));
  const repairs = (map, name) => ids.filter(id => (last(map.get(id)).v2Failures || []).some(code => code.startsWith('V2_CONTRACT_REJECTED')))
    .map(id => [id, name, (last(map.get(id)).v2Failures || []).join(', ') || '—']);
  const fresh = group => group.tokens.input - group.tokens.cachedInput;
  return [block72(baseLabel, newLabel, 'Gọn quy tắc'),
    table(['', 'Mặc định', 'Gọn quy tắc'], [['Tổng lời gọi model', String(calls(a)), String(calls(b))], ['Token vào mỗi lời gọi', perCall(base, a), perCall(next, b)], ['Token vào không lấy từ bộ đệm (tổng)', String(fresh(base)), String(fresh(next))]]),
    table(['Ca bị buộc sửa hợp đồng', 'Cấu hình', 'Lỗi'], [...repairs(a, 'mặc định'), ...repairs(b, 'gọn quy tắc')])].join('\n\n');
}

const BLOCKS = { summary: blockSummary, proposed: blockProposed, p6: blockP6, '7.1': block71, tokens: blockTokens, '7.2': () => block72(), '7.6': block76, trim: () => blockTrim(), trim2: () => blockTrim('p8-live-base2', 'p8-live-trim2') };

function render(text) {
  const changed = [];
  const out = text.replace(/<!-- gen:([\w.]+) -->\n[\s\S]*?<!-- \/gen:\1 -->/g, (whole, name) => {
    if (!BLOCKS[name]) throw new Error(`Unknown block: ${name}`);
    const next = `<!-- gen:${name} -->\n${BLOCKS[name]()}\n<!-- /gen:${name} -->`;
    if (next !== whole) changed.push(name);
    return next;
  });
  const present = [...text.matchAll(/<!-- gen:([\w.]+) -->/g)].map(match => match[1]);
  return { out, changed, missing: Object.keys(BLOCKS).filter(name => !present.includes(name)) };
}

if (require.main === module) {
  const raw = fs.readFileSync(DOC, 'utf8');
  const crlf = raw.includes('\r\n');
  const { out, changed, missing } = render(raw.replace(/\r\n/g, '\n'));
  if (missing.length) process.stdout.write(`Not in the document: ${missing.join(', ')}\n`);
  if (process.argv.includes('--write')) {
    fs.writeFileSync(DOC, crlf ? out.replace(/\n/g, '\r\n') : out);
    process.stdout.write(changed.length ? `Rewrote: ${changed.join(', ')}\n` : 'Already up to date.\n');
  } else {
    process.stdout.write(changed.length ? `Differs from the result files: ${changed.join(', ')}\n` : 'Every table matches its result files.\n');
    if (changed.length || missing.length) process.exitCode = 1;
  }
}

module.exports = { render, BLOCKS };
