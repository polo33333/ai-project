'use strict';

// Token estimates. The estimate is the one the harness uses today (characters ÷ 3.2,
// agent/harness/context_budget.js). Each call that reports real input tokens updates a moving
// average of actual ÷ estimate per provider and model (the 19/12 log: Gemini sends about 0.73 of
// the estimate, 72% of calls more than 15% off).
//
// TOKEN_CALIBRATION:
//   off  nothing is recorded;
//   log  (default) the ratio is recorded and written into traces, decisions use the raw estimate;
//   on   budget decisions use the calibrated estimate (Phase 4, after the log is checked).

const ALPHA = 0.2;                // weight of the newest call in the moving average
const CLAMP = Object.freeze([0.5, 2]);
const MIN_SAMPLES = 5;            // before this many calls the ratio is not used
const MAX_KEYS = 200;

const clamp = value => Math.min(CLAMP[1], Math.max(CLAMP[0], value));

function estimate(value, charsPerToken = 3.2) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return Math.ceil(text.length / charsPerToken);
}

// The estimate every budget decision uses, at MEMORY_TOKEN_CHARS_PER_TOKEN characters a token
// (3.2 when unset). Phase 8 moved it here from agent/harness/context_budget.js.
function estimateTokens(value) {
  const ratio = Number(process.env.MEMORY_TOKEN_CHARS_PER_TOKEN);
  return estimate(value, Number.isFinite(ratio) && ratio > 0 ? ratio : 3.2);
}

function createCalibrator({ mode = 'log' } = {}) {
  const ratios = new Map();
  return {
    mode,
    observe(key, estimated, actual) {
      if (mode === 'off' || !(estimated > 0) || !(actual > 0)) return null;
      const sample = clamp(actual / estimated);
      const previous = ratios.get(key);
      const next = previous ? { ratio: previous.ratio + ALPHA * (sample - previous.ratio), samples: previous.samples + 1 } : { ratio: sample, samples: 1 };
      ratios.delete(key);
      ratios.set(key, next);
      if (ratios.size > MAX_KEYS) ratios.delete(ratios.keys().next().value);
      return { estimatedInput: estimated, actualInput: actual, ratio: Number(next.ratio.toFixed(3)), samples: next.samples };
    },
    ratio(key) { return ratios.get(key) || null; },
    // The estimate a budget decision should use: the raw one unless mode is "on" and enough calls were seen.
    adjusted(key, estimated) {
      const entry = ratios.get(key);
      return mode === 'on' && entry && entry.samples >= MIN_SAMPLES ? Math.ceil(estimated * entry.ratio) : estimated;
    }
  };
}

const keyOf = provider => `${provider?.id || 'unknown'}:${provider?.model || ''}`;

module.exports = { ALPHA, CLAMP, MIN_SAMPLES, estimate, estimateTokens, createCalibrator, keyOf };
