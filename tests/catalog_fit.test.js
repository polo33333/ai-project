'use strict';

// Phase 5.12: a contract prompt larger than the model's window gets a smaller catalog, in steps.
const test = require('node:test');
const assert = require('node:assert/strict');
const fit = require('../src/backend/agent/pipeline/catalog_fit');
const catalogApi = require('../src/backend/agent/pipeline/query_catalog');

const col = (name, extra = {}) => [name.toLowerCase(), { name, type: 'int', label: '', pk: false, ...extra }];
const table = (tableName, columns, extra = {}) => [tableName.toLowerCase(), { tableName, schemaName: 'dbo', label: '', defaults: [], grain: '', money: [],
  defaultMeasure: '', dateColumn: '', rules: [], dateEquivalents: new Map(), columns: new Map(columns), ...extra }];
const filler = count => Array.from({ length: count }, (_, index) => col(`Extra${index}`, { label: `Cột phụ số ${index}` }));
const CATALOG = {
  dbSourceId: 's',
  tables: new Map([
    table('T_Wifi', [col('WifiID', { pk: true }), col('WardID'), col('StatusID'), col('InstallDate', { type: 'datetime' }), col('Speed', { label: 'Tốc độ đường truyền' }), ...filler(30)],
      { defaults: ['WifiID'], dateColumn: 'InstallDate' }),
    table('M_Master', [col('MasterID', { pk: true }), col('Name', { label: 'Tên' }), ...filler(20)]),
    table('M_Constant', [col('ConstantID', { pk: true }), col('ConstantName'), ...filler(20)]),
    table('T_Other', [col('OtherID', { pk: true }), ...filler(40)])
  ]),
  relations: [
    { fromTable: 'T_Wifi', toTable: 'M_Master', pairs: [{ source: 'WardID', target: 'MasterID' }], role: 'Phường', display: 'Name' },
    { fromTable: 'T_Wifi', toTable: 'M_Constant', pairs: [{ source: 'StatusID', target: 'ConstantID' }], role: '', display: 'ConstantName' }
  ],
  metrics: []
};
const QUESTION = 'Phường nào có tốc độ đường truyền wifi cao nhất?';

test('compact keeps keys, defaults, dates, join columns and columns named in the question', () => {
  const small = fit.compact(CATALOG, { question: QUESTION });
  assert.deepEqual([...small.tables.get('t_wifi').columns.values()].map(item => item.name).sort(), ['InstallDate', 'Speed', 'StatusID', 'WardID', 'WifiID']);
  assert.deepEqual([...small.tables.get('m_master').columns.values()].map(item => item.name).sort(), ['MasterID', 'Name']);
  assert.equal(small.relations.length, 2, 'joins whose columns stay are kept');
  assert.equal(CATALOG.tables.get('t_wifi').columns.size, 35, 'the original catalog is not changed');
  // Every compiled reference the compact catalog offers still resolves.
  assert.ok(catalogApi.foreignKey(small, 'T_Wifi', 'WardID'));
});

test('rungs: columns, then the main table with its lookups, then the main table alone', () => {
  const steps = fit.rungs(CATALOG, { question: QUESTION, selected: ['T_Wifi', 'T_Other'] });
  assert.deepEqual(steps.map(step => step.rung), ['columns', 'main', 'first']);
  assert.deepEqual([...steps[1].catalog.tables.keys()].sort(), ['m_constant', 'm_master', 't_wifi']);
  assert.deepEqual([...steps[2].catalog.tables.keys()], ['t_wifi']);
  // The previous turn's table stays on every rung.
  const withPrevious = fit.rungs(CATALOG, { question: QUESTION, selected: ['T_Wifi'], previous: ['T_Other'] });
  assert.ok(withPrevious.every(step => step.catalog.tables.has('t_other')));
});

test('fit: fitting changes nothing; too large takes the first rung that fits, else the smallest', () => {
  const render = catalog => `CATALOG:\n${catalogApi.describe(catalog)}\n`;
  const messages = [{ role: 'system', content: 'RULES' }, { role: 'user', content: `TODAY: 2026-12-20\n${render(CATALOG)}QUESTION: ${QUESTION}` }];
  const input = { catalog: CATALOG, messages, question: QUESTION, selected: ['T_Wifi'], previous: [], definitionFor: () => ({ name: 'plan_query' }), render };
  assert.equal(fit.fit({ ...input, provider: { id: 'p', contextWindow: 64000, outputReserve: 2048 } }), null, 'fits: unchanged');
  const tight = fit.fit({ ...input, provider: { id: 'p', contextWindow: 1100, outputReserve: 100 } });
  assert.equal(tight.fits, true);
  assert.equal(tight.rung, 'columns');
  assert.ok(tight.neededTokens < tight.neededBefore);
  assert.match(tight.messages[1].content, /^TODAY: 2026-12-20\nCATALOG:\n/);
  assert.match(tight.messages[1].content, /QUESTION: /);
  assert.equal(messages[1].content.includes('Extra0'), true, 'the input messages are not changed');
  const impossible = fit.fit({ ...input, provider: { id: 'p', contextWindow: 400, outputReserve: 100 } });
  assert.deepEqual([impossible.fits, impossible.rung, impossible.tables], [false, 'first', ['T_Wifi']]);
});
