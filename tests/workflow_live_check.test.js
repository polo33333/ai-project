'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AutomationRepository } = require('../src/backend/automation/repository');
const { PluginRegistry } = require('../src/backend/automation/registry');
const { liveCheck, FIXTURE_ROWS } = require('../src/backend/automation/live_check');

const admin = { accountId: 'admin-test', permissions: ['admin'] };
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'live-check-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repository = new AutomationRepository({ directory });
  return { repository, registry: new PluginRegistry(repository), directory };
}
function template() {
  return {
    id: 'invoice_total', name: 'Tổng tiền hóa đơn', description: 'Tổng tiền theo khách hàng.', examples: ['Tổng tiền hóa đơn của khách hàng'], enabled: true,
    inputs: { customer: { label: 'Mã khách hàng', ask: 'Mã khách hàng nào?', required: true, schema: { type: 'string' } } },
    allowedCapabilities: ['sql.read'],
    bindings: { query: { dbSourceId: 'source_a', tables: ['dbo.Invoice'], sql: 'SELECT amount FROM dbo.Invoice WHERE customer = @customer', parameters: { customer: { slot: 'customer', type: 'string' } } } },
    workflow: { steps: [{ id: 'query', name: 'Đọc hóa đơn', type: 'sql', config: { bindingRef: 'query' } }] },
    output: { mapping: { rows: '{{steps.query.rows}}', rowCount: '{{steps.query.rowCount}}' },
      schema: { type: 'object', properties: { rows: { type: 'array', items: { type: 'object', properties: {}, additionalProperties: true } }, rowCount: { type: 'integer' } }, additionalProperties: true } },
    fixtures: [{ input: { customer: '__CUSTOMER__' }, stepResults: { query: { rows: [], rowCount: 0, empty: true } }, expected: { rows: [], rowCount: 0 } }]
  };
}
const rowsOf = count => Array.from({ length: count }, (_, index) => ({ amount: index + 1 }));

test('live check reads the real source once and returns a test case that passes as stored', async t => {
  const { registry, repository } = setup(t), calls = [];
  const executeSql = async (binding, input) => { calls.push({ sql: binding.sql, input }); const rows = rowsOf(3); return { rows, rowCount: rows.length, source: binding.dbSourceId, empty: false }; };
  const report = await liveCheck({ template: template(), input: { customer: 'KA0021' } }, admin, { registry, executeSql });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input, { customer: 'KA0021' });
  assert.deepEqual(report.result, { rows: rowsOf(3), rowCount: 3 });
  assert.equal(report.truncated, false);
  assert.deepEqual(report.steps, [{ id: 'query', name: 'Đọc hóa đơn', type: 'sql', rowCount: 3 }]);
  const saved = { ...template(), fixtures: [report.fixture] };
  const tested = await registry.testBundle({ manifest: { id: 'live_pkg', name: 'Kiểm tra', version: 1, engineContractVersion: 1 }, templates: [saved] });
  assert.equal(tested.passed, true, JSON.stringify(tested.results));
  assert.deepEqual(await repository.list('catalog'), [], 'a live check must not write to the catalog');
  assert.deepEqual(await repository.list('runs'), [], 'a live check must not create a run');
});

test('a large result is shown in full but the kept test case holds only the first rows', async t => {
  const { registry } = setup(t), total = FIXTURE_ROWS + 15;
  const executeSql = async binding => ({ rows: rowsOf(total), rowCount: total, source: binding.dbSourceId, empty: false });
  const report = await liveCheck({ template: template(), input: { customer: 'KA0021' } }, admin, { registry, executeSql });
  assert.equal(report.result.rowCount, total);
  assert.equal(report.truncated, true);
  assert.equal(report.fixture.stepResults.query.rows.length, FIXTURE_ROWS);
  assert.deepEqual(report.fixture.expected, { rows: rowsOf(FIXTURE_ROWS), rowCount: FIXTURE_ROWS });
  const tested = await registry.testBundle({ manifest: { id: 'live_pkg', name: 'Kiểm tra', version: 1, engineContractVersion: 1 }, templates: [{ ...template(), fixtures: [report.fixture] }] });
  assert.equal(tested.passed, true, JSON.stringify(tested.results));
});

test('live check refuses non-admins, missing details and sources that can write', async t => {
  const { registry } = setup(t); let executed = 0;
  const executeSql = async () => { executed++; return { rows: [], rowCount: 0, empty: true }; };
  await assert.rejects(liveCheck({ template: template(), input: { customer: 'KA0021' } }, { accountId: 'user', permissions: ['sql:read'] }, { registry, executeSql }), { statusCode: 403 });
  await assert.rejects(liveCheck({ template: template(), input: {} }, admin, { registry, executeSql }), /Cần nhập: Mã khách hàng/);
  const writing = template();
  writing.bindings.query = { type: 'api', url: 'https://example.com/items', method: 'POST', query: {}, dataPath: '' };
  writing.workflow.steps[0] = { id: 'query', name: 'Gửi dữ liệu', type: 'source', config: { bindingRef: 'query' } };
  writing.allowedCapabilities = ['data.read'];
  writing.fixtures[0].stepResults.query = { rows: [], rowCount: 0 };
  let sourceCalls = 0;
  await assert.rejects(liveCheck({ template: writing, input: { customer: 'KA0021' } }, admin, { registry, executeSql, executeSource: async () => { sourceCalls++; return { rows: [], rowCount: 0 }; } }));
  assert.equal(executed, 0);
  assert.equal(sourceCalls, 0, 'a source that can write must never be called during a check');
});

test('template usage counts runs per template by outcome without reading run data', async t => {
  const { repository } = setup(t);
  const run = (id, templateId, status) => repository.put('runs', { id, ownerId: 'user', conversationId: 'c', status, definition: { id: templateId, name: 'x' }, input: { secret: 'value' } });
  await run('r1', 'pkg/a', 'SUCCEEDED'); await run('r2', 'pkg/a', 'FAILED'); await run('r3', 'pkg/a', 'SUCCEEDED'); await run('r4', 'pkg/b', 'WAITING_INPUT');
  const usage = await repository.templateUsage();
  assert.deepEqual({ total: usage['pkg/a'].total, succeeded: usage['pkg/a'].succeeded, failed: usage['pkg/a'].failed }, { total: 3, succeeded: 2, failed: 1 });
  assert.equal(usage['pkg/b'].total, 1);
  assert.ok(usage['pkg/a'].lastAt);
  assert.equal(JSON.stringify(usage).includes('secret'), false);
});
