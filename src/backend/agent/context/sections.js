'use strict';

// The parts of a stage's prompt (04 §F.1). Each section: { id, priority (0 = never dropped),
// stable (belongs to the cacheable beginning), messages }. fromStage() splits what a step
// built today into sections without changing a byte: the step's rules, the request clock, and
// the rest (history, data, the question).

const section = (id, messages, { priority = 1, stable = false } = {}) => ({ id, priority, stable, messages });

// stageMessages: the step's messages; conversation: the agent loop's own conversation (it
// already carries the clock); clock: the request-time instruction.
function fromStage(stageMessages, { clock, conversation = null } = {}) {
  if (stageMessages === conversation) return [section('conversation', stageMessages, { priority: 0 })];
  const sections = [];
  const rest = stageMessages[0]?.role === 'system' ? stageMessages.slice(1) : stageMessages;
  if (stageMessages[0]?.role === 'system') sections.push(section('rules', [stageMessages[0]], { priority: 0, stable: true }));
  sections.push(section('clock', [{ role: 'system', content: clock }], { priority: 0 }));
  const lastUser = rest.findLastIndex(message => message.role === 'user');
  if (lastUser > 0) sections.push(section('history', rest.slice(0, lastUser), { priority: 2 }));
  if (lastUser >= 0) sections.push(section('user', rest.slice(lastUser), { priority: 0 }));
  else if (rest.length) sections.push(section('history', rest, { priority: 2 }));
  return sections;
}

// A system message made of named parts (04 §F.1), joined exactly as the caller wrote them: empty
// parts are left out, the others joined with `separator` (each part may carry its own leading
// text in `before`). Returns the content and the tokens of each part, for the trace.
function joinParts(parts, separator = '') {
  const { estimateTokens } = require('../../llm/tokens');
  const kept = parts.filter(part => part && part.text);
  const footprint = {};
  for (const part of kept) footprint[part.id] = (footprint[part.id] || 0) + estimateTokens(`${part.before || ''}${part.text}`);
  return { content: kept.map(part => `${part.before || ''}${part.text}`).join(separator), footprint };
}

module.exports = { section, fromStage, joinParts };
