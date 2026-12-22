'use strict';

// Phase 4 router in shadow mode: the policy rules (a source limited to local AI never reaches a
// cloud model; a locked choice never leaves its model group; a local primary stays local unless
// LOCAL_MODEL_ALLOW_CLOUD_FALLBACK=true) and the route.shadow span, which changes no call.
const test = require('node:test');
const assert = require('node:assert/strict');
const router = require('../src/backend/llm/router/router');

const cloud = { id: 'gem', name: 'Gemini', model: 'gemini-3-flash-preview', baseUrl: 'https://generativelanguage.googleapis.com', apiFormat: 'gemini', supportsToolCalling: true, priority: 1 };
const cloud2 = { id: 'oai', name: 'OpenAI', model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1', supportsToolCalling: true, priority: 2, modelGroup: 'đám mây' };
const local = { id: 'oll', name: 'Ollama', model: 'qwen3:8b', baseUrl: 'http://localhost:11434', apiFormat: 'ollama', priority: 3 };
const lmStudio = { id: 'lms', name: 'LM Studio', model: 'qwen3-8b', baseUrl: 'http://localhost:1234/v1', apiFormat: 'openai', priority: 4 };
const providers = [cloud, cloud2, local, lmStudio];

// A governance stand-in with the canSend contract: local-only resources go only to local models.
const governance = { canSend: (resource, providerId, local) => resource.level !== 'local' || local };
const localOnly = [{ resource: { id: 'db-src-1', level: 'local' }, type: 'sql' }];

test('a source limited to local AI never reaches a cloud model', () => {
  for (const primary of providers) {
    const decision = router.decide({ purpose: 'contract', primary, providers, resources: localOnly, governance });
    for (const candidate of decision.candidates.filter(item => item.deployment === 'cloud')) assert.equal(candidate.excluded?.rule, 'data_policy', `${primary.id} -> ${candidate.id}`);
    assert.notEqual(decision.chosen?.deployment, 'cloud');
  }
  const decision = router.decide({ purpose: 'contract', primary: cloud, providers, resources: localOnly, governance });
  assert.ok(['oll', 'lms'].includes(decision.chosen.id));
  assert.equal(decision.reason, 'better_fit');
  const none = router.decide({ purpose: 'contract', primary: cloud, providers: [cloud, cloud2], resources: localOnly, governance });
  assert.equal(none.chosen, null);
  assert.equal(none.reason, 'no_allowed_model');
});

test('the real governance check is used by default and a resource set to "off" allows no model', () => {
  const policy = require('../src/backend/governance/context');
  const decision = router.decide({ purpose: 'chat', primary: cloud, providers, resources: [] });
  assert.equal(decision.chosen.id, 'gem', 'no resource read: the user choice stands');
  const original = policy.canSend;
  policy.canSend = () => false;
  try { assert.equal(router.decide({ purpose: 'chat', primary: cloud, providers, resources: [{ resource: { id: 'x' }, type: 'sql' }] }).chosen, null); }
  finally { policy.canSend = original; }
});

test('a locked choice never moves to a model outside its group', () => {
  const locked = router.decide({ purpose: 'contract', primary: cloud, providers, locked: true, resources: [] });
  assert.deepEqual(locked.candidates.filter(item => !item.excluded).map(item => item.id), ['gem']);
  const grouped = router.decide({ purpose: 'contract', primary: cloud2, providers: [...providers, { ...cloud, id: 'gem2', modelGroup: 'đám mây' }], locked: true, resources: [] });
  assert.deepEqual(grouped.candidates.filter(item => !item.excluded).map(item => item.id).sort(), ['gem2', 'oai']);
});

test('a local primary stays local unless cloud fallback is allowed', () => {
  const stays = router.decide({ purpose: 'chat', primary: local, providers, resources: [], env: {} });
  assert.deepEqual(stays.candidates.filter(item => item.excluded?.rule === 'local_stays_local').map(item => item.id).sort(), ['gem', 'lms', 'oai'],
    'LM Studio counts as cloud for this rule, as in prepare.js today');
  const allowed = router.decide({ purpose: 'chat', primary: local, providers, resources: [], env: { LOCAL_MODEL_ALLOW_CLOUD_FALLBACK: 'true' } });
  assert.equal(allowed.candidates.filter(item => item.excluded?.rule === 'local_stays_local').length, 0);
});

test('a purpose that needs a free tool loop prefers a T1 model over a weaker choice', () => {
  const decision = router.decide({ purpose: 'tool_loop', primary: local, providers, resources: [], env: { LOCAL_MODEL_ALLOW_CLOUD_FALLBACK: 'true' } });
  assert.equal(decision.candidates.find(item => item.id === 'oll').tier, 'T2');
  assert.equal(decision.chosen.tier, 'T1');
  assert.equal(router.decide({ purpose: 'contract', primary: local, providers, resources: [], env: { LOCAL_MODEL_ALLOW_CLOUD_FALLBACK: 'true' } }).chosen.id, 'oll', 'a contract call keeps the user choice');
  const big = router.decide({ purpose: 'chat', primary: cloud, providers, resources: [], needs: { minContext: 200000 } });
  assert.equal(big.candidates.find(item => item.id === 'oll').excluded.rule, 'capability');
});

test('ROUTER_MODE=shadow (the default) records the pick next to the model used and does not reroute', async t => {
  const llm = require('../src/backend/llm');
  const spans = [];
  const seen = [];
  t.mock.method(require('../src/backend/llm/adapters'), 'call', async provider => { seen.push(provider.id); return { role: 'assistant', content: 'ok' }; });
  const outer = process.env.ROUTER_MODE;
  delete process.env.ROUTER_MODE;
  t.after(() => { if (outer === undefined) delete process.env.ROUTER_MODE; else process.env.ROUTER_MODE = outer; });
  const pass = (req, next) => next(req);
  const replace = Object.fromEntries(require('../src/backend/llm/middleware').ORDER.filter(name => name !== 'trace').map(name => [name, pass]));
  await llm.createLlmClient({ requestId: 'r', signal: new AbortController().signal, deadline: Date.now() + 5000, span: { record: entry => spans.push(entry) } }, { replace })
    .generate({ provider: local, messages: [{ role: 'user', content: 'x' }], purpose: 'tool_loop' });
  const shadow = spans.find(entry => entry.type === 'route.shadow');
  assert.equal(shadow.actual, 'oll');
  assert.equal(typeof shadow.agree, 'boolean');
  assert.deepEqual(seen, ['oll'], 'the call went to the model the caller chose');
  process.env.ROUTER_MODE = 'off';
  spans.length = 0;
  await llm.createLlmClient({ requestId: 'r', signal: new AbortController().signal, deadline: Date.now() + 5000, span: { record: entry => spans.push(entry) } }, { replace })
    .generate({ provider: local, messages: [{ role: 'user', content: 'x' }], purpose: 'chat' });
  assert.equal(spans.some(entry => entry.type === 'route.shadow'), false, 'ROUTER_MODE=off records nothing');
});

test('Phase 6.5 fallback chain: unlocked keeps the old list; active follows the rules; a locked choice falls back only inside its model group', () => {
  const chain = require('../src/backend/llm/router/chain');
  const gem2 = { ...cloud, id: 'gem2', modelGroup: 'đám mây', priority: 5 };
  const grouped = { ...cloud2 };
  const list = [...providers, gem2];
  const none = [];
  assert.equal(chain.build({ primary: cloud, providers: list, resources: none, env: {} }), null, 'not locked: prepare.js keeps its list');
  // Group fallback: only members of the locked provider's group, by priority.
  const group = chain.build({ primary: grouped, locked: true, providers: list, resources: none, env: {} });
  assert.deepEqual(group.candidates.map(item => item.id), ['oai', 'gem2']);
  assert.deepEqual([group.step.mode, group.step.group], ['model_group', 'đám mây']);
  assert.equal(chain.build({ primary: cloud, locked: true, providers: list, resources: none, env: {} }), null, 'no group: nothing to fall back to');
  // Active: the chosen model first, then what the rules allow, by score.
  const active = chain.build({ primary: cloud, providers: list, resources: none, governance, env: { ROUTER_MODE: 'active' } });
  assert.equal(active.candidates[0].id, 'gem');
  assert.deepEqual(new Set(active.candidates.map(item => item.id)), new Set(['gem', 'oai', 'oll', 'lms', 'gem2']));
  const localData = chain.build({ primary: cloud, providers: list, resources: localOnly, governance, env: { ROUTER_MODE: 'active' } });
  assert.deepEqual(localData.candidates.slice(1).map(item => item.id).sort(), ['lms', 'oll'], 'local-only data never falls back to a cloud model');
  assert.ok(localData.step.excluded.some(item => item.id === 'oai' && item.rule === 'data_policy'));
  const lockedActive = chain.build({ primary: grouped, locked: true, providers: list, resources: none, governance, env: { ROUTER_MODE: 'active' } });
  assert.deepEqual(lockedActive.candidates.map(item => item.id), ['oai', 'gem2']);
  const localPrimary = chain.build({ primary: local, providers: list, resources: none, governance, env: { ROUTER_MODE: 'active' } });
  // lmStudio has no local type, so provider_classifier (as prepare.js today) does not count it as local.
  assert.deepEqual(localPrimary.candidates.map(item => item.id), ['oll'], 'a local model stays local');
  assert.ok(localPrimary.step.excluded.every(item => item.rule === 'local_stays_local'));
});
