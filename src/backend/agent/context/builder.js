'use strict';

// Building a stage's messages from its sections (04 §F.1): stable sections first, the rest in
// the order given. Remote providers get the clock as its own system message after the rules
// (their cache keeps the unchanged beginning); local chat templates may require one leading
// system message, so there the clock joins it. The result equals what steps/dispatch.js built
// before (tests/agent_context.test.js), plus the tokens of each section.

const { estimateTokens } = require('../../llm/tokens');

function build(sections, { local = false } = {}) {
  const ordered = [...sections.filter(item => item.stable), ...sections.filter(item => !item.stable)];
  const footprint = {};
  let messages = [];
  for (const item of ordered) {
    footprint[item.id] = (footprint[item.id] || 0) + estimateTokens(item.messages);
    if (local && item.id === 'clock' && messages[0]?.role === 'system') {
      messages[0] = { ...messages[0], content: `${messages[0].content}\n${item.messages[0].content}` };
      continue;
    }
    messages = messages.concat(item.messages);
  }
  return { messages, footprint };
}

module.exports = { build };
