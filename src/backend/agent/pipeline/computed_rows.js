'use strict';

// The second half of a query that uses a computed column (query_compiler `post`):
// the SQL read the source values (c0, c1, ...); this computes each row's value,
// then filters, groups, aggregates, sorts and limits the way the SQL would have,
// so the rows carry the compiler's output aliases like any other result.
const computedColumns = require('../../services/computed_columns');

const ROUND = 1e6;
const round = value => typeof value === 'number' ? Math.round(value * ROUND) / ROUND : value;
const plain = value => value instanceof Date ? value.toISOString() : value;

// SQL Server order: NULL is the smallest value.
function compare(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  const [x, y] = [plain(a), plain(b)];
  if (typeof x === 'number' && typeof y === 'number') return x - y;
  return String(x).localeCompare(String(y), 'vi');
}

function aggregate(item, values) {
  if (item.star) return values.length;
  const present = values.filter(value => value !== null && value !== undefined);
  if (item.aggregation === 'COUNT') return item.distinct ? new Set(present.map(plain)).size : present.length;
  if (!present.length) return null;
  const numbers = present.map(Number);
  if (item.aggregation === 'SUM') return round(numbers.reduce((sum, value) => sum + value, 0));
  if (item.aggregation === 'AVG') return round(numbers.reduce((sum, value) => sum + value, 0) / numbers.length);
  if (item.aggregation === 'MIN') return round(present.reduce((min, value) => compare(value, min) < 0 ? value : min));
  if (item.aggregation === 'MAX') return round(present.reduce((max, value) => compare(value, max) > 0 ? value : max));
  return null;
}

const TESTS = { gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b };

// Returns { rows, scanned, truncated, unreadable }: unreadable counts read rows
// whose computed value could not be read (null) although its sources were not empty.
function apply(post, rawRows) {
  const truncated = rawRows.length > post.cap;
  const scanned = rawRows.slice(0, post.cap);
  const unreadableRows = new Set();
  const value = (spec, row) => {
    if (!spec.computed) return row[spec.raw];
    const sources = spec.raws.map(alias => row[alias]);
    const result = computedColumns.compute(spec.computed, sources);
    if (result === null && sources.some(source => source !== null && source !== undefined && String(source).trim() !== '')) unreadableRows.add(row);
    return result;
  };
  let rows = scanned.filter(row => post.filters.every(filter => {
    const computed = value(filter, row);
    if (filter.operator === 'isNull') return computed === null;
    if (filter.operator === 'notNull') return computed !== null;
    return computed !== null && TESTS[filter.operator](computed, filter.value);
  }));
  if (post.mode === 'aggregate') {
    const groups = new Map();
    for (const row of rows) {
      const key = JSON.stringify(post.groups.map(group => plain(row[group.raw]) ?? null));
      if (!groups.has(key)) groups.set(key, { row, members: [] });
      groups.get(key).members.push(row);
    }
    // No grouping: one row even when nothing matched (COUNT 0, SUM NULL), as in SQL.
    if (!post.groups.length && !groups.size) groups.set('[]', { row: {}, members: [] });
    rows = [...groups.values()].map(({ row, members }) => ({
      ...Object.fromEntries(post.groups.map(group => [group.alias, row[group.raw] ?? null])),
      ...Object.fromEntries(post.measures.map(item => [item.alias, aggregate(item, item.star ? members : members.map(member => value(item, member)))]))
    }));
    if (post.sort) rows.sort((a, b) => (post.sort.direction === 'ASC' ? 1 : -1) * compare(a[post.sort.alias], b[post.sort.alias]));
    else if (post.groups.length) rows.sort((a, b) => post.groups.reduce((order, group) => order || compare(a[group.alias], b[group.alias]), 0));
  } else {
    const keyed = rows.map(row => ({ sortValue: post.sort ? round(value(post.sort, row)) : null,
      out: Object.fromEntries(post.fields.map(field => [field.alias, round(value(field, row))])) }));
    if (post.sort) keyed.sort((a, b) => (post.sort.direction === 'ASC' ? 1 : -1) * compare(a.sortValue, b.sortValue));
    rows = keyed.map(item => item.out);
  }
  // Every computed value of the read rows, so the unreadable count covers rows a filter dropped too.
  for (const row of scanned) for (const spec of [...post.filters, ...post.fields, ...post.measures]) if (spec.computed) value(spec, row);
  return { rows: post.limit ? rows.slice(0, post.limit) : rows, scanned: scanned.length, truncated, unreadable: unreadableRows.size };
}

module.exports = { apply };
