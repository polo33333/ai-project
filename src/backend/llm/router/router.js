'use strict';

// Model router (ADR 0002, docs/harness-upgrade/04 §B). Phase 4 runs it in shadow only
// (ROUTER_MODE=shadow): every gateway call records which model the router would pick next to
// the one used, as a `route.shadow` span. Nothing is rerouted; ROUTER_MODE=off (default) skips it.

const { profileOf } = require('../profiles/registry');
const { PURPOSES } = require('../purposes');
const policies = require('./policies');
const { score } = require('./scoring');

function resourcesInScope() {
  const scope = require('../../governance/context').current();
  return scope ? [...scope.resources.values()] : [];
}

// request: { purpose, primary (provider record), locked, needs, providers?, resources? }
function decide(request = {}) {
  const purpose = PURPOSES[request.purpose] || null;
  const providers = request.providers || require('../../services/ai_provider_manager').getProvidersForExecution();
  const primary = request.primary || null;
  const list = primary && !providers.some(item => item.id === primary.id) ? [primary, ...providers] : providers;
  const context = { primary, locked: Boolean(request.locked), needs: request.needs || {}, resources: request.resources ?? resourcesInScope(),
    governance: request.governance, env: request.env };
  if (!context.governance) delete context.governance;
  if (!context.env) delete context.env;
  const candidates = list.map(provider => {
    const profile = profileOf(provider);
    const candidate = { provider, profile };
    const excluded = policies.check(candidate, context);
    return { id: provider.id, model: provider.model, tier: profile.tier, deployment: profile.deployment, excluded,
      score: excluded ? null : score(candidate, { primary, purpose }) };
  });
  const allowed = candidates.filter(item => !item.excluded).sort((a, b) => b.score.total - a.score.total);
  const chosen = allowed[0] || null;
  return {
    purpose: request.purpose || null,
    chosen: chosen ? { id: chosen.id, model: chosen.model, tier: chosen.tier, deployment: chosen.deployment } : null,
    reason: !chosen ? 'no_allowed_model' : primary && chosen.id === primary.id ? 'primary' : 'better_fit',
    candidates
  };
}

// The span written in shadow mode: the router's pick next to the model actually called.
function shadow(request, actual) {
  const decision = decide({ ...request, primary: request.primary || actual });
  return { type: 'route.shadow', purpose: decision.purpose, actual: actual?.id || null, chosen: decision.chosen?.id || null,
    agree: decision.chosen?.id === actual?.id, reason: decision.reason,
    actualExcluded: decision.candidates.find(item => item.id === actual?.id)?.excluded || null,
    excluded: decision.candidates.filter(item => item.excluded).map(item => ({ id: item.id, rule: item.excluded.rule })) };
}

module.exports = { decide, shadow };
