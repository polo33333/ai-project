'use strict';

// Offline prompt lab (checklist 7.6, docs/harness-upgrade/05 §6). Never edits the prompt pack:
// it proposes variants, runs them, writes a report and a ledger line per run; a person decides.
//
//   node scripts/harness_lab/lab.js variants --key contract_rules [--generator ablate]
//   node scripts/harness_lab/lab.js run --key contract_rules [--variants id,id | --limit 5] --label trial
//        oracle (default, free): only "does not break the harness" + input tokens; picks are candidates
//        live: --live --provider <id> --confirm-live --max-cost-usd 0.50 --price-in X --price-out Y (USD/1M)
//   node scripts/harness_lab/lab.js review --report <file.json> --variant <id> --decision approve|reject --reviewer <name> [--note ...]
//   node scripts/harness_lab/lab.js ledger
//
// Output: output/harness_lab/ (variants/, runs/, <date>-<label>.{json,md}, ledger.jsonl). Bench
// sessions are removed by the bench itself; the benchmark's own rules (oracle pinning, no real
// provider unless --live) apply unchanged.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('./lib');

const root = path.resolve(__dirname, '../..');
const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help';
const args = Object.fromEntries(argv.reduce((pairs, value, index, list) =>
  value.startsWith('--') ? [...pairs, [value.slice(2), list[index + 1]?.startsWith('--') ? true : list[index + 1] ?? true]] : pairs, []));
const OUT = path.join(root, 'output', 'harness_lab');
const LEDGER = path.join(OUT, 'ledger.jsonl');
const GEMINI_PAYMENT = '374b5858-2cf4-4eac-9bd6-72d0686d372c';

const today = () => new Date().toISOString().slice(0, 10);
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2)); };
const ledger = entry => { fs.mkdirSync(OUT, { recursive: true }); fs.appendFileSync(LEDGER, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`); };
const commit = () => { const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }); return result.status === 0 ? result.stdout.trim() : null; };

function caseIds() {
  const spec = require(path.join(root, 'tests/fixtures/bench/groups.json')).datasets.rftpms;
  return JSON.parse(fs.readFileSync(path.join(root, spec.cases), 'utf8')).cases.map(item => item.id);
}

function variantsFor(key) {
  const text = require(path.join(root, 'src/backend/harness_profiles')).prompt(key);
  const generated = (args.generator || 'ablate') === 'ablate' ? lib.ablate(key, text) : [];
  // Hand-written variants: output/harness_lab/variants/<id>.json { id, key, description, text }.
  const dir = path.join(OUT, 'variants');
  const manual = fs.existsSync(dir) ? fs.readdirSync(dir).filter(file => file.endsWith('.json')).map(file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')))
    .filter(item => item.key === key && item.generator !== 'ablate') : [];
  return [...generated, ...manual].map(item => ({ ...item, fingerprint: lib.fingerprint(item) }));
}

// One bench run of B6R on the given cases, with the variant's text when there is one.
function bench({ label, cases, variant, live }) {
  const env = { ...process.env, HARNESS_PIPELINE: 'v2', V2_CONTRACT_CACHE: 'off' };
  delete env.HARNESS_PROMPT_OVERRIDES;
  if (variant) {
    const file = path.join(OUT, 'runs', `${label}.overrides.json`);
    write(file, { [variant.key]: variant.text });
    env.HARNESS_PROMPT_OVERRIDES = file;
  }
  const benchArgs = ['scripts/bench/run.js', '--groups', 'B6R', '--cases', cases.join(','), '--label', label, '--out-dir', path.relative(root, path.join(OUT, 'runs'))];
  if (live) benchArgs.push('--live', '--provider', live.provider, '--confirm-live');
  const result = spawnSync(process.execPath, benchArgs, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`bench failed (${label}): ${String(result.stderr || result.stdout).slice(-600)}`);
  const file = fs.readdirSync(path.join(OUT, 'runs')).filter(name => name.endsWith(`-${label}.json`)).sort().at(-1);
  return lib.outcome(JSON.parse(fs.readFileSync(path.join(OUT, 'runs', file), 'utf8')));
}

function run() {
  const key = String(args.key || 'contract_rules');
  const mode = args.live ? 'live' : 'oracle';
  let live = null, prices = null;
  const cap = Number(args['max-cost-usd']);
  if (mode === 'live') {
    // A real model costs money: explicit confirmation, a provider, prices and a cap are all required.
    if (!args['confirm-live']) throw new Error('Live mode needs --confirm-live (the user approves each live run).');
    if (!args.provider) throw new Error('Live mode needs --provider.');
    if (String(args.provider) !== GEMINI_PAYMENT && !args['any-provider']) throw new Error('Live lab runs use "Google Gemini - Payment" only (pass --any-provider to override on purpose).');
    if (!(cap > 0)) throw new Error('Live mode needs --max-cost-usd > 0.');
    prices = { priceIn: Number(args['price-in']), priceOut: Number(args['price-out']), priceCached: Number(args['price-cached'] ?? args['price-in']) };
    if (!(prices.priceIn >= 0 && prices.priceOut >= 0) || !Number.isFinite(prices.priceIn) || !Number.isFinite(prices.priceOut)) throw new Error('Live mode needs --price-in and --price-out (USD per 1M tokens).');
    live = { provider: String(args.provider) };
  }
  const all = variantsFor(key);
  const chosen = args.variants ? all.filter(item => String(args.variants).split(',').includes(item.id)) : all.slice(0, Number(args.limit) || all.length);
  if (!chosen.length) throw new Error(`No variant for ${key}.`);
  const { tune, holdout } = lib.split(caseIds());
  const label = String(args.label || 'lab').replace(/[^\w.-]/g, '_');
  const stamp = `${label}-${Date.now()}`;
  const runId = `lab-${stamp}`;
  let spent = 0;
  const spend = (outcome, what) => {
    const usd = mode === 'live' ? lib.cost(outcome.tokens, prices) : 0;
    spent += usd || 0;
    return usd;
  };
  const log = (...parts) => process.stdout.write(`${parts.join(' ')}\n`);
  log(`Lab ${runId}: ${mode}, ${chosen.length} variant(s) of ${key}; tuning ${tune.length} cases, held-out ${holdout.length}.`);

  const baseline = bench({ label: `${stamp}-base-tune`, cases: tune, live });
  const baseCost = spend(baseline);
  ledger({ runId, mode, kind: 'baseline', set: 'tune', key, cases: tune.length, passed: baseline.passed, inputTokensMean: baseline.inputTokensMean, usd: baseCost, commit: commit() });
  log(`  baseline (tuning): ${baseline.passed}/${baseline.total}, input tokens mean ${baseline.inputTokensMean}`);
  const results = [];
  for (const variant of chosen) {
    if (mode === 'live' && !lib.withinCap({ spent, estimate: baseCost, cap })) { log(`  cap reached ($${spent.toFixed(4)} of $${cap}): stopped before ${variant.id}`); results.push({ variant, skipped: 'cost_cap' }); continue; }
    const outcome = bench({ label: `${stamp}-${variant.id}`, cases: tune, variant, live });
    const usd = spend(outcome);
    const comparison = lib.compare(baseline, outcome);
    const decision = lib.verdict(comparison, { mode, minSaving: Number(args['min-saving'] ?? 0.01) });
    ledger({ runId, mode, kind: 'variant', set: 'tune', key, variant: variant.id, fingerprint: variant.fingerprint, passed: outcome.passed, inputTokensMean: outcome.inputTokensMean,
      lost: comparison.lost, gained: comparison.gained, tokenChange: comparison.tokenChange, status: decision.status, usd });
    log(`  ${variant.id}: ${outcome.passed}/${outcome.total}, tokens ${comparison.tokenChange === null ? '—' : `${(comparison.tokenChange * 100).toFixed(1)}%`}, lost ${comparison.lost.length}, ${decision.status}`);
    results.push({ variant: { id: variant.id, key, description: variant.description, fingerprint: variant.fingerprint, generator: variant.generator }, comparison, decision, usd });
  }
  // Held-out confirmation: only the kept variants, on cases they were never chosen on.
  const kept = results.filter(item => item.decision?.keep);
  let holdoutBase = null;
  if (kept.length && holdout.length) {
    if (mode === 'oracle' || lib.withinCap({ spent, estimate: baseCost, cap })) {
      holdoutBase = bench({ label: `${stamp}-base-holdout`, cases: holdout, live });
      spend(holdoutBase);
      ledger({ runId, mode, kind: 'baseline', set: 'holdout', key, cases: holdout.length, passed: holdoutBase.passed, inputTokensMean: holdoutBase.inputTokensMean });
      for (const item of kept) {
        if (mode === 'live' && !lib.withinCap({ spent, estimate: baseCost, cap })) { item.holdout = { skipped: 'cost_cap' }; continue; }
        const variant = chosen.find(entry => entry.id === item.variant.id);
        const outcome = bench({ label: `${stamp}-${variant.id}-holdout`, cases: holdout, variant, live });
        spend(outcome);
        const comparison = lib.compare(holdoutBase, outcome);
        item.holdout = { comparison, decision: lib.verdict(comparison, { mode, minSaving: Number(args['min-saving'] ?? 0.01) }) };
        ledger({ runId, mode, kind: 'variant', set: 'holdout', key, variant: variant.id, fingerprint: variant.fingerprint, lost: comparison.lost, tokenChange: comparison.tokenChange, status: item.holdout.decision.status });
        log(`  ${variant.id} held-out: lost ${comparison.lost.length}, tokens ${(comparison.tokenChange * 100).toFixed(1)}%, ${item.holdout.decision.status}`);
      }
    }
  }
  const report = { runId, mode, key, date: today(), commit: commit(), split: { tune, holdout }, baseline, holdoutBase, results,
    spentUsd: mode === 'live' ? +spent.toFixed(6) : 0, capUsd: mode === 'live' ? cap : null,
    note: mode === 'oracle' ? 'Oracle: câu trả lời model cố định theo câu hỏi, không phụ thuộc prompt. Vòng này chỉ chứng minh biến thể không làm vỡ harness và đo token; độ đúng phải đo bằng model thật.' : null };
  const base = path.join(OUT, `${today()}-${label}`);
  write(`${base}.json`, report);
  write(`${base}.md`, markdown(report));
  log(`Written ${path.relative(root, base)}.json and .md${mode === 'live' ? `; spent $${spent.toFixed(4)} of $${cap}` : ''}`);
}

function markdown(report) {
  const pct = value => (value === null || value === undefined ? '—' : `${(value * 100).toFixed(1).replace('.', ',')} %`);
  const status = { candidate_needs_live_check: 'ứng viên — cần đo model thật', no_saving: 'không tiết kiệm', loses_cases: 'mất ca', no_gain: 'không hơn',
    not_significant: 'chưa có ý nghĩa thống kê', winner_pending_review: 'thắng — chờ người duyệt' };
  const rows = report.results.map(item => item.skipped ? `| ${item.variant.id} | — | — | — | dừng: trần chi phí | — |`
    : `| ${item.variant.id} | ${item.comparison.passedVariant}/${item.comparison.cases} | ${pct(item.comparison.tokenChange)} | ${item.comparison.lost.join(', ') || '—'} | ${status[item.decision.status] || item.decision.status} | ${item.holdout?.decision ? `${status[item.holdout.decision.status] || item.holdout.decision.status}, ${pct(item.holdout.comparison.tokenChange)}` : item.holdout?.skipped || '—'} |`).join('\n');
  return `# Phòng thử gói prompt — ${report.runId}

- Chế độ: ${report.mode}; khóa prompt: \`${report.key}\`; commit ${report.commit || '—'}; ngày ${report.date}.
- Bộ ca: điều chỉnh ${report.split.tune.length} ca, giữ lại ${report.split.holdout.length} ca (${report.split.holdout.join(', ')}).
- Gốc trên bộ điều chỉnh: ${report.baseline.passed}/${report.baseline.total} đạt, token vào TB ${report.baseline.inputTokensMean}.
${report.mode === 'live' ? `- Chi phí: $${report.spentUsd} / trần $${report.capUsd}.\n` : ''}${report.note ? `- **Lưu ý:** ${report.note}\n` : ''}
| Biến thể | Đạt | Token vào | Ca mất | Kết luận (điều chỉnh) | Bộ giữ lại |
|---|---|---|---|---|---|
${rows}

${report.results.filter(item => !item.skipped).map(item => `- \`${item.variant.id}\` (${item.variant.fingerprint}): ${item.variant.description}`).join('\n')}

Không biến thể nào được gộp tự động. Gộp vào \`src/backend/harness_profiles/\` chỉ sau khi người duyệt ghi \`review --decision approve\` vào sổ cái và cập nhật mã băm trong \`tests/harness_prompt_pack.test.js\`.
`;
}

function review() {
  for (const name of ['report', 'variant', 'decision', 'reviewer']) if (!args[name] || args[name] === true) throw new Error(`review needs --${name}.`);
  if (!['approve', 'reject'].includes(args.decision)) throw new Error('--decision approve|reject');
  const report = JSON.parse(fs.readFileSync(path.resolve(root, String(args.report)), 'utf8'));
  const item = report.results.find(entry => entry.variant?.id === args.variant);
  if (!item) throw new Error(`No ${args.variant} in ${args.report}.`);
  // An oracle pick has not been checked on a real model: it can be rejected, not approved.
  if (args.decision === 'approve' && report.mode !== 'live') throw new Error('Only a live run can approve a variant (an oracle round does not measure correctness).');
  if (args.decision === 'approve' && item.holdout?.decision?.keep !== true) throw new Error('The variant did not pass the held-out cases.');
  ledger({ runId: report.runId, kind: 'review', variant: item.variant.id, fingerprint: item.variant.fingerprint, decision: args.decision, reviewer: String(args.reviewer), note: args.note ? String(args.note) : null });
  process.stdout.write(`Recorded ${args.decision} of ${item.variant.id} by ${args.reviewer}.\n`);
}

if (require.main === module) {
  try {
    if (command === 'variants') {
      const list = variantsFor(String(args.key || 'contract_rules'));
      for (const item of list) process.stdout.write(`${item.id}  ${item.fingerprint}  ${item.description}\n`);
    } else if (command === 'run') run();
    else if (command === 'review') review();
    else if (command === 'ledger') process.stdout.write(fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, 'utf8') : '(empty)\n');
    else process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 14).join('\n') + '\n');
  } catch (error) { process.stderr.write(`LAB_FAILED ${error.message}\n`); process.exitCode = 1; }
}

module.exports = { markdown };
