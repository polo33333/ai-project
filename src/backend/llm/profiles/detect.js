'use strict';

// Asking a model server what it can do (04 §A.3 layer 3). Each probe is bounded (3 s by
// default) and a failure never blocks anything: the result says what was learned and what failed.
//   Ollama        POST /api/show      capabilities (tools, vision, thinking), context length
//   llama.cpp     GET  /props         n_ctx; json_schema is supported by its server
//   OpenAI-compat GET  {base}/models  model listed; vLLM max_model_len, LM Studio max_context_length

const TIMEOUT_MS = 3000;

async function getJson(url, init, { fetchImpl, timeoutMs, signal }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return await res.json();
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); }
}

const origin = baseUrl => { try { return new URL(baseUrl).origin; } catch { return String(baseUrl || '').replace(/\/+$/, ''); } };
const authHeaders = provider => (provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {});

async function ollama(provider, io) {
  const data = await getJson(`${String(provider.baseUrl).replace(/\/+$/, '')}/api/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: provider.model }) }, io);
  const caps = Array.isArray(data.capabilities) ? data.capabilities : [];
  const fields = {};
  const contextKey = Object.keys(data.model_info || {}).find(key => key.endsWith('.context_length'));
  if (contextKey && Number(data.model_info[contextKey]) > 0) fields.contextWindow = Number(data.model_info[contextKey]);
  if (caps.length) {
    fields.tools = { native: caps.includes('tools') };
    fields.vision = caps.includes('vision');
    fields.reasoning = caps.includes('thinking') ? { supported: true, control: 'toggle' } : { supported: false, control: 'none' };
    fields.structured = { constrained: 'grammar', dialect: 'ollama' };
  }
  if (data.details?.family) fields.detectedFamily = String(data.details.family);
  return fields;
}

async function llamaCpp(provider, io) {
  const data = await getJson(`${origin(provider.baseUrl)}/props`, { headers: authHeaders(provider) }, io);
  const nCtx = Number(data.default_generation_settings?.n_ctx ?? data.n_ctx);
  const fields = { structured: { constrained: 'json_schema', dialect: 'default' } };
  if (nCtx > 0) fields.contextWindow = nCtx;
  if (data.modalities?.vision !== undefined) fields.vision = Boolean(data.modalities.vision);
  return fields;
}

async function openaiModels(provider, io) {
  const data = await getJson(`${String(provider.baseUrl).replace(/\/+$/, '')}/models`, { headers: authHeaders(provider) }, io);
  const list = Array.isArray(data.data) ? data.data : [];
  const entry = list.find(item => item.id === provider.model || String(item.id).replace(/:latest$/, '') === String(provider.model).replace(/:latest$/, ''));
  const fields = {};
  if (!entry) return { fields, listed: false, models: list.length };
  const context = Number(entry.max_model_len ?? entry.max_context_length ?? entry.context_length ?? entry.context_window);
  if (context > 0) fields.contextWindow = context;
  return { fields, listed: true, models: list.length };
}

// Probes the server of one provider. Returns { at, protocol, fields, probes:[{probe, ok, error}] };
// fields is what profiles/registry.js merges as the "detected" layer.
async function detect(provider, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, signal, now = () => new Date() } = {}) {
  const protocol = require('./registry').protocolOf(provider);
  const deployment = require('./registry').deploymentOf(provider);
  const io = { fetchImpl, timeoutMs, signal };
  const probes = [];
  const fields = {};
  const attempt = async (probe, run) => {
    try {
      const result = await run();
      const learned = result.fields || result;
      Object.assign(fields, learned);
      probes.push({ probe, ok: true, ...(result.listed !== undefined ? { listed: result.listed, models: result.models } : {}) });
    } catch (error) { probes.push({ probe, ok: false, error: String(error.name === 'AbortError' ? 'timeout' : error.message).slice(0, 200) }); }
  };
  if (protocol === 'ollama') await attempt('ollama_show', () => ollama(provider, io));
  else if (protocol === 'openai_chat') {
    // A server on this machine or the company network may be llama.cpp: ask /props first.
    if (deployment !== 'cloud') await attempt('llamacpp_props', () => llamaCpp(provider, io));
    await attempt('openai_models', () => openaiModels(provider, io));
  }
  return { at: now().toISOString(), protocol, fields, probes };
}

module.exports = { detect, TIMEOUT_MS };
