'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ensureStores, SheetSessionClient, SheetWorker } = require('../src/backend/services/sheets/sheet_runner');
const functions = require('../src/backend/services/sheets/sheet_functions');
const { singleSelect, attachUri } = require('../src/backend/services/sheets/sheet_session');
const { xlsx, linkedLedger } = require('./helpers/sheet_fixtures');

async function setup(t, files, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet run '));
  const entries = Object.entries(files).map(([name, bytes]) => {
    const id = crypto.randomUUID(), storedName = id + path.extname(name);
    fs.writeFileSync(path.join(directory, storedName), bytes);
    return { id, name, storedName, directory, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  });
  const stores = await ensureStores(entries);
  const session = new SheetSessionClient({ stores, directories: [directory], ...options });
  t.after(async () => { await session.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  return { session, entries, stores, directory };
}
const ledger = options => xlsx(linkedLedger(options).sheets);

test('describe lists every sheet with exact row counts, labels, types and a small sample', async t => {
  const { session } = await setup(t, { 'a.xlsx': ledger() });
  const { tables } = await session.describe();
  assert.deepEqual(tables.map(table => [table.table, table.rowCount]), [['tong_hop', 40], ['mua_vao', 40], ['ban_ra', 400]]);
  const sales = tables[2];
  assert.equal(sales.firstDataRow, 2);
  assert.deepEqual(sales.columns.map(column => [column.name, column.type]), [['so_hd_ban', 'chữ'], ['ngay_hd', 'ngày'], ['khach_hang', 'chữ'], ['truoc_thue', 'số'], ['ghi_chu', 'chữ']]);
  assert.equal(sales.sample.length, 5);
  assert.equal(sales.sample[0].ngay_hd, '2020-01-01');
  assert.equal(tables[0].columns[0].label, 'Đầu vào / Số phiếu');
});

test('queries see all rows, report exact counts and return only a preview', async t => {
  const { session } = await setup(t, { 'a.xlsx': ledger({ purchases: 5, sales: 20000 }) });
  const result = await session.runQuery({ sql: 'SELECT so_hd_ban, truoc_thue FROM ban_ra ORDER BY truoc_thue DESC' });
  assert.equal(result.rowCount, 20000);
  assert.equal(result.rows.length, 20);
  assert.equal(result.truncated, true);
  assert.equal(result.rows[0].truoc_thue, 20099);
  const total = await session.runQuery({ sql: 'SELECT sum(truoc_thue) AS s FROM ban_ra;' });
  assert.equal(total.rows[0].s, Array.from({ length: 20000 }, (_, i) => 100 + i).reduce((a, b) => a + b, 0));
  assert.equal(total.truncated, false);
});

test('a chain of extraction, normalisation and joins works through saved tables', async t => {
  const { session } = await setup(t, { 'a.xlsx': ledger() });
  const pattern = '[A-Z]{2}[0-9]{8}';
  const saved = await session.runQuery({ saveAs: 'ma_mua', sql: `SELECT so_ct, norm_text(don_vi) AS don_vi, regexp_extract(noi_dung, '${pattern}') AS ma FROM mua_vao` });
  assert.equal(saved.savedAs, 'ma_mua');
  assert.equal(saved.rowCount, 40);
  const join = await session.checkJoin({ left: { table: 'ma_mua', key: 'ma' }, right: { table: 'ban_ra', key: `regexp_extract(ghi_chu, '${pattern}')` } });
  assert.equal(join.left.matchedRows, 40);
  assert.equal(join.left.unmatchedRows, 0);
  assert.equal(join.right.unmatchedRows, 360);
  const final = await session.runQuery({ saveAs: 'ket_qua', sql: `SELECT t._row, m.ma, b.so_hd_ban FROM tong_hop t
    JOIN ma_mua m ON strip_zeros(m.so_ct) = strip_zeros(t.dau_vao_so_phieu) AND m.don_vi = norm_text(t.ben_ban)
    JOIN ban_ra b ON regexp_extract(b.ghi_chu, '${pattern}') = m.ma` });
  assert.equal(final.rowCount, 40);
});

test('helper functions in a join over millions of row pairs are refused with the way forward', async t => {
  const rows = [['K'], ...Array.from({ length: 1500 }, (_, i) => [`0${i}`])];
  const { session } = await setup(t, { 'a.xlsx': xlsx({ L: rows, R: rows }) });
  const sql = 'SELECT count(*) n FROM l JOIN r ON strip_zeros(l.k) = strip_zeros(r.k)';
  await assert.rejects(session.runQuery({ sql }), error => error.code === 'SHEET_QUERY_REJECTED' && /saveAs/.test(error.message));
  await session.runQuery({ saveAs: 'la', sql: 'SELECT strip_zeros(k) AS k FROM l' });
  await session.runQuery({ saveAs: 'ra', sql: 'SELECT strip_zeros(k) AS k FROM r' });
  const started = Date.now();
  const { rows: result } = await session.runQuery({ sql: 'SELECT count(*) n FROM la JOIN ra ON la.k = ra.k' });
  assert.equal(result[0].n, 1500);
  assert.ok(Date.now() - started < 3000);
  assert.equal((await session.runQuery({ sql: 'SELECT count(*) n FROM l JOIN r ON l.k = r.k WHERE strip_zeros(l.k) = \'1\'' })).rows[0].n, 1);
});

test('a killed child never fails the request running on its replacement', async t => {
  process.env.CHAT_SHEET_QUERY_TIMEOUT_MS = '800';
  t.after(() => { delete process.env.CHAT_SHEET_QUERY_TIMEOUT_MS; });
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['A'], [1]] }) });
  await assert.rejects(session.runQuery({ sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' }), { code: 'SHEET_TIMEOUT' });
  for (let i = 0; i < 3; i++) assert.equal((await session.runQuery({ sql: 'SELECT count(*) n FROM s' })).rows[0].n, 1);
});

const CODE = '[A-Z]{2}[0-9]{8}';
const codeBook = () => xlsx({
  Mua: [['Diễn giải'], ['Phí (AB20000001 vận đơn FAB20000099)'], ['AB20000002 và CD20000003'], ['AB20000004'], ['không có mã'], ['XY20000008'], ['ab20000001 chữ thường'], ['EF20000005'], ['GH20000007']],
  Ban: [['Số HĐ', 'Ghi chú', 'Tiền'], ['H1', 'AB20000001', 10], ['H2', 'AB20000002/CD20000003', 20], ['H3', 'CD20000003', 30], ['H4', 'FAB20000099', 40], ['H5', 'AB20000004/5/6', 50], ['H6', 'có EF20000005 trong câu', 60], ['H6', 'EF20000005', 70]]
});

test('match_codes finds every code in a cell, ignores longer codes, and its counts add up', async t => {
  const { session } = await setup(t, { 'a.xlsx': codeBook() });
  const result = await session.matchCodes({ left: { table: 'mua', column: 'dien_giai' }, right: { table: 'ban', column: 'ghi_chu' }, pattern: CODE, saveAs: 'khop', columns: ['so_hd', 'tien'], distinctBy: 'so_hd' });
  assert.equal(result.leftRows, 8);
  assert.deepEqual([result.noCode, result.noMatch, result.matchedOneRow, result.matchedOneValueSeveralRows, result.matchedSeveral], [2, 2, 2, 1, 1]);
  assert.equal(result.noCode + result.noMatch + result.matchedOneRow + result.matchedOneValueSeveralRows + result.matchedSeveral, result.leftRows);
  assert.equal(result.rightCellsWithShorthand, 1);
  assert.match(result.note, /viết tắt chưa được mở rộng/);
  const pairs = (await session.runQuery({ sql: 'SELECT _row, matched_code, so_hd FROM khop ORDER BY 1, 3', previewRows: 20 })).rows.map(row => [row._row, row.matched_code, row.so_hd]);
  assert.deepEqual(pairs, [[2, 'AB20000001', 'H1'], [3, 'AB20000002', 'H2'], [3, 'CD20000003', 'H2'], [3, 'CD20000003', 'H3'], [4, 'AB20000004', 'H5'], [8, 'EF20000005', 'H6'], [8, 'EF20000005', 'H6']]);
  assert.deepEqual((await session.runQuery({ sql: 'SELECT _row, so_hd, tien FROM khop_unique ORDER BY 1' })).rows.map(row => [row._row, row.so_hd, row.tien]), [[2, 'H1', 10], [4, 'H5', 50]]);
  assert.deepEqual((await session.runQuery({ sql: "SELECT _row FROM khop_status WHERE match_state = 'no_code' ORDER BY 1" })).rows.map(row => row._row), [5, 7]);
});

test('match_codes reads shorthand only when asked, and can ignore case', async t => {
  const { session } = await setup(t, { 'a.xlsx': xlsx({ L: [['G'], ['AB20000005'], ['ab20000001'], ['AB2000000X']], R: [['G'], ['AB20000004/5/66'], ['AB20000001']] }) });
  const base = { left: { table: 'l', column: 'g' }, right: { table: 'r', column: 'g' }, pattern: '[A-Za-z]{2}[0-9]{8}' };
  const off = await session.matchCodes({ ...base, saveAs: 'a' });
  assert.deepEqual([off.matchedOneRow, off.shorthandExpanded], [0, false]);
  const on = await session.matchCodes({ ...base, saveAs: 'b', expandShorthand: true });
  assert.equal(on.matchedOneRow, 1);
  const nocase = await session.matchCodes({ ...base, saveAs: 'c', ignoreCase: true, expandShorthand: true });
  assert.equal(nocase.matchedOneRow, 2);
  assert.equal(nocase.noCode, 1);
});

test('match_codes accepts a linked table on the left, and its unique table fills the workbook', async t => {
  const book = xlsx({ G: [['Số', 'Kết quả'], ['001', null], ['002', null], ['003', 'giữ']], M: [['Số', 'Diễn giải'], ['1', 'AB20000001'], ['1', 'AB20000001 lần nữa'], ['2', 'CD20000002'], ['2', 'EF20000003'], ['3', 'AB20000001']], B: [['HĐ', 'Ghi chú'], ['X', 'AB20000001'], ['Y', 'CD20000002'], ['Z', 'EF20000003']] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-codes-'));
  const outputDirectory = path.join(directory, 'outputs');
  fs.mkdirSync(outputDirectory);
  const id = crypto.randomUUID();
  fs.writeFileSync(path.join(directory, `${id}.xlsx`), book);
  const stores = await ensureStores([{ id, name: 'a.xlsx', storedName: `${id}.xlsx`, directory, sha256: 'x' }]);
  const session = new SheetSessionClient({ stores, directories: [directory], outputDirectory });
  t.after(async () => { await session.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  await session.runQuery({ saveAs: 'gk', sql: 'SELECT _row, strip_zeros(so) AS k FROM g' });
  await session.runQuery({ saveAs: 'mk', sql: 'SELECT strip_zeros(so) AS k, dien_giai FROM m' });
  await session.runQuery({ saveAs: 'noi', sql: 'SELECT gk._row, mk.dien_giai FROM gk JOIN mk ON gk.k = mk.k' });
  const result = await session.matchCodes({ left: { table: 'noi', column: 'dien_giai' }, right: { table: 'b', column: 'ghi_chu' }, pattern: CODE, saveAs: 'kq' });
  assert.deepEqual([result.leftRows, result.matchedOneRow, result.matchedSeveral], [3, 2, 1]);
  assert.equal(result.pairs, 4, 'a code repeated on one row counts once');
  assert.equal((await session.runQuery({ sql: 'SELECT codes FROM kq_status WHERE _row = 2' })).rows[0].codes, 'AB20000001');
  const filled = await session.fillWorkbook({ table: 'g', sourceTable: 'kq_unique', columns: [{ target: 'ket_qua', source: 'hd' }] });
  assert.deepEqual([filled.cellsWritten, filled.cellsSkippedAlreadyFilled, filled.cellsAlreadyDifferentValue], [1, 1, 1]);
  const XLSX = require('xlsx');
  const rows = XLSX.utils.sheet_to_json(XLSX.read(fs.readFileSync(path.join(outputDirectory, filled.storedName)), { type: 'buffer' }).Sheets.G, { header: 1, defval: null });
  assert.deepEqual(rows.map(row => row[1]), ['Kết quả', 'X', null, 'giữ']);
});

// Sheet G names suppliers one way and the ledger M another; two small invoice numbers repeat by chance.
const namedLedger = () => {
  const target = [['Số', 'Bên bán', 'Kết quả']], ledgerRows = [['Số', 'Đơn vị', 'Diễn giải']];
  for (let i = 1; i <= 5; i++) { target.push([`000${i}`, 'Công ty Liên Cầu', null]); ledgerRows.push([String(i), 'Globelink', `Phí AB2000000${i}`]); }
  target.push(['0006', 'Chi nhánh Hàng Hải (VOSA Sài Gòn)', null]); ledgerRows.push(['6', 'VOSA Sài Gòn', 'Phí AB20000006']);
  target.push(['0007', 'CÔNG TY  ĐÚNG TÊN', null]); ledgerRows.push(['7', 'Công ty đúng tên', 'Phí AB20000007']);
  for (const number of [1, 2, ...Array.from({ length: 20 }, (_, i) => 100 + i)]) target.push([String(number), 'Trung tâm trùng số', null]);
  target.push(['999', 'Không có trong sổ', null], [null, 'Không có số', null]);
  return xlsx({ G: target, M: ledgerRows, B: [['HĐ', 'Ghi chú'], ...[1, 2, 3, 4, 5, 6, 7].map(i => [`H${i}`, `AB2000000${i}`])] });
};
const namedSides = { left: { table: 'g', key: 'so', name: 'ben_ban' }, right: { table: 'm', key: 'so', name: 'don_vi' }, saveAs: 'noi', columns: ['dien_giai'] };

test('describe reports sub-rows only when a sheet really keeps them', async t => {
  const sub = [['Stt', 'Số', 'Ngày', 'Tên', 'Kết quả', 'Tiền'], [1, 'a', 'x', 'y', 'H1', 1], [null, null, null, null, 'H2', 2], [2, 'b', 'x', 'y', 'H3', 3], [null, null, null, null, 'H4', 4], [3, 'c', 'x', 'y', 'H5', 5], [null, null, null, null, 'H6', 6]];
  const plain = [['Stt', 'Số', 'Ngày', 'Tên', 'Kết quả', 'Tiền'], [1, 'a', 'x', 'y', 'H1', 1], [null, null, null, null, null, 9]];
  const { session } = await setup(t, { 'a.xlsx': xlsx({ Co: sub, Khong: plain }) });
  const { tables } = await session.describe({ sampleRows: 0 });
  assert.equal(tables.find(table => table.table === 'co').continuationRows, 3);
  assert.equal(tables.find(table => table.table === 'khong').continuationRows, undefined);
});

test('match_key_name accepts differently written names only on evidence, and reports them', async t => {
  const { session } = await setup(t, { 'a.xlsx': namedLedger() });
  const result = await session.matchKeyName(namedSides);
  assert.deepEqual([result.linkedSameName, result.linkedAlias, result.keyFoundOtherName, result.keyNotFound, result.noKey], [1, 6, 2, 21, 1]);
  assert.equal(result.leftRows, 31);
  assert.deepEqual(result.aliasesAccepted.map(pair => [pair.left, pair.right, pair.reason]).sort(), [
    ['Chi nhánh Hàng Hải (VOSA Sài Gòn)', 'VOSA Sài Gòn', 'name_contained'],
    ['Công ty Liên Cầu', 'Globelink', 'shared_keys']]);
  assert.equal(result.pairs, 7);
  assert.equal((await session.runQuery({ sql: "SELECT count(*) AS n FROM noi WHERE left_name LIKE 'Trung tâm%'" })).rows[0].n, 0, 'numbers that repeat by chance must not link two suppliers');
  assert.equal((await session.runQuery({ sql: 'SELECT count(*) AS n FROM noi_names' })).rows[0].n, 4);
});

test('match_key_name feeds match_codes, and the chain fills the workbook', async t => {
  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-key-name-'));
  t.after(() => fs.rmSync(outputDirectory, { recursive: true, force: true, maxRetries: 5 }));
  const { session } = await setup(t, { 'a.xlsx': namedLedger() }, { outputDirectory });
  await session.matchKeyName(namedSides);
  const codes = await session.matchCodes({ left: { table: 'noi', column: 'dien_giai' }, right: { table: 'b', column: 'ghi_chu' }, pattern: CODE, saveAs: 'kq' });
  assert.deepEqual([codes.leftRows, codes.matchedOneRow], [7, 7]);
  const filled = await session.fillWorkbook({ table: 'g', sourceTable: 'kq_unique', columns: [{ target: 'ket_qua', source: 'hd' }] });
  assert.equal(filled.cellsWritten, 7);
});

test('match_codes lines hold every result once, and fill the sheet with sub-rows', async t => {
  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-lines-'));
  t.after(() => fs.rmSync(outputDirectory, { recursive: true, force: true, maxRetries: 5 }));
  const book = xlsx({ G: [['Số', 'Diễn giải', 'Kết quả'], ['1', 'AB20000001', null], ['2', 'AB20000002 CD20000003', null], ['3', 'EF20000009', null]], B: [['HĐ', 'Ghi chú'], ['X', 'AB20000001'], ['Y', 'AB20000002 CD20000003'], ['Z', 'CD20000003']] });
  const { session } = await setup(t, { 'a.xlsx': book }, { outputDirectory });
  const codes = await session.matchCodes({ left: { table: 'g', column: 'dien_giai' }, right: { table: 'b', column: 'ghi_chu' }, pattern: CODE, saveAs: 'kq' });
  assert.deepEqual([codes.matchedOneRow, codes.matchedSeveral, codes.noMatch], [1, 1, 1]);
  assert.deepEqual((await session.runQuery({ sql: 'SELECT _row, hd FROM kq_lines ORDER BY 1, 2' })).rows, [{ _row: 2, hd: 'X' }, { _row: 3, hd: 'Y' }, { _row: 3, hd: 'Z' }], 'two codes on one sale line give one result');
  const filled = await session.fillWorkbook({ table: 'g', sourceTable: 'kq_lines', columns: [{ target: 'ket_qua', source: 'hd' }], insertRows: true });
  assert.equal(filled.rowsInserted, 1);
  const XLSX = require('xlsx');
  const rows = XLSX.utils.sheet_to_json(XLSX.read(fs.readFileSync(path.join(outputDirectory, filled.storedName)), { type: 'buffer' }).Sheets.G, { header: 1, defval: null });
  assert.deepEqual(rows.map(row => row[2]), ['Kết quả', 'X', 'Y', 'Z', null]);
});

test('a sheet that already has sub-rows gets extra results the same way, unless the call says no', async t => {
  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-auto-'));
  t.after(() => fs.rmSync(outputDirectory, { recursive: true, force: true, maxRetries: 5 }));
  const book = xlsx({
    G: [['Stt', 'Số', 'Ngày', 'Tên', 'Diễn giải', 'Kết quả'], [1, 'a', 'x', 'y', 'AB20000001', null], [2, 'b', 'x', 'y', 'AB20000002', null],
      [3, 'c', 'x', 'y', 'không', 'H1'], [null, null, null, null, null, 'H2'], [null, null, null, null, null, 'H3'], [null, null, null, null, null, 'H4']],
    K: [['Stt', 'Số', 'Ngày', 'Tên', 'Diễn giải', 'Kết quả'], [1, 'a', 'x', 'y', 'AB20000001', null], [2, 'b', 'x', 'y', 'AB20000002', null]],
    B: [['HĐ', 'Ghi chú'], ['X', 'AB20000001'], ['Y', 'AB20000002'], ['Z', 'AB20000002']] });
  const { session } = await setup(t, { 'a.xlsx': book }, { outputDirectory });
  const fill = async (table, extra = {}) => {
    await session.matchCodes({ left: { table, column: 'dien_giai' }, right: { table: 'b', column: 'ghi_chu' }, pattern: CODE, saveAs: 'kq' });
    return session.fillWorkbook({ table, sourceTable: 'kq_unique', columns: [{ target: 'ket_qua', source: 'hd' }], ...extra });
  };
  const auto = await fill('g');
  assert.deepEqual([auto.rowsInserted, auto.cellsWritten], [1, 3]);
  const declined = await fill('g', { insertRows: false });
  assert.deepEqual([declined.rowsInserted, declined.cellsWritten], [0, 1]);
  const noSubRows = await fill('k');
  assert.deepEqual([noSubRows.rowsInserted, noSubRows.cellsWritten], [0, 1], 'a sheet with no sub-rows only gets rows with one result');
});

test('match_key_name refuses bad input with a usable reason, and survives a killed child', async t => {
  process.env.CHAT_SHEET_QUERY_TIMEOUT_MS = '800';
  t.after(() => { delete process.env.CHAT_SHEET_QUERY_TIMEOUT_MS; });
  const { session } = await setup(t, { 'a.xlsx': namedLedger() });
  await assert.rejects(session.matchKeyName({ ...namedSides, saveAs: 'g' }), { code: 'SHEET_BAD_ARGUMENT' });
  await assert.rejects(session.matchKeyName({ ...namedSides, left: { table: 'g', key: 'khong_co', name: 'ben_ban' } }), { code: 'SHEET_UNKNOWN_COLUMN' });
  await assert.rejects(session.matchKeyName({ ...namedSides, columns: ['khong_co'] }), { code: 'SHEET_UNKNOWN_COLUMN' });
  await session.matchKeyName(namedSides);
  await assert.rejects(session.runQuery({ sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' }), { code: 'SHEET_TIMEOUT' });
  assert.equal((await session.runQuery({ sql: 'SELECT count(*) AS n FROM noi' })).rows[0].n, 7);
});

test('a saved extraction is refused when the data shows cells with several codes', async t => {
  const { session } = await setup(t, { 'a.xlsx': codeBook() });
  await assert.rejects(session.runQuery({ saveAs: 'ma', sql: `SELECT regexp_extract(dien_giai, '${CODE}') AS ma FROM mua` }), error => error.code === 'SHEET_USE_MATCH_TOOLS' && /match_codes/.test(error.message));
  await assert.rejects(session.runQuery({ sql: 'SELECT count(*) FROM ma' }));
  const looked = await session.runQuery({ sql: `SELECT regexp_extract(dien_giai, '${CODE}') AS ma FROM mua` });
  assert.match(looked.warning, /match_codes/, 'looking without saving only warns');
  const single = await session.runQuery({ saveAs: 'mot', sql: `SELECT regexp_extract(dien_giai, '${CODE}') AS ma FROM mua WHERE _row = 4` });
  assert.equal(single.warning, undefined);
  assert.equal(single.savedAs, 'mot');
});

test('a join that loses rows to one of two conditions is questioned once, with the counts', async t => {
  process.env.CHAT_SHEET_QUERY_TIMEOUT_MS = '800';
  t.after(() => { delete process.env.CHAT_SHEET_QUERY_TIMEOUT_MS; });
  const { session } = await setup(t, { 'a.xlsx': namedLedger() });
  await session.runQuery({ saveAs: 'gk', sql: 'SELECT _row, strip_zeros(so) AS k, norm_text(ben_ban) AS ten FROM g' });
  await session.runQuery({ saveAs: 'mk', sql: 'SELECT _row, strip_zeros(so) AS k, norm_text(don_vi) AS ten, dien_giai FROM m' });
  const exact = 'SELECT a._row, b.dien_giai FROM gk a JOIN mk b ON a.k = b.k AND a.ten = b.ten';
  await assert.rejects(session.runQuery({ saveAs: 'noi_tay', sql: exact }), error => error.code === 'SHEET_USE_MATCH_TOOLS' && /match_key_name/.test(error.message) && /cả hai chỉ khớp 1 dòng/.test(error.message));
  const again = await session.runQuery({ saveAs: 'noi_tay', sql: exact });
  assert.equal(again.rowCount, 1, 'the same query run again goes through');
  await assert.rejects(session.runQuery({ sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' }), { code: 'SHEET_TIMEOUT' });
  assert.equal((await session.runQuery({ sql: 'SELECT count(*) AS n FROM noi_tay' })).rows[0].n, 1, 'rebuilding it after a restart is not questioned');
});

test('a join whose two conditions agree is not questioned', async t => {
  const { session } = await setup(t, { 'a.xlsx': xlsx({ A: [['Số', 'Tên'], ...Array.from({ length: 10 }, (_, i) => [i, 'X'])], B: [['Số', 'Tên'], ...Array.from({ length: 10 }, (_, i) => [i, 'X'])] }) });
  const result = await session.runQuery({ sql: 'SELECT count(*) AS n FROM a p JOIN b q ON p.so = q.so AND p.ten = q.ten' });
  assert.equal(result.rows[0].n, 10);
});

test('match_codes tables survive a killed child through the log', async t => {
  process.env.CHAT_SHEET_QUERY_TIMEOUT_MS = '800';
  t.after(() => { delete process.env.CHAT_SHEET_QUERY_TIMEOUT_MS; });
  const { session } = await setup(t, { 'a.xlsx': codeBook() });
  await session.matchCodes({ left: { table: 'mua', column: 'dien_giai' }, right: { table: 'ban', column: 'ghi_chu' }, pattern: CODE, saveAs: 'khop' });
  await assert.rejects(session.runQuery({ sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' }), { code: 'SHEET_TIMEOUT' });
  assert.equal((await session.runQuery({ sql: 'SELECT count(*) n FROM khop_unique' })).rows[0].n, 2);
});

test('match_codes refuses bad input with a usable reason', async t => {
  const { session } = await setup(t, { 'a.xlsx': codeBook() });
  const good = { left: { table: 'mua', column: 'dien_giai' }, right: { table: 'ban', column: 'ghi_chu' }, pattern: CODE, saveAs: 'x' };
  await assert.rejects(session.matchCodes({ ...good, pattern: '(' }), { code: 'SHEET_BAD_ARGUMENT' });
  await assert.rejects(session.matchCodes({ ...good, saveAs: 'mua' }), { code: 'SHEET_BAD_ARGUMENT' });
  await assert.rejects(session.matchCodes({ ...good, saveAs: 'Có dấu' }), { code: 'SHEET_BAD_ARGUMENT' });
  await assert.rejects(session.matchCodes({ ...good, left: { table: 'mua', column: 'khong_co' } }), { code: 'SHEET_UNKNOWN_COLUMN' });
  await assert.rejects(session.matchCodes({ ...good, columns: ['khong_co'] }), { code: 'SHEET_UNKNOWN_COLUMN' });
  await assert.rejects(session.matchCodes({ ...good, left: { table: 'khong_co', column: 'a' } }), { code: 'SHEET_UNKNOWN_TABLE' });
  await session.runQuery({ saveAs: 'khong_dong', sql: 'SELECT dien_giai FROM mua' });
  await assert.rejects(session.matchCodes({ ...good, left: { table: 'khong_dong', column: 'dien_giai' } }), { code: 'SHEET_BAD_ARGUMENT' });
});

test('check_join reports blanks, unmatched rows, duplicates and several-match rows', async t => {
  const { session } = await setup(t, { 'a.xlsx': xlsx({ L: [['K', 'V'], ['a', 1], ['a', 2], ['b', 3], ['z', 4], [null, 5]], R: [['K'], ['a'], ['b'], ['b'], ['y']] }) });
  const { left, right, joinedRows, severalExamples } = await session.checkJoin({ left: { table: 'l', key: 'k' }, right: { table: 'r', key: ['k'] } });
  assert.deepEqual([left.rows, left.blankKeys, left.matchedRows, left.unmatchedRows, left.rowsMatchingSeveral, left.duplicatedKeys], [5, 1, 3, 1, 1, 1]);
  assert.deepEqual(left.unmatchedExamples, ['z']);
  assert.deepEqual([right.rows, right.matchedRows, right.unmatchedRows, right.rowsMatchingSeveral], [4, 3, 1, 1]);
  assert.equal(joinedRows, 4);
  assert.deepEqual(severalExamples, [{ key: 'b', rightRows: 2 }]);
});

test('profile_column shows shapes, types and blanks', async t => {
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['Mã', 'X'], ['AB12345678', 1], ['CD87654321', 1], ['lỗi', 2], [null, 3], [7, 4]] }) });
  const profile = await session.profileColumn({ table: 's', column: 'ma' });
  assert.equal(profile.total, 5);
  assert.equal(profile.blank, 1);
  assert.equal(profile.shapes[0].shape, 'AA99999999');
  assert.equal(profile.shapes[0].rows, 2);
  await assert.rejects(session.profileColumn({ table: 's', column: 'khong_co' }), { code: 'SHEET_UNKNOWN_COLUMN' });
});

test('values compare by type: codes with leading zeros are never coerced', async t => {
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['Mã'], ['00123'], [123]] }) });
  const { rows } = await session.runQuery({ sql: 'SELECT ma, typeof(ma) t FROM s ORDER BY _row' });
  assert.deepEqual(rows.map(row => ({ ...row })), [{ ma: '00123', t: 'text' }, { ma: 123, t: 'integer' }]);
  const normal = await session.runQuery({ sql: 'SELECT count(DISTINCT strip_zeros(ma)) n FROM s' });
  assert.equal(normal.rows[0].n, 1);
});

test('inspect_range and define_table correct a misread layout, and can split a second table', async t => {
  const rows = [['a', 'b'], ['c', 'd'], ['Mã', 'Tiền'], ['x', 1], ['y', 2], ['Tổng', 3], [], ['Tên', 'Tuổi'], ['An', 30], ['Bình', 40]];
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: rows }) });
  const range = await session.inspectRange({ table: 's', startRow: 3, rowCount: 2 });
  assert.deepEqual(range.rows, [{ row: 3, cells: { A: 'Mã', B: 'Tiền' } }, { row: 4, cells: { A: 'x', B: 1 } }]);
  const first = await session.defineTable({ table: 's', headerRow: 3, lastRow: 5 });
  assert.deepEqual(first.columns.map(column => column.name), ['ma', 'tien']);
  assert.equal(first.rowCount, 2);
  const second = await session.defineTable({ table: 's', headerRow: 8, name: 'nhan_su' });
  assert.equal(second.table, 'nhan_su');
  assert.equal(second.rowCount, 2);
  const { rows: people } = await session.runQuery({ sql: 'SELECT ten, tuoi FROM nhan_su ORDER BY tuoi DESC' });
  assert.deepEqual(people[0], { ten: 'Bình', tuoi: 40 });
  const noHeader = await session.defineTable({ table: 's', headerRow: null, firstRow: 4, lastRow: 5, name: 'khong_tieu_de' });
  assert.deepEqual(noHeader.columns.map(column => column.name), ['cot_a', 'cot_b']);
});

test('several files get prefixed tables and can be compared', async t => {
  const { session } = await setup(t, { 'cu.csv': Buffer.from('Mã,Tiền\na,1\nb,2\n'), 'moi.csv': Buffer.from('Mã,Tiền\na,1\nb,3\nc,4\n') });
  const { tables } = await session.describe({ sampleRows: 0 });
  assert.deepEqual(tables.map(table => table.table), ['f1_cu', 'f2_moi']);
  const { rows } = await session.runQuery({ sql: 'SELECT n.ma FROM f2_moi n LEFT JOIN f1_cu o ON o.ma = n.ma WHERE o.ma IS NULL OR o.tien <> n.tien ORDER BY 1' });
  assert.deepEqual(rows.map(row => row.ma), ['b', 'c']);
});

for (const [label, sql] of Object.entries({
  attach: "ATTACH 'x.db' AS x",
  pragma: 'PRAGMA database_list',
  'pragma function': 'SELECT * FROM pragma_database_list',
  delete: 'DELETE FROM s',
  'with delete': 'WITH a AS (SELECT 1) DELETE FROM s',
  drop: 'DROP VIEW s',
  'several statements': 'SELECT 1; DROP VIEW s',
  'load extension': "SELECT load_extension('x')",
  zeroblob: 'SELECT zeroblob(1000000000)',
  printf: "SELECT printf('%.*c', 999999999, 'x')",
  vacuum: "VACUUM INTO 'x.db'"
})) {
  test(`refused: ${label}`, async t => {
    const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['A'], [1]] }) });
    await assert.rejects(session.runQuery({ sql }), error => ['SHEET_QUERY_REJECTED', 'SHEET_QUERY_ERROR'].includes(error.code));
    const { rows } = await session.runQuery({ sql: 'SELECT count(*) n FROM s' });
    assert.equal(rows[0].n, 1);
  });
}

test('the child cannot read files outside its folders and gets no secrets', async t => {
  const { directory } = await setup(t, { 'a.xlsx': xlsx({ S: [['A'], [1]] }) });
  const worker = new SheetWorker({ read: [directory], write: [] });
  t.after(() => worker.close());
  await worker.ensureChild();
  assert.ok(worker.child.spawnargs.includes('--permission'));
  const outside = path.join(__dirname, '..', 'package.json');
  await assert.rejects(worker.call('ensureStore', { file: outside, target: path.join(directory, 'x.sqlite'), sha256: 'x', kind: 'CSV', name: 'x', limits: { maxRows: 10, maxCells: 10 } }),
    /access|restricted|permission/i);
});

test('a runaway query is killed on time, the server stays responsive, and work continues', async t => {
  process.env.CHAT_SHEET_QUERY_TIMEOUT_MS = '1500';
  t.after(() => { delete process.env.CHAT_SHEET_QUERY_TIMEOUT_MS; });
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['A'], [1], [2]] }) });
  await session.runQuery({ saveAs: 'giu_lai', sql: 'SELECT a * 10 AS b FROM s' });
  let ticks = 0;
  const interval = setInterval(() => { ticks++; }, 50);
  const started = Date.now();
  await assert.rejects(session.runQuery({ sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' }), { code: 'SHEET_TIMEOUT' });
  clearInterval(interval);
  assert.ok(Date.now() - started < 4000);
  assert.ok(ticks >= 15, `event loop was blocked: ${ticks} ticks`);
  const { rows } = await session.runQuery({ sql: 'SELECT sum(b) s FROM giu_lai' });
  assert.equal(rows[0].s, 30);
});

test('a bad regular expression is stopped the same way', async t => {
  process.env.CHAT_SHEET_QUERY_TIMEOUT_MS = '1500';
  t.after(() => { delete process.env.CHAT_SHEET_QUERY_TIMEOUT_MS; });
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['A'], [`${'a'.repeat(40)}!`]] }) });
  await assert.rejects(session.runQuery({ sql: "SELECT regexp_like(a, '^(a+)+$') FROM s" }), { code: 'SHEET_TIMEOUT' });
});

test('an exploding join hits the temporary space limit instead of filling the disk', async t => {
  process.env.CHAT_SHEET_TEMP_MB = '2';
  process.env.CHAT_SHEET_QUERY_TIMEOUT_MS = '20000';
  t.after(() => { delete process.env.CHAT_SHEET_TEMP_MB; delete process.env.CHAT_SHEET_QUERY_TIMEOUT_MS; });
  const rows = [['A'], ...Array.from({ length: 2000 }, (_, i) => [i])];
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: rows }) });
  await assert.rejects(session.runQuery({ sql: 'SELECT x.a, y.a AS b FROM s x CROSS JOIN s y' }), { code: 'SHEET_TEMP_FULL' });
  const { rows: alive } = await session.runQuery({ sql: 'SELECT count(*) n FROM s' });
  assert.equal(alive[0].n, 2000);
});

test('a string doubling attack stops at the value size limit', async t => {
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['A'], [1]] }) });
  await assert.rejects(session.runQuery({ sql: "WITH RECURSIVE c(x) AS (SELECT 'aaaaaaaa' UNION ALL SELECT x || x FROM c WHERE length(x) < 2000000000) SELECT length(max(x)) FROM c" }), { code: 'SHEET_QUERY_ERROR' });
});

test('cancelling kills the running query', async t => {
  const aborter = new AbortController();
  const { session } = await setup(t, { 'a.xlsx': xlsx({ S: [['A'], [1]] }) }, { signal: aborter.signal });
  await session.describe({ sampleRows: 0 });
  const running = session.runQuery({ sql: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c' });
  setTimeout(() => aborter.abort(), 200);
  await assert.rejects(running, { code: 'SHEET_CANCELLED' });
});

test('a later turn rebuilds working tables from the log', async t => {
  const { session, stores, directory } = await setup(t, { 'a.xlsx': xlsx({ S: [['Tiêu đề x', 'y'], ['A', 'B'], [1, 2], [3, 4]] }) });
  await session.defineTable({ table: 's', headerRow: 2 });
  await session.runQuery({ saveAs: 'tong', sql: 'SELECT sum(a) AS s FROM s' });
  await session.runQuery({ sql: 'SELECT 1' });
  assert.deepEqual(session.log.map(entry => entry.op), ['defineTable', 'runQuery']);
  const next = new SheetSessionClient({ stores, directories: [directory], replay: session.log });
  try {
    const { rows } = await next.runQuery({ sql: 'SELECT s FROM tong' });
    assert.equal(rows[0].s, 4);
    assert.deepEqual(next.replayFailures, []);
  } finally { await next.close(); }
});

test('an existing store is reused, and folders with odd names work', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "it's a #test% "));
  const bytes = xlsx({ S: [['A'], [1]] });
  const id = crypto.randomUUID();
  fs.writeFileSync(path.join(directory, `${id}.xlsx`), bytes);
  const file = { id, name: 'Báo cáo (1).xlsx', storedName: `${id}.xlsx`, directory, sha256: 'hash' };
  const [first] = await ensureStores([file]);
  const stamp = fs.statSync(first.path).mtimeMs;
  const [second] = await ensureStores([file]);
  assert.equal(fs.statSync(second.path).mtimeMs, stamp);
  const session = new SheetSessionClient({ stores: [second], directories: [directory] });
  t.after(async () => { await session.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  assert.equal((await session.runQuery({ sql: 'SELECT count(*) n FROM s' })).rows[0].n, 1);
});

test('too large files report a clear reason', async t => {
  process.env.CHAT_SHEET_MAX_ROWS = '3';
  t.after(() => { delete process.env.CHAT_SHEET_MAX_ROWS; });
  await assert.rejects(setup(t, { 'a.xlsx': xlsx({ S: Array.from({ length: 10 }, (_, i) => [i]) }) }), { code: 'SHEET_TOO_LARGE' });
});

test('only one statement passes, wherever the semicolon hides', () => {
  assert.equal(singleSelect(' select 1; '), 'select 1');
  assert.equal(singleSelect("select ';' -- ; \n"), "select ';' --");
  assert.throws(() => singleSelect('select 1; select 2'), { code: 'SHEET_QUERY_REJECTED' });
  assert.throws(() => singleSelect('update x set a=1'), { code: 'SHEET_QUERY_REJECTED' });
  assert.throws(() => singleSelect(''), { code: 'SHEET_QUERY_REJECTED' });
});

test('attach paths keep Windows drive letters and escape special characters', () => {
  assert.equal(attachUri('D:\\a b\\c#d.sqlite'), 'file:D:/a%20b/c%23d.sqlite?mode=ro');
  assert.equal(attachUri('/tmp/x?y.sqlite'), 'file:/tmp/x%3Fy.sqlite?mode=ro');
});

test('text and number helpers', () => {
  assert.equal(functions.normText('  CÔNG  ty Đại   Việt '), 'cong ty dai viet');
  assert.equal(functions.digitsOnly('Số: 12-34'), '1234');
  assert.equal(functions.stripZeros(' 00120 '), '120');
  assert.equal(functions.stripZeros('000'), '0');
  assert.equal(functions.textShape('Hđ-12'), 'AA-99');
  assert.equal(functions.regexpExtract('Phí AB12 và CD34', '([A-Z]{2})(\\d+)', 2), '12');
  assert.equal(functions.regexpExtractAll('AB1 CD2 AB1', '[A-Z]{2}\\d'), '["AB1","CD2"]');
  for (const [input, expected] of [['1.234.567', 1234567], ['1,234,567.5', 1234567.5], ['1.234.567,5', 1234567.5], ['12,5', 12.5], ['12.5', 12.5], ['1.234', 1234], ['0.125', 0.125], ['(1.000)', -1000], ['-5', -5], ['500 đ', 500], ['VND 1,000', 1000], [7, 7]]) assert.equal(functions.toNumber(input), expected, String(input));
  for (const input of ['abc', 'A12B', '', null]) assert.equal(functions.toNumber(input), null, String(input));
  assert.equal(functions.toDate('31/12/2024'), '2024-12-31');
  assert.equal(functions.toDate('2024-12-31'), '2024-12-31');
  assert.equal(functions.toDate('12/31/24', 'mm/dd/yy'), '2024-12-31');
  assert.equal(functions.toDate('31/02/2024'), null);
  assert.equal(functions.toDate('không phải ngày'), null);
});
