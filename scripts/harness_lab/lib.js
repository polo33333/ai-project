'use strict';

// Offline prompt lab (docs/harness-upgrade/05 §6, checklist 7.6): pure parts, tested in
// tests/harness_lab.test.js. A variant of the prompt pack is run on cases with known answers;
// a variant is kept only if it loses no case on the tuning set and is then confirmed on cases
// it was never chosen on (held-out); a person approves it before anyone edits the pack.
//
// What an oracle run can and cannot say: the oracle answers each contract call with the
// contract recorded for the question, whatever the prompt says. An oracle round therefore
// proves only that the variant does not break the harness and how many input tokens it saves;
// it never proves the model would still answer correctly. Its picks are "candidates for a live
// check", never winners. Only a live round (real model, cost cap, user approval) can pick one.

const crypto = require('node:crypto');

// Deterministic split: about `share` of the cases are held out, the same ones on every run and
// machine, by a hash of the case id.
function split(ids, { share = 0.3 } = {}) {
  const held = id => parseInt(crypto.createHash('sha256').update(String(id)).digest('hex').slice(0, 8), 16) / 0xffffffff < share;
  return { tune: ids.filter(id => !held(id)), holdout: ids.filter(held) };
}

// Variant generator "ablate": the pack text without one of its rule lines ("- ..."), one
// variant per line. The first line (the task statement) is never removed.
function ablate(key, text) {
  const lines = String(text).split('\n');
  return lines.map((line, index) => ({ line, index })).filter(({ line, index }) => index > 0 && /^\s*-\s/.test(line)).map(({ line, index }) => ({
    id: `${key}-ablate-${String(index).padStart(2, '0')}`, key, generator: 'ablate',
    description: `Bỏ dòng ${index}: ${line.replace(/^\s*-\s*/, '').slice(0, 90)}`,
    text: lines.filter((_, at) => at !== index).join('\n') }));
}

const fingerprint = variant => crypto.createHash('sha256').update(`${variant.key}\n${variant.text}`).digest('hex').slice(0, 16);

// One bench result (B6R) → per-case outcome and the totals the lab compares.
function outcome(report) {
  const group = report.groups?.B6R;
  if (!group || group.status === 'skipped') throw new Error(`B6R did not run: ${group?.reason || 'no result'}`);
  const cases = Object.fromEntries(group.results.filter(item => !item.round).map(item => [item.id, {
    passed: Boolean(item.passed), cause: item.cause || null, inputTokens: item.turns?.at(-1)?.inputTokens ?? null, modelCalls: item.turns?.at(-1)?.modelCalls ?? null }]));
  return { cases, passed: group.passed, total: group.cases, harnessFailures: group.harnessFailures.length,
    inputTokensMean: group.summary?.inputTokens?.mean ?? null, modelCallsMean: group.summary?.modelCalls?.mean ?? null,
    tokens: group.tokens || null, cassetteMissing: group.cassette?.missing ?? null };
}

// Compare a variant with the baseline on the same cases. lost: cases the baseline passed and
// the variant failed (the rule of 06 §5: none may be lost); gained: the other way.
function compare(base, variant) {
  const ids = Object.keys(base.cases).filter(id => variant.cases[id]);
  const lost = ids.filter(id => base.cases[id].passed && !variant.cases[id].passed);
  const gained = ids.filter(id => !base.cases[id].passed && variant.cases[id].passed);
  const tokenChange = base.inputTokensMean && variant.inputTokensMean !== null ? +(variant.inputTokensMean / base.inputTokensMean - 1).toFixed(4) : null;
  return { cases: ids.length, lost, gained, passedBase: base.passed, passedVariant: variant.passed, tokenChange };
}

// mode oracle: a candidate keeps every case and saves at least minSaving of input tokens.
// mode live: a winner keeps every case and either gains cases or saves tokens; with 30 or
// more differing cases a sign test is also required (06 §5), below that only counts are shown.
function verdict(comparison, { mode, minSaving = 0.01 } = {}) {
  if (comparison.lost.length) return { keep: false, status: 'loses_cases' };
  const saves = comparison.tokenChange !== null && comparison.tokenChange <= -minSaving;
  if (mode === 'oracle') return saves ? { keep: true, status: 'candidate_needs_live_check' } : { keep: false, status: 'no_saving' };
  if (!comparison.gained.length && !saves) return { keep: false, status: 'no_gain' };
  const differing = comparison.gained.length + comparison.lost.length;
  if (differing >= 30) {
    const p = signTest(comparison.gained.length, comparison.lost.length);
    if (p >= 0.05) return { keep: false, status: 'not_significant', p };
    return { keep: true, status: 'winner_pending_review', p };
  }
  return { keep: true, status: 'winner_pending_review', note: differing ? `${differing} ca khác nhau: chỉ báo số đếm` : 'chỉ tiết kiệm token' };
}

// Two-sided sign test, exact binomial with p = 0.5.
function signTest(wins, losses) {
  const n = wins + losses, k = Math.min(wins, losses);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += choose(n, i) / 2 ** n;
  return Math.min(1, 2 * tail);
}
function choose(n, k) { let value = 1; for (let i = 1; i <= k; i++) value = value * (n - k + i) / i; return value; }

// Cost of a live run in USD from its token totals; prices are USD per 1M tokens.
function cost(tokens, { priceIn, priceOut, priceCached = priceIn }) {
  if (!tokens) return null;
  const cached = Number(tokens.cachedInput) || 0;
  const fresh = Math.max(0, (Number(tokens.input) || 0) - cached);
  const out = (Number(tokens.output) || 0) + (Number(tokens.reasoning) || 0);
  return +((fresh * priceIn + cached * priceCached + out * priceOut) / 1e6).toFixed(6);
}

// The cap: may another live run start? spent: USD already spent in this lab run; estimate: the
// expected cost of the next run (the baseline's cost on the same cases).
function withinCap({ spent, estimate, cap }) {
  return Number.isFinite(cap) && cap > 0 && spent + (estimate || 0) <= cap;
}

module.exports = { split, ablate, fingerprint, outcome, compare, verdict, signTest, cost, withinCap };
