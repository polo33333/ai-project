/**
 * AI Provider Routing & Fallback Manager (Full Functional Service)
 * Supports full CRUD, active selection, test connection, and multi-provider routing.
 */

const StorageHelper = require('../utils/storage_helper');
const crypto = require('node:crypto');

function validateContextLimits(provider) {
  const window = Number(provider.contextWindow || provider.numCtx || 16384);
  const reserve = Number(provider.outputReserve || 2048);
  if (!Number.isFinite(window) || !Number.isFinite(reserve) || window < 1024 || reserve < 256 || reserve >= window) {
    throw new Error('Dung lượng ngữ cảnh phải lớn hơn tokens dành cho câu trả lời (tối thiểu 1024/256).');
  }
}

// Ollama request options a provider may set. An empty value removes the
// option, so the LOCAL_MODEL_* default applies again.
function applyLocalOptions(target, data) {
  if (data.temperature !== undefined) {
    if (data.temperature === null || data.temperature === '') delete target.temperature;
    else {
      const value = Number(data.temperature);
      if (!Number.isFinite(value) || value < 0 || value > 2) throw new Error('Độ ngẫu nhiên phải từ 0 đến 2.');
      target.temperature = value;
    }
  }
  if (data.think !== undefined) {
    if (data.think === null || data.think === '') delete target.think;
    else if (data.think === true || data.think === 'true') target.think = true;
    else if (data.think === false || data.think === 'false') target.think = false;
    else throw new Error('Chế độ suy luận chỉ nhận bật, tắt hoặc theo cài đặt chung.');
  }
  if (data.keepAlive !== undefined) {
    const value = String(data.keepAlive ?? '').trim();
    // Ollama parses a string as a Go duration, which needs a unit.
    if (!value) delete target.keepAlive;
    else if (!/^-?\d+(?:\.\d+)?(?:ms|s|m|h)$/.test(value)) throw new Error('Thời gian giữ model không hợp lệ, ví dụ 10m, 1h hoặc -1m (giữ mãi).');
    else target.keepAlive = value;
  }
}

// Output and cached-input prices per 1K tokens. Left empty (null) they follow tokenCost,
// which is the input price.
function optionalPrices(data = {}) {
  const result = {};
  for (const key of ['outputCost', 'cachedInputCost']) {
    if (data[key] === undefined) continue;
    const value = data[key] === null || data[key] === '' ? null : Number(data[key]);
    result[key] = value !== null && Number.isFinite(value) && value >= 0 ? value : null;
  }
  return result;
}

// Profile fields of a provider record (docs/harness-upgrade/04 §A.3, checklist 4.8). Old records
// have none: deployment and protocol are then worked out when the record is read
// (llm/profiles/registry.js) and nothing is written back. An empty value removes a field, so it
// is derived again.
const PROTOCOLS = ['openai_chat', 'openai_responses', 'gemini', 'anthropic', 'ollama'];
const OVERRIDE_KEYS = ['contextWindow', 'maxOutputTokens', 'tools', 'structured', 'reasoning', 'streaming', 'vision', 'caching', 'limits', 'promptPack'];
function applyProfileFields(target, data) {
  const clear = value => value === null || value === '';
  if (data.deployment !== undefined) {
    if (clear(data.deployment)) delete target.deployment;
    else if (['local', 'private', 'cloud'].includes(data.deployment)) target.deployment = data.deployment;
    else throw new Error('Nơi chạy model chỉ nhận local, private hoặc cloud.');
  }
  if (data.protocol !== undefined) {
    if (clear(data.protocol)) delete target.protocol;
    else if (PROTOCOLS.includes(data.protocol)) target.protocol = data.protocol;
    else throw new Error(`Giao thức chỉ nhận: ${PROTOCOLS.join(', ')}.`);
  }
  if (data.modelGroup !== undefined) {
    const value = String(data.modelGroup ?? '').trim();
    if (!value) delete target.modelGroup;
    else if (value.length > 64) throw new Error('Tên nhóm model tối đa 64 ký tự.');
    else target.modelGroup = value;
  }
  if (data.concurrency !== undefined) {
    if (clear(data.concurrency)) delete target.concurrency;
    else {
      const value = Number(data.concurrency);
      if (!Number.isInteger(value) || value < 1 || value > 64) throw new Error('Số lời gọi đồng thời phải là số nguyên từ 1 đến 64.');
      target.concurrency = value;
    }
  }
  if (data.profileOverrides !== undefined) {
    if (clear(data.profileOverrides)) { delete target.profileOverrides; return; }
    let value = data.profileOverrides;
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { throw new Error('Ghi đè hồ sơ phải là JSON hợp lệ.'); } }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Ghi đè hồ sơ phải là một đối tượng JSON.');
    const unknown = Object.keys(value).filter(key => !OVERRIDE_KEYS.includes(key));
    if (unknown.length) throw new Error(`Ghi đè hồ sơ có trường không hỗ trợ: ${unknown.join(', ')}.`);
    if (JSON.stringify(value).length > 4000) throw new Error('Ghi đè hồ sơ quá dài.');
    target.profileOverrides = value;
  }
}

// The merged profile in a form the admin page shows: each field with the layer it came from.
function profileSummary(provider) {
  try {
    const profile = require('../llm/profiles/registry').profileOf(provider);
    const { sources, fingerprint, ...fields } = profile;
    return { ...fields, sources, fingerprint, detectedAt: provider.profileDetected?.at || null, detectProbes: provider.profileDetected?.probes || null };
  } catch (error) {
    return { error: String(error.message).slice(0, 200) };
  }
}

class AiProviderManager {
  constructor() {
    const defaultProviders = [
      {
        id: "provider-ollama",
        name: "Ollama Local (Qwen 2.5)",
        type: "local",
        apiFormat: "ollama",
        executionClass: "local",
        baseUrl: "http://localhost:11434",
        apiKey: "",
        model: "qwen2.5-coder",
        supportsToolCalling: false,
        priority: 1,
        isActive: true,
        status: "connected",
        tokenCost: 0
      },
      {
        id: "provider-gemini",
        name: "Google Gemini Cloud",
        type: "google",
        apiFormat: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: "",
        model: "gemini-1.5-flash",
        supportsToolCalling: true,
        priority: 2,
        isActive: false,
        status: "unconfigured",
        tokenCost: 0.0015
      },
      {
        id: "provider-openai",
        name: "OpenAI GPT-4o",
        type: "openai",
        apiFormat: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "",
        model: "gpt-4o-mini",
        supportsToolCalling: true,
        priority: 3,
        isActive: false,
        status: "unconfigured",
        tokenCost: 0.0050
      }
    ];

    StorageHelper.bind(this, 'providers', 'ai_providers.json', defaultProviders);
    const activeProv = this.providers.find(p => p.isActive) || this.providers[0];
    this.activeProviderId = activeProv ? activeProv.id : "provider-ollama";
  }

  persist() {
    StorageHelper.saveJson('ai_providers.json', this.providers);
  }

  publicProvider(provider) {
    if (!provider) return null;
    const allowed = ['id', 'name', 'type', 'apiFormat', 'executionClass', 'baseUrl', 'model',
      'supportsToolCalling', 'supportsJsonToolCalling', 'useForAttachments', 'contextWindow', 'outputReserve', 'priority', 'isActive', 'status', 'tokenCost', 'outputCost', 'cachedInputCost',
      'temperature', 'think', 'keepAlive', 'rejectInternalData', 'modelGroup', 'concurrency', 'profileOverrides'];
    const result = {};
    for (const key of allowed) result[key] = provider[key];
    // Stored when the administrator set them, otherwise worked out from the record.
    const registry = require('../llm/profiles/registry');
    result.deployment = registry.deploymentOf(provider);
    result.deploymentSource = provider.deployment ? 'admin' : 'derived';
    try { result.protocol = registry.protocolOf(provider); } catch { result.protocol = provider.protocol || null; }
    result.protocolSource = provider.protocol ? 'admin' : 'derived';
    result.profile = profileSummary(provider);
    result.hasApiKey = Boolean(provider.apiKey);
    result.apiKeyMasked = provider.apiKey ? `${String(provider.apiKey).slice(0, 4)}••••••••` : 'Không cần API Key';
    return result;
  }

  getProviders() {
    return this.providers.map(p => this.publicProvider(p));
  }

  // Execution-only accessors. Never serialize their return values to clients:
  // unlike getProviders(), these objects intentionally retain credentials.
  getProvidersForExecution() {
    return [...this.providers];
  }

  getProviderForExecution(providerId) {
    return this.providers.find(provider => provider.id === providerId) || null;
  }

  getActiveProvider() {
    const found = this.providers.find(p => p.isActive);
    if (found) return found;
    
    // Fallback to first active
    const firstActive = this.providers.find(p => p.isActive);
    if (firstActive) {
      this.activeProviderId = firstActive.id;
      return firstActive;
    }
    
    return this.providers[0];
  }

  setActiveProvider(providerId) {
    const target = this.providers.find(p => p.id === providerId);
    if (!target) {
      throw new Error("Provider không tồn tại!");
    }

    this.providers.forEach(p => {
      p.isActive = (p.id === providerId);
    });

    this.activeProviderId = providerId;
    this.persist();
    console.log(`[AI Router] Active Provider switched to: ${target.name} (${target.model})`);
    return this.publicProvider(target);
  }

  addProvider(data) {
    const newId = crypto.randomUUID();
    const newProvider = {
      id: newId,
      name: data.name || "Custom AI Provider",
      type: data.type || "openai_compatible",
      apiFormat: data.apiFormat || "openai",
      executionClass: data.executionClass || (String(data.apiFormat || '').toLowerCase() === 'ollama' || String(data.type || '').toLowerCase().includes('local') ? 'local' : 'remote'),
      baseUrl: data.baseUrl || "http://localhost:11434",
      apiKey: data.apiKey || "",
      model: data.model || "custom-model",
      supportsToolCalling: data.supportsToolCalling === true || data.supportsToolCalling === 'true',
      supportsJsonToolCalling: data.supportsJsonToolCalling === true || data.supportsJsonToolCalling === 'true',
      useForAttachments: data.useForAttachments === true || data.useForAttachments === 'true',
      contextWindow: Math.max(1024, Number.parseInt(data.contextWindow, 10) || 16384),
      outputReserve: Math.max(256, Number.parseInt(data.outputReserve, 10) || 2048),
      priority: parseInt(data.priority) || (this.providers.length + 1),
      isActive: false,
      status: "connected",
      tokenCost: parseFloat(data.tokenCost) || 0,
      ...optionalPrices(data),
      rejectInternalData: data.rejectInternalData === true || data.rejectInternalData === 'true'
    };

    applyLocalOptions(newProvider, data);
    applyProfileFields(newProvider, data);
    validateContextLimits(newProvider);
    this.providers.push(newProvider);
    this.persist();
    return this.publicProvider(newProvider);
  }

  updateProvider(providerId, data) {
    const target = this.providers.find(p => p.id === providerId);
    if (!target) throw new Error('Provider không tồn tại!');

    const pending = { ...target };

    const allowed = ['name', 'type', 'apiFormat', 'executionClass', 'baseUrl', 'apiKey', 'model', 'supportsToolCalling', 'supportsJsonToolCalling', 'useForAttachments', 'contextWindow', 'outputReserve', 'priority', 'tokenCost', 'rejectInternalData'];
    Object.assign(pending, optionalPrices(data));
    for (const key of allowed) {
      if (data[key] !== undefined) {
        pending[key] = ['supportsToolCalling', 'supportsJsonToolCalling', 'useForAttachments', 'rejectInternalData'].includes(key)
          ? (data[key] === true || data[key] === 'true')
          : (['contextWindow', 'outputReserve'].includes(key) ? Math.max(key === 'contextWindow' ? 1024 : 256, parseInt(data[key]) || (key === 'contextWindow' ? 16384 : 2048))
            : (key === 'priority' ? parseInt(data[key]) : (key === 'tokenCost' ? parseFloat(data[key]) : data[key])));
      }
    }
    applyLocalOptions(pending, data);
    applyProfileFields(pending, data);
    if (data.contextWindow !== undefined || data.outputReserve !== undefined) validateContextLimits(pending);
    Object.assign(target, pending);
    for (const key of ['temperature', 'think', 'keepAlive', 'deployment', 'protocol', 'modelGroup', 'concurrency', 'profileOverrides']) if (!(key in pending)) delete target[key];
    this.persist();
    return this.publicProvider(target);
  }

  // "Dò lại" on the admin page: asks the model server what it can do (llm/profiles/detect.js)
  // and keeps the answer on the record as the "detected" layer. A failed probe is stored too,
  // so the page can say what could not be learned; it never blocks the provider.
  async detectCapabilities(providerId, options = {}) {
    const target = this.providers.find(p => p.id === providerId);
    if (!target) throw new Error('Provider không tồn tại!');
    const result = await require('../llm/profiles/detect').detect(target, options);
    target.profileDetected = result;
    this.persist();
    return this.publicProvider(target);
  }

  deleteProvider(providerId) {
    const wasActive = this.providers.some(provider => provider.id === providerId && provider.isActive);
    this.providers = this.providers.filter(p => p.id !== providerId);
    if (wasActive && this.providers.length > 0) {
      this.setActiveProvider(this.providers[0].id);
    }
    this.persist();
    return true;
  }

  async testConnection(providerId) {
    const provider = this.providers.find(p => p.id === providerId);
    if (!provider) throw new Error("Provider không tồn tại!");

    const startTime = Date.now();
    try {
      if (typeof fetch !== 'undefined') {
        const baseUrl = String(provider.baseUrl || '').replace(/\/$/, '');
        const format = String(provider.apiFormat || '').toLowerCase();
        const type = String(provider.type || '').toLowerCase();
        const isOllama = format === 'ollama' || type.includes('ollama') || baseUrl.includes('11434');
        const isGemini = format === 'gemini' || type.includes('gemini') || baseUrl.includes('googleapis.com');
        const testUrl = isOllama
          ? `${baseUrl}/api/tags`
          : (isGemini
              ? `${baseUrl}/v1beta/models`
              : `${baseUrl}/models`);
        const headers = { 'Accept': 'application/json' };
        if (isGemini && provider.apiKey) headers['x-goog-api-key'] = provider.apiKey;
        if (!isOllama && !isGemini && provider.apiKey) {
          headers.Authorization = `Bearer ${provider.apiKey}`;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        
        try {
          const res = await fetch(testUrl, { headers, signal: controller.signal });
          clearTimeout(timer);
          if (!res.ok) {
            let detail = '';
            try {
              const payload = await res.json();
              detail = payload?.error?.message || payload?.message || '';
            } catch (_) {}
            throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
          }
          if (isOllama) {
            const payload = await res.json();
            const configuredModel = String(provider.model || '').trim();
            const normalizeModel = value => String(value || '').replace(/:latest$/i, '');
            const installedModels = Array.isArray(payload?.models) ? payload.models.map(item => item?.name).filter(Boolean) : [];
            const modelInstalled = configuredModel && installedModels.some(name =>
              name === configuredModel || normalizeModel(name) === normalizeModel(configuredModel)
            );
            if (!modelInstalled) {
              throw new Error(`Model "${configuredModel || '(chưa cấu hình)'}" chưa được cài trong Ollama. Model hiện có: ${installedModels.join(', ') || 'không có'}`);
            }
          }
          const latencyMs = Date.now() - startTime;
          provider.status = "connected";
          this.persist();
          return {
            success: true,
            message: `Kết nối API thành công tới ${provider.name} (${provider.baseUrl}).`,
            latencyMs: latencyMs
          };
        } catch (e) {
          clearTimeout(timer);
          provider.status = "standby";
          this.persist();
          return {
            success: false,
            message: `Không kết nối được ${provider.baseUrl} (${e.message}).`,
            latencyMs: Date.now() - startTime
          };
        }
      }
    } catch (err) {
      // Fallback response
    }

    return {
      success: false,
      message: `Không thể xác minh kết nối tới ${provider.name} (${provider.baseUrl}).`,
      latencyMs: null
    };
  }
}

module.exports = new AiProviderManager();
