'use strict';

// Cost of one model call from the usage the provider reported. Prices are per 1,000
// tokens, as provider settings store them. tokenCost is the single price that existed
// before: it stays the input price and the default for the others. Output and thinking
// tokens use outputCost; the cached share of the input uses cachedInputCost.
const price = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;

function prices(provider = {}) {
  const input = price(provider.tokenCost) ?? 0;
  return { input, output: price(provider.outputCost) ?? input, cachedInput: price(provider.cachedInputCost) ?? input };
}

function cost(provider, usage) {
  if (!usage) return undefined;
  const rates = prices(provider);
  const inputTokens = Number(usage.inputTokens), outputTokens = Number(usage.outputTokens);
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens)) {
    return Number.isFinite(Number(usage.totalTokens)) ? Number(usage.totalTokens) * rates.input / 1000 : undefined;
  }
  const cached = Math.min(inputTokens, Math.max(0, Number(usage.cachedInputTokens) || 0));
  // Thinking is billed as output. Providers that fold it into the total without naming it
  // are covered by the difference between the total and the named parts.
  const named = Number(usage.reasoningTokens) || 0;
  const unnamed = Number.isFinite(Number(usage.totalTokens)) ? Math.max(0, Number(usage.totalTokens) - inputTokens - outputTokens - named) : 0;
  return ((inputTokens - cached) * rates.input + cached * rates.cachedInput + (outputTokens + named + unnamed) * rates.output) / 1000;
}

module.exports = { prices, cost };
