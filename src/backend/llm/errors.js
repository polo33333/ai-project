'use strict';

// Provider errors sorted into the classes of docs/harness-upgrade/04-proposed-architecture.md §H.1.
// Adapters still throw plain errors (an HTTP status, a message, sometimes a code); classify()
// reads what they give and adds the class fields to the same error object, so callers that look
// at message, status or code see what they saw before.

const { ERROR_CLASSES } = require('./types');

// What each class allows (04 §H.1). The retry policy itself comes in Phase 4/5: in Phase 3 the
// table is only read by the runtime's step retries and written into traces.
const POLICY = Object.freeze({
  rate_limit: { retrySame: true, switchModel: true, breaker: false },
  overloaded: { retrySame: true, switchModel: true, breaker: true },
  timeout: { retrySame: true, switchModel: true, breaker: true },
  network: { retrySame: true, switchModel: true, breaker: true },
  auth: { retrySame: false, switchModel: false, breaker: false },
  quota: { retrySame: false, switchModel: true, breaker: false },
  invalid_request: { retrySame: false, switchModel: false, breaker: false },
  context_overflow: { retrySame: false, switchModel: true, breaker: false },
  content_filter: { retrySame: false, switchModel: false, breaker: false },
  output_invalid: { retrySame: false, switchModel: false, breaker: false },
  cancelled: { retrySame: false, switchModel: false, breaker: false }
});

const QUOTA_CODES = new Set(['AI_ACCOUNT_QUOTA', 'AI_PROVIDER_QUOTA', 'AI_ACCOUNT_LOCKED', 'AI_PROVIDER_LOCKED']);
const CODE_CLASS = Object.freeze({
  MODEL_DESTINATION_DENIED: 'auth',            // data policy forbids this model: not a passing error
  CONTEXT_BUDGET_EXCEEDED: 'context_overflow',
  CONTEXT_TOO_LARGE: 'context_overflow',
  OPERATION_TIMEOUT: 'timeout',
  ETIMEDOUT: 'timeout',
  UND_ERR_CONNECT_TIMEOUT: 'timeout',
  UND_ERR_HEADERS_TIMEOUT: 'timeout',
  UND_ERR_BODY_TIMEOUT: 'timeout',
  LLM_TTFT_TIMEOUT: 'timeout',
  LLM_IDLE_TIMEOUT: 'timeout',
  LLM_CALL_TIMEOUT: 'timeout',
  ECONNRESET: 'network',
  ECONNREFUSED: 'network',
  ENOTFOUND: 'network',
  EAI_AGAIN: 'network',
  EPIPE: 'network',
  UND_ERR_SOCKET: 'network',
  OLLAMA_EMPTY_RESPONSE: 'output_invalid'
});

const CONTEXT_WORDS = /context.{0,20}(length|window|limit)|maximum context|too many tokens|token.{0,20}(limit|exceed)|prompt is too long|input is too long|exceeds the (maximum|context)/i;
const FILTER_WORDS = /content.?filter|safety|prohibited_content|blocked by|recitation|responsible ai/i;
const CUT_STREAM = /stream ended before completion|terminated|socket hang up|other side closed/i;
const EMPTY_ANSWER = /không trả về candidate|không nhận được response|empty response/i;

function statusOf(error) {
  const status = Number(error?.status || error?.statusCode || String(error?.message || '').match(/HTTP\s+(\d{3})/i)?.[1]);
  return Number.isInteger(status) && status >= 100 ? status : null;
}

function retryAfterOf(error) {
  if (Number.isFinite(Number(error?.retryAfterMs))) return Number(error.retryAfterMs);
  const header = error?.headers?.get?.('retry-after') ?? error?.headers?.['retry-after'];
  if (header !== undefined && header !== null && Number.isFinite(Number(header))) return Number(header) * 1000;
  const said = String(error?.message || '').match(/retry (?:in|after) ([\d.]+)\s*(ms|s)\b/i);
  return said ? Number(said[1]) * (said[2].toLowerCase() === 'ms' ? 1 : 1000) : null;
}

// The class of one error. signal: the caller's own signal, so an abort the user asked for is
// "cancelled" while an abort caused by a timer is "timeout".
function classOf(error, { signal } = {}) {
  if (error?.class && ERROR_CLASSES.includes(error.class)) return error.class;
  const code = String(error?.code || error?.cause?.code || '');
  const message = String(error?.message || '');
  if (signal?.aborted) return 'cancelled';
  if (QUOTA_CODES.has(code)) return 'quota';
  if (CODE_CLASS[code]) return CODE_CLASS[code];
  const status = statusOf(error);
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(message)) return 'rate_limit';
  if (status === 401 || status === 403 || /PERMISSION_DENIED|UNAUTHENTICATED|invalid api key/i.test(message)) return 'auth';
  if (status === 413 || ((status === 400 || status === 422) && CONTEXT_WORDS.test(message))) return 'context_overflow';
  if (status === 504 || status === 408) return 'timeout';
  if ((status && status >= 500) || /\bUNAVAILABLE\b|overloaded/i.test(message)) return 'overloaded';
  if (status && status >= 400) return FILTER_WORDS.test(message) ? 'content_filter' : 'invalid_request';
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || /timed? ?out/i.test(message)) return 'timeout';
  if (FILTER_WORDS.test(message)) return 'content_filter';
  if (/fetch failed|network|getaddrinfo/i.test(message) || CUT_STREAM.test(message) || CODE_CLASS[String(error?.cause?.code || '')]) return 'network';
  if (EMPTY_ANSWER.test(message)) return 'output_invalid';
  if (/rate limit/i.test(message)) return 'rate_limit';
  return 'invalid_request';
}

// Adds class, status, code, retryAfterMs, responseStarted, replaySafe, providerId and model to
// the error (once: a classified error passing through another layer keeps its fields) and
// returns it. unclassified marks errors that matched no rule, so reports can count them.
function classify(error, { signal, providerId = null, model = null, responseStarted = false } = {}) {
  const target = error instanceof Error ? error : Object.assign(new Error(String(error?.message || error)), { cause: error });
  if (target.class && target.providerId !== undefined) return target;
  const errorClass = classOf(target, { signal });
  const started = Boolean(target.responseStarted || responseStarted);
  return Object.assign(target, {
    class: errorClass,
    status: statusOf(target),
    retryAfterMs: retryAfterOf(target),
    responseStarted: started,
    replaySafe: !started && errorClass !== 'cancelled',
    providerId: target.providerId ?? providerId,
    model: target.model ?? model,
    ...(errorClass === 'invalid_request' && !statusOf(target) ? { unclassified: true } : {})
  });
}

const policyOf = errorClass => POLICY[errorClass] || POLICY.invalid_request;

module.exports = { POLICY, classify, classOf, policyOf, statusOf, retryAfterOf };
