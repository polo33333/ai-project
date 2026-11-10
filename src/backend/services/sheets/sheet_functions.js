'use strict';
// SQL helpers for the spreadsheet tools. They are generic text and number tools: a pattern or format
// always arrives from the query, so nothing here knows about any particular kind of data.
const MAX_PATTERN = 500;
const patterns = new Map();
function compile(pattern, flags = 'u') {
  const source = String(pattern);
  if (source.length > MAX_PATTERN) throw new Error('Biểu thức chính quy quá dài.');
  const key = `${flags}/${source}`;
  let compiled = patterns.get(key);
  if (!compiled) {
    if (patterns.size > 200) patterns.clear();
    compiled = new RegExp(source, flags);
    patterns.set(key, compiled);
  }
  return compiled;
}
const text = value => (value === null || value === undefined ? null : String(value));
const insensitive = option => (String(option ?? '').toLowerCase().includes('i') ? 'iu' : 'u');

function regexpLike(value, pattern, option) {
  const input = text(value);
  return input === null || pattern === null ? null : (compile(pattern, insensitive(option)).test(input) ? 1 : 0);
}
// Counts cells where the extraction returns one match and leaves others behind.
let cellsWithSeveralMatches = 0;
function takeCellsWithSeveralMatches() {
  const count = cellsWithSeveralMatches;
  cellsWithSeveralMatches = 0;
  return count;
}
function regexpExtract(value, pattern, group = 0, option) {
  const input = text(value);
  if (input === null || pattern === null) return null;
  const match = input.match(compile(pattern, insensitive(option)));
  if (!match) return null;
  const distinct = new Set();
  for (const found of input.matchAll(compile(pattern, `g${insensitive(option)}`))) {
    distinct.add(found[0]);
    if (distinct.size > 1) { cellsWithSeveralMatches++; break; }
  }
  return match[Number(group) || 0] ?? null;
}
function regexpExtractAll(value, pattern, option) {
  const input = text(value);
  if (input === null || pattern === null) return null;
  const found = [...input.matchAll(compile(pattern, `g${insensitive(option)}`))].map(match => match[0]);
  return JSON.stringify([...new Set(found)]);
}
function regexpReplace(value, pattern, replacement, option) {
  const input = text(value);
  if (input === null || pattern === null) return null;
  return input.replace(compile(pattern, `g${insensitive(option)}`), String(replacement ?? ''));
}
function normText(value) {
  const input = text(value);
  if (input === null) return null;
  return input.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().replace(/\s+/g, ' ').trim();
}
function digitsOnly(value) {
  const input = text(value);
  return input === null ? null : input.replace(/\D+/g, '');
}
function stripZeros(value) {
  const input = text(value);
  if (input === null) return null;
  return input.trim().replace(/^0+(?=.)/, '');
}
function toNumber(value) {
  if (typeof value === 'number') return value;
  const input = text(value);
  if (input === null) return null;
  let body = input.trim();
  const negative = /^\(.*\)$/.test(body) || /^-/.test(body) || /-$/.test(body);
  body = body.replace(/^\(|\)$/g, '').replace(/^-|-$/g, '').replace(/(?<=\d)\s+(?=\d)/g, '').trim();
  // A currency or unit may stand apart from the number or be a symbol; "A12B" stays a code, not 12.
  const number_ = body.match(/^(?:[^\d\s.,-]{1,4}\s+|[$€£¥₫])?([\d.,]+)(?:\s+[^\d\s.,-]{1,4}|[đ₫$€£¥%])?$/u);
  if (!number_ || !/\d/.test(number_[1])) return null;
  body = number_[1];
  const dots = (body.match(/\./g) || []).length, commas = (body.match(/,/g) || []).length;
  let plain;
  if (dots && commas) {
    const decimal = body.lastIndexOf('.') > body.lastIndexOf(',') ? '.' : ',';
    plain = body.split(decimal === '.' ? ',' : '.').join('').replace(decimal, '.');
  } else if (dots + commas > 1) plain = body.replace(/[.,]/g, '');
  else if (dots + commas === 1) {
    const [whole, fraction] = body.split(/[.,]/);
    // One separator followed by exactly three digits is a thousands group in everyday invoices.
    plain = fraction.length === 3 && whole.length >= 1 && whole !== '0' ? whole + fraction : `${whole}.${fraction}`;
  } else plain = body;
  const number = Number(plain);
  if (!Number.isFinite(number)) return null;
  return negative ? -number : number;
}
const pad = (value, width = 2) => String(value).padStart(width, '0');
function validDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? `${pad(year, 4)}-${pad(month)}-${pad(day)}` : null;
}
function toDate(value, format) {
  const input = text(value);
  if (input === null) return null;
  const trimmed = input.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso && !format) return validDate(+iso[1], +iso[2], +iso[3]);
  const order = String(format || 'dd/mm/yyyy').toLowerCase().match(/d+|m+|y+/g) || [];
  const parts = trimmed.match(/\d+/g);
  if (!parts || parts.length < order.length) return null;
  const pick = letter => Number(parts[order.findIndex(token => token[0] === letter)]);
  let year = pick('y');
  if (year < 100) year += year < 70 ? 2000 : 1900;
  return validDate(year, pick('m'), pick('d'));
}
// Describes what a value looks like: letters become A, digits 9, everything else stays.
function textShape(value) {
  const input = text(value);
  if (input === null) return null;
  const shape = input.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\p{L}/gu, 'A').replace(/\p{N}/gu, '9');
  return shape.length > 40 ? `${shape.slice(0, 40)}…` : shape;
}

const FUNCTIONS = {
  regexp_like: regexpLike, regexp_extract: regexpExtract, regexp_extract_all: regexpExtractAll, regexp_replace: regexpReplace,
  norm_text: normText, digits_only: digitsOnly, strip_zeros: stripZeros, to_number: toNumber, to_date: toDate, text_shape: textShape };

function register(db) {
  for (const [name, implementation] of Object.entries(FUNCTIONS)) db.function(name, { deterministic: true, varargs: true }, implementation);
  // Enables `value REGEXP 'pattern'`; SQLite passes the pattern first.
  db.function('regexp', { deterministic: true }, (pattern, value) => regexpLike(value, pattern));
}

const BUILT_IN = ['abs', 'avg', 'ceil', 'ceiling', 'char', 'coalesce', 'concat', 'concat_ws', 'count', 'cume_dist', 'date', 'datetime', 'dense_rank', 'exp', 'first_value', 'floor', 'glob', 'group_concat', 'hex', 'ifnull', 'iif', 'instr', 'json', 'json_array', 'json_array_length', 'json_each', 'json_extract', 'json_group_array', 'json_group_object', 'json_object', 'json_quote', 'json_tree', 'json_type', 'json_valid', 'julianday', 'lag', 'last_value', 'lead', 'length', 'like', 'likely', 'ln', 'log', 'log10', 'log2', 'lower', 'ltrim', 'max', 'min', 'mod', 'nth_value', 'ntile', 'nullif', 'percent_rank', 'pow', 'power', 'quote', 'rank', 'replace', 'round', 'row_number', 'rtrim', 'sign', 'sqrt', 'strftime', 'string_agg', 'substr', 'substring', 'sum', 'time', 'timediff', 'total', 'trim', 'trunc', 'typeof', 'unicode', 'unixepoch', 'unlikely', 'upper'];
const ALLOWED_FUNCTIONS = new Set([...BUILT_IN, ...Object.keys(FUNCTIONS), 'regexp']);

module.exports = { register, takeCellsWithSeveralMatches, ALLOWED_FUNCTIONS, normText, digitsOnly, stripZeros, toNumber, toDate, textShape, regexpExtract, regexpExtractAll };
