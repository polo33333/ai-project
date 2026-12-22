'use strict';

// The fixed middleware chain of the llm/ gateway (docs/harness-upgrade/04-proposed-architecture.md
// §9). The order is part of the security design and is checked by tests/llm_core.test.js:
//   trace → governance (destination + data policy) → PII masking → token limits → budget
//   → queue → cost → breaker → timeouts → adapter
// The breaker (§H.3/§H.4) sits right before the time limits, so it sees their timeouts and the
// adapter's errors, never a call that the queue or the budget refused.
const ORDER = Object.freeze(['trace', 'governance', 'pii', 'quota', 'budget', 'queue', 'cost', 'breaker', 'timeouts']);

const builtIn = {
  trace: () => require('./trace'),
  governance: () => require('./governance'),
  pii: () => require('./pii'),
  quota: () => require('./quota'),
  budget: () => require('./budget'),
  queue: () => require('./queue'),
  cost: () => require('./cost'),
  breaker: () => require('./breaker'),
  timeouts: () => require('../reliability/timeouts').middleware
};

// replace: { name: middleware } swaps one link (tests only); the order cannot be changed.
function compose(terminal, replace = {}) {
  for (const name of Object.keys(replace)) if (!ORDER.includes(name)) throw Object.assign(new Error(`LLM_MIDDLEWARE_UNKNOWN: ${name}`), { code: 'LLM_MIDDLEWARE_UNKNOWN' });
  const links = ORDER.map(name => replace[name] || builtIn[name]());
  return links.reduceRight((next, link) => req => link(req, next), terminal);
}

module.exports = { ORDER, compose };
