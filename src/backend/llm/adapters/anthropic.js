'use strict';

// Anthropic Messages API. Same requests and answers as assistant/adapters/anthropic.js for a
// call without listeners, plus (04 §A.2, audit P3: the old adapter ignored its options):
//   - streaming when someone listens to the text or reasoning (onAnswer / onReasoning);
//   - extended thinking when the provider sets thinkingBudget; thinking blocks (with their
//     signatures) come back as rawContent, an opaque part, and are sent back unchanged with the
//     tool calls of the next turn, as the API requires;
//   - the provider's temperature (0.3 stays the default; thinking requires the API default).
// The prompt cache breakpoint on the first system block is kept (ANTHROPIC_PROMPT_CACHE).
const { readJsonStream, reasoningEmitter, isEventStream, wantsStream, outputReserve, post } = require('./sse');

const protocol = 'anthropic';

function convert(messages) {
  const result = [];
  for (const m of messages) {
    if (m.role === 'tool') {
      let contentObj;
      try { contentObj = JSON.parse(m.content); } catch (_) { contentObj = m.content; }
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj) };
      // Consecutive tool results share one user message.
      const last = result[result.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content)) last.content.push(block);
      else result.push({ role: 'user', content: [block] });
    } else if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      if (Array.isArray(m.rawContent) && m.rawContent.length) { result.push({ role: 'assistant', content: m.rawContent }); continue; }
      const parts = [];
      if (m.content) parts.push({ type: 'text', text: m.content });
      for (const tc of m.tool_calls) {
        let input = {};
        try { input = JSON.parse(tc.function?.arguments || '{}'); } catch (_) { /* empty input */ }
        parts.push({ type: 'tool_use', id: tc.id || `tool-${Date.now()}`, name: tc.function?.name, input });
      }
      result.push({ role: 'assistant', content: parts });
    } else if (m.role === 'assistant') {
      if (m.content) result.push({ role: 'assistant', content: m.content });
    } else if (m.role === 'user') {
      result.push({ role: 'user', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
    }
  }
  return result;
}

// input_tokens excludes prompt-cache reads and writes; they count as input so quotas and
// budgets see the full prompt, with the cached share reported apart.
function usageOf(usage) {
  if (!usage) return null;
  const cached = usage.cache_read_input_tokens || 0;
  const written = usage.cache_creation_input_tokens || 0;
  const inputTokens = (usage.input_tokens || 0) + cached + written;
  return { inputTokens, outputTokens: usage.output_tokens || 0, totalTokens: inputTokens + (usage.output_tokens || 0), cachedInputTokens: cached, cacheWriteTokens: written };
}

function build({ provider, messages, tools, options = {} }) {
  const systemMessages = messages.filter(m => m.role === 'system' && m.content);
  const body = {
    model: provider.model || 'claude-3-5-sonnet-20241022',
    max_tokens: outputReserve(provider),
    messages: convert(messages.filter(m => m.role !== 'system')),
    temperature: provider.temperature ?? 0.3
  };
  const budget = Number(provider.thinkingBudget);
  if (budget >= 1024) {
    body.thinking = { type: 'enabled', budget_tokens: budget };
    body.max_tokens += budget;
    delete body.temperature;
  }
  const promptCache = process.env.ANTHROPIC_PROMPT_CACHE !== 'false';
  if (systemMessages.length) body.system = systemMessages.map((m, index) => ({ type: 'text', text: String(m.content), ...(promptCache && index === 0 ? { cache_control: { type: 'ephemeral' } } : {}) }));
  if (provider.supportsToolCalling && tools && tools.length > 0) body.tools = tools.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
  if (wantsStream(provider, options)) body.stream = true;
  return { url: `${provider.baseUrl || 'https://api.anthropic.com'}/v1/messages`,
    headers: { 'Content-Type': 'application/json', 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' }, body };
}

function classifyError(status, text) {
  let errMsg = `HTTP ${status}`;
  try { errMsg = JSON.parse(text).error?.message || errMsg; } catch (_) { /* plain text */ }
  return Object.assign(new Error(`Anthropic API: ${errMsg}`), { status });
}

// Stream events -> the message object the non-streaming API returns.
function streamState(options = {}, emit = () => {}) {
  const message = { content: [], stop_reason: null, usage: {} };
  const json = new Map();
  let stopped = false;
  return {
    parseChunk(event) {
      if (event.type === 'message_start') Object.assign(message.usage, event.message?.usage || {});
      else if (event.type === 'content_block_start') {
        const block = { ...event.content_block };
        if (block.type === 'tool_use') { block.input = {}; json.set(event.index, ''); options.onToolCall?.(); }
        if (block.type === 'text') block.text = block.text || '';
        if (block.type === 'thinking') block.thinking = block.thinking || '';
        message.content[event.index] = block;
      } else if (event.type === 'content_block_delta') {
        const block = message.content[event.index], delta = event.delta || {};
        if (delta.type === 'text_delta') { block.text += delta.text; options.onAnswer?.(delta.text); }
        else if (delta.type === 'thinking_delta') { block.thinking += delta.thinking; emit(delta.thinking); }
        else if (delta.type === 'signature_delta') block.signature = (block.signature || '') + delta.signature;
        else if (delta.type === 'input_json_delta') json.set(event.index, json.get(event.index) + delta.partial_json);
      } else if (event.type === 'content_block_stop') {
        const block = message.content[event.index];
        if (block?.type === 'tool_use') { try { block.input = JSON.parse(json.get(event.index) || '{}'); } catch (_) { block.input = {}; } }
      } else if (event.type === 'message_delta') {
        if (event.delta?.stop_reason) message.stop_reason = event.delta.stop_reason;
        Object.assign(message.usage, event.usage || {});
      } else if (event.type === 'message_stop') stopped = true;
    },
    result() {
      if (!stopped) throw new Error('Anthropic stream ended before completion');
      message.content = message.content.filter(Boolean);
      return message;
    }
  };
}

function parse(data) {
  const text = data.content?.filter(b => b.type === 'text').map(b => b.text).join('\n') || null;
  const toolUse = data.content?.filter(b => b.type === 'tool_use') || [];
  if (!toolUse.length) return { role: 'assistant', content: text, finish_reason: data.stop_reason, tool_calls: null, usage: usageOf(data.usage) };
  const thinking = data.content.some(b => b.type === 'thinking' || b.type === 'redacted_thinking');
  return {
    role: 'assistant', content: text, finish_reason: data.stop_reason, usage: usageOf(data.usage),
    tool_calls: toolUse.map((block, index) => ({ id: block.id || `claude-tool-${Date.now()}-${index}`, type: 'function',
      function: { name: block.name, arguments: JSON.stringify(block.input || {}) } })),
    ...(thinking ? { rawContent: data.content } : {})
  };
}

async function call(provider, messages, tools, signal, options = {}) {
  const emit = reasoningEmitter(options.onReasoning);
  const spec = build({ provider, messages, tools, options });
  const res = await post(spec, signal);
  if (!res.ok) throw classifyError(res.status, await res.text());
  if (spec.body.stream && res.body && isEventStream(res)) {
    const state = streamState(options, emit);
    await readJsonStream(res, event => state.parseChunk(event), true);
    return parse(state.result());
  }
  const data = await res.json();
  for (const block of data.content || []) if (block.type === 'thinking') emit(block.thinking);
  return parse(data);
}

module.exports = { protocol, build, parse, streamState, classifyError, convert, usageOf, call };
