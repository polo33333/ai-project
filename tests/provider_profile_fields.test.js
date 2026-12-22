'use strict';

// Checklist 4.8: profile fields on provider records. Old records read as before with the
// fields worked out; the administrator may set them; an empty value derives them again.
// Runs on the isolated test data (tests/helpers/setup_isolated_data.js), never the real store.
const test = require('node:test');
const assert = require('node:assert/strict');
const manager = require('../src/backend/services/ai_provider_manager');

test('an old provider record reads with deployment, protocol and a merged profile worked out', () => {
  const old = { id: 'old-1', name: 'Ollama', type: 'local', apiFormat: 'ollama', baseUrl: 'http://localhost:11434', model: 'qwen2.5-coder', supportsToolCalling: false };
  const dto = manager.publicProvider(old);
  assert.equal(dto.deployment, 'local');
  assert.equal(dto.deploymentSource, 'derived');
  assert.equal(dto.protocol, 'ollama');
  assert.equal(dto.profile.family, 'qwen2.5');
  assert.equal(dto.profile.sources['tools.native'], 'admin');
  assert.equal(dto.profile.tools.native, false);
  assert.equal(Object.keys(old).length, 7, 'reading writes nothing back');
  const lmStudio = manager.publicProvider({ id: 'lm', name: 'LM Studio', type: 'openai_compatible', apiFormat: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'qwen3-8b' });
  assert.equal(lmStudio.deployment, 'local', 'LM Studio on this machine is local although it speaks the OpenAI protocol');
  assert.equal(lmStudio.protocol, 'openai_chat');
  assert.equal(manager.publicProvider({ id: 'c', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }).deployment, 'cloud');
});

test('the administrator sets profile fields, bad values are refused, empty values derive them again', t => {
  const created = manager.addProvider({ name: 'vLLM test', apiFormat: 'openai', baseUrl: 'http://10.0.0.5:8000/v1', model: 'llama3.1-8b',
    deployment: 'private', modelGroup: 'nội bộ', concurrency: '2', profileOverrides: '{"tools":{"native":true},"contextWindow":65536}' });
  t.after(() => manager.deleteProvider(created.id));
  assert.equal(created.deployment, 'private');
  assert.equal(created.deploymentSource, 'admin');
  assert.equal(created.modelGroup, 'nội bộ');
  assert.equal(created.concurrency, 2);
  assert.equal(created.profile.contextWindow, 65536);
  assert.equal(created.profile.sources.contextWindow, 'admin');
  assert.equal(created.profile.limits.concurrency, 2);
  assert.throws(() => manager.updateProvider(created.id, { deployment: 'moon' }), /local, private hoặc cloud/);
  assert.throws(() => manager.updateProvider(created.id, { protocol: 'smtp' }), /Giao thức/);
  assert.throws(() => manager.updateProvider(created.id, { concurrency: 0 }), /từ 1 đến 64/);
  assert.throws(() => manager.updateProvider(created.id, { profileOverrides: '{"apiKey":"x"}' }), /không hỗ trợ: apiKey/);
  assert.throws(() => manager.updateProvider(created.id, { profileOverrides: '{oops' }), /JSON hợp lệ/);
  const cleared = manager.updateProvider(created.id, { deployment: '', concurrency: '', profileOverrides: null });
  assert.equal(cleared.deployment, 'local', 'derived again from the private address');
  assert.equal(cleared.deploymentSource, 'derived');
  assert.equal(cleared.concurrency, undefined);
  assert.equal(cleared.profileOverrides, undefined);
  assert.equal(cleared.modelGroup, 'nội bộ', 'fields not in the update are kept');
  const stored = manager.getProviderForExecution(created.id);
  assert.equal('deployment' in stored, false);
});

test('capability detection is stored as the detected layer and a failed probe does not block', async t => {
  const created = manager.addProvider({ name: 'Down test', apiFormat: 'ollama', baseUrl: 'http://127.0.0.1:9', model: 'qwen3:8b' });
  t.after(() => manager.deleteProvider(created.id));
  const detected = await manager.detectCapabilities(created.id, { timeoutMs: 300 });
  assert.equal(detected.profile.detectProbes[0].ok, false);
  assert.ok(detected.profile.detectedAt);
  assert.equal(detected.profile.family, 'qwen3', 'the profile still merges the other layers');
});
