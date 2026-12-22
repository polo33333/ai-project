'use strict';

// Checklist 5.12: the contract prompt carries the catalog, the largest
// part a request can shrink. When the prompt does not fit the model's window, the catalog is made
// smaller in steps, before the request is sent:
//   columns   every table keeps the columns a contract needs to be written: keys, default list,
//             business date, money and default measure, the columns of joins, rules and metrics,
//             and the columns whose name or label shares a word with the question
//   main      the same, over the first table retrieval selected, the previous turns' tables and
//             the tables they join to directly (lookups for names and statuses stay)
//   first     the first selected table and the previous turns' tables, without their lookups
// A dropped table is listed in OTHER TABLES, so a contract naming it loads its columns for the
// repair round as today (V2_ROOT_UNKNOWN). Off, or when the prompt fits: nothing changes.

const catalogApi = require('./query_catalog');
const { estimateTokens } = require('../../llm/tokens');

const { key } = catalogApi;
const MARGIN = 256;

const words = text => new Set(String(text || '').normalize('NFC').toLocaleLowerCase('vi').split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 3));

// The columns of each table a contract cannot be written without, by table key.
function essentials(catalog, question) {
  const asked = words(question);
  const keep = new Map([...catalog.tables.keys()].map(name => [name, new Set()]));
  const add = (table, column) => { if (column && keep.has(key(table))) keep.get(key(table)).add(key(column)); };
  for (const [name, entry] of catalog.tables) {
    for (const column of entry.columns.values()) {
      const shared = [...words(`${column.name} ${column.label}`)].some(word => asked.has(word));
      if (column.pk || shared) add(name, column.name);
    }
    for (const field of [...entry.defaults, entry.dateColumn, entry.defaultMeasure, ...(entry.money || [])]) add(name, field);
    for (const rule of entry.rules || []) for (const item of rule.anyOf) add(name, item.column);
    for (const group of new Set(entry.dateEquivalents?.values() || [])) for (const column of group.columns) add(name, column);
  }
  for (const relation of catalog.relations) {
    for (const pair of relation.pairs) { add(relation.fromTable, pair.source); add(relation.toTable, pair.target); }
    add(relation.toTable, relation.display);
  }
  for (const metric of catalog.metrics || []) { add(metric.table, metric.column); add(metric.table, metric.dateColumn); }
  // A computed column needs its source columns.
  for (const [name, entry] of catalog.tables) {
    for (const column of entry.columns.values()) {
      if (column.computed && keep.get(name).has(key(column.name))) for (const source of column.computed.columns) add(name, source.name);
    }
  }
  return keep;
}

// The catalog with only `tables` (keys) and, in each, only the essential columns.
function compact(catalog, { question, tables = null } = {}) {
  const keep = essentials(catalog, question);
  const chosen = new Map();
  for (const [name, entry] of catalog.tables) {
    if (tables && !tables.has(name)) continue;
    chosen.set(name, { ...entry, columns: new Map([...entry.columns].filter(([column]) => keep.get(name).has(column))) });
  }
  const has = (table, column) => chosen.get(key(table))?.columns.has(key(column));
  return { ...catalog, tables: chosen,
    relations: catalog.relations.filter(relation => chosen.has(key(relation.fromTable)) && chosen.has(key(relation.toTable))
      && relation.pairs.every(pair => has(relation.fromTable, pair.source) && has(relation.toTable, pair.target))),
    metrics: (catalog.metrics || []).filter(metric => has(metric.table, metric.column) && has(metric.table, metric.dateColumn)) };
}

// The steps, smallest change first. `selected` and `previous` are table names.
function rungs(catalog, { question, selected = [], previous = [] }) {
  const present = names => new Set(names.map(key).filter(name => catalog.tables.has(name)));
  const first = present([selected.find(name => catalog.tables.has(key(name))), ...previous].filter(Boolean));
  const main = new Set(first);
  for (const relation of catalog.relations) if (first.has(key(relation.fromTable))) main.add(key(relation.toTable));
  const steps = [{ rung: 'columns', catalog: compact(catalog, { question }) }];
  if (main.size && main.size < catalog.tables.size) steps.push({ rung: 'main', catalog: compact(catalog, { question, tables: main }) });
  if (first.size && first.size < (main.size || catalog.tables.size)) steps.push({ rung: 'first', catalog: compact(catalog, { question, tables: first }) });
  return steps;
}

// The provider record behind a request's model destination, with its window.
function providerOf(id) {
  if (!id) return null;
  const manager = require('../../services/ai_provider_manager');
  try { return manager.getProviderForExecution(id) || manager.getProvidersForExecution().find(item => item.id === id) || null; } catch { return null; }
}

// Fits the contract messages to the model's window by shrinking the catalog. `render(catalog)`
// gives the user message's catalog part ("CATALOG:\n…\nOTHER TABLES …\n"), which is swapped in place.
// `extraTokens`: what dispatch adds to every stage request (the clock instruction).
function fit({ catalog, messages, provider, question, selected, previous, definitionFor, render, extraTokens = 0 }) {
  if (!provider) return null;
  const { contextWindow, outputReserve } = require('../harness/context_budget').limits(provider);
  const llm = require('../../llm');
  const needed = (list, current) => llm.calibratedEstimate(provider, estimateTokens(list) + estimateTokens([definitionFor(current)]) + extraTokens) + outputReserve + MARGIN;
  const before = needed(messages, catalog);
  if (before <= contextWindow) return null;
  const original = render(catalog);
  const index = messages.findIndex(message => message.role === 'user' && String(message.content).includes(original));
  if (index < 0) return null;
  let last = null;
  for (const step of rungs(catalog, { question, selected, previous })) {
    const content = messages[index].content.replace(original, () => render(step.catalog));
    const candidate = messages.map((message, at) => (at === index ? { ...message, content } : message));
    last = { rung: step.rung, catalog: step.catalog, messages: candidate, neededTokens: needed(candidate, step.catalog) };
    if (last.neededTokens <= contextWindow) break;
  }
  return { ...last, fits: Boolean(last && last.neededTokens <= contextWindow), neededBefore: before, contextWindow,
    tables: last ? [...last.catalog.tables.values()].map(entry => entry.tableName) : [],
    columns: last ? [...last.catalog.tables.values()].reduce((sum, entry) => sum + entry.columns.size, 0) : 0 };
}

module.exports = { fit, compact, rungs, essentials, providerOf };
