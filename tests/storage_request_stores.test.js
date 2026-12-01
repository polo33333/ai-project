'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { requestStores } = require('../src/backend/storage/request_stores');

test('logout only loads fresh authentication, regardless of unrelated history or schema size', () => {
  assert.deepEqual(requestStores({ method: 'POST', url: '/api/auth/logout' }),
    ['accounts.json', 'sessions.json', 'account_roles.json', 'account_function_groups.json']);
});

test('relationship reads load both relationships and their dictionary identities', () => {
  const files = requestStores({ method: 'GET', url: '/api/dictionary/relationships' });
  assert.ok(files.includes('table_relationships.json'));
  assert.ok(files.includes('dictionary.json'));
});

test('common saves load only audited dependencies and fresh authentication', () => {
  for (const url of ['/api/dictionary/save-table-configuration','/api/ai-providers/update','/api/persona']) {
    const files=requestStores({method:'POST',url});
    for (const file of ['accounts.json','sessions.json','account_roles.json','account_function_groups.json','logs.json']) assert.ok(files.includes(file));
    assert.ok(!files.includes('chat_history.json'));
    assert.ok(!files.includes('conversation_memory.json'));
  }
  assert.equal(requestStores({method:'POST',url:'/api/tools/execute'}),undefined);
});

test('workflow catalog reads avoid unrelated application stores and retain fresh authentication', () => {
  for (const url of ['/api/workflow-plugins', '/api/question-templates']) {
    assert.deepEqual(requestStores({ method: 'GET', url }), ['accounts.json', 'sessions.json', 'account_roles.json', 'account_function_groups.json']);
    assert.equal(requestStores({ method: 'POST', url }), undefined, 'Mutations keep the full scope');
  }
  // Switching a package on or off writes only the automation repository.
  for (const url of ['/api/workflow-plugins/contract_lookup/enabled', '/admin/api/workflow-plugins/contract_lookup/enabled'])
    assert.deepEqual(requestStores({ method: 'POST', url }), ['accounts.json', 'sessions.json', 'account_roles.json', 'account_function_groups.json']);
  for (const action of ['publish', 'test', 'validate']) assert.equal(requestStores({ method: 'POST', url: `/api/workflow-plugins/contract_lookup/${action}` }), undefined);
  const files = requestStores({ method: 'GET', url: '/api/automation-runs?summary=1' });
  assert.ok(files.includes('dictionary.json'));
  assert.ok(files.includes('table_relationships.json'));
  assert.ok(!files.includes('chat_history.json'));
});
test('individual workflow polling is scoped and never falls back to full chat history', () => {
  for (const id of ['auto_test', 'auto_f25126114f25131574eacde2af6e457acca8ccd3']) {
    assert.deepEqual(requestStores({ method: 'GET', url: `/api/automation-runs/${id}?refresh=1` }),
      ['accounts.json','sessions.json','account_roles.json','account_function_groups.json','dictionary.json','table_relationships.json','db_sources.json','library.json']);
    for (const suffix of ['events?after=1', 'artifacts/report-id'])
      assert.deepEqual(requestStores({ method: 'GET', url: `/api/automation-runs/${id}/${suffix}` }), ['accounts.json','sessions.json','account_roles.json','account_function_groups.json','db_sources.json','library.json']);
    assert.equal(requestStores({ method: 'POST', url: `/api/automation-runs/${id}/inputs` }), undefined);
  }
});

test('chat requests load every store except the chat history', () => {
  for (const url of ['/api/intelligent-core/chat/stream', '/api/intelligent-core/chat', '/api/embed/chat', '/chat/api/intelligent-core/chat/stream', '/api/v1/chat/completions']) {
    const files = requestStores({ method: 'POST', url });
    assert.ok(!files.includes('chat_history.json'), url);
    for (const file of ['chat_feedback.json', 'accounts.json', 'sessions.json', 'ai_providers.json', 'conversation_memory.json', 'db_sources.json', 'embed_chat_configs.json', 'api_keys.json'])
      assert.ok(files.includes(file), `${url} ${file}`);
  }
  assert.ok(!requestStores({ method: 'POST', url: '/api/chat/attachments' }).includes('chat_history.json'));
});

test('rating an answer loads only the feedback store and authentication', () => {
  for (const [method, url] of [['POST', '/api/chat-feedback'], ['PUT', '/api/chat-feedback/review'], ['POST', '/chat/api/chat-feedback']])
    assert.deepEqual(requestStores({ method, url }), ['accounts.json', 'sessions.json', 'account_roles.json', 'account_function_groups.json', 'chat_feedback.json'], url);
});
