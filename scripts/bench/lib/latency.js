'use strict';

// Model latency as it really was: the durations of past model calls (MODEL_USAGE.durationMs in
// the chat audit log), turned into quantiles a mock model can draw from. The same log also
// holds the token estimate the harness made before each call next to what the provider
// reported, which measures the error of the characters/3.2 estimate (hypothesis CĐ2).
// Reading the log is read-only; the profile is written to output/bench/ (not committed).

const fs = require('node:fs');
const path = require('node:path');
const { quantile, summarize } = require('./stats');

const POINTS = Array.from({ length: 21 }, (_, index) => index / 20);

function quantilePoints(values) {
  const list = values.filter(value => Number.isFinite(value) && value >= 0);
  if (!list.length) return null;
  return { n: list.length, quantiles: POINTS.map(q => [q, q === 0 ? Math.min(...list) : quantile(list, q)]) };
}

// records: chat audit records (chat_history.json shape). isLocal(providerId) says where a provider runs.
function buildProfile(records, { isLocal = () => false, days = 60, now = Date.now(), parseTime = Date.parse } = {}) {
  const since = now - days * 86400000;
  const durations = { cloud: [], local: [] };
  const ratios = { cloud: [], local: [] };
  const byModel = new Map();
  let turns = 0;
  for (const record of records) {
    const payload = record.requestPayload || {};
    if (String(payload.sessionId || '').startsWith('eval-')) continue;
    const parsed = parseTime(record.timestamp); // a Date (pipeline_metrics.parseTime) or a number (Date.parse)
    const time = parsed === null || parsed === undefined ? NaN : Number(parsed);
    if (!Number.isFinite(time) || time < since) continue;
    const steps = payload.diagnostics?.steps || [];
    const usage = steps.filter(step => step.type === 'MODEL_USAGE');
    if (!usage.length) continue;
    turns++;
    for (const step of usage) {
      const kind = isLocal(step.providerId) ? 'local' : 'cloud';
      if (Number.isFinite(step.durationMs)) durations[kind].push(step.durationMs);
      if (Number(step.inputTokens) > 0 && Number(step.inputTokensEstimated) > 0) {
        const ratio = step.inputTokens / step.inputTokensEstimated;
        ratios[kind].push(ratio);
        const key = `${kind}:${step.model || 'unknown'}`;
        if (!byModel.has(key)) byModel.set(key, []);
        byModel.get(key).push(ratio);
      }
    }
  }
  const drift = list => {
    if (!list.length) return null;
    const errors = list.map(ratio => Math.abs(ratio - 1));
    const round = value => Math.round(value * 1000) / 1000;
    return { n: list.length, actualOverEstimate: { p10: round(quantile(list, 0.1)), p50: round(quantile(list, 0.5)), p90: round(quantile(list, 0.9)) },
      absoluteError: { p50: round(quantile(errors, 0.5)), p90: round(quantile(errors, 0.9)) },
      shareOver15Percent: round(errors.filter(error => error > 0.15).length / errors.length) };
  };
  return {
    builtAt: new Date(now).toISOString(), days, turns,
    source: 'chat audit log, MODEL_USAGE steps, sessions starting with eval- excluded',
    latency: { cloud: quantilePoints(durations.cloud), local: quantilePoints(durations.local) },
    latencySummary: { cloud: summarize(durations.cloud), local: summarize(durations.local) },
    tokenEstimate: { cloud: drift(ratios.cloud), local: drift(ratios.local),
      byModel: Object.fromEntries([...byModel].map(([key, list]) => [key, drift(list)])) },
  };
}

// Draws a latency (ms) from quantile points by inverse CDF with linear interpolation.
function sampler(points, random) {
  if (!points?.quantiles?.length) throw new Error('Latency profile has no quantiles.');
  const table = points.quantiles;
  return () => {
    const u = random();
    for (let index = 1; index < table.length; index++) {
      const [q1, v1] = table[index], [q0, v0] = table[index - 1];
      if (u <= q1) return Math.round(v0 + (q1 > q0 ? ((u - q0) / (q1 - q0)) * (v1 - v0) : 0));
    }
    return Math.round(table.at(-1)[1]);
  };
}

const DEFAULT_FILE = path.resolve(__dirname, '../../../output/bench/latency-profile.json');
function loadProfile(file = DEFAULT_FILE) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}
function saveProfile(profile, file = DEFAULT_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(profile, null, 2));
  return file;
}

module.exports = { buildProfile, sampler, loadProfile, saveProfile, DEFAULT_FILE, POINTS };
