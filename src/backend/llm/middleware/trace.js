'use strict';

// 04 §9 step 10, outermost: one span per call (purpose, model, time, usage, error class) handed
// to the run context, and the token calibration record (llm/tokens.js). A failed call leaves
// with its error classified (llm/errors.js); the error object is the one the adapter threw.
const { classify } = require('../errors');
const tokens = require('../tokens');

// Phase 6.6: time in the model queue and to the first streamed text (null when unknown).
function timings(req, startedAt) {
  return { queueMs: Number.isFinite(req.state?.queueMs) ? req.state.queueMs : null, ttftMs: req.state?.firstTextAt ? req.state.firstTextAt - startedAt : null };
}

module.exports = async function trace(req, next) {
  const startedAt = Date.now();
  const estimatedInput = tokens.estimate(req.messages, req.config?.charsPerToken) + (req.tools?.length ? tokens.estimate(req.tools, req.config?.charsPerToken) : 0);
  const span = { type: 'LLM_CALL', purpose: req.purpose, stage: req.options?.stage || null, providerId: req.provider.id || null, model: req.provider.model || null };
  const record = entry => { try { req.ctx.span?.record?.(entry); } catch { /* a broken listener does not fail the call */ } };
  try {
    const response = await next(req);
    const actual = Number(response?.usage?.inputTokens);
    const calibration = req.calibrator?.observe(tokens.keyOf(req.provider), estimatedInput, actual) || null;
    record({ ...span, ms: Date.now() - startedAt, ok: true, estimatedInput, actualInput: Number.isFinite(actual) ? actual : null,
      ...(calibration ? { calibration } : {}), responseStarted: req.state.responseStarted, ...timings(req, startedAt),
      outputTokens: Number.isFinite(Number(response?.usage?.outputTokens)) ? Number(response.usage.outputTokens) : null });
    return response;
  } catch (error) {
    const classified = classify(error, { signal: req.ctx.signal, providerId: req.provider.id, model: req.provider.model, responseStarted: req.state.responseStarted });
    record({ ...span, ms: Date.now() - startedAt, ok: false, errorClass: classified.class, status: classified.status, code: classified.code ?? null, estimatedInput, ...timings(req, startedAt) });
    throw classified;
  }
};
