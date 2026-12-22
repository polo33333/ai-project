'use strict';

// constrained: no reliable native tool calling, but the server can hold the answer to a JSON
// schema (json_schema / grammar). The schema fixes the shape {tool, arguments} or {final} and
// the tool name to the offered ones; the arguments are checked afterwards with Ajv against the
// chosen tool's own schema (the harness's usual check, then its repair round with the errors).
// One step with a name enum instead of a oneOf union: dialects that drop oneOf (Gemini, Ollama
// grammars) keep it.
const shared = require('./shared');

function schemaFor(definitions) {
  return { type: 'object', additionalProperties: false, required: ['tool'],
    properties: { tool: { type: 'string', enum: [...definitions.map(shared.nameOf), 'final'] },
      arguments: { type: 'object' }, final: { type: 'string' } } };
}

function request({ provider, messages, definitions, compact = false }) {
  const note = 'Tools you may use (call at most one per answer):\n' + shared.catalog(definitions, { compact })
    + '\nAnswer with one JSON object: {"tool":"<name>","arguments":{...}} to use a tool, or {"tool":"final","final":"<your answer to the user>"} when no tool is needed.';
  return { provider: { ...provider, responseFormat: schemaFor(definitions) }, messages: withNote(messages, note), tools: [] };
}

// The note joins the first system message (local chat templates may allow only one).
function withNote(messages, note) {
  if (messages[0]?.role === 'system') return [{ ...messages[0], content: `${messages[0].content}\n\n${note}` }, ...messages.slice(1)];
  return [{ role: 'system', content: note }, ...messages];
}

const normalize = (response, definitions, options = {}) => shared.normalize(response, definitions, { ...options, mode: 'constrained' });

module.exports = { mode: 'constrained', request, normalize, schemaFor, withNote };
