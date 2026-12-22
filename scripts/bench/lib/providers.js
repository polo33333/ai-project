'use strict';

// Benchmark providers that exist only inside the benchmark process. The provider list in
// PostgreSQL is not touched: lookups of a bench-* id are answered here, and the usage counter
// is not written for them (a mock model's tokens are not real usage). Everything else on the
// call path (governance, PII filter, quota check, admission queue, budget, adapter, traces) runs
// as for a real provider, which is what the benchmark measures.

const path = require('node:path');

const root = path.resolve(__dirname, '../../..');

function syntheticProvider({ id, baseUrl, local = false, contextWindow, streaming = true, model, profileOverrides, modelGroup }) {
  if (!/^bench-/.test(id)) throw new Error('Benchmark provider ids start with "bench-".');
  return {
    id, name: `Benchmark ${id.slice(6)}`, type: local ? 'local_openai_compatible' : 'openai_compatible', apiFormat: 'openai',
    executionClass: local ? 'local' : 'remote', baseUrl, model: model || id, apiKey: 'bench-no-key',
    supportsToolCalling: true, supportsJsonToolCalling: true, supportsStreaming: streaming, supportsVision: false,
    ...(contextWindow ? { contextWindow, numCtx: contextWindow } : {}),
    priority: 99, isActive: false, status: 'active', tokenCost: 0, outputCost: 0, cachedInputCost: 0,
    ...(profileOverrides ? { profileOverrides } : {}),
    ...(modelGroup ? { modelGroup } : {}),
  };
}

function install(providers) {
  const manager = require(path.join(root, 'src/backend/services/ai_provider_manager'));
  const usage = require(path.join(root, 'src/backend/services/ai_usage_service'));
  const byId = new Map(providers.map(provider => [provider.id, provider]));
  const originalGet = manager.getProviderForExecution;
  const originalRecord = usage.service.record;
  const originalList = manager.getProvidersForExecution;
  // Fallback lists (prepare.js, llm/router/chain.js) see only benchmark providers, so a bench run
  // can never fall back to a real model.
  manager.getProvidersForExecution = function getProvidersForExecution() { return [...byId.values()]; };
  manager.getProviderForExecution = function getProviderForExecution(providerId) {
    return byId.get(providerId) || originalGet.call(this, providerId);
  };
  usage.service.record = function record(entry) {
    return byId.has(entry?.providerId) ? Promise.resolve() : originalRecord.call(this, entry);
  };
  return {
    set(provider) { byId.set(provider.id, provider); },
    restore() { manager.getProviderForExecution = originalGet; manager.getProvidersForExecution = originalList; usage.service.record = originalRecord; },
  };
}

module.exports = { syntheticProvider, install };
