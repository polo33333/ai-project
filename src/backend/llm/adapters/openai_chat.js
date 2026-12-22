'use strict';

// OpenAI chat completions and every server that speaks it: OpenAI, vLLM, llama.cpp,
// LM Studio, LiteLLM, OpenRouter, DeepSeek, Gemini's /openai endpoint.
// Same requests and answers as assistant/adapters/openai.js, plus (04 §A.2):
//   - response_format from provider.responseFormat ('json' -> json_object, a schema ->
//     json_schema); the old adapter dropped it, so local servers never got a schema;
//   - the provider's temperature is used (the old adapter always sent 0.3; 0.3 stays the default).
const { readJsonStream, reasoningEmitter, isEventStream, wantsStream, outputReserve, post } = require('./sse');

const protocol = 'openai_chat';

function responseFormat(format, { strict = false } = {}) {
  if (!format) return null;
  if (format === 'json' || format === 'json_object') return { type: 'json_object' };
  if (typeof format === 'object') return { type: 'json_schema', json_schema: { name: 'response', schema: format, strict } };
  return null;
}

function build({ provider, messages, tools, options = {} }) {
  const body = {
    model: provider.model || 'gpt-4o-mini',
    messages,
    temperature: provider.temperature ?? 0.3,
    max_tokens: outputReserve(provider)
  };
  if (provider.supportsToolCalling && tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  if (wantsStream(provider, options)) body.stream = true;
  const format = responseFormat(provider.responseFormat, { strict: provider.strictSchema === true });
  // Reasoning models: only when a level was asked for (strategies/reasoning.js); unset sends nothing.
  if (provider.reasoningEffort) body.reasoning_effort = provider.reasoningEffort;
  if (format) body.response_format = format;
  return { url: `${provider.baseUrl}/chat/completions`, headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${provider.apiKey}` }, body };
}

function classifyError(status, text) {
  let errMsg = `HTTP ${status}`;
  try {
    const payload = JSON.parse(text);
    const apiError = payload?.error || payload;
    const parts = [apiError?.message, apiError?.code != null ? `code=${apiError.code}` : null, apiError?.metadata?.raw,
      apiError?.metadata?.provider_name ? `upstream=${apiError.metadata.provider_name}` : null].filter(Boolean);
    if (parts.length > 0) errMsg = parts.join(' | ');
  } catch (_) {
    const compactBody = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (compactBody) errMsg = compactBody;
  }
  return Object.assign(new Error(`OpenAI/compat API HTTP ${status}: ${errMsg}`), { status });
}

// Stream pieces -> one completion, calling the listeners as text, reasoning and tool calls arrive.
function streamState(options = {}, emit = () => {}) {
  const message = { content: '', reasoning_content: '', tool_calls: [] };
  let finish_reason = null, usage;
  return {
    parseChunk(chunk) {
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.find(item => item.index === 0 || item.index == null);
      if (!choice) return;
      if (choice.finish_reason) finish_reason = choice.finish_reason;
      const delta = choice.delta || {};
      if (delta.tool_calls?.length) options.onToolCall?.();
      message.content += delta.content || '';
      if (delta.content) options.onAnswer?.(delta.content);
      const reasoning = delta.reasoning_content || delta.reasoning || '';
      message.reasoning_content += reasoning;
      emit(reasoning);
      for (const part of delta.tool_calls || []) {
        const index = part.index || 0;
        const call = message.tool_calls[index] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (part.id) call.id = part.id;
        call.function.name += part.function?.name || '';
        call.function.arguments += part.function?.arguments || '';
      }
    },
    result() {
      if (!finish_reason) throw new Error('Provider stream ended before completion');
      message.tool_calls = message.tool_calls.filter(Boolean);
      return { choices: [{ message, finish_reason }], usage };
    }
  };
}

function parse(data) {
  const choice = data.choices?.[0];
  if (!choice) throw new Error('Không nhận được response từ API.');
  return {
    role: 'assistant',
    reasoning_content: choice.message?.reasoning_content || undefined,
    content: choice.message?.content || null,
    tool_calls: choice.message?.tool_calls || null,
    finish_reason: choice.finish_reason,
    usage: data.usage ? { inputTokens: data.usage.prompt_tokens || 0, outputTokens: data.usage.completion_tokens || 0, totalTokens: data.usage.total_tokens || 0 } : null
  };
}

const STREAM_UNSUPPORTED = /stream(?:ing)?[\s\S]{0,100}(?:unsupported|not supported|not support)|(?:unsupported|not supported|not support)[\s\S]{0,100}stream/i;

async function call(provider, messages, tools, signal, options = {}) {
  const emit = reasoningEmitter(options.onReasoning);
  const spec = build({ provider, messages, tools, options });
  let res = await post(spec, signal);
  // A server that cannot stream says so: ask once more without streaming.
  if (!res.ok && spec.body.stream && [400, 422, 501].includes(res.status) && STREAM_UNSUPPORTED.test(await res.clone().text())) {
    delete spec.body.stream; res = await post(spec, signal);
  }
  if (!res.ok) throw classifyError(res.status, await res.text());
  let data;
  if (spec.body.stream && res.body && isEventStream(res)) {
    const state = streamState(options, emit);
    await readJsonStream(res, chunk => state.parseChunk(chunk), true);
    data = state.result();
  } else {
    data = await res.json();
    emit(data.choices?.[0]?.message?.reasoning_content || data.choices?.[0]?.message?.reasoning);
  }
  return parse(data);
}

module.exports = { protocol, build, parse, streamState, classifyError, responseFormat, call };
