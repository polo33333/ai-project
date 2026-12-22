'use strict';

// What constrained and emulated share: the tool list written for the model, and turning its
// one JSON answer ({"tool","arguments"} or {"final"}) into a tool_call or a plain answer.
const { extract } = require('../../../llm/strategies/json_extract');
const { specOf } = require('../tool_spec');

const nameOf = definition => definition.function?.name || definition.name;
const fnOf = definition => definition.function || definition;

function catalog(definitions, { compact = false } = {}) {
  return definitions.map(definition => {
    const fn = fnOf(definition);
    const description = compact ? specOf(fn.name, fn).compact : fn.description;
    return `- ${fn.name}: ${description}\n  arguments schema: ${JSON.stringify(fn.parameters || { type: 'object' })}`;
  }).join('\n');
}

// The answer as the rest of the harness reads it: tool_calls for a tool, content for a final
// answer. Text that holds no such JSON stays the model's answer, as today.
function normalize(response, definitions, { tags, mode } = {}) {
  const names = new Set(definitions.map(nameOf));
  const found = extract({ content: response?.content ?? '' }, { tags });
  const value = found.ok ? found.value : null;
  const name = value?.tool ?? value?.name;
  if (value && typeof name === 'string' && name !== 'final' && names.has(name)) {
    const args = value.arguments ?? value.args ?? value.parameters ?? {};
    return { ...response, content: '', toolMode: mode, toolJsonRepaired: found.repaired || undefined,
      tool_calls: [{ id: `${mode}-${Date.now().toString(36)}`, type: 'function', function: { name, arguments: JSON.stringify(args && typeof args === 'object' ? args : {}) } }] };
  }
  if (value && (typeof value.final === 'string' || (name === 'final' && typeof (value.final ?? value.answer) === 'string'))) {
    return { ...response, content: String(value.final ?? value.answer), toolMode: mode };
  }
  return { ...response, toolMode: mode };
}

module.exports = { catalog, normalize, nameOf, fnOf };
