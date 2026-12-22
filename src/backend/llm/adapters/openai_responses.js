'use strict';

// OpenAI Responses API. Same requests and answers as assistant/adapters/openai_responses.js:
// the encrypted reasoning items come back as responseItems (an opaque part in the gateway
// format, llm/messages.js) and are sent back unchanged on the next turn. Structured output
// uses text.format when provider.responseFormat holds a schema.
const { readJsonStream, reasoningEmitter, outputReserve, post } = require('./sse');

const protocol = 'openai_responses';

function input(messages) {
  return messages.map(message => {
    if (message.role === 'assistant' && message.responseItems?.length) return message.responseItems;
    if (message.role === 'tool') return { type: 'function_call_output', call_id: message.tool_call_id, output: String(message.content || '') };
    if (message.role === 'assistant' && message.tool_calls?.length) return [
      ...(message.content ? [{ role: 'assistant', content: message.content }] : []),
      ...message.tool_calls.map(call => ({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments }))
    ];
    return { role: message.role, content: message.content || '' };
  }).flat();
}

function build({ provider, messages, tools }) {
  const body = {
    model: provider.model, input: input(messages), stream: true, store: false, include: ['reasoning.encrypted_content'],
    reasoning: { summary: 'auto', ...(provider.reasoningEffort ? { effort: provider.reasoningEffort } : {}) },
    max_output_tokens: outputReserve(provider)
  };
  if (provider.supportsToolCalling && tools?.length) body.tools = tools.map(tool => ({ type: 'function', ...tool.function }));
  if (provider.responseFormat && typeof provider.responseFormat === 'object') body.text = { format: { type: 'json_schema', name: 'response', schema: provider.responseFormat, strict: provider.strictSchema === true } };
  else if (provider.responseFormat === 'json') body.text = { format: { type: 'json_object' } };
  return { url: `${provider.baseUrl.replace(/\/$/, '')}/responses`, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.apiKey}` }, body };
}

const classifyError = (status, text) => Object.assign(new Error(`OpenAI Responses HTTP ${status}: ${String(text || '').slice(0, 300)}`), { status });

function streamState(options = {}, emit = () => {}) {
  let response;
  return {
    parseChunk(event) {
      if (event.type === 'response.output_item.added' && event.item?.type === 'function_call') options.onToolCall?.();
      if (event.type === 'response.reasoning_summary_text.delta') emit(event.delta);
      if (event.type === 'response.output_text.delta') options.onAnswer?.(event.delta);
      if (event.type === 'response.completed' || event.type === 'response.incomplete') response = event.response;
      if (event.type === 'response.failed' || event.type === 'error') throw new Error(event.response?.error?.message || event.message || 'OpenAI response failed');
    },
    result() {
      if (!response) throw new Error('OpenAI stream ended before completion');
      return response;
    }
  };
}

function parse(response) {
  const calls = (response.output || []).filter(item => item.type === 'function_call');
  return {
    role: 'assistant', responseItems: response.output,
    content: (response.output || []).filter(item => item.type === 'message').flatMap(item => item.content || []).filter(item => item.type === 'output_text').map(item => item.text).join('\n') || null,
    tool_calls: calls.length ? calls.map(item => ({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } })) : null,
    finish_reason: response.status === 'incomplete' ? 'length' : calls.length ? 'tool_calls' : 'stop',
    usage: response.usage ? { inputTokens: response.usage.input_tokens || 0, outputTokens: response.usage.output_tokens || 0, totalTokens: response.usage.total_tokens || 0 } : null
  };
}

async function call(provider, messages, tools, signal, options = {}) {
  const spec = build({ provider, messages, tools, options });
  const res = await post(spec, signal);
  if (!res.ok) throw classifyError(res.status, await res.text());
  const state = streamState(options, reasoningEmitter(options.onReasoning));
  await readJsonStream(res, event => state.parseChunk(event), true);
  return parse(state.result());
}

module.exports = { protocol, build, parse, streamState, classifyError, input, call };
