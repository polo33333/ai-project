'use strict';

// 04 §H.3/§H.4: every call is counted for the provider's health and its circuit. An open circuit
// refuses the call at once (CIRCUIT_OPEN, class overloaded), so dispatch moves to the next model
// instead of waiting for a dead one.

const { classOf } = require('../errors');
const breakers = () => require('../reliability/circuit_breaker');
const health = () => require('../reliability/health').shared;
const isLocal = provider => require('../../agent/harness/provider_classifier').isLocalProvider(provider);

module.exports = async function breaker(req, next) {
  const { keyOf, shared } = breakers();
  const key = keyOf(req.provider);
  const local = isLocal(req.provider);
  const gate = shared.allow(key);
  if (!gate.allowed) {
    health().recordCall(key, { provider: req.provider, local, ok: false, errorClass: 'overloaded', rejected: true });
    throw Object.assign(new Error(`Model ${req.provider?.name || req.provider?.id || ''} is paused after repeated failures (circuit open)`),
      { code: 'CIRCUIT_OPEN', class: 'overloaded', retryInMs: gate.retryInMs, providerId: req.provider?.id ?? null, model: req.provider?.model ?? null, responseStarted: false, replaySafe: true });
  }
  const startedAt = Date.now();
  try {
    const raw = await next(req);
    shared.record(key, null, { local });
    health().recordCall(key, { provider: req.provider, local, ok: true, totalMs: Date.now() - startedAt,
      ttftMs: req.state?.firstTextAt ? req.state.firstTextAt - startedAt : null, outputTokens: raw?.usage?.outputTokens });
    return raw;
  } catch (error) {
    // A request the user stopped says nothing about the model.
    if (req.ctx?.signal?.aborted) throw error;
    const errorClass = classOf(error, { signal: req.ctx?.signal });
    if (errorClass !== 'cancelled') {
      shared.record(key, errorClass, { local });
      health().recordCall(key, { provider: req.provider, local, ok: false, errorClass, totalMs: Date.now() - startedAt });
    }
    throw error;
  }
};
