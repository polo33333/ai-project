'use strict';

// Health per provider + model over the last 15 minutes (04 §H.4): calls, errors by class,
// latency p50/p95, time to first text, output tokens per second, retries, circuit state.
// Filled by the gateway's breaker link (llm/middleware/breaker.js) and by dispatch for retries;
// read by GET /api/admin/ai/health. In this process only; nothing is stored.

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 500;

function createHealth({ now = Date.now } = {}) {
  const calls = new Map();          // key -> [{ at, ok, errorClass, totalMs, ttftMs, outputTokens, rejected }]
  const events = new Map();         // key -> [{ at, type }]   retry, switch
  const names = new Map();          // key -> { providerId, providerName, model, local }
  const keep = (map, key, entry) => {
    const list = (map.get(key) || []).filter(item => item.at >= now() - WINDOW_MS);
    list.push(entry);
    map.set(key, list.slice(-MAX_ENTRIES));
  };
  const remember = (key, provider, local) => { if (provider) names.set(key, { providerId: provider.id || null, providerName: provider.name || null, model: provider.model || null, local: Boolean(local) }); };

  function recordCall(key, { provider, local, ok, errorClass = null, totalMs = null, ttftMs = null, outputTokens = 0, rejected = false } = {}) {
    remember(key, provider, local);
    keep(calls, key, { at: now(), ok: Boolean(ok), errorClass, totalMs, ttftMs, outputTokens: Number(outputTokens) || 0, rejected });
  }
  function recordEvent(key, type, { provider, local } = {}) { remember(key, provider, local); keep(events, key, { at: now(), type }); }

  const quantile = (values, q) => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;
  };

  function snapshot({ breakers = require('./circuit_breaker').shared } = {}) {
    const since = now() - WINDOW_MS;
    const keys = new Set([...calls.keys(), ...events.keys(), ...breakers.keys()]);
    return { windowMinutes: WINDOW_MS / 60000, generatedAt: new Date(now()).toISOString(), models: [...keys].map(key => {
      const list = (calls.get(key) || []).filter(item => item.at >= since);
      const ran = list.filter(item => !item.rejected);
      const errors = {};
      for (const item of ran) if (!item.ok) errors[item.errorClass || 'unknown'] = (errors[item.errorClass || 'unknown'] || 0) + 1;
      const speeds = ran.filter(item => item.ok && item.outputTokens > 0 && item.totalMs > (item.ttftMs || 0))
        .map(item => item.outputTokens / ((item.totalMs - (item.ttftMs || 0)) / 1000));
      const happened = (events.get(key) || []).filter(item => item.at >= since);
      return { key, ...(names.get(key) || {}), calls: ran.length, ok: ran.filter(item => item.ok).length, errors,
        errorRate: ran.length ? Number((ran.filter(item => !item.ok).length / ran.length).toFixed(3)) : null,
        latencyMs: { p50: quantile(ran.map(item => item.totalMs), 0.5), p95: quantile(ran.map(item => item.totalMs), 0.95) },
        ttftMs: { p50: quantile(ran.map(item => item.ttftMs), 0.5) },
        outputTokensPerSecond: speeds.length ? Number(quantile(speeds, 0.5).toFixed(1)) : null,
        retries: happened.filter(item => item.type === 'retry').length, switches: happened.filter(item => item.type === 'switch').length,
        rejectedByCircuit: list.filter(item => item.rejected).length, circuit: breakers.snapshot(key) };
    }).sort((a, b) => b.calls - a.calls) };
  }
  return { recordCall, recordEvent, snapshot, reset: () => { calls.clear(); events.clear(); names.clear(); } };
}

const shared = createHealth();

module.exports = { createHealth, shared, WINDOW_MS };
