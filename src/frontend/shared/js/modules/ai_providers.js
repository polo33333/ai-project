/**
 * AI Providers & Multi-LLM Router Module
 */

window.aiProvidersData = [];
window.editingAiProviderId = null;
let chatProvidersRequest = null;
let chatProvidersLoadedAt = 0;
window.loadChatProviders = async function loadChatProviders() {
  if(window.currentAccountRole!=='admin'&&Array.isArray(window.currentAccountPermissions)&&!window.currentAccountPermissions.includes('chat.use')) return [];
  if (chatProvidersLoadedAt && Date.now() - chatProvidersLoadedAt < 60000) return window.aiProvidersData;
  if (!chatProvidersRequest) {
    chatProvidersRequest = (async () => {
      const response = await fetch('/api/chat/providers');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      window.aiProvidersData = normalizeProvidersResponse(await response.json());
      chatProvidersLoadedAt = Date.now();
      return window.aiProvidersData;
    })().finally(() => { chatProvidersRequest = null; });
  }
  return chatProvidersRequest;
};

function escapeProviderHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeProvidersResponse(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.providers)) return data.providers;
  return [];
}

function getProviderFormat(type = '') {
  if (type.includes('Gemini')) return 'gemini';
  if (type.includes('Ollama')) return 'ollama';
  if (type.includes('DeepSeek')) return 'openai';
  if (type.includes('LM Studio')) return 'openai';
  return 'openai';
}

async function fetchAiProviders() {
  try {
    const res = await fetch('/api/ai-providers');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    window.aiProvidersData = normalizeProvidersResponse(data);
    chatProvidersLoadedAt = Date.now();
    renderAiProvidersTable();
  } catch (err) {
    console.error('Lỗi khi nạp danh sách AI Providers:', err);
    if (typeof showToast === 'function') showToast('Không thể nạp danh sách AI Providers.', 'error');
    return false;
  }
}

function renderActiveProvider(activeProv) {
  const titleEl = document.getElementById('active-model-title-text');
  const urlEl = document.getElementById('active-model-url-text');
  const secEl = document.getElementById('active-model-security-text');
  const costEl = document.getElementById('active-model-cost-text');

  if (!activeProv) {
    if (titleEl) titleEl.textContent = 'Chưa có provider active';
    if (urlEl) urlEl.textContent = '-';
    if (secEl) secEl.textContent = '-';
    if (costEl) costEl.textContent = '$0 /M tokens';
    return;
  }

  const isLocal = String(activeProv.apiFormat || activeProv.type || '').toLowerCase().includes('ollama');
  if (titleEl) titleEl.textContent = `${activeProv.name} (${activeProv.model || 'Default'})`;
  if (urlEl) urlEl.textContent = activeProv.baseUrl || 'On-Premise Local';
  if (secEl) secEl.textContent = isLocal ? 'On-Premise, không gửi dữ liệu ra cloud' : 'Cloud API qua TLS';
  if (costEl) costEl.textContent = `$${Number((Number(activeProv.tokenCost || 0) * 1000).toPrecision(12))} /M tokens`;
}

function renderAiProvidersTable() {
  const tbody = document.getElementById('page-ai-providers-tbody') || document.getElementById('ai-providers-tbody');
  if (!tbody) return;

  const providers = window.aiProvidersData || [];
  const activeProv = providers.find(p => p.isActive) || null;
  renderActiveProvider(activeProv);

  const page = window.getAdminListPage(providers, 'ai_providers');
  window.renderPaginationControls('ai-providers-pagination', 'ai_providers', providers.length, renderAiProvidersTable);

  if (providers.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" class="system-logs-empty">
          <i class="fa-solid fa-network-wired"></i>
          <strong>Chưa có AI Provider nào được cấu hình.</strong>
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = page.items.map((prov, index) => {
    const isActive = !!prov.isActive;
    const priority = Number(prov.priority) || 999;
    const rawStatus = String(prov.status || 'standby').toLowerCase();
    const isConnected = rawStatus === 'connected' || rawStatus === 'online';
    const isUnconfigured = rawStatus === 'unconfigured';
    const healthClass = isConnected ? 'green' : isUnconfigured ? 'gray' : 'red';
    const healthIcon = isConnected ? 'fa-link' : isUnconfigured ? 'fa-gear' : 'fa-link-slash';
    const healthText = isConnected ? 'Đã kết nối' : isUnconfigured ? 'Chưa cấu hình' : 'Mất kết nối';
    const id = escapeProviderHtml(prov.id);
    return `
      <tr class="${isActive ? 'provider-row-active' : ''}">
        <td class="row-index">${page.start + index + 1}</td>
        <td>
          <div class="provider-name-cell">
            <span class="provider-icon"><i class="fa-solid fa-robot"></i></span>
            <div>
              <strong>${escapeProviderHtml(prov.name)}</strong>
              <span>${escapeProviderHtml(prov.apiFormat || 'openai')}</span>
            </div>
          </div>
        </td>
        <td><span class="metric-tag purple">${escapeProviderHtml(prov.type || '-')}</span></td>
        <td>
          <div class="provider-model">${escapeProviderHtml(prov.model || '-')}</div>
          <div class="provider-url">${escapeProviderHtml(prov.baseUrl || '-')}</div>
        </td>
        <td><strong>$${escapeProviderHtml(Number((Number(prov.tokenCost || 0) * 1000).toPrecision(12)))} /M</strong></td>
        <td>
          <div class="provider-status-stack">
            <span class="metric-tag ${isActive ? 'green' : 'purple'} provider-routing-status">
              <i class="fa-solid ${isActive ? 'fa-circle-check' : 'fa-shuffle'}"></i>
              ${isActive ? `Đang sử dụng · Priority ${priority}` : `Dự phòng · Priority ${priority}`}
            </span>
            <span class="metric-tag ${healthClass} provider-health-status">
              <i class="fa-solid ${healthIcon}"></i> ${healthText}
            </span>
            ${prov.useForAttachments ? `<span class="metric-tag green provider-health-status" title="Dùng đọc tài liệu và ảnh đính kèm">
              <i class="fa-solid fa-paperclip"></i> Xử lý tệp đính kèm
            </span>` : ''}
            ${prov.rejectInternalData ? `<span class="metric-tag yellow provider-health-status" title="Không nhận dữ liệu của nguồn SQL và tài liệu nội bộ">
              <i class="fa-solid fa-ban"></i> Không nhận dữ liệu nội bộ
            </span>` : ''}
          </div>
        </td>
        <td>
          <div class="table-actions">
            <button class="icon-action-btn" onclick="editAiProvider('${id}')" title="Chỉnh sửa provider">
              <i class="fa-solid fa-pen"></i>
            </button>
            <button class="icon-action-btn" onclick="testAiProviderConnection('${id}')" title="Test kết nối">
              <i class="fa-solid fa-plug-circle-check"></i>
            </button>
            <button class="icon-action-btn ${isActive ? 'is-active' : ''}" onclick="activateAiProvider('${id}')" title="${isActive ? 'Provider đang được sử dụng' : `Đặt làm provider chính (priority ${priority})`}" ${isActive ? 'disabled' : ''}>
              <i class="fa-solid fa-power-off"></i>
            </button>
            <button class="icon-action-btn danger-soft" onclick="deleteAiProvider('${id}')" title="Xóa provider">
              <i class="fa-solid fa-trash-can"></i>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

function setProviderFormModel(model) {
  const modelSelect = document.getElementById('page-new-prov-model');
  if (!modelSelect) return;
  const value = String(model || '');
  const exists = Array.from(modelSelect.options).some(option => option.value === value);
  if (value && !exists) modelSelect.add(new Option(value, value));
  modelSelect.value = value;
}

function editAiProvider(id) {
  const provider = (window.aiProvidersData || []).find(item => String(item.id) === String(id));
  if (!provider) {
    if (typeof showToast === 'function') showToast('Không tìm thấy provider cần chỉnh sửa.', 'error');
    return;
  }

  window.editingAiProviderId = provider.id;
  const values = {
    'page-new-prov-name': provider.name || '',
    'page-new-prov-type': provider.type || 'OpenAI Compatible',
    'page-new-prov-url': provider.baseUrl || '',
    'page-new-prov-key': '',
    'page-new-prov-priority': String(provider.priority || 1),
    'page-new-prov-cost': String(Number((Number(provider.tokenCost || 0) * 1000).toPrecision(12))),
    'page-new-prov-output-cost': provider.outputCost == null ? '' : String(Number((Number(provider.outputCost) * 1000).toPrecision(12))),
    'page-new-prov-cached-cost': provider.cachedInputCost == null ? '' : String(Number((Number(provider.cachedInputCost) * 1000).toPrecision(12))),
    'page-new-prov-tools': provider.supportsToolCalling ? 'native' : provider.supportsJsonToolCalling ? 'json' : 'none',
    'page-new-prov-context': String(provider.contextWindow || provider.numCtx || 16384),
    'page-new-prov-reserve': String(provider.outputReserve || 2048),
    'page-new-prov-attachments': provider.useForAttachments ? 'on' : 'off',
    'page-new-prov-internal': provider.rejectInternalData ? 'reject' : 'accept',
    'page-new-prov-temperature': String(provider.temperature ?? ''),
    'page-new-prov-think': provider.think === undefined || provider.think === null ? '' : String(provider.think),
    'page-new-prov-keepalive': provider.keepAlive || ''
  };
  Object.entries(values).forEach(([fieldId, value]) => {
    const field = document.getElementById(fieldId);
    if (field) field.value = value;
  });
  setProviderFormModel(provider.model);
  syncProviderOllamaFields();

  const keyInput = document.getElementById('page-new-prov-key');
  if (keyInput) keyInput.placeholder = 'Để trống để giữ nguyên API Key';
  const label = document.getElementById('page-provider-save-label');
  if (label) label.textContent = 'Cập nhật provider';
  const cancelButton = document.getElementById('page-provider-cancel-btn');
  if (cancelButton) cancelButton.style.display = '';
  document.getElementById('page-add-provider-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function cancelEditAiProvider() {
  window.editingAiProviderId = null;
  const form = document.getElementById('page-provider-form');
  if (form) form.reset();
  onProvTypeChange();
  const keyInput = document.getElementById('page-new-prov-key');
  if (keyInput) keyInput.placeholder = 'AIzaSy... / sk-...';
  const label = document.getElementById('page-provider-save-label');
  if (label) label.textContent = 'Lưu provider';
  const cancelButton = document.getElementById('page-provider-cancel-btn');
  if (cancelButton) cancelButton.style.display = 'none';
}

async function testAiProviderConnection(id) {
  if (typeof showToast === 'function') showToast('Đang kiểm tra Provider...', 'info');
  try {
    const res = await fetch('/api/ai-providers/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: id })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    const ok = data.success !== false;
    if (typeof showToast === 'function') {
      showToast(`${ok ? 'Kết nối thành công' : 'Kết nối fallback'} (${data.latencyMs || 0}ms)`, ok ? 'success' : 'warn');
    }
    window.invalidateRelatedTabData?.('providers');
    await fetchAiProviders();
  } catch (err) {
    console.error('Test Provider lỗi:', err);
    if (typeof showToast === 'function') showToast(`Test Provider lỗi: ${err.message}`, 'error');
  }
}

async function activateAiProvider(id) {
  try {
    const res = await fetch('/api/ai-providers/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: id })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    window.invalidateRelatedTabData?.('providers');
    await fetchAiProviders();
    if (typeof showToast === 'function') showToast('Đã kích hoạt AI Provider.', 'success');
  } catch (err) {
    console.error('Không thể kích hoạt Provider:', err);
    if (typeof showToast === 'function') showToast(`Không thể kích hoạt Provider: ${err.message}`, 'error');
  }
}

async function deleteAiProvider(id) {
  if (!await showUiConfirm('Xóa Provider này khỏi Router?', { title: 'Xóa AI Provider', confirmText: 'Xóa Provider', tone: 'danger' })) return;
  try {
    const res = await fetch('/api/ai-providers/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: id })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    window.invalidateRelatedTabData?.('providers');
    await fetchAiProviders();
    if (typeof showToast === 'function') showToast('Đã xóa AI Provider.', 'info');
  } catch (err) {
    console.error('Không thể xóa Provider:', err);
    if (typeof showToast === 'function') showToast(`Không thể xóa Provider: ${err.message}`, 'error');
  }
}

// Ollama request options are shown only for an Ollama provider.
function syncProviderOllamaFields() {
  const ollama = getProviderFormat(document.getElementById('page-new-prov-type')?.value || '') === 'ollama';
  document.querySelectorAll('.provider-ollama-only').forEach(field => { field.style.display = ollama ? '' : 'none'; });
}

function onProvTypeChange() {
  const typeSelect = document.getElementById('page-new-prov-type');
  const urlInput = document.getElementById('page-new-prov-url');
  const modelSelect = document.getElementById('page-new-prov-model');
  if (!typeSelect) return;

  const val = typeSelect.value;
  if (val.includes('Gemini')) {
    if (urlInput) urlInput.value = 'https://generativelanguage.googleapis.com';
    if (modelSelect) modelSelect.innerHTML = '<option value="gemini-2.5-flash">gemini-2.5-flash</option><option value="gemini-1.5-pro">gemini-1.5-pro</option>';
  } else if (val.includes('Ollama')) {
    if (urlInput) urlInput.value = 'http://127.0.0.1:11434';
    if (modelSelect) modelSelect.innerHTML = '<option value="qwen2.5-coder">qwen2.5-coder</option><option value="llama3.1">llama3.1</option>';
  } else if (val.includes('OpenAI')) {
    if (urlInput) urlInput.value = 'https://api.openai.com/v1';
    if (modelSelect) modelSelect.innerHTML = '<option value="gpt-4o-mini">gpt-4o-mini</option><option value="gpt-4o">gpt-4o</option>';
  } else if (val.includes('DeepSeek')) {
    if (urlInput) urlInput.value = 'https://api.deepseek.com';
    if (modelSelect) modelSelect.innerHTML = '<option value="deepseek-chat">deepseek-chat</option>';
  } else if (val.includes('LM Studio')) {
    if (urlInput) urlInput.value = 'http://127.0.0.1:1234/v1';
    if (modelSelect) modelSelect.innerHTML = '<option value="meta-llama-3-8b-instruct">meta-llama-3-8b-instruct</option>';
  }
  syncProviderOllamaFields();
}

async function savePageNewAiProvider() {
  const name = document.getElementById('page-new-prov-name')?.value.trim();
  const type = document.getElementById('page-new-prov-type')?.value || 'OpenAI Compatible';
  const baseUrl = document.getElementById('page-new-prov-url')?.value.trim();
  const model = document.getElementById('page-new-prov-model')?.value.trim();
  const apiKey = document.getElementById('page-new-prov-key')?.value.trim();
  const priority = parseInt(document.getElementById('page-new-prov-priority')?.value || '1', 10);
  // The API retains USD per 1k tokens for compatibility with existing stored prices.
  const tokenCost = parseFloat(document.getElementById('page-new-prov-cost')?.value || '0') / 1000;
  // Empty means "same as the input price" and is stored as null.
  const optionalPrice = id => { const raw = document.getElementById(id)?.value; return raw === undefined || raw === '' ? null : parseFloat(raw) / 1000; };
  const outputCost = optionalPrice('page-new-prov-output-cost'), cachedInputCost = optionalPrice('page-new-prov-cached-cost');
  const editingId = window.editingAiProviderId;

  if (!name || !model) {
    if (typeof showToast === 'function') showToast('Vui lòng nhập tên Provider và Model AI.', 'warn');
    return;
  }

  const apiFormat = getProviderFormat(type);
  const idle = window.busyButton?.(document.getElementById('page-provider-save-btn'), 'Đang lưu…');
  if (idle === null) return;
  try {
    const capability = document.getElementById('page-new-prov-tools')?.value || 'auto';
    const contextWindow = Number(document.getElementById('page-new-prov-context')?.value || 16384);
    const outputReserve = Number(document.getElementById('page-new-prov-reserve')?.value || 2048);
    if (outputReserve >= contextWindow) throw new Error('Tokens dành cho câu trả lời phải nhỏ hơn dung lượng ngữ cảnh.');
    const payload = { name, type, apiFormat, baseUrl, model,
      supportsToolCalling: capability === 'native' || (capability === 'auto' && apiFormat !== 'ollama'),
      supportsJsonToolCalling: capability === 'json', contextWindow, outputReserve, priority, tokenCost, outputCost, cachedInputCost,
      useForAttachments: document.getElementById('page-new-prov-attachments')?.value === 'on',
      ...(document.getElementById('page-new-prov-internal') ? { rejectInternalData: document.getElementById('page-new-prov-internal').value === 'reject' } : {}) };
    // Empty Ollama options fall back to the shared LOCAL_MODEL_* settings.
    if (apiFormat === 'ollama') Object.assign(payload, {
      temperature: document.getElementById('page-new-prov-temperature')?.value.trim() ?? '',
      think: document.getElementById('page-new-prov-think')?.value ?? '',
      keepAlive: document.getElementById('page-new-prov-keepalive')?.value.trim() ?? '' });
    if (apiKey) payload.apiKey = apiKey;
    if (editingId) payload.providerId = editingId;
    const res = await fetch(editingId ? '/api/ai-providers/update' : '/api/ai-providers/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    const actionText = editingId ? 'cập nhật' : 'thêm';
    cancelEditAiProvider();
    window.invalidateRelatedTabData?.('providers');
    await fetchAiProviders();
    if (typeof showToast === 'function') showToast(`Đã ${actionText} AI Provider "${name}".`, 'success');
  } catch (err) {
    const actionText = editingId ? 'cập nhật' : 'thêm';
    console.error(`Không thể ${actionText} Provider:`, err);
    if (typeof showToast === 'function') showToast(`Không thể ${actionText} Provider: ${err.message}`, 'error');
  } finally { idle?.(); }
}

async function autoFetchProviderModels() {
  const type = document.getElementById('page-new-prov-type')?.value || 'Google Gemini API';
  const baseUrl = document.getElementById('page-new-prov-url')?.value.trim();
  const apiKey = document.getElementById('page-new-prov-key')?.value.trim();
  const modelSelect = document.getElementById('page-new-prov-model');
  if (!modelSelect) return;

  if (typeof showToast === 'function') showToast('Đang quét danh sách model...', 'info');
  try {
    const res = await fetch('/api/ai-providers/fetch-models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, baseUrl, apiKey })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
    const models = data.models || [];
    modelSelect.innerHTML = models.length
      ? models.map(model => `<option value="${escapeProviderHtml(model)}">${escapeProviderHtml(model)}</option>`).join('')
      : '<option value="">Không tìm thấy model</option>';
    if (typeof showToast === 'function') showToast(`Đã tìm thấy ${models.length} model.`, models.length ? 'success' : 'warn');
  } catch (err) {
    console.error('Không thể quét models:', err);
    if (typeof showToast === 'function') showToast(`Không thể quét models: ${err.message}`, 'error');
  }
}

window.fetchAiProviders = fetchAiProviders;
window.renderAiProvidersTable = renderAiProvidersTable;
window.onProvTypeChange = onProvTypeChange;
window.savePageNewAiProvider = savePageNewAiProvider;
window.autoFetchProviderModels = autoFetchProviderModels;
window.editAiProvider = editAiProvider;
window.cancelEditAiProvider = cancelEditAiProvider;
window.testAiProviderConnection = testAiProviderConnection;
window.activateAiProvider = activateAiProvider;
window.toggleAiProviderActive = activateAiProvider;
window.deleteAiProvider = deleteAiProvider;
