'use strict';

// Protocol adapters of the gateway (04 §A.2). Only src/backend/llm/ requires this folder
// (tests/llm_boundary.test.js). Selection is the one the adapters they replaced made (Phase 8
// removed those), so every provider record keeps its protocol.

const openaiChat = require('./openai_chat');
const openaiResponses = require('./openai_responses');
const gemini = require('./gemini');
const anthropic = require('./anthropic');
const ollama = require('./ollama');

const ADAPTERS = Object.freeze({ openai_chat: openaiChat, openai_responses: openaiResponses, gemini, anthropic, ollama });

const REASONING_MODELS = /^(?:o[134](?:-|$)|gpt-[56])/;

// The protocol a provider speaks. options matter for one case: an OpenAI reasoning model asked
// to show its reasoning goes to the Responses API (as dispatchUnchecked does).
function protocolOf(provider = {}, options = {}) {
  const fmt = (provider.apiFormat || '').toLowerCase(), url = (provider.baseUrl || '').toLowerCase(), type = (provider.type || '').toLowerCase();
  if (fmt === 'openai-responses' || (typeof options.onReasoning === 'function' && provider.supportsStreaming !== false && provider.supportsReasoning !== false
    && !/chat/i.test(provider.model || '') && (provider.baseUrl || '').replace(/\/$/, '') === 'https://api.openai.com/v1' && REASONING_MODELS.test(provider.model || ''))) return 'openai_responses';
  if (fmt === 'ollama-decision') return 'ollama_decision';
  if (fmt === 'anthropic' || type === 'anthropic' || url.includes('anthropic.com')) return 'anthropic';
  if (fmt === 'gemini' || type === 'google' || type === 'google gemini api' || url.includes('googleapis.com') || url.includes('generativelanguage')) {
    // Gemini's OpenAI-compatible endpoint speaks chat completions.
    return (provider.baseUrl || '').includes('/openai') ? 'openai_chat' : 'gemini';
  }
  if (fmt === 'ollama' || type === 'local' || type === 'ollama (local)' || url.includes('11434')) return 'ollama';
  return 'openai_chat';
}

async function call(provider, messages, tools, signal, options = {}) {
  if (typeof fetch === 'undefined') throw new Error('Fetch API không khả dụng trong môi trường Node.js này (yêu cầu Node.js >= 18).');
  const protocol = protocolOf(provider, options);
  if (protocol === 'ollama_decision') return ollama.decide(provider, provider.decisionTask, signal);
  return ADAPTERS[protocol].call(provider, messages, tools, signal, options);
}

module.exports = { ADAPTERS, protocolOf, call };
