'use strict';

// Checklist 4.10/4.11: the former direct callers use llm.dispatch(purpose, ...): the call goes
// through dispatchToProvider and the gateway under its purpose, and text2sql_agent's model call
// gets the PII filter its own HTTP calls lacked (removed in Phase 8).
const test = require('node:test');
const assert = require('node:assert/strict');
const llm = require('../src/backend/llm');
const adapters = require('../src/backend/assistant/adapters');
const protocolAdapters = require('../src/backend/llm/adapters');
const spans = require('../src/backend/llm/spans');

const REMOTE = { id: 'remote-1', name: 'Remote', model: 'm', baseUrl: 'https://api.example.test/v1', apiKey: 'k' };
const PHONE = '0912345678';

function stub(t, name, implementation) {
  const original = adapters[name];
  adapters[name] = implementation;
  t.after(() => { adapters[name] = original; });
}
const stubProtocol = (t, implementation) => t.mock.method(protocolAdapters, 'call', implementation);

test('llm.dispatch goes through dispatchToProvider with its purpose, arguments otherwise unchanged', async t => {
  const seen = [];
  stub(t, 'dispatchToProvider', async (...args) => { seen.push(args); return { role: 'assistant', content: 'cũ' }; });
  const signal = new AbortController().signal;
  const options = { purpose: 'web_answer', onAnswer: () => {} };
  const response = await llm.dispatch('web_answer', REMOTE, [{ role: 'user', content: 'x' }], [], signal, options);
  assert.equal(response.content, 'cũ');
  assert.deepEqual(seen[0], [REMOTE, [{ role: 'user', content: 'x' }], [], signal, { ...options, llmPurpose: 'web_answer' }]);
  await assert.rejects(llm.dispatch('nope', REMOTE, []), /LLM_PURPOSE_UNKNOWN/);
});

test('the call reaches the gateway under its purpose', async t => {
  const adapterOptions = [];
  stubProtocol(t, async (provider, messages, tools, signal, options) => { adapterOptions.push(options); return { role: 'assistant', content: 'mới', usage: { totalTokens: 3 } }; });
  spans.clear();
  const response = await llm.dispatch('page_chat_summary', REMOTE, [{ role: 'user', content: 'x' }], [], new AbortController().signal, { purpose: 'conversation_summary' });
  assert.equal(response.content, 'mới');
  assert.equal('llmPurpose' in adapterOptions[0], false, 'the purpose stays at the gateway');
  assert.equal(adapterOptions[0].purpose, 'conversation_summary');
  const span = spans.recent('LLM_CALL').at(-1);
  assert.equal(span.purpose, 'page_chat_summary');
});

test('text2sql_agent goes through the gateway with the PII filter, never its own HTTP call', async t => {
  const agent = require('../src/backend/services/text2sql_agent');
  const usage = require('../src/backend/services/ai_usage_service');
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const fetched = [];
  globalThis.fetch = async (url, init) => { fetched.push({ url, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'SELECT 1' } }] }) }; };
  const originalCheck = usage.service.check, originalRecord = usage.service.record;
  usage.service.check = async () => {}; usage.service.record = async () => {};
  t.after(() => { usage.service.check = originalCheck; usage.service.record = originalRecord; });

  const sent = [];
  stubProtocol(t, async (provider, messages) => { sent.push(messages); return { role: 'assistant', content: 'SELECT 2' }; });
  spans.clear();
  const routed = await agent.callLlmApi(REMOTE, 'rules', `số ${PHONE}`);
  assert.deepEqual(routed, { text: 'SELECT 2', source: 'live_llm' });
  assert.equal(fetched.length, 0, 'no own HTTP call');
  assert.equal(JSON.stringify(sent[0]).includes(PHONE), false, 'the phone number is masked before a remote model');
  assert.equal(spans.recent('LLM_CALL').at(-1).purpose, 'text_to_sql');

  t.mock.restoreAll();
  usage.service.check = async () => {}; usage.service.record = async () => {};
  stubProtocol(t, async () => { throw Object.assign(new Error('HTTP 401'), { status: 401 }); });
  const failed = await agent.callLlmApi(REMOTE, 'rules', 'x');
  assert.match(failed.error, /HTTP 401/);
});
