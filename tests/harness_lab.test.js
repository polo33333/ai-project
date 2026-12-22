'use strict';

// Checklist 7.6: the offline prompt lab (scripts/harness_lab) and the prompt override it uses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('../scripts/harness_lab/lib');

const root = path.resolve(__dirname, '..');

test('split is deterministic and keeps tuning and held-out cases apart', () => {
  const ids = Array.from({ length: 200 }, (_, index) => `case-${index}`);
  const first = lib.split(ids), second = lib.split([...ids].reverse());
  assert.deepEqual(new Set(first.holdout), new Set(second.holdout));
  assert.equal(first.tune.length + first.holdout.length, 200);
  assert.ok(first.tune.every(id => !first.holdout.includes(id)));
  assert.ok(first.holdout.length > 40 && first.holdout.length < 80, `about 30 % held out, got ${first.holdout.length}`);
});

test('ablate removes one rule line per variant and never the task statement', () => {
  const text = 'Task line.\n- rule a\n- rule b\nnot a rule\n- rule c';
  const variants = lib.ablate('k', text);
  assert.deepEqual(variants.map(item => item.id), ['k-ablate-01', 'k-ablate-02', 'k-ablate-04']);
  assert.equal(variants[1].text, 'Task line.\n- rule a\nnot a rule\n- rule c');
  assert.ok(variants.every(item => item.text.startsWith('Task line.')));
  assert.notEqual(lib.fingerprint(variants[0]), lib.fingerprint(variants[1]));
});

const outcome = (passed, tokens) => ({ cases: Object.fromEntries(Object.entries(passed).map(([id, ok]) => [id, { passed: ok }])),
  passed: Object.values(passed).filter(Boolean).length, inputTokensMean: tokens });

test('verdict: oracle picks are only candidates; a lost case always rejects; live needs a gain', () => {
  const base = outcome({ a: true, b: true, c: false }, 1000);
  const cheaper = lib.compare(base, outcome({ a: true, b: true, c: false }, 950));
  assert.deepEqual(lib.verdict(cheaper, { mode: 'oracle' }), { keep: true, status: 'candidate_needs_live_check' });
  assert.equal(lib.verdict(lib.compare(base, outcome({ a: true, b: true, c: false }, 995)), { mode: 'oracle' }).status, 'no_saving', 'below 1 %');
  const lost = lib.compare(base, outcome({ a: true, b: false, c: true }, 900));
  assert.deepEqual([lost.lost, lost.gained], [['b'], ['c']]);
  assert.equal(lib.verdict(lost, { mode: 'live' }).status, 'loses_cases');
  assert.equal(lib.verdict(lib.compare(base, outcome({ a: true, b: true, c: true }, 1000)), { mode: 'live' }).status, 'winner_pending_review');
  assert.equal(lib.verdict(lib.compare(base, outcome({ a: true, b: true, c: false }, 1000)), { mode: 'live' }).status, 'no_gain');
});

test('sign test, cost and the cost cap', () => {
  assert.equal(lib.signTest(5, 5), 1);
  assert.ok(lib.signTest(25, 5) < 0.001);
  assert.ok(lib.signTest(18, 12) > 0.05);
  // 1M fresh input at $0.10, 200k cached at $0.025, 100k output+reasoning at $0.40.
  assert.equal(lib.cost({ input: 1_200_000, cachedInput: 200_000, output: 60_000, reasoning: 40_000 }, { priceIn: 0.1, priceOut: 0.4, priceCached: 0.025 }), 0.145);
  assert.equal(lib.withinCap({ spent: 0.4, estimate: 0.1, cap: 0.5 }), true);
  assert.equal(lib.withinCap({ spent: 0.41, estimate: 0.1, cap: 0.5 }), false);
  assert.equal(lib.withinCap({ spent: 0, estimate: 0, cap: NaN }), false, 'no cap, no live run');
});

test('HARNESS_PROMPT_OVERRIDES replaces only known keys, only in the process that sets it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'o.json');
  fs.writeFileSync(file, JSON.stringify({ narration_instruction: 'VARIANT', not_a_key: 'x' }));
  const script = "const p=require('./src/backend/harness_profiles');console.log(JSON.stringify([p.prompt('narration_instruction'),p.overridden(),p.prompt('contract_rules').length>100]))";
  const child = spawnSync(process.execPath, ['-e', script], { cwd: root, env: { ...process.env, HARNESS_PROMPT_OVERRIDES: file }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(child.stdout), ['VARIANT', ['narration_instruction'], true]);
  const pack = require('../src/backend/harness_profiles');
  assert.notEqual(pack.prompt('narration_instruction'), 'VARIANT');
  assert.deepEqual(pack.overridden(), []);
});

test('review refuses to approve a variant picked by an oracle round', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = path.join(dir, 'r.json');
  fs.writeFileSync(report, JSON.stringify({ runId: 'lab-x', mode: 'oracle', results: [{ variant: { id: 'v1', fingerprint: 'f' }, decision: { keep: true }, holdout: { decision: { keep: true } } }] }));
  const child = spawnSync(process.execPath, ['scripts/harness_lab/lab.js', 'review', '--report', report, '--variant', 'v1', '--decision', 'approve', '--reviewer', 'tester'], { cwd: root, encoding: 'utf8' });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /Only a live run can approve/);
  const live = spawnSync(process.execPath, ['scripts/harness_lab/lab.js', 'run', '--live', '--provider', 'x'], { cwd: root, encoding: 'utf8' });
  assert.match(live.stderr, /needs --confirm-live/, 'a live lab run needs explicit confirmation');
});
