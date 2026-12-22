'use strict';

// 04 §9 step 5 and its reconciliation: the request's token and cost budget is reserved with an
// estimate before the call and settled with the reported usage after it (RequestExecutionBudget).
const unitCostOf = provider => (Number.isFinite(Number(provider.costPerToken)) && Number(provider.costPerToken) >= 0
  ? Number(provider.costPerToken) : Math.max(0, Number(provider.tokenCost) || 0) / 1000);   // tokenCost is per 1K tokens

function budgetOf(req) { return req.options?.executionBudget || require('../../governance/context').current()?.executionBudget; }

module.exports = async function budget(req, next) {
  const executionBudget = budgetOf(req);
  if (!executionBudget) return next(req);
  const estimated = Math.ceil(JSON.stringify([req.messages, req.tools]).length / 3) + (Number(req.provider.maxTokens) || 4096);
  const unitCost = unitCostOf(req.provider);
  const receipt = executionBudget.reserveUsage({ tokens: estimated, cost: estimated * unitCost, purpose: req.options?.purpose || 'work' });
  let response;
  try {
    response = await next(req);
    return response;
  } finally {
    if (receipt !== undefined) executionBudget.reconcileUsage(receipt, { tokens: response?.usage?.totalTokens,
      cost: response?.usage?.cost ?? (Number.isFinite(response?.usage?.totalTokens) ? response.usage.totalTokens * unitCost : undefined) });
  }
};
module.exports.budgetOf = budgetOf;
