'use strict';

// What the question names is looked up in the data before the plan is made (no model call), and the model is
// told where it stands. Live 20/12: "chi tiết 12345/GP-SKHCN" was searched among certificates, then among amateur
// licences, before the telecom licence that holds it; 1/12 "5g" of a question was dropped without a word.
//   codes   "12345/GP-SKHCN", "HCMABC36": looked up in every number/code column the asker may read.
//   names   "Viettel", "4G", "Phường Phú Nhuận": the values of the small text columns, read once and kept.
// No list of words is written here: codes are recognised by their form, names by being stored values.
const catalogApi = require('./query_catalog');
const coverage = require('./coverage');
const key = catalogApi.key;
const SMALL_COLUMN = 500, MAX_VALUE = 80, MAX_INDEXED_TABLES = 40, PARALLEL = 4;
const FRESH_MS = 30 * 60 * 1000, KEPT_MS = 12 * 60 * 60 * 1000, FIRST_WAIT_MS = 1500;
const words = value => String(value ?? '').normalize('NFC').toLocaleLowerCase('vi').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const plain = value => words(value).join(' ');
const holds = (text, part) => ` ${text} `.includes(` ${part} `);
const quote = name => `[${String(name).replaceAll(']', ']]')}]`;
const literal = value => `N'${String(value).replaceAll("'", "''")}'`;
const isText = column => /char|text/.test(column.type) && !column.computed && !column.pk;
// Who wrote the row, and free text: their values are not names a question asks by.
const isAside = column => /^(create|update|modif|delet|insert)/i.test(column.name) || /(note|remark|description|comment|address|url)$|^(note|address)_?/i.test(column.name);
const isCodeColumn = column => isText(column) && !isAside(column) && (/(no|code|number)$/i.test(column.name) || /^(số|mã) /i.test(column.label));

async function pooled(items, run) {
  const queue = [...items], results = [];
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => { while (queue.length) results.push(await run(queue.shift())); }));
  return results;
}

// Every table the asker may read, not only those retrieval chose: a code tells which table is meant.
function wholeCatalog(selection, catalog) {
  const names = (selection.tableDirectory || []).map(item => item.tableName);
  return names.length && names.length <= MAX_INDEXED_TABLES ? catalogApi.build({ ...selection, selectedTables: names }) : catalog;
}

// ── codes ──────────────────────────────────────────────────────────────────────
const DATE_OR_NUMBER = /^(\d{1,4}([/.-]\d{1,4}){1,2}|\d{1,3}([.,]\d{3})+([.,]\d+)?|\d+[.,]\d+%?|\d{1,4})$/;
function codesOf(question) {
  return [...new Set(String(question).split(/\s+/).map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(word => word.length >= 5 && word.length <= 60 && /\d/.test(word) && (/[^\d]/.test(word) || word.length >= 6) && !DATE_OR_NUMBER.test(word)))].slice(0, 3);
}

// [{ words, value, refs, code: true }] for the codes found; one read per ten columns.
async function findCodes(question, whole, read) {
  const codes = codesOf(question);
  if (!codes.length) return [];
  const columns = [...whole.tables.values()].flatMap(table => [...table.columns.values()].filter(isCodeColumn).map(column => ({ table, column, ref: `${table.tableName}.${column.name}` })));
  const branches = codes.flatMap((code, c) => columns.map(({ table, column }, at) =>
    `SELECT TOP 1 '${c}:${at}' AS [k], ${quote(column.name)} AS [v] FROM ${quote(table.schemaName)}.${quote(table.tableName)} WHERE ${quote(column.name)} = ${literal(code)}`));
  const groups = Array.from({ length: Math.ceil(branches.length / 10) }, (_, index) => branches.slice(index * 10, (index + 1) * 10));
  const rows = (await pooled(groups, group => read(group.join(' UNION ALL ')))).flatMap(result => result || []);
  return codes.flatMap((code, c) => {
    const hits = rows.filter(row => String(row.k).startsWith(`${c}:`)).map(row => ({ at: Number(String(row.k).split(':')[1]), value: row.v })).sort((a, b) => a.at - b.at);
    return hits.length ? [{ words: code, value: String(hits[0].value), refs: hits.map(hit => columns[hit.at].ref), code: true }] : [];
  });
}

// ── names ──────────────────────────────────────────────────────────────────────
// A lookup table that several different keys lead to (wards, technologies, statuses in one table): its values
// are read through each key, so the model learns which key holds the name.
function sharedLookups(whole) {
  const sources = new Map();
  for (const relation of whole.relations) {
    if (!sources.has(key(relation.toTable))) sources.set(key(relation.toTable), new Set());
    sources.get(key(relation.toTable)).add(key(relation.pairs[0].source));
  }
  return new Set([...sources].filter(([, keys]) => keys.size > 1).map(([name]) => name));
}

async function readValues(whole, read, execute) {
  const shared = sharedLookups(whole), entries = [];
  const tables = [...whole.tables.values()].filter(table => !shared.has(key(table.tableName)));
  let failed = 0;
  await pooled(tables, async table => {
    const from = `${quote(table.schemaName)}.${quote(table.tableName)}`;
    const columns = [...table.columns.values()].filter(column => isText(column) && !isAside(column));
    if (!columns.length) return;
    // Only what can be a name counts: phone numbers, coordinates, e-mail addresses and long texts are not read at all.
    const nameOf = column => `CASE WHEN ${quote(column.name)} LIKE N'%[a-z]%' AND ${quote(column.name)} NOT LIKE N'%@%' AND LEN(${quote(column.name)}) <= ${MAX_VALUE} THEN ${quote(column.name)} END`;
    const sizes = (await read(`SELECT ${columns.map((column, at) => `COUNT(DISTINCT ${nameOf(column)}) AS [n${at}]`).join(', ')} FROM ${from}`))?.[0];
    if (!sizes) { failed++; return; }
    for (const [at, column] of columns.entries()) {
      if (sizes[`n${at}`] < 2 || sizes[`n${at}`] > SMALL_COLUMN) continue;
      const rows = await read(`SELECT TOP ${SMALL_COLUMN} ${quote(column.name)} AS [v] FROM ${from} WHERE ${nameOf(column)} IS NOT NULL GROUP BY ${quote(column.name)}`);
      if (!rows) { failed++; continue; }
      entries.push({ ref: `${table.tableName}.${column.name}`, values: rows.map(row => row.v) });
    }
  });
  await pooled([...new Set(whole.relations.filter(item => item.display && shared.has(key(item.toTable))).map(item => item.fromTable))], async name => {
    const only = { ...whole, relations: whole.relations.filter(item => item.fromTable === name && shared.has(key(item.toTable))) };
    const byRef = new Map();
    for (const term of await coverage.lookupTerms(name, only, execute)) byRef.set(term.ref, [...(byRef.get(term.ref) || []), term.value]);
    for (const [ref, values] of byRef) entries.push({ ref, values });
  });
  return { entries, failed };
}

// words → [{ value, ref, part }]. part: the words leave out the kind of thing most values of the column start
// with ("phú nhuận" for "Phường Phú Nhuận").
function indexOf(entries) {
  const index = new Map();
  const add = (text, item) => { if (!index.has(text)) index.set(text, []); index.get(text).push(item); };
  for (const { ref, values } of entries) {
    const names = [...new Set(values.filter(value => typeof value === 'string' && value.length <= MAX_VALUE && /\p{L}/u.test(value)))].map(value => ({ value, parts: words(value) }));
    const heads = new Map();
    for (const { parts } of names) if (parts.length > 1) heads.set(parts[0], (heads.get(parts[0]) || 0) + 1);
    for (const { value, parts } of names) {
      if (!parts.length) continue;
      add(parts.join(' '), { value, ref, part: false });
      if (parts.length > 2 && heads.get(parts[0]) >= Math.max(5, names.length * 0.3)) add(parts.slice(1).join(' '), { value, ref, part: true });
    }
  }
  return index;
}

// One index per source and access; a stale one is used while it is read again.
const indexes = new Map();
function nameIndex(whole, scope, read, execute) {
  const id = JSON.stringify([whole.dbSourceId, scope, [...whole.tables.keys()].sort()]);
  let entry = indexes.get(id);
  if (entry && Date.now() - entry.at > KEPT_MS) { indexes.delete(id); entry = null; }
  if (!entry) { entry = { at: 0, index: null, loading: null }; indexes.set(id, entry); while (indexes.size > 50) indexes.delete(indexes.keys().next().value); }
  if (!entry.loading && Date.now() - entry.at > FRESH_MS) {
    entry.loading = readValues(whole, read, execute).then(({ entries, failed }) => {
      if (entries.length) { entry.index = indexOf(entries); entry.at = failed ? Date.now() - FRESH_MS + 60 * 1000 : Date.now(); }
    }).catch(() => { /* the source does not answer: the question goes on without it */ }).finally(() => { entry.loading = null; });
  }
  return entry;
}

const labelsOf = whole => [...whole.tables.values()].flatMap(table => [table.label, ...(table.aliases || []), ...[...table.columns.values()].map(column => column.label)])
  .concat(whole.relations.map(relation => relation.role)).flatMap(label => String(label || '').split(/[/(),;]/)).map(plain).filter(Boolean);

// The longest stored names in the question, left to right. Words that are only the name of a table or column
// ("giấy phép viễn thông", "doanh nghiệp") are not a value, and neither is one everyday word ("khác").
function findNames(question, index, whole) {
  const labels = [...new Set(labelsOf(whole))], vocabulary = new Set(labels.flatMap(label => label.split(' ')));
  const text = words(question), covered = new Set();
  const known = new Set(labels);
  for (let at = 0; at < text.length; at++) for (let size = Math.min(8, text.length - at); size > 0; size--) {
    if (known.has(text.slice(at, at + size).join(' '))) { for (let i = at; i < at + size; i++) covered.add(i); break; }
  }
  const found = [];
  for (let at = 0; at < text.length; at++) for (let size = Math.min(12, text.length - at); size > 0; size--) {
    const phrase = text.slice(at, at + size).join(' '), hits = index.get(phrase);
    if (!hits) continue;
    const everyday = size === 1 && !/\d/.test(phrase) && (phrase.length < 4 || vocabulary.has(phrase));
    if (!everyday && !Array.from({ length: size }, (_, i) => at + i).every(i => covered.has(i))) {
      const full = hits.filter(hit => !hit.part), chosen = full.length ? full : hits;
      found.push({ words: phrase, value: chosen[0].value, refs: [...new Set(chosen.filter(hit => plain(hit.value) === plain(chosen[0].value)).map(hit => hit.ref))], part: !full.length });
    }
    at += size - 1;
    break;
  }
  return [...new Map(found.map(item => [item.words, item])).values()].slice(0, 6);
}

const tableOf = ref => ref.split('->')[0].split('.')[0];

// Starts both lookups. ready(): what is known now (codes always, names within the wait); later(): once the model
// has answered, the names are there even on the first question after a start.
function start({ question, selection, catalog, scope, read, execute, step }) {
  const whole = wholeCatalog(selection, catalog);
  const entry = nameIndex(whole, scope, read, execute);
  let codes = [];
  const reading = findCodes(question, whole, read).then(found => { codes = found; }).catch(() => {});
  const gather = () => {
    const names = entry.index ? findNames(question, entry.index, whole) : [];
    const order = [...catalog.tables.keys()], rank = ref => { const at = order.indexOf(key(tableOf(ref))); return at < 0 ? order.length : at; };
    return [...codes, ...names.filter(name => !codes.some(code => plain(code.words).includes(name.words)))]
      .map(item => ({ ...item, refs: [...item.refs].sort((a, b) => rank(a) - rank(b)) }));
  };
  return { async ready() {
    const started = Date.now();
    let timer;
    await Promise.all([reading, entry.index || !entry.loading ? null : Promise.race([entry.loading, new Promise(done => { timer = setTimeout(done, FIRST_WAIT_MS); })])]);
    clearTimeout(timer);
    const found = gather();
    if (found.length) step('V2_DATA_FOUND', { found: found.map(({ words: text, refs, part, code }) => ({ words: text, refs: refs.slice(0, 4), ...(part ? { part } : {}), ...(code ? { code } : {}) })), waitedMs: Date.now() - started });
    return found;
  }, async later() { if (!entry.index && entry.loading) await entry.loading; return gather(); } };
}

// Only sent when something was found: other questions keep the same prompt.
function prompt(found) {
  if (!found.length) return '';
  return `FOUND IN DATA (the backend looked words of QUESTION up; words, stored value, columns that hold it): ${JSON.stringify(found.map(item => ({ words: item.words, value: item.value, columns: item.refs.slice(0, 4) })))}\n`
    + 'A filter for these words uses one of these columns and this value, from the root QUESTION asks about.\n';
}

// ── after the plan ─────────────────────────────────────────────────────────────
const partsOf = contract => [contract, ...(contract.also || [])];
const lastColumn = ref => String(ref).split('->').pop().split('.').pop().trim();
// "T_BTSTechnology.TechnologyID->M_Master.Name" and "…->Name" end in the same column of the same key.
const sameRef = (ref, stored) => key(lastColumn(ref)) === key(lastColumn(stored))
  && (stored.includes('->') ? key(ref).includes(key(stored.split('->')[0].split('.').pop())) : key(ref).includes(key(stored)) || !String(ref).includes('.'));

// Found names the contract says nothing about: not a filter, a grouping, its table, or words it set aside.
function unused(contract, found, whole) {
  if (contract.kind !== 'data') return [];
  const filters = partsOf(contract).flatMap(part => part.filters || []);
  const texts = [...filters.map(filter => [filter.evidence, filter.value, ...(filter.values || []), filter.resolvedFrom].join(' ')),
    ...(contract.ignoredTerms || []), ...(contract.unavailable || []).flatMap(item => [item.term, item.evidence]),
    ...partsOf(contract).map(part => part.root && catalogApi.table(whole, part.root)?.label)].map(plain).filter(Boolean);
  const grouped = [...partsOf(contract), ...(contract.breakdowns || [])].flatMap(part => part.groupBy || []).map(item => item.ref);
  return found.filter(item => !item.part && !item.code && !texts.some(text => holds(text, item.words) || holds(text, plain(item.value)))
    && !filters.some(filter => plain(filter.value) && holds(item.words, plain(filter.value)))
    && !grouped.some(ref => item.refs.some(stored => sameRef(ref, stored))));
}

// A code filtered on a column that does not hold it, while another one does.
// → null, { moved } when the plan was only "the record with this code" (nothing else to lose), or { wrong }.
function placeCodes(contract, found) {
  if (contract.kind !== 'data') return null;
  for (const item of found.filter(entry => entry.code)) {
    const filters = (contract.filters || []).filter(filter => plain(filter.value) === plain(item.words));
    if (!filters.length || filters.some(filter => item.refs.some(ref => sameRef(filter.ref.includes('.') ? filter.ref : `${contract.root}.${filter.ref}`, ref)))) continue;
    if (item.refs.length === 1 && contract.filters.length === 1 && contract.operation !== 'aggregate' && !contract.also?.length) {
      const from = filters[0].ref;
      Object.assign(contract, { root: tableOf(item.refs[0]), operation: 'list', filters: [{ ref: item.refs[0], operator: 'eq', value: item.value, evidence: filters[0].evidence || item.words }] });
      for (const name of ['fields', 'groupBy', 'sort', 'limit', 'breakdowns']) delete contract[name];
      return { moved: { from, to: item.refs[0] } };
    }
    return { wrong: { words: item.words, used: filters[0].ref, refs: item.refs } };
  }
  return null;
}

module.exports = { start, prompt, unused, placeCodes, codesOf, findCodes, findNames, indexOf, wholeCatalog, indexes };
