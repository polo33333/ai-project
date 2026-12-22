'use strict';

// Old harness messages (OpenAI chat shape plus provider fields) <-> gateway messages (role +
// parts, llm/types.js). Phase 2: the conversion and its tests; Phase 3 uses it at the gateway
// boundary while the harness still builds old messages.
//
// Lossless means toLegacy(fromLegacy(m)) serializes to the same JSON as m: every field a model
// or the harness reads comes back, with the same value. Keys holding undefined are not kept
// (JSON drops them too). Old fields:
//   role, content            string | '' | null | absent | any other value (kept as is)
//   tool_calls               [{ id, type: 'function', function: { name, arguments } }]
//   tool_call_id, name, tool_name   tool results (tool_name: Ollama)
//   images                   [{ mimeType, data }] attachments on a user message
//   reasoning_content        OpenAI-compatible thinking; thinking: Ollama thinking
//   rawParts                 Gemini parts with thought / thoughtSignature, sent back unchanged
//   responseItems            OpenAI Responses API output items, sent back unchanged
//   backendGenerated         harness flag, never sent to a model
// Anything else is carried in legacy.extra and put back.

const types = require('./types');
const { parts: P } = types;

const KNOWN = new Set(['role', 'content', 'tool_calls', 'tool_call_id', 'name', 'tool_name', 'images', 'rawParts',
  'responseItems', 'reasoning_content', 'thinking', 'backendGenerated']);
const REASONING_FIELDS = ['reasoning_content', 'thinking'];
const defined = value => value !== undefined;
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function parseArgs(text) {
  if (text && typeof text === 'object') return { args: text, exact: true };
  try {
    const args = JSON.parse(text || '{}');
    if (args && typeof args === 'object' && !Array.isArray(args)) return { args, exact: JSON.stringify(args) === text };
  } catch { /* the model wrote invalid JSON: keep its text */ }
  return { args: {}, exact: false };
}

// One old tool call -> a part, or null when its shape is not the usual one (then kept as is).
function callPart(call) {
  if (!call || typeof call !== 'object' || call.type !== 'function' || !call.id || !call.function?.name) return null;
  if (Object.keys(call).some(key => !['id', 'type', 'function'].includes(key))) return null;
  if (Object.keys(call.function).some(key => !['name', 'arguments'].includes(key))) return null;
  if (typeof call.function.arguments !== 'string') return null;
  const { args, exact } = parseArgs(call.function.arguments);
  return P.toolCall(call.id, call.function.name, args, exact ? undefined : call.function.arguments);
}

function fromLegacy(old) {
  if (!old || typeof old !== 'object' || !types.ROLES.includes(old.role)) throw Object.assign(new TypeError(`LLM_MESSAGE_INVALID: role ${old?.role}`), { code: 'LLM_MESSAGE_INVALID' });
  const parts = [], legacy = {}, meta = {};
  for (const field of REASONING_FIELDS) if (defined(old[field])) {
    if (typeof old[field] === 'string') parts.push(P.reasoning({ text: old[field], source: field }));
    else (legacy.extra ||= {})[field] = old[field];
  }

  const toolResult = old.role === 'tool' && defined(old.tool_call_id) && old.tool_call_id !== null && old.tool_call_id !== '';
  if (toolResult) {
    parts.push(P.toolResult(old.tool_call_id, old.name ?? old.tool_name ?? '', old.content));
    if (!defined(old.content)) legacy.content = 'absent';
    if (!defined(old.name)) legacy.noName = true;
    if (defined(old.tool_name)) legacy.toolName = old.tool_name;
    if (defined(old.name) && typeof old.name !== 'string') legacy.name = old.name;
  } else {
    if (!defined(old.content)) legacy.content = 'absent';
    else if (old.content === null) legacy.content = 'null';
    else if (old.content === '') legacy.content = 'empty';
    else if (typeof old.content === 'string') parts.push(P.text(old.content));
    else { legacy.content = 'raw'; legacy.contentRaw = old.content; parts.push(P.text(JSON.stringify(old.content))); }
    // A tool message without a call id, or a name on another role: kept as old fields.
    for (const field of ['tool_call_id', 'name', 'tool_name']) if (defined(old[field])) (legacy.extra ||= {})[field] = old[field];
  }

  if (defined(old.images)) {
    const usual = Array.isArray(old.images) && old.images.every(item => item && typeof item.data === 'string' && item.mimeType
      && Object.keys(item).every(key => key === 'mimeType' || key === 'data'));
    if (usual && old.role === 'user') old.images.forEach(item => parts.push(P.image(item.mimeType, item.data)));
    else (legacy.extra ||= {}).images = old.images;
  }

  if (defined(old.tool_calls)) {
    const calls = Array.isArray(old.tool_calls) ? old.tool_calls.map(callPart) : null;
    if (old.role === 'assistant' && calls && calls.every(Boolean)) {
      parts.push(...calls);
      if (!calls.length) legacy.toolCalls = 'empty';
    } else if (old.tool_calls === null) legacy.toolCalls = 'null';
    else (legacy.extra ||= {}).tool_calls = old.tool_calls;
  }

  if (defined(old.rawParts)) parts.push(P.opaque('gemini', 'gemini_parts', old.rawParts));
  if (defined(old.responseItems)) parts.push(P.opaque('openai', 'responses_items', old.responseItems));
  if (defined(old.backendGenerated)) meta.backendGenerated = old.backendGenerated;
  for (const [key, value] of Object.entries(old)) if (!KNOWN.has(key) && defined(value)) (legacy.extra ||= {})[key] = value;
  return types.message(old.role, parts, { meta, legacy });
}

function toLegacy(msg) {
  const legacy = msg.legacy || {};
  const out = { role: msg.role };
  const byType = type => msg.parts.filter(part => part.type === type);

  for (const part of byType('reasoning')) out[part.source || 'reasoning_content'] = part.text ?? '';

  const result = byType('tool_result')[0];
  if (result) {
    if (legacy.content !== 'absent') out.content = result.content;
    out.tool_call_id = result.callId;
    if (defined(legacy.name)) out.name = legacy.name;
    else if (!legacy.noName) out.name = result.name;
    if (defined(legacy.toolName)) out.tool_name = legacy.toolName;
  } else if (legacy.content === 'null') out.content = null;
  else if (legacy.content === 'empty') out.content = '';
  else if (legacy.content === 'raw') out.content = legacy.contentRaw;
  else if (legacy.content !== 'absent') out.content = byType('text').map(part => part.text).join('');

  const images = byType('image');
  if (images.length) out.images = images.map(part => ({ mimeType: part.mime, data: part.data }));

  const calls = byType('tool_call');
  if (calls.length) out.tool_calls = calls.map(part => ({ id: part.id, type: 'function',
    function: { name: part.name, arguments: part.argsText ?? JSON.stringify(part.args) } }));
  else if (legacy.toolCalls === 'empty') out.tool_calls = [];
  else if (legacy.toolCalls === 'null') out.tool_calls = null;

  for (const part of byType('opaque')) {
    if (part.provider === 'gemini' && part.kind === 'gemini_parts') out.rawParts = part.data;
    else if (part.provider === 'openai' && part.kind === 'responses_items') out.responseItems = part.data;
  }
  if (defined(msg.meta?.backendGenerated)) out.backendGenerated = msg.meta.backendGenerated;
  Object.assign(out, legacy.extra || {});
  return out;
}

const fromLegacyAll = list => (list || []).map(fromLegacy);
const toLegacyAll = list => (list || []).map(toLegacy);

// For tests and the benchmark: the messages that would not come back unchanged.
function roundTripFailures(list) {
  return (list || []).map((old, index) => {
    try {
      const back = toLegacy(fromLegacy(old));
      return sameJson(normalize(old), normalize(back)) ? null : { index, old, back };
    } catch (error) { return { index, old, error: error.message }; }
  }).filter(Boolean);
}
// Same JSON regardless of key order.
function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, normalize(value[key])]));
  return value;
}

module.exports = { fromLegacy, toLegacy, fromLegacyAll, toLegacyAll, roundTripFailures };
