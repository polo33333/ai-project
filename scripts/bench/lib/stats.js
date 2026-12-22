'use strict';

// Percentiles by nearest rank, the same rule as scripts/report_pipeline_metrics.js uses,
// so benchmark numbers and the production report read alike.
function quantile(values, q) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];
}

function summarize(values) {
  const list = values.filter(Number.isFinite);
  if (!list.length) return { n: 0, p50: null, p90: null, p95: null, mean: null, min: null, max: null };
  const round = value => Math.round(value * 10) / 10;
  return { n: list.length, p50: round(quantile(list, 0.5)), p90: round(quantile(list, 0.9)), p95: round(quantile(list, 0.95)),
    mean: round(list.reduce((sum, value) => sum + value, 0) / list.length), min: round(Math.min(...list)), max: round(Math.max(...list)) };
}

const sum = values => values.filter(Number.isFinite).reduce((total, value) => total + value, 0);
const rate = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 1000 : null);

// Deterministic random numbers (mulberry32): two runs with the same seed draw the same latencies.
function seeded(seed = 1) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Paired comparison of two runs over the same cases: { baseline, candidate } maps of id -> passed.
function paired(baseline, candidate) {
  const ids = Object.keys(baseline).filter(id => Object.hasOwn(candidate, id));
  const wins = ids.filter(id => !baseline[id] && candidate[id]);
  const losses = ids.filter(id => baseline[id] && !candidate[id]);
  return { cases: ids.length, wins: wins.length, losses: losses.length, ties: ids.length - wins.length - losses.length, winIds: wins, lossIds: losses };
}

module.exports = { quantile, summarize, sum, rate, seeded, paired };
