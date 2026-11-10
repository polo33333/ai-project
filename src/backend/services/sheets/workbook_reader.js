'use strict';
// Turns an XLSX or CSV file into typed rows plus a best-guess table layout.
// Everything here is structural: no sheet, column or business name is ever special.
const XLSX = require('xlsx');
const { parse: parseCsv } = require('csv-parse/sync');

const LAYOUT_SCAN_ROWS = 30;
const MAX_COLUMNS = 1000;
const MAX_CELL_CHARS = 32000;

const fail = (code, message) => Object.assign(new Error(message), { code });

function slug(text) {
  return String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).replace(/_+$/g, '');
}
const RESERVED = new Set(['abort', 'action', 'add', 'after', 'all', 'alter', 'always', 'analyze', 'and', 'as', 'asc', 'attach', 'autoincrement', 'before', 'begin', 'between', 'by', 'cascade', 'case', 'cast', 'check', 'collate', 'column', 'commit', 'conflict', 'constraint', 'create', 'cross', 'current', 'current_date', 'current_time', 'current_timestamp', 'database', 'default', 'deferrable', 'deferred', 'delete', 'desc', 'detach', 'distinct', 'do', 'drop', 'each', 'else', 'end', 'escape', 'except', 'exclude', 'exclusive', 'exists', 'explain', 'fail', 'filter', 'first', 'following', 'for', 'foreign', 'from', 'full', 'generated', 'glob', 'group', 'groups', 'having', 'if', 'ignore', 'immediate', 'in', 'index', 'indexed', 'initially', 'inner', 'insert', 'instead', 'intersect', 'into', 'is', 'isnull', 'join', 'key', 'last', 'left', 'like', 'limit', 'match', 'materialized', 'natural', 'no', 'not', 'nothing', 'notnull', 'null', 'nulls', 'of', 'offset', 'on', 'or', 'order', 'others', 'outer', 'over', 'partition', 'plan', 'pragma', 'preceding', 'primary', 'query', 'raise', 'range', 'recursive', 'references', 'regexp', 'reindex', 'release', 'rename', 'replace', 'restrict', 'returning', 'right', 'rollback', 'row', 'rows', 'savepoint', 'select', 'set', 'table', 'temp', 'temporary', 'then', 'ties', 'to', 'transaction', 'trigger', 'unbounded', 'union', 'unique', 'update', 'using', 'vacuum', 'values', 'view', 'virtual', 'when', 'where', 'window', 'with', 'without']);
// A safe identifier the model can use without quoting; the original label stays alongside it.
function identifier(text, fallback, taken) {
  let base = slug(text) || fallback;
  if (/^[0-9]/.test(base)) base = `c_${base}`;
  if (RESERVED.has(base) || base.startsWith('_') || base.startsWith('sqlite_')) base = `${base.replace(/^_+/, '')}_`;
  let name = base;
  for (let suffix = 2; taken.has(name); suffix++) name = `${base}_${suffix}`;
  taken.add(name);
  return name;
}

function isoDate(serial, date1904) {
  const parts = XLSX.SSF.parse_date_code(serial, { date1904 });
  if (!parts) return serial;
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const day = `${pad(parts.y, 4)}-${pad(parts.m)}-${pad(parts.d)}`;
  return parts.H || parts.M || parts.S ? `${day}T${pad(parts.H)}:${pad(parts.M)}:${pad(Math.floor(parts.S))}` : day;
}
function cellValue(cell, date1904, stats) {
  if (cell.t === 'e') { stats.errorCells++; return null; }
  if (cell.v === undefined || cell.v === null || cell.t === 'z') {
    if (cell.f) stats.formulasWithoutValue++;
    return null;
  }
  if (cell.t === 'b') return cell.v ? 1 : 0;
  if (cell.t === 'n') return cell.z && XLSX.SSF.is_date(cell.z) ? isoDate(cell.v, date1904) : cell.v;
  if (cell.t === 'd') return cell.v instanceof Date ? cell.v.toISOString().slice(0, 10) : String(cell.v);
  const text = String(cell.v);
  if (!text.trim()) return null;
  return text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) : text;
}
const limitsExceeded = limits => fail('SHEET_TOO_LARGE',
  `Tệp vượt giới hạn xử lý (tối đa ${limits.maxRows.toLocaleString('vi-VN')} dòng và ${limits.maxCells.toLocaleString('vi-VN')} ô).`);

function readWorksheet(worksheet, date1904, budget, limits) {
  const stats = { errorCells: 0, formulasWithoutValue: 0 };
  const byRow = new Map();
  let maxColumn = -1;
  // Walks the stored cells, never the declared range: a crafted range can claim billions of empty cells.
  for (const key of Object.keys(worksheet)) {
    if (key[0] === '!') continue;
    const { r, c } = XLSX.utils.decode_cell(key);
    if (c >= MAX_COLUMNS) { stats.columnsCut = true; continue; }
    const value = cellValue(worksheet[key], date1904, stats);
    if (value === null) continue;
    if (++budget.cells > limits.maxCells) throw limitsExceeded(limits);
    let row = byRow.get(r);
    if (!row) { row = []; byRow.set(r, row); }
    row[c] = value;
    if (c > maxColumn) maxColumn = c;
  }
  const rows = [...byRow.entries()].sort((a, b) => a[0] - b[0]).map(([index, cells]) => ({ index, cells }));
  budget.rows += rows.length;
  if (budget.rows > limits.maxRows) throw limitsExceeded(limits);
  const hiddenRows = (worksheet['!rows'] || []).reduce((count, row) => count + (row?.hidden ? 1 : 0), 0);
  const hiddenColumns = (worksheet['!cols'] || []).flatMap((column, index) => column?.hidden ? [index] : []);
  return { rows, columnCount: maxColumn + 1, merges: worksheet['!merges'] || [], hiddenRows, hiddenColumns,
    hasFilter: Boolean(worksheet['!autofilter']), ...stats };
}

// A cell inside a merged area shows the value of the area's first cell.
function mergeLookup(merges, rowsByIndex) {
  const filled = new Map();
  for (const { s, e } of merges) {
    const value = rowsByIndex.get(s.r)?.cells[s.c];
    if (value === undefined || e.r - s.r > LAYOUT_SCAN_ROWS || e.c - s.c >= MAX_COLUMNS) continue;
    for (let r = s.r; r <= e.r; r++) for (let c = s.c; c <= e.c; c++) filled.set(`${r}:${c}`, value);
  }
  return filled;
}

function detectLayout(sheet, overrides = {}) {
  const { rows, columnCount, merges } = sheet;
  if (!rows.length) return { headerRows: [], firstRow: null, lastRow: null, columns: [] };
  const rowsByIndex = new Map(rows.map(row => [row.index, row]));
  const filledMerge = mergeLookup(merges, rowsByIndex);
  const shape = row => {
    const values = row.cells.filter(value => value !== undefined);
    const texts = values.filter(value => typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}/.test(value));
    return { filled: values.length, textRatio: values.length ? texts.length / values.length : 0,
      distinctRatio: values.length ? new Set(values.map(String)).size / values.length : 0 };
  };
  const hasWideMerge = index => merges.some(({ s, e }) => s.r <= index && e.r >= index && e.c > s.c);
  const scan = rows.slice(0, LAYOUT_SCAN_ROWS);
  const widest = Math.max(...scan.map(row => shape(row).filled));
  const looksLikeHeader = row => {
    const { filled, textRatio, distinctRatio } = shape(row);
    return filled >= Math.max(Math.min(2, widest), widest * 0.5) && textRatio >= 0.7 && distinctRatio >= 0.5;
  };

  let headerRow = null;
  if (overrides.headerRow !== undefined) headerRow = overrides.headerRow;
  else for (let position = 0; position < scan.length; position++) {
    const row = scan[position];
    if (!looksLikeHeader(row)) continue;
    const next = scan[position + 1];
    // A merged banner row directly above another header-like row is a group level, not the header.
    if (hasWideMerge(row.index) && next && next.index === row.index + 1 && shape(next).filled >= shape(row).filled && shape(next).textRatio >= 0.7) continue;
    headerRow = row.index;
    break;
  }
  // A one-row sheet with only text has no data under its "header", so it stays data.
  if (overrides.headerRow === undefined && headerRow !== null && !rows.some(row => row.index > headerRow)) headerRow = null;

  const headerRows = [];
  if (headerRow !== null && headerRow !== undefined) {
    headerRows.unshift(headerRow);
    const above = overrides.groupRows ?? 2;
    for (let candidate = headerRow - 1; candidate >= 0 && headerRows.length <= above; candidate--) {
      const row = rowsByIndex.get(candidate);
      if (!row) break;
      const { filled } = shape(row);
      if (!hasWideMerge(candidate) && filled < 2) break;
      headerRows.unshift(candidate);
    }
  }
  const lastRow = overrides.lastRow ?? rows.at(-1).index;
  const firstRow = overrides.firstRow ?? (headerRow === null ? rows[0].index : rows.find(row => row.index > headerRow)?.index ?? null);

  const hasData = overrides.hasData || new Array(columnCount).fill(false);
  if (firstRow !== null && !overrides.hasData) for (const row of rows) {
    if (row.index < firstRow || row.index > lastRow) continue;
    row.cells.forEach((value, column) => { if (value !== undefined) hasData[column] = true; });
  }
  const levelText = (rowIndex, column) => {
    const value = rowsByIndex.get(rowIndex)?.cells[column] ?? filledMerge.get(`${rowIndex}:${column}`);
    return value === undefined ? '' : String(value).replace(/\s+/g, ' ').trim();
  };
  // Levels above the header without merges read left to right: a group runs until the next group starts.
  const levels = headerRows.map((rowIndex, level) => {
    let current = '';
    return Array.from({ length: columnCount }, (_, column) => {
      const text = levelText(rowIndex, column);
      if (level === headerRows.length - 1) return text;
      if (text) current = text;
      return current;
    });
  });
  // A banner spanning every column says nothing about any single column.
  const useful = levels.filter((level, index) => index === levels.length - 1 || new Set(level.filter(Boolean)).size > 1);
  const columns = [], taken = new Set(['_row']);
  const header = useful.at(-1) || [];
  const duplicated = new Set(header.filter((text, index) => text && header.indexOf(text) !== index));
  for (let column = 0; column < columnCount; column++) {
    const parts = [];
    for (const level of useful) if (level[column] && !parts.includes(level[column])) parts.push(level[column]);
    if (!parts.length && !hasData[column]) continue;
    const letter = XLSX.utils.encode_col(column);
    const label = parts.join(' / ') || `Cột ${letter}`;
    const own = parts.at(-1) || '';
    const preferred = duplicated.has(own) && parts.length > 1 ? parts.join(' ') : own;
    columns.push({ index: column, letter, name: identifier(preferred, `cot_${letter.toLowerCase()}`, taken), label });
  }
  return { headerRows, firstRow, lastRow, columns };
}

function decodeCsv(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes); }
  catch { return new TextDecoder('windows-1258').decode(bytes); }
}
function csvDelimiter(text) {
  const firstLine = text.slice(0, 20000).split(/\r?\n/).find(line => line.trim()) || '';
  let best = ',', bestCount = -1;
  for (const candidate of [',', ';', '\t', '|']) {
    const count = firstLine.split(candidate).length - 1;
    if (count > bestCount) { best = candidate; bestCount = count; }
  }
  return best;
}
// Only values that survive a round trip become numbers, so codes such as 00123 stay text.
const csvValue = text => {
  if (!text.trim()) return null;
  const clipped = text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) : text;
  if (/^-?\d+(\.\d+)?$/.test(clipped) && String(Number(clipped)) === clipped) return Number(clipped);
  return clipped;
};
function readCsv(bytes, name, limits) {
  const text = decodeCsv(bytes);
  const records = parseCsv(text, { delimiter: csvDelimiter(text), relax_column_count: true, relax_quotes: true, skip_empty_lines: false, bom: true });
  const budget = { cells: 0 };
  const rows = [];
  let maxColumn = -1, columnsCut = false;
  records.forEach((record, index) => {
    const cells = [];
    record.forEach((field, column) => {
      if (column >= MAX_COLUMNS) { columnsCut = true; return; }
      const value = csvValue(field);
      if (value === null) return;
      if (++budget.cells > limits.maxCells) throw limitsExceeded(limits);
      cells[column] = value;
      if (column > maxColumn) maxColumn = column;
    });
    if (cells.length) rows.push({ index, cells });
  });
  if (rows.length > limits.maxRows) throw limitsExceeded(limits);
  return [{ name, hidden: false, rows, columnCount: maxColumn + 1, merges: [], hiddenRows: 0, hiddenColumns: [], hasFilter: false, errorCells: 0, formulasWithoutValue: 0, ...(columnsCut ? { columnsCut } : {}) }];
}
function readXlsx(bytes, limits) {
  const book = XLSX.read(bytes, { type: 'buffer', cellNF: true, cellStyles: true, cellFormula: true, cellDates: false, cellHTML: false });
  const date1904 = Boolean(book.Workbook?.WBProps?.date1904);
  const budget = { cells: 0, rows: 0 };
  return book.SheetNames.map((name, index) => ({ name, hidden: Boolean(book.Workbook?.Sheets?.[index]?.Hidden),
    ...readWorksheet(book.Sheets[name], date1904, budget, limits) }));
}
function readWorkbook(bytes, kind, name, limits) {
  const sheets = kind === 'CSV' ? readCsv(bytes, String(name || 'du_lieu').replace(/\.[^.]+$/, ''), limits) : readXlsx(bytes, limits);
  return sheets.map(sheet => ({ ...sheet, layout: detectLayout(sheet) }));
}

module.exports = { readWorkbook, detectLayout, identifier, slug, MAX_COLUMNS };
