'use strict';

// Hard rules of the model router (ADR 0002, docs/harness-upgrade/04 §B). A candidate that breaks
// one is excluded, with the rule's name; scoring only orders what is left. The rules are never
// looser than what already holds:
//   data_policy        each resource read in this request must be sendable to the model, by the
//                      same check governance applies when the call leaves (governance/context
//                      canSend, with the same "local" test as dispatch); a source limited to
//                      local AI therefore never reaches a cloud model
//   locked_selection   a provider the user locked stays, or a model of its modelGroup
//   local_stays_local  a local primary falls back only to local models unless
//                      LOCAL_MODEL_ALLOW_CLOUD_FALLBACK=true (agent/harness/steps/prepare.js)
//   unconfigured       no address, no model or status "unconfigured"
//   capability         the purpose needs a window, vision or tools the model lacks

const LOOPBACK_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i;
const governanceLocal = provider => LOOPBACK_URL.test(provider?.baseUrl || '');

function dataPolicy(candidate, { resources = [], governance = require('../../governance/context') } = {}) {
  for (const { resource, type } of resources) {
    if (!governance.canSend(resource, candidate.provider.id, governanceLocal(candidate.provider)))
      return { rule: 'data_policy', detail: `${type}:${resource.id}` };
  }
  return null;
}

function lockedSelection(candidate, { primary, locked }) {
  if (!locked || !primary || candidate.provider.id === primary.id) return null;
  if (primary.modelGroup && candidate.provider.modelGroup === primary.modelGroup) return null;
  return { rule: 'locked_selection' };
}

function localStaysLocal(candidate, { primary, env = process.env }) {
  const { isLocalProvider } = require('../../agent/harness/provider_classifier');
  if (!primary || candidate.provider.id === primary.id || !isLocalProvider(primary) || env.LOCAL_MODEL_ALLOW_CLOUD_FALLBACK === 'true') return null;
  return isLocalProvider(candidate.provider) ? null : { rule: 'local_stays_local' };
}

function unconfigured(candidate, { primary }) {
  const p = candidate.provider;
  if (primary && p.id === primary.id) return null;
  return !p.baseUrl || !p.model || p.status === 'unconfigured' ? { rule: 'unconfigured' } : null;
}

function capability(candidate, { needs = {} }) {
  const profile = candidate.profile;
  if (needs.minContext && profile.contextWindow < needs.minContext) return { rule: 'capability', detail: `contextWindow ${profile.contextWindow} < ${needs.minContext}` };
  if (needs.vision && !profile.vision) return { rule: 'capability', detail: 'vision' };
  if (needs.tools && !profile.tools?.native && !candidate.provider.supportsJsonToolCalling) return { rule: 'capability', detail: 'tools' };
  return null;
}

const RULES = Object.freeze([dataPolicy, lockedSelection, localStaysLocal, unconfigured, capability]);

function check(candidate, context) {
  for (const rule of RULES) {
    const broken = rule(candidate, context);
    if (broken) return broken;
  }
  return null;
}

module.exports = { RULES, check, governanceLocal };
