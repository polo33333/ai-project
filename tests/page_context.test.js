'use strict';

// The host page the user has open steers how a question without a subject is read (v2 pipeline).
const test = require('node:test');
const assert = require('node:assert/strict');
const signal = require('../src/backend/knowledge/rag/signal');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');

const table = { tableId: 's::bts', tableName: 'T_BTS', schemaName: 'dbo', dbSourceId: 's', isActive: true,
  columns: [{ columnName: 'BTSStationID', dataType: 'INT', isPrimaryKey: true, displayName: 'ID' }, { columnName: 'BTSName', dataType: 'NVARCHAR', displayName: 'Tên trạm' }] };

function setup(t) {
  process.env.V2_CONTRACT_CACHE = 'off';
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => [table]);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  t.mock.method(signal, 'documentSignal', async () => ({ strength: 'none', reason: 'below_threshold', score: 0.1, threshold: 0.6 }));
  t.mock.method(signal, 'routableDocuments', () => []);
  const seen = { searches: [], prompts: [] };
  const toolManager = { executeTool: async (name, args) => {
    if (name !== 'search_schema') return { success: false, error: `unexpected ${name}` };
    seen.searches.push(args.query);
    return { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: ['T_BTS'], tableDirectory: [{ tableName: 'T_BTS' }], intentCatalog: [{ tableName: 'T_BTS', columns: [] }], tables: [] } };
  } };
  const dispatch = async (definitions, messages) => {
    if (definitions[0]?.function?.name === 'plan_query') {
      seen.prompts.push(messages[1].content);
      return { tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify({ kind: 'chat' }) } }] };
    }
    return { content: 'Chào bạn.' };
  };
  const ask = (question, pageContext) => pipeline.run({ question, plan: { outputs: { data: false } }, context: { session: {}, pageContext }, dispatch, toolManager,
    trace: { steps: [] }, toolCalls: [], requestTime: { today: '2026-12-01' }, conversation: [{ role: 'system', content: 'persona' }],
    toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query'], dbSourceId: 's', modelDestination: { id: 'cloud', local: false } } });
  return { ask, seen };
}

test('the open page reaches schema retrieval and the contract prompt, never as the question itself', async t => {
  const { ask, seen } = setup(t);
  await ask('Có bao nhiêu cái sắp hết hạn?', { title: 'Quản lý trạm BTS', path: '/Manage/BTS' });
  assert.equal(seen.searches[0], 'Có bao nhiêu cái sắp hết hạn?\nQuản lý trạm BTS');
  assert.match(seen.prompts[0], /CURRENT_PAGE: \{"title":"Quản lý trạm BTS","path":"\/Manage\/BTS"\}\n[^\n]*never evidence for a filter value\.\nQUESTION: Có bao nhiêu cái sắp hết hạn\?$/);
  await ask('Có bao nhiêu cái sắp hết hạn?', null);
  assert.equal(seen.searches[1], 'Có bao nhiêu cái sắp hết hạn?');
  assert.doesNotMatch(seen.prompts[1], /CURRENT_PAGE/);
});
