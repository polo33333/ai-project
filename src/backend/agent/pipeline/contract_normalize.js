'use strict';

// Mistakes of form in a model's contract that the backend can correct by itself, without another
// model call (each repair round costs a full prompt and several seconds):
//   normalize     a contract wrapped in one more object, stray keys, "aggregate2", "count"
//   inferRoot     a contract without root whose refs name its table
//   mergeFilters  two values for one column at once: no row can match both
//   applyPeriods  a period relative to today with the wrong dates: the backend calendar wins
// Only form is corrected. Anything that could carry a meaning the backend would lose (an unknown
// key with a real value, refs that fit two tables) is left for the checks and the repair round.
const catalogApi = require('./query_catalog');
const { dateRange } = require('../harness/request_filters');

const { key } = catalogApi;
const fold = value => String(value ?? '').normalize('NFC').toLocaleLowerCase('vi').replace(/\s+/g, ' ').trim();
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const DATE_TYPES = new Set(['date', 'datetime', 'datetime2', 'smalldatetime', 'datetimeoffset']);
const WRAPPERS = new Set(['plan_query', 'contract', 'query_contract', 'arguments', 'args', 'parameters', 'input']);
// Unknown keys that may hold a criterion the contract language has another place for: never dropped.
const MEANINGFUL = /having|where|filter|join|union|distinct|percent|window|date|time|period|year|month|day|top|limit|offset|order|sort|group|agg|sum|avg|min|max|count|compare|except|exclud|exist|not|status|value|from|to$|start|end|range|unit|column|field|table/i;

const empty = value => value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length) || (isObject(value) && !Object.keys(value).length);

function normalize(input, schema) {
  const changes = [];
  if (!isObject(input)) return { value: input, changes };
  let value = structuredClone(input);
  const known = schema.properties;
  // {"plan_query": {…}}: the contract is the only object inside, beside nothing that looks like a contract.
  for (let depth = 0; depth < 2; depth++) {
    const wrapper = Object.keys(value).find(name => WRAPPERS.has(name) && isObject(value[name]) && !known[name]);
    if (!wrapper || Object.keys(value).some(name => name !== wrapper && known[name] && !empty(value[name]))) break;
    value = value[wrapper]; changes.push(`unwrapped:${wrapper}`);
  }
  // "aggregate2", "aggregate0", "List": the one known word it starts with. An alias key gives the operation when it is missing.
  const wordOf = text => (/^aggregat/i.test(String(text)) ? 'aggregate' : /^list/i.test(String(text)) ? 'list' : null);
  if (value.operation === undefined && typeof value.operation_type === 'string' && wordOf(value.operation_type)) value.operation = value.operation_type;
  if (typeof value.operation === 'string' && !known.operation.enum.includes(value.operation) && wordOf(value.operation)) {
    changes.push(`operation:${value.operation.slice(0, 20)}`); value.operation = wordOf(value.operation);
  }
  walk(value, schema, '', changes);
  // Measures without an operation: the compiler reads it as an aggregate, so the rest of the turn and the
  // conversation do too (live 22/12: a ranking stored without it was not known as one by the next question).
  if (known.measures && value.operation === undefined && Array.isArray(value.measures) && value.measures.length) { value.operation = 'aggregate'; changes.push('operation:from_measures'); }
  return { value, changes };
}

function walk(value, schema, path, changes) {
  if (Array.isArray(value)) { if (schema?.items) for (const item of value) walk(item, schema.items, path, changes); return; }
  if (!isObject(value) || !schema?.properties) return;
  const known = schema.properties;
  for (const name of Object.keys(value)) {
    if (known[name]) {
      const allowed = known[name].enum;
      // An omitted optional written as null; an enum in the wrong case ("count", "desc").
      if (value[name] === null) { delete value[name]; changes.push(`null:${path}${name}`); continue; }
      if (allowed && typeof value[name] === 'string' && !allowed.includes(value[name])) {
        const same = allowed.find(item => item.toLowerCase() === value[name].trim().toLowerCase());
        if (same) { changes.push(`case:${path}${name}`); value[name] = same; }
      }
      walk(value[name], known[name], `${path}${name}.`, changes);
      continue;
    }
    if (schema.additionalProperties !== false) continue;
    // '"kind' is the key "kind" with a stray quote.
    const clean = name.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
    if (clean !== name && known[clean] && value[clean] === undefined) {
      value[clean] = value[name]; delete value[name]; changes.push(`key:${path}${clean}`);
      continue;
    }
    const garbled = !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
    // operation_type repeats operation. A garbled key or an unknown word holding nothing but a scalar says nothing the schema knows.
    const noise = empty(value[name]) || (name === 'operation_type' && value.operation !== undefined)
      || (typeof value[name] !== 'object' && (garbled || !MEANINGFUL.test(name)));
    if (noise) { delete value[name]; changes.push(`dropped:${path}${garbled ? '?' : name}`); }
  }
}

const headTable = ref => {
  const head = String(ref || '').split('->')[0].trim(), dot = head.lastIndexOf('.');
  return dot > 0 ? head.slice(0, dot) : '';
};

// Tables reached from `from` over many-to-one relationships (the compiler follows at most three).
function reaches(catalog, from, target) {
  let frontier = [key(from)];
  for (let depth = 0; depth < 3; depth++) {
    frontier = [...new Set(frontier.flatMap(name => catalog.relations.filter(relation => key(relation.fromTable) === name).map(relation => key(relation.toTable))))];
    if (frontier.includes(key(target))) return true;
  }
  return false;
}

// The table a contract (or an also[] part) without root is about, when its refs leave one choice.
function inferRoot(part, catalog) {
  if (!part || part.root) return null;
  const metrics = (part.measures || []).map(item => item.metric && catalogApi.metric(catalog, item.metric)?.table).filter(Boolean);
  const measured = [...new Set([...metrics, ...(part.measures || []).map(item => headTable(item.ref)).filter(Boolean)].map(key))];
  const listed = [...new Set((part.fields || []).map(headTable).filter(Boolean).map(key))];
  const others = [...(part.groupBy || []).map(item => item?.ref), ...(part.filters || []).map(item => item?.ref), part.output?.splitBy, part.sort?.by]
    .map(headTable).filter(Boolean).map(key);
  const tables = [...new Set([...measured, ...listed, ...others])];
  if (!tables.length || tables.some(name => !catalogApi.table(catalog, name))) return null;
  // Every other table must be a lookup of the root.
  const roots = tables.filter(name => tables.every(other => other === name || reaches(catalog, name, other)));
  if (roots.length !== 1) return null;
  const root = roots[0];
  // Measures are over the root's columns only.
  if (measured.length && (measured.length > 1 || measured[0] !== root)) return null;
  // "Số trạm theo tỉnh" as COUNT(*) grouped by the province's name names only the lookup: which records are
  // counted is not said. A measured or listed column of the table itself says it.
  // So does a path that starts at it ("T_BTS.OrganizationID->T_Organization.MNO"): paths start at the root.
  const starts = [...(part.groupBy || []), ...(part.filters || [])].some(item => String(item?.ref).includes('->') && key(headTable(item.ref)) === root);
  if (!measured.length && !listed.includes(root) && !starts && catalog.relations.some(relation => key(relation.toTable) === root)) return null;
  return catalogApi.table(catalog, root).tableName;
}

// The stored column a ref ends at, and the foreign key it came through ("" on the root's own
// column, null when the ref names the table without saying the key).
function identity(ref, catalog, rootName) {
  const [head, ...rest] = String(ref || '').split('->').map(part => part.trim());
  const dot = head.lastIndexOf('.');
  let table = dot > 0 ? head.slice(0, dot) : rootName, column = dot > 0 ? head.slice(dot + 1) : head;
  let via = dot > 0 && key(table) !== key(rootName) ? null : '';
  for (const next of rest) {
    const nextDot = next.lastIndexOf('.');
    const relation = catalogApi.foreignKey(catalog, table, column);
    via = `${key(table)}.${key(column)}`;
    if (nextDot > 0) { table = next.slice(0, nextDot); column = next.slice(nextDot + 1); }
    else if (relation) { table = relation.toTable; column = next; }
    else return null;
  }
  const known = catalogApi.column(catalog, table, column);
  return { column: `${key(table)}.${key(column)}`, via, type: known?.type || '' };
}
function sameColumn(a, b, catalog, rootA, rootB = rootA) {
  const left = identity(a, catalog, rootA), right = identity(b, catalog, rootB);
  if (!left || !right || left.column !== right.column) return false;
  // The root's own column and the same column behind one of its keys (a company and its parent) differ;
  // seen from two different roots they are the same one.
  return left.via === null || right.via === null || left.via === right.via || (key(rootA) !== key(rootB) && (!left.via || !right.via));
}

const EQUAL = new Set(['eq', 'period', 'in']);
const valuesOf = filter => (filter.values?.length ? filter.values : [filter.value]).filter(value => value !== undefined && value !== null && value !== '');

// Shortest part of the source text that holds both quotes.
function spanning(source, first, second) {
  const text = fold(source), a = fold(first), b = fold(second);
  if (!a || !b) return null;
  let best = null;
  for (let at = text.indexOf(a); at >= 0; at = text.indexOf(a, at + 1)) {
    for (let to = text.indexOf(b); to >= 0; to = text.indexOf(b, to + 1)) {
      const span = text.slice(Math.min(at, to), Math.max(at + a.length, to + b.length));
      if (span.length <= 200 && (!best || span.length < best.length)) best = span;
    }
  }
  return best;
}

// Equality filters on one column: the value the current question states replaces a carried one, a
// repeated value is written once, and two stated values ("Viettel và Mobifone") are one of either.
function mergeFilters(contract, catalog, { question = '', previousQuestion = '' } = {}) {
  const changes = [], kept = [];
  const filters = contract.filters || [];
  const same = (a, b) => sameColumn(a.ref, b.ref, catalog, contract.root);
  for (const filter of filters) {
    if (!EQUAL.has(filter.operator)) { kept.push(filter); continue; }
    if (filter.inherited && filters.some(other => other !== filter && !other.inherited && EQUAL.has(other.operator) && same(other, filter))) {
      changes.push(`replaced:${filter.ref}`); continue;
    }
    const twin = kept.find(other => EQUAL.has(other.operator) && same(other, filter));
    if (!twin) { kept.push(filter); continue; }
    const all = [...new Map([...valuesOf(twin), ...valuesOf(filter)].map(value => [fold(value), value])).values()];
    if (all.length === valuesOf(twin).length && all.length === valuesOf(filter).length) { changes.push(`repeated:${filter.ref}`); continue; }
    const type = identity(filter.ref, catalog, contract.root)?.type;
    const evidence = spanning(`${question}\n${twin.inherited || filter.inherited ? previousQuestion : ''}`, twin.evidence, filter.evidence);
    const nested = DATE_TYPES.has(type) && !disjoint(valuesOf(twin), valuesOf(filter));
    if (type === 'bit' || nested || !evidence || twin.operator === 'in' || filter.operator === 'in') { kept.push(filter); continue; }
    const { value, ...rest } = twin;
    kept[kept.indexOf(twin)] = { ...rest, operator: 'in', values: all, evidence };
    changes.push(`either:${filter.ref}`);
  }
  if (changes.length) contract.filters = kept;
  return changes;
}
function disjoint(first, second) {
  const a = first.map(dateRange), b = second.map(dateRange);
  return ![...a, ...b].includes(null) && a.every(left => b.every(right => left.to <= right.from || right.to <= left.from));
}

// The half-open range date filters on one column describe; null when they are something else.
function rangeOf(filters) {
  let from = null, to = null;
  const next = date => new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  for (const filter of filters) {
    const value = String(filter.value ?? '');
    if (['eq', 'period'].includes(filter.operator)) { const range = dateRange(value); if (!range) return null; from = range.from; to = range.to; continue; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) return null;
    if (filter.operator === 'gte') from = value; else if (filter.operator === 'gt') from = next(value);
    else if (filter.operator === 'lt') to = value; else if (filter.operator === 'lte') to = next(value); else return null;
  }
  return { from, to };
}

// "tuần rồi", "tháng trước", "7 ngày qua": the backend calendar's range on the date column the
// contract chose for those words. Only when the question names one period, as a whole.
function applyPeriods(contract, catalog, requestTime, question = '') {
  const changes = [];
  const periods = requestTime?.periods || [];
  if (periods.length !== 1 || !periods[0].exact || /\d{4}|\d{1,2}[-/]\d{1,2}/.test(String(question).replace(periods[0].words, ' '))) return changes;
  const period = periods[0], words = fold(period.words);
  const quotes = evidence => { const text = fold(evidence); return text.includes(words) || (text.length >= 3 && words.includes(text)); };
  for (const part of [contract, ...(contract.also || [])]) {
    const root = part.root || contract.root;
    const dated = (part.filters || []).filter(filter => !filter.inherited && quotes(filter.evidence)
      && DATE_TYPES.has(identity(filter.ref, catalog, root)?.type));
    if (!dated.length || !dated.every(filter => sameColumn(filter.ref, dated[0].ref, catalog, root))) continue;
    const range = rangeOf(dated);
    // One bound alone may be what was asked ("còn hạn hôm nay": end date from today on).
    if (!range?.from || !range.to || (range.from === period.from && range.to === period.to)) continue;
    const base = { ref: dated[0].ref, evidence: period.words };
    const at = part.filters.indexOf(dated[0]);
    part.filters = part.filters.filter(filter => !dated.includes(filter));
    part.filters.splice(at, 0, { ...base, operator: 'gte', value: period.from }, { ...base, operator: 'lt', value: period.to });
    changes.push({ ref: dated[0].ref, words: period.words, from: `${range.from}..${range.to}`, to: `${period.from}..${period.to}` });
  }
  return changes;
}

module.exports = { normalize, inferRoot, identity, sameColumn, mergeFilters, applyPeriods, rangeOf };
