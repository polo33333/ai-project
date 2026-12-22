'use strict';

// Settings of the llm/ gateway, read once from the environment, checked and frozen (checked in
// tests/llm_core.test.js). Code outside llm/ still reads some of its own variables.
//
// Noted while collecting them: assistant/core.js falls back to a 16384-token window for a
// remote model while agent/harness/context_budget.js falls back to 64000. Both are kept as
// they are; `remoteContextWindow` here follows context_budget.js, which the harness uses.

const number = (min = 0) => ({ kind: 'number', min });
const SPEC = Object.freeze({
  // Whole-call time (agent/harness/steps/dispatch.js, assistant/web_chat.js).
  remoteTimeoutMs: { env: 'AI_DEFAULT_TIMEOUT_MS', ...number(1), default: 30000 },
  localTimeoutMs: { env: 'AI_LOCAL_TIMEOUT_MS', ...number(1), default: 180000 },
  // Whole-request time of a remote model (agent/harness/steps/common.js createProviderBudget).
  remoteRequestTimeoutMs: { env: 'AI_PROVIDER_REQUEST_TIMEOUT_MS', ...number(1), default: 120000 },
  // New and off unless set: time to the first streamed text and silence inside a stream.
  ttftTimeoutMs: { env: 'AI_TTFT_TIMEOUT_MS', ...number(1), default: null },
  streamIdleTimeoutMs: { env: 'AI_STREAM_IDLE_TIMEOUT_MS', ...number(1), default: null },
  maxRepairs: { env: 'AI_PROVIDER_MAX_REPAIRS', ...number(0), default: 2, onInvalid: 0 },
  remoteMaxModelCalls: { env: 'AI_PROVIDER_MAX_MODEL_CALLS', ...number(1), default: 12 },
  remoteMaxSqlCalls: { env: 'AI_PROVIDER_MAX_SQL_CALLS', ...number(1), default: 3 },
  remoteMaxToolCalls: { env: 'AI_PROVIDER_MAX_TOOL_CALLS', ...number(1), default: 20 },
  remoteContextWindow: { env: 'AI_PROVIDER_CONTEXT_WINDOW', ...number(1), default: 64000 },
  outputReserve: { env: 'AI_PROVIDER_OUTPUT_RESERVE', ...number(1), default: 2048 },
  toolResultChars: { env: 'AI_PROVIDER_TOOL_RESULT_CHARS', ...number(1), default: 12000 },
  guardsEnabled: { env: 'AI_PROVIDER_GUARDS_ENABLED', kind: 'flag', default: true },
  piiPseudonymize: { env: 'AI_PII_PSEUDONYMIZE', kind: 'flag', default: true },
  geminiStableSystem: { env: 'AI_GEMINI_STABLE_SYSTEM', kind: 'optIn', default: false },
  geminiThinkingLevel: { env: 'AI_GEMINI_THINKING_LEVEL', kind: 'text', default: null },
  geminiLightThinkingLevel: { env: 'AI_GEMINI_LIGHT_THINKING_LEVEL', kind: 'text', default: 'LOW' },
  geminiThinkingBudget: { env: 'AI_GEMINI_THINKING_BUDGET', ...number(0), default: 1024 },
  geminiThinkingHeadroom: { env: 'AI_GEMINI_THINKING_HEADROOM', ...number(0), default: 8192 },
  geminiLightThinkingHeadroom: { env: 'AI_GEMINI_LIGHT_THINKING_HEADROOM', ...number(0), default: 2048 },
  localContextWindow: { env: 'LOCAL_MODEL_NUM_CTX', ...number(1), default: 16384 },
  localOutputReserve: { env: 'LOCAL_MODEL_NUM_PREDICT', ...number(1), default: 2048 },
  localTemperature: { env: 'LOCAL_MODEL_TEMPERATURE', ...number(0), default: 0.1 },
  localThink: { env: 'LOCAL_MODEL_THINK', kind: 'text', default: null },
  localKeepAlive: { env: 'LOCAL_MODEL_KEEP_ALIVE', kind: 'text', default: '10m' },
  localMaxModelCalls: { env: 'LOCAL_MODEL_MAX_MODEL_CALLS', ...number(1), default: 9 },
  localMaxSqlCalls: { env: 'LOCAL_MODEL_MAX_SQL_CALLS', ...number(1), default: 3 },
  localToolResultChars: { env: 'LOCAL_MODEL_TOOL_RESULT_CHARS', ...number(1), default: 6000 },
  localAllowCloudFallback: { env: 'LOCAL_MODEL_ALLOW_CLOUD_FALLBACK', kind: 'optIn', default: false },
  localStructuredContract: { env: 'LOCAL_MODEL_STRUCTURED_CONTRACT', kind: 'flag', default: true },
  // Phase 8: the gateway, its adapters, the retry policy, the circuit breaker and the per-model
  // queues always run; only the router mode (shadow until the 7-day shadow run, 7.7) and token
  // calibration (5.13) are still choices.
  routerMode: { env: 'ROUTER_MODE', kind: 'choice', choices: ['off', 'shadow', 'active'], default: 'shadow' },
  tokenCalibration: { env: 'TOKEN_CALIBRATION', kind: 'choice', choices: ['off', 'log', 'on'], default: 'log' },
  charsPerToken: { env: 'MEMORY_TOKEN_CHARS_PER_TOKEN', ...number(0.1), default: 3.2 }
});

function read(name, spec, raw) {
  if (raw === undefined || raw === '') return spec.default;
  const text = String(raw).trim();
  if (spec.kind === 'flag') return text !== 'false';                 // on unless "false", as the code reads it
  if (spec.kind === 'optIn') return text === 'true';                 // off unless "true"
  if (spec.kind === 'text') return text;
  if (spec.kind === 'choice') {
    if (!spec.choices.includes(text)) throw Object.assign(new Error(`LLM_CONFIG_INVALID: ${spec.env}=${text} (${spec.choices.join('|')})`), { code: 'LLM_CONFIG_INVALID', setting: name });
    return text;
  }
  const value = Number(text);
  // Most readers fall back to the default on a value that is not a usable number; the two that
  // read Math.max(0, Number(x) || 0) fall back to 0 (onInvalid).
  if (Number.isFinite(value) && value >= spec.min && !(spec.min > 0 && value === 0)) return value;
  return spec.onInvalid !== undefined ? Math.max(spec.onInvalid, Number.isFinite(value) ? value : 0) : spec.default;
}

function load(env = process.env) {
  const config = {};
  for (const [name, spec] of Object.entries(SPEC)) config[name] = read(name, spec, env[spec.env]);
  return Object.freeze(config);
}

function defaults() { return load({}); }

module.exports = { SPEC, load, defaults };
