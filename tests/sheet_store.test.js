'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const { DatabaseSync } = require('node:sqlite');
const store = require('../src/backend/services/sheets/sheet_store');
const { readWorkbook, detectLayout, identifier } = require('../src/backend/services/sheets/workbook_reader');
const { xlsx, limits, linkedLedger } = require('./helpers/sheet_fixtures');

const sheetOf = (rows, extra) => { const sheet = XLSX.utils.aoa_to_sheet(rows); Object.assign(sheet, extra); return sheet; };
const read = (rows, extra) => readWorkbook(xlsx({ S: sheetOf(rows, extra) }), 'XLSX', 'f.xlsx', limits())[0];
const names = sheet => sheet.layout.columns.map(column => column.name);
function tempTarget(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'store.sqlite');
}

test('values keep their real type: leading zeros, numbers and dates', () => {
  const sheet = sheetOf([['Mã', 'Tiền', 'Ngày'], ['00123', 1500.5, 43831]]);
  sheet.C2.z = 'dd/mm/yyyy';
  const [read1] = readWorkbook(xlsx({ S: sheet }), 'XLSX', 'f.xlsx', limits());
  assert.deepEqual(read1.rows[1].cells, ['00123', 1500.5, '2020-01-01']);
});

test('error cells become empty and are counted', () => {
  const sheet = sheetOf([['A', 'B'], [1, 2]]);
  sheet.B2 = { t: 'e', v: 42 };
  const [read1] = readWorkbook(xlsx({ S: sheet }), 'XLSX', 'f.xlsx', limits());
  assert.equal(read1.errorCells, 1);
  assert.deepEqual(read1.rows[1].cells, [1]);
});

test('finds the header below title rows', () => {
  const sheet = read([['Báo cáo tháng'], ['Đơn vị: đồng'], [], ['Mã', 'Tên', 'Tiền'], ['a', 'b', 1], ['c', 'd', 2]]);
  assert.deepEqual(sheet.layout.headerRows, [3]);
  assert.equal(sheet.layout.firstRow, 4);
  assert.deepEqual(names(sheet), ['ma', 'ten', 'tien']);
});

test('merged group rows prefix the labels and tell duplicate columns apart', () => {
  const sheet = read([['Tiêu đề chung'], ['Đầu vào', '', 'Đầu ra', ''], ['Số', 'Tên', 'Số', 'Tên'], [1, 'a', 2, 'b']],
    { '!merges': [{ s: { r: 0, c: 0 }, e: { r: 0, c: 3 } }, { s: { r: 1, c: 0 }, e: { r: 1, c: 1 } }, { s: { r: 1, c: 2 }, e: { r: 1, c: 3 } }] });
  assert.deepEqual(sheet.layout.columns.map(column => column.label), ['Đầu vào / Số', 'Đầu vào / Tên', 'Đầu ra / Số', 'Đầu ra / Tên']);
  assert.deepEqual(names(sheet), ['dau_vao_so', 'dau_vao_ten', 'dau_ra_so', 'dau_ra_ten']);
});

test('a banner across all columns is not part of column names', () => {
  const sheet = read([['Bảng kê', '', ''], ['Mã', 'Tên', 'Tiền'], ['a', 'b', 1]], { '!merges': [{ s: { r: 0, c: 0 }, e: { r: 0, c: 2 } }] });
  assert.deepEqual(sheet.layout.columns.map(column => column.label), ['Mã', 'Tên', 'Tiền']);
});

test('a header cell merged downward keeps one label', () => {
  const sheet = read([['STT', 'Nhóm', ''], ['', 'Mã', 'Tên'], [1, 'a', 'b']],
    { '!merges': [{ s: { r: 0, c: 0 }, e: { r: 1, c: 0 } }, { s: { r: 0, c: 1 }, e: { r: 0, c: 2 } }] });
  assert.deepEqual(sheet.layout.columns.map(column => column.label), ['STT', 'Nhóm / Mã', 'Nhóm / Tên']);
});

test('duplicate headers without groups still get unique names', () => {
  assert.deepEqual(names(read([['Số', 'Số', 'Tên'], [1, 2, 'a']])), ['so', 'so_2', 'ten']);
});

test('sheets with numbers only have no header and use column letters', () => {
  const sheet = read([[1, 2], [3, 4]]);
  assert.deepEqual(sheet.layout.headerRows, []);
  assert.equal(sheet.layout.firstRow, 0);
  assert.deepEqual(names(sheet), ['cot_a', 'cot_b']);
});

test('an unnamed column with data is kept under its letter, an empty one is dropped', () => {
  const sheet = read([['Mã', '', '', 'Tên'], ['a', 1, '', 'b']]);
  assert.deepEqual(sheet.layout.columns.map(column => column.label), ['Mã', 'Cột B', 'Tên']);
});

test('reserved words and digits never produce an identifier that needs quoting', () => {
  const taken = new Set();
  assert.equal(identifier('Group', 'x', taken), 'group_');
  assert.equal(identifier('2020', 'x', taken), 'c_2020');
  assert.equal(identifier('Đơn giá (VNĐ)', 'x', taken), 'don_gia_vnd');
  assert.equal(identifier('!!!', 'fallback', taken), 'fallback');
});

test('the declared range is ignored, so a huge claimed range costs nothing', () => {
  const archive = XLSX.CFB.read(xlsx({ S: [['A'], [1]] }), { type: 'buffer' });
  const entry = archive.FileIndex.find(file => /sheet1\.xml$/.test(file.name));
  entry.content = Buffer.from(Buffer.from(entry.content).toString('utf8').replace(/<dimension ref="[^"]*"/, '<dimension ref="A1:XFD1048576"'));
  const crafted = Buffer.from(XLSX.CFB.write(archive, { type: 'buffer', fileType: 'zip' }));
  const started = Date.now();
  const [read1] = readWorkbook(crafted, 'XLSX', 'f.xlsx', limits());
  assert.equal(read1.columnCount, 1);
  assert.ok(Date.now() - started < 3000);
});

test('row and cell limits stop oversized files with a clear error', () => {
  const rows = Array.from({ length: 50 }, (_, i) => [i, i]);
  assert.throws(() => readWorkbook(xlsx({ S: rows }), 'XLSX', 'f.xlsx', limits({ maxRows: 10 })), { code: 'SHEET_TOO_LARGE' });
  assert.throws(() => readWorkbook(xlsx({ S: rows }), 'XLSX', 'f.xlsx', limits({ maxCells: 10 })), { code: 'SHEET_TOO_LARGE' });
});

test('hidden rows, hidden columns, hidden sheets and filters are reported, not dropped', () => {
  const sheet = sheetOf([['A', 'B'], [1, 2], [3, 4]], { '!rows': [null, { hidden: true }], '!cols': [{ hidden: true }], '!autofilter': { ref: 'A1:B3' } });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'S');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['A'], [1]]), 'Ẩn');
  book.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
  const [first, second] = readWorkbook(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', cellStyles: true }), 'XLSX', 'f.xlsx', limits());
  assert.equal(first.hiddenRows, 1);
  assert.deepEqual(first.hiddenColumns, [0]);
  assert.equal(first.hasFilter, true);
  assert.equal(first.rows.length, 3);
  assert.equal(second.hidden, true);
});

test('CSV: delimiter is detected, numbers convert, codes stay text', () => {
  const [sheet] = readWorkbook(Buffer.from('﻿Mã;Tiền;Ghi chú\n00123;1500;"a;b"\n45;2.5;\n'), 'CSV', 'bang.csv', limits());
  assert.equal(sheet.name, 'bang');
  assert.deepEqual(sheet.rows[1].cells, ['00123', 1500, 'a;b']);
  assert.deepEqual(sheet.rows[2].cells, [45, 2.5]);
  assert.deepEqual(names(sheet), ['ma', 'tien', 'ghi_chu']);
});

test('CSV: UTF-16 and uneven rows are read', () => {
  const body = Buffer.from('A,B\n1\n2,3,4\n', 'utf16le');
  const [sheet] = readWorkbook(Buffer.concat([Buffer.from([0xff, 0xfe]), body]), 'CSV', 'x.csv', limits());
  assert.equal(sheet.columnCount, 3);
  assert.deepEqual(sheet.rows[2].cells, [2, 3, 4]);
});

test('layout can be recomputed with an explicit header row', () => {
  const sheet = read([['a', 'b'], ['c', 'd'], [1, 2]]);
  const layout = detectLayout(sheet, { headerRow: 1, groupRows: 0 });
  assert.deepEqual(layout.headerRows, [1]);
  assert.equal(layout.firstRow, 2);
  assert.deepEqual(layout.columns.map(column => column.name), ['c', 'd']);
});

test('store keeps every row with original row numbers and untouched values', t => {
  const target = tempTarget(t);
  const sheet = sheetOf([['Tiêu đề'], [], ['Mã', 'Tiền'], ['00123', 10], ['ABC', 20.5]]);
  const summary = store.build(xlsx({ 'Sổ cái': sheet }), { kind: 'XLSX', name: 'f.xlsx', sha256: 'abc', target, limits: limits() });
  assert.deepEqual(summary.sheets, [{ name: 'Sổ cái', tableName: 'so_cai', rowCount: 4, columnCount: 2 }]);
  const db = new DatabaseSync(target, { readOnly: true });
  try {
  const rows = db.prepare('SELECT _row, c0, c1, typeof(c0) type FROM raw_0 ORDER BY _row').all();
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { _row: 1, c0: 'Tiêu đề', c1: null, type: 'text' },
    { _row: 3, c0: 'Mã', c1: 'Tiền', type: 'text' },
    { _row: 4, c0: '00123', c1: 10, type: 'text' },
    { _row: 5, c0: 'ABC', c1: 20.5, type: 'text' }]);
  const { sheets: [meta] } = store.readMeta(db);
  assert.deepEqual(meta.layout.headerRows, [3]);
  assert.equal(meta.layout.firstRow, 4);
  assert.equal(meta.rawTable, 'raw_0');
  } finally { db.close(); }
});

test('tables with the same slug get distinct names', t => {
  const target = tempTarget(t);
  const summary = store.build(xlsx({ 'Bán ra': [['A'], [1]], 'BAN RA': [['A'], [2]] }), { kind: 'XLSX', name: 'f.xlsx', sha256: 'x', target, limits: limits() });
  assert.deepEqual(summary.sheets.map(sheet => sheet.tableName), ['ban_ra', 'ban_ra_2']);
});

test('isCurrent follows the file hash, and a failed build leaves no store behind', t => {
  const target = tempTarget(t);
  store.build(xlsx({ S: [['A'], [1]] }), { kind: 'XLSX', name: 'f.xlsx', sha256: 'one', target, limits: limits() });
  assert.equal(store.isCurrent(target, 'one'), true);
  assert.equal(store.isCurrent(target, 'two'), false);
  const other = `${target}.other`;
  assert.throws(() => store.build(xlsx({ S: [[1], [2], [3]] }), { kind: 'XLSX', name: 'f.xlsx', sha256: 'x', target: other, limits: limits({ maxRows: 1 }) }), { code: 'SHEET_TOO_LARGE' });
  assert.equal(fs.existsSync(other), false);
  assert.equal(store.isCurrent(other, 'x'), false);
});

test('a linked workbook of 40 thousand rows loads completely and totals match', t => {
  const target = tempTarget(t);
  const { sheets } = linkedLedger({ purchases: 100, sales: 40000 });
  const summary = store.build(xlsx(sheets), { kind: 'XLSX', name: 'f.xlsx', sha256: 'x', target, limits: limits() });
  const sales = summary.sheets.find(sheet => sheet.tableName === 'ban_ra');
  assert.equal(sales.rowCount, 40001);
  const db = new DatabaseSync(target, { readOnly: true });
  try {
  const expected = Array.from({ length: 40000 }, (_, i) => 100 + i).reduce((sum, value) => sum + value, 0);
  assert.equal(db.prepare('SELECT sum(c3) total FROM raw_2 WHERE _row > 1').get().total, expected);
  const meta = store.readMeta(db).sheets;
  assert.deepEqual(meta[0].layout.headerRows, [3, 4]);
  assert.deepEqual(meta[0].layout.columns.map(column => column.label), ['Đầu vào / Số phiếu', 'Đầu vào / Bên bán', 'Đầu ra / Số phiếu', 'Đầu ra / Ngày', 'Đầu ra / Trị giá']);
  assert.equal(db.prepare('SELECT c1 v FROM raw_2 WHERE _row = 2').get().v, '2020-01-01');
  } finally { db.close(); }
});
