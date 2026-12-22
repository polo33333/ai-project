'use strict';

// Ollama native API (/api/chat), and its decision endpoint (/v1/systemone, apiFormat
// 'ollama-decision'). Same requests and answers as assistant/adapters/ollama.js and
// ollama_decision.js: num_ctx, num_predict, keep_alive, think, format from
// provider.responseFormat, and one retry without thinking when a thinking model spends its
// whole budget and leaves the answer empty.
const { readJsonStream, reasoningEmitter, wantsStream, post } = require('./sse');

const protocol = 'ollama';

function convert(messages = []) {
  return messages.map(message => {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      return { role: 'assistant', content: message.content || '', tool_calls: message.tool_calls.map(call => {
        const fn = call.function || call;
        let args = fn.arguments ?? fn.args ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { args = {}; } }
        return { function: { name: fn.name, arguments: args } };
      }) };
    }
    if (message.role === 'tool') return { role: 'tool', content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content), tool_name: message.tool_name || message.name };
    // Vision models take raw base64 images next to the text.
    return { role: message.role, content: message.content || '', ...(Array.isArray(message.images) && message.images.length ? { images: message.images.map(image => image.data) } : {}) };
  });
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return String(value).trim().toLowerCase() === 'true';
}

function build({ provider, messages, tools, options = {} }) {
  // The harness trims prompts to this same window (steps/dispatch.js).
  const numCtx = Number(provider.numCtx || provider.contextWindow || process.env.LOCAL_MODEL_NUM_CTX);
  const numPredict = Number(provider.numPredict || process.env.LOCAL_MODEL_NUM_PREDICT);
  const body = {
    model: provider.model || 'qwen2.5-coder',
    messages: convert(messages),
    stream: wantsStream(provider, options),
    options: {
      temperature: Number(provider.temperature ?? process.env.LOCAL_MODEL_TEMPERATURE ?? 0.1),
      ...(numCtx > 0 ? { num_ctx: numCtx } : {}),
      ...(numPredict > 0 ? { num_predict: numPredict } : {})
    },
    // Thinking models can spend the whole budget in message.thinking: off unless enabled.
    think: parseBoolean(provider.think ?? process.env.LOCAL_MODEL_THINK, false),
    keep_alive: provider.keepAlive || process.env.LOCAL_MODEL_KEEP_ALIVE || '10m'
  };
  if (body.stream && provider.think == null && !process.env.LOCAL_MODEL_THINK) delete body.think;
  if (provider.responseFormat === 'json') body.format = 'json';
  else if (provider.responseFormat && typeof provider.responseFormat === 'object') body.format = provider.responseFormat;
  if (provider.supportsToolCalling && tools && tools.length > 0) {
    body.tools = tools.map(tool => ({ type: 'function', function: tool.function || { name: tool.name, description: tool.description, parameters: tool.parameters } }));
  }
  return { url: `${provider.baseUrl}/api/chat`, headers: { 'Content-Type': 'application/json' }, body };
}

const classifyError = (status, text) => new Error(`Ollama HTTP ${status}: ${String(text || '').slice(0, 200)}`);

function streamState(options = {}, emit = () => {}) {
  let final = {}, done = false;
  const message = { content: '', thinking: '', tool_calls: [] };
  return {
    parseChunk(chunk) {
      final = chunk;
      if (chunk.message?.tool_calls?.length) options.onToolCall?.();
      message.content += chunk.message?.content || '';
      if (chunk.message?.content) options.onAnswer?.(chunk.message.content);
      message.thinking += chunk.message?.thinking || '';
      emit(chunk.message?.thinking);
      if (chunk.message?.tool_calls) message.tool_calls.push(...chunk.message.tool_calls);
      if (chunk.done) done = true;
    },
    result() {
      if (!done) throw new Error('Ollama stream ended before completion');
      return { ...final, message };
    }
  };
}

function parse(data, usage) {
  const msg = data.message || {};
  if (!String(msg.content || '').trim() && !msg.tool_calls?.length) {
    throw Object.assign(new Error(`Ollama returned an empty response (done_reason=${data.done_reason || 'unknown'}, `
      + `thinking=${String(msg.thinking || '').length}, eval_count=${Number(data.eval_count) || 0}).`), { code: 'OLLAMA_EMPTY_RESPONSE' });
  }
  return {
    role: 'assistant',
    content: msg.content || null,
    tool_calls: msg.tool_calls || null,
    usage: (usage.promptEvalCount || usage.evalCount) ? { inputTokens: usage.promptEvalCount, outputTokens: usage.evalCount,
      totalTokens: usage.promptEvalCount + usage.evalCount, calls: usage.requests } : null,
    metadata: { doneReason: data.done_reason || null, requestCount: usage.requests, thinkingLength: String(msg.thinking || '').length, contentLength: String(msg.content || '').length }
  };
}

async function call(provider, messages, tools, signal, options = {}) {
  const emit = reasoningEmitter(options.onReasoning);
  const spec = build({ provider, messages, tools, options });
  const request = async body => {
    const res = await post({ ...spec, body }, signal);
    if (!res.ok) throw classifyError(res.status, await res.text());
    if (!body.stream || !res.body || (res.headers?.get('content-type') || '').includes('application/json')) {
      const data = await res.json(); emit(data.message?.thinking); return data;
    }
    const state = streamState(options, emit);
    await readJsonStream(res, chunk => state.parseChunk(chunk));
    return state.result();
  };
  const usage = { promptEvalCount: 0, evalCount: 0, requests: 0 };
  const add = data => { usage.promptEvalCount += Number(data?.prompt_eval_count) || 0; usage.evalCount += Number(data?.eval_count) || 0; usage.requests += 1; };
  let data = await request(spec.body);
  add(data);
  const msg = data.message || {};
  if (!String(msg.content || '').trim() && !msg.tool_calls?.length && msg.thinking && spec.body.think !== false) {
    data = await request({ ...spec.body, think: false });
    add(data);
  }
  return parse(data, usage);
}

// /v1/systemone: answers the decision questions of one routing task.
async function decide(provider, task, signal) {
  const res = await post({ url: `${provider.baseUrl}/v1/systemone`, headers: { 'Content-Type': 'application/json' },
    body: { model: provider.model, state: task.state, questions: task.questions, keep_alive: provider.keepAlive || '10m' } }, signal);
  // Upstream bodies and state are not put in a user-facing error.
  if (!res.ok) throw Object.assign(new Error(`Ollama decision HTTP ${res.status}`), { code: 'ROUTING_PROVIDER_ERROR', status: res.status });
  const data = await res.json();
  const input = Number(data.usage?.input_tokens) || 0, output = Number(data.usage?.output_tokens) || 0, count = Object.keys(task.questions).length;
  return { role: 'assistant', content: JSON.stringify(data), tool_calls: null,
    usage: { inputTokens: input, outputTokens: output, totalTokens: input + output, calls: count },
    metadata: { endpoint: '/v1/systemone', decisionEvaluations: count } };
}

module.exports = { protocol, build, parse, streamState, classifyError, convert, call, decide };
