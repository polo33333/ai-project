'use strict';

// One list of tools for a run (04 §E.2, E.3). The harness and core.js both read the tool
// definitions through a ToolManager / tool_registry as before; forRun() adds each tool's spec
// and, by tier, chooses what the model is shown:
//   T1  every permitted tool, full descriptions (compact when the context is tight)
//   T2  at most 5 tools: those the question's words point to, then the step's usual ones;
//       compact descriptions
//   T3  none: the backend calls tools itself at each step (stepwise)
// The default (no tier) is today's behaviour: every permitted tool, unchanged.

const { specOf } = require('./tool_spec');

const T2_LIMIT = 5;
const nameOf = definition => definition.function?.name || definition.name;
const words = text => new Set(String(text || '').toLowerCase().normalize('NFC').split(/[^\p{L}\p{N}_]+/u).filter(word => word.length > 2));

// Tools a data question nearly always needs, in order (used to fill T2 after the matched ones).
const USUAL = ['search_schema', 'execute_sql_query', 'render_chart', 'export_data', 'search_knowledge_base', 'get_current_datetime'];

function score(definition, questionWords) {
  const fn = definition.function || definition;
  const own = words(`${fn.name.replace(/_/g, ' ')} ${fn.description}`);
  let hits = 0;
  for (const word of questionWords) if (own.has(word)) hits++;
  return hits;
}

function select(definitions, { tier = null, question = '', limit = T2_LIMIT, compact = false } = {}) {
  if (!tier) return definitions;
  if (tier === 'T3') return [];
  const shaped = (definition, short) => {
    if (!short) return definition;
    const spec = specOf(nameOf(definition), definition.function || definition);
    return definition.function ? { ...definition, function: { ...definition.function, description: spec.compact } } : { ...definition, description: spec.compact };
  };
  if (tier === 'T1') return definitions.map(definition => shaped(definition, compact));
  const questionWords = words(question);
  const ranked = definitions.map((definition, index) => ({ definition, index, score: score(definition, questionWords),
    usual: USUAL.indexOf(nameOf(definition)) }))
    .sort((a, b) => b.score - a.score || (a.usual < 0) - (b.usual < 0) || a.usual - b.usual || a.index - b.index);
  return ranked.slice(0, limit).sort((a, b) => a.index - b.index).map(item => shaped(item.definition, true));
}

// manager: a ToolManager (harness) — the same filter as today (settings, allow-list,
// permissions, availability) — then the tier's choice. Each entry: { definition, spec }.
function forRun(manager, context = {}, options = {}) {
  const definitions = select(manager.getToolDefinitions(context), options);
  return definitions.map(definition => ({ definition, spec: specOf(nameOf(definition), definition.function || definition) }));
}

module.exports = { forRun, select, score, T2_LIMIT };
