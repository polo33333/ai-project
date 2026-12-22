'use strict';

// A name typed slightly wrong ("viettek", "phunogwf phú nhuận") is matched to the value the data holds.
// Two callers in contract_pipeline.js: a contract whose model already corrected the name (accept), and a
// query that found nothing because the name was kept as typed (suggest). A correction is only used when the
// stored value exists, the typed one does not, and one value is clearly the closest; it is always said in
// the answer. Anything less certain is asked. Codes and numbers are never corrected.
const SMALL_COLUMN = 500, MAX_CHOICES = 3;
const fold = value => String(value ?? '').normalize('NFC').toLocaleLowerCase('vi').replace(/\s+/g, ' ').trim();
const bare = value => fold(value).normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').normalize('NFC');
const marks = value => [...fold(value).replace(/đ/g, 'd\u0335').normalize('NFD').matchAll(/\p{M}/gu)].map(match => match[0]);
const words = value => String(value ?? '').trim().split(/\s+/).map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
// "12345/GP-SKHCN", "KA0021", "5G", "0312345678": another character is another record.
const isCode = value => /\d/.test(value) && (!/\s/.test(String(value).trim()) || /\d[^\s\d]|[^\s\d]\d/.test(value));
// ph and f sound the same ("mobiphone").
const sound = word => word.replace(/ph/g, 'f');
// Telex keys that did not become marks: "phunogwf", "nhuaanj".
const withoutTelex = word => word.replace(/w/g, '').replace(/(aa|ee|oo|dd)/g, pair => pair[0]).replace(/[sfrxj]$/, '');

// Letters added, dropped, replaced or swapped with their neighbour.
function distance(a, b) {
  const rows = [Array.from({ length: b.length + 1 }, (_, index) => index)];
  for (let i = 1; i <= a.length; i++) {
    rows[i] = [i];
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}

// The typed word lacks marks of the stored one ("nhuân" for "nhuận", "hoà" for "hòa"); "hưng" and "hùng" are two words.
function sameLetters(typed, stored) {
  const left = marks(stored);
  return marks(typed).every(mark => { const at = left.indexOf(mark); if (at < 0) return false; left.splice(at, 1); return true; });
}

function compareWord(typed, stored) {
  if (fold(typed) === fold(stored)) return { cost: 0, sure: true };
  const a = bare(typed), b = bare(stored);
  if (a === b) return { cost: 0.5, sure: sameLetters(typed, stored) };
  if (/\d/.test(a + b)) return null;
  const cost = Math.max(0.5, Math.min(...[a, withoutTelex(a)].filter(Boolean).map(word => distance(sound(word), sound(b)))));
  // One letter of a short word makes another word: "Tân Định" is not "Tân Bình".
  const length = Math.max(a.length, b.length);
  return { cost, sure: length >= 5 && cost <= Math.max(1, Math.floor(length / 4)) };
}

// How far two names are, or null when they are not the same name typed differently.
function compare(typed, stored) {
  const a = words(typed), b = words(stored);
  if (!a.length || !b.length || isCode(typed) || isCode(stored)) return null;
  const length = bare(typed).length;
  const limit = length < 4 ? 0.5 : Math.min(3, Math.max(1, Math.floor(length / 5)));
  let cost = 0, sure = true;
  if (a.length === b.length) {
    for (const [index, word] of a.entries()) {
      const result = compareWord(word, b[index]);
      if (!result) return null;
      cost += result.cost; sure &&= result.sure;
    }
  } else {
    const left = bare(a.join('')), right = bare(b.join(''));
    if (left.replace(/\D/g, '') !== right.replace(/\D/g, '')) return null;
    cost = left === right ? 0.5 : Math.max(0.5, distance(sound(left), sound(right)));
    sure = left === right;
  }
  return cost <= limit ? { cost, sure } : null;
}

const windows = (text, size) => {
  const all = words(text);
  return [...new Set([size, size - 1, size + 1].filter(count => count > 0 && count <= all.length)
    .flatMap(count => all.slice(0, all.length - count + 1).map((_, at) => all.slice(at, at + count).join(' '))))];
};
const closest = items => items.filter(Boolean).sort((a, b) => a.cost - b.cost)[0] || null;
// The words of `text` that are this value typed differently.
const typedAs = (value, text) => closest(windows(text, words(value).length).map(phrase => {
  const result = compare(phrase, value);
  return result && { ...result, phrase };
}));

const quote = name => `[${String(name).replaceAll(']', ']]')}]`;
const columnSql = target => ({ column: quote(target.column), table: `${quote(target.schemaName || 'dbo')}.${quote(target.table)}` });

// Stored values the typed text may mean: every value of a small column; of a large one (company names)
// those sharing the most pieces of it. read: async sql → rows, or null when the read failed.
async function storedValues(target, typed, read) {
  const { column, table } = columnSql(target);
  const list = rows => rows.map(row => row.v).filter(value => typeof value === 'string' && value.trim());
  const all = await read(`SELECT TOP ${SMALL_COLUMN + 1} ${column} AS [v] FROM ${table} WHERE ${column} IS NOT NULL GROUP BY ${column}`);
  if (!all) return null;
  if (all.length <= SMALL_COLUMN) return { small: true, values: list(all) };
  const text = bare(typed), count = Math.min(4, Math.floor(text.length / 4));
  if (count < 1) return null; // too short to look up: nothing is known about it
  const size = Math.ceil(text.length / count);
  const pieces = Array.from({ length: count }, (_, index) => text.slice(index * size, (index + 1) * size)).filter(piece => piece.trim().length >= 3)
    // Vietnamese_CI_AI ignores marks and case but keeps đ apart from d.
    .map(piece => `${column} COLLATE Vietnamese_CI_AI LIKE N'%${piece.replace(/[%_[]/g, char => `[${char}]`).replaceAll("'", "''").replace(/d/g, '_')}%'`);
  if (!pieces.length) return null;
  const rows = await read(`SELECT TOP 200 ${column} AS [v] FROM ${table} WHERE ${pieces.join(' OR ')} GROUP BY ${column}`
    + ` ORDER BY ${pieces.map(piece => `CASE WHEN ${piece} THEN 1 ELSE 0 END`).join(' + ')} DESC`);
  return rows && { small: false, values: list(rows) };
}

// { exists } the text is stored as typed; { match } one certain value; { choices } values to ask about; {} nothing close.
function nearest(typed, stored, { contains = false } = {}) {
  const text = fold(typed);
  if (stored.values.some(value => contains ? fold(value).includes(text) : fold(value) === text)) return { exists: true };
  const size = words(typed).length;
  const found = stored.values.filter(value => value.length <= 200).map(value => {
    const result = contains ? closest(windows(value, size).map(phrase => compare(typed, phrase))) : compare(typed, value);
    return result && { ...result, value };
  }).filter(Boolean).sort((a, b) => a.cost - b.cost);
  if (!found.length) return {};
  const best = found.filter(item => item.cost === found[0].cost);
  // Of a large column (names of companies and people) a value is only proposed.
  if (stored.small && !contains && best.length === 1 && best[0].sure) return { match: best[0].value };
  return { choices: found.filter(item => item.cost <= found[0].cost + 0.5).slice(0, MAX_CHOICES).map(item => item.value) };
}

const question = (typed, choices, value = typed) => ({
  clarify: choices.length === 1 ? `Mình chưa tìm thấy “${typed}” trong dữ liệu. Ý bạn là **${choices[0]}** phải không?`
    : `Mình chưa tìm thấy “${typed}” trong dữ liệu. Ý bạn là một trong các tên này: ${choices.map(item => `**${item}**`).join(', ')}?`,
  choices: choices.map(value => ({ label: value, value, replaces: typed })),
  // Kept with the turn, so the reply can be understood (conversation_context.js). value: the value the contract holds.
  ask: { typed, value, choices } });

// A filter whose value is not quoted from the question because the model corrected its spelling.
// → null (not such a case: the contract is rejected as before), { clarify, choices }, or { changes } to apply.
async function accept({ filter, column, source, read }) {
  if (filter.fromResult || !['eq', 'ne', 'in', 'notIn', 'contains'].includes(filter.operator || 'eq')) return null;
  const many = ['in', 'notIn'].includes(filter.operator), contains = filter.operator === 'contains';
  const values = many ? filter.values || [] : [filter.value];
  const quoted = Boolean(fold(filter.evidence)) && fold(source).includes(fold(filter.evidence));
  const text = quoted ? filter.evidence : source;
  const present = value => ` ${words(fold(text)).join(' ')} `.includes(` ${words(fold(value)).join(' ')} `);
  const asked = [], changes = [];
  for (const value of values) {
    if (present(value)) { asked.push(value); continue; }
    const typed = typeof value === 'string' && typedAs(value, text);
    if (!typed) return null;
    const stored = await storedValues(column, typed.phrase, read);
    if (!stored) return null;
    const holds = stored.values.some(item => contains ? fold(item).includes(fold(value)) : fold(item) === fold(value));
    const result = nearest(typed.phrase, stored, { contains });
    // Stored as typed (the model changed a name that is right), or a corrected name nothing holds.
    if (result.exists || !holds) return null;
    if (!(stored.small && (contains ? typed.sure : fold(result.match) === fold(value))))
      return question(typed.phrase, contains ? result.choices || [value] : [...new Set([value, ...(result.choices || [])])].slice(0, MAX_CHOICES), value);
    asked.push(typed.phrase); changes.push({ from: typed.phrase, to: value });
  }
  if (!changes.length || (!quoted && values.length > 1)) return null;
  return { changes, resolvedFrom: many ? asked : asked[0], evidence: quoted ? filter.evidence : changes[0].from };
}

// The value typed as it is matched nothing. { exists } also when nothing can be said about it.
async function suggest({ target, typed, read }) {
  if (isCode(typed)) return target.contains ? { exists: true } : {};
  const stored = await storedValues(target, typed, read);
  if (!stored) return { exists: true };
  const result = nearest(typed, stored, { contains: target.contains });
  return result.choices ? question(typed, result.choices) : result;
}

const notice = changes => {
  const seen = [...new Map(changes.map(item => [fold(item.from), item])).values()];
  return seen.length ? `Mình hiểu ${seen.map(item => `“${item.from}” là **${item.to}**`).join(', ')}.` : '';
};

module.exports = { accept, suggest, notice, compare, nearest, typedAs, storedValues, distance, isCode };
