'use strict';

// A passing provider error (rate limit, 5xx) is retried once on the same provider.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDispatch } = require('../src/backend/agent/harness/steps/dispatch');
const { RequestExecutionBudget } = require('../src/backend/agent/harness/request_execution_budget');

function state(dispatch, extra = {}) {
  const provider = { id: 'cloud', name: 'Cloud', model: 'm', baseUrl: 'https://api.test.invalid', supportsToolCalling: true, contextWindow: 64000 };
  const s = { harness: { dispatch }, userMessage: 'q', provider, enabledToolNames: [], question: 'q', messages: [], context: { mode: 'general' }, onProgress: null,
    budget: new RequestExecutionBudget({ executionClass: 'remote', timeoutMs: 60000, maxModelCalls: 6, maxSqlAttempts: 3, maxToolCalls: 10 }),
    candidates: extra.candidates || [provider], plan: { outputs: {} }, requestTime: { today: '2026-11-12', weekdays: {} }, toolContext: {}, toolDefs: [], instruction: '',
    conversation: [], trace: { steps: [], iterations: 0, tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, available: false } },
    toolCalls: [], providerFallbacks: [], seen: new Set(), check: () => {}, activeProvider: provider };
  return s;
}
const messages = [{ role: 'system', content: 'rules' }, { role: 'user', content: 'xin chào' }];
const fail = (status, message = `HTTP ${status}`, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

test.beforeEach(() => { process.env.AI_PROVIDER_RETRY_WAIT_MS = '5'; });
test.after(() => { delete process.env.AI_PROVIDER_RETRY_WAIT_MS; });

for (const status of [429, 500, 503]) test(`HTTP ${status} once: the same provider answers on the second try`, async () => {
  let calls = 0;
  const s = state(async () => { if (++calls === 1) throw fail(status); return { content: 'Chào bạn', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }; });
  const response = await createDispatch(s)([], messages, 'v2_chat');
  assert.equal(response.content, 'Chào bạn');
  assert.equal(calls, 2);
  assert.deepEqual(s.trace.steps.filter(step => step.type === 'PROVIDER_RETRY').map(step => [step.providerId, step.status]), [['cloud', status]]);
  assert.deepEqual(s.providerFallbacks, []);
});

test('a provider that keeps failing is retried only once, then the error is reported', async () => {
  let calls = 0;
  const s = state(async () => { calls++; throw fail(429); });
  await assert.rejects(createDispatch(s)([], messages, 'v2_chat'), error => error.status === 429);
  assert.equal(calls, 2);
});

test('after the retry the next provider is used', async () => {
  const backup = { id: 'backup', name: 'Backup', model: 'b', baseUrl: 'https://backup.test.invalid', supportsToolCalling: true, contextWindow: 64000 };
  const order = [];
  const s = state(async provider => { order.push(provider.id); if (provider.id === 'cloud') throw fail(503); return { content: 'ok' }; });
  s.candidates = [s.provider, backup];
  assert.equal((await createDispatch(s)([], messages, 'v2_chat')).content, 'ok');
  assert.deepEqual(order, ['cloud', 'cloud', 'backup']);
  assert.equal(s.providerFallbacks[0].toProviderId, 'backup');
});

for (const [name, error] of [['an invalid request (400)', fail(400)], ['a quota set by the administrator', fail(429, 'Đã hết hạn mức hôm nay', 'AI_ACCOUNT_QUOTA')]])
  test(`${name} is not retried`, async () => {
    let calls = 0;
    const s = state(async () => { calls++; throw error; });
    await assert.rejects(createDispatch(s)([], messages, 'v2_chat'));
    assert.equal(calls, 1);
    assert.equal(s.trace.steps.filter(step => step.type === 'PROVIDER_RETRY').length, 0);
  });

test('AI_PROVIDER_RETRY_WAIT_MS=0 switches the retry off', async () => {
  process.env.AI_PROVIDER_RETRY_WAIT_MS = '0';
  let calls = 0;
  const s = state(async () => { calls++; throw fail(503); });
  await assert.rejects(createDispatch(s)([], messages, 'v2_chat'));
  assert.equal(calls, 1);
});
