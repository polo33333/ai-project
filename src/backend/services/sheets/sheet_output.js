'use strict';
// Writes result files inside the isolated child. New files come straight from a working table, so they
// never pass through the model. Filling a workbook edits only the targeted cells in a copy: every other
// part of the file stays byte for byte as the user made it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const XLSX = require('xlsx');
const { insertRows: insertSheetRows, moveWorkbookParts } = require('./sheet_insert');

const MAX_EXCEL_ROWS = 1048575;
const fail = (code, message) => Object.assign(new Error(message), { code });
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}))?$/;

function dateSerial(text) {
  const match = String(text).match(ISO_DATE);
  if (!match) return null;
  const [, year, month, day, hour = 0, minute = 0, second = 0] = match;
  const days = (Date.UTC(+year, +month - 1, +day) - Date.UTC(1899, 11, 30)) / 86400000;
  if (!Number.isFinite(days) || days < 1) return null;
  return days + (+hour * 3600 + +minute * 60 + +second) / 86400;
}
const plainValue = value => (typeof value === 'bigint' ? (Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()) : value instanceof Uint8Array ? null : value);
function fileName(requested, extension) {
  const base = String(requested || 'ket_qua').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'ket_qua';
  return `${base}.${extension}`;
}
function save(session, bytes, name, extension, details) {
  if (!session.outputDirectory) throw fail('SHEET_NO_OUTPUT', 'Phiên này không được phép tạo tệp.');
  const id = crypto.randomUUID(), storedName = `${id}.${extension}`;
  fs.writeFileSync(path.join(session.outputDirectory, storedName), bytes, { flag: 'wx', mode: 0o600 });
  return { id, name, storedName, size: bytes.length, ...details };
}
// A working table keeps the file's own column titles. A name used by several sheets gets the shared last
// part of its titles ("Đầu ra / Số HĐ" and "Số HĐ" both mean "Số HĐ"), or stays as it is when they differ.
function savedLabels(session) {
  const found = new Map();
  for (const entry of session.tables.values()) for (const column of entry.layout?.columns || []) {
    if (!found.has(column.name)) found.set(column.name, new Set());
    found.get(column.name).add(column.label);
  }
  const labels = new Map();
  for (const [name, set] of found) {
    if (set.size === 1) { labels.set(name, [...set][0]); continue; }
    const last = new Set([...set].map(label => label.split(' / ').at(-1)));
    if (last.size === 1) labels.set(name, [...last][0]);
  }
  return labels;
}
// The overwrite rules live in fill_workbook. A sheet rebuilt in a working table with changed values would skip
// them and also lose the other sheets, the layout and the column positions, so it cannot be exported as a file.
function refuseEditedCopy(session, table) {
  if (session.table(table).kind !== 'saved') return;
  const columns = session.columnsOf(table).filter(column => column !== '_row');
  for (const [name, source] of session.tables) {
    if (source.kind !== 'sheet' || session.stores.find(store => store.schema === source.schema)?.meta.kind !== 'XLSX') continue;
    const own = session.columnsOf(name).filter(column => column !== '_row');
    const shared = columns.filter(column => own.includes(column));
    if (shared.length < 2 || shared.length * 2 <= own.length) continue;
    const list = shared.map(column => `"${column}"`).join(', ');
    const changed = Number(session.db.prepare(`SELECT count(*) AS n FROM (SELECT ${list} FROM "${table}" EXCEPT SELECT ${list} FROM "${name}")`).get().n);
    if (changed) throw fail('SHEET_USE_FILL', `Bảng "${table}" là bản sao của sheet "${source.sheet.name}" nhưng có ${changed} dòng đã đổi giá trị, nên không xuất thành tệp. Để điền vào tệp gốc hãy dùng fill_workbook, công cụ này giữ nguyên các sheet, vị trí cột và dữ liệu đã có. Nếu chỉ cần báo cáo, hãy đặt tên mới cho cột kết quả để giá trị gốc vẫn còn bên cạnh.`);
  }
}
function tableRows(session, table) {
  const entry = session.table(table);
  const columns = session.columnsOf(table);
  const labels = entry.kind === 'sheet' ? new Map(entry.layout.columns.map(column => [column.name, column.label])) : savedLabels(session);
  // Views of a sheet hide their internal row number; a working table keeps it only if the query chose it.
  const visible = entry.kind === 'sheet' ? columns.filter(column => column !== '_row') : columns;
  const statement = session.db.prepare(`SELECT ${visible.map(column => `"${column}"`).join(', ')} FROM "${table}"${entry.kind === 'sheet' ? ' ORDER BY _row' : ' ORDER BY rowid'}`);
  statement.setReadBigInts(true);
  statement.setReturnArrays?.(true);
  return { visible, header: visible.map(column => (column === '_row' ? 'Dòng gốc' : labels.get(column) || column)), statement };
}
function worksheetFor({ header, statement }) {
  const rows = [header];
  for (const row of statement.iterate()) {
    const values = Array.isArray(row) ? row : Object.values(row);
    rows.push(values.map(raw => {
      const value = plainValue(raw);
      if (typeof value !== 'string') return value;
      const serial = dateSerial(value);
      return serial === null ? value : { t: 'n', v: serial, z: value.includes('T') ? 'dd/mm/yyyy hh:mm:ss' : 'dd/mm/yyyy' };
    }));
    if (rows.length > MAX_EXCEL_ROWS) throw fail('SHEET_TOO_LARGE', 'Kết quả vượt quá số dòng tối đa của Excel.');
  }
  const worksheet = XLSX.utils.aoa_to_sheet(rows);
  worksheet['!cols'] = header.map(label => ({ wch: Math.min(40, Math.max(12, String(label).length + 2)) }));
  if (rows.length > 1) worksheet['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: Math.max(0, header.length - 1) } }) };
  return { worksheet, rowCount: rows.length - 1 };
}
const csvField = raw => {
  const value = plainValue(raw);
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Spreadsheet apps run a field starting with these characters as a formula.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};
function createOutputFile(session, { sheets, format = 'xlsx', fileName: requested }) {
  if (!Array.isArray(sheets) || !sheets.length || sheets.length > 20) throw fail('SHEET_BAD_ARGUMENT', 'Cần từ 1 đến 20 bảng để xuất.');
  for (const { table } of sheets) refuseEditedCopy(session, table);
  if (format === 'csv') {
    if (sheets.length > 1) throw fail('SHEET_BAD_ARGUMENT', 'Tệp CSV chỉ chứa được một bảng.');
    const { header, statement } = tableRows(session, sheets[0].table);
    const lines = [header.map(csvField).join(',')];
    for (const row of statement.iterate()) lines.push((Array.isArray(row) ? row : Object.values(row)).map(csvField).join(','));
    const name = fileName(requested, 'csv');
    return save(session, Buffer.from(`﻿${lines.join('\r\n')}\r\n`, 'utf8'), name, 'csv', { rowCount: lines.length - 1, sheets: [{ name: 'CSV', rowCount: lines.length - 1 }] });
  }
  const book = XLSX.utils.book_new();
  const summary = [];
  const used = new Set();
  sheets.forEach(({ table, sheetName }, index) => {
    const { worksheet, rowCount } = worksheetFor(tableRows(session, table));
    let label = String(sheetName || table).replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || `Sheet${index + 1}`;
    for (let suffix = 2; used.has(label.toLowerCase()); suffix++) label = `${label.slice(0, 27)} (${suffix})`;
    used.add(label.toLowerCase());
    XLSX.utils.book_append_sheet(book, worksheet, label);
    summary.push({ name: label, rowCount });
  });
  const bytes = XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true });
  return save(session, bytes, fileName(requested, 'xlsx'), 'xlsx', { rowCount: summary.reduce((sum, sheet) => sum + sheet.rowCount, 0), sheets: summary });
}

const escapeXml = text => String(text).replace(/[^\x09\x0a\x0d\x20-퟿-�\u{10000}-\u{10ffff}]/gu, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
const zipPath = (archive, wanted) => {
  const index = archive.FullPaths.findIndex(full => full.replace(/^[^/]*\//, '').toLowerCase() === wanted.toLowerCase());
  return index < 0 ? null : archive.FileIndex[index];
};
const entryText = entry => Buffer.from(entry.content).toString('utf8');
const setEntry = (entry, text) => { const bytes = Buffer.from(text, 'utf8'); entry.content = bytes; entry.size = bytes.length; };
const columnNumber = letters => [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;

function sheetXmlPath(archive, sheetIndex) {
  const workbook = entryText(zipPath(archive, 'xl/workbook.xml'));
  const sheetTag = [...workbook.matchAll(/<sheet\b[^>]*>/g)][sheetIndex]?.[0];
  const relationId = sheetTag && (attribute(sheetTag, 'r:id') || sheetTag.match(/\s[\w]*:?id="([^"]+)"/)?.[1]);
  const relations = entryText(zipPath(archive, 'xl/_rels/workbook.xml.rels'));
  const relation = [...relations.matchAll(/<Relationship\b[^>]*>/g)].map(match => match[0]).find(tag => attribute(tag, 'Id') === relationId);
  const target = relation && attribute(relation, 'Target');
  if (!target) throw fail('SHEET_FILL_UNSUPPORTED', 'Không xác định được sheet cần điền trong tệp.');
  return target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
}
// Date values need a date format on the cell. Keeps the rest of the cell's look by cloning its style.
class StyleBook {
  constructor(entry) {
    this.entry = entry;
    this.xml = entry ? entryText(entry) : null;
    this.cache = new Map();
    this.custom = new Map([...(this.xml?.matchAll(/<numFmt\b[^>]*>/g) || [])].map(([tag]) => [Number(attribute(tag, 'numFmtId')), (attribute(tag, 'formatCode') || '').replace(/&quot;/g, '"')]));
    const block = this.xml?.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
    this.xfs = block ? [...block[1].matchAll(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g)].map(match => match[0]) : [];
    this.changed = false;
  }
  isDateStyle(index) {
    const id = Number(attribute(this.xfs[index] || '', 'numFmtId') || 0);
    if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return true;
    const code = this.custom.get(id);
    return Boolean(code && XLSX.SSF.is_date(code));
  }
  dateStyleFor(index) {
    const base = Number(index) || 0;
    if (this.isDateStyle(base)) return base;
    if (this.cache.has(base)) return this.cache.get(base);
    if (!this.xfs.length) throw fail('SHEET_FILL_UNSUPPORTED', 'Tệp không có bảng định dạng để ghi ngày.');
    const source = this.xfs[base] || this.xfs[0];
    const cloned = source.replace(/\snumFmtId="[^"]*"/, ' numFmtId="14"').replace(/\sapplyNumberFormat="[^"]*"/, '').replace(/^<xf\b/, '<xf applyNumberFormat="1"');
    const position = this.xfs.push(/\snumFmtId=/.test(cloned) ? cloned : cloned.replace(/^<xf\b/, '<xf numFmtId="14"')) - 1;
    this.cache.set(base, position);
    this.changed = true;
    return position;
  }
  commit() {
    if (!this.changed) return;
    setEntry(this.entry, this.xml.replace(/<cellXfs\b[^>]*>[\s\S]*?<\/cellXfs>/, `<cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs>`));
  }
}
function cellXml(reference, style, value, styles) {
  const styled = position => (position ? ` s="${position}"` : '');
  if (value === null || value === undefined) return `<c r="${reference}"${styled(style)}/>`;
  if (typeof value === 'number') return `<c r="${reference}"${styled(style)}><v>${value}</v></c>`;
  const serial = dateSerial(value);
  if (serial !== null) return `<c r="${reference}" s="${styles.dateStyleFor(style)}"><v>${serial}</v></c>`;
  return `<c r="${reference}"${styled(style)} t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
}
// Rewrites only the rows that receive a value, keeping unknown attributes and untouched cells verbatim.
function patchSheet(xml, patches, styles, { overwrite, heldRows = new Set() }) {
  const start = xml.indexOf('<sheetData'), end = xml.indexOf('</sheetData>');
  if (start < 0) throw fail('SHEET_FILL_UNSUPPORTED', 'Không đọc được dữ liệu sheet trong tệp.');
  const stats = { written: 0, overwritten: 0, skippedFilled: 0, skippedFormula: 0, skippedRowHeld: 0, examples: [], rows: new Set() };
  const opening = xml.indexOf('>', start);
  const selfClosed = end < 0;
  const bodyStart = opening + 1, body = selfClosed ? '' : xml.slice(bodyStart, end);
  const byRow = new Map();
  for (const patch of patches) {
    if (!byRow.has(patch.row)) byRow.set(patch.row, []);
    byRow.get(patch.row).push(patch);
  }
  const output = [];
  const emitNew = (row, list) => {
    list.sort((a, b) => a.column - b.column);
    stats.rows.add(row);
    output.push(`<row r="${row}">${list.map(item => { stats.written++; return cellXml(`${XLSX.utils.encode_col(item.column)}${row}`, 0, item.value, styles); }).join('')}</row>`);
  };
  const pendingRows = [...byRow.keys()].sort((a, b) => a - b);
  let cursor = 0, lastEnd = 0;
  const rowPattern = /<row\b[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g;
  for (const match of body.matchAll(rowPattern)) {
    const open = match[0].slice(0, match[0].indexOf('>') + 1);
    const number = Number(attribute(open, 'r'));
    if (!number) throw fail('SHEET_FILL_UNSUPPORTED', 'Tệp không ghi số dòng theo chuẩn, không thể điền an toàn.');
    while (cursor < pendingRows.length && pendingRows[cursor] < number) {
      output.push(body.slice(lastEnd, match.index));
      lastEnd = match.index;
      emitNew(pendingRows[cursor], byRow.get(pendingRows[cursor]));
      cursor++;
    }
    if (pendingRows[cursor] !== number) continue;
    output.push(body.slice(lastEnd, match.index));
    lastEnd = match.index + match[0].length;
    const wanted = new Map(byRow.get(number).map(item => [item.column, item]));
    // A row with a conflict stays whole, so it never ends up half old and half new.
    const held = heldRows.has(number);
    const selfClosedRow = open.endsWith('/>');
    const rowOpen = (selfClosedRow ? `${open.slice(0, -2)}>` : open).replace(/\sspans="[^"]*"/, '');
    const inner = selfClosedRow ? '' : match[0].slice(open.length, -'</row>'.length);
    const cells = [];
    let position = 0;
    const flushBefore = column => {
      for (const key of [...wanted.keys()].sort((a, b) => a - b)) {
        if (key >= column) break;
        const item = wanted.get(key);
        if (held) { stats.skippedRowHeld++; wanted.delete(key); continue; }
        cells.push(cellXml(`${XLSX.utils.encode_col(key)}${number}`, 0, item.value, styles));
        stats.written++;
        stats.rows.add(number);
        wanted.delete(key);
      }
    };
    for (const cell of inner.matchAll(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g)) {
      const tag = cell[0].slice(0, cell[0].indexOf('>') + 1);
      const reference = attribute(tag, 'r');
      if (!reference) throw fail('SHEET_FILL_UNSUPPORTED', 'Tệp không ghi vị trí ô theo chuẩn, không thể điền an toàn.');
      const column = columnNumber(reference.replace(/\d+/g, ''));
      cells.push(inner.slice(position, cell.index));
      position = cell.index + cell[0].length;
      flushBefore(column);
      const item = wanted.get(column);
      if (!item) { cells.push(cell[0]); continue; }
      wanted.delete(column);
      const hasFormula = /<f[\s>/]/.test(cell[0]);
      const hasValue = /<v[\s>]|<is[\s>]/.test(cell[0]) && !/<v\s*\/>/.test(cell[0]);
      if (hasFormula) { stats.skippedFormula++; cells.push(cell[0]); continue; }
      if (held && !hasValue) { stats.skippedRowHeld++; cells.push(cell[0]); continue; }
      if (hasValue && !overwrite) {
        stats.skippedFilled++;
        if (stats.examples.length < 5) stats.examples.push(reference);
        cells.push(cell[0]);
        continue;
      }
      cells.push(cellXml(reference, attribute(tag, 's'), item.value, styles));
      stats.written++;
      if (hasValue) stats.overwritten++;
      stats.rows.add(number);
    }
    cells.push(inner.slice(position));
    flushBefore(Infinity);
    output.push(`${rowOpen}${cells.join('')}</row>`);
    cursor++;
  }
  output.push(body.slice(lastEnd));
  while (cursor < pendingRows.length) { emitNew(pendingRows[cursor], byRow.get(pendingRows[cursor])); cursor++; }
  const data = output.join('');
  const patched = selfClosed
    ? `${xml.slice(0, start)}<sheetData>${data}</sheetData>${xml.slice(opening + 1)}`
    : `${xml.slice(0, bodyStart)}${data}${xml.slice(end)}`;
  return { xml: widenDimension(patched, patches), stats };
}
function widenDimension(xml, patches) {
  const tag = xml.match(/<dimension\s+ref="([^"]+)"\s*\/>/);
  if (!tag) return xml;
  const range = XLSX.utils.decode_range(tag[1]);
  for (const { row, column } of patches) {
    range.e.r = Math.max(range.e.r, row - 1); range.e.c = Math.max(range.e.c, column);
    range.s.r = Math.min(range.s.r, row - 1); range.s.c = Math.min(range.s.c, column);
  }
  return xml.replace(tag[0], `<dimension ref="${XLSX.utils.encode_range(range)}"/>`);
}
// Formulas that read the filled cells must recalculate when the user opens the file.
function requestRecalculation(archive) {
  const entry = zipPath(archive, 'xl/workbook.xml');
  const xml = entryText(entry);
  const calc = xml.match(/<calcPr\b[^>]*\/>/);
  if (calc) { setEntry(entry, xml.replace(calc[0], /fullCalcOnLoad=/.test(calc[0]) ? calc[0] : calc[0].replace('<calcPr', '<calcPr fullCalcOnLoad="1"'))); return; }
  const anchor = ['</definedNames>', '</externalReferences>', '</functionGroups>', '</sheets>'].find(item => xml.includes(item));
  if (anchor) setEntry(entry, xml.replace(anchor, `${anchor}<calcPr fullCalcOnLoad="1"/>`));
}
// Packs the parts in their original order with real deflate; the library's writer doubled the file size.
function writeZip(archive) {
  const locals = [], central = [];
  let offset = 0, count = 0;
  archive.FullPaths.forEach((full, index) => {
    const entry = archive.FileIndex[index];
    if (entry.type !== 2) return;
    // The library adds a marker entry of its own when reading; it was never part of the user's file.
    if (entry.name?.startsWith('\u0001') || full.includes('\u0001')) return;
    const name = Buffer.from(full.replace(/^[^/]*\//, ''), 'utf8');
    const content = Buffer.from(entry.content);
    const packed = zlib.deflateRawSync(content, { level: 6 });
    const stored = packed.length >= content.length;
    const body = stored ? content : packed, method = stored ? 0 : 8, crc = zlib.crc32(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x0800, 6); header.writeUInt16LE(method, 8);
    header.writeUInt16LE(0, 10); header.writeUInt16LE(0x21, 12); header.writeUInt32LE(crc, 14); header.writeUInt32LE(body.length, 18); header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(0x0800, 8); record.writeUInt16LE(method, 10);
    record.writeUInt16LE(0, 12); record.writeUInt16LE(0x21, 14); record.writeUInt32LE(crc, 16); record.writeUInt32LE(body.length, 20); record.writeUInt32LE(content.length, 24);
    record.writeUInt16LE(name.length, 28); record.writeUInt32LE(offset, 42);
    locals.push(header, name, body);
    central.push(record, name);
    offset += header.length + name.length + body.length;
    count++;
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function fillWorkbook(session, { table, sourceTable, columns, overwrite = false, insertRows = false, fileName: requested, rowColumn = '_row' }) {
  const target = session.table(table);
  if (target.kind !== 'sheet') throw fail('SHEET_BAD_ARGUMENT', '"table" phải là bảng theo sheet của tệp gốc.');
  session.table(sourceTable);
  const store = session.stores.find(item => item.schema === target.schema);
  if (store.meta.kind !== 'XLSX' || !store.file) throw fail('SHEET_FILL_UNSUPPORTED', 'Chỉ điền được vào tệp XLSX. Với CSV hãy dùng create_output_file.');
  const sourceColumns = session.columnsOf(sourceTable);
  if (!sourceColumns.includes(rowColumn)) throw fail('SHEET_BAD_ARGUMENT', `Bảng nguồn cần cột "${rowColumn}" chứa số dòng của sheet đích. Các cột hiện có: ${sourceColumns.join(', ')}.`);
  if (!Array.isArray(columns) || !columns.length) throw fail('SHEET_BAD_ARGUMENT', 'Cần chỉ rõ các cột cần điền.');
  const layoutColumns = new Map(target.layout.columns.map(column => [column.name, column.index]));
  const mappings = columns.map(({ target: name, source }) => {
    if (!sourceColumns.includes(source)) throw fail('SHEET_UNKNOWN_COLUMN', `Bảng nguồn không có cột "${source}". Các cột: ${sourceColumns.join(', ')}.`);
    const letter = /^[A-Z]{1,3}$/.test(String(name)) ? columnNumber(String(name)) : undefined;
    const column = layoutColumns.get(name) ?? letter;
    if (column === undefined) throw fail('SHEET_UNKNOWN_COLUMN', `Sheet đích không có cột "${name}". Các cột: ${[...layoutColumns.keys()].join(', ')}, hoặc dùng chữ cái cột như "K".`);
    return { source, column };
  });
  const { firstRow, lastRow } = target.layout;
  const duplicates = Number(session.db.prepare(`SELECT count(*) AS n FROM (SELECT "${rowColumn}" FROM "${sourceTable}" GROUP BY 1 HAVING count(*) > 1)`).get().n);
  if (duplicates && !insertRows) throw fail('SHEET_FILL_DUPLICATES', `Có ${duplicates} dòng đích xuất hiện nhiều lần trong bảng nguồn nên không biết nên điền giá trị nào. Hãy gom nhóm mỗi dòng đích còn một kết quả, đánh dấu các dòng này thay vì điền, hoặc đặt insertRows=true để chèn dòng phụ khi người dùng cần.`);
  const statement = session.db.prepare(`SELECT "${rowColumn}" AS target_row, ${mappings.map(({ source }, index) => `"${source}" AS v${index}`).join(', ')} FROM "${sourceTable}"`);
  statement.setReadBigInts(true);
  const groups = new Map();
  let outOfRange = 0;
  for (const row of statement.iterate()) {
    const number = Number(row.target_row);
    if (!Number.isInteger(number) || number < firstRow || number > lastRow) { outOfRange++; continue; }
    // An empty source value means there is nothing to fill, not a request to clear the cell.
    const line = [];
    mappings.forEach(({ column }, index) => {
      const value = plainValue(row[`v${index}`]);
      if (value !== null && value !== undefined) line.push({ row: number, column, value });
    });
    if (!line.length) continue;
    if (!groups.has(number)) groups.set(number, new Map());
    // The same values twice would only add a row that repeats the one above it.
    groups.get(number).set(JSON.stringify(line.map(item => [item.column, item.value])), line);
  }
  const current = session.db.prepare(`SELECT * FROM ${target.schema}.${target.sheet.rawTable} WHERE _row = ?`);
  const patches = [], extraLines = new Map();
  let rowsHeldSeveral = 0;
  for (const [number, lines] of groups) {
    const [first, ...rest] = [...lines.values()];
    if (rest.length) {
      // Rows below a filled row may already be its sub-rows, so a row with data is left for the user to check.
      const held = current.get(number);
      if (mappings.some(({ column }) => (held?.[`c${column}`] ?? null) !== null)) { rowsHeldSeveral++; continue; }
      extraLines.set(number, rest);
    }
    patches.push(...first);
  }
  if (!patches.length && !rowsHeldSeveral) throw fail('SHEET_BAD_ARGUMENT', 'Không có dòng nào để điền.');
  // Separates "already holds this value" from "holds something else": the user needs that difference.
  const sameValue = (held, value) => (typeof held === 'number' && typeof value === 'number' ? Math.abs(held - value) < 1e-9 : String(held).trim() === String(value).trim());
  let alreadySame = 0, alreadyDifferent = 0, lastRow_ = null, currentRow = null;
  const conflictRows = new Set();
  for (const { row, column, value } of [...patches].sort((a, b) => a.row - b.row)) {
    if (row !== lastRow_) { currentRow = current.get(row); lastRow_ = row; }
    const held = currentRow?.[`c${column}`] ?? null;
    if (held === null) continue;
    if (sameValue(held, value)) alreadySame++; else { alreadyDifferent++; if (!overwrite) conflictRows.add(row); }
  }
  const archive = XLSX.CFB.read(fs.readFileSync(store.file), { type: 'buffer' });
  const sheetEntry = zipPath(archive, sheetXmlPath(archive, target.sheet.index));
  if (!sheetEntry) throw fail('SHEET_FILL_UNSUPPORTED', 'Không tìm thấy sheet cần điền trong tệp.');
  const styles = new StyleBook(zipPath(archive, 'xl/styles.xml'));
  const { xml: patched, stats } = patchSheet(entryText(sheetEntry), patches, styles, { overwrite: Boolean(overwrite), heldRows: conflictRows });
  let xml = patched, mapRow = row => row, rowsInserted = 0;
  if (extraLines.size) {
    const moved = insertSheetRows(patched, { lines: extraLines, target: target.sheet.name, writeCell: (reference, style, value) => cellXml(reference, style, value, styles) });
    xml = moved.xml;
    mapRow = moved.mapRow;
    stats.written += moved.written;
    for (const lines of extraLines.values()) rowsInserted += lines.length;
    for (const row of extraLines.keys()) stats.rows.add(row);
    moveWorkbookParts(archive, { target: target.sheet.name, mapRow, sheetPath: sheetXmlPath(archive, target.sheet.index) });
  }
  const movedReference = reference => reference.replace(/\d+$/, row => mapRow(Number(row)));
  const details = { cellsWritten: stats.written, cellsOverwritten: stats.overwritten, cellsSkippedAlreadyFilled: stats.skippedFilled, cellsSkippedFormula: stats.skippedFormula,
    cellsAlreadySameValue: alreadySame, cellsAlreadyDifferentValue: alreadyDifferent, rowsSkippedConflict: conflictRows.size, cellsSkippedInConflictRows: stats.skippedRowHeld, conflictRowExamples: [...conflictRows].sort((a, b) => a - b).slice(0, 20).map(mapRow), skippedExamples: stats.examples.map(movedReference), rowsInserted, rowsWithInsertedRows: extraLines.size, insertedBelowRows: [...extraLines.keys()].sort((a, b) => a - b).slice(0, 20).map(mapRow), rowsHeldSeveralResults: rowsHeldSeveral, sourceRowsOutOfRange: outOfRange };
  // A copy identical to the upload only looks like a result, so no file is made.
  if (!stats.written) {
    return { noFile: true, rowCount: 0, rowsFilled: 0, ...details,
      note: `KHÔNG tạo tệp vì không có ô nào được điền: ${stats.skippedFilled} ô đã có dữ liệu (${alreadySame} ô giống hệt giá trị định điền, ${alreadyDifferent} ô khác) và ${stats.skippedFormula} ô công thức. Câu đầu tiên của câu trả lời phải nói rõ tệp không thay đổi và lý do; không được nói đã hoàn thành việc điền.` };
  }
  setEntry(sheetEntry, xml);
  styles.commit();
  requestRecalculation(archive);
  const bytes = writeZip(archive);
  const name = fileName(requested || `${String(store.name).replace(/\.[^.]+$/, '')} - da dien`, 'xlsx');
  const skipped = stats.skippedFilled + stats.skippedFormula;
  return { ...save(session, bytes, name, 'xlsx', { rowCount: stats.rows.size, sheets: [{ name: target.sheet.name, rowCount: lastRow - firstRow + 1 }] }),
    rowsFilled: stats.rows.size + rowsInserted, ...details,
    note: `Tệp đã được tạo, không cần tạo thêm tệp khác. Đã ghi ${stats.written} ô trên ${stats.rows.size + rowsInserted} dòng.${rowsInserted ? ` Đã chèn ${rowsInserted} dòng phụ dưới ${extraLines.size} dòng, nên các số dòng sau đó trong tệp kết quả đã đổi; các số dòng trong kết quả này là số dòng của tệp kết quả: phải nói rõ điều này với người dùng.` : ''}${rowsHeldSeveral ? ` Có ${rowsHeldSeveral} dòng khớp nhiều kết quả nhưng đã có dữ liệu nên giữ nguyên, không chèn thêm.` : ''}${skipped ? ` Có ${skipped} ô KHÔNG được ghi vì đã có dữ liệu hoặc công thức: phải nói rõ điều này với người dùng, không được nói đã điền toàn bộ, và không tự đặt overwrite=true.` : ''}${conflictRows.size ? ` Có ${conflictRows.size} dòng đang chứa giá trị khác nên được giữ nguyên cả dòng: phải nêu số dòng này và ví dụ để người dùng xem lại.` : ''}${stats.overwritten ? ` Đã ghi đè ${stats.overwritten} ô có dữ liệu cũ: phải nói rõ với người dùng.` : ''}` };
}

module.exports = { createOutputFile, fillWorkbook, dateSerial, patchSheet, StyleBook };
