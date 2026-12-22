'use strict';

// Model profiles merged by layer (ADR 0002, docs/harness-upgrade/04 §A.3). A later layer wins:
//   1 default   safe values; deployment from the address
//   2 family    families.json, matched on the model name
//   3 detected  what the server said about itself (detect.js), stored on the provider record
//   4 measured  results of the capability bench (05 §4); none yet
//   5 admin     the provider record as the administrator set it (legacy capability fields and
//               profileOverrides)
// Every field records the layer it came from in `sources`, and the merged profile carries a
// fingerprint that goes into traces. Nothing here writes to the provider record.

const crypto = require('node:crypto');
const families = require('./families.json').families;
const { tierOf } = require('./tiers');

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i;
const PRIVATE = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|[^.]+\.local|[^.]+)$/i;

function hostOf(baseUrl) {
  try { return new URL(baseUrl).hostname.replace(/^\[|\]$/g, ''); } catch { return ''; }
}

// Where a model runs, from its address (the administrator may set it): this machine or the
// company network is "local", anything else "cloud". Company network: private IPv4 ranges,
// 100.64/10 (the range private overlay networks use), *.local and single-label host names.
function deploymentOf(provider = {}) {
  if (['local', 'private', 'cloud'].includes(provider.deployment)) return provider.deployment;
  const { isLocalProvider } = require('../../agent/harness/provider_classifier');
  if (isLocalProvider(provider)) return 'local';
  const host = hostOf(provider.baseUrl);
  if (!host) return 'cloud';
  if (LOOPBACK.test(host) || host === '::1' || PRIVATE.test(host)) return 'local';
  return 'cloud';
}

// The schema dialect is the server's, so it follows the protocol (04 §A.3).
function dialectOf(protocol, provider = {}) {
  if (protocol === 'gemini') return 'gemini';
  if (protocol === 'ollama') return 'ollama';
  if (protocol.startsWith('openai') && /api\.openai\.com/i.test(provider.baseUrl || '')) return 'openai';
  return 'default';
}

function protocolOf(provider = {}) {
  if (provider.protocol) return provider.protocol;
  return require('../adapters').protocolOf(provider);
}

const DEFAULTS = Object.freeze({
  family: 'unknown',
  contextWindow: 8192,
  maxOutputTokens: 2048,
  tools: { native: false, parallel: false, forcedChoice: false, reliability: null },
  structured: { constrained: 'none', dialect: 'default', reliability: null },
  reasoning: { supported: false, control: 'none', tags: null },
  streaming: { text: true, toolCalls: false },
  vision: false,
  caching: { implicit: false, minPrefixTokens: null },
  tokenizer: { charsPerToken: 3.2, samples: 0 },
  speed: { ttftMsP50: null, outputTokPerSec: null },
  cost: null,
  limits: { concurrency: 4 },
  promptPack: 'default'
});

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

// Deep merge of one layer into the profile, recording the source of every leaf it sets.
function merge(target, layer, source, sources, prefix = '') {
  for (const [key, value] of Object.entries(layer || {})) {
    if (value === undefined || key.startsWith('_') || key === 'pattern') continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (isObject(value) && isObject(target[key])) { target[key] = { ...target[key] }; merge(target[key], value, source, sources, path); }
    else { target[key] = isObject(value) ? structuredClone(value) : value; sources[path] = source; }
  }
}

function familyLayer(model = '') {
  const name = String(model).split('/').pop().toLowerCase();
  return families.find(entry => new RegExp(entry.pattern, 'i').test(name)) || null;
}

// What the administrator set on the provider record, in profile terms.
function adminLayer(provider = {}) {
  const layer = {};
  const number = value => (Number(value) > 0 ? Number(value) : undefined);
  layer.contextWindow = number(provider.contextWindow || provider.numCtx);
  layer.maxOutputTokens = number(provider.outputReserve || provider.numPredict);
  if (provider.supportsToolCalling !== undefined) layer.tools = { native: Boolean(provider.supportsToolCalling) };
  if (provider.supportsStreaming === false) layer.streaming = { text: false, toolCalls: false };
  if (provider.supportsReasoning === false) layer.reasoning = { supported: false, control: 'none' };
  const concurrency = number(provider.concurrency);
  if (concurrency) layer.limits = { concurrency };
  if (Number(provider.tokenCost) > 0 || Number(provider.outputCost) > 0) {
    layer.cost = { inputPer1M: (Number(provider.tokenCost) || 0) * 1000, outputPer1M: (Number(provider.outputCost ?? provider.tokenCost) || 0) * 1000,
      cachedPer1M: (Number(provider.cachedInputCost ?? provider.tokenCost) || 0) * 1000 };
  }
  return layer;
}

function fingerprint(profile) {
  const { sources, fingerprint: _, ...rest } = profile;
  const stable = value => (Array.isArray(value) ? value.map(stable) : isObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value);
  return crypto.createHash('sha256').update(JSON.stringify(stable(rest))).digest('hex').slice(0, 16);
}

// detected / measured: the stored results of detect.js and of the capability bench, when known.
function profileOf(provider = {}, { detected = provider.profileDetected?.fields, measured = provider.profileMeasured } = {}) {
  const sources = {};
  const profile = { id: `${provider.id || 'unknown'}:${provider.model || ''}` };
  merge(profile, DEFAULTS, 'default', sources);
  const protocol = protocolOf({ ...provider, protocol: undefined });
  merge(profile, { deployment: deploymentOf({ ...provider, deployment: undefined }), protocol, structured: { dialect: dialectOf(protocol, provider) } }, 'default', sources);
  merge(profile, familyLayer(provider.model), 'family', sources);
  merge(profile, detected, 'detected', sources);
  merge(profile, measured, 'measured', sources);
  merge(profile, adminLayer(provider), 'admin', sources);
  const admin = {};
  if (['local', 'private', 'cloud'].includes(provider.deployment)) admin.deployment = provider.deployment;
  if (provider.protocol) admin.protocol = provider.protocol;
  merge(profile, { ...admin, ...(isObject(provider.profileOverrides) ? provider.profileOverrides : {}) }, 'admin', sources);
  const tier = tierOf(profile);
  profile.tier = tier.tier;
  // A tier counts as measured only when reliability numbers were measured; otherwise it is provisional (04 §A.4).
  sources.tier = !tier.provisional && measured && Object.keys(measured).length ? 'measured' : 'default';
  profile.tierUnmeasured = tier.unmeasured;
  profile.sources = sources;
  profile.fingerprint = fingerprint(profile);
  return profile;
}

module.exports = { DEFAULTS, profileOf, deploymentOf, protocolOf, dialectOf, familyLayer, adminLayer, fingerprint };
