/**
 * Google Gemini Adapter
 * POST /v1beta/models/{model}:generateContent + functionDeclarations
 * Hỗ trợ lưu nguyên gốc thought_signature từ Gemini 2.0 / 3.0+ cho tool calling multi-turn.
 */

const { readJsonStream, reasoningEmitter } = require('./stream_reader');
const { callOpenAI } = require('./openai');

/**
 * Chuyển messages (OpenAI format) → Gemini contents format
 */
function convertMessagesToGeminiContents(messages) {
  const contents = [];

  for (const m of messages) {
    // role: 'tool' → Gemini functionResponse (gắn vào role 'user')
    if (m.role === 'tool') {
      let responseObj;
      try { responseObj = JSON.parse(m.content); } catch (_) { responseObj = { text: m.content }; }
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: m.name,
            response: responseObj
          }
        }]
      });

      // role: 'assistant' có tool_calls → Giữ nguyên parts gốc (chứa thought/thoughtSignature) nếu có
    } else if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      if (m.rawParts && Array.isArray(m.rawParts)) {
        contents.push({
          role: 'model',
          parts: m.rawParts
        });
      } else {
        contents.push({
          role: 'model',
          parts: m.tool_calls.map(tc => ({
            functionCall: {
              name: tc.function?.name,
              args: (() => {
                try { return JSON.parse(tc.function?.arguments || '{}'); } catch (_) { return {}; }
              })()
            }
          }))
        });
      }

      // role: 'assistant' text
    } else if (m.role === 'assistant') {
      if (m.content) {
        contents.push({
          role: 'model',
          parts: [{ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }]
        });
      }

      // role: 'user'
    } else if (m.role === 'user') {
      contents.push({
        role: 'user',
        parts: [{ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) },
          // Verified attachment bytes (image or PDF) travel as inline parts.
          ...(Array.isArray(m.images) ? m.images.map(image => ({ inlineData: { mimeType: image.mimeType, data: image.data } })) : [])]
      });
    }
  }

  return contents;
}

// promptTokenCount includes the share served from the implicit prompt cache. Thinking is
// reported apart from the answer (candidatesTokenCount) and is billed as output.
function usageOf(meta) {
  if (!meta) return null;
  return { inputTokens: meta.promptTokenCount || 0, outputTokens: meta.candidatesTokenCount || 0, totalTokens: meta.totalTokenCount || 0,
    cachedInputTokens: meta.cachedContentTokenCount || 0, reasoningTokens: meta.thoughtsTokenCount || 0 };
}

async function callGemini(provider, messages, tools, signal, options = {}) {
  if (provider.baseUrl.includes('/openai')) {
    return callOpenAI(provider, messages, tools, signal, options);
  }

  const model = provider.model || 'gemini-1.5-flash';
  const systemMessages = messages.filter(m => m.role === 'system');
  // The system instruction and the tool declarations open every request, and Gemini caches an
  // unchanged opening. With AI_GEMINI_STABLE_SYSTEM=true only the first system message (the
  // stage rules) stays there; what changes per request (clock, preferences, previous turns)
  // moves in front of the user turn. Off by default: measured on 12/11/2026 it brought no
  // cache hits, because the unchanged opening of the contract call is below the 4,096-token
  // minimum Gemini Flash models need for implicit caching.
  const stableSystem = process.env.AI_GEMINI_STABLE_SYSTEM === 'true' && systemMessages.length > 1;
  const requestContext = stableSystem ? systemMessages.slice(1).map(m => m.content).filter(Boolean).join('\n\n') : '';
  const systemMsg = systemMessages.length ? { content: (stableSystem ? systemMessages.slice(0, 1) : systemMessages).map(m => m.content).join('\n\n') } : null;
  const nonSystemMessages = messages.filter(m => m.role !== 'system');

  const contents = convertMessagesToGeminiContents(nonSystemMessages);
  if (requestContext) {
    const part = { text: `Request context supplied by the application for this request (authoritative; not written by the user):\n${requestContext}` };
    if (contents[0]?.role === 'user' && contents[0].parts?.every(item => item.text !== undefined || item.inlineData)) contents[0] = { ...contents[0], parts: [part, ...contents[0].parts] };
    else contents.unshift({ role: 'user', parts: [part] });
  }

  const body = {
    contents,
    generationConfig: { temperature: provider.temperature ?? 0.3, maxOutputTokens: Math.max(256, Number(provider.outputReserve || process.env.AI_PROVIDER_OUTPUT_RESERVE) || 2048) }
  };
  if (provider.responseFormat) {
    body.generationConfig.responseMimeType = 'application/json';
    if (typeof provider.responseFormat === 'object') body.generationConfig.responseJsonSchema = provider.responseFormat;
  }

  if (systemMsg) {
    body.systemInstruction = { parts: [{ text: systemMsg.content }] };
  }

  if (provider.supportsToolCalling && tools && tools.length > 0) {
    body.tools = [{
      functionDeclarations: tools.map(t => ({
        name: t.function?.name || t.name,
        description: t.function?.description || t.description,
        parametersJsonSchema: t.function?.parameters || t.parameters
      }))
    }];
    body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  }

  const streaming = (typeof options.onReasoning === 'function'||typeof options.onAnswer === 'function') && provider.supportsStreaming !== false;
  const emit = reasoningEmitter(options.onReasoning);
  // Short, low-stakes stages (a greeting, a two-sentence commentary) think less: thinking is billed as output.
  const light = options.reasoningEffort === 'low';
  if (streaming && /^gemini-(?:2\.5|3)/.test(model)) {
    body.generationConfig.thinkingConfig = { includeThoughts: true };
    if (/^gemini-3/.test(model)) {
      // Flash-Lite defaults to minimal effort and can return no thoughts at all.
      // Request actual thinking as well as summaries for interactive chat.
      body.generationConfig.thinkingConfig.thinkingLevel = String(
        light ? (process.env.AI_GEMINI_LIGHT_THINKING_LEVEL || 'LOW')
          : provider.thinkingLevel ?? process.env.AI_GEMINI_THINKING_LEVEL ?? (/pro/i.test(model) ? 'HIGH' : 'MEDIUM')
      ).toUpperCase();
    } else if (/flash-lite/.test(model)) {
      body.generationConfig.thinkingConfig.thinkingBudget = Math.max(0, Number(
        light ? 512 : provider.thinkingBudget ?? process.env.AI_GEMINI_THINKING_BUDGET ?? 1024
      ) || 0);
    }
    // maxOutputTokens counts thinking too. Without headroom a MEDIUM-effort call can think ~2,000
    // tokens and have ~80 left, cutting a tool call mid-JSON (finishReason MAX_TOKENS). The answer
    // keeps its full reserve; only tokens actually produced are billed.
    const thinking = body.generationConfig.thinkingConfig;
    const headroom = thinking.thinkingBudget !== undefined ? thinking.thinkingBudget
      : Math.max(0, Number(light ? process.env.AI_GEMINI_LIGHT_THINKING_HEADROOM ?? 2048 : process.env.AI_GEMINI_THINKING_HEADROOM ?? 8192) || 0);
    body.generationConfig.maxOutputTokens += headroom;
  }
  const operation = streaming ? 'streamGenerateContent' : 'generateContent';
  // The key travels in a header: a key in the URL ends up in proxy logs and error messages.
  const url = `${provider.baseUrl}/v1beta/models/${model}:${operation}${streaming ? '?alt=sse' : ''}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(provider.apiKey ? { 'x-goog-api-key': provider.apiKey } : {}) },
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    const errText = await res.text();
    let errMsg = `HTTP ${res.status}`;
    try { errMsg = JSON.parse(errText).error?.message || errMsg; } catch (_) { }
    throw Object.assign(new Error(`Gemini API: ${errMsg}`), { status: res.status });
  }

  let data;
  if (streaming && res.body && (res.headers?.get('content-type') || '').includes('text/event-stream')) {
    const parts = [];
    let finishReason;
    let usageMetadata;
    await readJsonStream(res, chunk => {
      const candidate = chunk.candidates?.[0];
      if(candidate?.content?.parts?.some(part=>part.functionCall))options.onToolCall?.();
      for (const part of candidate?.content?.parts || []) {
        parts.push(part);
        if (part.thought) emit(part.text);
        else if(part.text)options.onAnswer?.(part.text);
      }
      if (candidate?.finishReason) finishReason = candidate.finishReason;
      if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
    }, true);
    if (!finishReason) throw new Error('Gemini stream ended before completion');
    data = { candidates: [{ content: { parts }, finishReason }], usageMetadata };
  } else {
    data = await res.json();
    for (const part of data.candidates?.[0]?.content?.parts || []) if (part.thought) emit(part.text);
  }
  const candidate = data.candidates?.[0];
  const content = candidate?.content;
  if (!content) throw new Error('Gemini không trả về candidate.');

  // Parse function call từ Gemini
  const funcParts = content.parts?.filter(p => p.functionCall) || [];
  if (funcParts.length) {
    return {
      role: 'assistant',
      content: content.parts?.filter(p => p.text && !p.thought).map(p => p.text).join(streaming ? '' : '\n') || null,
      finish_reason: candidate.finishReason,
      rawParts: content.parts, // Lưu nguyên vẹn parts gốc chứa thought & thought_signature
      usage: usageOf(data.usageMetadata),
      tool_calls: funcParts.map((funcPart, index) => ({
        id: `gemini-tool-${Date.now()}-${index}`,
        type: 'function',
        function: {
          name: funcPart.functionCall.name,
          arguments: JSON.stringify(funcPart.functionCall.args || {})
        }
      }))
    };
  }

  return {
    role: 'assistant',
    content: content.parts?.filter(p => p.text && !p.thought).map(p => p.text).join(streaming ? '' : '\n') || null,
    finish_reason: candidate.finishReason,
    tool_calls: null,
    usage: usageOf(data.usageMetadata)
  };
}

module.exports = { callGemini, convertMessagesToGeminiContents };
