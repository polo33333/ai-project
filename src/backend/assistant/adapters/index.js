'use strict';

// The door the harness, the chat services and their tests use for a model call. Every call goes
// through the llm/ gateway (llm/index.js legacyDispatch): governance, PII masking, token limits,
// budget, queue, cost, circuit breaker and time limits run as its middleware, then the gateway's
// protocol adapters (llm/adapters). Phase 8 removed the older adapters that lived here.
async function dispatchToProvider(provider, messages, tools, signal, options = {}) {
  return require('../../llm').legacyDispatch(provider, messages, tools, signal, options);
}

module.exports = { dispatchToProvider };
