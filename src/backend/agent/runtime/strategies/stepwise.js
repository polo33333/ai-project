'use strict';

// Two-stage contract (checklist 5.17, 04 §D.3), CONTRACT_SCHEMA=staged, for weak models.
//   Stage A  a small schema: kind, root (one of at most 8 tables), operation, needs — over a
//            table list only (names, labels), so the prompt stays short
//   Stage B  the usual plan_query call, but CATALOG holds only the chosen table and the
//            tables its foreign keys reach, and root is fixed to the stage A choice
// Only a data question goes on to stage B; anything else (chat, document, workflow, previous)
// and any stage A answer that does not check out falls back to the one-stage call. The tiers
// it applies to: CONTRACT_STAGED_TIERS (default T3; "all" for every model).

const Ajv = require('ajv');
const catalogApi = require('../../pipeline/query_catalog');
const pack = require('../../../harness_profiles');

const ROOT_LIMIT = 8;

const tiers = () => String(process.env.CONTRACT_STAGED_TIERS || 'T3').split(',').map(item => item.trim()).filter(Boolean);
function applies(provider) {
  if (process.env.CONTRACT_SCHEMA !== 'staged') return false;
  const wanted = tiers();
  if (wanted.includes('all')) return true;
  try { return wanted.includes(require('../../../llm/profiles/registry').profileOf(provider || {}).tier); } catch { return false; }
}

// Tables in the order the schema search ranked them: catalog tables first, then OTHER TABLES.
function candidates(catalog, directory = []) {
  const list = [];
  const seen = new Set();
  const add = (name, label) => { const key = catalogApi.key(name); if (!name || seen.has(key)) return; seen.add(key); list.push({ name, label }); };
  for (const table of catalog.tables.values()) add(table.tableName, table.label);
  for (const item of directory) add(item.tableName, item.entity);
  return list.slice(0, ROOT_LIMIT);
}

function stageADefinition(names) {
  return { type: 'function', function: { name: 'plan_query_stage_a', description: 'Choose the kind of question and, for data, the table and operation.',
    parameters: { type: 'object', additionalProperties: false, required: ['kind'], properties: {
      kind: { enum: ['data', 'workflow', 'resume', 'previous', 'document', 'chat', 'clarify'] },
      root: { type: 'string', enum: names },
      operation: { enum: ['list', 'aggregate'] },
      needs: { type: 'object', additionalProperties: false, properties: { time: { type: 'boolean' }, group: { type: 'boolean' }, compare: { type: 'boolean' } } } } } } };
}

function stageAMessages({ tables, question, today, previous }) {
  return [{ role: 'system', content: pack.prompt('contract_stage_a') },
    { role: 'user', content: `TODAY: ${today}\nTABLES:\n${tables.map(item => `  ${item.name}${item.label ? ` — ${item.label}` : ''}`).join('\n')}\n`
      + (previous ? `PREVIOUS: ${previous}\n` : '') + `QUESTION: ${question}` }];
}

// The chosen table and the tables its foreign keys reach, with their relations and metrics.
function subCatalog(catalog, root) {
  const rootKey = catalogApi.key(root);
  const keep = new Set([rootKey, ...catalog.relations.filter(relation => catalogApi.key(relation.fromTable) === rootKey).map(relation => catalogApi.key(relation.toTable))]);
  return { ...catalog, tables: new Map([...catalog.tables].filter(([key]) => keep.has(key))),
    relations: catalog.relations.filter(relation => keep.has(catalogApi.key(relation.fromTable)) && keep.has(catalogApi.key(relation.toTable))),
    metrics: (catalog.metrics || []).filter(item => keep.has(catalogApi.key(item.table))) };
}

const validators = new Map();
function check(definition, value) {
  const key = JSON.stringify(definition.function.parameters);
  if (!validators.has(key)) validators.set(key, new Ajv({ strict: false }).compile(definition.function.parameters));
  return validators.get(key)(value);
}

// Returns the stage B response (read like a one-stage answer), or null to use the one-stage call.
async function run({ dispatch, definition, messages, catalog, directory, question, today, previous, step = () => {} }) {
  const tables = candidates(catalog, directory);
  if (!tables.length) return null;
  const first = stageADefinition(tables.map(item => item.name));
  const answer = await dispatch([first], stageAMessages({ tables, question, today, previous }), 'v2_contract');
  const call = require('../../harness/tool_call_normalizer').normalizeAssistantResponse(answer).calls.find(item => item.name === first.function.name);
  const chosen = call?.arguments;
  if (!chosen || !check(first, chosen)) { step('V2_STAGED', { used: false, reason: 'stage_a_invalid' }); return null; }
  if (chosen.kind !== 'data' || !chosen.root) { step('V2_STAGED', { used: false, reason: `kind_${chosen.kind}` }); return null; }
  if (!catalogApi.table(catalog, chosen.root)) { step('V2_STAGED', { used: false, reason: 'root_outside_catalog', root: chosen.root }); return null; }
  const sub = subCatalog(catalog, chosen.root);
  const full = catalogApi.describe(catalog);
  const user = messages.findLastIndex(message => message.role === 'user');
  const content = String(messages[user].content);
  if (!content.includes(`CATALOG:\n${full}\n`)) { step('V2_STAGED', { used: false, reason: 'prompt_shape' }); return null; }
  const second = [...messages];
  second[user] = { ...messages[user], content: content.replace(`CATALOG:\n${full}\n`, () => `CHOSEN (stage A): root=${chosen.root}${chosen.operation ? `, operation=${chosen.operation}` : ''}\n`
    + `CATALOG:\n${catalogApi.describe(sub)}\n`) };
  second.splice(1, 0, { role: 'system', content: pack.prompt('contract_stage_b') });
  const parameters = structuredClone(definition.function.parameters);
  parameters.properties.root = { type: 'string', enum: [catalogApi.table(catalog, chosen.root).tableName] };
  const response = await dispatch([{ type: 'function', function: { ...definition.function, parameters } }], second, 'v2_contract');
  step('V2_STAGED', { used: true, root: chosen.root, operation: chosen.operation || null, tables: sub.tables.size, of: catalog.tables.size });
  return response;
}

module.exports = { applies, candidates, stageADefinition, stageAMessages, subCatalog, run, ROOT_LIMIT };
