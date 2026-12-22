'use strict';

// Reasoning level per call (04 §D.8): one level, written into what each protocol reads.
//   default  nothing changes (today's behaviour: light stages already ask Gemini for less)
//   off | low | medium | high
// Returns { provider, options } copies; the inputs are not changed. Which protocol and how the
// model takes the setting come from its profile (llm/profiles): reasoning.control is
// 'budget' (Gemini 2.x, Anthropic), 'level' (Gemini 3), 'effort' (OpenAI reasoning models,
// gpt-oss on Ollama), 'toggle' (Qwen3 and other thinking models on Ollama) or 'none'.

const LEVELS = ['default', 'off', 'low', 'medium', 'high'];
const GEMINI_BUDGET = { off: 0, low: 512, medium: 1024, high: 8192 };
const ANTHROPIC_BUDGET = { off: 0, low: 1024, medium: 4096, high: 16384 };
const GEMINI_LEVEL = { off: 'LOW', low: 'LOW', medium: 'MEDIUM', high: 'HIGH' };   // Gemini 3 cannot switch thinking off

function apply(provider, options = {}, level = 'default', { protocol, control } = {}) {
  if (!LEVELS.includes(level)) throw Object.assign(new Error(`Unknown reasoning level: ${level}`), { code: 'REASONING_LEVEL_INVALID' });
  const out = { provider: { ...provider }, options: { ...options } };
  if (level === 'default') return { ...out, applied: null };
  const profile = protocol && control ? { protocol, control } : (() => {
    const p = require('../profiles/registry').profileOf(provider);
    return { protocol: protocol || p.protocol, control: control || p.reasoning?.control || 'none' };
  })();
  const set = (target, key, value) => { out[target][key] = value; };
  switch (profile.protocol) {
    case 'gemini':
      if (level === 'low') set('options', 'reasoningEffort', 'low');   // the adapter's existing light path
      else {
        // The adapter reads thinkingLevel for Gemini 3 models and thinkingBudget for 2.x: both are set.
        delete out.options.reasoningEffort;
        set('provider', 'thinkingLevel', GEMINI_LEVEL[level]);
        set('provider', 'thinkingBudget', GEMINI_BUDGET[level]);
      }
      break;
    case 'anthropic':
      set('provider', 'thinkingBudget', ANTHROPIC_BUDGET[level]);
      break;
    case 'ollama':
      if (profile.control === 'effort') set('provider', 'think', level === 'off' ? false : level);
      else if (profile.control === 'toggle') set('provider', 'think', level !== 'off');
      else return { ...out, applied: null };
      break;
    case 'openai_chat':
    case 'openai_responses':
      if (profile.control !== 'effort') return { ...out, applied: null };
      // OpenAI reasoning models take minimal/low/medium/high; "off" is the lowest they accept.
      set('provider', 'reasoningEffort', level === 'off' ? 'minimal' : level);
      break;
    default:
      return { ...out, applied: null };
  }
  return { ...out, applied: { level, protocol: profile.protocol, control: profile.control } };
}

module.exports = { LEVELS, apply, GEMINI_BUDGET, ANTHROPIC_BUDGET };
