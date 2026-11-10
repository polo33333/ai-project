'use strict';
// Runs inside the isolated child process. Attaches the workbook stores read-only, exposes each sheet as
// a temporary view with readable column names, and answers the tool requests over them.
const { DatabaseSync, constants: C } = require('node:sqlite');
const { detectLayout, identifier } = require('./workbook_reader');
const { register, takeCellsWithSeveralMatches, ALLOWED_FUNCTIONS, normText, stripZeros } = require('./sheet_functions');
const { readMeta } = require('./sheet_store');
const { createOutputFile, fillWorkbook } = require('./sheet_output');

const MAX_SAVED_TABLES = 30;
const CELL_CHARS = 200;
const RESULT_CHARS = 12000;
const fail = (code, message, extra) => Object.assign(new Error(message), { code, ...extra });
const NAME = /^[a-z][a-z0-9_]{0,50}$/;
const MAX_FUNCTION_PAIRS = 1000000;
const USE_MATCH_TOOLS = 'SHEET_USE_MATCH_TOOLS';
const MAX_CHECKED_JOIN_PAIRS = 20000000;
const MIN_SHARED_KEYS = 3, MIN_KEY_OVERLAP = 0.6, MIN_CONTINUATION_ROWS = 3;
const COSTLY_JOIN = /\bON\b(?:(?!\b(?:WHERE|GROUP|ORDER|LIMIT|UNION|SELECT)\b)[\s\S])*?\b(?:strip_zeros|norm_text|digits_only|regexp_\w+|to_number|to_date|text_shape)\s*\(/i;

function attachUri(path) {
  const forward = path.split('\\').join('/');
  return `file:${forward.split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:')}?mode=ro`;
}
// Removes strings and comments so that a semicolon or a keyword inside them is not misread.
function stripLiterals(sql) {
  return sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
}
function singleSelect(sql) {
  const text = String(sql ?? '').trim().replace(/;\s*$/, '').trim();
  if (!text) throw fail('SHEET_QUERY_REJECTED', 'Câu truy vấn trống.');
  const body = stripLiterals(text).trim();
  if (!/^(select|with|values)\b/i.test(body)) throw fail('SHEET_QUERY_REJECTED', 'Chỉ được dùng câu lệnh SELECT hoặc WITH.');
  if (body.includes(';')) throw fail('SHEET_QUERY_REJECTED', 'Mỗi lần chỉ chạy một câu lệnh.');
  return text;
}
function safeExpression(expression) {
  const text = String(expression ?? '').trim();
  if (!text || stripLiterals(text).includes(';')) throw fail('SHEET_QUERY_REJECTED', 'Biểu thức khóa không hợp lệ.');
  return text;
}
function clip(value, chars = CELL_CHARS) {
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (value instanceof Uint8Array) return '[dữ liệu nhị phân]';
  if (typeof value === 'string' && value.length > chars) return `${value.slice(0, chars)}…`;
  return value;
}
function friendly(error) {
  if (error.code?.startsWith?.('SHEET_')) return error;
  const message = String(error.message || error);
  if (/database or disk is full/i.test(message)) return fail('SHEET_TEMP_FULL', 'Kết quả trung gian vượt giới hạn dung lượng. Hãy thu hẹp truy vấn hoặc kiểm tra điều kiện nối.');
  if (/not authorized|authorization denied|prohibited/i.test(message)) return fail('SHEET_QUERY_REJECTED', 'Câu lệnh hoặc hàm này không được phép. Chỉ được đọc dữ liệu bằng SELECT với các hàm thông dụng.');
  return fail('SHEET_QUERY_ERROR', message.slice(0, 500));
}

class SheetSession {
  constructor({ stores, limits = {}, outputDirectory = null }) {
    this.outputDirectory = outputDirectory;
    this.limits = { tempMb: 1024, ...limits };
    this.tables = new Map();
    this.saved = new Set();
    this.stores = [];
    this.trusted = true;
    const db = new DatabaseSync(':memory:', { allowExtension: false });
    this.db = db;
    db.exec('PRAGMA temp_store = FILE');
    db.exec('PRAGMA cache_size = -32000');
    db.exec(`PRAGMA temp.max_page_count = ${Math.floor(this.limits.tempMb * 1048576 / 4096)}`);
    register(db);
    const multiple = stores.length > 1;
    stores.forEach((store, position) => {
      const schema = `s${position}`;
      db.exec(`ATTACH '${attachUri(store.path).replace(/'/g, "''")}' AS ${schema}`);
      const meta = readMeta(db, schema);
      this.stores.push({ schema, name: store.name || meta.name, file: store.file || null, meta });
      const taken = new Set();
      for (const sheet of meta.sheets) {
        const tableName = multiple ? identifier(`f${position + 1}_${sheet.tableName}`, `f${position + 1}_sheet`, taken) : sheet.tableName;
        this.defineView(tableName, { schema, fileName: store.name || meta.name, sheet, layout: sheet.layout });
      }
    });
    Object.assign(db.limits, { length: 64 * 1048576, sqlLength: 200000, compoundSelect: 50, exprDepth: 200, functionArg: 100, likePatternLength: 5000, attach: 0 });
    db.enableDefensive(true);
    db.setAuthorizer(this.authorize.bind(this));
    this.trusted = false;
  }
  // Allow list: reading, the functions above, and temporary tables. Everything else is refused.
  authorize(action, first, second, third) {
    if (this.trusted) return C.SQLITE_OK;
    switch (action) {
      case C.SQLITE_SELECT: case C.SQLITE_READ: case C.SQLITE_RECURSIVE: return C.SQLITE_OK;
      case C.SQLITE_FUNCTION: return ALLOWED_FUNCTIONS.has(String(second).toLowerCase()) ? C.SQLITE_OK : C.SQLITE_DENY;
      case C.SQLITE_CREATE_TEMP_TABLE: case C.SQLITE_CREATE_TEMP_INDEX: case C.SQLITE_DROP_TEMP_TABLE: case C.SQLITE_DROP_TEMP_INDEX: return C.SQLITE_OK;
      case C.SQLITE_REINDEX: return third === 'temp' ? C.SQLITE_OK : C.SQLITE_DENY;
      case C.SQLITE_INSERT: case C.SQLITE_UPDATE: case C.SQLITE_DELETE: return third === 'temp' || /^sqlite_temp_/.test(String(first)) ? C.SQLITE_OK : C.SQLITE_DENY;
      case C.SQLITE_TRANSACTION: case C.SQLITE_SAVEPOINT: return C.SQLITE_OK;
      default: return C.SQLITE_DENY;
    }
  }
  withTrust(operation) {
    this.trusted = true;
    try { return operation(); } finally { this.trusted = false; }
  }
  defineView(tableName, { schema, fileName, sheet, layout }) {
    const columns = layout.columns.map(column => `c${column.index} AS ${column.name}`);
    const range = layout.firstRow === null ? 'WHERE 0' : `WHERE _row >= ${Number(layout.firstRow)} AND _row <= ${Number(layout.lastRow)}`;
    this.db.exec(`DROP VIEW IF EXISTS temp.${tableName}`);
    this.db.exec(`CREATE TEMP VIEW ${tableName} AS SELECT _row${columns.map(column => `, ${column}`).join('')} FROM ${schema}.${sheet.rawTable} ${range}`);
    this.tables.set(tableName, { kind: 'sheet', schema, fileName, sheet, layout });
  }
  table(name) {
    const entry = this.tables.get(String(name));
    if (!entry) throw fail('SHEET_UNKNOWN_TABLE', `Không có bảng "${name}". Các bảng hiện có: ${[...this.tables.keys()].join(', ')}.`);
    return entry;
  }
  columnsOf(name) {
    return this.db.prepare(`SELECT * FROM "${name}" LIMIT 0`).columns().map(column => column.name);
  }
  rows(statement, parameters = []) {
    statement.setReadBigInts(true);
    return statement.all(...parameters).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, clip(value, Number.MAX_SAFE_INTEGER)])));
  }
  count(name) {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM "${name}"`).get().n);
  }
  columnStats(name, columns) {
    if (!columns.length) return [];
    const parts = columns.flatMap((column, index) => [
      `count("${column}") AS f${index}`,
      `sum(typeof("${column}") IN ('integer','real')) AS n${index}`,
      `sum(typeof("${column}") = 'text' AND "${column}" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*') AS d${index}`]);
    const stats = this.db.prepare(`SELECT ${parts.join(', ')} FROM "${name}"`).get();
    return columns.map((_, index) => {
      const filled = Number(stats[`f${index}`] || 0), numbers = Number(stats[`n${index}`] || 0), dates = Number(stats[`d${index}`] || 0);
      const type = !filled ? 'trống' : numbers === filled ? 'số' : dates === filled ? 'ngày' : numbers + dates === 0 ? 'chữ' : 'lẫn nhiều kiểu';
      return { filled, type };
    });
  }
  describeTable(name, sampleRows = 5) {
    const entry = this.table(name);
    const names = this.columnsOf(name).filter(column => column !== '_row');
    const rowCount = this.count(name);
    const stats = this.columnStats(name, names);
    const labelOf = new Map((entry.layout?.columns || []).map(column => [column.name, column.label]));
    const columns = names.map((column, index) => ({ name: column, ...(labelOf.get(column) && labelOf.get(column) !== column ? { label: labelOf.get(column) } : {}),
      type: stats[index].type, filled: stats[index].filled }));
    const sample = sampleRows ? this.rows(this.db.prepare(`SELECT * FROM "${name}" LIMIT ${Number(sampleRows)}`)).map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null).map(([key, value]) => [key, clip(value, 80)]))) : [];
    const sheet = entry.sheet;
    const continuationRows = sheet ? this.countContinuationRows(entry) : 0;
    const notes = sheet ? [
      sheet.hidden && 'sheet đang ẩn',
      sheet.hiddenRows && `${sheet.hiddenRows} dòng đang ẩn (vẫn được tính)`,
      sheet.hiddenColumns?.length && `${sheet.hiddenColumns.length} cột đang ẩn (vẫn được tính)`,
      sheet.hasFilter && 'có bộ lọc đang bật trong Excel (mọi dòng vẫn được tính)',
      sheet.errorCells && `${sheet.errorCells} ô lỗi công thức (coi như trống)`,
      sheet.formulasWithoutValue && `${sheet.formulasWithoutValue} ô công thức chưa có giá trị tính sẵn (coi như trống)`,
      sheet.columnsCut && 'có cột vượt giới hạn đã bị bỏ'
    ].filter(Boolean) : [];
    return { table: name, ...(sheet ? { file: entry.fileName, sheet: sheet.name, headerRows: entry.layout.headerRows, firstDataRow: entry.layout.firstRow, lastDataRow: entry.layout.lastRow } : { savedTable: true }),
      rowCount, columns, sample, ...(continuationRows ? { continuationRows } : {}), ...(notes.length ? { notes } : {}) };
  }
  // Rows with the leading columns empty and data further right: the sheet keeps extra results on sub-rows.
  countContinuationRows(entry) {
    const columns = (entry.layout?.columns || []).map(column => column.index).sort((a, b) => a - b);
    if (columns.length < 4) return 0;
    const leading = Math.max(2, Math.floor(columns.length * 0.4));
    const empty = columns.slice(0, leading).map(index => `c${index} IS NULL`).join(' AND ');
    const filled = columns.slice(leading).map(index => `c${index} IS NOT NULL`).join(' OR ');
    const n = Number(this.db.prepare(`SELECT count(*) AS n FROM ${entry.schema}.${entry.sheet.rawTable} WHERE _row BETWEEN ? AND ? AND ${empty} AND (${filled})`).get(entry.layout.firstRow, entry.layout.lastRow).n);
    return n >= MIN_CONTINUATION_ROWS ? n : 0;
  }
  describe({ sampleRows = 5 } = {}) {
    return { tables: [...this.tables.keys()].map(name => this.describeTable(name, sampleRows)) };
  }
  inspectRange({ table, startRow = 1, rowCount = 30 }) {
    const entry = this.table(table);
    if (!entry.sheet) throw fail('SHEET_BAD_ARGUMENT', 'Chỉ xem được dòng gốc của sheet, không phải bảng làm việc.');
    const count = Math.min(50, Math.max(1, Number(rowCount) || 30)), start = Math.max(1, Number(startRow) || 1);
    const raw = this.rows(this.db.prepare(`SELECT * FROM ${entry.schema}.${entry.sheet.rawTable} WHERE _row >= ? ORDER BY _row LIMIT ?`), [start, count]);
    const letter = index => { let out = '', value = index + 1; while (value > 0) { const rest = (value - 1) % 26; out = String.fromCharCode(65 + rest) + out; value = Math.floor((value - 1) / 26); } return out; };
    const rows = raw.map(({ _row, ...cells }) => ({ row: _row, cells: Object.fromEntries(Object.entries(cells).filter(([, value]) => value !== null).map(([key, value]) => [letter(Number(key.slice(1))), clip(value, 120)])) }));
    const end = rows.at(-1)?.row ?? start;
    const merges = (entry.sheet.merges || []).filter(merge => merge.toRow >= start && merge.fromRow <= end)
      .slice(0, 30).map(merge => `${letter(merge.fromColumn)}${merge.fromRow}:${letter(merge.toColumn)}${merge.toRow}`);
    return { table, sheet: entry.sheet.name, rows, merges, totalRowsInSheet: entry.sheet.rowCount };
  }
  defineTable({ table, headerRow = null, groupRows = 0, firstRow, lastRow, name }) {
    const entry = this.table(table);
    if (!entry.sheet) throw fail('SHEET_BAD_ARGUMENT', 'Chỉ định nghĩa lại được bảng theo sheet.');
    const target = name === undefined || name === null ? table : String(name);
    if (!NAME.test(target)) throw fail('SHEET_BAD_ARGUMENT', 'Tên bảng chỉ gồm chữ thường không dấu, số và dấu gạch dưới.');
    if (target !== table && this.tables.has(target)) throw fail('SHEET_BAD_ARGUMENT', `Tên bảng "${target}" đã tồn tại.`);
    const raw = `${entry.schema}.${entry.sheet.rawTable}`;
    const header = headerRow === null || headerRow === undefined ? null : Number(headerRow);
    const lookup = this.db.prepare(`SELECT min(_row) AS first, max(_row) AS last FROM ${raw} WHERE _row > ?`).get(header ?? 0);
    const first = Number(firstRow ?? lookup.first), last = Number(lastRow ?? lookup.last);
    if (!Number.isInteger(first) || !Number.isInteger(last) || first > last) throw fail('SHEET_BAD_ARGUMENT', 'Không có dòng dữ liệu trong vùng đã chọn.');
    const columnCount = entry.sheet.columnCount;
    const presence = this.db.prepare(`SELECT ${Array.from({ length: columnCount }, (_, column) => `count(c${column}) AS c${column}`).join(', ')} FROM ${raw} WHERE _row BETWEEN ? AND ?`).get(first, last);
    const hasData = Array.from({ length: columnCount }, (_, column) => Number(presence[`c${column}`]) > 0);
    const levels = Math.max(0, Math.min(5, Number(groupRows) || 0));
    const area = header === null ? [] : this.db.prepare(`SELECT * FROM ${raw} WHERE _row BETWEEN ? AND ? ORDER BY _row`).all(header - levels, header);
    const rows = area.map(row => { const cells = []; for (let column = 0; column < columnCount; column++) if (row[`c${column}`] !== null) cells[column] = row[`c${column}`]; return { index: row._row - 1, cells }; });
    const merges = (entry.sheet.merges || []).map(merge => ({ s: { r: merge.fromRow - 1, c: merge.fromColumn }, e: { r: merge.toRow - 1, c: merge.toColumn } }));
    const layout = detectLayout({ rows: rows.length ? rows : [{ index: first - 1, cells: [] }], columnCount, merges }, { headerRow: header === null ? null : header - 1, groupRows: levels, firstRow: first - 1, lastRow: last - 1, hasData });
    const stored = { ...layout, headerRows: layout.headerRows.map(row => row + 1), firstRow: first, lastRow: last };
    this.withTrust(() => this.defineView(target, { schema: entry.schema, fileName: entry.fileName, sheet: entry.sheet, layout: stored }));
    return this.describeTable(target);
  }
  profileColumn({ table, column }) {
    this.table(table);
    const columns = this.columnsOf(table);
    if (!columns.includes(column)) throw fail('SHEET_UNKNOWN_COLUMN', `Bảng "${table}" không có cột "${column}". Các cột: ${columns.join(', ')}.`);
    const quoted = `"${column}"`, source = `"${table}"`;
    const base = this.db.prepare(`SELECT count(*) AS total, count(${quoted}) AS filled, count(DISTINCT ${quoted}) AS distinct_values,
      min(CASE WHEN typeof(${quoted}) IN ('integer','real') THEN ${quoted} END) AS min_number, max(CASE WHEN typeof(${quoted}) IN ('integer','real') THEN ${quoted} END) AS max_number,
      sum(CASE WHEN typeof(${quoted}) IN ('integer','real') THEN ${quoted} END) AS sum_number,
      min(length(${quoted})) AS min_length, max(length(${quoted})) AS max_length FROM ${source}`).get();
    const top = this.rows(this.db.prepare(`SELECT ${quoted} AS value, count(*) AS rows FROM ${source} WHERE ${quoted} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10`));
    const shapes = this.rows(this.db.prepare(`SELECT text_shape(${quoted}) AS shape, count(*) AS rows, min(${quoted}) AS example FROM ${source} WHERE ${quoted} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 8`));
    const types = this.rows(this.db.prepare(`SELECT typeof(${quoted}) AS type, count(*) AS rows FROM ${source} GROUP BY 1 ORDER BY 2 DESC`));
    return { table, column, total: Number(base.total), filled: Number(base.filled), blank: Number(base.total) - Number(base.filled), distinctValues: Number(base.distinct_values),
      ...(base.min_number !== null ? { minNumber: base.min_number, maxNumber: base.max_number, sumNumber: base.sum_number } : {}),
      minLength: base.min_length, maxLength: base.max_length, types,
      topValues: top.map(row => ({ value: clip(row.value, 80), rows: row.rows })),
      shapes: shapes.map(row => ({ shape: row.shape, rows: row.rows, example: clip(row.example, 80) })) };
  }
  // Rows read from the system's own data become a working table beside the sheets. It lives only
  // in this session: it is not logged for replay, so system data is never stored with the upload.
  importTable({ name, columns, rows }) {
    const target = String(name || '');
    if (!NAME.test(target)) throw fail('SHEET_BAD_ARGUMENT', 'Tên bảng làm việc chỉ gồm chữ thường không dấu, số và dấu gạch dưới, bắt đầu bằng chữ.');
    if (this.tables.get(target)?.kind === 'sheet') throw fail('SHEET_BAD_ARGUMENT', `"${target}" là bảng gốc, hãy chọn tên khác.`);
    if (!this.saved.has(target) && this.saved.size >= MAX_SAVED_TABLES) throw fail('SHEET_BAD_ARGUMENT', `Tối đa ${MAX_SAVED_TABLES} bảng làm việc.`);
    if (!Array.isArray(columns) || !columns.length || columns.length > 200 || !Array.isArray(rows) || rows.length > 5000) throw fail('SHEET_BAD_ARGUMENT', 'Dữ liệu nạp vào không hợp lệ hoặc quá lớn.');
    const taken = new Set();
    const names = columns.map((column, index) => require('./workbook_reader').identifier(String(column), `cot_${index + 1}`, taken));
    try {
      this.db.exec(`DROP TABLE IF EXISTS temp."${target}"`);
      this.db.exec(`CREATE TEMP TABLE "${target}" (${names.map(column => `"${column}"`).join(', ')})`);
      const insert = this.db.prepare(`INSERT INTO temp."${target}" VALUES (${names.map(() => '?').join(', ')})`);
      this.db.exec('BEGIN');
      try {
        for (const row of rows) insert.run(...columns.map(column => {
          const value = row?.[column];
          return value === undefined || value === null ? null : typeof value === 'boolean' ? Number(value) : ['number', 'string'].includes(typeof value) ? value : String(value);
        }));
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      this.saved.add(target);
      this.tables.set(target, { kind: 'saved' });
      const preview = this.bound(this.rows(this.db.prepare(`SELECT * FROM temp."${target}" ORDER BY rowid LIMIT 5`)));
      return { savedAs: target, rowCount: rows.length, columns: names.map((column, index) => ({ name: column, source: String(columns[index]) })), rows: preview };
    } catch (error) { throw friendly(error); }
  }
  runQuery({ sql, saveAs, previewRows = 20 }) {
    const statement = singleSelect(sql);
    this.refuseCostlyJoin(statement);
    this.questionNarrowingJoin(statement);
    const preview = Math.min(100, Math.max(0, Number(previewRows) ?? 20));
    let target = '_last_result';
    if (saveAs !== undefined && saveAs !== null) {
      if (!NAME.test(String(saveAs))) throw fail('SHEET_BAD_ARGUMENT', 'Tên bảng làm việc chỉ gồm chữ thường không dấu, số và dấu gạch dưới, bắt đầu bằng chữ.');
      target = String(saveAs);
      if (this.tables.get(target)?.kind === 'sheet') throw fail('SHEET_BAD_ARGUMENT', `"${target}" là bảng gốc, hãy chọn tên khác.`);
      if (!this.saved.has(target) && this.saved.size >= MAX_SAVED_TABLES) throw fail('SHEET_BAD_ARGUMENT', `Tối đa ${MAX_SAVED_TABLES} bảng làm việc.`);
    }
    // Materialising once means the count, the preview and any later export all see the same rows.
    const scratch = `_scratch_${target}`;
    try {
      this.db.exec(`DROP TABLE IF EXISTS temp."${scratch}"`);
      takeCellsWithSeveralMatches();
      this.db.exec(`CREATE TEMP TABLE "${scratch}" AS ${statement}\n`);
      // The data shows the first match is not enough, so a table built on it would silently lose results.
      const severalMatches = takeCellsWithSeveralMatches();
      if (severalMatches && target !== '_last_result' && !this.replaying) {
        throw fail(USE_MATCH_TOOLS, `Có ${severalMatches} ô chứa nhiều mã khác nhau, còn regexp_extract chỉ lấy mã đầu tiên nên sẽ làm mất kết quả. Bảng chưa được lưu. Hãy dùng match_codes để lấy đủ mọi mã; nếu đang nối theo số và tên thì gọi match_key_name trước, rồi dùng bảng của nó làm bảng trái cho match_codes.`);
      }
      this.db.exec(`DROP TABLE IF EXISTS temp."${target}"`);
      this.withTrust(() => this.db.exec(`ALTER TABLE temp."${scratch}" RENAME TO "${target}"`));
      const columns = this.columnsOf(target);
      const rowCount = this.count(target);
      const rows = preview ? this.rows(this.db.prepare(`SELECT * FROM temp."${target}" ORDER BY rowid LIMIT ${preview}`)) : [];
      const bounded = this.bound(rows);
      const result = { rowCount, columns, rows: bounded, truncated: bounded.length < rowCount, ...(severalMatches ? { warning: `Có ${severalMatches} ô chứa nhiều mã, regexp_extract chỉ lấy mã đầu tiên: hãy dùng match_codes để lấy đủ.` } : {}) };
      if (target === '_last_result') this.db.exec('DROP TABLE temp."_last_result"');
      else {
        this.saved.add(target);
        this.tables.set(target, { kind: 'saved' });
        result.savedAs = target;
      }
      return result;
    } catch (error) {
      try { this.db.exec(`DROP TABLE IF EXISTS temp."${scratch}"`); } catch {}
      if (error.code === USE_MATCH_TOOLS) throw error;
      throw this.withHint(friendly(error), statement);
    }
  }
  // A join on two conditions can lose most of its rows because one side writes a name differently, and the
  // result still looks like a clean answer. When the data shows that narrowing, the model is told once, with
  // the counts. Running the same query again goes through, since some joins do need both conditions.
  questionNarrowingJoin(statement) {
    if (this.replaying || this.joinQuestioned) return;
    const name = '("?[\\w.]+"?)(?:\\s+(?:AS\\s+)?(\\w+))?';
    const found = statement.match(new RegExp(`\\bFROM\\s+${name}\\s+(?:(?:INNER|LEFT)(?:\\s+OUTER)?\\s+)?JOIN\\s+${name}\\s+ON\\s+([\\s\\S]+?)(?=\\s+(?:WHERE|GROUP|ORDER|LIMIT|UNION|JOIN|INNER|LEFT|CROSS)\\b|\\s*$)`, 'i'));
    if (!found) return;
    const conditions = found[5].split(/\s+AND\s+/i).map(item => item.trim());
    if (conditions.length !== 2 || conditions.some(item => !/=/.test(item) || /\bOR\b/i.test(item))) return;
    const [, leftTable, leftAlias, rightTable, rightAlias] = found;
    const from = `${leftTable}${leftAlias ? ` AS ${leftAlias}` : ''}`, other = `${rightTable}${rightAlias ? ` AS ${rightAlias}` : ''}`;
    const rowsMatching = condition => Number(this.db.prepare(`SELECT count(*) AS n FROM ${from} WHERE EXISTS (SELECT 1 FROM ${other} WHERE ${condition})`).get().n);
    let both, first, second;
    try {
      const pairs = Number(this.db.prepare(`SELECT count(*) AS n FROM ${leftTable}`).get().n) * Number(this.db.prepare(`SELECT count(*) AS n FROM ${rightTable}`).get().n);
      if (pairs > MAX_CHECKED_JOIN_PAIRS) return;
      both = rowsMatching(conditions.map(item => `(${item})`).join(' AND '));
      first = rowsMatching(conditions[0]);
      second = rowsMatching(conditions[1]);
    } catch { return; }
    if (Math.max(first, second) < both * 1.2 || Math.max(first, second) - both < 5) return;
    this.joinQuestioned = true;
    throw fail(USE_MATCH_TOOLS, `Chưa chạy. Riêng "${clip(conditions[0], 80)}" khớp ${first} dòng, riêng "${clip(conditions[1], 80)}" khớp ${second} dòng, nhưng cả hai chỉ khớp ${both} dòng. Nếu một trong hai là tên đơn vị thì tên có thể được ghi khác nhau giữa hai bảng: hãy dùng match_key_name với hai bảng gốc. Nếu đúng là phải khớp cả hai, hãy chạy lại nguyên câu lệnh này.`);
  }
  // A helper function in a join condition runs once per pair of rows. SQLite cannot use an index there and
  // Node keeps memory for every call until the statement ends, so a few million pairs crash the process.
  refuseCostlyJoin(sql) {
    const body = stripLiterals(sql);
    if (!COSTLY_JOIN.test(body)) return;
    const sizes = [...this.tables.keys()].filter(name => new RegExp(`\\b${name}\\b`).test(body)).map(name => this.count(name)).sort((a, b) => b - a);
    if (sizes.length >= 2 && sizes[0] * sizes[1] > MAX_FUNCTION_PAIRS) {
      throw fail('SHEET_QUERY_REJECTED', `Truy vấn này gọi hàm trong điều kiện nối trên ${sizes[0].toLocaleString('vi-VN')} × ${sizes[1].toLocaleString('vi-VN')} cặp dòng nên quá nặng. Hãy dùng run_query với saveAs để lưu cột đã chuẩn hóa hoặc đã trích của từng bảng, rồi nối trên các cột đó, không gọi hàm trong ON.`);
    }
  }
  withHint(error, sql) {
    if (error.code !== 'SHEET_QUERY_ERROR' || !/no such column|no such table/i.test(error.message)) return error;
    const mentioned = [...this.tables.keys()].filter(name => new RegExp(`\\b${name}\\b`).test(sql));
    const hint = (mentioned.length ? mentioned : [...this.tables.keys()]).slice(0, 6).map(name => `${name}(${this.columnsOf(name).slice(0, 60).join(', ')})`).join('; ');
    error.message = `${error.message}. Các bảng và cột: ${hint}`.slice(0, 2500);
    return error;
  }
  // Keeps tool results small enough for a model while the row count stays exact.
  bound(rows) {
    const out = [];
    let used = 0;
    for (const row of rows) {
      const clipped = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, clip(value)]));
      used += JSON.stringify(clipped).length;
      if (used > RESULT_CHARS && out.length) break;
      out.push(clipped);
    }
    return out;
  }
  checkJoin({ left, right }) {
    const side = (spec, label) => {
      this.table(spec?.table);
      const keys = Array.isArray(spec.key) ? spec.key : [spec.key];
      if (!keys.length || keys.length > 5) throw fail('SHEET_BAD_ARGUMENT', 'Khóa nối cần từ 1 đến 5 biểu thức.');
      const expressions = keys.map(safeExpression);
      const value = expressions.length === 1 ? `(${expressions[0]})` : `CASE WHEN ${expressions.map(item => `(${item}) IS NULL`).join(' OR ')} THEN NULL ELSE json_array(${expressions.map(item => `(${item})`).join(', ')}) END`;
      const scratch = `_join_${label}`;
      this.db.exec(`DROP TABLE IF EXISTS temp.${scratch}`);
      this.db.exec(`CREATE TEMP TABLE ${scratch} AS SELECT ${value} AS k FROM "${spec.table}"`);
      this.db.exec(`CREATE INDEX temp.${scratch}_k ON ${scratch}(k)`);
      return scratch;
    };
    try {
      const l = side(left, 'l'), r = side(right, 'r');
      const number = sql => Number(this.db.prepare(sql).get().n || 0);
      const stats = (self, other) => ({
        rows: number(`SELECT count(*) n FROM ${self}`),
        blankKeys: number(`SELECT count(*) n FROM ${self} WHERE k IS NULL OR k = ''`),
        distinctKeys: number(`SELECT count(DISTINCT k) n FROM ${self} WHERE k IS NOT NULL AND k <> ''`),
        duplicatedKeys: number(`SELECT count(*) n FROM (SELECT k FROM ${self} WHERE k IS NOT NULL AND k <> '' GROUP BY k HAVING count(*) > 1)`),
        matchedRows: number(`SELECT count(*) n FROM ${self} s WHERE k IS NOT NULL AND k <> '' AND EXISTS (SELECT 1 FROM ${other} o WHERE o.k = s.k)`),
        unmatchedRows: number(`SELECT count(*) n FROM ${self} s WHERE k IS NOT NULL AND k <> '' AND NOT EXISTS (SELECT 1 FROM ${other} o WHERE o.k = s.k)`),
        rowsMatchingSeveral: number(`SELECT count(*) n FROM ${self} s WHERE k IS NOT NULL AND k <> '' AND (SELECT count(*) FROM (SELECT 1 FROM ${other} o WHERE o.k = s.k LIMIT 2)) > 1`),
        unmatchedExamples: this.rows(this.db.prepare(`SELECT DISTINCT k FROM ${self} s WHERE k IS NOT NULL AND k <> '' AND NOT EXISTS (SELECT 1 FROM ${other} o WHERE o.k = s.k) LIMIT 5`)).map(row => clip(row.k, 80))
      });
      const leftStats = stats(l, r), rightStats = stats(r, l);
      const severalExamples = this.rows(this.db.prepare(`SELECT s.k AS k, count(*) AS rows FROM ${r} s WHERE s.k IN (SELECT k FROM ${l}) AND s.k IS NOT NULL AND s.k <> '' GROUP BY s.k HAVING count(*) > 1 ORDER BY 2 DESC LIMIT 5`)).map(row => ({ key: clip(row.k, 80), rightRows: row.rows }));
      return { left: leftStats, right: rightStats, joinedRows: number(`SELECT count(*) n FROM ${l} a JOIN ${r} b ON a.k = b.k WHERE a.k IS NOT NULL AND a.k <> ''`), severalExamples };
    } catch (error) {
      throw this.withHint(friendly(error), JSON.stringify([left, right]));
    } finally {
      for (const scratch of ['_join_l', '_join_r']) try { this.db.exec(`DROP TABLE IF EXISTS temp.${scratch}`); } catch {}
    }
  }
  // Links two tables through codes written inside text. The code does the extraction and the counting, so
  // the model only names the columns and the pattern, and cannot miss a second code in a cell.
  matchCodes({ left, right, pattern, saveAs, columns, distinctBy, expandShorthand = false, ignoreCase = false }) {
    const check = (spec, side) => {
      this.table(spec?.table);
      const names = this.columnsOf(spec.table);
      if (!names.includes(spec.column)) throw fail('SHEET_UNKNOWN_COLUMN', `Bảng "${spec.table}" không có cột "${spec.column}". Các cột: ${names.join(', ')}.`);
      if (!names.includes('_row')) throw fail('SHEET_BAD_ARGUMENT', `Bảng ${side} "${spec.table}" cần cột _row chứa số dòng.`);
      return names;
    };
    check(left, 'trái');
    const rightNames = check(right, 'phải');
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(String(saveAs))) throw fail('SHEET_BAD_ARGUMENT', 'saveAs chỉ gồm chữ thường không dấu, số và dấu gạch dưới, tối đa 41 ký tự, bắt đầu bằng chữ.');
    const names = { pairs: String(saveAs), unique: `${saveAs}_unique`, status: `${saveAs}_status`, lines: `${saveAs}_lines` };
    for (const name of Object.values(names)) if (this.tables.get(name)?.kind === 'sheet') throw fail('SHEET_BAD_ARGUMENT', `"${name}" là bảng gốc, hãy chọn tên khác.`);
    const wanted = columns?.length ? columns : rightNames.filter(name => name !== '_row');
    for (const name of [...wanted, ...(distinctBy ? [distinctBy] : [])]) if (!rightNames.includes(name)) throw fail('SHEET_UNKNOWN_COLUMN', `Bảng phải không có cột "${name}". Các cột: ${rightNames.join(', ')}.`);
    if (String(pattern ?? '').length < 1 || String(pattern).length > 300) throw fail('SHEET_BAD_ARGUMENT', 'Mẫu mã cần từ 1 đến 300 ký tự.');
    let finder;
    try { finder = new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, `gu${ignoreCase ? 'i' : ''}`); }
    catch { throw fail('SHEET_BAD_ARGUMENT', 'Mẫu mã không phải biểu thức chính quy hợp lệ.'); }
    let shorthandCells = 0;
    // "AB20000001/4/5" also names AB20000004 and AB20000005: each short number replaces the code's last digits.
    const codesIn = (text, count) => {
      const found = new Set();
      if (text === null || text === undefined) return found;
      const value = String(text);
      let abbreviated = false;
      for (const hit of value.matchAll(finder)) {
        found.add(ignoreCase ? hit[0].toUpperCase() : hit[0]);
        const tail = value.slice(hit.index + hit[0].length).match(/^(?:\s*[/,;]\s*\d+(?![\p{L}\p{N}]))+/u);
        const digits = hit[0].match(/\d+$/)?.[0].length || 0;
        if (!tail || !digits) continue;
        const parts = tail[0].match(/\d+/g).filter(part => part.length <= digits);
        if (parts.length) abbreviated = true;
        if (expandShorthand) for (const part of parts) { const code = `${hit[0].slice(0, hit[0].length - part.length)}${part}`; found.add(ignoreCase ? code.toUpperCase() : code); }
      }
      if (count && abbreviated) shorthandCells++;
      return found;
    };
    const quoted = name => `"${name}"`;
    const fill = (table, spec, count) => {
      const insert = this.db.prepare(`INSERT INTO temp.${table} VALUES (?, ?)`);
      // Several left rows can share one row number and repeat a code; each pair counts once.
      const seen = new Set();
      for (const row of this.db.prepare(`SELECT _row AS r, ${quoted(spec.column)} AS v FROM ${quoted(spec.table)}`).all()) {
        if (row.r === null) continue;
        for (const code of codesIn(row.v, count)) {
          const pair = `${row.r}|${code}`;
          if (seen.has(pair)) continue;
          seen.add(pair);
          insert.run(row.r, code);
        }
      }
    };
    try {
      this.withTrust(() => {
        this.db.exec('DROP TABLE IF EXISTS temp._codes_l; DROP TABLE IF EXISTS temp._codes_r; CREATE TEMP TABLE _codes_l (r, code); CREATE TEMP TABLE _codes_r (r, code); BEGIN');
        try { fill('_codes_l', left, false); fill('_codes_r', right, true); this.db.exec('COMMIT'); }
        catch (error) { this.db.exec('ROLLBACK'); throw error; }
        this.db.exec('CREATE INDEX temp._codes_r_code ON _codes_r(code); CREATE INDEX temp._codes_l_r ON _codes_l(r)');
        for (const name of Object.values(names)) this.db.exec(`DROP TABLE IF EXISTS temp.${quoted(name)}`);
        const copied = wanted.map(name => `rt.${quoted(name)} AS ${quoted(name)}`).join(', ');
        this.db.exec(`CREATE TEMP TABLE ${quoted(names.pairs)} AS SELECT l.r AS _row, l.code AS matched_code, rt._row AS right_row${copied ? `, ${copied}` : ''} FROM _codes_l l JOIN _codes_r c ON c.code = l.code JOIN ${quoted(right.table)} rt ON rt._row = c.r ORDER BY l.r, rt._row, l.code`);
        const value = distinctBy ? `count(DISTINCT rt.${quoted(distinctBy)})` : 'count(DISTINCT rt._row)';
        this.db.exec(`CREATE TEMP TABLE ${quoted(names.status)} AS
          WITH rows_ AS (SELECT DISTINCT _row AS r FROM ${quoted(left.table)} WHERE _row IS NOT NULL),
          codes AS (SELECT r, count(*) AS n, group_concat(code, ', ') AS list FROM _codes_l GROUP BY r),
          hits AS (SELECT l.r, count(DISTINCT rt._row) AS lines, ${value} AS kinds FROM _codes_l l JOIN _codes_r c ON c.code = l.code JOIN ${quoted(right.table)} rt ON rt._row = c.r GROUP BY l.r)
          SELECT rows_.r AS _row, coalesce(codes.n, 0) AS code_count, codes.list AS codes, coalesce(hits.lines, 0) AS right_rows, coalesce(hits.kinds, 0) AS right_values,
            CASE WHEN codes.n IS NULL THEN 'no_code' WHEN hits.lines IS NULL THEN 'no_match' WHEN hits.lines = 1 THEN 'one' WHEN hits.kinds = 1 THEN 'one_value_several_rows' ELSE 'several' END AS match_state
          FROM rows_ LEFT JOIN codes ON codes.r = rows_.r LEFT JOIN hits ON hits.r = rows_.r ORDER BY rows_.r`);
        this.db.exec(`CREATE TEMP TABLE ${quoted(names.unique)} AS SELECT _row, group_concat(matched_code, ', ') AS matched_code, right_row${wanted.length ? `, ${wanted.map(quoted).join(', ')}` : ''} FROM ${quoted(names.pairs)} WHERE _row IN (SELECT _row FROM ${quoted(names.status)} WHERE match_state = 'one') GROUP BY _row ORDER BY _row`);
        this.db.exec(`CREATE TEMP TABLE ${quoted(names.lines)} AS SELECT _row, group_concat(matched_code, ', ') AS matched_code, right_row${wanted.length ? `, ${wanted.map(quoted).join(', ')}` : ''} FROM ${quoted(names.pairs)} GROUP BY _row, right_row ORDER BY _row, right_row`);
        this.db.exec('DROP TABLE temp._codes_l; DROP TABLE temp._codes_r');
      });
      for (const name of Object.values(names)) { this.saved.add(name); this.tables.set(name, { kind: 'saved' }); }
      const tally = Object.fromEntries(this.db.prepare(`SELECT match_state AS s, count(*) AS n FROM ${quoted(names.status)} GROUP BY 1`).all().map(row => [row.s, Number(row.n)]));
      const examples = state => this.db.prepare(`SELECT _row, codes, right_rows FROM ${quoted(names.status)} WHERE match_state = ? LIMIT 5`).all(state).map(row => ({ ...row, codes: clip(row.codes, 80) }));
      const leftRows = Object.values(tally).reduce((sum, value) => sum + value, 0);
      return { leftRows, noCode: tally.no_code || 0, noMatch: tally.no_match || 0, matchedOneRow: tally.one || 0, matchedOneValueSeveralRows: tally.one_value_several_rows || 0, matchedSeveral: tally.several || 0,
        pairs: this.count(names.pairs), rightCellsWithShorthand: shorthandCells, shorthandExpanded: Boolean(expandShorthand),
        savedAs: names, examples: { noMatch: examples('no_match'), several: examples('several') },
        note: `Các số trên chính xác và cộng lại bằng ${leftRows}; hãy chép đúng vào báo cáo. ${names.pairs}: mọi cặp khớp. ${names.status}: trạng thái từng dòng. ${names.unique}: các dòng khớp đúng một dòng, sẵn sàng cho fill_workbook. ${names.lines}: mỗi cặp dòng trái và dòng phải một dòng, dùng với fill_workbook khi insertRows=true.${!expandShorthand && shorthandCells ? ` Có ${shorthandCells} ô bên phải có dạng viết tắt chưa được mở rộng, nên kết quả này có thể thiếu: hãy gọi lại với expandShorthand=true và nêu giả định này trong báo cáo.` : ''}${expandShorthand && shorthandCells ? ` Đã đọc ${shorthandCells} ô viết tắt thành nhiều mã: phải nêu giả định này trong báo cáo.` : ''}` };
    } catch (error) {
      throw this.withHint(friendly(error), JSON.stringify([left, right]));
    }
  }
  // Links two tables on a key plus a name that each sheet may write differently, such as a legal name and a
  // ledger nickname. Two different names count as one only on evidence the server can count, and every such
  // pair is returned so the answer can state the assumption.
  matchKeyName({ left, right, saveAs, columns }) {
    const check = (spec, side) => {
      this.table(spec?.table);
      const names = this.columnsOf(spec.table);
      for (const column of [spec.key, spec.name]) if (!names.includes(column)) throw fail('SHEET_UNKNOWN_COLUMN', `Bảng ${side} "${spec.table}" không có cột "${column}". Các cột: ${names.join(', ')}.`);
      if (!names.includes('_row')) throw fail('SHEET_BAD_ARGUMENT', `Bảng ${side} "${spec.table}" cần cột _row chứa số dòng.`);
      return names;
    };
    check(left, 'trái');
    const rightNames = check(right, 'phải');
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(String(saveAs))) throw fail('SHEET_BAD_ARGUMENT', 'saveAs chỉ gồm chữ thường không dấu, số và dấu gạch dưới, tối đa 41 ký tự, bắt đầu bằng chữ.');
    const tables = { pairs: String(saveAs), status: `${saveAs}_status`, names: `${saveAs}_names` };
    for (const name of Object.values(tables)) if (this.tables.get(name)?.kind === 'sheet') throw fail('SHEET_BAD_ARGUMENT', `"${name}" là bảng gốc, hãy chọn tên khác.`);
    const reserved = new Set(['_row', 'right_row', 'matched_key', 'name_link', 'left_name', 'right_name']);
    const wanted = (columns?.length ? columns : rightNames).filter(name => !reserved.has(name));
    for (const name of wanted) if (!rightNames.includes(name)) throw fail('SHEET_UNKNOWN_COLUMN', `Bảng phải không có cột "${name}". Các cột: ${rightNames.join(', ')}.`);
    const quoted = name => `"${name}"`;
    const read = spec => {
      const rows = [], keysByName = new Map(), shownByName = new Map();
      for (const row of this.db.prepare(`SELECT _row AS r, ${quoted(spec.key)} AS k, ${quoted(spec.name)} AS n FROM ${quoted(spec.table)}`).all()) {
        if (row.r === null) continue;
        const key = (stripZeros(row.k) ?? '').toUpperCase();
        const name = ((normText(row.n) || '').match(/[\p{L}\p{N}]+/gu) || []).join(' ');
        const shown = row.n === null ? null : String(row.n).trim();
        rows.push({ row: Number(row.r), key, name, shown });
        if (!name) continue;
        if (!shownByName.has(name)) shownByName.set(name, shown);
        if (!key) continue;
        if (!keysByName.has(name)) keysByName.set(name, new Set());
        keysByName.get(name).add(key);
      }
      return { rows, keysByName, shownByName };
    };
    const l = read(left), r = read(right);
    const rightByKey = new Map(), namesByKey = new Map();
    for (const row of r.rows) {
      if (!row.key) continue;
      if (!rightByKey.has(row.key)) { rightByKey.set(row.key, []); namesByKey.set(row.key, new Set()); }
      rightByKey.get(row.key).push(row);
      if (row.name) namesByKey.get(row.key).add(row.name);
    }
    const shared = new Map();
    for (const [leftName, keys] of l.keysByName) for (const key of keys) for (const rightName of namesByKey.get(key) || []) {
      const id = `${leftName}\n${rightName}`;
      if (!shared.has(id)) shared.set(id, { leftName, rightName, shared: 0, leftKeys: keys.size, rightKeys: r.keysByName.get(rightName).size });
      shared.get(id).shared++;
    }
    const contained = (a, b) => {
      const [short, long] = a.length < b.length ? [a, b] : [b, a];
      const words = short.split(' ');
      if (words.length < 2) return false;
      const pool = new Set(long.split(' '));
      return words.every(word => pool.has(word));
    };
    const reason = pair => {
      if (pair.leftName === pair.rightName) return 'same_name';
      if (contained(pair.leftName, pair.rightName)) return 'name_contained';
      return pair.shared >= MIN_SHARED_KEYS && pair.shared / pair.leftKeys >= MIN_KEY_OVERLAP && pair.shared / pair.rightKeys >= MIN_KEY_OVERLAP ? 'shared_keys' : null;
    };
    const evidence = [...shared.values()].map(pair => ({ ...pair, reason: reason(pair) })).sort((a, b) => b.shared - a.shared);
    const accepted = new Map(evidence.filter(pair => pair.reason).map(pair => [`${pair.leftName}\n${pair.rightName}`, pair.reason]));
    const state = new Map(), seen = new Set();
    const rank = { no_key: 0, key_not_found: 1, other_name: 2, linked_alias: 3, linked_same_name: 4 };
    const raise = (row, value) => { if ((rank[value] ?? -1) > (rank[state.get(row)] ?? -1)) state.set(row, value); };
    try {
      this.withTrust(() => {
        this.db.exec('DROP TABLE IF EXISTS temp._links; CREATE TEMP TABLE _links (l_row, right_row, matched_key, left_name, right_name, name_link); BEGIN');
        try {
          const insert = this.db.prepare('INSERT INTO temp._links VALUES (?, ?, ?, ?, ?, ?)');
          for (const row of l.rows) {
            if (!row.key) { raise(row.row, 'no_key'); continue; }
            const hits = rightByKey.get(row.key);
            if (!hits) { raise(row.row, 'key_not_found'); continue; }
            for (const hit of hits) {
              const kind = accepted.get(`${row.name}\n${hit.name}`);
              if (!kind) { raise(row.row, 'other_name'); continue; }
              raise(row.row, kind === 'same_name' ? 'linked_same_name' : 'linked_alias');
              const pair = `${row.row}|${hit.row}`;
              if (seen.has(pair)) continue;
              seen.add(pair);
              insert.run(row.row, hit.row, row.key, row.shown, hit.shown, kind);
            }
          }
          this.db.exec('COMMIT');
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
        for (const name of Object.values(tables)) this.db.exec(`DROP TABLE IF EXISTS temp.${quoted(name)}`);
        const copied = wanted.map(name => `, rt.${quoted(name)} AS ${quoted(name)}`).join('');
        this.db.exec(`CREATE TEMP TABLE ${quoted(tables.pairs)} AS SELECT k.l_row AS _row, k.right_row AS right_row, k.matched_key AS matched_key, k.left_name AS left_name, k.right_name AS right_name, k.name_link AS name_link${copied} FROM _links k JOIN ${quoted(right.table)} rt ON rt._row = k.right_row ORDER BY k.l_row, k.right_row`);
        this.db.exec(`CREATE TEMP TABLE ${quoted(tables.status)} (_row, link_state)`);
        const addStatus = this.db.prepare(`INSERT INTO temp.${quoted(tables.status)} VALUES (?, ?)`);
        for (const [row, value] of [...state].sort((a, b) => a[0] - b[0])) addStatus.run(row, value);
        this.db.exec(`CREATE TEMP TABLE ${quoted(tables.names)} (left_name, right_name, shared_keys, left_keys, right_keys, accepted_reason)`);
        const addName = this.db.prepare(`INSERT INTO temp.${quoted(tables.names)} VALUES (?, ?, ?, ?, ?, ?)`);
        for (const pair of evidence) addName.run(l.shownByName.get(pair.leftName), r.shownByName.get(pair.rightName), pair.shared, pair.leftKeys, pair.rightKeys, pair.reason);
        this.db.exec('DROP TABLE temp._links');
      });
      for (const name of Object.values(tables)) { this.saved.add(name); this.tables.set(name, { kind: 'saved' }); }
      const tally = {};
      for (const value of state.values()) tally[value] = (tally[value] || 0) + 1;
      const describePair = pair => ({ left: clip(l.shownByName.get(pair.leftName), 80), right: clip(r.shownByName.get(pair.rightName), 80), sharedKeys: pair.shared, leftKeys: pair.leftKeys, rightKeys: pair.rightKeys });
      const aliasesAccepted = evidence.filter(pair => pair.reason && pair.reason !== 'same_name').map(pair => ({ ...describePair(pair), reason: pair.reason }));
      const candidatesRejected = evidence.filter(pair => !pair.reason && pair.shared >= MIN_SHARED_KEYS).slice(0, 5).map(describePair);
      return { leftRows: state.size, noKey: tally.no_key || 0, keyNotFound: tally.key_not_found || 0, keyFoundOtherName: tally.other_name || 0, linkedSameName: tally.linked_same_name || 0, linkedAlias: tally.linked_alias || 0,
        pairs: this.count(tables.pairs), aliasesAccepted, candidatesRejected, savedAs: tables,
        note: `Các số trên chính xác và cộng lại bằng ${state.size}. ${tables.pairs}: mọi cặp đã nối, dùng làm bảng trái cho match_codes. ${tables.status}: trạng thái từng dòng. ${tables.names}: bằng chứng từng cặp tên.${aliasesAccepted.length ? ' Các cặp tên khác nhau trong aliasesAccepted được coi là cùng một đơn vị: phải nêu rõ giả định này trong báo cáo.' : ''}` };
    } catch (error) {
      throw this.withHint(friendly(error), JSON.stringify([left, right]));
    }
  }
  createOutputFile(args) {
    try { return createOutputFile(this, args); } catch (error) { throw friendly(error); }
  }
  // A sheet that already keeps extra results on sub-rows gets them the same way, unless the call says otherwise:
  // the unique table alone would leave those rows empty, and that choice should not depend on the model.
  withSubRows(args) {
    const lines = String(args.sourceTable).replace(/_unique$/, '_lines');
    if (args.insertRows !== undefined || lines === args.sourceTable || !this.saved.has(lines)) return args;
    const entry = this.tables.get(args.table);
    return entry?.kind === 'sheet' && this.countContinuationRows(entry) ? { ...args, sourceTable: lines, insertRows: true } : args;
  }
  fillWorkbook(args) {
    try { return fillWorkbook(this, this.withSubRows(args)); } catch (error) { throw friendly(error); }
  }
  close() { try { this.db.close(); } catch {} }
}

module.exports = { SheetSession, singleSelect, attachUri };
