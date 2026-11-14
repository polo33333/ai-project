'use strict';

// The first contract call of the v2 pipeline is reused when its whole prompt repeats.
const test = require('node:test');
const assert = require('node:assert/strict');
const signal = require('../src/backend/knowledge/rag/signal');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');
const modelCost = require('../src/backend/utils/model_cost');

const table = { tableId: 's::testrows', tableName: 'TestRows', schemaName: 'dbo', dbSourceId: 's', isActive: true,
  columns: [{ columnName: 'ID', dataType: 'INT', isPrimaryKey: true, displayName: 'ID' }, { columnName: 'Qty', dataType: 'FLOAT', displayName: 'Sản lượng' }] };

function setup(t) {
  process.env.V2_CONTRACT_CACHE = 'on';
  pipeline.contractCache.clear();
  t.after(() => { process.env.V2_CONTRACT_CACHE = 'off'; pipeline.contractCache.clear(); });
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => [table]);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  t.mock.method(signal, 'documentSignal', async () => ({ strength: 'none', reason: 'below_threshold', score: 0.1, threshold: 0.6 }));
  t.mock.method(signal, 'routableDocuments', () => []);
  const stages = [];
  const toolManager = { executeTool: async name => name === 'search_schema'
    ? { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: ['TestRows'], tableDirectory: [{ tableName: 'TestRows' }], intentCatalog: [{ tableName: 'TestRows', columns: [] }], tables: [] } }
    : { success: false, error: `unexpected ${name}` } };
  const dispatch = async (definitions, _messages, stage) => {
    stages.push(stage);
    if (definitions[0]?.function?.name === 'plan_query') return { usage: { inputTokens: 6000, outputTokens: 20, totalTokens: 6020 },
      tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify({ kind: 'chat' }) } }] };
    return { content: 'Chào bạn.' };
  };
  const ask = (question, extra = {}) => {
    const trace = { steps: [] };
    return pipeline.run({ question, plan: { outputs: { data: false } }, context: { session: {} }, dispatch, toolManager, trace, toolCalls: [],
      requestTime: { today: extra.today || '2026-11-12' }, conversation: [{ role: 'system', content: 'persona' }],
      toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query'], dbSourceId: 's', modelDestination: { id: extra.model || 'cloud', local: false } } })
      .then(result => ({ result, trace }));
  };
  return { ask, stages };
}

test('the same prompt reuses the contract; a different question, day or model does not', async t => {
  const { ask, stages } = setup(t);
  const first = await ask('Ứng dụng này dùng để làm gì?');
  assert.equal(first.result.reply, 'Chào bạn.');
  assert.deepEqual(stages, ['v2_contract', 'v2_chat']);
  const second = await ask('Ứng dụng này dùng để làm gì?');
  assert.equal(second.result.reply, 'Chào bạn.');
  assert.deepEqual(stages, ['v2_contract', 'v2_chat', 'v2_chat'], 'no second contract call');
  assert.ok(second.trace.steps.some(step => step.type === 'V2_CONTRACT_CACHE' && step.hit));
  assert.deepEqual(second.trace.steps.find(step => step.type === 'V2_CONTRACT').contract, { kind: 'chat' });

  for (const [question, extra] of [['Ứng dụng này có những gì?', {}], ['Ứng dụng này dùng để làm gì?', { today: '2026-11-13' }], ['Ứng dụng này dùng để làm gì?', { model: 'other' }]]) {
    const before = stages.filter(stage => stage === 'v2_contract').length;
    await ask(question, extra);
    assert.equal(stages.filter(stage => stage === 'v2_contract').length, before + 1, JSON.stringify([question, extra]));
  }
});

test('the cache is off when V2_CONTRACT_CACHE=off', async t => {
  const { ask, stages } = setup(t);
  process.env.V2_CONTRACT_CACHE = 'off';
  await ask('Ứng dụng này dùng để làm gì?');
  await ask('Ứng dụng này dùng để làm gì?');
  assert.equal(stages.filter(stage => stage === 'v2_contract').length, 2);
});

test('a stored answer carries no usage, so a reuse is not counted as a model call', () => {
  process.env.V2_CONTRACT_CACHE = 'on';
  const key = pipeline.contractCache.key('m', [{ role: 'user', content: 'x' }]);
  pipeline.contractCache.set(key, { content: null, tool_calls: [{ id: '1' }], usage: { totalTokens: 9 }, finish_reason: 'STOP' });
  const stored = pipeline.contractCache.get(key);
  assert.equal(stored.usage, undefined);
  assert.deepEqual(stored.tool_calls, [{ id: '1' }]);
  pipeline.contractCache.delete(key);
  assert.equal(pipeline.contractCache.get(key), null);
  process.env.V2_CONTRACT_CACHE = 'off';
  assert.equal(pipeline.contractCache.key('m', []), null);
});

test('cost is worked out from input, cached input, output and thinking prices', () => {
  const provider = { tokenCost: 0.0001, outputCost: 0.0004, cachedInputCost: 0.00001 };
  const usage = { inputTokens: 8000, cachedInputTokens: 3000, outputTokens: 32, reasoningTokens: 824, totalTokens: 8856 };
  assert.ok(Math.abs(modelCost.cost(provider, usage) - (5000 * 0.0001 + 3000 * 0.00001 + 856 * 0.0004) / 1000) < 1e-12);
  // Thinking a provider folds into the total without naming it is still billed as output.
  assert.ok(Math.abs(modelCost.cost(provider, { inputTokens: 8000, outputTokens: 32, totalTokens: 8856 }) - (8000 * 0.0001 + 856 * 0.0004) / 1000) < 1e-12);
  // Only the old single price configured: every token at that price, as before.
  assert.ok(Math.abs(modelCost.cost({ tokenCost: 0.0001 }, usage) - 8856 * 0.0001 / 1000) < 1e-12);
  assert.ok(Math.abs(modelCost.cost({ tokenCost: 0.0001 }, { totalTokens: 1000 }) - 0.0001) < 1e-12);
  assert.equal(modelCost.cost(provider, null), undefined);
  assert.deepEqual(modelCost.prices({ tokenCost: 0.0002, outputCost: '', cachedInputCost: null }), { input: 0.0002, output: 0.0002, cachedInput: 0.0002 });
});
