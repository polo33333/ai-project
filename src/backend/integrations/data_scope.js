'use strict';
// Row scope of an integration user (claim kh_data_scope, e.g. {"ward":[12]}) applied to every SQL
// statement at the common execution boundary (sql_connector), never left to the model.
//
// The client declares how each dimension reaches each table (kh_data_scope_mapping):
//   "T_BTS": "WardID"                                         → T_BTS.WardID IN (values)
//   "T_TelecomLicense": { "via": "T_Organization", "on": "OrganizationID" }
//                                                             → OrganizationID IN (allowed rows of T_Organization)
//   "T_CableRoute": "*"                                       → not limited by this dimension
//   "unscoped": ["M_Master"]                                  → catalog tables, never limited
// A table without a mapping for a restricted dimension cannot be read (closed when missing).
//
// Enforcement: each mapped table referenced by the statement is shadowed by a CTE of the same name
// that keeps only the allowed rows; SQL Server resolves an unqualified table name to the CTE first.
// "dbo." in front of those tables is removed so the name is unqualified, and the rewrite is checked
// by parsing: the statement must be unchanged apart from the removed qualifiers and the added CTEs.
const { Parser } = require('node-sql-parser');

const OPTIONS = { database: 'TransactSQL' };
const DIMENSION = /^[a-z][a-z0-9_]{0,63}$/;
// Bare names only: the parser does not read a bracketed CTE name, so a shadow CTE is written bare.
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_TABLES = 500;
const MAX_DEPTH = 4;
const MAX_ENTITLEMENTS = 500;
const key = value => String(value ?? '').trim().toLowerCase();
const quote = name => `[${String(name).replaceAll(']', ']]')}]`;
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function fail(message) { return Object.assign(new Error(message), { statusCode: 400 }); }
function deny(code, message) { return Object.assign(new Error(message), { code, statusCode: 403 }); }

function tableName(value, field) {
  const name = typeof value === 'string' ? value.trim().replace(/^dbo\./i, '') : '';
  if (!NAME.test(name)) throw fail(`"${field}": tên bảng "${value}" không hợp lệ (chỉ chữ, số, gạch dưới; có thể kèm "dbo.").`);
  return name;
}
function columnName(value, field) {
  if (typeof value !== 'string' || !NAME.test(value.trim())) throw fail(`"${field}": tên cột "${value}" không hợp lệ.`);
  return value.trim();
}

// kh_data_scope_mapping → { <dimension>: { <table>: "Column" | "*" | { via, on, key } }, unscoped: [tables] }
function normalizeMapping(value) {
  if (!isObject(value)) throw fail('"kh_data_scope_mapping" phải là object.');
  const out = {};
  const unscoped = value.unscoped === undefined ? [] : value.unscoped;
  if (!Array.isArray(unscoped) || unscoped.length > MAX_TABLES) throw fail('"kh_data_scope_mapping.unscoped" phải là mảng tên bảng.');
  const free = [...new Set(unscoped.map(item => tableName(item, 'kh_data_scope_mapping.unscoped')))];
  const freeKeys = new Set(free.map(key));
  let count = 0;
  for (const [dimension, tables] of Object.entries(value)) {
    if (dimension === 'unscoped') continue;
    if (!DIMENSION.test(dimension)) throw fail(`"kh_data_scope_mapping": chiều "${dimension}" không hợp lệ (chữ thường, số, gạch dưới).`);
    if (!isObject(tables) || !Object.keys(tables).length) throw fail(`"kh_data_scope_mapping.${dimension}" phải là object {bảng: cột} có ít nhất một bảng.`);
    const entries = {};
    for (const [rawTable, rule] of Object.entries(tables)) {
      const field = `kh_data_scope_mapping.${dimension}.${rawTable}`;
      const table = tableName(rawTable, field);
      if (freeKeys.has(key(table))) throw fail(`"${field}": bảng đã khai trong "unscoped".`);
      if (Object.keys(entries).some(name => key(name) === key(table))) throw fail(`"${field}": trùng bảng.`);
      if (++count > MAX_TABLES) throw fail(`"kh_data_scope_mapping" tối đa ${MAX_TABLES} dòng.`);
      if (rule === '*') entries[table] = '*';
      else if (typeof rule === 'string') entries[table] = columnName(rule, field);
      else if (isObject(rule)) {
        const unknown = Object.keys(rule).filter(name => !['via', 'on', 'key'].includes(name));
        if (unknown.length) throw fail(`"${field}" không hỗ trợ: ${unknown.join(', ')}.`);
        const on = columnName(rule.on, `${field}.on`);
        entries[table] = { via: tableName(rule.via, `${field}.via`), on, key: rule.key === undefined ? on : columnName(rule.key, `${field}.key`) };
      } else throw fail(`"${field}" phải là tên cột, "*" hoặc {"via","on","key"}.`);
    }
    out[dimension] = entries;
  }
  if (!Object.keys(out).length) throw fail('"kh_data_scope_mapping" cần ít nhất một chiều phạm vi.');
  // Every "via" must reach a mapped table of the same dimension, without cycles.
  for (const [dimension, entries] of Object.entries(out)) {
    for (const table of Object.keys(entries)) {
      let current = table;
      for (let depth = 0; isObject(entries[current]); depth++) {
        if (depth >= MAX_DEPTH) throw fail(`"kh_data_scope_mapping.${dimension}.${table}": chuỗi "via" quá ${MAX_DEPTH} bước hoặc bị vòng.`);
        const parent = Object.keys(entries).find(name => key(name) === key(entries[current].via));
        if (!parent) throw fail(`"kh_data_scope_mapping.${dimension}.${current}": bảng "via" ${entries[current].via} chưa có ánh xạ trong chiều "${dimension}".`);
        current = parent;
      }
    }
  }
  out.unscoped = free;
  return out;
}

// kh_entitlement_tables → { "<entitlement>": [tables] }: a table listed here is read only by users
// holding at least one entitlement that lists it (entitlements ["*"] = all).
function normalizeEntitlementTables(value) {
  if (!isObject(value)) throw fail('"kh_entitlement_tables" phải là object {quyền: [bảng]}.');
  const entries = Object.entries(value);
  if (entries.length > MAX_ENTITLEMENTS) throw fail(`"kh_entitlement_tables" tối đa ${MAX_ENTITLEMENTS} quyền.`);
  const out = {};
  for (const [entitlement, tables] of entries) {
    if (!entitlement.trim() || entitlement.length > 200 || entitlement === '*') throw fail(`"kh_entitlement_tables": quyền "${entitlement}" không hợp lệ.`);
    if (!Array.isArray(tables) || !tables.length || tables.length > MAX_TABLES) throw fail(`"kh_entitlement_tables.${entitlement}" phải là mảng tên bảng.`);
    out[entitlement] = [...new Set(tables.map(item => tableName(item, `kh_entitlement_tables.${entitlement}`)))];
  }
  return out;
}

// kh_hidden_columns → ["Table.Column"]: columns the client's users never read through AI
// (personal phone, e-mail…), on top of the source and role rules.
function normalizeHiddenColumns(value) {
  if (!Array.isArray(value) || value.length > MAX_TABLES) throw fail('"kh_hidden_columns" phải là mảng "Bảng.Cột".');
  return [...new Set(value.map(item => {
    const [table, column, extra] = String(item).trim().replace(/^dbo\./i, '').split('.');
    if (extra !== undefined || !NAME.test(table || '') || !NAME.test(column || '')) throw fail(`"kh_hidden_columns": "${item}" phải có dạng Bảng.Cột.`);
    return `${table}.${column}`;
  }))];
}

// Every table a mapping names: the client's table universe.
function mappedTables(mapping) {
  const tables = new Set((mapping.unscoped || []).map(key));
  for (const [dimension, entries] of Object.entries(mapping)) if (dimension !== 'unscoped') for (const table of Object.keys(entries)) tables.add(key(table));
  return [...tables].sort();
}

function deniedByEntitlement(entitlementTables, entitlements) {
  if (!entitlementTables) return [];
  const held = new Set(Array.isArray(entitlements) ? entitlements : []);
  if (held.has('*')) return [];
  const allowed = new Set(), listed = new Set();
  for (const [entitlement, tables] of Object.entries(entitlementTables)) {
    for (const table of tables) { listed.add(key(table)); if (held.has(entitlement)) allowed.add(key(table)); }
  }
  return [...listed].filter(table => !allowed.has(table)).sort();
}

// What one token holder may read. null = no data at all (a restricted dimension the client has no
// mapping for). dimensions null = no row limit. allow = readable tables (null = no table limit):
// a client with a mapping reads only the tables it names, even for an unrestricted user.
function restrictionFor(client, claims) {
  const scope = claims?.kh_data_scope;
  if (!isObject(scope)) return null;
  const deny = deniedByEntitlement(client.kh_entitlement_tables, claims.entitlements);
  const hiddenColumns = (client.kh_hidden_columns || []).map(key).sort();
  const mapping = client.kh_data_scope_mapping || null;
  const dimensions = Object.entries(scope);
  if (!dimensions.length) return { dimensions: null, allow: mapping ? mappedTables(mapping) : null, deny, hiddenColumns, mapping: null };
  if (!mapping || dimensions.some(([dimension]) => !isObject(mapping[dimension]))) return null;
  // Readable: mapped in every restricted dimension, or a catalog table.
  const sets = dimensions.map(([dimension]) => new Set(Object.keys(mapping[dimension]).map(key)));
  const allow = new Set((mapping.unscoped || []).map(key));
  for (const table of sets[0]) if (sets.every(set => set.has(table))) allow.add(table);
  return { dimensions: Object.fromEntries(dimensions), allow: [...allow].sort(), deny, hiddenColumns, mapping };
}

function literal(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return `N'${value.replaceAll("'", "''")}'`;
  throw deny('DATA_SCOPE_INVALID', 'Giá trị phạm vi dữ liệu không hợp lệ.');
}

// Condition on alias s<depth> of `table` for one dimension; null = no condition.
function condition(mapping, dimension, table, values, depth = 0) {
  if ((mapping.unscoped || []).some(name => key(name) === key(table))) return null;
  const entries = mapping[dimension] || {};
  const name = Object.keys(entries).find(item => key(item) === key(table));
  if (!name) throw deny('DATA_SCOPE_TABLE_DENIED', `Bảng “${table}” không có trong phạm vi dữ liệu của bạn.`);
  const rule = entries[name], alias = `s${depth}`;
  if (rule === '*') return null;
  if (typeof rule === 'string') return `${alias}.${quote(rule)} IN (${values.map(literal).join(', ')})`;
  if (depth >= MAX_DEPTH) throw deny('DATA_SCOPE_TABLE_DENIED', `Bảng “${table}” không có trong phạm vi dữ liệu của bạn.`);
  const parent = condition(mapping, dimension, rule.via, values, depth + 1);
  return `${alias}.${quote(rule.on)} IN (SELECT s${depth + 1}.${quote(rule.key)} FROM [dbo].${quote(rule.via)} s${depth + 1}${parent ? ` WHERE ${parent}` : ''})`;
}

function rowFilter(restriction, table) {
  const parts = Object.entries(restriction.dimensions).map(([dimension, values]) => condition(restriction.mapping, dimension, table, values)).filter(Boolean);
  return parts.length ? parts.join(' AND ') : null;
}

// Table references (FROM / JOIN, at any depth) and CTE names of a parsed statement.
function references(ast) {
  const refs = [], ctes = new Set();
  const seen = new Set();
  const visit = node => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (Array.isArray(node.with)) for (const cte of node.with) { const name = cte?.name?.value ?? cte?.name; if (name) ctes.add(key(name)); }
    if (Array.isArray(node.from)) {
      for (const item of node.from) {
        if (typeof item?.table === 'string') refs.push(item);
        else if (item?.expr && !item.expr.ast && item.type !== 'dual') {
          throw deny('DATA_SCOPE_SQL_UNSUPPORTED', 'Câu truy vấn đọc dữ liệu từ hàm hoặc nguồn không phải bảng; phạm vi dữ liệu của bạn không cho phép.');
        }
      }
    }
    for (const [name, value] of Object.entries(node)) if (name !== 'tableList' && name !== 'columnList') visit(value);
  };
  visit(ast);
  return { refs, ctes };
}

// AST without "dbo" qualifiers and parser bookkeeping, for comparing two statements.
function canonical(node) {
  if (Array.isArray(node)) return node.map(canonical);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [name, value] of Object.entries(node)) {
    if (name === 'tableList' || name === 'columnList' || name === 'loc') continue;
    out[name] = (name === 'db' || name === 'schema') && typeof value === 'string' && key(value) === 'dbo' ? null : canonical(value);
  }
  if (Array.isArray(out.with) && !out.with.length) out.with = null;
  return out;
}

// Tokens outside strings and comments: identifiers (bare, [bracketed], "quoted") and single characters.
function tokens(sql) {
  const list = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i], two = sql.slice(i, i + 2);
    if (/\s/.test(ch)) { i++; continue; }
    if (two === '--') { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end; continue; }
    if (two === '/*') {
      let depth = 1; i += 2;
      while (i < sql.length && depth) { const next = sql.slice(i, i + 2); if (next === '/*') { depth++; i += 2; } else if (next === '*/') { depth--; i += 2; } else i++; }
      if (depth) return null;
      continue;
    }
    if (ch === "'" || ((ch === 'N' || ch === 'n') && sql[i + 1] === "'")) {
      let end = ch === "'" ? i + 1 : i + 2;
      for (;;) { end = sql.indexOf("'", end); if (end < 0) return null; if (sql[end + 1] !== "'") break; end += 2; }
      list.push({ type: 'string', start: i, end: end + 1 }); i = end + 1; continue;
    }
    if (ch === '[' || ch === '"') {
      const close = ch === '[' ? ']' : '"';
      let end = i + 1;
      for (;;) { end = sql.indexOf(close, end); if (end < 0) return null; if (sql[end + 1] !== close) break; end += 2; }
      list.push({ type: 'ident', value: sql.slice(i + 1, end).replaceAll(close + close, close), start: i, end: end + 1 }); i = end + 1; continue;
    }
    const word = /^[A-Za-z_@#][A-Za-z0-9_@$#]*/.exec(sql.slice(i));
    if (word) { list.push({ type: 'ident', value: word[0], bare: true, start: i, end: i + word[0].length }); i += word[0].length; continue; }
    list.push({ type: 'char', value: ch, start: i, end: i + 1 }); i++;
  }
  return list;
}

// Removes "dbo." in front of the given table names (outside strings and comments).
function unqualify(sql, names) {
  const list = tokens(sql);
  if (!list) throw deny('DATA_SCOPE_SQL_UNSUPPORTED', 'Không đọc được câu SQL để áp phạm vi dữ liệu.');
  const cuts = [];
  for (let index = 0; index + 2 < list.length; index++) {
    const [schema, dot, table] = [list[index], list[index + 1], list[index + 2]];
    if (schema.type !== 'ident' || key(schema.value) !== 'dbo' || dot.type !== 'char' || dot.value !== '.' || table.type !== 'ident' || !names.has(key(table.value))) continue;
    // A preceding "." means db.dbo.table: not supported (refused before this point).
    if (list[index - 1]?.type === 'char' && list[index - 1].value === '.') continue;
    cuts.push([schema.start, table.start]);
  }
  let out = sql;
  for (const [start, end] of cuts.reverse()) out = out.slice(0, start) + out.slice(end);
  return out;
}

const neutral = sql => sql.replace(/@[a-zA-Z][a-zA-Z0-9_]*/g, 'NULL');
function parseOne(parser, sql) {
  let ast;
  try { ast = parser.astify(neutral(sql), OPTIONS); } catch { throw deny('DATA_SCOPE_SQL_UNSUPPORTED', 'Không phân tích được câu SQL để áp phạm vi dữ liệu. Hãy viết câu SELECT đơn giản hơn.'); }
  if (Array.isArray(ast)) { if (ast.length !== 1) throw deny('DATA_SCOPE_SQL_UNSUPPORTED', 'Chỉ cho phép một câu lệnh SELECT.'); [ast] = ast; }
  if (ast?.type !== 'select') throw deny('DATA_SCOPE_SQL_UNSUPPORTED', 'Chỉ cho phép câu lệnh SELECT.');
  return ast;
}

// The statement limited to the actor's rows. Unchanged when the actor has no row restriction.
function enforce(sql, actor) {
  const restriction = actor?.dataRestriction;
  if (!restriction?.dimensions) return sql;
  const parser = new Parser();
  const original = parseOne(parser, sql);
  const { refs, ctes } = references(original);
  const wrap = new Map();
  for (const ref of refs) {
    const name = key(ref.table);
    if (!ref.db && !ref.schema && ctes.has(name)) continue; // the statement's own CTE
    if (ref.server || ref.schema || (ref.db && key(ref.db) !== 'dbo')) throw deny('DATA_SCOPE_SQL_UNSUPPORTED', `Không dùng tên bảng nhiều phần (${[ref.db, ref.schema, ref.table].filter(Boolean).join('.')}); hãy viết tên bảng trực tiếp.`);
    if (!NAME.test(ref.table)) throw deny('DATA_SCOPE_TABLE_DENIED', `Bảng “${ref.table}” không có trong phạm vi dữ liệu của bạn.`);
    if (wrap.has(name)) continue;
    const filter = rowFilter(restriction, ref.table);
    if (filter) wrap.set(name, { table: ref.table, filter });
  }
  if (!wrap.size) return sql;
  const clash = [...wrap.keys()].find(name => ctes.has(name));
  if (clash) throw deny('DATA_SCOPE_SQL_UNSUPPORTED', `CTE trong câu truy vấn trùng tên bảng “${wrap.get(clash).table}”; hãy đặt tên khác.`);

  const plain = unqualify(sql, new Set(wrap.keys()));
  const plainAst = parseOne(parser, plain);
  if (JSON.stringify(canonical(plainAst)) !== JSON.stringify(canonical(original))) throw deny('DATA_SCOPE_REWRITE_FAILED', 'Không áp được phạm vi dữ liệu cho câu truy vấn này.');
  if (references(plainAst).refs.some(ref => wrap.has(key(ref.table)) && (ref.db || ref.schema || ref.server))) throw deny('DATA_SCOPE_REWRITE_FAILED', 'Không áp được phạm vi dữ liệu cho câu truy vấn này.');

  const shadows = [...wrap.values()].map(({ table, filter }) => `${table} AS (SELECT s0.* FROM [dbo].${quote(table)} s0 WHERE ${filter})`);
  const list = tokens(plain);
  let at = 0;
  while (list[at]?.type === 'char' && list[at].value === ';') at++;
  const first = list[at];
  if (!first) throw deny('DATA_SCOPE_SQL_UNSUPPORTED', 'Câu SQL rỗng.');
  const startsWithCte = first.type === 'ident' && first.bare && key(first.value) === 'with';
  const result = startsWithCte
    ? `${plain.slice(0, first.end)} ${shadows.join(', ')}, ${plain.slice(first.end).trimStart()}`
    : `${plain.slice(0, first.start)}WITH ${shadows.join(', ')} ${plain.slice(first.start)}`;

  // Proof: the shadow CTEs come first, and the rest is the statement as checked by the SQL policy.
  const finalAst = parseOne(parser, result);
  const own = (finalAst.with || []).slice(0, shadows.length).map(cte => key(cte?.name?.value ?? cte?.name));
  if (own.join('|') !== [...wrap.keys()].join('|')) throw deny('DATA_SCOPE_REWRITE_FAILED', 'Không áp được phạm vi dữ liệu cho câu truy vấn này.');
  const rest = { ...finalAst, with: (finalAst.with || []).slice(shadows.length) };
  if (JSON.stringify(canonical(rest)) !== JSON.stringify(canonical(plainAst))) throw deny('DATA_SCOPE_REWRITE_FAILED', 'Không áp được phạm vi dữ liệu cho câu truy vấn này.');
  return result;
}

module.exports = { normalizeMapping, normalizeEntitlementTables, normalizeHiddenColumns, restrictionFor, deniedByEntitlement, enforce, rowFilter };
