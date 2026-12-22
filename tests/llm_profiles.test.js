'use strict';

// Phase 4 model profiles: layer merge with sources, deployment apart from protocol, tiers by
// the 04 §A.4 table, schema dialect transforms that keep every valid value valid, and the
// capability probes against fake servers.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Ajv = require('ajv');

const registry = require('../src/backend/llm/profiles/registry');
const { tierOf } = require('../src/backend/llm/profiles/tiers');
const dialect = require('../src/backend/llm/profiles/schema_dialect');
const { detect } = require('../src/backend/llm/profiles/detect');

test('layers merge in order and every field names its source', () => {
  const provider = { id: 'g', model: 'gemini-3-flash-preview', baseUrl: 'https://generativelanguage.googleapis.com', apiFormat: 'gemini',
    supportsToolCalling: true, contextWindow: 64000, profileOverrides: { vision: false } };
  const profile = registry.profileOf(provider, { detected: { contextWindow: 1000000, caching: { minPrefixTokens: 2048 } } });
  assert.equal(profile.family, 'gemini-flash');
  assert.equal(profile.sources.family, 'family');
  assert.equal(profile.contextWindow, 64000, 'the administrator wins over detection');
  assert.equal(profile.sources.contextWindow, 'admin');
  assert.equal(profile.caching.minPrefixTokens, 2048);
  assert.equal(profile.sources['caching.minPrefixTokens'], 'detected');
  assert.equal(profile.caching.implicit, true, 'a nested field the detection did not set keeps the family value');
  assert.equal(profile.vision, false);
  assert.equal(profile.sources.vision, 'admin');
  assert.equal(profile.deployment, 'cloud');
  assert.equal(profile.protocol, 'gemini');
  assert.equal(profile.structured.dialect, 'gemini');
  assert.match(profile.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(registry.profileOf(provider, { detected: { contextWindow: 1000000, caching: { minPrefixTokens: 2048 } } }).fingerprint, profile.fingerprint, 'stable');
  assert.notEqual(registry.profileOf({ ...provider, contextWindow: 32000 }).fingerprint, profile.fingerprint);
  const unknown = registry.profileOf({ id: 'x', model: 'my-model', baseUrl: 'https://api.example.test/v1' });
  assert.equal(unknown.family, 'unknown');
  assert.equal(unknown.contextWindow, 8192);
  assert.equal(unknown.tools.native, false);
});

test('where a model runs is set apart from its protocol', () => {
  const cases = [
    [{ baseUrl: 'http://localhost:1234/v1', apiFormat: 'openai' }, 'local'],          // LM Studio
    [{ baseUrl: 'http://127.0.0.1:8000/v1' }, 'local'],                                 // vLLM
    [{ baseUrl: 'http://192.168.1.20:8080/v1' }, 'local'],
    [{ baseUrl: 'http://100.115.98.14:8000/v1' }, 'local'],
    [{ baseUrl: 'http://gpu-box:11434', apiFormat: 'ollama' }, 'local'],
    [{ baseUrl: 'https://api.openai.com/v1' }, 'cloud'],
    [{ baseUrl: 'https://openrouter.ai/api/v1' }, 'cloud'],
    [{ baseUrl: 'https://llm.company.example/v1', deployment: 'private' }, 'private'],
    [{ baseUrl: 'http://localhost:1234/v1', deployment: 'cloud' }, 'cloud']
  ];
  for (const [provider, expected] of cases) assert.equal(registry.deploymentOf(provider), expected, provider.baseUrl);
  assert.equal(registry.profileOf({ id: 'lm', model: 'qwen3-8b', baseUrl: 'http://localhost:1234/v1' }).protocol, 'openai_chat');
});

test('tiers follow the 04 §A.4 table and mark unmeasured tiers as provisional', () => {
  const base = { contextWindow: 128000, deployment: 'cloud', tools: { native: true, reliability: null }, structured: { constrained: 'json_schema', reliability: null } };
  assert.deepEqual(tierOf(base), { tier: 'T1', provisional: true, unmeasured: ['tools', 'structured'] });
  assert.equal(tierOf({ ...base, tools: { native: true, reliability: 0.97 }, structured: { constrained: 'json_schema', reliability: 0.99 } }).provisional, false);
  assert.equal(tierOf({ ...base, tools: { native: true, reliability: 0.9 } }).tier, 'T2', 'unreliable tools: no free tool loop');
  assert.equal(tierOf({ ...base, deployment: 'local' }).tier, 'T2', 'a local model needs measured tool reliability for T1');
  assert.equal(tierOf({ ...base, contextWindow: 16384 }).tier, 'T2');
  assert.equal(tierOf({ ...base, contextWindow: 4096 }).tier, 'T3');
  assert.equal(tierOf({ ...base, structured: { constrained: 'grammar', reliability: 0.8 } }).tier, 'T3');
  assert.equal(tierOf({ contextWindow: 32768, deployment: 'local', tools: { native: false }, structured: { constrained: 'none' } }).tier, 'T3');
  const local = registry.profileOf({ id: 'l', model: 'qwen2.5-coder:7b', baseUrl: 'http://localhost:11434', apiFormat: 'ollama', supportsToolCalling: false });
  assert.equal(local.tier, 'T2');
  assert.equal(local.sources.tier, 'default', 'no measurement yet');
});

test('dialect transforms only loosen a schema, so Ajv on the original still decides', () => {
  const schema = {
    type: 'object', additionalProperties: false, required: ['kind'],
    properties: {
      kind: { type: 'string', enum: ['data', 'chat'] },
      root: { type: 'string', pattern: '^[A-Za-z_]+$', maxLength: 60 },
      when: { type: 'string', format: 'date' },
      filter: { $ref: '#/$defs/filter' },
      value: { oneOf: [{ type: 'string' }, { type: 'number', minimum: 0 }] }
    },
    $defs: { filter: { type: 'object', properties: { ref: { type: 'string' }, op: { type: 'string', enum: ['eq', 'gte'] } }, required: ['ref'] } }
  };
  const samples = [{ kind: 'data', root: 'T_BTS', when: '2026-12-19', filter: { ref: 'a', op: 'eq' }, value: 3 }, { kind: 'chat' }, { kind: 'data', value: 'x' },
    { kind: 'other' }, { kind: 'data', root: 'bad name' }, { kind: 'data', filter: {} }, { kind: 'data', extra: 1 }, { root: 'T' }];
  const withFormats = () => { const ajv = new Ajv({ strict: false }); require('ajv-formats')(ajv); return ajv; };
  const original = withFormats().compile(schema);
  for (const name of Object.keys(dialect.DIALECTS)) {
    const { schema: sent, changes } = dialect.transform(schema, name);
    const check = withFormats().compile(sent);
    for (const sample of samples) if (original(sample)) assert.ok(check(sample), `${name}: ${JSON.stringify(sample)} stays valid`);
    if (name === 'gemini') {
      assert.equal(JSON.stringify(sent).includes('$ref'), false);
      assert.equal(sent.properties.filter.required[0], 'ref', '$ref inlined');
      assert.ok(sent.properties.value.anyOf);
      assert.equal(sent.properties.root.pattern, undefined);
      assert.ok(changes.includes('$ref inlined'));
    }
    if (name === 'default') assert.deepEqual(changes, []);
  }
  assert.deepEqual(dialect.transform({ $defs: { n: { type: 'object', properties: { next: { $ref: '#/$defs/n' } } } }, $ref: '#/$defs/n' }, 'gemini').changes,
    ['$defs removed', '$ref inlined', 'recursive $ref dropped']);
});

function fakeServer(routes) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const route = routes[`${req.method} ${req.url}`];
      if (!route) { res.writeHead(404); res.end('{}'); return; }
      if (route === 'hang') return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(route));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('capability probes for Ollama, llama.cpp and OpenAI-compatible servers; failures never block', async t => {
  const { server, base } = await fakeServer({
    'POST /api/show': { capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen3.context_length': 40960 }, details: { family: 'qwen3' } },
    'GET /props': { default_generation_settings: { n_ctx: 16384 } },
    'GET /v1/models': { data: [{ id: 'served-model', max_model_len: 32768 }] }
  });
  t.after(() => server.close());
  const ollama = await detect({ model: 'qwen3:8b', baseUrl: base, apiFormat: 'ollama' });
  assert.deepEqual(ollama.fields.tools, { native: true });
  assert.equal(ollama.fields.contextWindow, 40960);
  assert.equal(ollama.fields.reasoning.control, 'toggle');
  assert.equal(ollama.probes[0].ok, true);
  const llama = await detect({ model: 'served-model', baseUrl: `${base}/v1` });
  assert.deepEqual(llama.probes.map(probe => [probe.probe, probe.ok]), [['llamacpp_props', true], ['openai_models', true]]);
  assert.equal(llama.fields.contextWindow, 32768, 'the model listing is asked last and is more specific');
  assert.equal(llama.fields.structured.constrained, 'json_schema');
  const missing = await detect({ model: 'other', baseUrl: `${base}/v1` });
  assert.equal(missing.probes[1].listed, false);
  const merged = registry.profileOf({ id: 'p', model: 'qwen3:8b', baseUrl: base, apiFormat: 'ollama', profileDetected: ollama });
  assert.equal(merged.contextWindow, 40960);
  assert.equal(merged.sources.contextWindow, 'detected');
});

test('a probe that hangs or a server that is down gives an empty result, not an error', async t => {
  const { server, base } = await fakeServer({ 'GET /props': 'hang', 'GET /v1/models': 'hang' });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const started = Date.now();
  const slow = await detect({ model: 'm', baseUrl: `${base}/v1` }, { timeoutMs: 50 });
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(slow.fields, {});
  assert.deepEqual(slow.probes.map(probe => probe.error), ['timeout', 'timeout']);
  const down = await detect({ model: 'm', baseUrl: 'http://127.0.0.1:9', apiFormat: 'ollama' }, { timeoutMs: 500 });
  assert.equal(down.probes[0].ok, false);
});
