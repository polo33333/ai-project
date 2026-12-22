'use strict';

// Does each number in a commentary stand with the row it belongs to? Live 22/12: "Vietnamobile
// thấp nhất với …", with a number of the table, but Mobifone's.
//
// Nothing here knows any wording: the names are the table's own row labels and the numbers its own
// cells. In each sentence every number is paired with the row name next to it (no closing comma or
// bracket between them, then the shorter distance), one number of a column per name. A number
// paired with another row's name, or left beside names that are all someone else's, is wrong. A
// sentence that names no row cannot be checked this way and is left to the caller's number check.
const APART = 50;         // cost of a comma, semicolon, colon or closing bracket between number and name
const UNPAIRED = 100;     // cost of leaving a number without a name
const MAX_NUMBERS = 10;   // per sentence, for the search below

const fold = text => String(text).normalize('NFC').toLocaleLowerCase('vi');
const wordChar = char => char !== undefined && /[\p{L}\p{N}]/u.test(char);
// Part of a longer word or number: "512" in "1.512", "Nam" in "Namibia".
const inside = (text, at, end) => wordChar(text[at - 1]) || wordChar(text[end])
  || (/\d/.test(text[at]) && /\d[.,]$/.test(text.slice(Math.max(0, at - 2), at))) || (/\d/.test(text[end - 1]) && /^[.,]\d/.test(text.slice(end, end + 2)));

function numbersIn(text) {
  return [...String(text).matchAll(/\d+(?:[.,]\d+)*/g)].map(match => {
    const token = match[0], decimal = /,\d{1,2}$/.test(token);
    const value = decimal ? Number(token.replace(/\./g, '').replace(',', '.')) : Number(token.replace(/[.,]/g, ''));
    return { token, value: String(value), start: match.index, end: match.index + token.length };
  });
}

// The ways a commentary may cite one stored number: as it is, or rounded.
const spellings = value => new Set([value.toFixed(2), value.toFixed(1), String(Math.round(value))].map(item => String(Math.abs(Number(item)))));

// The ways a row label may be written: as shown, and for a period also in its other date forms.
function labelForms(value, output, oneYear) {
  if (value === null || value === undefined || value === '') return [];
  const iso = value instanceof Date ? value.toISOString().slice(0, 10) : /^\d{4}-\d{2}-\d{2}/.test(String(value)) ? String(value).slice(0, 10) : null;
  // A label of punctuation only ("—") names nothing.
  if (!iso) return [String(value).trim()].filter(form => /[\p{L}\p{N}]/u.test(form));
  const [year, month, day] = iso.split('-'), m = String(Number(month)), d = String(Number(day));
  if (output.grain === 'year') return [year];
  if (output.grain === 'month') return [iso, `${day}/${month}/${year}`, `${month}/${year}`, `${m}/${year}`, `${year}-${month}`,
    `tháng ${m} năm ${year}`, `tháng ${month} năm ${year}`, ...(oneYear ? [`tháng ${m}`, `tháng ${month}`] : [])];
  return [iso, `${day}/${month}/${year}`, `${d}/${m}/${year}`, ...(oneYear ? [`${day}/${month}`, `${d}/${m}`] : [])];
}

// One entry per way of telling rows apart. A column with a different value in every row names the
// row by itself, and several of them (code and name) are one entry; otherwise each column counts.
function labelGroups(rows, outputs) {
  const columns = outputs.filter(item => !['measure', 'derived'].includes(item.kind) && rows.some(row => Object.hasOwn(row, item.alias)));
  const text = (row, column) => fold(row[column.alias] instanceof Date ? row[column.alias].toISOString() : row[column.alias] ?? '');
  const naming = columns.filter(column => new Set(rows.map(row => text(row, column))).size === rows.length);
  const build = list => {
    const forms = new Map(), unnamed = new Set(rows.map((_, index) => index));
    for (const column of list) {
      const years = new Set(rows.map(row => { const value = row[column.alias]; return (value instanceof Date ? value.toISOString() : String(value ?? '')).slice(0, 4); }));
      rows.forEach((row, index) => {
        for (const form of labelForms(row[column.alias], column, years.size === 1)) {
          const key = fold(form);
          if (!forms.has(key)) forms.set(key, new Set());
          forms.get(key).add(index); unnamed.delete(index);
        }
      });
    }
    return { forms: [...forms].sort((a, b) => b[0].length - a[0].length), unnamed };
  };
  return naming.length ? { single: true, groups: [build(naming)] } : { single: columns.length === 1, groups: columns.map(column => build([column])) };
}

// Row names in the text, longest first, so "Vinaphone Miền Nam" is not read as "Vinaphone".
function findNames(text, group, taken) {
  const folded = fold(text), found = [];
  for (const [form, rows] of group.forms) {
    for (let at = folded.indexOf(form); at >= 0; at = folded.indexOf(form, at + 1)) {
      const end = at + form.length;
      if (inside(folded, at, end) || taken.some(span => at < span.end && end > span.start)) continue;
      const span = { start: at, end, rows };
      taken.push(span); found.push(span);
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

function gap(text, left, right) {
  // A complete bracket and the comma of a decimal separate nothing: "2.500 (62,5%) vào tháng 02".
  const between = text.slice(left.end, right.start).replace(/\([^()]*\)/g, '').replace(/(\d),(?=\d)/g, '$1');
  // An opening bracket explains what is next to it: "Viettel (930)", "930 (Viettel)".
  return (between.match(/[,;:)]/g) || []).length * APART + between.length;
}

const owns = (name, number) => [...name.rows].some(row => number.rows.has(row));

// "Vinaphone và Mobifone lần lượt đạt 675 và 512": as many names in a run as numbers after (or before) it.
function listed(names, numbers) {
  const items = [...names.map(item => ({ item, name: true })), ...numbers.map(item => ({ item, name: false }))].sort((a, b) => a.item.start - b.item.start);
  const runs = [];
  for (const entry of items) { const last = runs.at(-1); if (last && last.name === entry.name) last.items.push(entry.item); else runs.push({ name: entry.name, items: [entry.item] }); }
  const settled = new Set();
  for (let index = 0; index + 1 < runs.length; index++) {
    const [first, second] = [runs[index], runs[index + 1]];
    if (first.items.length < 2 || first.items.length !== second.items.length) continue;
    const [heads, values] = first.name ? [first.items, second.items] : [second.items, first.items];
    if (heads.every((name, position) => owns(name, values[position]))) values.forEach(value => settled.add(value));
  }
  return settled;
}

// The cheapest way to give each number the name before or after it, or none.
function pair(text, names, numbers) {
  let best = { cost: Infinity, chosen: [] };
  const options = numbers.map(number => {
    const before = names.filter(name => name.end <= number.start).at(-1), after = names.find(name => name.start >= number.end);
    return [before && { name: before, cost: gap(text, before, number) }, after && { name: after, cost: gap(text, number, after) }, { name: null, cost: UNPAIRED }].filter(Boolean);
  });
  const search = (index, cost, chosen) => {
    if (cost >= best.cost) return;
    if (index === numbers.length) { best = { cost, chosen }; return; }
    for (const option of options[index]) {
      const clash = option.name && chosen.some((name, earlier) => name === option.name && numbers[earlier].column === numbers[index].column);
      if (!clash) search(index + 1, cost + option.cost, [...chosen, option.name]);
    }
  };
  search(0, 0, []);
  return best.chosen;
}

// → the numbers that stand with the wrong row: [{ token, name }]
function misplaced(text, rows, outputs = [], exempt = new Set()) {
  text = String(text).normalize('NFC');
  const { single, groups } = labelGroups(rows, outputs);
  if (!groups.length) return [];
  const columns = outputs.filter(item => ['measure', 'derived'].includes(item.kind)).map(item => item.alias);
  const taken = [], names = groups.map(group => findNames(text, group, single ? taken : [...taken]));
  const spans = names.flat();
  const numbers = numbersIn(text).filter(number => !exempt.has(number.value) && !spans.some(span => number.start < span.end && number.end > span.start))
    .flatMap(number => {
      const owners = new Set(); let column = null;
      for (const alias of columns) rows.forEach((row, index) => {
        const value = typeof row[alias] === 'string' && /^-?\d+(\.\d+)?$/.test(row[alias]) ? Number(row[alias]) : row[alias];
        if (typeof value === 'number' && spellings(value).has(number.value)) { owners.add(index); column ??= alias; }
      });
      return owners.size ? [{ ...number, rows: owners, column }] : [];
    });
  // A full stop inside a name or a number does not end a sentence.
  const ends = [...text.matchAll(/[.!?…]+(?=\s|$)/g)].filter(match => !spans.some(span => match.index >= span.start && match.index < span.end)).map(match => match.index);
  const sentence = item => ends.filter(end => end < item.start).length;
  const wrong = [];
  for (const at of new Set(numbers.map(sentence))) {
    const here = numbers.filter(item => sentence(item) === at).slice(0, MAX_NUMBERS);
    names.forEach((found, index) => {
      const near = found.filter(item => sentence(item) === at);
      if (!near.length) return;
      const settled = listed(near, here), open = here.filter(number => !settled.has(number));
      if (!single) {
        // Two-way tables ("4G: Viettel 9, Vinaphone 6"): one name covers several numbers, so either neighbour may own it.
        for (const number of open) {
          const beside = [near.filter(name => name.end <= number.start).at(-1), near.find(name => name.start >= number.end)].filter(Boolean);
          if (!beside.some(name => owns(name, number)) && [...number.rows].every(row => !groups[index].unnamed.has(row))) wrong.push({ token: number.token, name: text.slice(beside[0].start, beside[0].end) });
        }
        return;
      }
      pair(text, near, here).forEach((name, position) => {
        const number = here[position];
        if (settled.has(number) || (name && owns(name, number))) return;
        // The row without a name ("—") can only be described in words.
        if (!name && [...number.rows].some(row => groups[index].unnamed.has(row))) return;
        wrong.push({ token: number.token, name: name ? text.slice(name.start, name.end) : null });
      });
    });
  }
  return wrong;
}

module.exports = { misplaced, numbersIn };
