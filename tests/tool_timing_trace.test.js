'use strict';

// The v2 pipeline keeps how long each tool ran (schema lookup, SQL) in the turn's tool calls,
// so a benchmark can take SQL time out of a turn's latency and see the harness's own time.
const test = require('node:test');
const assert = require('node:assert/strict');
const signal = require('../src/backend/knowledge/rag/signal');
const pipeline = require('../src/backend/agent/pipeline/contract_pipeline');

const table = { tableId: 's::testrows', tableName: 'TestRows', schemaName: 'dbo', dbSourceId: 's', isActive: true,
  columns: [{ columnName: 'ID', dataType: 'INT', isPrimaryKey: true, displayName: 'ID' }, { columnName: 'Code', dataType: 'NVARCHAR', displayName: 'Mã' }] };

test('the schema lookup and the SQL run keep their durations in the tool calls', async t => {
  process.env.V2_CONTRACT_CACHE = 'off';
  t.mock.method(require('../src/backend/services/dictionary_service'), 'getGroupedTables', () => [table]);
  t.mock.method(require('../src/backend/services/relationship_service'), 'verifiedRelationships', () => []);
  t.mock.method(signal, 'documentSignal', async () => ({ strength: 'none', reason: 'below_threshold', score: 0.1, threshold: 0.6 }));
  t.mock.method(signal, 'routableDocuments', () => []);
  const toolManager = { executeTool: async (name, args) => {
    if (name === 'search_schema') return { success: true, durationMs: 7,
      result: { mode: 'data', dbSourceId: 's', selectedTables: ['TestRows'], tableDirectory: [{ tableName: 'TestRows' }], intentCatalog: [{ tableName: 'TestRows', columns: [] }], tables: [] } };
    if (name === 'execute_sql_query') return { success: true, durationMs: 41,
      result: { sql: args.sql, rows: [{ ID: 1, Code: 'A1' }, { ID: 2, Code: 'B2' }], columns: ['ID', 'Code'], rowCount: 2, hasMore: false, dbSourceId: 's' } };
    return { success: false, error: `unexpected ${name}` };
  } };
  const dispatch = async definitions => (definitions[0]?.function?.name === 'plan_query'
    ? { tool_calls: [{ id: '1', type: 'function', function: { name: 'plan_query', arguments: JSON.stringify({ kind: 'data', root: 'TestRows', operation: 'list' }) } }] }
    : { content: 'Danh sách.' });
  const toolCalls = [];
  await pipeline.run({ question: 'Liệt kê TestRows', plan: { outputs: { data: true } }, context: { session: {} }, dispatch, toolManager, trace: { steps: [] }, toolCalls,
    requestTime: { today: '2026-12-19' }, conversation: [{ role: 'system', content: 'persona' }],
    toolContext: { allowedToolNames: ['search_schema', 'execute_sql_query'], dbSourceId: 's', modelDestination: { id: 'cloud', local: false } } });
  const byName = Object.fromEntries(toolCalls.map(call => [call.toolName, call]));
  assert.equal(byName.search_schema?.durationMs, 7);
  assert.equal(byName.execute_sql_query?.durationMs, 41, JSON.stringify(toolCalls.map(call => [call.toolName, call.success, call.error])));
});
