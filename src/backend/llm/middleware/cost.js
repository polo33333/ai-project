'use strict';

// Input, cached input, output and thinking have different prices: the cost of the call is
// worked out from the reported parts and travels with the usage into traces, budget and reports
// (utils/model_cost.js). Providers priced with the older single costPerToken keep that price.
module.exports = async function cost(req, next) {
  const response = await next(req);
  const legacyUnit = Number.isFinite(Number(req.provider.costPerToken)) && Number(req.provider.costPerToken) >= 0;
  if (response?.usage && response.usage.cost === undefined && !legacyUnit) {
    const computed = require('../../utils/model_cost').cost(req.provider, response.usage);
    if (computed !== undefined) response.usage.cost = computed;
  }
  return response;
};
