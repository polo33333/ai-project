'use strict';

// Permission-filtered metadata the query contract may reference: the tables
// schema retrieval selected, plus their direct many-to-one lookup targets, and
// the verified relationships between them. Lookups are what turn a customer
// code, a status name or "Kỳ 3" into a filter on the right foreign key.
const MAX_TABLES = 10;
const key = value => String(value ?? '').trim().toLowerCase();
const computedColumns = require('../../services/computed_columns');

// Approved metrics of the source the caller may read (governance/metrics).
function approvedMetrics(dbSourceId) {
  try { return require('../../governance/metrics').list().filter(metric => metric.sourceId === dbSourceId); }
  catch { return []; }
}

function build(selection, { include = [], policy = null, dictionary = require('../../services/dictionary_service'),
  relationships = require('../../services/relationship_service'), metrics = null } = {}) {
  const dbSourceId = selection.dbSourceId;
  const authorized = new Set([...(selection.tableDirectory || []).map(item => key(item.tableName)),
    ...(selection.intentCatalog || []).map(item => key(item.tableName))]);
  const all = dictionary.getGroupedTables().filter(table => table.isActive !== false && table.dbSourceId === dbSourceId
    && authorized.has(key(table.tableName)));
  const isHidden = table => hiddenTables.has(key(table.tableName)) || hiddenTables.has(key(`${table.schemaName || 'dbo'}.${table.tableName}`)) || hiddenTables.has(key(table.tableId));
  // The source policy's blocked columns never reach the model, matching the
  // connector rule (blocked by column name in every table). The governed copy
  // of the source in this request wins over the cached one.
  const source = require('../../governance/context').current()?.resources.get(`sql:${dbSourceId}`)?.resource
    || require('../../services/sql_connector').dbSources.find(item => item.id === dbSourceId);
  const sourcePolicy = require('../../governance/policy').normalize(source?.governedPolicy).sql;
  const blocked = new Set((policy || sourcePolicy.blockedColumns).map(key));
  // Hidden tables never reach the model, whoever asks.
  const hiddenTables = new Set(sourcePolicy.hiddenTables.map(key));
  const hidden = new Set((selection.intentCatalog || []).flatMap(table => (table.columns || [])
    .filter(column => column.isVisible === false).map(column => `${key(table.tableName)}.${key(column.name)}`)));
  const verified = relationships.verifiedRelationships({ dbSourceId })
    .filter(relation => relation.columnPairs?.length && ['many-to-one', 'one-to-one'].includes(relation.cardinality || relation.relationType));
  const byName = new Map(all.filter(table => !isHidden(table)).map(table => [key(table.tableName), table]));
  // `include` adds tables of the previous contract; they must still be authorized.
  // Each group has its own room: the seven license tables of the previous question must not push
  // out the lookups of this one (live 22/12: "chia trạm BTS theo công nghệ của Viettel" lost T_Organization).
  const names = new Set();
  for (const tables of [selection.selectedTables || [], include]) {
    const group = new Set(tables.map(key).filter(name => byName.has(name)));
    for (const name of [...group]) {
      for (const relation of verified) if (key(relation.sourceTable) === name && byName.has(key(relation.targetTable)) && group.size < MAX_TABLES) group.add(key(relation.targetTable));
    }
    group.forEach(name => names.add(name));
  }
  const tables = new Map();
  for (const name of names) {
    const table = byName.get(name);
    const columns = new Map(table.columns.filter(column => column.isVisible !== false && !blocked.has(key(column.columnName))
      && !hidden.has(`${name}.${key(column.columnName)}`))
      .map(column => [key(column.columnName), { name: column.columnName, type: String(column.dataType || '').toLowerCase().split('(')[0],
        label: column.displayName || '', pk: Boolean(column.isPrimaryKey) }]));
    const model = table.semanticModel || {};
    // A computed column is offered when every source column is offered; the compiler writes its expression.
    for (const item of model.computedColumns || []) {
      if (!computedColumns.KINDS[item.kind] || columns.has(key(item.name)) || !item.columns.every(name => columns.has(key(name)))) continue;
      const sources = item.columns.map(name => columns.get(key(name)));
      columns.set(key(item.name), { name: item.name, type: 'float', label: item.label || '', pk: false,
        computed: { kind: item.kind, columns: sources.map(source => ({ name: source.name, type: source.type })) } });
    }
    const defaults = (model.summaryFields?.length ? model.summaryFields : [...columns.values()]
      .filter(column => column.pk || /(code|name|no)$/i.test(column.name)).map(column => column.name)).filter(field => columns.has(key(field))).slice(0, 8);
    tables.set(name, { tableId: table.tableId, tableName: table.tableName, schemaName: table.schemaName || 'dbo',
      label: model.entity || String(table.tableDescription || '').split(/[.\n]/)[0].slice(0, 80), columns, defaults,
      grain: model.grain || '', aliases: model.aliases || [], money: (model.monetaryFields || []).filter(field => columns.has(key(field))),
      defaultMeasure: columns.has(key(table.defaultMetric)) ? table.defaultMetric : '',
      dateColumn: columns.has(key(table.defaultTimeColumn)) ? table.defaultTimeColumn : '',
      // Named date conditions whose columns are all visible here (a hidden or blocked column drops the rule).
      rules: (model.namedFilters || []).filter(rule => rule.anyOf.every(item => columns.has(key(item.column))))
        .map(rule => ({ ...structuredClone(rule), anyOf: rule.anyOf.map(item => ({ ...item, column: columns.get(key(item.column)).name })) })),
      // Same-event dates (issue date OR confirmation date): kept when every column is visible here.
      dateEquivalents: new Map((model.dateEquivalents || [])
        .filter(item => [item.column, ...item.alsoColumns].every(name => columns.has(key(name))))
        .flatMap(item => {
          const group = { label: item.label, columns: [item.column, ...item.alsoColumns].map(name => columns.get(key(name)).name) };
          return group.columns.map(name => [key(name), group]);
        })) });
  }
  // A table that many different keys lead to (wards, technologies, statuses in one table) holds kinds of things; one
  // that is mostly reached by one key holds things that own records (a company, a customer). Its parent is no other kind.
  const keysTo = new Map();
  for (const relation of verified) if (key(relation.sourceTable) !== key(relation.targetTable)) keysTo.set(key(relation.targetTable), [...(keysTo.get(key(relation.targetTable)) || []), relation.columnPairs.map(pair => key(pair.sourceColumn)).join('+')]);
  const isShared = table => { const keys = keysTo.get(key(table)) || []; return new Set(keys).size > 1 && Math.max(...keys.map(name => keys.filter(item => item === name).length)) * 2 <= keys.length; };
  const relations = verified.filter(relation => tables.has(key(relation.sourceTable)) && tables.has(key(relation.targetTable))
    && relation.columnPairs.every(pair => tables.get(key(relation.sourceTable)).columns.has(key(pair.sourceColumn))
      && tables.get(key(relation.targetTable)).columns.has(key(pair.targetColumn))))
    .map(relation => ({ id: relation.id, revision: relation.revision, fromTable: tables.get(key(relation.sourceTable)).tableName,
      toTable: tables.get(key(relation.targetTable)).tableName, pairs: relation.columnPairs.map(pair => ({ source: pair.sourceColumn, target: pair.targetColumn })),
      shared: isShared(relation.targetTable), role: relation.businessRole || '', display: tables.get(key(relation.targetTable)).columns.has(key(relation.displayColumn)) ? relation.displayColumn : '' }));
  // A metric is offered when its table, measure and date are in the catalog;
  // its fixed conditions may use columns not shown to the model, never blocked ones.
  const offered = (metrics || approvedMetrics(dbSourceId)).flatMap(metric => {
    const [schemaName, tableName] = String(metric.table).split('.');
    const entry = tables.get(key(tableName)), raw = byName.get(key(tableName));
    if (!entry || key(entry.schemaName) !== key(schemaName) || !entry.columns.has(key(metric.valueColumn)) || !entry.columns.has(key(metric.timeColumn))) return [];
    if ((metric.conditions || []).some(condition => blocked.has(key(condition.column))
      || !raw.columns.some(column => key(column.columnName) === key(condition.column)))) return [];
    return [{ id: metric.metricId, version: metric.version, label: metric.label || metric.metricId, aliases: metric.aliases || [],
      definition: metric.definition, table: entry.tableName, column: entry.columns.get(key(metric.valueColumn)).name,
      aggregation: metric.aggregation, unit: metric.unit, dateColumn: entry.columns.get(key(metric.timeColumn)).name,
      conditions: structuredClone(metric.conditions || []) }];
  });
  return { dbSourceId, tables, relations, metrics: offered };
}

// One table in a few words for OTHER TABLES: its default list and its dates, with their labels.
function brief(catalog, tableName) {
  const entry = table(catalog, tableName);
  if (!entry) return '';
  const named = item => `${item.name}${item.label ? ` "${item.label}"` : ''}`;
  const dates = [...entry.columns.values()].filter(item => /^(date|datetime|datetime2|smalldatetime|datetimeoffset)$/.test(item.type)
    && !/^(created|updated|modified|deleted|inserted)/i.test(item.name) && !/^(ngày|thời gian) (tạo|cập nhật|sửa|xóa)/i.test(item.label));
  const shown = entry.defaults.map(name => entry.columns.get(key(name))).filter(item => item && !item.pk && !dates.includes(item)).slice(0, 3);
  return [shown.length && shown.map(named).join(', '), dates.length && `dates: ${dates.slice(0, 3).map(named).join(', ')}`,
    entry.dateColumn && `business date: ${entry.dateColumn}`].filter(Boolean).join('; ');
}

function metric(catalog, id) { return (catalog.metrics || []).find(item => key(item.id) === key(id)) || null; }

function table(catalog, name) { return catalog.tables.get(key(name)) || null; }
function column(catalog, tableName, columnName) { return table(catalog, tableName)?.columns.get(key(columnName)) || null; }
// The verified many-to-one relationship leaving `tableName` through `columnName`.
function foreignKey(catalog, tableName, columnName) {
  const matches = catalog.relations.filter(relation => key(relation.fromTable) === key(tableName) && key(relation.pairs[0].source) === key(columnName));
  return matches.length === 1 ? matches[0] : null;
}

// The table a verified foreign key leads to, whether or not this catalog loaded it.
function lookupTarget(dbSourceId, tableName, columnName, { relationships = require('../../services/relationship_service') } = {}) {
  const targets = new Set(relationships.verifiedRelationships({ dbSourceId })
    .filter(relation => ['many-to-one', 'one-to-one'].includes(relation.cardinality || relation.relationType) && relation.columnPairs?.length
      && key(relation.sourceTable) === key(tableName) && key(relation.columnPairs[0].sourceColumn) === key(columnName))
    .map(relation => relation.targetTable));
  return targets.size === 1 ? [...targets][0] : null;
}

// Compact text for the contract prompt: one line per column, foreign keys
// annotated with their lookup target, role and display column.
function describe(catalog) {
  const lines = [];
  for (const entry of catalog.tables.values()) {
    lines.push(`TABLE ${entry.tableName}${entry.label ? ` — ${entry.label}` : ''}${entry.defaults.length ? ` (default list: ${entry.defaults.join(', ')})` : ''}`);
    const facts = [entry.grain && `grain: ${entry.grain}`, entry.dateColumn && `business date: ${entry.dateColumn}`,
      entry.defaultMeasure && `default measure: ${entry.defaultMeasure}`, entry.money?.length && `money: ${entry.money.join(', ')}`].filter(Boolean);
    if (facts.length) lines.push(`  (${facts.join('; ')})`);
    for (const item of entry.columns.values()) {
      const fk = foreignKey(catalog, entry.tableName, item.name);
      lines.push(`  ${item.name} ${item.type}${item.pk ? ' PK' : ''}${item.label ? ` "${item.label}"` : ''}`
        + (fk ? ` -> ${fk.toTable}${fk.role ? ` [${fk.role}]` : ''}${fk.display ? ` shows ${fk.display}` : ''}` : '')
        + (item.computed ? ` (computed by the backend: ${computedColumns.describe(item.computed)}; usable in fields, measures, sort and comparisons)` : ''));
    }
    for (const item of new Set(entry.dateEquivalents?.values() || [])) {
      lines.push(`  DATE ${item.columns[0]} "${item.label}" = ${item.columns.join(' OR ')} (filter on ${item.columns[0]}; the backend also checks the others)`);
    }
    for (const rule of entry.rules || []) {
      const days = item => `${item.column} from TODAY${item.fromDays ? `${item.fromDays > 0 ? '+' : ''}${item.fromDays}` : ''} to TODAY${item.toDays >= 0 ? '+' : ''}${item.toDays} days`;
      lines.push(`  RULE ${rule.id} "${rule.label}" = ${rule.anyOf.map(days).join(' OR ')} (words: ${rule.terms.join(', ')}; applied by the backend)`);
    }
  }
  if (catalog.metrics?.length) {
    lines.push('METRICS (approved business definitions):');
    for (const item of catalog.metrics) {
      const conditions = require('../../governance/metrics').conditionSql({ conditions: item.conditions });
      lines.push(`  ${item.id} "${item.label}" = ${item.aggregation}(${item.table}.${item.column})${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}`
        + ` (${[item.unit, `date: ${item.dateColumn}`, item.aliases.length && `also: ${item.aliases.join(', ')}`].filter(Boolean).join('; ')})`);
    }
  }
  return lines.join('\n');
}

module.exports = { lookupTarget, build, table, column, foreignKey, metric, describe, brief, key };
