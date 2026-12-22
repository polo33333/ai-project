'use strict';

// 04 §9 step 6: the model queue (governance/admission.js: one queue per model),
// waiting at most 10 s or what is left of the request. The time spent waiting goes to req.state.queueMs.
module.exports = function queue(req, next) {
  const executionBudget = require('./budget').budgetOf(req);
  const waitStarted = Date.now();
  return require('../../governance/admission').runModel(req.provider, () => { if (req.state) req.state.queueMs = Date.now() - waitStarted; return next(req); }, {
    signal: req.signal, timeoutMs: Math.min(10000, executionBudget?.remainingMs() ?? 10000)
  });
};
