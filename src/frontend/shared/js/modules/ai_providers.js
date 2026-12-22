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

// Model profile (docs/harness-upgrade/04 §A.3): where the model runs, its tier and every
// capability with the layer it came from, plus "Dò lại" to ask the server again.
const PROFILE_SOURCE_LABELS = { default: 'Mặc định', derived: 'Suy ra từ cấu hình', family: 'Theo họ model', detected: 'Dò tự động', measured: 'Đo được', admin: 'Quản trị đặt' };
const DEPLOYMENT_LABELS = { local: 'Chạy cục bộ', private: 'Mạng nội bộ', cloud: 'Đám mây' };

function providerProfileRows(profile = {}) {
  const sources = profile.sources || {};
  const value = path => path.split('.').reduce((node, key) => node?.[key], profile);
  const show = item => (item === null || item === undefined ? '—' : typeof item === 'boolean' ? (item ? 'có' : 'không')
    : typeof item === 'object' ? JSON.stringify(item) : String(item));
  const fields = [['deployment', 'Nơi chạy'], ['protocol', 'Giao thức'], ['family', 'Họ model'], ['tier', 'Tầng'], ['contextWindow', 'Cửa sổ ngữ cảnh'],
    ['maxOutputTokens', 'Token đầu ra tối đa'], ['tools.native', 'Gọi công cụ gốc'], ['tools.reliability', 'Độ tin cậy công cụ'], ['structured.constrained', 'JSON có ràng buộc'],
    ['structured.dialect', 'Kiểu schema máy chủ nhận'], ['structured.reliability', 'Độ tin cậy JSON'], ['reasoning.supported', 'Suy luận'], ['reasoning.control', 'Điều khiển suy luận'],
    ['streaming.text', 'Trả chữ dần'], ['vision', 'Đọc ảnh'], ['limits.concurrency', 'Lời gọi đồng thời']];
  return fields.map(([path, label]) => {
    let source = path === 'tier' ? (sources.tier === 'measured' ? 'measured' : 'default') : sources[path] || sources[path.split('.')[0]] || 'default';
    // Where the model runs, its protocol and schema kind are worked out from the address and format.
    if (source === 'default' && ['deployment', 'protocol', 'structured.dialect'].includes(path)) source = 'derived';
    const text = path === 'deployment' ? (DEPLOYMENT_LABELS[value(path)] || show(value(path))) : path === 'tier' && sources.tier !== 'measured' ? `${show(value(path))} (tạm, chưa đo)` : show(value(path));
    return `<tr><td>${escapeProviderHtml(label)}</td><td><strong>${escapeProviderHtml(text)}</strong></td><td><span class="metric-tag ${source === 'admin' ? 'yellow' : source === 'detected' || source === 'measured' ? 'green' : 'gray'}">${escapeProviderHtml(PROFILE_SOURCE_LABELS[source] || source)}</span></td></tr>`;
  }).join('');
}

function providerProfilePanel(prov) {
  const profile = prov.profile || {};
  if (profile.error) return `<div class="provider-profile-panel"><span class="metric-tag red">Không gộp được hồ sơ: ${escapeProviderHtml(profile.error)}</span></div>`;
  const probes = (profile.detectProbes || []).map(probe => `<span class="metric-tag ${probe.ok ? 'green' : 'red'}" title="${escapeProviderHtml(probe.error || '')}">${escapeProviderHtml(probe.probe)}: ${probe.ok ? 'được' : 'lỗi'}</span>`).join(' ');
  return `<div class="provider-profile-panel">
      <div class="provider-profile-head">
        <span>Mã ${escapeProviderHtml(profile.fingerprint || '—')}${profile.detectedAt ? ` · dò lúc ${escapeProviderHtml(new Date(profile.detectedAt).toLocaleString('vi-VN'))}` : ' · chưa dò'}</span>
        <button type="button" class="btn-secondary-sm" onclick="detectAiProviderCapabilities('${escapeProviderHtml(prov.id)}', this)"><i class="fa-solid fa-magnifying-glass-chart"></i> Dò lại</button>
      </div>
      ${probes ? `<div class="provider-profile-probes">${probes}</div>` : ''}
      <table class="data-table provider-profile-table"><thead><tr><th>Năng lực</th><th>Giá trị</th><th>Nguồn</th></tr></thead><tbody>${providerProfileRows(profile)}</tbody></table>
    </div>`;
}

// The profile opens in a popup made once and kept on <body>; Esc, the X or the backdrop close it.
const PROVIDER_PROFILE_MODAL_ID = 'provider-profile-modal';
let openProviderProfileId = null;

function providerProfileModal() {
  let modal = document.getElementById(PROVIDER_PROFILE_MODAL_ID);
  if (modal) return modal;
  modal = document.createElement('div');
  modal.className = 'modal-backdrop';
  modal.id = PROVIDER_PROFILE_MODAL_ID;
  modal.innerHTML = `<div class="copilot-modal-dialog provider-profile-dialog" role="dialog" aria-modal="true" aria-labelledby="provider-profile-title">
      <div class="copilot-modal-header">
        <div class="copilot-modal-title"><span class="modal-title-icon"><i class="fa-solid fa-id-card"></i></span><div><span class="provider-profile-title" id="provider-profile-title"></span><span class="provider-profile-subtitle" id="provider-profile-subtitle"></span></div></div>
        <button type="button" class="modal-close-btn" onclick="closeAiProviderProfile()" title="Đóng" aria-label="Đóng"><i class="fa-solid fa-xmark"></i></button>
      </div>
      <div class="provider-profile-body" id="provider-profile-body"></div>
    </div>`;
  modal.addEventListener('click', event => { if (event.target === modal) closeAiProviderProfile(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && openProviderProfileId) closeAiProviderProfile(); });
  document.body.appendChild(modal);
  return modal;
}

function renderAiProviderProfileModal() {
  if (!openProviderProfileId) return;
  const prov = (window.aiProvidersData || []).find(item => String(item.id) === String(openProviderProfileId));
  if (!prov) { closeAiProviderProfile(); return; }
  providerProfileModal();
  document.getElementById('provider-profile-title').textContent = `Hồ sơ năng lực · ${prov.name || prov.id}`;
  document.getElementById('provider-profile-subtitle').textContent = [prov.model, prov.baseUrl].filter(Boolean).join(' · ');
  document.getElementById('provider-profile-body').innerHTML = providerProfilePanel(prov);
}

function openAiProviderProfile(id) {
  openProviderProfileId = id;
  renderAiProviderProfileModal();
  window.openModal?.(PROVIDER_PROFILE_MODAL_ID);
}

function closeAiProviderProfile() {
  openProviderProfileId = null;
  window.closeModal?.(PROVIDER_PROFILE_MODAL_ID);
}

async function detectAiProviderCapabilities(id, button) {
  const idle = window.busyButton?.(button, 'Đang dò…');
  try {
    const res = await fetch('/api/ai-providers/detect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providerId: id }) });
    const data = await res.json();
    if (!res.ok || data.status === 'error') throw new Error(data.message || `HTTP ${res.status}`);
    const probes = data.provider?.profile?.detectProbes || [];
    const learned = probes.filter(probe => probe.ok).length;
    if (typeof showToast === 'function') showToast(probes.length ? `Dò xong: ${learned}/${probes.length} phép dò thành công` : 'Giao thức này không có phép dò; hồ sơ giữ theo họ model và cấu hình', learned || !probes.length ? 'success' : 'warn');
    // fetchAiProviders redraws the table, and with it the open popup (renderAiProvidersTable).
    await fetchAiProviders();
  } catch (err) {
    if (typeof showToast === 'function') showToast(`Dò năng lực lỗi: ${err.message}`, 'error');
  } finally { idle?.(); }
}

function renderAiProvidersTable() {
  const tbody = document.getElementById('page-ai-providers-tbody') || document.getElementById('ai-providers-tbody');
  if (!tbody) return;

  const providers = window.aiProvidersData || [];
  const activeProv = providers.find(p => p.isActive) || null;
  renderActiveProvider(activeProv);
  renderAiProviderProfileModal();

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
            ${prov.deployment ? `<span class="metric-tag ${prov.deployment === 'cloud' ? 'purple' : 'green'} provider-health-status" title="${prov.deploymentSource === 'admin' ? 'Quản trị đặt' : 'Suy ra từ địa chỉ'}">
              <i class="fa-solid ${prov.deployment === 'cloud' ? 'fa-cloud' : 'fa-server'}"></i> ${escapeProviderHtml(DEPLOYMENT_LABELS[prov.deployment] || prov.deployment)}${prov.profile?.tier ? ` · ${escapeProviderHtml(prov.profile.tier)}` : ''}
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
            <button class="icon-action-btn" onclick="openAiProviderProfile('${id}')" title="Hồ sơ năng lực model">
              <i class="fa-solid fa-id-card"></i>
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

// "Tùy chọn nâng cao": the less used fields, folded away under the eight basic ones.
function toggleProviderAdvanced(open) {
  const panel = document.getElementById('page-provider-advanced');
  if (!panel) return;
  const show = typeof open === 'boolean' ? open : panel.hidden;
  panel.hidden = !show;
  document.getElementById('page-provider-advanced-toggle')?.setAttribute('aria-expanded', String(show));
}

// True when a folded field holds something other than what the page starts with.
function providerAdvancedChanged() {
  const panel = document.getElementById('page-provider-advanced');
  if (!panel) return false;
  return Array.from(panel.querySelectorAll('input, select, textarea')).some(field => (field.tagName === 'SELECT'
    ? !(field.selectedOptions[0]?.defaultSelected || (field.selectedIndex === 0 && !Array.from(field.options).some(option => option.defaultSelected)))
    : field.value !== field.defaultValue));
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
    // "auto" when it gives the same flags on save: native tools unless Ollama.
    'page-new-prov-tools': (() => {
      const tools = provider.supportsToolCalling ? 'native' : provider.supportsJsonToolCalling ? 'json' : 'none';
      const auto = getProviderFormat(provider.type || '') === 'ollama' ? 'none' : 'native';
      return tools === auto ? 'auto' : tools;
    })(),
    'page-new-prov-context': String(provider.contextWindow || provider.numCtx || 16384),
    'page-new-prov-reserve': String(provider.outputReserve || 2048),
    'page-new-prov-attachments': provider.useForAttachments ? 'on' : 'off',
    'page-new-prov-internal': provider.rejectInternalData ? 'reject' : 'accept',
    'page-new-prov-temperature': String(provider.temperature ?? ''),
    'page-new-prov-think': provider.think === undefined || provider.think === null ? '' : String(provider.think),
    'page-new-prov-keepalive': provider.keepAlive || '',
    // Only a value the administrator set is shown; a derived one stays "Tự suy ra".
    'page-new-prov-deployment': provider.deploymentSource === 'admin' ? provider.deployment || '' : '',
    'page-new-prov-group': provider.modelGroup || '',
    'page-new-prov-concurrency': provider.concurrency == null ? '' : String(provider.concurrency),
    'page-new-prov-overrides': provider.profileOverrides ? JSON.stringify(provider.profileOverrides, null, 2) : ''
  };
  Object.entries(values).forEach(([fieldId, value]) => {
    const field = document.getElementById(fieldId);
    if (field) field.value = value;
  });
  setProviderFormModel(provider.model);
  syncProviderOllamaFields();
  toggleProviderAdvanced(providerAdvancedChanged());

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
  toggleProviderAdvanced(false);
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
    // Both fields sit in the folded part: open it so the admin sees what to fix.
    if (outputReserve >= contextWindow) { toggleProviderAdvanced(true); throw new Error('Tokens dành cho câu trả lời phải nhỏ hơn dung lượng ngữ cảnh.'); }
    const overridesText = document.getElementById('page-new-prov-overrides')?.value.trim() ?? '';
    if (overridesText) { try { JSON.parse(overridesText); } catch { toggleProviderAdvanced(true); throw new Error('Ghi đè hồ sơ phải là JSON hợp lệ.'); } }
    const payload = { name, type, apiFormat, baseUrl, model,
      supportsToolCalling: capability === 'native' || (capability === 'auto' && apiFormat !== 'ollama'),
      supportsJsonToolCalling: capability === 'json', contextWindow, outputReserve, priority, tokenCost, outputCost, cachedInputCost,
      useForAttachments: document.getElementById('page-new-prov-attachments')?.value === 'on',
      ...(document.getElementById('page-new-prov-internal') ? { rejectInternalData: document.getElementById('page-new-prov-internal').value === 'reject' } : {}) };
    // Profile fields (empty = worked out again on the server).
    if (document.getElementById('page-new-prov-deployment')) Object.assign(payload, {
      deployment: document.getElementById('page-new-prov-deployment').value,
      modelGroup: document.getElementById('page-new-prov-group')?.value.trim() ?? '',
      concurrency: document.getElementById('page-new-prov-concurrency')?.value.trim() ?? '',
      profileOverrides: overridesText });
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
window.openAiProviderProfile = openAiProviderProfile;
window.toggleAiProviderProfile = openAiProviderProfile;
window.closeAiProviderProfile = closeAiProviderProfile;
window.toggleProviderAdvanced = toggleProviderAdvanced;
window.detectAiProviderCapabilities = detectAiProviderCapabilities;
