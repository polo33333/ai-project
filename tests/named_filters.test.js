'use strict';

// Named business conditions ("sắp hết hạn") are applied by the compiler whenever the question uses their words.
const test = require('node:test');
const assert = require('node:assert/strict');
const { compile } = require('../src/backend/agent/pipeline/query_compiler');
const catalogApi = require('../src/backend/agent/pipeline/query_catalog');

const column = (name, type, label) => [name.toLowerCase(), { name, type, label, pk: false }];
const dueSoon = columns => ({ id: 'dueSoon', label: 'Sắp hết hạn (30 ngày tới)', terms: ['sắp hết hạn', 'gần hết hạn'],
  anyOf: columns.map(name => ({ column: name, fromDays: 0, toDays: 30 })) });
const entry = (tableName, rules) => ({ tableName, schemaName: 'dbo', label: 'Giấy phép', defaults: ['LicenseNo'], money: [], grain: '', defaultMeasure: '', dateColumn: '',
  columns: new Map([column('LicenseNo', 'nvarchar', 'Số giấy phép'), column('ExpiredDate', 'datetime', 'Ngày hết hạn'), column('ExpiredDate_Package', 'datetime', 'Ngày hết hạn gói')]), rules });
const catalog = { dbSourceId: 's', relations: [], metrics: [], tables: new Map([
  ['t_telecomlicense', entry('T_TelecomLicense', [dueSoon(['ExpiredDate'])])],
  ['t_postallicense', entry('T_PostalLicense', [dueSoon(['ExpiredDate', 'ExpiredDate_Package'])])]]) };
const list = root => ({ kind: 'data', root, operation: 'list', fields: [`${root}.LicenseNo`] });

test('the rule is applied from the request day when the question uses its words, even if the contract omits it', () => {
  const compiled = compile(list('T_TelecomLicense'), catalog, { question: 'có giấy phép viễn thông sắp hết hạn', today: '2026-12-01' });
  assert.match(compiled.sql, /WHERE \(t0\.\[ExpiredDate\] >= '2026-12-01' AND t0\.\[ExpiredDate\] <= '2026-12-31'\)/);
  assert.deepEqual(compiled.namedRules, ['dueSoon']);
  assert.ok(compiled.scope.includes('Sắp hết hạn (30 ngày tới): 01/12/2026 – 31/12/2026'));
});

test('several columns are OR-ed, like the host system does for postal licenses', () => {
  const { sql } = compile(list('T_PostalLicense'), catalog, { question: 'giấy phép bưu chính gần hết hạn', today: '2026-12-01' });
  assert.match(sql, /\(\(t0\.\[ExpiredDate\] >= '2026-12-01' AND t0\.\[ExpiredDate\] <= '2026-12-31'\) OR \(t0\.\[ExpiredDate_Package\] >= '2026-12-01' AND t0\.\[ExpiredDate_Package\] <= '2026-12-31'\)\)/);
});

test('no words, a partial word or no request day: no rule', () => {
  for (const [question, today] of [['danh sách giấy phép viễn thông', '2026-12-01'], ['giấy phép đã hết hạn', '2026-12-01'], ['giấy phép sắp hết hạn', null]]) {
    const compiled = compile(list('T_TelecomLicense'), catalog, { question, today });
    assert.doesNotMatch(compiled.sql, /ExpiredDate\] >=/, question);
    assert.deepEqual(compiled.namedRules, []);
  }
});

test('the contract prompt shows the rule and the semantic model only accepts date columns', () => {
  assert.match(catalogApi.describe(catalog), /RULE dueSoon "Sắp hết hạn \(30 ngày tới\)" = ExpiredDate from TODAY to TODAY\+30 days \(words: sắp hết hạn, gần hết hạn; applied by the backend\)/);
  const { validateModel } = require('../src/backend/services/semantic_model');
  const table = { columns: [{ columnName: 'LicenseNo', dataType: 'NVARCHAR' }, { columnName: 'ExpiredDate', dataType: 'DATETIME' }] };
  const model = { version: 1, entity: 'Giấy phép', grain: 'Một giấy phép', identityFields: ['LicenseNo'], summaryFields: ['LicenseNo'], segments: [] };
  assert.doesNotThrow(() => validateModel({ ...model, namedFilters: [dueSoon(['ExpiredDate'])] }, table));
  assert.throws(() => validateModel({ ...model, namedFilters: [dueSoon(['LicenseNo'])] }, table), /SEMANTIC_NAMED_FILTER_NOT_DATE/);
  assert.throws(() => validateModel({ ...model, namedFilters: [{ ...dueSoon(['ExpiredDate']), anyOf: [{ column: 'ExpiredDate', fromDays: 5, toDays: 1 }] }] }, table), /SEMANTIC_NAMED_FILTER_RANGE/);
});
