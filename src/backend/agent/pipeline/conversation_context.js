'use strict';

// What the last request was limited to, and what the next question does with it.
//
// Each limit of the last request is one numbered condition: a filter ("Nhà mạng = Viettel"), the one item a
// ranking answered with ("phường nào có nhiều trạm nhất?" → Phường Sài Gòn), or a name the backend asked about
// ("Ý bạn là X phải không?"). The model states for every one of them whether the question keeps, replaces or
// drops it (contract.context). That is a matter of meaning, so no wording is listed here; the code checks that
// every condition was decided, writes the kept ones into the contract, and says in the answer when a figure is
// no longer limited to what the user was looking at.
const catalogApi = require('./query_catalog');
const normalizer = require('./contract_normalize');
const key = catalogApi.key;
const fold = value => String(value ?? '').normalize('NFC').toLocaleLowerCase('vi').replace(/\s+/g, ' ').trim();
const MAX_CELL = 80; // the turn log cuts longer cells: a cut name matches nothing
const MAX_CONDITIONS = 8;
const RANGE = ['gte', 'gt', 'lt', 'lte'], EXACT = ['eq', 'in'];
const USES = ['keep', 'replace', 'drop'];
const valuesOf = filter => filter.values?.length ? filter.values : filter.value === undefined || filter.value === null ? [] : [filter.value];
const withTable = (ref, root) => String(ref).split('->')[0].includes('.') || !root ? String(ref) : `${root}.${ref}`;

// What a turn that asks about a name keeps. value: the value in the contract; typed: the user's words for it.
const keepAsk = ({ question, typed, value, choices }) => ({ question, typed, value: value ?? typed, choices });

// ── the conditions of the last request ─────────────────────────────────────────
// The one item the last turn answered with, or null.
function namedItem(turn) {
  const contract = turn?.contract, result = turn?.result;
  if (contract?.kind !== 'data' || (contract.operation || (contract.measures?.length ? 'aggregate' : '')) !== 'aggregate' || contract.limit !== 1 || contract.groupBy?.length !== 1 || contract.groupBy[0].grain) return null;
  const item = result?.rowCount === 1 ? result.preview?.[0]?.[0] : null; // the group column comes first
  if (typeof item !== 'string' || !item.trim() || item.length >= MAX_CELL) return null;
  return { item, label: result.columns?.[0] || '', ref: contract.groupBy[0].ref };
}

// turns: the recent turns, oldest first; previous: the last contract when no turn is kept.
// → { conditions, root, contract, ask }, or null when the last request was not limited to anything.
function read(turns = [], previous = null) {
  const last = turns.at(-1), turn = [...turns].reverse().find(item => item?.contract?.root) || (previous?.contract?.root ? previous : null);
  if (!turn) return null;
  const { contract } = turn, root = contract.root;
  const open = last === turn && turn.ask?.question && turn.ask.typed && turn.ask.choices?.length ? turn.ask : null;
  const asked = value => open && [open.value, open.typed].some(item => fold(item) === fold(value));
  const conditions = [];
  for (const filter of contract.filters || []) {
    // "from … to …" on one column is one condition.
    const range = RANGE.includes(filter.operator) && conditions.find(item => RANGE.includes(item.filters[0].operator) && key(item.ref) === key(withTable(filter.ref, root)));
    if (range) { range.filters.push(filter); continue; }
    conditions.push({ ref: withTable(filter.ref, root), filters: [filter], ...(valuesOf(filter).some(asked) ? { options: open.choices } : {}) });
  }
  if (open && !conditions.some(item => item.options)) conditions.push({ ref: null, filters: [], options: open.choices });
  const item = open ? null : namedItem(turn);
  if (item) conditions.push({ ref: withTable(item.ref, root), item: item.item, label: item.label, filters: [{ ref: withTable(item.ref, root), operator: 'eq', value: item.item, fromResult: true }] });
  const numbered = conditions.slice(0, MAX_CONDITIONS).map((condition, index) => ({ n: index + 1, ...condition }));
  return numbered.length ? { conditions: numbered, root, contract, ask: open } : null;
}

const SIGN = { eq: '=', in: '=', ne: '≠', notIn: '≠', contains: 'chứa', period: '=', gte: '>=', gt: '>', lt: '<', lte: '<=', isNull: 'trống', notNull: 'có giá trị' };
function labelOf(condition, state, catalog) {
  if (condition.label) return condition.label;
  if (!condition.ref) return 'Tên';
  const parts = condition.ref.split('->'), leaf = parts.at(-1);
  let table = parts[0].split('.')[0];
  for (const part of parts.slice(0, -1)) table = catalogApi.foreignKey(catalog, part.includes('.') ? part.split('.')[0] : table, part.split('.').pop())?.toTable || table;
  if (leaf.includes('.')) table = leaf.split('.')[0];
  const relation = parts.length > 1 ? catalogApi.foreignKey(catalog, parts.at(-2).includes('.') ? parts.at(-2).split('.')[0] : state.root, parts.at(-2).split('.').pop()) : null;
  const column = catalogApi.column(catalog, table, leaf.split('.').pop());
  // The display column of a lookup is known by what the key means ("Phường/xã"), not as "Tên danh mục".
  return (relation?.role && key(relation.display) === key(leaf.split('.').pop()) ? relation.role : column?.label) || leaf.split('.').pop();
}
const textOf = (condition, state, catalog) => `${labelOf(condition, state, catalog)} ${condition.filters.length
  ? condition.filters.map(filter => [SIGN[filter.operator] || filter.operator, valuesOf(filter).join(', ')].filter(Boolean).join(' ')).join(', ') : `= ${state.ask?.typed || ''}`}`;

// ── the model's part ───────────────────────────────────────────────────────────
// Only sent when the last request was limited to something: other requests keep the same prompt and definition.
function prompt(state, catalog) {
  const listed = state.conditions.map(condition => ({ n: condition.n, condition: textOf(condition, state, catalog), ...(condition.item ? { from: 'the item the last answer named' } : {}),
    ...(condition.options ? { notFound: true, options: condition.options.map((name, index) => ({ option: index + 1, name })) } : {}) }));
  const unknown = state.conditions.find(condition => condition.options);
  return `CONTEXT (what the last request was limited to): ${JSON.stringify(listed)}\n`
    + 'With kind=data set context: one entry {n, use} for every condition, decided from the meaning of QUESTION, whatever its wording:\n'
    + '- use="keep": QUESTION goes on within it and names nothing in its place. So does a QUESTION that names no subject of its own and only says how to look at the last answer: a breakdown or a list by something else, details, other figures, a chart, a file. Write no filter for it, the backend adds it.\n'
    + '- use="replace": QUESTION gives another value in its place. Write that filter.\n'
    + '- use="drop": QUESTION itself leaves it. Quote in evidence the words that do: they rank or compare all of them, ask for all of them, or name another subject. A new way to look at the figures (by something else, a list, a chart) is not such a word: then use="keep".\n'
    + (unknown ? `The last request ${JSON.stringify(state.ask.question)} was not run: the backend asked the user which name condition ${unknown.n} means, and QUESTION is most likely the reply:\n`
      + `- It accepts the suggestion or picks an option (by name, position or description): kind=data with use="keep" and option=<option number> for condition ${unknown.n}, without root, operation and filters; the backend runs that request with that name. Add only what QUESTION adds or changes (chart, file, grouping, columns).\n`
      + '- It gives another name: the kind=data contract of that request with use="replace" and that filter, evidence quoted from QUESTION.\n'
      + '- It rejects the options without another name, or it is not clear which one is meant: kind=clarify with one short question.\n'
      + '- It is a new request: answer it as usual, use="drop" for every condition.\n' : '');
}

function definition(base) {
  const parameters = structuredClone(base.function.parameters);
  parameters.properties.context = { type: 'array', maxItems: MAX_CONDITIONS, items: { type: 'object', additionalProperties: false, required: ['n', 'use'], properties: {
    n: { type: 'integer', minimum: 1, maximum: MAX_CONDITIONS }, use: { enum: USES }, option: { type: 'integer', minimum: 1, maximum: 10 }, evidence: { type: 'string', maxLength: 200 } } } };
  parameters.required = [...(parameters.required || []), 'context'];
  return { type: 'function', function: { ...base.function, parameters } };
}

// ── one column seen from another table ─────────────────────────────────────────
// ref written from focus.root, as the new root reaches it: its own key to the same lookup, or through the earlier root.
function refFrom(focus, rootName, catalog) {
  if (key(rootName) === key(focus.root)) return focus.ref;
  const parts = focus.ref.split('->').map(part => part.trim());
  // The path passes the new root ("T_BTSTechnology.BTSStationID->T_BTS.OrganizationID->…" asked of T_BTS): start there.
  const at = parts.findIndex(part => key(part.slice(0, Math.max(0, part.lastIndexOf('.')))) === key(rootName));
  if (at >= 0) return parts.slice(at).join('->');
  const [head, ...rest] = parts;
  const relations = catalog.relations.filter(item => key(item.fromTable) === key(rootName) && item.pairs.length === 1);
  if (rest.length > 1 && rest[0].includes('.')) {
    // The same column from the next table on the path ("T_BTS.WardID->…"), when this root has its own key to it.
    const table = rest[0].slice(0, rest[0].lastIndexOf('.')), shorter = refFrom({ ref: rest.join('->'), root: table }, rootName, catalog);
    if (shorter) return shorter;
  }
  if (rest.length === 1) {
    const column = head.split('.').pop(), first = catalogApi.foreignKey(catalog, focus.root, column);
    const direct = first ? relations.filter(item => key(item.toTable) === key(first.toTable)) : [];
    // One lookup table may hold many kinds of names (wards and technologies in M_Master): only a key of the same
    // name or the same business role means the same thing.
    const own = direct.find(item => key(item.pairs[0].source) === key(column)) || (first?.role && direct.find(item => item.role === first.role));
    if (own) return `${own.fromTable}.${own.pairs[0].source}->${rest[0].includes('.') ? rest[0] : `${own.toTable}.${rest[0]}`}`;
  }
  const through = relations.filter(item => key(item.toTable) === key(focus.root));
  return through.length === 1 ? `${through[0].fromTable}.${through[0].pairs[0].source}->${focus.ref.includes('.') && head.includes('.') ? focus.ref : `${focus.root}.${focus.ref}`}` : null;
}

// A column of one table as a contract over another table names it, or null. A business date moves to the
// business date of the new table.
function moveRef(from, fromRoot, toRoot, catalog) {
  const root = catalogApi.table(catalog, toRoot), before = catalogApi.table(catalog, fromRoot);
  if (!root || !from) return null;
  const ref = refFrom({ ref: from, root: fromRoot }, root.tableName, catalog);
  if (ref) return ref;
  if (!before || from.includes('->')) return null;
  const name = from.split('.').pop();
  if (before.dateColumn && root.dateColumn && key(before.dateColumn) === key(name)) return `${root.tableName}.${root.dateColumn}`;
  // "Ngày cấp giấy phép" of another kind of licence: the date column of the same name.
  const same = root.columns.get(key(name));
  return same && /date|time/.test(same.type) && /date|time/.test(before.columns.get(key(name))?.type || '') ? `${root.tableName}.${same.name}` : null;
}
// The condition's column for this contract, or null.
const place = (condition, state, contract, catalog) => moveRef(condition.ref, state.root, contract.root, catalog);

// Whether one of these refs is the condition's column.
function touches(condition, state, contract, catalog, refs) {
  if (!condition.ref) return false;
  const here = place(condition, state, contract, catalog);
  return refs.some(ref => ref && (ref === condition.ref || ref === here || normalizer.sameColumn(ref, condition.ref, catalog, contract.root, state.root)
    || (here && normalizer.sameColumn(ref, here, catalog, contract.root))));
}
// A follow-up that ranks again without a grouping ("có nào ít nhất") ranks what the last request ranked.
const ranksAgain = (state, contract) => contract.operation === 'aggregate' && contract.followup && !contract.groupBy && Boolean(contract.limit && contract.sort) && key(contract.root) === key(state.root);
const groupRefs = (contract, state) => [...(contract.groupBy || (ranksAgain(state, contract) ? state.contract.groupBy : null) || []), ...(contract.breakdowns || []).flatMap(view => view.groupBy || [])].map(item => item.ref);
const isUsed = (condition, state, contract, catalog) => touches(condition, state, contract, catalog, [...(contract.filters || []).map(item => item.ref), ...groupRefs(contract, state)]);

// ── the answer to "Ý bạn là X phải không?" ─────────────────────────────────────
const replaceOnce = (text, from, to) => {
  const at = text.toLocaleLowerCase('vi').indexOf(from.toLocaleLowerCase('vi'));
  return at < 0 ? null : `${text.slice(0, at)}${to}${text.slice(at + from.length)}`;
};
// The request as if the user had typed the chosen name.
const requestWith = (ask, name) => replaceOnce(ask.question, ask.typed, name) || `${ask.question} (${name})`;

// The stored contract with the chosen name in every filter that held the unknown one.
function contractWith(state, name) {
  const { ask } = state, contract = JSON.parse(JSON.stringify(state.contract, (field, value) => field === 'resolvedFrom' ? undefined : value));
  delete contract.followup;
  const same = value => [ask.value, ask.typed].some(item => fold(item) === fold(value));
  for (const filter of [contract, ...(contract.also || [])].flatMap(part => part.filters || [])) {
    if (['in', 'notIn'].includes(filter.operator)) {
      if (!(filter.values || []).some(same)) continue;
      filter.values = filter.values.map(value => same(value) ? name : value);
      filter.evidence = replaceOnce(String(filter.evidence || ''), ask.typed, name) || name;
    } else if (same(filter.value)) {
      filter.value = name; filter.evidence = name;
      if (filter.operator === 'contains') filter.operator = 'eq';
      delete filter.inherited;
    }
  }
  return withoutRepeats(contract, name);
}

// "khách sạn" beside the full name "CÔNG TY TNHH KHÁCH SẠN …" on the same column limits nothing more.
function withoutRepeats(contract, name) {
  for (const part of [contract, ...(contract.also || [])]) {
    const chosen = (part.filters || []).filter(filter => filter.operator === 'eq' && fold(filter.value) === fold(name));
    if (chosen.length) part.filters = part.filters.filter(filter => !(filter.operator === 'contains' && fold(filter.value) && fold(name).includes(fold(filter.value))
      && chosen.some(item => fold(item.ref) === fold(filter.ref))));
  }
  return contract;
}

// The option the reply picked: { question, contract } that the turn answers instead, or null.
function choose(state, contract, message) {
  const unknown = state?.conditions.find(condition => condition.options);
  const entry = unknown && contract.kind === 'data' && (contract.context || []).find(item => item.n === unknown.n);
  if (!entry || entry.use !== 'keep') return null;
  const option = entry.option ?? (unknown.options.length === 1 ? 1 : 0), name = unknown.options[option - 1];
  if (!name) throw rejected('V2_CHOICE_UNKNOWN', `option of condition ${unknown.n} must be one of its option numbers (1-${unknown.options.length})`);
  const { context, ...rest } = contract;
  if (rest.root) {
    // The whole contract with the name in it. The other conditions are decided as in any follow-up.
    const filters = rest.filters || [];
    if (unknown.ref && !filters.some(filter => valuesOf(filter).some(value => fold(value) === fold(name))))
      rest.filters = [...filters, ...unknown.filters.map(filter => ({ ref: filter.ref, operator: 'eq', value: name, evidence: name }))];
    return { question: `${requestWith(state.ask, name)}\n${message}`, contract: withoutRepeats({ ...rest, context }, name), name };
  }
  // The request itself again, plus what came with the choice (22/12: "chuẩn luôn, xuất ra file excel").
  const added = Object.entries(rest).filter(([field, value]) => !['kind', 'followup', 'filters', 'operation'].includes(field) && value !== null && value !== undefined && !(typeof value === 'object' && !Object.keys(value).length));
  const whole = { ...contractWith(state, name), ...Object.fromEntries(added), ...(rest.operation && added.length ? { operation: rest.operation } : {}) };
  const others = state.conditions.filter(condition => condition !== unknown && (context.find(item => item.n === condition.n) || {}).use === 'replace');
  whole.filters = [...(whole.filters || []).filter(filter => !others.some(condition => condition.filters.some(item => item.ref === filter.ref))), ...(rest.filters || [])];
  if (!whole.filters.length) delete whole.filters;
  return { question: added.length || rest.filters?.length ? `${requestWith(state.ask, name)}\n${message}` : requestWith(state.ask, name), contract: whole, name };
}

// ── the decision applied ───────────────────────────────────────────────────────
const quoted = (evidence, question) => Boolean(fold(evidence)) && fold(question).includes(fold(evidence));
const rejected = (code, detail) => Object.assign(new Error(`${code}: ${detail}`), { code });

// Puts the model's decisions in the contract. strict: the first answer, which may be sent back once.
// → { stated, uses, kept } where stated tells that every condition was decided, and kept holds the limits that
// go on, for the other tables of the request (limitPart).
function apply(state, contract, question, catalog, { strict = true } = {}) {
  const entries = new Map((contract.context || []).map(item => [item.n, item])), kept = [];
  delete contract.context;
  if (!state || contract.kind !== 'data') return { stated: false, uses: [], kept };
  if (!contract.root && (contract.followup || [...entries.values()].some(item => item.use === 'keep'))) contract.root = state.root;
  const evidence = question.slice(0, 200).trim(), uses = [];
  const missing = [], unquoted = [];
  for (const condition of state.conditions) {
    const said = entries.get(condition.n)?.use, ref = place(condition, state, contract, catalog);
    const done = { n: condition.n, use: said || 'unstated', applied: false };
    uses.push(done);
    // A kept name, written again as an id that QUESTION does not hold (live 22/12: "WardID = 1" for Phường Sài Gòn):
    // the name is known, so it takes the place of that id. Another name instead goes back to the model as before.
    if (said === 'keep' && ref?.includes('->') && EXACT.includes(condition.filters[0].operator)) {
      const id = ref.split('->').slice(0, -1).join('->');
      const invented = (contract.filters || []).filter(filter => (filter.ref === id || normalizer.sameColumn(filter.ref, id, catalog, contract.root))
        && !valuesOf(filter).some(value => quoted(String(value), question)) && !quoted(filter.evidence, question));
      if (invented.length) contract.filters = contract.filters.filter(filter => !invented.includes(filter));
    }
    const own = (contract.filters || []).filter(filter => touches(condition, state, contract, catalog, [filter.ref]));
    // The same limit written by the model itself, often quoted loosely (live 22/12: evidence "phường").
    const repeats = own.length > 0 && own.length === condition.filters.length && own.every(filter => condition.filters.some(item => item.operator === filter.operator && valuesOf(item).map(fold).join('|') === valuesOf(filter).map(fold).join('|')));
    const open = !own.length && !condition.options && !isUsed(condition, state, contract, catalog);
    if (!said && ref && open) missing.push(condition);
    // A follow-up that leaves a condition says with which words: most that cannot meant to stay within it.
    if (said === 'drop' && ref && open && contract.followup && !quoted(entries.get(condition.n).evidence, question)) unquoted.push(condition);
    // Still not said after it was asked: a follow-up keeps the names it was limited to.
    const use = said || (!strict && open && contract.followup && EXACT.includes(condition.filters[0].operator) && !condition.item ? 'keep' : null);
    if (use !== 'keep' || condition.options) continue;
    contract.followup = true;
    if (!ref && open) done.unplaced = true;
    // Another value on the same column, or a breakdown by it: the question replaced it or asks about all of them.
    if ((own.length && !repeats) || (!own.length && touches(condition, state, contract, catalog, groupRefs(contract, state)))) continue;
    const limits = condition.filters.map(filter => condition.item ? { operator: 'eq', value: condition.item, evidence, fromResult: true } : { ...filter, inherited: true });
    kept.push({ condition, filters: limits });
    if (!ref) continue;
    contract.filters = [...(contract.filters || []).filter(filter => !own.includes(filter)), ...limits.map(filter => ({ ...filter, ref }))];
    done.applied = true;
  }
  if (strict && missing.length) throw rejected('V2_CONTEXT_UNSTATED', `the last request was limited to ${missing.map(condition => `${condition.n}: ${textOf(condition, state, catalog)}`).join('; ')}, `
    + 'and this contract says nothing about it. Set context with an entry {n, use} for every condition of CONTEXT: keep, replace or drop');
  if (strict && unquoted.length) throw rejected('V2_CONTEXT_DROP_UNQUOTED', `context drops condition ${unquoted.map(condition => `${condition.n} (${textOf(condition, state, catalog)})`).join(', ')} without the words of QUESTION that leave it. `
    + 'Quote them in evidence, or use keep when QUESTION only looks at the last answer in another way');
  const replaced = uses.filter(item => item.use === 'replace');
  if (strict && replaced.length && !(contract.filters || []).some(filter => !filter.inherited && !filter.fromResult)) throw rejected('V2_CONTEXT_VALUE_MISSING',
    `context replaces condition ${replaced.map(item => item.n).join(', ')}, but no filter gives the new value. Add that filter, or set use to keep or drop`);
  return { stated: state.conditions.every(condition => entries.has(condition.n)), uses, kept };
}

// ── a plan that was sent back ──────────────────────────────────────────────────
const partsOf = contract => [contract, ...(contract.also || [])];
const filled = value => value !== undefined && value !== null && value !== '' && !(typeof value === 'object' && !Object.keys(value).length);
const valuesIn = contract => new Set(partsOf(contract).flatMap(part => part.filters || []).flatMap(valuesOf).map(fold));

// The model answers a rejection with a whole new contract, and may leave out parts nothing was wrong with (live
// 22/12: "giấy phép cấp trong tháng này", sent back only for what it said about Viettel, came back with one of its
// seven kinds of licence). plan: what was sent back; code: why; checked: the other tables had been checked too.
// → { contract, before }: the contract to go on with, and the one its other tables are carried over from.
function settle({ plan, code, checked }, answer, state, catalog) {
  if (plan?.kind !== 'data' || answer.kind !== 'data') return { contract: answer };
  if (String(code).startsWith('V2_CONTEXT_') && state) {
    // Only the decision about CONTEXT was asked for: it goes into the plan when the answer holds less than the plan.
    const said = answer.context || [], given = valuesIn(answer), had = valuesIn(plan);
    const names = contract => partsOf(contract).map(part => key(part.root)), answered = names(answer);
    const less = Object.keys(plan).some(field => !['kind', 'context', 'followup', 'filters'].includes(field) && filled(plan[field]) && !filled(answer[field]))
      || names(plan).some(name => !answered.includes(name)) || (plan.breakdowns?.length || 0) > (answer.breakdowns?.length || 0) || [...had].some(value => !given.has(value));
    const replaced = said.some(item => item.use === 'replace') && [...given].some(value => !had.has(value));
    // Another table was chosen because the first one cannot be limited by what is kept.
    const reached = answer.root && key(answer.root) !== key(plan.root || state.root) && state.conditions.some(condition => said.some(item => item.n === condition.n && item.use === 'keep')
      && !place(condition, state, { root: plan.root || state.root }, catalog) && place(condition, state, answer, catalog));
    if (less && !replaced && !reached)
      return { contract: { ...structuredClone(plan), context: [...new Map([...(plan.context || []), ...said].map(item => [item.n, item])).values()] } };
  }
  // Another correction to the first table: the other tables were not what it was about.
  if (!checked && plan.also?.length && !answer.also?.length && answer.operation === 'aggregate' && plan.operation === 'aggregate' && answer.root && key(answer.root) === key(plan.root))
    return { contract: { ...answer, also: structuredClone(plan.also) }, before: plan };
  return { contract: answer };
}

// ── the other tables of one request ────────────────────────────────────────────
// The filters of a contract, one entry per column.
function byColumn(filters, root, catalog) {
  const columns = [];
  for (const filter of filters || []) {
    const known = columns.find(item => fold(withTable(item.ref, root)) === fold(withTable(filter.ref, root)) || normalizer.sameColumn(item.ref, filter.ref, catalog, root));
    if (known) known.filters.push(filter); else columns.push({ ref: filter.ref, filters: [filter] });
  }
  return columns;
}
// What the filters of one column say, whatever way a period is written.
function limitOf(filters) {
  const range = normalizer.rangeOf(filters);
  return range ? `${range.from}..${range.to}` : filters.map(filter => `${filter.operator}:${valuesOf(filter).map(fold).sort().join('|')}`).sort().join(';');
}

// A request over several tables ("giấy phép": one count per kind) is limited in all of them like in the first one.
// part: the full contract of another table, changed in place. kept: what goes on from the last request (apply).
// before: the contract these other tables were carried over from; they then follow what changed in the first table
// ("còn tháng trước thì sao" left six of seven kinds at this month). → the limits this table has no column for.
function limitPart(part, contract, catalog, { state = null, kept = [], before = null } = {}) {
  let own = byColumn(part.filters, part.root, catalog);
  const missing = [], groups = (part.groupBy || []).map(item => item.ref);
  const onColumn = (ref, other) => other === ref || normalizer.sameColumn(other, ref, catalog, part.root);
  const add = (filters, ref, text) => {
    if (own.some(item => limitOf(item.filters) === limitOf(filters))) return;
    if (!ref) { missing.push(text); return; }
    if (!own.some(item => onColumn(ref, item.ref)) && !groups.some(group => onColumn(ref, group))) own.push({ ref, filters: filters.map(filter => ({ ...filter, ref })) });
  };
  if (before) {
    const earlier = byColumn(before.filters, before.root, catalog).map(item => ({ ...item, twin: own.find(other => limitOf(other.filters) === limitOf(item.filters)) }));
    own = own.filter(item => !earlier.some(other => other.twin === item));
    for (const now of byColumn(contract.filters, contract.root, catalog)) {
      const then = earlier.find(item => normalizer.sameColumn(item.ref, now.ref, catalog, before.root, contract.root));
      // A limit of the first table alone stays its own until the question changes it.
      if (then && !then.twin && limitOf(then.filters) === limitOf(now.filters)) continue;
      const ref = then?.twin ? then.twin.ref : moveRef(withTable(now.ref, contract.root), contract.root, part.root, catalog);
      add(now.filters, ref, textOf({ ref: withTable(now.ref, contract.root), filters: now.filters }, { root: contract.root }, catalog));
    }
  } else for (const { condition, filters } of kept) add(filters, moveRef(condition.ref, state.root, part.root, catalog), textOf(condition, state, catalog));
  part.filters = own.flatMap(item => item.filters);
  return missing;
}

// A follow-up whose figures are no longer limited to what the user was looking at says so.
function note(state, contract, catalog, uses = []) {
  if (!state || !contract.followup) return '';
  const lost = state.conditions.filter(condition => uses.some(item => item.n === condition.n && item.unplaced));
  const left = state.conditions.filter(condition => !condition.options && place(condition, state, contract, catalog) && !isUsed(condition, state, contract, catalog));
  const names = left.filter(condition => EXACT.includes(condition.filters[0].operator)).flatMap(condition => valuesOf(condition.filters[0])).map(String);
  const others = left.filter(condition => !EXACT.includes(condition.filters[0].operator)).map(condition => labelOf(condition, state, catalog).toLocaleLowerCase('vi'));
  return [lost.length ? `Dữ liệu này chưa giới hạn được theo ${lost.map(condition => textOf(condition, state, catalog)).join('; ')}.` : '', names.length ? `Số liệu này tính chung, không riêng ${names.join(', ')}.` : '', others.length ? `Số liệu này không còn giới hạn theo ${[...new Set(others)].join(', ')}.` : ''].filter(Boolean).join(' ');
}

// left: [{ label, limits }], the other tables that could not be limited as the first one.
function partNote(left) {
  const limits = [...new Set(left.flatMap(item => item.limits))];
  return limits.map(limit => `Chưa giới hạn được theo ${limit} ở: ${left.filter(item => item.limits.includes(limit)).map(item => item.label).join(', ')}.`).join(' ');
}

module.exports = { keepAsk, read, prompt, definition, choose, apply, settle, limitPart, note, partNote, refFrom };
