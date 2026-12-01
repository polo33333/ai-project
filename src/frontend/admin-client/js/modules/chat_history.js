/**
 * Chat History & AI Audit Logs Module
 */

window.chatHistoryData = [];
// What the table shows: the filters it was loaded with, how many runs matched before the limit,
// and the newest run at load time (the export skips runs logged after it, so the file matches the table).
window.chatHistoryView = { params: '', matched: 0, anchor: '', seq: 0, error: '' };

// The filters the table and the export share (the export adds only the file format).
function chatHistoryFilterParams(form) {
  const params = new URLSearchParams();
  if (!form) return params;
  const data = new FormData(form);
  params.set('channel', data.get('channel') || 'all');
  for (const key of ['limit', 'from', 'to']) if (data.get(key)) params.set(key, data.get(key));
  if (data.get('issues')) params.set('issues', '1');
  const query = String(data.get('q') || '').trim();
  if (query) params.set('q', query);
  return params;
}

async function fetchChatHistory() {
  const view = window.chatHistoryView;
  const form = document.getElementById('chat-export-form');
  const params = chatHistoryFilterParams(form);
  if (params.has('from') && params.has('to') && params.get('from') > params.get('to')) {
    view.error = '"Từ ngày" phải trước hoặc bằng "Đến ngày".';
    updateChatExportSummary();
    return;
  }
  const seq = ++view.seq;
  document.querySelector('.chat-history-table-wrap')?.setAttribute('aria-busy', 'true');
  try {
    const res = await fetch('/api/chat-history?list=1&' + params, { cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (seq !== view.seq) return;
    if (!res.ok) throw new Error(body?.message || `HTTP ${res.status}`);
    window.chatHistoryData = Array.isArray(body) ? body : [];
    Object.assign(view, {
      params: params.toString(),
      matched: Number(res.headers.get('X-Matched-Count')) || window.chatHistoryData.length,
      anchor: decodeURIComponent(res.headers.get('X-Chat-Anchor') || ''),
      error: ''
    });
    renderChatHistoryTable();
  } catch (err) {
    if (seq !== view.seq) return;
    console.error("Lỗi nạp Lịch sử Chat:", err);
    view.error = 'Không tải được lịch sử chat: ' + err.message;
  } finally {
    if (seq === view.seq) {
      document.querySelector('.chat-history-table-wrap')?.removeAttribute('aria-busy');
      updateChatExportSummary();
    }
  }
}

// Status line and export button: "Xuất 37 lượt" names exactly the rows in the table.
function updateChatExportSummary(message = '', isError = false) {
  const form = document.getElementById('chat-export-form');
  if (!form) return;
  const view = window.chatHistoryView;
  const shown = (window.chatHistoryData || []).length;
  const count = value => Number(value).toLocaleString('vi-VN');
  const status = form.querySelector('.chat-export-status');
  const label = form.querySelector('.chat-export-count');
  const button = form.querySelector('button[type="submit"]');
  const error = isError ? message : view.error;
  status.classList.toggle('is-error', Boolean(error));
  status.textContent = error || message || (view.matched > shown
    ? `Đang hiện ${count(shown)} lượt mới nhất trong ${count(view.matched)} lượt khớp bộ lọc.`
    : `${count(shown)} lượt khớp bộ lọc.`);
  if (label) label.textContent = shown ? `Xuất ${count(shown)} lượt` : 'Không có lượt để xuất';
  if (button && !button.classList.contains('is-busy')) button.disabled = !shown || Boolean(view.error);
}

function resetChatHistoryPage() {
  if (window.paginationState?.chat_history) window.paginationState.chat_history.currentPage = 1;
}

// Any filter change reloads the table at once; the format choice only affects the file, and the
// search box has its own short delay while typing.
function onChatHistoryFilterChange(event) {
  const name = event?.target?.name;
  if (name === 'format' || name === 'q') return;
  resetChatHistoryPage();
  fetchChatHistory();
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatJson(value) {
  if (!value) return '';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch (_) {
      return value;
    }
  }
  return JSON.stringify(value, null, 2);
}

function highlightAuditJson(json) {
  const normalized = String(json)
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return escapeHtml(normalized).replace(/(&quot;(?:\\u[\da-fA-F]{4}|\\[^u]|[^\\&])*&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, (match, quoted, colon, literal, number) => {
    if (quoted) return `<span class="json-token ${colon ? 'json-key' : 'json-string'}">${quoted}</span>${colon || ''}`;
    if (literal) return `<span class="json-token json-literal">${literal}</span>`;
    return `<span class="json-token json-number">${number}</span>`;
  });
}

function getAuditPayload(item) {
  const requestPayload = item.requestPayload || item.aiRequestData || item.payload;
  const query = item.sqlQuery || item.sql || item.generatedSql || null;
  const auditJson = {
    question: item.prompt || item.question || null,
    sqlQuery: query,
    requestPayload: requestPayload || null,
    replyText: item.replyText || item.reply || null,
    errorReason: item.errorReason || null
  };
  return {
    icon: requestPayload ? 'fa-code' : 'fa-database',
    text: formatJson(auditJson)
  };
}

function getChatSource(item) {
  const payload = item.requestPayload || item.aiRequestData || item.payload || {};
  const endpoint = String(payload.endpoint || '');
  if (endpoint === '/api/embed/chat' || payload.embedId) {
    return { label: 'Embed Chat', icon: 'fa-window-restore', tone: 'embed', detail: payload.origin || payload.embedId || '' };
  }
  if (endpoint.startsWith('/api/intelligent-core/chat') || endpoint === '/api/chat/attachments') {
    return { label: 'Page Chat', icon: 'fa-comments', tone: 'page', detail: '' };
  }
  if (endpoint === '/api/v1/chat/completions') {
    return { label: 'OpenAI API', icon: 'fa-code', tone: 'api', detail: endpoint };
  }
  if (endpoint) return { label: 'API', icon: 'fa-plug', tone: 'api', detail: endpoint };
  return { label: 'Không xác định', icon: 'fa-circle-question', tone: 'unknown', detail: '' };
}

// Who asked: the signed-in account, the visitor the website vouched for, or an anonymous widget visitor.
function getChatUser(item) {
  const payload = item.requestPayload || item.aiRequestData || item.payload || {};
  if (payload.account?.id) return { name: payload.account.name || payload.account.id, detail: payload.account.username ? '@' + payload.account.username : 'Tài khoản', tone: 'account', icon: 'fa-user' };
  if (payload.visitorIdentity?.verified) return { name: payload.visitorIdentity.name || payload.visitorIdentity.subject, detail: payload.visitorIdentity.subject || 'Đã xác thực', tone: 'visitor', icon: 'fa-user-check' };
  if (payload.endpoint === '/api/embed/chat' || payload.embedId) return { name: 'Khách' + (payload.sessionId ? ' #' + String(payload.sessionId).slice(-8) : ''), detail: 'Chưa xác thực', tone: 'guest', icon: 'fa-user-secret' };
  return { name: '—', detail: 'Chưa ghi nhận', tone: 'unknown', icon: 'fa-circle-question' };
}

function renderChatHistoryStats(history) {
  const totalEl = document.getElementById('chat-stat-total');
  const successEl = document.getElementById('chat-stat-success');
  const errorEl = document.getElementById('chat-stat-error');
  const latencyEl = document.getElementById('chat-stat-latency');
  if (!totalEl && !successEl && !errorEl && !latencyEl) return;

  const total = history.length;
  const errors = history.filter(item => String(item.status || 'SUCCESS').toUpperCase() === 'ERROR').length;
  const success = total - errors;
  const latencyItems = history
    .map(item => Number(item.latencyMs ?? String(item.latency || '').replace(/[^\d.]/g, '')))
    .filter(value => Number.isFinite(value) && value >= 0);
  const avgLatency = latencyItems.length
    ? Math.round(latencyItems.reduce((sum, value) => sum + value, 0) / latencyItems.length)
    : 0;

  if (totalEl) totalEl.textContent = total;
  if (successEl) successEl.textContent = success;
  if (errorEl) errorEl.textContent = errors;
  if (latencyEl) latencyEl.textContent = avgLatency;
}


// Search runs on the server with the other filters, so the export finds the same rows.
let chatHistorySearchTimer = null;
function searchChatHistory(now = false) {
  clearTimeout(chatHistorySearchTimer);
  chatHistorySearchTimer = setTimeout(() => {
    resetChatHistoryPage();
    fetchChatHistory();
  }, now ? 0 : 300);
}

// True when the form narrows the history beyond its defaults (any channel, any time, no search).
function chatHistoryFiltered() {
  const params = new URLSearchParams(window.chatHistoryView.params);
  return params.get('channel') !== 'all' || ['from', 'to', 'issues', 'q'].some(key => params.has(key));
}

function renderChatHistoryTable() {
  const tbody = document.getElementById('page-chat-history-tbody') || document.getElementById('chat-history-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  // The server already applied every filter; the table shows its rows as they are.
  const history = window.chatHistoryData || [];
  renderChatHistoryStats(history);

  if (history.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="9" class="chat-history-empty">
          <i class="fa-solid fa-clock-rotate-left"></i>
          <strong>${chatHistoryFiltered() ? 'Không có lượt chat nào khớp bộ lọc.' : 'Chưa có lịch sử trò chuyện nào.'}</strong>
        </td>
      </tr>
    `;
    if (typeof renderPaginationControls === 'function') {
      renderPaginationControls('chat-pagination', 'chat_history', 0, renderChatHistoryTable);
    }
    return;
  }

  const state = (window.paginationState && window.paginationState.chat_history) || { currentPage: 1, itemsPerPage: 10 };
  state.currentPage = Math.min(Math.max(1, state.currentPage), Math.max(1, Math.ceil(history.length / state.itemsPerPage)));
  const startIndex = (state.currentPage - 1) * state.itemsPerPage;
  const paginated = history.slice(startIndex, startIndex + state.itemsPerPage);

  paginated.forEach(item => {
    const status = String(item.status || 'SUCCESS').toUpperCase();
    const isError = status === 'ERROR';
    const latency = item.latencyMs != null ? `${item.latencyMs}ms` : (item.latency || '0ms');
    const source = getChatSource(item);
    const user = getChatUser(item);
    const model = item.modelName || item.model || 'Chưa rõ model';

    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="chat-time">${escapeHtml(item.timestamp || '-')}</td>
      <td>
        <div class="chat-user ${user.tone}" title="${escapeHtml(user.name + ' · ' + user.detail)}">
          <i class="fa-solid ${user.icon}" aria-hidden="true"></i>
          <span><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(user.detail)}</small></span>
        </div>
      </td>
      <td>
        <div class="chat-prompt">${escapeHtml(item.prompt || item.question || '-')}</div>
        ${item.errorReason ? `<div class="chat-error-text">${escapeHtml(item.errorReason)}</div>` : ''}
      </td>
      <td>
        <span class="metric-tag purple chat-model-tag" title="${escapeHtml(model)}">
          <i class="fa-solid fa-wand-magic-sparkles"></i>
          ${escapeHtml(model)}
        </span>
      </td>
      <td>
        <span class="chat-source-tag ${source.tone}" title="${escapeHtml(source.detail || source.label)}">
          <i class="fa-solid ${source.icon}"></i>
          <span>${escapeHtml(source.label)}</span>
        </span>
        ${source.detail && source.tone === 'embed' ? `<code class="chat-source-detail">${escapeHtml(source.detail)}</code>` : ''}
      </td>
      <td><span class="chat-latency">${escapeHtml(latency)}</span></td>
      <td>
        <span class="metric-tag ${isError ? 'red' : 'green'} chat-status-tag">
          <i class="fa-solid ${isError ? 'fa-circle-xmark' : 'fa-shield-halved'}"></i>
          ${isError ? 'Lỗi' : 'Thành công'}
        </span>
      </td>
      <td>
        ${item.feedback === 'like'
          ? '<span class="metric-tag green"><i class="fa-solid fa-thumbs-up"></i> Thích</span>'
          : item.feedback === 'dislike'
            ? '<span class="metric-tag red"><i class="fa-solid fa-thumbs-down"></i> Không thích</span>'
            : '<span style="color:#94a3b8;font-size:11px;">Chưa đánh giá</span>'}
      </td>
      <td>
        <details class="chat-audit-details" data-audit-id="${escapeHtml(item.id)}" ontoggle="loadChatAuditDetails(this)">
          <summary>Xem JSON</summary>
          <div class="chat-payload-card json-audit-card" data-audit-json></div>
        </details>
      </td>
    `;
    tbody.appendChild(tr);
  });

  if (typeof renderPaginationControls === 'function') {
    renderPaginationControls('chat-pagination', 'chat_history', history.length, renderChatHistoryTable);
  }
}

async function loadChatAuditDetails(panel) {
  if (!panel.open || panel.dataset.loading === 'true' || panel.dataset.loaded === 'true') return;
  const host=panel.querySelector('[data-audit-json]');
  const id=panel.dataset.auditId;
  panel.dataset.loading='true';host.setAttribute('aria-busy','true');host.textContent='Đang tải chi tiết…';
  try {
    const response=await fetch('/api/chat-history?id='+encodeURIComponent(id),{cache:'no-store'});
    const item=await response.json();
    if(!response.ok)throw new Error(item.message||'Không tải được chi tiết.');
    const json = getAuditPayload(item).text;
    host.innerHTML='<div class="chat-audit-actions"><span class="chat-audit-format">{ } <span>JSON</span></span><span class="chat-audit-copy-status" role="status" aria-live="polite"></span><button type="button" title="Sao chép toàn bộ JSON" aria-label="Copy JSON"><i class="fa-regular fa-copy" aria-hidden="true"></i><span>Sao chép</span></button></div><pre><code>'+highlightAuditJson(json)+'</code></pre>';
    host.querySelector('button').addEventListener('click', event => copyAuditJson(event.currentTarget, json));
    panel.dataset.loaded='true';
  }catch(error){host.textContent=error.message+' Đóng và mở lại để thử lại.';}
  finally{delete panel.dataset.loading;host.removeAttribute('aria-busy');}
}

async function copyAuditJson(button, json) {
  const status = button.parentElement.querySelector('[role="status"]');
  const previousFocus = document.activeElement;
  button.disabled = true;
  try {
    let copied = false;
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      try { await navigator.clipboard.writeText(json); copied = true; } catch (_) { /* Try the LAN-compatible fallback. */ }
    }
    if (!copied) {
      const textarea = document.createElement('textarea');
      textarea.value = json;
      textarea.readOnly = true;
      textarea.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(textarea);
      try {
        textarea.focus();
        textarea.select();
        if (!document.execCommand('copy')) throw new Error('Copy failed');
      } finally { textarea.remove(); }
    }
    status.textContent = 'Đã sao chép JSON';
    button.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i><span>Đã chép</span>';
    button.classList.add('is-copied');
    setTimeout(() => {
      button.innerHTML = '<i class="fa-regular fa-copy" aria-hidden="true"></i><span>Sao chép</span>';
      button.classList.remove('is-copied');
      status.textContent = '';
    }, 2000);
  } catch (_) {
    status.textContent = 'Không thể sao chép. Hãy chọn nội dung JSON và nhấn Ctrl+C.';
  } finally {
    button.disabled = false;
    previousFocus?.focus({ preventScroll: true });
  }
}

// Exports exactly the rows in the table: the same filters, plus the newest run the table was loaded with.
async function exportChatHistory(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const view = window.chatHistoryView;
  const idle = window.busyButton?.(button, 'Đang xuất…');
  if (idle === null) return;
  try {
    // A search typed a moment ago may not have reloaded the table yet: reload first, so the file matches what is shown.
    clearTimeout(chatHistorySearchTimer);
    if (chatHistoryFilterParams(form).toString() !== view.params) await fetchChatHistory();
    if (view.error) throw new Error(view.error);
    const shown = (window.chatHistoryData || []).length;
    if (!shown) throw new Error('Không có lượt nào khớp bộ lọc để xuất.');
    const params = new URLSearchParams(view.params);
    if (view.anchor) params.set('anchor', view.anchor);
    params.set('format', new FormData(form).get('format') || 'json');
    updateChatExportSummary('Đang chuẩn bị tệp…');
    const response = await fetch('/api/chat-history/export?' + params, { cache: 'no-store' });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message || 'Không xuất được lịch sử chat.');
    const name = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1] || `chat-export.${params.get('format')}`;
    const exported = Number(response.headers.get('X-Export-Count') ?? shown);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const count = value => value.toLocaleString('vi-VN');
    updateChatExportSummary(exported === shown
      ? `Đã xuất ${count(exported)} lượt vào ${name}.`
      : `Đã xuất ${count(exported)} lượt vào ${name} (bảng có ${count(shown)}; có lượt vừa bị xóa).`);
  } catch (error) {
    updateChatExportSummary(error.message, true);
  } finally {
    idle?.();
    if (button) button.disabled = !(window.chatHistoryData || []).length || Boolean(view.error);
  }
}

function chatExportDay(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() - offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// Presets fill the date inputs; "Hôm nay" is one day, "7 ngày" includes today and the six days before.
function setChatExportRange(button) {
  const form = button.form;
  if (button.dataset.days === 'custom') {
    syncChatExportDates(form, button);
    form.elements.from.focus();
    return;
  }
  const days = Number(button.dataset.days);
  form.elements.from.value = days ? chatExportDay(days - 1) : '';
  form.elements.to.value = days ? chatExportDay() : '';
  syncChatExportDates(form, button);
  resetChatHistoryPage();
  fetchChatHistory();
}

function syncChatExportDates(form, activePreset = null) {
  const { from, to } = form.elements;
  from.max = to.value || chatExportDay();
  to.min = from.value;
  to.max = chatExportDay();
  const customButton = form.querySelector('[data-days="custom"]');
  const custom = !activePreset || activePreset === customButton;
  form.querySelector('.chat-export-dates').hidden = !custom;
  customButton.setAttribute('aria-expanded', String(custom));
  form.querySelectorAll('.chat-export-presets button').forEach(button => {
    const active = activePreset ? button === activePreset : button === customButton;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
}

window.exportChatHistory = exportChatHistory;
window.searchChatHistory = searchChatHistory;
window.onChatHistoryFilterChange = onChatHistoryFilterChange;
window.setChatExportRange = setChatExportRange;
window.syncChatExportDates = syncChatExportDates;
window.loadChatAuditDetails = loadChatAuditDetails;
window.fetchChatHistory = fetchChatHistory;
window.renderChatHistoryTable = renderChatHistoryTable;
