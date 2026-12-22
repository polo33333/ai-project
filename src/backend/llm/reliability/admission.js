'use strict';

// 04 §H.5, Phase 6.4: each model has its own queue, so a slow local model no
// longer holds the places of a cloud one. Places per model: the provider's own concurrency
// setting, else 1 for a local model and 8 for a cloud one; all models together at most 16
// (GOVERNED_MODEL_GLOBAL_CONCURRENCY). The model's own place is taken first, so a request waiting
// for a busy model holds no shared place. The wait is the caller's timeoutMs for both together.
const perModel = new Map();
let globalCap = null;
const isLocal = provider => require('../../agent/harness/provider_classifier').isLocalProvider(provider);
function placesFor(provider) {
  return positive(provider?.concurrency, isLocal(provider) ? 1 : 8);
}
function queueFor(provider) {
  const key = `${provider?.id || ''}|${provider?.model || ''}`;
  const limit = placesFor(provider);
  if (!perModel.has(key) || perModel.get(key).limit !== limit) perModel.set(key, new Admission(limit));
  return perModel.get(key);
}
async function runModel(provider, operation, { signal, timeoutMs = 10000 } = {}) {
  globalCap ||= new Admission(positive(process.env.GOVERNED_MODEL_GLOBAL_CONCURRENCY, 16));
  const deadline = Date.now() + timeoutMs;
  const own = await queueFor(provider).acquire({ signal, timeoutMs });
  try {
    const shared = await globalCap.acquire({ signal, timeoutMs: Math.max(1, deadline - Date.now()) });
    try { return await operation(); } finally { shared(); }
  } finally { own(); }
}
const queues = () => ({ global: globalCap ? { limit: globalCap.limit, active: globalCap.active, waiting: globalCap.queue.length } : null,
  models: [...perModel].map(([key, item]) => ({ key, limit: item.limit, active: item.active, waiting: item.queue.length })) });

const { Admission, positive } = require('../../governance/admission');

module.exports = { runModel, placesFor, queues, reset: () => { perModel.clear(); globalCap = null; } };
