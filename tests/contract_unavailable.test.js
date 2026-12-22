'use strict';

// A measure or ranking basis the catalog does not hold is said plainly, not answered with a broad list.
const test = require('node:test');
process.env.V2_DATA_LOOKUP = 'off'; // looking words up in the data is tested in data_lookup.test.js
const assert = require('node:assert/strict');
const signal = require('../src/backend/knowledge/rag/signal');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');

const table = { tableId: 's::route', tableName: 'T_CableRoute', schemaName: 'dbo', dbSourceId: 's', isActive: true, semanticModel: { entity: 'Tuyến hạ tầng ngầm' },
  columns: [{ columnName: 'CableRouteID', dataType: 'INT', isPrimaryKey: true, displayName: 'ID tuyến hạ tầng ngầm' },
    { columnName: 'CableRouteName', dataType: 'NVARCHAR', displayName: 'Tên tuyến hạ tầng ngầm' },
    { columnName: 'PiQty', dataType: 'SMALLINT', displayName: 'Số lượng ống Pi' },
    { columnName: 'CreateDate', dataType: 'DATETIME', displayName: 'Ngày tạo bản ghi' }] };

test('a superlative over a measure the data lacks gets an honest answer and runs no SQL', async t => {
  process.env.V2_CONTRACT_CACHE = 'off';
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => [table]);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  t.mock.method(signal, 'documentSignal', async () => ({ strength: 'none', reason: 'below_threshold', score: 0.1, threshold: 0.6 }));
  t.mock.method(signal, 'routableDocuments', () => []);
  const executed = [];
  const toolManager = { executeTool: async (name, args) => {
    executed.push(name);
    return name === 'search_schema'
      ? { success: true, result: { mode: 'data', dbSourceId: 's', selectedTables: ['T_CableRoute'], tableDirectory: [{ tableName: 'T_CableRoute' }], intentCatalog: [{ tableName: 'T_CableRoute', columns: [] }], tables: [] } }
      : { success: false, error: `unexpected ${name}` };
  } };
  const dispatch = async definitions => definitions[0]?.function?.name === 'plan_query'
    ? { tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify({ kind: 'data', root: 'T_CableRoute', operation: 'list',
      unavailable: [{ term: 'số km', evidence: 'số km dài nhất' }] }) } }] }
    : { content: '' };
  const trace = { steps: [] };
  const result = await pipeline.run({ question: 'tuyến nào có số km dài nhất trong hạ tầng ngầm', plan: { outputs: { data: true } }, context: { session: {} }, dispatch, toolManager,
    trace, toolCalls: [], requestTime: { today: '2026-12-01' }, conversation: [{ role: 'system', content: 'persona' }],
    toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query'], dbSourceId: 's', modelDestination: { id: 'cloud', local: false } } });
  assert.equal(result.status, 'NO_DATA');
  assert.equal(result.reply, 'Dữ liệu hiện có không ghi **số km** của **Tuyến hạ tầng ngầm**, nên chưa thể trả lời chính xác yêu cầu này.'
    + '\n\nThông tin đang có: Tên tuyến hạ tầng ngầm, Số lượng ống Pi.');
  assert.deepEqual(executed, ['search_schema'], 'no SQL ran');
  assert.ok(trace.steps.some(step => step.type === 'V2_UNAVAILABLE'));
});

test('an unavailable term must be quoted from the question', () => {
  const question = 'tuyến nào có số km dài nhất';
  assert.deepEqual(pipeline.unavailableTerms({ unavailable: [{ term: 'số km', evidence: 'Số  km' }] }, question), ['số km']);
  assert.deepEqual(pipeline.unavailableTerms({ unavailable: [{ term: 'diện tích', evidence: 'diện tích' }] }, question), []);
  assert.deepEqual(pipeline.unavailableTerms({}, question), []);
});
