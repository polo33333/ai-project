'use strict';

// Retry policy for one model call (04 §H.2). A pure decision: the caller
// (agent/harness/steps/dispatch.js) waits and asks again, or moves on.
//   cloud   at most 3 attempts (1 + 2), wait 500 ms × 2ⁿ ± 20 %, at most 4 s; a Retry-After the
//           server sent is honoured when the request still has time for it
//   local   at most 2 attempts (1 + 1), only for network errors and timeouts
//   never   once text reached the user (responseStarted), for a class that does not allow it
//           (llm/errors.js POLICY.retrySame), or for an open circuit (another model is asked)

const { classify, policyOf } = require('../errors');

const BASE_MS = 500;
const CAP_MS = 4000;
const SPARE_MS = 2000;           // what the request must still have after the wait

function backoff(attempt, random = Math.random) {
  const raw = Math.min(CAP_MS, BASE_MS * 2 ** attempt);
  return Math.round(raw * (0.8 + 0.4 * random()));
}

// attempt: retries already made for this model in this request (0 on the first failure).
function decide(error, { attempt = 0, local = false, remainingMs = Infinity, signal, random = Math.random } = {}) {
  const classified = classify(error, { signal });
  const errorClass = classified.class;
  const no = reason => ({ retry: false, class: errorClass, reason, switchModel: policyOf(errorClass).switchModel });
  if (classified.code === 'CIRCUIT_OPEN') return { ...no('circuit_open'), switchModel: true };
  if (!policyOf(errorClass).retrySame) return no('class');
  if (classified.responseStarted) return no('response_started');
  if (local && !['network', 'timeout'].includes(errorClass)) return no('local_class');
  if (attempt >= (local ? 1 : 2)) return no('attempts');
  const told = Number.isFinite(classified.retryAfterMs) && classified.retryAfterMs >= 0 ? classified.retryAfterMs : null;
  const waitMs = told ?? backoff(attempt, random);
  if (waitMs + SPARE_MS > remainingMs) return no('deadline');
  return { retry: true, class: errorClass, waitMs, attempt: attempt + 1, source: told === null ? 'backoff' : 'retry_after', switchModel: true };
}

module.exports = { decide, backoff, BASE_MS, CAP_MS };
