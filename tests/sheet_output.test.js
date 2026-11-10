'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const XLSX = require('xlsx');
const { ensureStores, SheetSessionClient } = require('../src/backend/services/sheets/sheet_runner');
const { xlsx, workbook } = require('./helpers/sheet_fixtures');

async function setup(t, name, bytes) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-output-'));
  const outputDirectory = path.join(directory, 'outputs');
  fs.mkdirSync(outputDirectory);
  const id = crypto.randomUUID(), storedName = id + path.extname(name);
  fs.writeFileSync(path.join(directory, storedName), bytes);
  const stores = await ensureStores([{ id, name, storedName, directory, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }]);
  const session = new SheetSessionClient({ stores, directories: [directory], outputDirectory });
  t.after(async () => { await session.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  return { session, outputDirectory, directory, source: path.join(directory, storedName) };
}
const openOutput = (outputDirectory, output) => XLSX.read(fs.readFileSync(path.join(outputDirectory, output.storedName)), { type: 'buffer', cellNF: true, cellFormula: true, cellStyles: true });
const zipEntries = bytes => {
  const archive = XLSX.CFB.read(bytes, { type: 'buffer' });
  return new Map(archive.FullPaths.map((full, index) => [full.replace(/^[^/]*\//, ''), archive.FileIndex[index]]).filter(([, entry]) => entry.type === 2).map(([name, entry]) => [name, Buffer.from(entry.content).toString('latin1')]));
};

test('a new file holds every row of a working table, with real dates and original labels', async t => {
  const rows = [['Ngày HĐ', 'Số tiền', 'Mã'], ...Array.from({ length: 30000 }, (_, i) => [43831, i, `00${i}`])];
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  for (let i = 2; i <= 30001; i++) sheet[`A${i}`].z = 'dd/mm/yyyy';
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ Dữ_liệu: sheet }));
  await session.runQuery({ saveAs: 'loc', sql: 'SELECT ngay_hd, so_tien, ma FROM du_lieu WHERE so_tien >= 10000' });
  const output = await session.createOutputFile({ sheets: [{ table: 'loc', sheetName: 'Kết quả' }, { table: 'du_lieu' }], fileName: 'Bảng kết quả.xlsx' });
  assert.equal(output.name, 'Bảng kết quả.xlsx');
  assert.deepEqual(output.sheets, [{ name: 'Kết quả', rowCount: 20000 }, { name: 'du_lieu', rowCount: 30000 }]);
  const book = openOutput(outputDirectory, output);
  const data = XLSX.utils.sheet_to_json(book.Sheets['Kết quả'], { header: 1 });
  assert.equal(data.length, 20001);
  assert.deepEqual(data[0], ['Ngày HĐ', 'Số tiền', 'Mã']);
  assert.equal(data[20000][1], 29999);
  assert.equal(data[1][2], '0010000');
  assert.equal(book.Sheets['Kết quả'].A2.z, 'dd/mm/yyyy');
  assert.equal(book.Sheets['Kết quả'].A2.v, 43831);
  assert.deepEqual(XLSX.utils.sheet_to_json(book.Sheets.du_lieu, { header: 1 })[0], ['Ngày HĐ', 'Số tiền', 'Mã']);
});

test('a sheet rebuilt with changed values cannot be exported, however it was rebuilt', async t => {
  const rows = [['Mã', 'Tên', 'Số HĐ', 'Tiền'], ['a', 'x', '001', 10], ['b', 'y', null, 20], ['c', 'z', '003', 30]];
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: rows, Khac: [['Cột'], [1]] }));
  const refused = async sql => {
    const name = `t${crypto.randomUUID().slice(0, 6)}`;
    await session.runQuery({ saveAs: name, sql });
    await assert.rejects(session.createOutputFile({ sheets: [{ table: name }] }), error => error.code === 'SHEET_USE_FILL' && /fill_workbook/.test(error.message), sql);
  };
  await refused("SELECT _row, ma, ten, 'MOI' AS so_hd, tien FROM s");
  await refused("SELECT ma, ten, 'MOI' AS so_hd, tien FROM s");
  await refused("SELECT _row, ma, ten, coalesce(so_hd, 'dien') AS so_hd, tien FROM s");
  await refused('SELECT _row, ma, ten, so_hd, tien * 2 AS tien FROM s WHERE tien > 10');
  assert.deepEqual(fs.readdirSync(outputDirectory), []);
});

test('legitimate exports still work: filters, new columns, and unrelated results', async t => {
  const rows = [['Mã', 'Tên', 'Số HĐ', 'Tiền'], ['a', 'x', '001', 10], ['b', 'y', null, 20], ['c', 'z', '003', 30]];
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: rows }));
  const allowed = async (name, sql) => {
    await session.runQuery({ saveAs: name, sql });
    return openOutput(outputDirectory, await session.createOutputFile({ sheets: [{ table: name }], fileName: name }));
  };
  const filtered = await allowed('loc', 'SELECT _row, ma, ten, so_hd, tien FROM s WHERE tien >= 20');
  assert.deepEqual(XLSX.utils.sheet_to_json(filtered.Sheets.loc, { header: 1 })[0], ['Dòng gốc', 'Mã', 'Tên', 'Số HĐ', 'Tiền']);
  await allowed('them', "SELECT ma, ten, so_hd, tien, 'OK' AS trang_thai, tien * 2 AS tien_moi FROM s");
  await allowed('tong', 'SELECT ten, sum(tien) AS tong FROM s GROUP BY ten');
  const single = await allowed('mot_cot', "SELECT ma, 'khác' AS tien FROM s");
  assert.deepEqual(XLSX.utils.sheet_to_json(single.Sheets.mot_cot, { header: 1 })[0], ['Mã', 'Tiền']);
});

test('a column name shared by sheets gets the common title, or stays as it is when titles differ', async t => {
  const merges = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }, { s: { r: 0, c: 2 }, e: { r: 0, c: 3 } }];
  const grouped = XLSX.utils.aoa_to_sheet([['Đầu ra', '', 'Khác', ''], ['Số HĐ', 'Đơn giá', 'X', 'Y'], ['a', 1, 2, 3]]);
  grouped['!merges'] = merges;
  const other = XLSX.utils.aoa_to_sheet([['Đầu vào', '', 'Phụ', ''], ['Số HĐ', 'Tên', 'P', 'Q'], ['b', 'c', 4, 5]]);
  other['!merges'] = merges;
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ A: grouped, B: other, C: [['Don gia', 'Ghi chú'], ['khác', 'n']] }));
  await session.runQuery({ saveAs: 'kq', sql: "SELECT 'n' AS so_hd, 1 AS don_gia, 'z' AS ban_moi" });
  const output = await session.createOutputFile({ sheets: [{ table: 'kq' }] });
  assert.deepEqual(XLSX.utils.sheet_to_json(openOutput(outputDirectory, output).Sheets.kq, { header: 1 })[0], ['Số HĐ', 'don_gia', 'ban_moi']);
});

test('CSV sources can still be exported with changes, since they have no fill option', async t => {
  const { session, outputDirectory } = await setup(t, 'a.csv', Buffer.from('Mã,Tiền\na,1\nb,2\n'));
  await session.runQuery({ saveAs: 'sua', sql: 'SELECT ma, tien * 2 AS tien FROM a' });
  const output = await session.createOutputFile({ sheets: [{ table: 'sua' }], format: 'csv' });
  assert.equal(fs.readFileSync(path.join(outputDirectory, output.storedName), 'utf8'), '﻿Mã,Tiền\r\na,2\r\nb,4\r\n');
});

test('CSV output neutralises fields that spreadsheet apps would run as formulas', async t => {
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: [['Mã', 'Ghi chú'], ['=1+1', 'a,b'], ['@x', 'bình thường']] }));
  const output = await session.createOutputFile({ sheets: [{ table: 's' }], format: 'csv', fileName: 'x' });
  const text = fs.readFileSync(path.join(outputDirectory, output.storedName), 'utf8');
  assert.equal(text, "﻿Mã,Ghi chú\r\n'=1+1,\"a,b\"\r\n'@x,bình thường\r\n");
  await assert.rejects(session.createOutputFile({ sheets: [{ table: 's' }, { table: 's' }], format: 'csv' }), { code: 'SHEET_BAD_ARGUMENT' });
});

test('filling touches only targeted cells: formulas, styles and other sheets stay exact', async t => {
  const main = XLSX.utils.aoa_to_sheet([['Mã', 'Kết quả', 'Ngày', 'Tổng'], ['a', null, null, null], ['b', 'đã có', null, null], ['c', null, null, null]]);
  main.D2 = { t: 'n', f: 'SUM(A2:C2)', v: 0 };
  main.B4 = { t: 'n', f: '1+1', v: 2 };
  const book = workbook({ Chính: main, Khác: [['Không đụng'], [1]] });
  const bytes = XLSX.write(book, { type: 'buffer', bookType: 'xlsx', cellStyles: true });
  const { session, outputDirectory, source } = await setup(t, 'goc.xlsx', bytes);
  const before = fs.readFileSync(source);
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT _row, 'x' || ma AS gia_tri, '2024-03-15' AS ngay FROM chinh" });
  const result = await session.fillWorkbook({ table: 'chinh', sourceTable: 'nguon', columns: [{ target: 'ket_qua', source: 'gia_tri' }, { target: 'ngay', source: 'ngay' }] });
  assert.equal(result.cellsWritten, 2, 'rows 3 and 4 hold a different value, so each stays whole');
  assert.equal(result.cellsSkippedAlreadyFilled, 1);
  assert.equal(result.cellsSkippedFormula, 1);
  assert.equal(result.rowsSkippedConflict, 2);
  assert.equal(result.cellsSkippedInConflictRows, 2);
  assert.deepEqual(result.conflictRowExamples, [3, 4]);
  assert.deepEqual(result.skippedExamples, ['B3']);
  assert.equal(result.name, 'goc - da dien.xlsx');
  assert.ok(fs.readFileSync(source).equals(before), 'the uploaded file must not change');
  const filled = openOutput(outputDirectory, result);
  const sheet = filled.Sheets['Chính'];
  assert.equal(sheet.B2.v, 'xa');
  assert.equal(sheet.B3.v, 'đã có');
  assert.equal(sheet.C3, undefined, 'the rest of a conflicting row stays empty');
  assert.equal(sheet.B4.f, '1+1');
  assert.equal(sheet.D2.f, 'SUM(A2:C2)');
  assert.equal(sheet.C2.v, 45366);
  assert.ok(XLSX.SSF.is_date(sheet.C2.z), `expected a date format, got ${sheet.C2.z}`);
  assert.deepEqual(XLSX.utils.sheet_to_json(filled.Sheets['Khác'], { header: 1 }), [['Không đụng'], [1]]);
  const originalParts = zipEntries(before), newParts = zipEntries(fs.readFileSync(path.join(outputDirectory, result.storedName)));
  assert.deepEqual([...newParts.keys()].sort(), [...originalParts.keys()].sort());
  const changed = [...originalParts.keys()].filter(name => originalParts.get(name) !== newParts.get(name)).sort();
  assert.deepEqual(changed, ['xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
  // Excel rejects unknown packaging, so the archive must list exactly the parts of the original.
  const { zipEntries: listNames } = require('../src/backend/services/attachment_processing');
  const names = bytes => listNames(bytes).map(entry => entry.name).sort();
  assert.deepEqual(names(fs.readFileSync(path.join(outputDirectory, result.storedName))), names(before));
  assert.match(newParts.get('xl/workbook.xml'), /fullCalcOnLoad="1"/);
});

test('overwrite replaces plain values but never formulas', async t => {
  const main = XLSX.utils.aoa_to_sheet([['Mã', 'Kết quả'], ['a', 'cũ'], ['b', null]]);
  main.B3 = { t: 'n', f: '1+1', v: 2 };
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: main }));
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT _row, 'mới' AS g FROM s" });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'ket_qua', source: 'g' }], overwrite: true });
  assert.equal(result.cellsWritten, 1);
  assert.equal(result.cellsSkippedFormula, 1);
  const sheet = openOutput(outputDirectory, result).Sheets.S;
  assert.equal(sheet.B2.v, 'mới');
  assert.equal(sheet.B3.f, '1+1');
});

test('cells and columns that did not exist are added in order, by name or by letter', async t => {
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: [['A', 'B', 'C'], [1, null, 3], [null, null, 6]] }));
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT _row, 'x' || _row AS g, _row * 1.5 AS n FROM s" });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'b', source: 'g' }, { target: 'E', source: 'n' }] });
  assert.equal(result.cellsWritten, 4);
  const sheet = openOutput(outputDirectory, result).Sheets.S;
  assert.deepEqual(XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null }), [['A', 'B', 'C', null, null], [1, 'x2', 3, null, 3], [null, 'x3', 6, null, 4.5]]);
});

test('an empty source value leaves the cell alone and is not counted as filled', async t => {
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: [['Mã', 'Kết quả'], ['a', 'cũ'], ['b', null], ['c', null]] }));
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT _row, CASE WHEN ma = 'b' THEN 'mới' END AS g FROM s" });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'ket_qua', source: 'g' }], overwrite: true });
  assert.deepEqual([result.cellsWritten, result.rowsFilled, result.cellsOverwritten], [1, 1, 0]);
  const rows = XLSX.utils.sheet_to_json(openOutput(outputDirectory, result).Sheets.S, { header: 1, defval: null });
  assert.deepEqual(rows.map(row => row[1]), ['Kết quả', 'cũ', 'mới', null]);
  await session.runQuery({ saveAs: 'de', sql: "SELECT _row, 'x' AS g FROM s WHERE ma = 'a'" });
  const replaced = await session.fillWorkbook({ table: 's', sourceTable: 'de', columns: [{ target: 'ket_qua', source: 'g' }], overwrite: true });
  assert.equal(replaced.cellsOverwritten, 1);
  assert.match(replaced.note, /Đã ghi đè 1 ô/);
});

test('when nothing can be written no file is made, and same and different values are told apart', async t => {
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: [['Mã', 'Kết quả', 'Tiền'], ['a', 'giống', 10], ['b', 'khác', 20]] }));
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT _row, 'giống' AS g, 10 AS n FROM s" });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'ket_qua', source: 'g' }, { target: 'tien', source: 'n' }] });
  assert.equal(result.noFile, true);
  assert.equal(result.storedName, undefined);
  assert.deepEqual([result.cellsWritten, result.cellsSkippedAlreadyFilled, result.cellsAlreadySameValue, result.cellsAlreadyDifferentValue], [0, 4, 2, 2]);
  assert.match(result.note, /KHÔNG tạo tệp/);
  assert.deepEqual(fs.readdirSync(outputDirectory), []);
});

test('a row with a different value stays whole, while a matching value lets its empty cells fill', async t => {
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: [['Mã', 'Số', 'Ngày', 'Tiền'], ['a', 'ghi chú khác', null, null], ['b', 'H2', null, null], ['c', null, null, null]] }));
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT _row, CASE ma WHEN 'a' THEN 'H1' WHEN 'b' THEN 'H2' ELSE 'H3' END AS g, 'mới' AS d, 5 AS n FROM s" });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'so', source: 'g' }, { target: 'ngay', source: 'd' }, { target: 'tien', source: 'n' }] });
  assert.equal(result.rowsSkippedConflict, 1);
  assert.deepEqual(result.conflictRowExamples, [2]);
  const rows = XLSX.utils.sheet_to_json(openOutput(outputDirectory, result).Sheets.S, { header: 1, defval: null });
  assert.deepEqual(rows.slice(1), [['a', 'ghi chú khác', null, null], ['b', 'H2', 'mới', 5], ['c', 'H3', 'mới', 5]]);
});

// A sheet as Excel writes it: a shared formula across the rows, a merge, a filter and a workbook name.
function insertBook() {
  const bytes = xlsx({ S: [['x']], Khac: [['x']] });
  const archive = XLSX.CFB.read(bytes, { type: 'buffer' });
  const entry = name => { const index = archive.FullPaths.findIndex(full => full.endsWith(name)); return archive.FileIndex[index]; };
  const put = (name, text) => { const content = Buffer.from(text, 'utf8'); const target = entry(name); target.content = content; target.size = content.length; };
  const text = name => Buffer.from(entry(name).content).toString('utf8');
  const inline = (reference, value) => `<c r="${reference}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const row = (number, formula, key, extra = '') => `<row r="${number}" spans="1:4" ht="20" customHeight="1"><c r="A${number}" s="0">${formula}<v>${number - 1}</v></c>${inline(`B${number}`, key)}<c r="C${number}" s="0"/>${extra}</row>`;
  const head = `<row r="1">${inline('A1', 'Stt')}${inline('B1', 'Ma')}${inline('C1', 'So')}${inline('D1', 'Tien')}</row>`;
  const rows = [row(2, '<f>1</f>', 'a'), row(3, '<f t="shared" ref="A3:A5" si="0">A2+1</f>', 'b'), row(4, '<f t="shared" si="0"/>', 'c'), row(5, '<f t="shared" si="0"/>', 'd'), `<row r="6">${inline('B6', 'Tong')}<c r="D6"><f>SUM(A2:A5)&amp;"A3"</f></c></row>`].join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:D6"/><sheetViews><sheetView workbookViewId="0"><selection activeCell="B5" sqref="B5"/></sheetView></sheetViews><sheetData>${head}${rows}</sheetData><autoFilter ref="A1:D5"/><mergeCells count="1"><mergeCell ref="A5:B5"/></mergeCells></worksheet>`;
  put('xl/worksheets/sheet1.xml', sheet);
  put('xl/worksheets/sheet2.xml', text('xl/worksheets/sheet2.xml').replace(/<sheetData>[\s\S]*<\/sheetData>/, '<sheetData><row r="1"><c r="A1"><f>S!A5+S!A2</f></c></row></sheetData>'));
  const workbook = text('xl/workbook.xml');
  put('xl/workbook.xml', workbook.replace('</sheets>', '</sheets><definedNames><definedName name="Vung">S!$A$2:$A$5</definedName></definedNames>'));
  return XLSX.CFB.write(archive, { fileType: 'zip', type: 'buffer' });
}
async function insertResult(t, sourceSql, options = {}) {
  const { session, outputDirectory } = await setup(t, 'a.xlsx', insertBook());
  await session.runQuery({ saveAs: 'nguon', sql: sourceSql });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'so', source: 'g' }, { target: 'tien', source: 'n' }], insertRows: true, ...options });
  return { result, book: openOutput(outputDirectory, result), outputDirectory };
}
test('inserting sub-rows moves formulas, merges, filters and names, and numbering keeps working', async t => {
  const { result, book, outputDirectory } = await insertResult(t, "SELECT 3 AS _row, 'H1' AS g, 10 AS n UNION ALL SELECT 3, 'H2', 20 UNION ALL SELECT 3, 'H3', 30 UNION ALL SELECT 4, 'H4', 40 ORDER BY 2");
  assert.deepEqual([result.rowsInserted, result.rowsWithInsertedRows, result.cellsWritten, result.rowsFilled], [2, 1, 8, 4]);
  assert.deepEqual(result.insertedBelowRows, [3]);
  const sheet = book.Sheets.S;
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null });
  assert.deepEqual(rows.map(row => [row[1], row[2], row[3]]).slice(1, 7), [['a', null, null], ['b', 'H1', 10], [null, 'H2', 20], [null, 'H3', 30], ['c', 'H4', 40], ['d', null, null]]);
  assert.equal(sheet.A3.f, 'A2+1');
  assert.equal(sheet.A4.f, undefined, 'a sub-row has no numbering formula');
  assert.equal(sheet.A6.f, 'A3+1', 'the next row still counts from its main row');
  assert.equal(sheet.A7.f, 'A6+1');
  assert.equal(sheet.D8.f, 'SUM(A2:A7)&"A3"', 'a range grows, and text in quotes stays');
  assert.deepEqual(sheet['!merges'].map(XLSX.utils.encode_range), ['A7:B7']);
  assert.equal(sheet['!autofilter'].ref, 'A1:D7');
  assert.equal(sheet['!ref'], 'A1:D8');
  assert.equal(book.Sheets.Khac.A1.f, 'S!A7+S!A2', 'formulas in other sheets follow');
  assert.equal(book.Workbook.Names.find(name => name.Name === 'Vung').Ref, 'S!$A$2:$A$7');
  const parts = zipEntries(fs.readFileSync(path.join(outputDirectory, result.storedName)));
  const xml = Buffer.from(parts.get('xl/worksheets/sheet1.xml'), 'latin1').toString('utf8');
  assert.doesNotMatch(xml, /t="shared"/, 'shared formulas would read from the wrong distance');
  assert.match(xml, /<row r="4" ht="20" customHeight="1"><c r="A4" s="0"\/>/, 'a sub-row keeps the look of its row');
  assert.ok(!parts.has('xl/calcChain.xml'));
});
test('a row with data is held when it has several results, and without the option duplicates are still refused', async t => {
  const { session } = await setup(t, 'a.xlsx', xlsx({ S: [['Mã', 'Số', 'Tiền'], ['a', 'có rồi', null], ['b', null, null]] }));
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT 2 AS _row, 'H1' AS g, 10 AS n UNION ALL SELECT 2, 'H2', 20" });
  await assert.rejects(session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'so', source: 'g' }] }), { code: 'SHEET_FILL_DUPLICATES' });
  const held = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'so', source: 'g' }, { target: 'tien', source: 'n' }], insertRows: true });
  assert.equal(held.noFile, true);
  assert.deepEqual([held.rowsHeldSeveralResults, held.rowsInserted], [1, 0]);
  const same = await insertResult(t, "SELECT 3 AS _row, 'H1' AS g, 10 AS n UNION ALL SELECT 3, 'H1', 10");
  assert.deepEqual([same.result.rowsInserted, same.result.cellsWritten], [0, 2], 'two identical results fill one row');
});
test('objects that also point at rows make inserting refuse instead of breaking them', async t => {
  const archive = XLSX.CFB.read(xlsx({ S: [['Mã', 'Số'], ['a', null]] }), { type: 'buffer' });
  const index = archive.FullPaths.findIndex(full => full.endsWith('xl/worksheets/sheet1.xml'));
  const sheet = archive.FileIndex[index];
  const content = Buffer.from(Buffer.from(sheet.content).toString('utf8').replace('</worksheet>', '<tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>'), 'utf8');
  sheet.content = content; sheet.size = content.length;
  const { session } = await setup(t, 'a.xlsx', XLSX.CFB.write(archive, { fileType: 'zip', type: 'buffer' }));
  await session.runQuery({ saveAs: 'nguon', sql: "SELECT 2 AS _row, 'H1' AS g UNION ALL SELECT 2, 'H2'" });
  await assert.rejects(session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'so', source: 'g' }], insertRows: true }), { code: 'SHEET_FILL_UNSUPPORTED' });
});
test('formula references move by sheet, and only outside text and function names', () => {
  const { shiftFormula, translateFormula, shiftAreaList, rowMapper } = require('../src/backend/services/sheets/sheet_insert');
  const mapRow = rowMapper(new Map([[3, 2]]));
  assert.deepEqual([3, 4, 10].map(mapRow), [3, 6, 12]);
  const own = { own: true, target: 'HD Ban', mapRow };
  assert.equal(shiftFormula('A3+A4+$B$10+C$4', own), 'A3+A6+$B$12+C$6');
  assert.equal(shiftFormula('"A4 "&LOG10(A4)&SUM(A1:A9)', own), '"A4 "&LOG10(A6)&SUM(A1:A11)');
  assert.equal(shiftFormula('Khac!A4+\'HD Ban\'!A4+[1]Khac!A4', own), 'Khac!A4+\'HD Ban\'!A6+[1]Khac!A4');
  assert.equal(shiftFormula('SUM(4:9)+SUM(A:A)', own), 'SUM(6:11)+SUM(A:A)');
  assert.equal(shiftFormula('A4+\'hd ban\'!A4', { ...own, own: false }), 'A4+\'hd ban\'!A6');
  assert.equal(shiftFormula('TAXES2024+A4', own), 'TAXES2024+A6');
  assert.equal(translateFormula('A2+$B$2+C$2+$D2+"A2"', 3, 1), 'B5+$B$2+D$2+$D5+"A2"');
  assert.equal(translateFormula('A1', -1, 0), '#REF!');
  assert.equal(shiftAreaList('A1:B4 C10 2:2 4:4', mapRow), 'A1:B6 C12 2:2 4:4');
});

test('rows missing from the sheet are created in their place', async t => {
  const main = XLSX.utils.aoa_to_sheet([['A', 'B'], ['a', 1], ['b', 2]]);
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: main }));
  await session.defineTable({ table: 's', headerRow: 1, lastRow: 6 });
  await session.runQuery({ saveAs: 'nguon', sql: 'SELECT 5 AS _row, 99 AS g' });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'b', source: 'g' }] });
  assert.equal(result.cellsWritten, 1);
  const sheet = openOutput(outputDirectory, result).Sheets.S;
  assert.equal(sheet.B5.v, 99);
  assert.equal(sheet['!ref'], 'A1:B5');
});

test('special characters in values stay intact and cannot break the file', async t => {
  const { session, outputDirectory } = await setup(t, 'a.xlsx', xlsx({ S: [['A', 'B'], ['a', null]] }));
  await session.runQuery({ saveAs: 'nguon', sql: `SELECT _row, '<f>1</f> & "x" ''y'' Đ' AS g FROM s` });
  const result = await session.fillWorkbook({ table: 's', sourceTable: 'nguon', columns: [{ target: 'b', source: 'g' }] });
  assert.equal(openOutput(outputDirectory, result).Sheets.S.B2.v, `<f>1</f> & "x" 'y' Đ`);
});

test('ambiguous or invalid fills are refused with a usable reason', async t => {
  const { session } = await setup(t, 'a.xlsx', xlsx({ S: [['A', 'B'], ['a', null], ['b', null]] }));
  await session.runQuery({ saveAs: 'trung', sql: "SELECT 2 AS _row, 'x' AS g UNION ALL SELECT 2, 'y'" });
  await assert.rejects(session.fillWorkbook({ table: 's', sourceTable: 'trung', columns: [{ target: 'b', source: 'g' }] }), { code: 'SHEET_FILL_DUPLICATES' });
  await session.runQuery({ saveAs: 'thieu', sql: "SELECT 'x' AS g" });
  await assert.rejects(session.fillWorkbook({ table: 's', sourceTable: 'thieu', columns: [{ target: 'b', source: 'g' }] }), { code: 'SHEET_BAD_ARGUMENT' });
  await session.runQuery({ saveAs: 'ngoai', sql: "SELECT 999 AS _row, 'x' AS g" });
  await assert.rejects(session.fillWorkbook({ table: 's', sourceTable: 'ngoai', columns: [{ target: 'b', source: 'g' }] }), { code: 'SHEET_BAD_ARGUMENT' });
  await assert.rejects(session.fillWorkbook({ table: 's', sourceTable: 'trung', columns: [{ target: 'khong_co', source: 'g' }] }), { code: 'SHEET_UNKNOWN_COLUMN' });
  await assert.rejects(session.fillWorkbook({ table: 'trung', sourceTable: 'trung', columns: [{ target: 'g', source: 'g' }] }), { code: 'SHEET_BAD_ARGUMENT' });
});

test('CSV files cannot be filled in place and say what to use instead', async t => {
  const { session } = await setup(t, 'a.csv', Buffer.from('A,B\n1,\n'));
  await session.runQuery({ saveAs: 'nguon', sql: 'SELECT _row, 1 AS g FROM a' });
  await assert.rejects(session.fillWorkbook({ table: 'a', sourceTable: 'nguon', columns: [{ target: 'b', source: 'g' }] }), { code: 'SHEET_FILL_UNSUPPORTED' });
});

test('a session without an output folder cannot write anything', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-no-output-'));
  const id = crypto.randomUUID();
  fs.writeFileSync(path.join(directory, `${id}.csv`), 'A\n1\n');
  const stores = await ensureStores([{ id, name: 'a.csv', storedName: `${id}.csv`, directory, sha256: 'x' }]);
  const session = new SheetSessionClient({ stores, directories: [directory] });
  t.after(async () => { await session.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  await assert.rejects(session.createOutputFile({ sheets: [{ table: 'a' }] }), { code: 'SHEET_NO_OUTPUT' });
});
