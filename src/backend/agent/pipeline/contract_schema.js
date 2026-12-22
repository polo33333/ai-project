'use strict';

// CONTRACT_SCHEMA=dynamic (checklist 5.16, 04 §D.2): the plan_query schema sent to the model
// names the tables it may choose. root (and also[].root) become an enum of the catalog's
// tables plus the OTHER TABLES the prompt lists, so a model with constrained decoding cannot
// write a table that does not exist. Column references stay open: "Root.FK->Lookup" paths and
// the columns of OTHER TABLES (supplied on the next turn) cannot be listed up front. Past
// maxEnum names the enum is left out. The answer is still checked with the full static schema
// and the compiler, so nothing that passes today is refused. Off (default): the static schema.

const MAX_ENUM = 200;

const mode = () => (['dynamic', 'staged'].includes(process.env.CONTRACT_SCHEMA) ? process.env.CONTRACT_SCHEMA : 'static');

function tableNames(catalog, directory = []) {
  const names = [...(catalog?.tables?.values?.() || [])].map(table => table.tableName);
  for (const item of directory) if (item?.tableName) names.push(item.tableName);
  const seen = new Set();
  return names.filter(name => { const key = String(name).toLowerCase(); if (!name || seen.has(key)) return false; seen.add(key); return true; });
}

function dynamicDefinition(definition, { catalog, directory = [], maxEnum = Number(process.env.CONTRACT_SCHEMA_MAX_ENUM) || MAX_ENUM } = {}) {
  if (mode() !== 'dynamic') return definition;
  const names = tableNames(catalog, directory);
  if (!names.length || names.length > maxEnum) return definition;
  const parameters = structuredClone(definition.function.parameters);
  const root = { type: 'string', enum: names };
  parameters.properties.root = root;
  if (parameters.properties.also?.items?.properties) parameters.properties.also.items.properties.root = root;
  return { type: 'function', function: { ...definition.function, parameters } };
}

module.exports = { mode, tableNames, dynamicDefinition, MAX_ENUM };
