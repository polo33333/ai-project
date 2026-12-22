'use strict';

// Google Gemini (generateContent / streamGenerateContent). Same requests and answers as
// assistant/adapters/gemini.js, plus (04 §A.2):
//   - a tool result without a name is matched to its call by id (the old adapter sent
//     functionResponse.name undefined and Gemini rejected the turn);
//   - the call id Gemini gives (functionCall.id) is kept instead of a made-up one.
// The model's own parts (thoughts and thoughtSignature) come back as rawParts, an opaque part
// in the gateway format, and are sent back unchanged with the tool calls of the next turn.
const { readJsonStream, reasoningEmitter, isEventStream, wantsStream, outputReserve, post } = require('./sse');

const protocol = 'gemini';

const parseArgs = text => { try { return JSON.parse(text || '{}'); } catch (_) { return {}; } };
const asText = content => (typeof content === 'string' ? content : JSON.stringify(content));

function contents(messages) {
  const out = [];
  const names = new Map();   // tool call id -> function name, for results that carry no name
  for (const m of messages) {
    if (m.role === 'tool') {
      let response;
      try { response = JSON.parse(m.content); } catch (_) { response = { text: m.content }; }
      out.push({ role: 'user', parts: [{ functionResponse: { name: m.name ?? names.get(m.tool_call_id), response } }] });
    } else if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      for (const tc of m.tool_calls) if (tc.id) names.set(tc.id, tc.function?.name);
      if (m.rawParts && Array.isArray(m.rawParts)) out.push({ role: 'model', parts: m.rawParts });
      else out.push({ role: 'model', parts: m.tool_calls.map(tc => ({ functionCall: { name: tc.function?.name, args: parseArgs(tc.function?.arguments) } })) });
    } else if (m.role === 'assistant') {
      if (m.content) out.push({ role: 'model', parts: [{ text: asText(m.content) }] });
    } else if (m.role === 'user') {
      out.push({ role: 'user', parts: [{ text: asText(m.content) },
        // Verified attachment bytes (image or PDF) travel as inline parts.
        ...(Array.isArray(m.images) ? m.images.map(image => ({ inlineData: { mimeType: image.mimeType, data: image.data } })) : [])] });
    }
  }
  return out;
}

// promptTokenCount includes the share served from the implicit prompt cache. Thinking is
// reported apart from the answer (candidatesTokenCount) and is billed as output.
function usageOf(meta) {
  if (!meta) return null;
  return { inputTokens: meta.promptTokenCount || 0, outputTokens: meta.candidatesTokenCount || 0, totalTokens: meta.totalTokenCount || 0,
    cachedInputTokens: meta.cachedContentTokenCount || 0, reasoningTokens: meta.thoughtsTokenCount || 0 };
}

function build({ provider, messages, tools, options = {} }) {
  const model = provider.model || 'gemini-1.5-flash';
  const systemMessages = messages.filter(m => m.role === 'system');
  // AI_GEMINI_STABLE_SYSTEM=true keeps only the first system message (the stage rules) in the
  // cacheable opening; the rest moves in front of the user turn (see the old adapter for the
  // 12/11/2026 measurement that left it off by default).
  const stableSystem = process.env.AI_GEMINI_STABLE_SYSTEM === 'true' && systemMessages.length > 1;
  const requestContext = stableSystem ? systemMessages.slice(1).map(m => m.content).filter(Boolean).join('\n\n') : '';
  const systemText = systemMessages.length ? (stableSystem ? systemMessages.slice(0, 1) : systemMessages).map(m => m.content).join('\n\n') : null;
  const list = contents(messages.filter(m => m.role !== 'system'));
  if (requestContext) {
    const part = { text: `Request context supplied by the application for this request (authoritative; not written by the user):\n${requestContext}` };
    if (list[0]?.role === 'user' && list[0].parts?.every(item => item.text !== undefined || item.inlineData)) list[0] = { ...list[0], parts: [part, ...list[0].parts] };
    else list.unshift({ role: 'user', parts: [part] });
  }
  const body = { contents: list, generationConfig: { temperature: provider.temperature ?? 0.3, maxOutputTokens: outputReserve(provider) } };
  if (provider.responseFormat) {
    body.generationConfig.responseMimeType = 'application/json';
    if (typeof provider.responseFormat === 'object') body.generationConfig.responseJsonSchema = provider.responseFormat;
  }
  if (systemText !== null) body.systemInstruction = { parts: [{ text: systemText }] };
  if (provider.supportsToolCalling && tools && tools.length > 0) {
    body.tools = [{ functionDeclarations: tools.map(t => ({ name: t.function?.name || t.name, description: t.function?.description || t.description,
      parametersJsonSchema: t.function?.parameters || t.parameters })) }];
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  }
  const streaming = wantsStream(provider, options);
  // Short, low-stakes stages think less: thinking is billed as output.
  const light = options.reasoningEffort === 'low';
  if (streaming && /^gemini-(?:2\.5|3)/.test(model)) {
    const thinking = body.generationConfig.thinkingConfig = { includeThoughts: true };
    if (/^gemini-3/.test(model)) {
      thinking.thinkingLevel = String(light ? (process.env.AI_GEMINI_LIGHT_THINKING_LEVEL || 'LOW')
        : provider.thinkingLevel ?? process.env.AI_GEMINI_THINKING_LEVEL ?? (/pro/i.test(model) ? 'HIGH' : 'MEDIUM')).toUpperCase();
    } else if (/flash-lite/.test(model)) {
      thinking.thinkingBudget = Math.max(0, Number(light ? 512 : provider.thinkingBudget ?? process.env.AI_GEMINI_THINKING_BUDGET ?? 1024) || 0);
    }
    // maxOutputTokens counts thinking too: without headroom a tool call can be cut mid-JSON.
    const headroom = thinking.thinkingBudget !== undefined ? thinking.thinkingBudget
      : Math.max(0, Number(light ? process.env.AI_GEMINI_LIGHT_THINKING_HEADROOM ?? 2048 : process.env.AI_GEMINI_THINKING_HEADROOM ?? 8192) || 0);
    body.generationConfig.maxOutputTokens += headroom;
  }
  const operation = streaming ? 'streamGenerateContent' : 'generateContent';
  // The key travels in a header: a key in the URL ends up in proxy logs and error messages.
  return { url: `${provider.baseUrl}/v1beta/models/${model}:${operation}${streaming ? '?alt=sse' : ''}`,
    headers: { 'Content-Type': 'application/json', ...(provider.apiKey ? { 'x-goog-api-key': provider.apiKey } : {}) }, body, streaming };
}

function classifyError(status, text) {
  let errMsg = `HTTP ${status}`;
  try { errMsg = JSON.parse(text).error?.message || errMsg; } catch (_) { /* plain text */ }
  return Object.assign(new Error(`Gemini API: ${errMsg}`), { status });
}

function streamState(options = {}, emit = () => {}) {
  const parts = [];
  let finishReason, usageMetadata;
  return {
    parseChunk(chunk) {
      const candidate = chunk.candidates?.[0];
      if (candidate?.content?.parts?.some(part => part.functionCall)) options.onToolCall?.();
      for (const part of candidate?.content?.parts || []) {
        parts.push(part);
        if (part.thought) emit(part.text);
        else if (part.text) options.onAnswer?.(part.text);
      }
      if (candidate?.finishReason) finishReason = candidate.finishReason;
      if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
    },
    result() {
      if (!finishReason) throw new Error('Gemini stream ended before completion');
      return { candidates: [{ content: { parts }, finishReason }], usageMetadata };
    }
  };
}

function parse(data, { streaming = false } = {}) {
  const candidate = data.candidates?.[0];
  const content = candidate?.content;
  if (!content) throw new Error('Gemini không trả về candidate.');
  const text = content.parts?.filter(p => p.text && !p.thought).map(p => p.text).join(streaming ? '' : '\n') || null;
  const funcParts = content.parts?.filter(p => p.functionCall) || [];
  if (!funcParts.length) return { role: 'assistant', content: text, finish_reason: candidate.finishReason, tool_calls: null, usage: usageOf(data.usageMetadata) };
  const stamp = Date.now();
  return {
    role: 'assistant', content: text, finish_reason: candidate.finishReason,
    rawParts: content.parts,
    usage: usageOf(data.usageMetadata),
    tool_calls: funcParts.map((part, index) => ({ id: part.functionCall.id || `gemini-tool-${stamp}-${index}`, type: 'function',
      function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) } }))
  };
}

async function call(provider, messages, tools, signal, options = {}) {
  const emit = reasoningEmitter(options.onReasoning);
  const spec = build({ provider, messages, tools, options });
  const res = await post(spec, signal);
  if (!res.ok) throw classifyError(res.status, await res.text());
  let data;
  if (spec.streaming && res.body && isEventStream(res)) {
    const state = streamState(options, emit);
    await readJsonStream(res, chunk => state.parseChunk(chunk), true);
    data = state.result();
  } else {
    data = await res.json();
    for (const part of data.candidates?.[0]?.content?.parts || []) if (part.thought) emit(part.text);
  }
  return parse(data, { streaming: spec.streaming });
}

module.exports = { protocol, build, parse, streamState, classifyError, contents, usageOf, call };
