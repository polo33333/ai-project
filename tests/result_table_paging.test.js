'use strict';

// A reply table shows its first 10 rows ("Hiển thị 10/47 kết quả."); the chat clients get every row of that
// same table (same columns, ids left out, same cell text) so the widget can page through it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSqlRowsFallbackReply, pagedTable, PAGE_ROWS } = require('../src/backend/agent/harness/grounded_reply');

const rows = Array.from({ length: 23 }, (_, index) => ({
  PostalLicenseID: index + 1,
  'Doanh nghiệp được cấp phép': `Công ty ${index + 1} | chi nhánh`,
  'Số giấy phép': index % 3 ? null : `${100 + index}/GP`,
  'Ngày cấp giấy phép': '2026-07-02T00:00:00.000Z'
}));
const cells = markdown => markdown.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| ---')).slice(1)
  .map(line => line.slice(2, -2).split(/ (?<!\\)\| /).map(cell => cell.replace(/\\\|/g, '|')));

test('every row of a cut reply table comes with the same columns and cell text', () => {
  const reply = buildSqlRowsFallbackReply({ result: { rows } });
  assert.match(reply, /Hiển thị 10\/23 kết quả\./);
  const table = pagedTable(reply, [{ rows }]);
  assert.equal(PAGE_ROWS, 10);
  assert.deepEqual(table.columns, ['Doanh nghiệp được cấp phép', 'Số giấy phép', 'Ngày cấp giấy phép']);
  assert.equal(table.total, 23); assert.equal(table.pageSize, 10); assert.equal(table.rows.length, 23);
  // The first page is exactly what the reply shows (pipes unescaped, "—" for empty, dates as dd/mm/yyyy).
  assert.deepEqual(table.rows.slice(0, 10), cells(reply));
  assert.deepEqual(table.rows[22], ['Công ty 23 | chi nhánh', '—', '02/07/2026']);
});

test('labels and units come from the SQL call; ids stay when the question asks for them; max rows apply', () => {
  const sql = [{ rows: rows.map(row => ({ OrgName: row['Doanh nghiệp được cấp phép'], Fee: 1500000 })), displayNames: { OrgName: 'Doanh nghiệp', Fee: 'Phí' }, units: { Fee: 'VNĐ' } }];
  const reply = buildSqlRowsFallbackReply({ result: sql[0] }, sql[0].displayNames);
  const table = pagedTable(reply, sql, { maxRows: 15 });
  assert.deepEqual(table.columns, ['Doanh nghiệp', 'Phí']);
  assert.equal(table.rows.length, 15); assert.equal(table.total, 23);
  assert.deepEqual(table.rows.slice(0, 10), cells(reply));
  const withIds = pagedTable(buildSqlRowsFallbackReply({ result: { rows } }, {}, { showIdentifiers: true }), [{ rows }], { question: 'cho tôi ID giấy phép' });
  assert.equal(withIds.columns[0], 'PostalLicenseID');
});

test('nothing is sent when the reply is not one cut table of a known result', () => {
  const short = rows.slice(0, 8);
  assert.equal(pagedTable(buildSqlRowsFallbackReply({ result: { rows: short } }), [{ rows: short }]), null, 'all rows already shown');
  const reply = buildSqlRowsFallbackReply({ result: { rows } });
  assert.equal(pagedTable(reply, [{ rows: rows.slice(0, 20) }]), null, 'row count differs from the notice');
  assert.equal(pagedTable(reply, []), null);
  assert.equal(pagedTable(`${reply}\n\n${reply}`, [{ rows }]), null, 'two tables');
  assert.equal(pagedTable('Văn bản thường.', [{ rows }]), null);
});
