// Admin: integration clients (OAuth 2.0 / RFC 7591 metadata) — API /api/integrations/*.
window.integrationClientsData = [];

const escapeIntegrationHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const COMPUTED_FIELDS = ['jwks_status', 'effective_limits', 'stats', 'created_at', 'updated_at', 'is_active', 'grant_types', 'token_endpoint_auth_method'];

async function integrationRequest(url, options = {}) {
  const response = await fetch(url, { cache: 'no-store', ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
  return data;
}

async function fetchIntegrationClients() {
  const list = document.getElementById('integration-client-list');
  if (!list) return;
  try {
    const [status, data] = await Promise.all([integrationRequest('/api/integrations/status'), integrationRequest('/api/integrations/clients')]);
    window.integrationClientsData = data.clients || [];
    renderIntegrationStatus(status);
    renderIntegrationClients();
  } catch (error) {
    list.innerHTML = `<div class="embed-config-empty"><i class="fa-solid fa-circle-exclamation"></i><span>${escapeIntegrationHtml(error.message)}</span></div>`;
  }
}

function renderIntegrationStatus(status) {
  const node = document.getElementById('integration-status');
  if (!node) return;
  const issuer = status.issuer
    ? `<span><i class="fa-solid fa-shield-halved"></i> Issuer <code>${escapeIntegrationHtml(status.issuer)}</code></span><span><i class="fa-solid fa-key"></i> Cấp thẻ <code>${escapeIntegrationHtml(status.token_endpoint)}</code></span><a href="${escapeIntegrationHtml(status.metadata_url)}" target="_blank" rel="noopener"><i class="fa-solid fa-up-right-from-square"></i> Metadata RFC 8414</a>`
    : '<span class="integration-warning"><i class="fa-solid fa-triangle-exclamation"></i> Chưa đặt INTEGRATION_ISSUER — chưa cấp được thẻ.</span>';
  const dev = status.dev_mode ? '<span class="integration-warning"><i class="fa-solid fa-flask"></i> Đang bật chế độ phát triển (INTEGRATION_DEV_MODE)</span>' : '';
  const limits = status.default_limits || {};
  node.innerHTML = `${issuer}${dev}<span><i class="fa-solid fa-gauge"></i> Mặc định: ${escapeIntegrationHtml(limits.per_user_per_minute)} câu/phút/người · ${escapeIntegrationHtml(limits.per_user_per_day)} câu/ngày/người · thẻ ${escapeIntegrationHtml(limits.access_token_ttl_seconds)} giây</span>`;
}

function renderIntegrationClients() {
  const list = document.getElementById('integration-client-list');
  const clients = window.integrationClientsData || [];
  const count = document.getElementById('integration-client-count');
  if (count) count.textContent = clients.length;
  if (!clients.length) {
    list.innerHTML = '<div class="embed-config-empty"><i class="fa-solid fa-diagram-project"></i><span>Chưa có client tích hợp.</span></div>';
    return;
  }
  list.innerHTML = clients.map((client, index) => {
    const id = escapeIntegrationHtml(client.client_id);
    const keys = client.jwks_status?.kids?.length ? client.jwks_status.kids.map(kid => `<code title="kid">${escapeIntegrationHtml(String(kid).slice(0, 12))}…</code>`).join(' ') : '<span class="empty">Chưa có khóa</span>';
    const rejected = Object.values(client.stats?.rejected || {}).reduce((sum, value) => sum + value, 0);
    const actionCount = client.kh_action_manifest?.actions?.length || 0;
    const dimensions = Object.keys(client.kh_data_scope_mapping || {}).filter(name => name !== 'unscoped');
    const scopeLabel = dimensions.length
      ? `<span title="Phạm vi dữ liệu theo người dùng (kh_data_scope_mapping)">Phạm vi: ${escapeIntegrationHtml(dimensions.join(', '))}</span>`
      : '<span title="Người dùng bị giới hạn phạm vi sẽ không đọc được dữ liệu cho tới khi khai kh_data_scope_mapping">Phạm vi: chưa khai</span>';
    const skillList = client.kh_skills || [];
    const skillLabel = `<span title="${escapeIntegrationHtml(skillList.map(skill => skill.name + (skill.enabled === false ? ' (tắt)' : '')).join(', ') || 'Chưa có skill')}">${skillList.filter(skill => skill.enabled !== false).length} skill</span>`;
    return `<article class="embed-config-item ${client.is_active ? '' : 'inactive'}">
      <div class="embed-config-main"><span class="embed-config-index">${index + 1}</span><span class="embed-config-icon"><i class="fa-solid fa-diagram-project"></i></span><div><strong>${escapeIntegrationHtml(client.client_name)}</strong><code>${id}</code></div></div>
      <div class="embed-config-domains">${(client.kh_allowed_origins || []).map(origin => `<span><i class="fa-solid fa-globe"></i>${escapeIntegrationHtml(origin)}</span>`).join('')}</div>
      <div class="embed-config-meta"><span>${client.kh_environment === 'development' ? 'Phát triển' : 'Chính thức'}</span><span>Vai trò: ${escapeIntegrationHtml(client.kh_role)}</span><span>${escapeIntegrationHtml(client.scope)}</span><span>${actionCount} thao tác</span>${skillLabel}${scopeLabel}<span>Khóa: ${keys}</span><span>Đã cấp ${escapeIntegrationHtml(client.stats?.issued || 0)} thẻ · từ chối ${rejected}</span></div>
      <div class="embed-config-actions">
        <label class="embed-status-toggle" title="Bật/tắt client"><input type="checkbox" ${client.is_active ? 'checked' : ''} onchange="toggleIntegrationClient('${id}', this.checked, this)"><span class="embed-toggle-track"><i></i></span><span class="embed-status-text"></span></label>
        <button class="icon-action-btn" onclick="openIntegrationSkills('${id}')" title="Skill của trợ lý" aria-label="Skill của trợ lý"><i class="fa-solid fa-wand-magic-sparkles"></i></button>
        <button class="icon-action-btn" onclick="openIntegrationEvents('${id}')" title="Lượt bấm thao tác" aria-label="Lượt bấm thao tác"><i class="fa-solid fa-hand-pointer"></i></button>
        <button class="icon-action-btn" onclick="downloadIntegrationClient('${id}')" title="Tải metadata JSON" aria-label="Tải metadata JSON"><i class="fa-solid fa-file-export"></i></button>
        <button class="icon-action-btn" onclick="openIntegrationClientModal('${id}')" title="Sửa metadata" aria-label="Sửa metadata"><i class="fa-solid fa-pen"></i></button>
        <button class="icon-action-btn danger" onclick="deleteIntegrationClient('${id}', this)" title="Xóa client" aria-label="Xóa client"><i class="fa-solid fa-trash-can"></i></button>
      </div>
    </article>`;
  }).join('');
}

function editableMetadata(client) {
  const copy = { ...client };
  for (const field of COMPUTED_FIELDS) delete copy[field];
  return copy;
}

// The metadata box holds what the host system sends; skills are edited in their own editor. On save, a field the
// ai-project admin owns (kh_role, kh_limits, kh_skills) that the box leaves out keeps its value on the server,
// so pasting the host's new export never wipes them.
function hostMetadata(client) {
  const { kh_skills: _skills, ...copy } = editableMetadata(client);
  return copy;
}

function openIntegrationClientModal(clientId = '') {
  const client = (window.integrationClientsData || []).find(item => item.client_id === clientId);
  document.getElementById('integration-client-id').value = client ? client.client_id : '';
  document.getElementById('integration-client-json').value = client ? JSON.stringify(hostMetadata(client), null, 2) : '';
  document.getElementById('integration-client-modal-title').textContent = client ? `Sửa client ${client.client_id}` : 'Thêm client tích hợp';
  openModal('integration-client-modal');
}

function fillIntegrationTemplate() {
  const field = document.getElementById('integration-client-json');
  if (field.value.trim() && !confirm('Thay nội dung hiện tại bằng mẫu?')) return;
  field.value = JSON.stringify({
    client_id: 'rftpms-dev',
    client_name: 'RFTPMS (máy phát triển)',
    scope: 'chat chat:data actions feedback',
    kh_environment: 'development',
    kh_allowed_origins: ['http://localhost:52751'],
    kh_role: 'khach_widget',
    jwks: { keys: [{ kty: 'RSA', use: 'sig', alg: 'RS256', kid: '<kid>', n: '<n>', e: 'AQAB' }] },
    kh_limits: { per_user_per_minute: 120, per_user_per_day: 5000 }
  }, null, 2);
}

function loadIntegrationFile(input) {
  const file = input.files?.[0];
  if (!file) return;
  if (file.size > 300 * 1024) { showToast?.('Tệp quá lớn.', 'error'); input.value = ''; return; }
  file.text().then(text => { document.getElementById('integration-client-json').value = text; }).finally(() => { input.value = ''; });
}

async function saveIntegrationClient(event) {
  event.preventDefault();
  const idle = window.busyButton?.(event.submitter, 'Đang lưu…');
  try {
    let metadata;
    try { metadata = JSON.parse(document.getElementById('integration-client-json').value); } catch { throw new Error('Nội dung không phải JSON hợp lệ.'); }
    const clientId = document.getElementById('integration-client-id').value;
    await integrationRequest(clientId ? `/api/integrations/clients/${encodeURIComponent(clientId)}` : '/api/integrations/clients', { method: clientId ? 'PUT' : 'POST', body: JSON.stringify(metadata) });
    closeModal('integration-client-modal');
    showToast?.('Đã lưu client tích hợp.', 'success');
    await fetchIntegrationClients();
  } catch (error) {
    showToast?.(error.message, 'error');
  } finally { idle?.(); }
}

async function toggleIntegrationClient(clientId, active, input) {
  input.disabled = true;
  try {
    await integrationRequest(`/api/integrations/clients/${encodeURIComponent(clientId)}/active`, { method: 'POST', body: JSON.stringify({ is_active: active }) });
    await fetchIntegrationClients();
  } catch (error) {
    input.checked = !active;
    showToast?.(error.message, 'error');
  } finally { input.disabled = false; }
}

async function deleteIntegrationClient(clientId, button) {
  if (!confirm(`Xóa client "${clientId}"? Hệ thống đang dùng client này sẽ không gọi được AI nữa. Không hoàn tác được.`)) return;
  const idle = window.busyButton?.(button, 'Đang xóa…');
  try {
    await integrationRequest(`/api/integrations/clients/${encodeURIComponent(clientId)}`, { method: 'DELETE' });
    showToast?.('Đã xóa client.', 'success');
    await fetchIntegrationClients();
  } catch (error) { showToast?.(error.message, 'error'); } finally { idle?.(); }
}

function downloadIntegrationClient(clientId) {
  const client = (window.integrationClientsData || []).find(item => item.client_id === clientId);
  if (!client) return;
  const blob = new Blob([JSON.stringify(editableMetadata(client), null, 2)], { type: 'application/json' });
  const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${clientId}.client.json` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function openIntegrationEvents(clientId) {
  const body = document.getElementById('integration-events-body');
  document.getElementById('integration-events-title').textContent = `Lượt bấm thao tác — ${clientId}`;
  body.innerHTML = '<div class="embed-config-empty">Đang tải…</div>';
  openModal('integration-events-modal');
  try {
    const data = await integrationRequest(`/api/integrations/clients/${encodeURIComponent(clientId)}/events`);
    const rows = (data.events || []).map(event => `<tr><td>${escapeIntegrationHtml(new Date(event.receivedAt).toLocaleString('vi-VN'))}</td><td>${escapeIntegrationHtml(event.subject)}</td><td><code>${escapeIntegrationHtml(event.action)}</code></td><td><code>${escapeIntegrationHtml(JSON.stringify(event.params))}</code></td><td>${escapeIntegrationHtml(event.status)}</td></tr>`).join('');
    body.innerHTML = rows ? `<div class="data-table-container"><table class="data-table"><thead><tr><th>Thời gian</th><th>Người dùng</th><th>Thao tác</th><th>Tham số</th><th>Kết quả</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="embed-config-empty">Chưa có lượt bấm.</div>';
  } catch (error) {
    body.innerHTML = `<div class="embed-config-empty">${escapeIntegrationHtml(error.message)}</div>`;
  }
}

// Skill editor (kh_skills): one card per skill; saved as the client's full metadata with the new list.
const SKILL_INSTRUCTIONS_MAX = 2000;
const splitSkillList = value => String(value || '').split(/[,\n]/).map(item => item.trim()).filter(Boolean);

function integrationSkillCard(skill = {}) {
  const value = text => escapeIntegrationHtml(text);
  const applies = skill.applies_to || ['answer', 'actions'];
  const when = skill.when || {};
  const instructions = skill.instructions || '';
  const node = document.createElement('section');
  node.className = 'integration-skill-card';
  node.innerHTML = `
    <div class="integration-skill-head">
      <label class="form-label">Mã<input class="form-control" data-field="id" value="${value(skill.id || '')}" pattern="[a-z0-9][a-z0-9._\\-]{0,63}" required placeholder="map-layers"></label>
      <label class="form-label integration-skill-name">Tên<input class="form-control" data-field="name" value="${value(skill.name || '')}" maxlength="100" required placeholder="Lọc lớp bản đồ"></label>
      <label class="integration-skill-check"><input type="checkbox" data-field="enabled" ${skill.enabled === false ? '' : 'checked'}> Bật</label>
      <button type="button" class="icon-action-btn danger" onclick="this.closest('.integration-skill-card').remove()" title="Xóa skill" aria-label="Xóa skill"><i class="fa-solid fa-trash-can"></i></button>
    </div>
    <div class="integration-skill-row">
      <span>Dùng cho:</span>
      <label class="integration-skill-check"><input type="checkbox" data-field="answer" ${applies.includes('answer') ? 'checked' : ''}> Câu trả lời</label>
      <label class="integration-skill-check"><input type="checkbox" data-field="actions" ${applies.includes('actions') ? 'checked' : ''}> Chọn nút</label>
      <label class="integration-skill-check"><input type="checkbox" data-field="always" ${when.always ? 'checked' : ''}> Luôn dùng</label>
    </div>
    <div class="integration-skill-grid">
      <label class="form-label" title="Đường dẫn trang bắt đầu bằng…, cách nhau dấu phẩy">Trang đang mở<input class="form-control" data-field="paths" value="${value((when.paths || []).join(', '))}" placeholder="/Map, /Manage/BTS"></label>
      <label class="form-label" title="Cách nhau dấu phẩy; không phân biệt hoa thường, dấu">Từ khóa trong câu hỏi<input class="form-control" data-field="keywords" value="${value((when.keywords || []).join(', '))}" placeholder="sắp hết hạn, bản đồ"></label>
      <label class="form-label">Chỉ khi người dùng có thao tác<input class="form-control" data-field="requires_actions" list="integration-skill-actions" value="${value((skill.requires_actions || []).join(', '))}" placeholder="map.filterBts"></label>
    </div>
    <label class="form-label">Hướng dẫn <small data-counter>${instructions.length}/${SKILL_INSTRUCTIONS_MAX}</small>
      <textarea class="form-control" data-field="instructions" rows="4" maxlength="${SKILL_INSTRUCTIONS_MAX}" required>${value(instructions)}</textarea></label>`;
  const area = node.querySelector('[data-field="instructions"]');
  area.addEventListener('input', () => { node.querySelector('[data-counter]').textContent = `${area.value.length}/${SKILL_INSTRUCTIONS_MAX}`; });
  return node;
}

function openIntegrationSkills(clientId) {
  const client = (window.integrationClientsData || []).find(item => item.client_id === clientId);
  if (!client) return;
  document.getElementById('integration-skills-client').value = clientId;
  document.getElementById('integration-skills-title').textContent = `Skill của trợ lý — ${clientId}`;
  document.getElementById('integration-skill-actions').innerHTML = (client.kh_action_manifest?.actions || [])
    .map(action => `<option value="${escapeIntegrationHtml(action.id)}">${escapeIntegrationHtml(action.title || '')}</option>`).join('');
  const list = document.getElementById('integration-skills-list');
  list.replaceChildren(...(client.kh_skills || []).map(integrationSkillCard));
  if (!list.children.length) list.innerHTML = '<div class="embed-config-empty integration-skills-empty">Chưa có skill. Bấm "Thêm skill".</div>';
  openModal('integration-skills-modal');
}

function addIntegrationSkill() {
  const list = document.getElementById('integration-skills-list');
  list.querySelector('.integration-skills-empty')?.remove();
  const card = integrationSkillCard({ applies_to: ['answer'], when: { always: true } });
  list.appendChild(card);
  card.querySelector('[data-field="id"]').focus();
}

// Import skills from a JSON file: a list of skills or { "kh_skills": [...] } (for example the default skills a
// host system exports). A skill whose id is already in the editor replaces that card; others are added. Nothing
// is saved until "Lưu skill".
function importIntegrationSkills(input) {
  const file = input.files?.[0];
  if (!file) return;
  if (file.size > 300 * 1024) { showToast?.('Tệp quá lớn.', 'error'); input.value = ''; return; }
  file.text().then(text => {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('Tệp không phải JSON hợp lệ.'); }
    const skills = Array.isArray(data) ? data : data?.kh_skills;
    if (!Array.isArray(skills) || !skills.length || skills.some(skill => !skill || typeof skill !== 'object' || typeof skill.id !== 'string')) {
      throw new Error('Tệp cần là danh sách skill hoặc { "kh_skills": [...] }, mỗi skill có "id".');
    }
    const list = document.getElementById('integration-skills-list');
    list.querySelector('.integration-skills-empty')?.remove();
    let replaced = 0;
    for (const skill of skills) {
      const card = integrationSkillCard(skill);
      const current = [...list.querySelectorAll('.integration-skill-card')].find(item => item.querySelector('[data-field="id"]').value.trim() === skill.id.trim());
      if (current) { current.replaceWith(card); replaced += 1; } else list.appendChild(card);
    }
    showToast?.(`Đã nạp ${skills.length} skill (${replaced} thay skill cùng mã). Bấm "Lưu skill" để lưu.`, 'success');
  }).catch(error => showToast?.(error.message, 'error')).finally(() => { input.value = ''; });
}

async function saveIntegrationSkills(event) {
  event.preventDefault();
  const clientId = document.getElementById('integration-skills-client').value;
  const client = (window.integrationClientsData || []).find(item => item.client_id === clientId);
  if (!client) return;
  const idle = window.busyButton?.(event.submitter, 'Đang lưu…');
  try {
    const skills = [...document.querySelectorAll('#integration-skills-list .integration-skill-card')].map(card => {
      const field = name => card.querySelector(`[data-field="${name}"]`);
      const appliesTo = ['answer', 'actions'].filter(name => field(name).checked);
      if (!appliesTo.length) throw new Error(`Skill "${field('name').value || field('id').value}": chọn ít nhất "Câu trả lời" hoặc "Chọn nút".`);
      const when = { ...(field('always').checked ? { always: true } : {}) };
      const paths = splitSkillList(field('paths').value), keywords = splitSkillList(field('keywords').value), requires = splitSkillList(field('requires_actions').value);
      if (paths.length) when.paths = paths;
      if (keywords.length) when.keywords = keywords;
      if (!Object.keys(when).length) throw new Error(`Skill "${field('name').value || field('id').value}": chọn "Luôn dùng", hoặc nhập Trang hay Từ khóa.`);
      if (paths.some(path => !path.startsWith('/'))) throw new Error(`Skill "${field('name').value || field('id').value}": đường dẫn trang phải bắt đầu bằng "/".`);
      return { id: field('id').value.trim(), name: field('name').value.trim(), applies_to: appliesTo, when,
        ...(requires.length ? { requires_actions: requires } : {}), instructions: field('instructions').value.trim(), enabled: field('enabled').checked };
    });
    await integrationRequest(`/api/integrations/clients/${encodeURIComponent(clientId)}/skills`, { method: 'PUT', body: JSON.stringify({ kh_skills: skills }) });
    closeModal('integration-skills-modal');
    showToast?.('Đã lưu skill.', 'success');
    await fetchIntegrationClients();
  } catch (error) {
    showToast?.(error.message, 'error');
  } finally { idle?.(); }
}

Object.assign(window, { fetchIntegrationClients, openIntegrationClientModal, fillIntegrationTemplate, loadIntegrationFile, saveIntegrationClient,
  toggleIntegrationClient, deleteIntegrationClient, downloadIntegrationClient, openIntegrationEvents, openIntegrationSkills, addIntegrationSkill, importIntegrationSkills, saveIntegrationSkills });
