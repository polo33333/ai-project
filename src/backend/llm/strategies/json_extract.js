'use strict';

// Finding the JSON in a model's answer (04 §A.5 step 1), in this order:
//   native      the answer is already an object (structured output parsed by the adapter)
//   tool_args   the arguments of the first tool call
//   text        the whole text (after reasoning tags are removed)
//   fenced      a ```json block (also one the model did not close)
//   balanced    the first balanced {…} or […] outside strings
//   truncated   from the first { or [ to the end, when the answer was cut off
// Each candidate is parsed as it is, then after syntax repair (json_repair.js). Prose is never
// "repaired": only candidates that start with { or [ are.

const { repair } = require('./json_repair');

const DEFAULT_TAGS = [['<think>', '</think>'], ['<thinking>', '</thinking>'], ['<reasoning>', '</reasoning>']];

function stripReasoning(text, tags = DEFAULT_TAGS) {
  let value = String(text ?? '');
  for (const [open, close] of tags) {
    const pattern = new RegExp(`${escape(open)}[\\s\\S]*?(?:${escape(close)}|$)`, 'gi');
    value = value.replace(pattern, '');
    // A closing tag without its opening one: the reasoning started before the text we got.
    const end = value.toLowerCase().lastIndexOf(close.toLowerCase());
    if (end >= 0) value = value.slice(end + close.length);
  }
  return value.trim();
}
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The first balanced {…} or […] that starts at or after `from`, skipping strings.
function balanced(text, from = 0) {
  for (let start = text.slice(from).search(/[{[]/); start >= 0;) {
    const begin = from + start;
    const stack = [];
    let quote = null;
    for (let index = begin; index < text.length; index++) {
      const c = text[index];
      if (quote) { if (c === '\\') index++; else if (c === quote) quote = null; continue; }
      if (c === '"') { quote = c; continue; }
      if (c === '{' || c === '[') stack.push(c);
      else if (c === '}' || c === ']') {
        if (stack.at(-1) !== (c === '}' ? '{' : '[')) break;
        stack.pop();
        if (!stack.length) return { text: text.slice(begin, index + 1), start: begin, end: index + 1 };
      }
    }
    const next = text.slice(begin + 1).search(/[{[]/);
    start = next < 0 ? -1 : begin + 1 + next - from;
  }
  return null;
}

function candidates(text) {
  const list = [];
  const add = (source, value) => { const trimmed = String(value || '').trim(); if (trimmed && !list.some(item => item.text === trimmed)) list.push({ source, text: trimmed }); };
  add('text', text);
  for (const match of text.matchAll(/```(?:json|JSON|json5)?[ \t]*\n?([\s\S]*?)(?:```|$)/g)) add('fenced', match[1]);
  for (let from = 0, found = balanced(text, from); found; found = balanced(text, from)) { add('balanced', found.text); from = found.end; }
  const first = text.search(/[{[]/);
  if (first >= 0) add('truncated', text.slice(first));
  return list;
}

const fits = (value, want) => want === 'any' ? value !== undefined
  : want === 'array' ? Array.isArray(value) : value !== null && typeof value === 'object' && !Array.isArray(value);

// input: a string, an adapter answer ({ content, tool_calls }) or an already parsed value.
// Returns { ok, value, source, repaired, changes, error }.
function extract(input, { want = 'object', tags = DEFAULT_TAGS, toolName = null } = {}) {
  if (input !== null && typeof input === 'object' && !('content' in input) && !('tool_calls' in input)) {
    return fits(input, want) ? { ok: true, value: input, source: 'native', repaired: false, changes: [] } : { ok: false, error: 'JSON_NOT_FOUND', source: 'native' };
  }
  if (input && typeof input === 'object') {
    const call = (input.tool_calls || []).find(item => !toolName || (item.function?.name || item.name) === toolName);
    if (call) {
      const args = call.function?.arguments ?? call.arguments ?? call.args;
      const found = typeof args === 'string' ? extract(args, { want, tags }) : fits(args, want) ? { ok: true, value: args, repaired: false, changes: [] } : { ok: false };
      if (found.ok) return { ...found, source: 'tool_args' };
    }
    if (input.content && typeof input.content === 'object') return extract(input.content, { want, tags });
    input = typeof input.content === 'string' ? input.content : '';
  }
  const text = stripReasoning(input, tags);
  if (!text) return { ok: false, error: 'JSON_NOT_FOUND', source: null };
  let lastError = 'JSON_NOT_FOUND';
  for (const candidate of candidates(text)) {
    try {
      const value = JSON.parse(candidate.text);
      if (fits(value, want)) return { ok: true, value, source: candidate.source, repaired: false, changes: [] };
    } catch (error) { lastError = `JSON_INVALID: ${error.message}`; }
    if (!/^[{[]/.test(candidate.text)) continue;
    const fixed = repair(candidate.text);
    if (!fixed.changes.length) continue;
    try {
      const value = JSON.parse(fixed.text);
      if (fits(value, want)) return { ok: true, value, source: candidate.source, repaired: true, changes: fixed.changes };
    } catch (error) { lastError = `JSON_INVALID: ${error.message}`; }
  }
  return { ok: false, error: lastError, source: null };
}

module.exports = { extract, stripReasoning, balanced, DEFAULT_TAGS };
