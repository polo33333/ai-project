'use strict';

// emulated: neither native tools nor a schema-holding server. The tool list (with each
// schema) goes into the system prompt and the model answers with one JSON block; it is found
// in the text and repaired for syntax (llm/strategies/json_extract.js), then checked by the
// harness with Ajv like any other call. This is what a non-Ollama model without native tool
// calling gets instead of having its tools silently dropped (T3).
const shared = require('./shared');
const { withNote } = require('./constrained');

function request({ provider, messages, definitions, compact = false }) {
  const note = 'You can use these tools (at most one per answer):\n' + shared.catalog(definitions, { compact })
    + '\nTo use a tool, answer with exactly one JSON block and nothing else: {"tool":"<name>","arguments":{...}} — the arguments must match that tool\'s schema.'
    + '\nWhen no tool is needed, answer the user normally in plain text (or {"final":"<answer>"}).';
  const { responseFormat, ...rest } = provider;   // eslint-disable-line no-unused-vars
  return { provider: rest, messages: withNote(messages, note), tools: [] };
}

const normalize = (response, definitions, options = {}) => shared.normalize(response, definitions, { ...options, mode: 'emulated' });

module.exports = { mode: 'emulated', request, normalize };
