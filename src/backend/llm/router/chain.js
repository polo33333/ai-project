'use strict';

// Fallback chain of one request (04 §B.4, Phase 6.5): which models dispatch tries, in order,
// after the chosen one fails with an error that allows a change of model.
//   ROUTER_MODE=active      the router's hard rules (policies.js: data policy, locked selection,
//                           local stays local, configured, capability) decide who may be asked,
//                           its score decides the order; the chosen model is always first
//   otherwise               a provider the user locked falls back to the models of its modelGroup
//                           (with ROUTER_MODE=active this already holds through locked_selection)
// Anything else returns null and prepare.js keeps today's list: every configured provider by
// priority, or only the locked one.

const isLocal = provider => require('../../agent/harness/provider_classifier').isLocalProvider(provider);
const configured = provider => provider.baseUrl && provider.model && provider.status !== 'unconfigured';

function build({ primary, locked = false, purpose = 'chat', needs, providers, resources, governance, env = process.env } = {}) {
  if (!primary) return null;
  const list = providers || require('../../services/ai_provider_manager').getProvidersForExecution();
  if (env.ROUTER_MODE === 'active') {
    const decision = require('./router').decide({ purpose, primary, locked, needs, providers: list, resources, governance, env });
    const byId = new Map(list.map(provider => [provider.id, provider]));
    const order = decision.candidates.filter(item => !item.excluded && item.id !== primary.id && byId.has(item.id))
      .sort((a, b) => b.score.total - a.score.total);
    return { candidates: [primary, ...order.map(item => byId.get(item.id))],
      step: { type: 'ROUTE_CHAIN', mode: 'active', purpose, chain: [primary.id, ...order.map(item => item.id)],
        excluded: decision.candidates.filter(item => item.excluded).map(item => ({ id: item.id, rule: item.excluded.rule })) } };
  }
  if (locked && primary.modelGroup) {
    const group = list.filter(provider => provider.id !== primary.id && provider.modelGroup === primary.modelGroup && configured(provider))
      .filter(provider => !isLocal(primary) || env.LOCAL_MODEL_ALLOW_CLOUD_FALLBACK === 'true' || isLocal(provider))
      .sort((a, b) => (Number(a.priority) || 999) - (Number(b.priority) || 999));
    return { candidates: [primary, ...group], step: { type: 'ROUTE_CHAIN', mode: 'model_group', group: primary.modelGroup, chain: [primary.id, ...group.map(item => item.id)] } };
  }
  return null;
}

module.exports = { build };
