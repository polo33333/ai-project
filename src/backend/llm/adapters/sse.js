'use strict';

// Reading provider streams, shared by the gateway adapters: server-sent events (OpenAI,
// Gemini, Anthropic) and newline-delimited JSON (Ollama). UTF-8 is decoded incrementally, so a
// chunk split inside a character or a frame is joined before it is parsed.

const MAX_FRAME = 4 * 1024 * 1024;

async function readJsonStream(response, onValue, sse = false) {
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines = [];
  const dispatch = value => {
    if (!value || value === '[DONE]') return;
    const parsed = JSON.parse(value);
    if (parsed.error) throw new Error(parsed.error.message || String(parsed.error));
    onValue(parsed);
  };
  const line = value => {
    value = value.replace(/\r$/, '');
    if (!sse) { dispatch(value.trim()); return; }
    if (!value) { dispatch(dataLines.join('\n')); dataLines = []; }
    else if (value.startsWith('data:')) dataLines.push(value.slice(5).trimStart());
  };
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      line(buffer.slice(0, index)); buffer = buffer.slice(index + 1);
    }
    if (buffer.length > MAX_FRAME) throw new Error('Provider stream frame too large');
  }
  buffer += decoder.decode();
  if (buffer) line(buffer);
  if (sse) dispatch(dataLines.join('\n'));
}

// Reasoning text shown while the model thinks: at most 32,000 characters per call, in pieces
// below the progress transport limit.
function reasoningEmitter(callback) {
  let remaining = 32000;
  return value => {
    if (typeof callback !== 'function' || typeof value !== 'string' || !remaining) return;
    const text = value.slice(0, remaining);
    remaining -= text.length;
    for (let i = 0; i < text.length; i += 8000) callback(text.slice(i, i + 8000));
  };
}

const isEventStream = res => (res.headers?.get('content-type') || '').includes('text/event-stream');
// A call streams when someone listens to its text or reasoning and the provider allows it.
const wantsStream = (provider, options = {}) => (typeof options.onReasoning === 'function' || typeof options.onAnswer === 'function') && provider.supportsStreaming !== false;
const outputReserve = provider => Math.max(256, Number(provider.outputReserve || process.env.AI_PROVIDER_OUTPUT_RESERVE) || 2048);

function post(spec, signal) {
  return fetch(spec.url, { method: 'POST', headers: spec.headers, body: JSON.stringify(spec.body), signal });
}

module.exports = { readJsonStream, reasoningEmitter, isEventStream, wantsStream, outputReserve, post };
