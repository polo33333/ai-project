(function () {
  'use strict';
  if (window.KnowledgeHubEmbedLoaded && document.getElementById('knowledgehub-embed-host')) return;
  window.KnowledgeHubEmbedLoaded = true;

  const script = document.currentScript;
  // Integration mode (loaded by the SDK /sdk/v1/knowledgehub.js): the host system signs a user assertion,
  // the widget exchanges it for an OAuth 2.0 access token and calls /api/v1/integrations/* with it.
  const integration = script?.dataset.integration === '1' && window.KnowledgeHubIntegration
    && typeof window.KnowledgeHubIntegration.getAssertion === 'function' ? window.KnowledgeHubIntegration : null;
  const embedId = integration ? String(integration.clientId || '') : (script?.dataset.embedId || '');
  const INTEGRATION_ERROR = 'Đã có lỗi xảy ra, vui lòng thử lại.';
  const UNREACHABLE_ERROR = 'Không kết nối được máy chủ trợ lý. Vui lòng thử lại sau ít phút.';
  // The assistant server is down or a gateway in front of it answers instead: the fetch fails,
  // a helper script does not load, or the reply is 502/503/504.
  const unreachableError = message => Object.assign(new Error(message), { unreachable: true });
  const httpError = (message, status) => Object.assign(new Error(message), { status, unreachable: status >= 502 && status <= 504 });
  const isUnreachable = error => error?.unreachable === true || (error instanceof TypeError && /fetch|network|load failed/i.test(error.message));
  const apiBase = (script?.dataset.apiBase || new URL(script.src).origin).replace(/\/$/, '');
  let attachmentsApiPromise;
  const attachmentsApi=()=>{
    if(window.ChatAttachments)return Promise.resolve(window.ChatAttachments);
    if(!attachmentsApiPromise)attachmentsApiPromise=new Promise((resolve,reject)=>{
      const helper=document.createElement('script');helper.src=apiBase+'/embed/chat-attachments.js?v=20261106-sheet-tools';
      helper.onload=()=>resolve(window.ChatAttachments);helper.onerror=()=>{attachmentsApiPromise=null;reject(unreachableError('Không tải được chức năng đính kèm.'));};document.head.appendChild(helper);
    });
    return attachmentsApiPromise;
  };
  const title = script?.dataset.title || 'Trợ lý AI';
  const greeting = script?.dataset.greeting || 'Xin chào! Tôi có thể giúp gì cho bạn?';
  const primary = script?.dataset.color || '#3557e0';
  const position = script?.dataset.position === 'left' ? 'left' : 'right';
  const isPreview = script?.dataset.preview === 'true';
  const requestedTheme = ['light', 'dark'].includes(script?.dataset.theme) ? script.dataset.theme : 'auto';
  let streamApiPromise;
  function streamApi(){
    if(window.ChatStream)return Promise.resolve(window.ChatStream);
    if(!streamApiPromise)streamApiPromise=new Promise((resolve,reject)=>{const helper=document.createElement('script');helper.src=apiBase+'/embed/chat-stream.js?v=20261229-steady-status';helper.onload=()=>resolve(window.ChatStream);helper.onerror=()=>{streamApiPromise=null;reject(unreachableError('Không tải được trình đọc phản hồi.'));};document.head.appendChild(helper);});
    return streamApiPromise;
  }
  // ---- Integration transport (RFC 7523 assertion → RFC 6749 token → RFC 6750 Bearer) ----
  let integrationToken = null, integrationTokenExpiry = 0, integrationTokenEndpoint = null, integrationSubject = null;
  const hex = bytes => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), value => value.toString(16).padStart(2, '0')).join('');
  async function discoverTokenEndpoint() {
    if (!integrationTokenEndpoint) integrationTokenEndpoint = fetch(apiBase + '/.well-known/oauth-authorization-server/integrations')
      .then(response => response.ok ? response.json() : Promise.reject(httpError('Không đọc được cấu hình máy chủ trợ lý.', response.status)))
      .then(metadata => metadata.token_endpoint)
      .catch(error => { integrationTokenEndpoint = null; throw error; });
    return integrationTokenEndpoint;
  }
  async function integrationAccessToken(force = false) {
    if (!force && integrationToken && Date.now() < integrationTokenExpiry - 60000) return integrationToken;
    const assertion = await integration.getAssertion();
    if (!assertion) throw new Error('Không lấy được phiên đăng nhập để dùng trợ lý.');
    const form = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion });
    if (integration.scope) form.set('scope', integration.scope);
    const response = await fetch(await discoverTokenEndpoint(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) throw httpError(data.error_description || 'Không cấp được phiên trợ lý.', response.status);
    // The subject only detects an account change for the local UI; the server verifies the token.
    let subject = null;
    try { subject = JSON.parse(atob(data.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub; } catch (_) {}
    if (integrationSubject !== null && subject !== integrationSubject) resetConversation();
    integrationSubject = subject;
    integrationToken = data.access_token;
    integrationTokenExpiry = Date.now() + Number(data.expires_in || 0) * 1000;
    return integrationToken;
  }
  async function integrationFetch(path, body, { signal, keepalive = false, contentType = 'application/json' } = {}, retried = false) {
    const token = await integrationAccessToken();
    const response = await fetch(`${apiBase}/api/v1/integrations/${path}`, { method: 'POST', signal, keepalive,
      headers: { 'Content-Type': contentType, Authorization: 'Bearer ' + token, traceparent: `00-${hex(16)}-${hex(8)}-01` }, body: JSON.stringify(body) });
    if (response.status === 401 && !retried) { integrationToken = null; return integrationFetch(path, body, { signal, keepalive, contentType }, true); }
    return response;
  }
  // The host page the user is on ({ page: { title, path }, actions: [...] }), asked at each question.
  function integrationContext() {
    if (typeof integration?.getContext !== 'function') return undefined;
    const value = integration.getContext();
    return value && typeof value === 'object' ? value : undefined;
  }
  // Buttons proposed by the AI run only when the user presses them; the host checks permissions itself.
  // Exception: on a fresh answer, the first action the host's autoAction() accepts (for example a
  // filter on the page already open) runs once by itself. Restored answers never run again.
  // Next questions an answer offers (for example "Liệt kê giấy phép đài tàu ngày 03/12/2026"): pressing one asks it.
  function renderSuggestions(node, suggestions) {
    const list = (Array.isArray(suggestions) ? suggestions : []).filter(item => item && item.prompt).slice(0, 4);
    if (!list.length) return;
    const bar = document.createElement('div');
    bar.className = 'kh-host-actions kh-suggestions';
    const askIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg>';
    for (const item of list) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'kh-host-action kh-suggestion';
      button.title = String(item.prompt);
      button.innerHTML = `<span class="kh-host-action-label"></span><span class="kh-host-action-icon">${askIcon}</span>`;
      button.firstChild.textContent = String(item.label || item.prompt);
      button.onclick = () => submitEmbedQuestion(String(item.prompt));
      bar.appendChild(button);
    }
    node.appendChild(bar);
  }
  function renderHostActions(node, actions, auditId, { autoRun = false } = {}) {
    if (!integration || typeof integration.onAction !== 'function' || !Array.isArray(actions) || !actions.length) return;
    const bar = document.createElement('div');
    bar.className = 'kh-host-actions';
    let autoButton = null;
    const openIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M9 7h8v8"/></svg>';
    const doneIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
    for (const action of actions) {
      const label = String(action.label || action.id);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'kh-host-action';
      button.title = label;
      button.innerHTML = `<span class="kh-host-action-label"></span><span class="kh-host-action-icon">${openIcon}</span>`;
      button.firstChild.textContent = label;
      if (autoRun && !autoButton && typeof integration.autoAction === 'function'
        && integration.autoAction({ id: action.id, params: action.params })) autoButton = button;
      button.onclick = async () => {
        button.disabled = true;
        let status = 'failed';
        try {
          const result = await integration.onAction({ id: action.id, params: action.params, auditId });
          status = ['ok', 'forbidden', 'invalid', 'failed', 'cancelled'].includes(result?.status) ? result.status : 'ok';
          // Still on this page (the host applied it in place): mark it done; pressing again re-applies.
          if (status === 'ok' && button.isConnected) {
            button.classList.add('is-applied');
            button.lastChild.innerHTML = doneIcon;
            button.title = `${label} — đã áp dụng, bấm để áp dụng lại`;
          }
          if (status === 'forbidden') append('Bạn không có quyền mở mục này.', 'ai', 'kh-embed-error');
          else if (status === 'invalid' || status === 'failed') append(INTEGRATION_ERROR, 'ai', 'kh-embed-error');
        } catch (_) {
          append(INTEGRATION_ERROR, 'ai', 'kh-embed-error');
        } finally {
          button.disabled = false;
          // CloudEvents 1.0; keepalive lets it finish when the host navigates away.
          integrationFetch('events', { specversion: '1.0', id: hex(16), source: location.origin, type: 'kh.action.executed', subject: auditId,
            datacontenttype: 'application/json', data: { action: action.id, params: action.params, status } }, { keepalive: true, contentType: 'application/cloudevents+json' }).catch(() => {});
        }
      };
      bar.appendChild(button);
    }
    node.appendChild(bar);
    // After the caller has stored the turn, so a page change by the host keeps the conversation.
    if (autoButton) setTimeout(() => { if (autoButton.isConnected) autoButton.click(); }, 0);
  }
  let lastIdentityKey;
  async function identityToken() {
    const provider = window.KnowledgeHubIdentity?.getToken;
    const token = typeof provider === 'function' ? await provider(embedId) : undefined;
    // This key only detects account changes for local UI reset. The server verifies the token.
    let key = 'guest';
    if (token) {
      try { const claims=JSON.parse(atob(token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))); key=JSON.stringify([claims.iss,claims.sub]); }
      catch (_) { key='invalid'; }
    }
    let previous=lastIdentityKey;
    if (previous === undefined) try { previous=sessionStorage.getItem(workflowStorageKey+':identity'); } catch (_) {}
    if ((previous !== null && previous !== undefined && previous !== key) || (!previous && token && workflowToken)) {
      resetConversation();
    }
    try { sessionStorage.setItem(workflowStorageKey+':identity',key); } catch (_) {}
    lastIdentityKey=key;
    return token;
  }
  const history = [];
  let sessionId = createSessionId();
  let workflowToken = '', workflowRuns = [];
  const workflowPanels = new Map();
  const workflowExecutions = new Map();
  const workflowPollTimers = new WeakMap();
  const workflowStorageKey = `knowledgehub-workflows:${apiBase}:${embedId}:${location.pathname}${location.search}`;
  const restoreSession = performance.getEntriesByType('navigation')[0]?.type === 'reload' && !window.KnowledgeHubEmbedInitialized;
  window.KnowledgeHubEmbedInitialized = true;
  // After a reload only the runs come back on screen: without one the chat starts empty, and so does what it remembers.
  try { const saved=restoreSession ? JSON.parse(sessionStorage.getItem(workflowStorageKey)||'null') : null; if(saved?.runs?.length) {sessionId=saved.sessionId;workflowToken=saved.token;workflowRuns=saved.runs||[];} } catch (_) {}
  async function sendPresence() {
    if (integration || document.visibilityState === 'hidden') return;
    try {
      const token = await identityToken();
      const response = await fetch(apiBase + '/api/embed/chat', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({embedId,sessionId,preview:isPreview,presence:true,identityToken:token})});
      const data = response.ok ? await response.json().catch(() => null) : null;
      if (data?.mode) applyEmbedMode(data.mode);
    } catch (_) { /* Next heartbeat retries without interrupting chat. */ }
  }
  let presenceTimer;
  const onPresenceVisibility = () => { if (document.visibilityState === 'visible') sendPresence(); };
  const saveWorkflow = () => { try { sessionStorage.setItem(workflowStorageKey,JSON.stringify({sessionId,token:workflowToken,runs:workflowRuns})); } catch (_) {} };
  saveWorkflow();
  let activeRequest = null;
  let conversationVersion = 0;

  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  function renderAnswerStatus(envelope) {
    if (envelope?.schemaVersion !== '1') return '';
    const labels = { answered: 'Đã trả lời', partial: 'Kết quả một phần', clarify: 'Cần làm rõ', no_evidence: 'Chưa có bằng chứng phù hợp', denied: 'Không đủ quyền truy cập', pending: 'Đang chờ xử lý', cancelled: 'Đã dừng', error: 'Chưa thể hoàn tất' };
    const label = labels[envelope.disposition] || labels.error;
    const limitations = Array.isArray(envelope.limitations) ? envelope.limitations.filter(value => typeof value === 'string') : [];
    return `<div role="status" style="font-size:12px;line-height:1.5;opacity:.85;margin-bottom:10px"><strong>${escapeHtml(label)}</strong>${limitations.length ? `<ul>${limitations.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul>` : ''}</div>`;
  }
  const isBooleanDisplayColumn = (columnName = '') => {
    const normalized = String(columnName).trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    return /^(?:is|has|can|should|allow|enable|active|inactive|deleted|locked|verified|approved|visible)/.test(normalized)
      || /^(?:co|da|duoc|kichhoat|hieuluc)/.test(normalized);
  };
function formatMoneyDisplayValue(value, label = '', unit = '') {
  const text = String(label) + ' ' + String(unit || '');
  const normalized = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').replace(/\bhop dong\b/gi, '');
  // "hợp đồng" means contract, not the currency; identifier columns are never money.
  if (/\bid\b|^\s*ma\b/i.test(normalized) || /[a-z]ID\b/.test(text)) return value;
  const currency = /\b(?:VND|VNd|dong)\b|₫/i.test(normalized) ? 'VND'
    : /\b(USD|EUR|GBP|JPY)\b/i.exec(text)?.[1]?.toUpperCase();
  const monetary = currency || /amount|money|price|balance|\b(?:tien|gia|cong no|doanh thu|chi phi)\b/i.test(normalized);
  if (!monetary || value === null || value === undefined || value === ''
    || !(typeof value === 'number' || typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))
    || !Number.isFinite(Number(value))) return value;
  return new Intl.NumberFormat('vi-VN', { ...(currency ? { style: 'currency', currency } : {}),
    minimumFractionDigits: 0, maximumFractionDigits: 20 }).format(value);
}

  const formatDisplayValue = (value, columnName = '') => {
    const money = formatMoneyDisplayValue(value, columnName);
    if (money !== value) return String(money);
    if (value === true || String(value).toLowerCase() === 'true') return 'Có';
    if (value === false || String(value).toLowerCase() === 'false') return 'Không';
    if (isBooleanDisplayColumn(columnName) && (value === 1 || String(value) === '1')) return 'Có';
    if (isBooleanDisplayColumn(columnName) && (value === 0 || String(value) === '0')) return 'Không';
    const text = String(value ?? '');
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/);
    if (!match) return text;
    const [, year, month, day, hour, minute, second] = match;
    const date = `${day}/${month}/${year}`;
    return hour === undefined || (hour === '00' && minute === '00' && second === '00')
      ? date : `${date} ${hour}:${minute}:${second}`;
  };
  const normalizeDownloadLinks = value => String(value ?? '').replace(
    /\[\[([^\]]+)\]\((\/api\/exports\/[^)\s]+)\)\]\([^)\s]+\)/g,
    '[$1]($2)'
  );
  const sanitizeSystemPaths = value => String(value ?? '')
    .replace(/\[[^\]]*\]\(\s*\[SYSTEM_PATH_HIDDEN\]\s*\)/gi, '')
    .replace(/file:\/{2,3}[^\s<>"'`)]+/gi, '[SYSTEM_PATH_HIDDEN]')
    .replace(/(^|[\s(`"'=])(?:[a-z]:[\\/]|\\\\[^\s\\/]+[\\/])[^\s<>"'`)]+/gim, '$1[SYSTEM_PATH_HIDDEN]')
    .replace(/(^|[\s(`"'=])\/(?:home|root|etc|var|tmp|srv|opt|Users)\/[^\s<>"'`)]+/g, '$1[SYSTEM_PATH_HIDDEN]')
    .replace(/\[[^\]]*\]\(\s*\[SYSTEM_PATH_HIDDEN\]\s*\)/gi, '')
    .replace(/\[SYSTEM_PATH_HIDDEN\]/g, '')
    .replace(/^[\s>*•-]*(?:🔽\s*)?(?:Tải (?:về|xuống)(?: tại)?|Download)\s*:?\s*(?:\(\s*\))?\s*$/gim, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const stripInlineDownloadLink = (value, downloadUrl) => {
    const text = String(value ?? '');
    const url = String(downloadUrl || '').trim();
    if (!/^\/api\/exports\/[^\s<>"']+$/i.test(url)) return text;
    const escapedUrl = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Multiple export links carry group labels and row counts in their list items; keep them.
    if ((text.match(/\]\(\s*\/api\/exports\//g) || []).length > 1) return text;
    return text
      .replace(new RegExp(`\\[[^\\]]*\\]\\(\\s*${escapedUrl}\\s*\\)`, 'gi'), '')
      .replace(new RegExp(escapedUrl, 'gi'), '')
      .replace(/^[\s>*•-]*(?:🔽\s*)?(?:Tải (?:về|xuống|file)(?: tại| kết quả)?|Download)\s*:?\s*[.,]*\s*$/gim, '')
      .replace(/:\s*\.(?=\s|$)/g, '.')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };
  // A download card for an export file. Visitors have no KnowledgeHub session, so the file
  // downloads through the widget API. label and summary arrive already escaped.
  const renderExportCard = (url, label = '', summary = '') => {
    let filename = String(url).split('/').at(-1).split(/[?#]/)[0];
    try { filename = decodeURIComponent(filename); } catch (_) {}
    const extension = filename.match(/\.([a-z0-9]+)$/i)?.[1]?.toUpperCase() || 'FILE';
    const spreadsheet = ['XLSX', 'XLS', 'CSV', 'TSV'].includes(extension);
    const kind = spreadsheet ? 'Bảng tính' : ['HTML', 'HTM'].includes(extension) ? 'Mã' : 'Tài liệu';
    const mark = spreadsheet ? '<path d="m9.5 12.5 5 5m0-5-5 5"/>' : '<path d="M9 13h6M9 17h4"/>';
    const name = escapeHtml(filename);
    return `<div class="kh-embed-file"><span class="kh-embed-file-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>${mark}</svg></span><span class="kh-embed-file-info"><span class="kh-embed-file-name" title="${name}">${label || name}</span><span class="kh-embed-file-meta">${summary ? summary + ' · ' : ''}${kind} · ${extension}</span></span><button type="button" class="kh-embed-file-download" data-kh-export="${name}" aria-label="Tải xuống ${name}">Tải xuống</button></div>`;
  };
  const renderText = value => escapeHtml(normalizeDownloadLinks(sanitizeSystemPaths(value)))
    // A list item holding only an export link, such as "- [Nam](/api/exports/x.xlsx) — 7 bản ghi", becomes one card.
    .replace(/^[ \t]*(?:[-*•][ \t]+)?\[([^\]\n]+)\]\((\/api\/exports\/[^)\s]+)\)[ \t]*(?:[—–-][ \t]*([^\n]*?))?[ \t]*$/gm,
      (_, label, rawUrl, summary) => renderExportCard(rawUrl.replace(/&amp;/g, '&'), label, summary || ''))
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, rawUrl) => {
      const decodedUrl = rawUrl.replace(/&amp;/g, '&');
      let href = '';
      if (decodedUrl.startsWith('/api/exports/')) return renderExportCard(decodedUrl, label);
      try {
        if (/^https?:\/\//i.test(decodedUrl)) href = new URL(decodedUrl).href;
      } catch (_) {}
      return href ? `<a class="kh-embed-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>` : `${label} (${rawUrl})`;
    })
    .replace(/(^|[\s:])(https?:\/\/[^\s<>()`]+)(?=$|[\s,.!?<])/gi, (_, prefix, rawUrl) => {
      const trailing = rawUrl.match(/[.,!?;:]+$/)?.[0] || '';
      const candidate = rawUrl.slice(0, rawUrl.length - trailing.length).replace(/&amp;/g, '&');
      try {
        const href = new URL(candidate).href;
        return `${prefix}<a class="kh-embed-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(candidate)}</a>${trailing}`;
      } catch (_) { return `${prefix}${rawUrl}`; }
    })
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>')
    // Cards are blocks; the line breaks around them would only add gaps.
    .replace(/(?:<br>)+(?=<div class="kh-embed-file">)/g, '')
    .replace(/(<\/button><\/div>)(?:<br>)+/g, '$1');
  const markdownCells = line => {
    const text = String(line || '').trim();
    const cells = []; let cell = '', delimiter = false;
    for (let index = text.startsWith('|') ? 1 : 0; index < text.length; index++) {
      if (text[index] === '\\' && text[index + 1] === '|') { cell += '|'; index++; delimiter = false; }
      else if (text[index] === '|') { cells.push(cell.trim()); cell = ''; delimiter = true; }
      else { cell += text[index]; delimiter = false; }
    }
    if (!delimiter) cells.push(cell.trim());
    return cells;
  };
  const renderRichText = value => {
    const lines = normalizeDownloadLinks(value).split(/\r?\n/);
    const output = [];
    let prose = [];
    const flushProse = () => {
      // Blank lines next to a block (heading, list, table) would only add gaps.
      const text = output.length ? prose.join('\n').replace(/^\n+/, '') : prose.join('\n');
      if (text) output.push(renderText(text));
      prose = [];
    };
    // A list line that is only an export link stays prose: renderText turns it into a file card.
    const exportLine = line => /\]\(\/api\/exports\//.test(line);
    const bullet = /^(\s*)[-*•]\s+/, numbered = /^(\s*)(\d{1,3})[.)]\s+/;
    for (let index = 0; index < lines.length; index += 1) {
      const heading = lines[index].match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (heading) {
        flushProse();
        output.push(`<div class="kh-embed-heading kh-embed-h${heading[1].length}" role="heading" aria-level="${Math.min(6, heading[1].length + 2)}">${renderText(heading[2])}</div>`);
        continue;
      }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[index]) && !(lines[index - 1] || '').includes('|')) { flushProse(); output.push('<hr class="kh-embed-rule">'); continue; }
      if (/^\s*>\s?/.test(lines[index])) {
        flushProse();
        const quoted = [];
        while (index < lines.length && /^\s*>\s?/.test(lines[index])) quoted.push(lines[index++].replace(/^\s*>\s?/, ''));
        index -= 1;
        output.push(`<blockquote class="kh-embed-quote">${renderText(quoted.join('\n'))}</blockquote>`);
        continue;
      }
      const marker = exportLine(lines[index]) ? null : bullet.test(lines[index]) ? bullet : numbered.test(lines[index]) ? numbered : null;
      if (marker) {
        flushProse();
        const items = [], base = lines[index].match(marker)[1].length;
        const start = marker === numbered ? Number(lines[index].match(numbered)[2]) : null;
        const belongs = line => line !== undefined && !exportLine(line) && (marker.test(line) || (marker === numbered && bullet.test(line) && line.match(bullet)[1].length > base));
        while (belongs(lines[index])) {
          const own = marker.test(lines[index]);
          const nested = !own || lines[index].match(marker)[1].length >= base + 2;
          items.push(`<li${nested ? ' class="kh-embed-subitem"' : ''}>${renderText(lines[index].replace(own ? marker : bullet, ''))}</li>`);
          index += 1;
        }
        index -= 1;
        output.push(marker === numbered ? `<ol class="kh-embed-list"${start > 1 ? ` start="${start}"` : ''}>${items.join('')}</ol>` : `<ul class="kh-embed-list">${items.join('')}</ul>`);
        continue;
      }
      const separator = lines[index + 1];
      if (lines[index].includes('|') && separator && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(separator)) {
        flushProse();
        const headers = markdownCells(lines[index]);
        const rows = [];
        index += 2;
        while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
          rows.push(markdownCells(lines[index]));
          index += 1;
        }
        index -= 1;
        const widths = headers.map((header, i) => Math.max(100, Math.min(320, Math.max(String(header).length, ...rows.map(row => String(row[i] ?? "").length)) * 7 + 24)));
        const columns = widths.map(width => `<col style="width:${width}px">`).join("");
        output.push(`<div class="kh-embed-table-wrap"><table class="kh-embed-markdown-table" style="--chat-table-width:${widths.reduce((sum, width) => sum + width, 0)}px"><colgroup>${columns}</colgroup><thead><tr>${headers.map(cell => `<th>${renderText(cell)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${headers.map((header, cellIndex) => `<td>${renderText(formatDisplayValue(row[cellIndex] ?? '', header))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      } else prose.push(lines[index]);
    }
    flushProse();
    return output.join('');
  };
  const chartColors = ['#6366f1', '#10b981', '#f59e0b', '#ef4444', '#3b82f6', '#a855f7', '#14b8a6', '#f97316'];
  const renderEmbedChart = spec => {
    if (spec?.kind === 'bar-chart' && Array.isArray(spec.points)) {
      if (!spec.points.length) return '<section class="kh-embed-chart">Không có dữ liệu sản lượng để vẽ biểu đồ.</section>';
      spec = {
        type: 'bar', title: `${spec.title || 'Biểu đồ dữ liệu'}${spec.unit ? ` (${spec.unit})` : ''}`,
        data: { labels: spec.points.map(point => point.label), datasets: [{ data: spec.points.map(point => point.value) }] }
      };
    }
    if (!spec || !spec.data || !Array.isArray(spec.data.datasets)) return '';
    const labels = Array.isArray(spec.data.labels) ? spec.data.labels : [];
    const datasets = spec.data.datasets.filter(item => Array.isArray(item.data));
    if (!datasets.length) return '';
    const titleText = spec.options?.plugins?.title?.text || spec.title || 'Biểu đồ dữ liệu';
    // Magnifier: opens the same chart in a large card over the page (openChartZoom).
    // Hover numbers (showChartTip): the point's label, its series when there are several, and its value.
    const tipAttrs = (label, raw, dataset, datasetIndex) => `data-kh-tip-label="${escapeHtml(label)}" data-kh-tip-value="${escapeHtml((Number(raw) || 0).toLocaleString('vi-VN'))}"`
      + (datasets.length > 1 ? ` data-kh-tip-series="${escapeHtml(dataset.label || `Chuỗi ${datasetIndex + 1}`)}"` : '') + ` tabindex="-1"`;
    const zoomButton = '<button type="button" class="kh-chart-zoom-btn" data-kh-chart-zoom aria-label="Phóng to biểu đồ" title="Phóng to biểu đồ"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21M10.5 7.5v6M7.5 10.5h6"/></svg></button>';
    if (['pie', 'doughnut'].includes(spec.type)) {
      const values = datasets[0].data.map(Number).map(value => Number.isFinite(value) ? Math.max(0, value) : 0);
      const total = values.reduce((sum, value) => sum + value, 0) || 1; let angle = 0;
      const stops = values.map((value, index) => { const start = angle; angle += value / total * 360; return `${chartColors[index % chartColors.length]} ${start}deg ${angle}deg`; }).join(',');
      const legend = labels.map((label, index) => `<span><i style="background:${chartColors[index % chartColors.length]}"></i>${escapeHtml(label)}: <b>${escapeHtml(values[index] ?? 0)}</b></span>`).join('');
      return `<section class="kh-embed-chart">${zoomButton}<strong>${escapeHtml(titleText)}</strong><div class="kh-pie-wrap"><div class="kh-pie ${spec.type}" style="background:conic-gradient(${stops})"></div><div class="kh-chart-legend">${legend}</div></div></section>`;
    }
    const width = 420, height = 250, left = 64, right = 14, top = 20, bottom = 52;
    const allValues = datasets.flatMap(item => item.data.map(Number)).filter(Number.isFinite); const max = Math.max(...allValues, 1); const plotW = width - left - right, plotH = height - top - bottom; const slots = Math.max(labels.length, ...datasets.map(item => item.data.length), 1);
    const grid = [0, .25, .5, .75, 1].map(ratio => { const y = top + plotH * (1 - ratio); return `<line x1="${left}" y1="${y}" x2="${width - right}" y2="${y}"/><text x="${left - 5}" y="${y + 4}" text-anchor="end">${Math.round(max * ratio).toLocaleString('vi-VN')}</text>`; }).join('');
    let marks = '';
    if (spec.type === 'bar') {
      const groupW = plotW / slots, barW = Math.max(3, Math.min(30, groupW * .72 / datasets.length));
      datasets.forEach((dataset, datasetIndex) => dataset.data.forEach((raw, index) => { const value = Number(raw) || 0; const barH = value / max * plotH; const x = left + index * groupW + groupW / 2 - datasets.length * barW / 2 + datasetIndex * barW; marks += `<rect x="${x}" y="${top + plotH - barH}" width="${Math.max(2, barW - 2)}" height="${barH}" rx="3" fill="${chartColors[(datasets.length === 1 ? index : datasetIndex) % chartColors.length]}" ${tipAttrs(labels[index] || index + 1, value, dataset, datasetIndex)}/>`; }));
    } else {
      datasets.forEach((dataset, datasetIndex) => { const color = chartColors[datasetIndex % chartColors.length]; const points = dataset.data.map((raw, index) => `${left + (slots === 1 ? plotW / 2 : index * plotW / (slots - 1))},${top + plotH - (Number(raw) || 0) / max * plotH}`).join(' '); marks += `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="3" stroke-linejoin="round"/>`; dataset.data.forEach((raw, index) => { const x = left + (slots === 1 ? plotW / 2 : index * plotW / (slots - 1)), y = top + plotH - (Number(raw) || 0) / max * plotH; marks += `<circle cx="${x}" cy="${y}" r="4" fill="${color}" stroke="transparent" stroke-width="10" ${tipAttrs(labels[index] || index + 1, raw, dataset, datasetIndex)}/>`; }); });
    }
    const xLabels = labels.map((label, index) => `<text x="${spec.type === 'bar' ? left + (index + .5) * plotW / slots : left + (slots === 1 ? plotW / 2 : index * plotW / Math.max(1, slots - 1))}" y="${height - 17}" text-anchor="middle">${escapeHtml(String(label).slice(0, 13))}</text>`).join('');
    // One series: a colour per bar. Several series: a colour per series, named in a legend.
    const seriesLegend = datasets.length > 1 ? `<div class="kh-chart-legend kh-chart-series">${datasets.map((dataset, index) => `<span><i style="background:${chartColors[index % chartColors.length]}"></i>${escapeHtml(dataset.label || `Chuỗi ${index + 1}`)}</span>`).join('')}</div>` : '';
    return `<section class="kh-embed-chart">${zoomButton}<strong>${escapeHtml(titleText)}</strong><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(titleText)}"><g class="kh-chart-grid">${grid}</g>${marks}<g class="kh-chart-labels">${xLabels}</g></svg>${seriesLegend}</section>`;
  };
  const renderEmbedCitations = (citations, validation = {}, supportingEvidence = []) => {
    const verified = Array.isArray(citations) ? citations : [];
    const fallback = Array.isArray(supportingEvidence) ? supportingEvidence : [];
    const displayed = verified.length ? verified : fallback;
    if (!displayed.length || (!verified.length && !validation?.missingCitation)) return '';
    const items = displayed.map(citation => {
      const marker = Number(citation.marker) || 0;
      const chunk = (Number(citation.chunkIndex) || 0) + 1;
      const href = citation.sourceUrl ? new URL(citation.sourceUrl, `${apiBase}/`).href : '';
      return `<article><div><b>[${marker}] ${escapeHtml(citation.title || 'Tài liệu')}</b><span>${escapeHtml(citation.locationLabel || `Đoạn ${chunk}`)}</span>${href ? `<a href="${escapeHtml(href)}" download>Tải file gốc</a>` : ''}</div><blockquote>${escapeHtml(citation.excerpt || '')}</blockquote></article>`;
    }).join('');
    const label = verified.length ? 'Đoạn nguồn theo trích dẫn' : 'Các đoạn đã cung cấp cho AI';
    const note = verified.length ? '' : '<p>Model chưa gắn marker; đây là evidence thực tế trong ngữ cảnh.</p>';
    return `<details class="kh-embed-citations"><summary>${label} (${displayed.length})</summary>${note}${items}</details>`;
  };
  const chatIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6c4.8 0 8.5 3.4 8.5 7.6s-3.7 7.6-8.5 7.6c-1.2 0-2.3-.2-3.3-.6L4.4 20l1.3-3.7c-1.4-1.4-2.2-3.1-2.2-5.1 0-4.2 3.7-7.6 8.5-7.6Z"/><path d="M8.6 10h6.8M8.6 13.4h4.2"/></svg>';
  // Header avatar: the app logo, served by the KnowledgeHub host.
  const appIcon = `<img class="kh-embed-logo" src="${escapeHtml(apiBase + '/favicon.svg')}" alt="" width="26" height="26" decoding="async">`;
  const botIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v3M9 3h6"/><rect x="4" y="7" width="16" height="12" rx="4"/><circle cx="9" cy="13" r="1"/><circle cx="15" cy="13" r="1"/><path d="M9 16h6"/></svg>';
  // The header icons (close, reset, new tab, expand, collapse) fill the same 14-unit square, so they look equally large.
  const closeIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
  const sendIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5.5M6 11l6-6 6 6"/></svg>';
  const resetIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12a7 7 0 1 0 2-4.9L5 9"/><path d="M5 5v4h4"/></svg>';
  const newTabIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 5h5v5M19 5l-8 8M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4"/></svg>';
  const expandIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 5H5v4.5M14.5 5H19v4.5M19 14.5V19h-4.5M9.5 19H5v-4.5"/></svg>';
  const collapseIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9.5h4.5V5M19 9.5h-4.5V5M14.5 19v-4.5H19M9.5 19v-4.5H5"/></svg>';
  function createSessionId() { return `embed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`; }

  const style = document.createElement('style');
  style.textContent = `
    .kh-embed-root{--kh-font:"KH Inter",Inter,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--kh-primary:${primary};position:fixed;${position}:22px;bottom:var(--kh-launcher-bottom,22px);z-index:2147483000;width:58px;height:58px;font-family:var(--kh-font);color:#172033;text-align:left}
    .kh-embed-root *{box-sizing:border-box}.kh-embed-root svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
    .kh-embed-toggle{position:relative;display:grid;place-items:center;width:58px;height:58px;padding:0;border:0;border-radius:50%;color:#fff;background:linear-gradient(145deg,var(--kh-primary),#7c3aed);box-shadow:0 12px 30px rgba(79,70,229,.38),inset 0 1px rgba(255,255,255,.22);cursor:pointer;transition:transform .2s ease,box-shadow .2s ease}
    .kh-embed-toggle:hover{transform:translateY(-2px) scale(1.03);box-shadow:0 16px 36px rgba(79,70,229,.44)}.kh-embed-toggle .kh-icon-close{display:none}.kh-embed-root.open .kh-embed-toggle .kh-icon-chat{display:none}.kh-embed-root.open .kh-embed-toggle .kh-icon-close{display:block}
    .kh-toggle-status{display:none;position:absolute;right:-2px;top:-2px;width:20px;height:20px;box-sizing:border-box;border:2px solid #fff;border-radius:50%;background:#10b981;color:#fff;font:700 12px/16px var(--kh-font)}
    .kh-embed-root:not(.open) .kh-embed-toggle[data-state="done"] .kh-toggle-status{display:block}
    .kh-embed-root:not(.open) .kh-embed-toggle[data-state="busy"] .kh-toggle-status{display:block;background:#6366f1;border-color:#ddd6fe;border-top-color:#fff;animation:kh-toggle-spin .8s linear infinite}
    @keyframes kh-toggle-spin{to{transform:rotate(360deg)}}
    @media(prefers-reduced-motion:reduce){.kh-toggle-status{animation:none!important}}
    .kh-embed-panel{position:absolute;${position}:0;bottom:72px;display:flex;flex-direction:column;width:min(450px,calc(100vw - 32px));height:min(715px,calc(100vh - var(--kh-launcher-bottom,22px) - 83px));overflow:hidden;border:1px solid rgba(148,163,184,.5);border-radius:18px;background:#fff;box-shadow:0 22px 56px rgba(15,23,42,.2),0 3px 10px rgba(15,23,42,.06);opacity:0;visibility:hidden;transform:translateY(14px) scale(.97);transform-origin:bottom ${position};pointer-events:none;transition:opacity .2s ease,transform .2s ease,visibility .2s}
    .kh-embed-root.open .kh-embed-panel{opacity:1;visibility:visible;transform:translateY(0) scale(1);pointer-events:auto}
    .kh-embed-root.expanded .kh-embed-panel{position:fixed;left:50vw;right:auto;top:50vh;bottom:auto;width:min(760px,calc(100vw - 32px));height:min(770px,90vh);height:min(770px,90dvh);max-height:calc(100dvh - 32px);transform:translate(-50%,-50%);transform-origin:center}
    .kh-embed-root.expanded .kh-embed-head{cursor:grab;touch-action:none;user-select:none}
    .kh-embed-root.expanded.dragging .kh-embed-head{cursor:grabbing}
    .kh-embed-root.expanded.dragged .kh-embed-panel{left:var(--kh-drag-left);top:var(--kh-drag-top);transform:none;transition:none}
    .kh-embed-expand{display:grid;place-items:center;width:32px;height:32px;padding:0;border:0;border-radius:9px;color:#fff;background:rgba(255,255,255,.1);cursor:pointer}.kh-embed-expand:hover{background:rgba(255,255,255,.2)}.kh-embed-expand:focus-visible{outline:2px solid #fff;outline-offset:2px}.kh-embed-expand svg{width:18px;height:18px}
    @media(max-width:520px){.kh-embed-root.expanded .kh-embed-panel{width:calc(100vw - 24px);height:calc(100vh - 24px);height:calc(100dvh - 24px);max-height:calc(100dvh - 24px)}}
    .kh-embed-head{position:relative;display:flex;align-items:center;gap:11px;padding:15px 17px;color:#fff;background:linear-gradient(135deg,#3730a3,var(--kh-primary) 62%,#6d28d9)}.kh-embed-head::after{content:"";position:absolute;inset:auto 0 0;height:1px;background:rgba(15,23,42,.12)}
    .kh-embed-avatar{display:grid;place-items:center;width:38px;height:38px;border:1px solid rgba(255,255,255,.3);border-radius:12px;background:rgba(255,255,255,.16);box-shadow:inset 0 1px rgba(255,255,255,.18)}.kh-embed-avatar svg{width:21px;height:21px}.kh-embed-avatar:has(.kh-embed-logo){border:0;background:transparent;box-shadow:none;padding:0}.kh-embed-logo{display:block;width:30px;height:30px;border-radius:9px}
    .kh-embed-identity{flex:1;min-width:0}.kh-embed-identity strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;font-weight:800}.kh-embed-status{display:flex;align-items:center;gap:5px;margin-top:3px;color:rgba(255,255,255,.78);font-size:10.5px}.kh-embed-status::before{content:"";width:6px;height:6px;border-radius:50%;background:#4ade80;box-shadow:0 0 0 3px rgba(74,222,128,.16)}
    .kh-embed-head-actions{display:flex;align-items:center;gap:5px}.kh-embed-close,.kh-embed-reset{display:grid;place-items:center;width:32px;height:32px;padding:0;border:0;border-radius:9px;color:#fff;background:rgba(255,255,255,.1);cursor:pointer}.kh-embed-close:hover,.kh-embed-reset:hover{background:rgba(255,255,255,.2)}.kh-embed-close svg,.kh-embed-reset svg{width:18px;height:18px}
    .kh-embed-messages{flex:1;padding:18px 17px;overflow-y:auto;background:#f7f8fc}.kh-embed-messages,.kh-embed-table-wrap,.kh-embed-data{scrollbar-width:thin;scrollbar-color:#a8b0bd transparent}.kh-embed-messages::-webkit-scrollbar,.kh-embed-table-wrap::-webkit-scrollbar,.kh-embed-data::-webkit-scrollbar{width:4px;height:4px}.kh-embed-messages::-webkit-scrollbar-track,.kh-embed-table-wrap::-webkit-scrollbar-track,.kh-embed-data::-webkit-scrollbar-track{background:transparent}.kh-embed-messages::-webkit-scrollbar-thumb,.kh-embed-table-wrap::-webkit-scrollbar-thumb,.kh-embed-data::-webkit-scrollbar-thumb{border:0;border-radius:999px;background:#a8b0bd;background-clip:padding-box}.kh-embed-messages::-webkit-scrollbar-thumb:horizontal,.kh-embed-table-wrap::-webkit-scrollbar-thumb:horizontal,.kh-embed-data::-webkit-scrollbar-thumb:horizontal{border-right:18px solid transparent;border-left:18px solid transparent}.kh-embed-messages::-webkit-scrollbar-thumb:vertical,.kh-embed-table-wrap::-webkit-scrollbar-thumb:vertical,.kh-embed-data::-webkit-scrollbar-thumb:vertical{border-top:12px solid transparent;border-bottom:12px solid transparent}.kh-embed-messages::-webkit-scrollbar-button,.kh-embed-table-wrap::-webkit-scrollbar-button,.kh-embed-data::-webkit-scrollbar-button{display:none;width:0;height:0}
    .kh-embed-welcome{display:flex;align-items:flex-start;gap:8px;margin-bottom:12px}.kh-embed-mini-avatar{display:grid;place-items:center;flex:0 0 26px;width:26px;height:26px;border-radius:8px;color:var(--kh-primary);background:#eef2ff}.kh-embed-mini-avatar svg{width:15px;height:15px}
    .kh-embed-message{width:fit-content;max-width:88%;margin:0 0 11px;padding:11px 13px;border-radius:12px;font-size:12.8px;line-height:1.58;overflow-wrap:anywhere;box-shadow:0 1px 3px rgba(15,23,42,.035)}.kh-embed-message.ai{border:1px solid #dfe5ee;border-radius:5px 12px 12px;background:#fff;color:#334155}.kh-embed-message.user{margin-left:auto;border-radius:12px 12px 5px;color:#fff;background:var(--kh-primary);box-shadow:0 3px 9px rgba(79,70,229,.15)}.kh-embed-message code{padding:2px 4px;border-radius:4px;color:#4338ca;background:#eef2ff;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11.5px}.kh-embed-link{display:inline-flex;align-items:center;margin:5px 0;padding:7px 10px;border-radius:7px;color:#fff!important;background:var(--kh-primary);font-weight:750;text-decoration:none;box-shadow:0 2px 6px rgba(79,70,229,.14)}.kh-embed-link:hover{filter:brightness(1.04);text-decoration:none}
    .kh-embed-message.kh-embed-has-table{width:100%;max-width:100%}
    .kh-embed-file{display:flex;align-items:center;gap:14px;width:100%;max-width:440px;min-height:68px;margin:10px 0;padding:12px 14px 12px 16px;overflow:hidden;border:1px solid #e2e8f0;border-radius:13px;background:#fff;color:#172b46;line-height:1.45}
    .kh-embed-file-icon{display:grid;place-items:center;flex:0 0 46px;height:48px;margin-bottom:-13px;align-self:flex-end;border:1px solid #e8b7cb;border-bottom:0;border-radius:8px 8px 0 0;background:linear-gradient(145deg,#fce8f0,#f8edf2);color:#d6417b}.kh-embed-root .kh-embed-file-icon svg{width:20px;height:20px}
    .kh-embed-file-info{display:flex;flex:1;flex-direction:column;gap:2px;min-width:0}.kh-embed-file-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:600}.kh-embed-file-meta{color:#64748b;font-size:11.5px}
    .kh-embed-file-download{flex:0 0 auto;padding:7px 12px;border:0;border-radius:8px;background:#f1f5f9;color:#172b46;font:inherit;font-size:12.5px;font-weight:600;white-space:nowrap;cursor:pointer;transition:background .15s}.kh-embed-file-download:hover{background:#e2e8f0}.kh-embed-file-download:focus-visible{outline:2px solid var(--kh-primary);outline-offset:2px}.kh-embed-file-download:disabled{opacity:.6;cursor:wait}
    .kh-embed-root.dark .kh-embed-file{border-color:#344258;background:#172337;color:#e6edf7}.kh-embed-root.dark .kh-embed-file-icon{border-color:#7b354f;background:linear-gradient(145deg,#492033,#25151e);color:#f25391}.kh-embed-root.dark .kh-embed-file-meta{color:#9eabc0}.kh-embed-root.dark .kh-embed-file-download{background:#24324a;color:#e6edf7}.kh-embed-root.dark .kh-embed-file-download:hover{background:#2e3f5b}
    @media(max-width:520px){.kh-embed-file{gap:10px;padding-left:12px;padding-right:12px}.kh-embed-file-icon{flex-basis:40px;height:44px}}
    .kh-embed-root.expanded .kh-embed-message.ai.kh-workflow{width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .kh-embed-root.expanded .kh-workflow .kh-embed-table-wrap{width:100%;min-width:0;box-sizing:border-box}
    .kh-embed-root.expanded .kh-workflow .kh-embed-table-wrap table{width:100%}
    .kh-embed-root.expanded .kh-workflow .kh-embed-chart{width:100%;min-width:0;box-sizing:border-box}
    .kh-embed-answer-actions{display:flex;align-items:center;gap:6px;margin:-5px 0 12px;padding-left:2px}.kh-embed-answer-actions button{display:grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:7px;background:transparent;color:#718096;cursor:pointer}.kh-embed-answer-actions button:hover{color:var(--kh-primary);background:rgba(99,102,241,.08)}.kh-embed-answer-actions button:focus-visible{outline:2px solid var(--kh-primary);outline-offset:2px}.kh-embed-answer-actions button:disabled{opacity:.4;cursor:wait}.kh-embed-answer-actions button.is-selected{color:var(--kh-primary);background:rgba(99,102,241,.12)}.kh-embed-answer-actions .kh-embed-dislike svg{transform:rotate(180deg)}.kh-embed-answer-actions svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.dark .kh-embed-answer-actions button{color:#a9b6cc}.dark .kh-embed-answer-actions button:hover{color:#c4b5fd;background:#29264b}.dark .kh-embed-answer-actions button.is-selected{color:#c4b5fd;background:#29264b}
    .kh-embed-table-wrap{width:100%;margin-top:9px;overflow-x:auto;border:1px solid #dbe3ef;border-radius:10px;background:#fff}.kh-embed-table-wrap table{width:100%;border-collapse:collapse;font-size:11px;line-height:1.4}.kh-embed-table-wrap th,.kh-embed-table-wrap td{padding:8px 9px;border-right:1px solid #e8edf4;border-bottom:1px solid #e8edf4;white-space:nowrap;text-align:left;vertical-align:top}.kh-embed-table-wrap th{color:#334155;background:#f5f7fb;font-weight:750}.kh-embed-table-wrap tr:last-child td{border-bottom:0}.kh-embed-table-wrap th:last-child,.kh-embed-table-wrap td:last-child{border-right:0}.kh-embed-table-wrap tbody tr:nth-child(even){background:#fafbfe}
    .kh-embed-heading{margin:12px 0 5px;font-weight:750;line-height:1.35}.kh-embed-heading:first-child{margin-top:0}.kh-embed-h1{font-size:1.25em}.kh-embed-h2{font-size:1.15em}.kh-embed-h3{font-size:1.08em}.kh-embed-list{margin:6px 0;padding-left:20px}.kh-embed-list li{margin-bottom:3px}.kh-embed-list li.kh-embed-subitem{margin-left:18px;list-style-type:circle}.kh-embed-quote{margin:8px 0;padding:6px 10px;border-left:3px solid #cbd5e1;color:#475569}.kh-embed-rule{margin:10px 0;border:0;border-top:1px solid #e2e8f0}
    .kh-embed-table-wrap{max-width:100%;min-width:0}.kh-embed-table-wrap table.kh-embed-markdown-table{width:max(100%,var(--chat-table-width,520px));table-layout:fixed}.kh-embed-table-wrap .kh-embed-markdown-table td{white-space:normal;overflow-wrap:anywhere}
    .kh-embed-pager{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:8px 0;font-size:12px;color:#475569}.kh-embed-pager span{flex:1;text-align:center}.kh-embed-pager button{min-width:34px;height:28px;padding:0 10px;border:1px solid #dbe3ef;border-radius:8px;background:#fff;color:#334155;font:inherit;cursor:pointer}.kh-embed-pager button:hover:not(:disabled){border-color:#a5b4fc;color:#4338ca}.kh-embed-pager button:disabled{opacity:.45;cursor:default}.kh-embed-pager button:focus-visible{outline:2px solid #818cf8;outline-offset:1px}.kh-embed-root.dark .kh-embed-pager{color:#c4d0e2}.kh-embed-root.dark .kh-embed-pager button{border-color:#3a4961;background:#172235;color:#e2e8f0}
    .kh-embed-message.kh-embed-thinking{display:flex;align-items:center;gap:12px;color:#64748b;width:320px;max-width:100%;min-width:0;box-sizing:border-box;overflow:hidden}
    .kh-thinking-copy{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;min-width:0;flex:1;overflow:hidden}.kh-thinking-copy strong{font-size:12px;color:inherit;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.kh-thinking-copy span{display:block;font-size:11px;line-height:1.5;height:1.5em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.kh-thinking-elapsed{flex:0 0 5ch;text-align:right;font-size:10px;white-space:nowrap;font-variant-numeric:tabular-nums}
    .kh-thinking-orb{display:block;width:22px;height:22px;flex:0 0 22px}
    .kh-embed-spinner{width:14px;height:14px;position:relative;display:inline-block;flex-shrink:0}
    .kh-embed-spinner::before,.kh-embed-spinner::after{content:"";position:absolute;inset:0;border-radius:50%;border:1.5px dotted var(--kh-primary);box-shadow:0 0 5px rgba(99,102,241,.3);animation:khspin 3s linear infinite}
    .kh-embed-spinner::after{animation-direction:reverse;transform:scale(.7) rotate(45deg);border-color:#8b5cf6}
    @keyframes khspin{to{transform:rotate(360deg)}}
    .kh-embed-footer{padding:11px 13px 8px;border-top:1px solid #e3e8f0;background:#fff}.kh-embed-form{display:flex;align-items:center;gap:8px;padding:5px 5px 5px 12px;border:1px solid #cbd5e1;border-radius:12px;background:#fff;transition:border-color .16s,box-shadow .16s}.kh-embed-form:focus-within{border-color:#818cf8;box-shadow:0 0 0 2px rgba(99,102,241,.1)}
    .kh-embed-input{flex:1;min-width:0;height:36px;padding:0;border:0;outline:none;color:#1e293b;background:transparent;font:inherit;font-size:12.5px}.kh-embed-input::placeholder{color:#94a3b8}.kh-embed-send{display:grid;place-items:center;flex:0 0 38px;width:38px;height:38px;padding:0;border:0;border-radius:10px;color:#fff;background:var(--kh-primary);box-shadow:0 2px 7px rgba(79,70,229,.16);cursor:pointer}.kh-embed-send:hover{filter:brightness(1.04)}.kh-embed-send:disabled{opacity:.55;cursor:not-allowed}.kh-embed-send svg{width:17px;height:17px}
    .kh-embed-brand{display:flex;align-items:center;justify-content:center;gap:5px;padding-top:7px;color:#94a3b8;font-size:9.5px}.kh-embed-brand b{color:#64748b}.kh-embed-error{color:#b91c1c!important;border-color:#fecaca!important;background:#fef2f2!important}.kh-embed-data{margin-top:9px;overflow:auto;border:1px solid #e2e8f0;border-radius:8px}.kh-embed-data table{border-collapse:collapse;font-size:11px}.kh-embed-data th,.kh-embed-data td{padding:6px 8px;border-bottom:1px solid #eef2f7;white-space:nowrap;text-align:left}.kh-embed-citations{margin-top:10px;padding:8px;border:1px solid #dbe4f0;border-radius:10px;background:#f8fafc;font-size:10.5px}.kh-embed-citations summary{color:#334155;cursor:pointer;font-weight:800}.kh-embed-citations article{margin-top:7px;padding:8px;border:1px solid #e2e8f0;border-radius:8px;background:#fff}.kh-embed-citations article>div{display:flex;align-items:center;gap:6px}.kh-embed-citations article b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kh-embed-citations article span{color:#64748b;white-space:nowrap}.kh-embed-citations article a{margin-left:auto;color:var(--kh-primary);white-space:nowrap}.kh-embed-citations blockquote{margin:6px 0 0;padding-left:8px;border-left:2px solid #a5b4fc;color:#475569;line-height:1.5}.kh-embed-citation-warning{margin-top:9px;padding:8px;border:1px solid #fde68a;border-radius:8px;color:#92400e;background:#fffbeb;font-size:10.5px}.kh-embed-chart{margin-top:10px;padding:12px;border:1px solid #d7dfeb;border-radius:11px;background:#fff}.kh-embed-chart>strong{display:block;margin-bottom:9px;color:#263449;font-size:12.5px;font-weight:800}.kh-embed-chart svg{display:block;width:100%;height:auto;overflow:visible;stroke:none}.kh-embed-chart svg text{stroke:none;paint-order:normal}.kh-embed-chart svg [data-kh-tip-label]{cursor:pointer;transition:opacity .15s}.kh-embed-chart svg:has([data-kh-tip-label]:hover) [data-kh-tip-label]:not(:hover){opacity:.5}.kh-chart-tip{position:absolute;z-index:3;pointer-events:none;transform:translate(-50%,calc(-100% - 10px));padding:7px 10px;border-radius:8px;background:#0f172a;color:#f8fafc;font-size:11.5px;line-height:1.45;white-space:nowrap;box-shadow:0 8px 22px rgba(15,23,42,.28)}.kh-chart-tip b{display:block;font-weight:700}.kh-chart-tip span{display:flex;align-items:center;gap:6px;color:#cbd5e1}.kh-chart-tip i{width:9px;height:9px;border-radius:2px}.kh-chart-tip strong{color:#fff;font-weight:800}.kh-chart-zoom .kh-chart-tip{font-size:13.5px;padding:9px 13px}.kh-embed-chart{position:relative}.kh-embed-chart>strong{padding-right:30px}.kh-chart-zoom-btn{position:absolute;top:8px;right:8px;display:grid;place-items:center;width:26px;height:26px;padding:0;border:1px solid #dbe4f0;border-radius:8px;background:#f8fafc;color:#475569;cursor:pointer}.kh-chart-zoom-btn:hover,.kh-chart-zoom-btn:focus-visible{border-color:var(--kh-primary);color:var(--kh-primary);outline:none}.kh-chart-zoom-btn svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}.kh-chart-zoom{position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:radial-gradient(120% 90% at 30% 20%,rgba(90,88,110,.55),rgba(14,15,22,.82));backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);animation:kh-zoom-in .18s ease-out}.kh-chart-zoom .kh-embed-chart{position:relative;width:min(1000px,94vw);max-height:90vh;overflow:auto;margin:0;padding:22px 24px 20px;box-sizing:border-box;border-radius:18px;border-color:rgba(255,255,255,.14);box-shadow:0 30px 80px rgba(0,0,0,.45)}.kh-chart-zoom .kh-embed-chart>strong{font-size:16px;margin-bottom:14px;padding-right:44px}.kh-chart-zoom .kh-chart-zoom-btn{top:16px;right:16px;width:32px;height:32px;font-size:20px;line-height:1}.kh-chart-zoom .kh-chart-grid text,.kh-chart-zoom .kh-chart-labels text{font-size:7.5px}.kh-chart-zoom .kh-pie{flex-basis:280px;width:280px;height:280px}.kh-chart-zoom .kh-pie.doughnut::after{inset:70px}.kh-chart-zoom .kh-chart-legend{font-size:14px;gap:10px}.kh-chart-zoom .kh-pie-wrap{gap:36px;justify-content:center}@keyframes kh-zoom-in{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:none}}.kh-embed-root.dark .kh-chart-zoom-btn{border-color:#344258;background:#1e2b40;color:#cbd5e1}.kh-embed-root.dark .kh-chart-zoom .kh-pie.doughnut::after{background:#172337}.kh-chart-grid line{stroke:#d5deea;stroke-width:1}.kh-chart-grid text,.kh-chart-labels text{fill:#475569;font-size:11px;font-weight:500}.kh-pie-wrap{display:flex;align-items:center;gap:13px}.kh-pie{flex:0 0 112px;width:112px;height:112px;border-radius:50%}.kh-pie.doughnut{position:relative}.kh-pie.doughnut::after{content:"";position:absolute;inset:28px;border-radius:50%;background:#fff}.kh-chart-legend{display:grid;gap:6px;color:#475569;font-size:11px;font-weight:500}.kh-chart-series{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:6px}.kh-chart-legend span{display:flex;align-items:center;gap:5px}.kh-chart-legend i{width:8px;height:8px;border-radius:2px}.kh-chart-legend b{margin-left:auto}
    .kh-embed-root.dark{color:#e5edf8}.kh-embed-root.dark .kh-embed-panel{border-color:#334158;background:#111b2b;box-shadow:0 24px 64px rgba(2,6,23,.5),0 3px 12px rgba(2,6,23,.25)}
    .kh-embed-root.dark .kh-embed-head{background:linear-gradient(135deg,#29256f,#4338a8 58%,#5b21b6)}.kh-embed-root.dark .kh-embed-messages{background:#0f1928}.kh-embed-root.dark .kh-embed-messages::-webkit-scrollbar-thumb{background:#44516a}
    .kh-embed-root.dark .kh-embed-mini-avatar{color:#c4b5fd;background:#29264b}.kh-embed-root.dark .kh-embed-message.ai{color:#d4deed;border-color:#33435b;background:#182438;box-shadow:none}.kh-embed-root.dark .kh-embed-message.user{background:#5145c7;box-shadow:0 3px 10px rgba(0,0,0,.2)}.kh-embed-root.dark .kh-embed-message code{color:#d8d2ff;background:#29264b}
    .kh-embed-root.dark .kh-embed-table-wrap{border-color:#3a4961;background:#172235;scrollbar-color:#66758e transparent}.kh-embed-root.dark .kh-embed-table-wrap::-webkit-scrollbar-track{background:transparent}.kh-embed-root.dark .kh-embed-table-wrap::-webkit-scrollbar-thumb{background:#66758e;background-clip:padding-box}.kh-embed-root.dark .kh-embed-table-wrap::-webkit-scrollbar-thumb:hover{background:#8290a8}.kh-embed-root.dark .kh-embed-table-wrap th{color:#e2e8f0;background:#222f44}.kh-embed-root.dark .kh-embed-table-wrap th,.kh-embed-root.dark .kh-embed-table-wrap td{border-color:#344258}.kh-embed-root.dark .kh-embed-table-wrap tbody tr:nth-child(even){background:#1b293d}
    .kh-embed-root.dark .kh-embed-thinking{color:#9eabc0}.kh-embed-root.dark .kh-embed-footer{border-color:#303e54;background:#121d2d}.kh-embed-root.dark .kh-embed-form{border-color:#3b4a62;background:#172337}.kh-embed-root.dark .kh-embed-form:focus-within{border-color:#766ce0;box-shadow:0 0 0 2px rgba(118,108,224,.14)}.kh-embed-root.dark .kh-embed-input{color:#e6edf7}.kh-embed-root.dark .kh-embed-input::placeholder{color:#718099}
    .kh-embed-root.dark .kh-embed-brand{color:#718099}.kh-embed-root.dark .kh-embed-brand b{color:#9eabc0}.kh-embed-root.dark .kh-embed-error{color:#fecaca!important;border-color:#7f1d1d!important;background:#3a1c25!important}.kh-embed-root.dark .kh-embed-data,.kh-embed-root.dark .kh-embed-chart,.kh-embed-root.dark .kh-embed-citations{color:#d4deed;border-color:#344258;background:#172337}.kh-embed-root.dark .kh-embed-data th,.kh-embed-root.dark .kh-embed-data td{border-color:#344258}.kh-embed-root.dark .kh-embed-citations summary{color:#dbe5f3}.kh-embed-root.dark .kh-embed-citations article{border-color:#344258;background:#1d2a3e}.kh-embed-root.dark .kh-embed-citations article span,.kh-embed-root.dark .kh-embed-citations blockquote{color:#aebbd0}.kh-embed-root.dark .kh-embed-citation-warning{color:#e5c783;border-color:#66522a;background:#342d20}.kh-embed-root.dark .kh-embed-chart>strong{color:#dbe5f3}.kh-embed-root.dark .kh-chart-grid line{stroke:#344258}.kh-embed-root.dark .kh-chart-grid text,.kh-embed-root.dark .kh-chart-labels text{fill:#9eabc0}.kh-embed-root.dark .kh-pie.doughnut::after{background:#172337}
    .kh-embed-message.ai{width:100%;max-width:100%;box-sizing:border-box;padding:8px 0 14px;border:0;border-radius:0;background:transparent;box-shadow:none;line-height:1.8}
    .kh-embed-root.dark .kh-embed-message.ai{border:0;background:transparent;box-shadow:none}
    .kh-embed-message.user{border:1px solid #bfd6f5;border-radius:20px;box-shadow:none;background:#eff6ff;color:#102a43}
    .kh-embed-root.dark .kh-embed-message.user{background:#315b92;border:1px solid #527bb0;color:#fff;box-shadow:none}
    .kh-embed-messages{background:#fff}.kh-embed-message.ai{color:#172b46}
    .kh-embed-root.dark .kh-embed-messages{background:#111827}.kh-embed-root.dark .kh-embed-message.ai{color:#e6edf7}
    @media(max-width:520px){.kh-embed-root{${position}:12px;bottom:var(--kh-launcher-bottom,12px)}.kh-embed-panel{width:calc(100vw - 24px);height:calc(100vh - var(--kh-launcher-bottom,12px) - 82px);border-radius:15px}.kh-embed-head{padding:13px 14px}.kh-embed-messages{padding:15px 13px}}
  `;
  style.textContent += `
    .kh-embed-root :is(button,a,input,select,textarea,summary):focus-visible{outline:2px solid var(--kh-primary);outline-offset:3px}
    .kh-embed-root .kh-embed-input:focus-visible{outline:none!important;box-shadow:none!important}
    .kh-embed-root.dark :is(button,a,input,select,textarea,summary):focus-visible{outline-color:#c4b5fd}
    @media(max-width:700px){.kh-embed-input{font-size:16px}.kh-embed-send{width:44px;height:44px;flex-basis:44px}}
    @media(pointer:coarse){.kh-embed-answer-actions button{min-width:44px;min-height:44px}}
    @media(prefers-reduced-motion:reduce){.kh-embed-root *,.kh-embed-root *::before,.kh-embed-root *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}
  `;
  // Render inside Shadow DOM so host-page styles cannot break the widget.
  // Inter comes from our own server, under a name of its own, so the widget looks the same on every page and device.
  // Fonts declared inside a shadow root are ignored by browsers: they are added to the page. A page that forbids it
  // (Content-Security-Policy font-src) gets the next font of --kh-font.
  function loadFont() {
    if (typeof FontFace !== 'function' || !document.fonts?.add || window.__khInterAdded) return;
    window.__khInterAdded = true;
    for (const [part, unicodeRange] of [
      ['latin', 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD'],
      ['latin-ext', 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C4,U+2113,U+2C60-2C7F,U+A720-A7FF'],
      ['vietnamese', 'U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB']])
      try { document.fonts.add(new FontFace('KH Inter', `url(${JSON.stringify(`${apiBase}/embed/fonts/inter-5.3.2-${part}.woff2`)}) format('woff2')`, { weight: '100 900', display: 'swap', unicodeRange })); } catch { /* the next font */ }
  }
  const host = document.createElement('div');
  host.id = 'knowledgehub-embed-host';
  host.dataset.embedId = embedId;
  host.style.cssText = 'all:initial;position:static;width:0;height:0;display:block;';
  const shadow = host.attachShadow({ mode: 'open' });
  const root = document.createElement('div');
  root.className = 'kh-embed-root';
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
  loadFont();
  const applyTheme = () => {
    const pageTheme = document.documentElement.dataset.theme;
    const dark = requestedTheme === 'dark' || (requestedTheme === 'auto' && (pageTheme === 'dark' || (!pageTheme && systemTheme.matches)));
    root.classList.toggle('dark', dark);
  };
  applyTheme();
  const themeObserver = new MutationObserver(applyTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  systemTheme.addEventListener?.('change', applyTheme);
  host.destroyEmbed = () => {
    clearInterval(presenceTimer);
    document.removeEventListener('visibilitychange', onPresenceVisibility);
    window.removeEventListener('resize', clampExpandedPosition);
    activeRequest?.abort();
    messageResizeObserver.disconnect();
    themeObserver.disconnect();
    systemTheme.removeEventListener?.('change', applyTheme);
    host.remove();
    window.KnowledgeHubEmbedLoaded = false;
  };
  root.innerHTML = `<section class="kh-embed-panel" role="dialog" aria-label="${escapeHtml(title)}"><header class="kh-embed-head"><span class="kh-embed-avatar">${appIcon}</span><div class="kh-embed-identity"><strong>${escapeHtml(title)}</strong><span class="kh-embed-status">Đang trực tuyến</span></div><div class="kh-embed-head-actions"><a class="kh-embed-newtab" href="${escapeHtml(apiBase + '/chat')}" target="_blank" rel="noopener" aria-label="Mở trang trò chuyện trong tab mới" title="Mở trong tab mới">${newTabIcon}</a><button class="kh-embed-expand" type="button" aria-pressed="false">${expandIcon}</button><button class="kh-embed-reset" aria-label="Bắt đầu cuộc trò chuyện mới" title="Cuộc trò chuyện mới">${resetIcon}</button><button class="kh-embed-close" aria-label="Đóng" title="Đóng">${closeIcon}</button></div></header><div class="kh-embed-messages"></div><footer class="kh-embed-footer"><form class="kh-embed-form"><input class="kh-embed-input" placeholder="Nhập câu hỏi..." autocomplete="off" aria-label="Câu hỏi"><button class="kh-embed-send" aria-label="Gửi">${sendIcon}</button></form><div class="kh-embed-brand">Powered by <b>TPSOFT.AI</b></div></footer></section><button class="kh-embed-toggle" aria-label="Mở trợ lý AI"><span class="kh-icon-chat">${chatIcon}</span><span class="kh-icon-close">${closeIcon}</span></button>`;
  shadow.append(style, root);
  document.body.appendChild(host);

  const messages = root.querySelector('.kh-embed-messages');
  const input = root.querySelector('.kh-embed-input');
  const sendButton = root.querySelector('.kh-embed-send');
  style.textContent+='\n.kh-embed-thinking.has-answer-preview{display:block;color:inherit;font-size:13px}.kh-embed-thinking.has-answer-preview>:is(canvas,.kh-thinking-copy,time){display:none!important}';
  // Back to the last line: over the messages, above the composer, so showing it moves nothing. Dots: an answer is on its way.
  const scrollButton=document.createElement('button');scrollButton.type='button';scrollButton.className='kh-scroll-activity';scrollButton.hidden=true;
  scrollButton.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6"/></svg><span aria-hidden="true"><i></i><i></i><i></i></span>';
  root.querySelector('.kh-embed-footer').append(scrollButton);
  scrollButton.onclick=()=>toEnd();
  style.textContent+='\n.kh-embed-footer{position:relative}.kh-scroll-activity{position:absolute;left:50%;bottom:calc(100% + 10px);z-index:2;display:grid;place-items:center;align-content:center;gap:3px;width:36px;height:36px;margin:0;padding:0;border:1px solid #dce2ed;border-radius:50%;color:#667085;background:#fff;box-shadow:0 4px 14px rgba(15,23,42,.14);cursor:pointer;transform:translateX(-50%);animation:kh-scroll-in .16s ease-out}.kh-scroll-activity[hidden]{display:none!important}.kh-scroll-activity:hover{color:var(--kh-primary);border-color:currentColor}.kh-scroll-activity:focus-visible{outline:2px solid var(--kh-primary);outline-offset:2px}.kh-scroll-activity svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.kh-scroll-activity span{display:none;gap:2px}.kh-scroll-activity[data-active=true] svg{width:14px;height:14px}.kh-scroll-activity[data-active=true] span{display:flex}.kh-scroll-activity i{width:3px;height:3px;border-radius:50%;background:currentColor;animation:kh-activity-dot 1.2s ease-in-out infinite}.kh-scroll-activity i:nth-child(2){animation-delay:.16s}.kh-scroll-activity i:nth-child(3){animation-delay:.32s}.dark .kh-scroll-activity{border-color:#454955;color:#a8afbf;background:#1f2937}@keyframes kh-activity-dot{0%,70%,100%{opacity:.35}35%{opacity:1}}@keyframes kh-scroll-in{from{opacity:0;transform:translate(-50%,6px)}}@media(pointer:coarse){.kh-scroll-activity{width:40px;height:40px}}@media(prefers-reduced-motion:reduce){.kh-scroll-activity,.kh-scroll-activity i{animation:none}}';
  let pendingAttachments=[];
  const filePicker=document.createElement('input');filePicker.type='file';filePicker.multiple=true;filePicker.hidden=true;
  const attachButton=document.createElement('button');attachButton.type='button';attachButton.className='kh-embed-attach';attachButton.title='Đính kèm tài liệu hoặc ảnh';attachButton.setAttribute('aria-label',attachButton.title);
  attachButton.innerHTML='<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L13 2M5 16 15 6"/></svg>';
  const filePreview=document.createElement('div');filePreview.className='kh-embed-files';filePreview.setAttribute('aria-live','polite');
  root.querySelector('.kh-embed-form').prepend(attachButton,filePicker);
  root.querySelector('.kh-embed-footer').prepend(filePreview);
  // Integration mode: no attachments, and no link to the /chat page (it has no host identity).
  // The attach button is hidden in every mode (user request 03/12/2026).
  attachButton.remove(); filePicker.remove();
  if (integration) root.querySelector('.kh-embed-newtab')?.remove();
  // The greeting's first line sits level with its 26px avatar.
  style.textContent+='\n.kh-embed-welcome{align-items:flex-start}.kh-embed-welcome>.kh-embed-message.ai{padding-top:1px;padding-bottom:4px;margin-bottom:0}.kh-embed-root .kh-embed-message.ai.kh-embed-error{padding:9px 12px;border:1px solid;border-radius:10px;line-height:1.6}';
  // Optional panel size from the page (data-width / data-height, px); phones keep the full-width layout.
  const panelWidth = Number(script?.dataset.width), panelHeight = Number(script?.dataset.height);
  if (panelWidth >= 320 && panelWidth <= 720 || panelHeight >= 420 && panelHeight <= 900) {
    const width = panelWidth >= 320 && panelWidth <= 720 ? `width:min(${panelWidth}px,calc(100vw - 32px));` : '';
    const height = panelHeight >= 420 && panelHeight <= 900 ? `height:min(${panelHeight}px,calc(100vh - var(--kh-launcher-bottom,22px) - 83px));` : '';
    style.textContent += `\n@media(min-width:521px){.kh-embed-root:not(.expanded):not(.page-mode) .kh-embed-panel{${width}${height}}}`;
  }
  // Host action buttons: compact chips (label + arrow), long labels end with "…" and show in full on hover.
  // A suggested question is a neutral chip, apart from the host's own (tinted) action buttons.
  style.textContent+='\n.kh-suggestions .kh-suggestion{background:#fff;border-color:#d7deea;color:#334155}.kh-suggestions .kh-suggestion .kh-host-action-icon{background:#eef2f8}'
    +'.kh-suggestions .kh-suggestion:hover{background:color-mix(in srgb,var(--kh-primary) 7%,#fff);border-color:color-mix(in srgb,var(--kh-primary) 40%,transparent);color:var(--kh-primary)}'
    +'.dark .kh-suggestions .kh-suggestion{background:#1b2638;border-color:#3a4a63;color:#dbe4f3}.dark .kh-suggestions .kh-suggestion .kh-host-action-icon{background:#2a3850}';
  style.textContent+='\n.kh-host-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;max-width:100%}'
    +'.kh-host-action{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-height:30px;padding:5px 9px 5px 12px;border:1px solid color-mix(in srgb,var(--kh-primary) 28%,transparent);border-radius:999px;background:color-mix(in srgb,var(--kh-primary) 7%,#fff);color:var(--kh-primary);font:600 12px/1.2 var(--kh-font);cursor:pointer;transition:background .15s,border-color .15s,color .15s}'
    +'.kh-host-action-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
    +'.kh-host-action-icon{display:inline-flex;flex:0 0 auto;width:18px;height:18px;align-items:center;justify-content:center;border-radius:50%;background:color-mix(in srgb,var(--kh-primary) 14%,transparent)}'
    +'.kh-host-action-icon svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}'
    // Hover only deepens the tint: the label and icon keep their colour and stay readable.
    +'.kh-host-action:hover{background:color-mix(in srgb,var(--kh-primary) 14%,#fff);border-color:var(--kh-primary)}.kh-host-action:hover .kh-host-action-icon{background:color-mix(in srgb,var(--kh-primary) 24%,transparent)}'
    +'.kh-host-action.is-applied{color:#047857;border-color:#a7f3d0;background:#ecfdf5}.kh-host-action.is-applied .kh-host-action-icon{background:#d1fae5}'
    +'.kh-host-action.is-applied:hover{border-color:#34d399;background:#d1fae5}.kh-host-action.is-applied:hover .kh-host-action-icon{background:#a7f3d0}'
    +'.kh-host-action:disabled{opacity:.55;cursor:wait}.kh-host-action:focus-visible{outline:2px solid var(--kh-primary);outline-offset:2px}'
    +'.kh-embed-root.dark .kh-host-action{color:#d4ccff;border-color:#4b4690;background:#211f3d}.kh-embed-root.dark .kh-host-action-icon{background:#332f63}'
    +'.kh-embed-root.dark .kh-host-action.is-applied{color:#86efac;border-color:#1f5e44;background:#13291f}.kh-embed-root.dark .kh-host-action.is-applied .kh-host-action-icon{background:#1d3d2d}'
    +'.kh-embed-root.dark .kh-host-action:hover{border-color:#7c6ff0;background:#2b2850}.kh-embed-root.dark .kh-host-action.is-applied:hover{border-color:#2f8a63;background:#183626}'
    +'@media(pointer:coarse){.kh-host-action{min-height:40px}}';
  style.textContent+='\n.kh-embed-attach{flex:0 0 30px;width:30px;border:0;background:transparent;color:var(--kh-primary);cursor:pointer;display:grid;place-items:center}.kh-embed-files{display:flex;flex-wrap:wrap;gap:8px;max-height:210px;overflow:auto;padding-bottom:8px}.kh-embed-files:empty{display:none}';
  function renderFilePreview(){if(!window.ChatAttachments){filePreview.replaceChildren();return;}window.ChatAttachments.render(filePreview,pendingAttachments,{onRemove:index=>{if(activeRequest||input.disabled)return;pendingAttachments.splice(index,1);renderFilePreview();}});}
  attachButton.onclick=async()=>{if(activeRequest||input.disabled)return;try{const helper=await attachmentsApi();filePicker.accept=helper.accept;filePicker.click();}catch(error){append(escapeHtml(error.message),'ai','kh-embed-error');}};
  filePicker.onchange=async()=>{try{const helper=await attachmentsApi();pendingAttachments=helper.add(pendingAttachments,Array.from(filePicker.files||[]),message=>append(escapeHtml(message),'ai','kh-embed-error'));renderFilePreview();}finally{filePicker.value='';}};
  const toggleButton = root.querySelector('.kh-embed-toggle');
  let unreadResult = false;
  const toggleStatus = document.createElement('span');
  toggleStatus.className = 'kh-toggle-status';
  toggleStatus.setAttribute('aria-hidden', 'true');
  toggleButton.appendChild(toggleStatus);
  function updateToggleStatus(completed = false) {
    updateScrollButton();
    const open = root.classList.contains('open');
    if (open) unreadResult = false;
    else if (completed) unreadResult = true;
    const busy = Boolean(activeRequest) || [...workflowExecutions.values()]
      .some(run => ['READY', 'RUNNING', 'QUEUED'].includes(run.status));
    const state = busy ? 'busy' : unreadResult ? 'done' : '';
    toggleButton.dataset.state = state;
    toggleStatus.textContent = state === 'done' ? '✓' : '';
    const label = open ? 'Đóng trợ lý AI' : busy ? 'Trợ lý AI đang xử lý' : unreadResult ? 'Trợ lý AI có kết quả mới' : 'Mở trợ lý AI';
    toggleButton.setAttribute('aria-label', label);
    toggleButton.title = label;
  }
  // The view stays at the last line while an answer grows and lets go when the reader scrolls up: the same code as
  // the chat page (chat-stream.js), loaded when the panel is first opened. Until then the end is reached at once.
  let follower=null;
  const following=()=>follower?follower.following:true;
  const toEnd=(jump=false)=>{if(!follower)messages.scrollTop=messages.scrollHeight;else if(jump)follower.jump();else follower.resume();};
  const followMessages=()=>streamApi().then(api=>{
    if(follower)return;
    follower=api.followResponse(messages);follower.jump();
    messages.addEventListener('scroll',updateScrollButton,{passive:true}); // after the follower's own listener
  }).catch(()=>{}); // sending a question reports a server that cannot be reached
  function updateScrollButton(){
    const active=Boolean(activeRequest),label=active?'AI đang trả lời · Về cuối hội thoại':'Về cuối hội thoại';
    scrollButton.hidden=following()||messages.scrollHeight-messages.scrollTop-messages.clientHeight<=48;
    scrollButton.dataset.active=String(active);scrollButton.title=label;scrollButton.setAttribute('aria-label',label);
  }
  const messageResizeObserver=new ResizeObserver(updateScrollButton);
  // before: insert at that place (an answer redone in place) instead of at the end, without scrolling to the bottom.
  const append = (content, role, extra = '', before = null) => {
    const node = document.createElement('div'); node.className = `kh-embed-message ${role} ${extra}`; node.innerHTML = content;
    const inPlace = before?.isConnected;
    if (inPlace) messages.insertBefore(node, before); else messages.appendChild(node);
    messageResizeObserver.observe(node);
    if (!inPlace && (role !== 'ai' || following())) toEnd();
    return node;
  };
  style.textContent += `
    .kh-workflow{border:1px solid #dbe3ef;border-radius:10px;padding:12px;margin-top:10px;min-width:0}.kh-workflow h4{margin:12px 0 8px}.kh-workflow label{display:flex;flex-direction:column;gap:6px;margin:12px 0;font-size:12px}.kh-workflow input,.kh-workflow select{width:100%;box-sizing:border-box;padding:8px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#334155}.kh-workflow-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.kh-workflow button{border:1px solid #cbd5e1;border-radius:8px;padding:7px 10px;background:#f1f5f9;color:#334155;cursor:pointer}.kh-workflow button.primary{background:var(--kh-primary);color:#fff;border-color:var(--kh-primary)}.kh-workflow button:disabled{opacity:.5}.kh-workflow-tokens{font-size:11px;color:#94a3b8;margin-top:10px}.dark .kh-workflow{border-color:#41516b;background:#152033}.dark .kh-workflow input,.dark .kh-workflow select{background:#111b2b;color:#e2e8f0;border-color:#41516b}.dark .kh-workflow button{background:#25324a;color:#e2e8f0;border-color:#41516b}.dark .kh-workflow button.primary{background:var(--kh-primary);color:#fff}
  `;
  style.textContent += `
    .kh-workflow-processing{padding:14px 16px;background:#fafaff;border-color:#e5e3f3;border-radius:12px}
    .kh-workflow-file{display:flex;align-items:center;gap:12px;min-width:0;margin-top:4px}
    .kh-workflow-file-name{flex:1;min-width:0;overflow-wrap:anywhere;line-height:1.5}
    .kh-workflow .kh-workflow-download{display:inline-grid;place-items:center;width:30px;height:30px;padding:5px;margin:0;box-sizing:border-box;flex-shrink:0}
    .kh-workflow-download svg{width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
    .kh-workflow-title{display:block;font-size:13px;font-weight:600;line-height:1.5;overflow-wrap:anywhere}
    .kh-workflow-progress{display:flex;align-items:center;gap:10px;margin-top:10px;color:#7b7395;font-size:12px;line-height:1.5}
    .kh-workflow-dots{display:inline-flex;gap:3px;align-items:center;height:14px;flex-shrink:0}
    .kh-workflow-dots i{width:4px;height:4px;border-radius:50%;background:#9485cf;animation:kh-workflow-pulse 1.2s ease-in-out infinite}
    .kh-workflow-dots i:nth-child(2){animation-delay:.15s}.kh-workflow-dots i:nth-child(3){animation-delay:.3s}
    @keyframes kh-workflow-pulse{0%,80%,100%{opacity:.35;transform:translateY(0)}40%{opacity:1;transform:translateY(-3px)}}
    .kh-workflow-processing .kh-workflow-actions{justify-content:flex-end;margin-top:10px}
    .kh-workflow-processing button{padding:3px 6px;border-color:transparent;background:transparent;color:#7b7395;font-size:11px;line-height:1.5}
    .kh-workflow-processing button:hover{background:#eeecf8;color:#665294}
    .dark .kh-workflow-processing{background:#1b2234;border-color:#35364e}.dark .kh-workflow-progress,.dark .kh-workflow-processing button{color:#b3abc9}.dark .kh-workflow-processing button{background:transparent}.dark .kh-workflow-processing button:hover{background:#30304a}
    @media(prefers-reduced-motion:reduce){.kh-workflow-dots i{animation:none}}
    .kh-workflow{padding:16px;border-radius:14px;background:#fff;box-shadow:0 3px 12px rgb(15 23 42 / 3%)}
    .kh-workflow-header{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding-bottom:12px;border-bottom:1px solid #e8edf4}
    .kh-workflow-header>strong{flex:1;min-width:120px;font-size:13px;line-height:1.6}
    .kh-workflow-status{padding:4px 8px;border-radius:6px;background:#f1f5f9;color:#64748b;font-size:10px;font-weight:600}
    .kh-workflow[data-status="WAITING_INPUT"] .kh-workflow-status{background:#fff7e6;color:#946200}
    .kh-workflow[data-status="SUCCEEDED"] .kh-workflow-status{background:#eaf8f0;color:#187349}
    .kh-workflow-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:14px;margin-top:14px}
    .kh-workflow-form>label{margin:0;font-weight:500;line-height:1.6}
    .kh-workflow input,.kh-workflow select{min-height:40px;font:inherit;font-weight:400;padding:9px 10px}
    .kh-workflow input:focus,.kh-workflow select:focus{outline:2px solid color-mix(in srgb,var(--kh-primary) 30%,transparent);outline-offset:2px;border-color:var(--kh-primary)}
    .kh-workflow-form>.kh-boolean-field{min-width:0;margin:0;padding:0;border:0}
    .kh-boolean-field>legend{padding:0;margin-bottom:8px;font-weight:500;line-height:1.6}
    .kh-boolean-choices{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
    .kh-workflow .kh-boolean-choice{display:flex;align-items:center;justify-content:center;gap:8px;min-height:44px;box-sizing:border-box;padding:8px 12px;margin:0;border:1px solid #dbe3ef;border-radius:9px;cursor:pointer}
    .kh-boolean-choice:has(input:checked){border-color:var(--kh-primary);background:color-mix(in srgb,var(--kh-primary) 12%,transparent)}
    .kh-workflow .kh-boolean-choice input[type="radio"]{width:16px;height:16px;min-height:0;padding:0;margin:0;flex-shrink:0;accent-color:var(--kh-primary);box-shadow:none;outline:none}
    .kh-boolean-choice:has(input:focus-visible){outline:2px solid var(--kh-primary);outline-offset:3px}
    .dark .kh-boolean-choice{border-color:#41516b}
    .kh-workflow-hint{font-size:10px;color:#7c899c;font-weight:400}
    .kh-workflow-actions{padding-top:12px;border-top:1px solid #e8edf4}
    .kh-workflow-actions>button{min-height:36px;font:500 11px var(--kh-font);line-height:1.5;padding:8px 12px}
    .kh-workflow .kh-embed-table-wrap{border:1px solid #e1e7f0;border-radius:9px;max-height:360px;overflow:auto;margin:8px 0}
    .kh-workflow .kh-embed-table-wrap th{position:sticky;top:0;background:#f5f7fb;z-index:1;font-size:11px;padding:10px 12px;white-space:nowrap}
    .kh-workflow .kh-embed-table-wrap td{padding:10px 12px;font-size:12px;line-height:1.6;vertical-align:top;max-width:240px;overflow-wrap:anywhere}
    .kh-workflow .kh-embed-table-wrap tbody tr:nth-child(even){background:rgb(148 163 184 / 4%)}
    .kh-workflow .kh-embed-table-wrap tbody tr:hover{background:rgb(112 87 217 / 5%)}
    .kh-workflow .kh-cell-number{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
    .kh-workflow-count{font-size:11px;color:#64748b;margin:6px 0}
    .dark .kh-workflow-header,.dark .kh-workflow-actions{border-color:#354158}.dark .kh-workflow .kh-embed-table-wrap{border-color:#354158}.dark .kh-workflow .kh-embed-table-wrap th{background:#253149;color:#cbd5e1}.dark .kh-workflow-status{background:#25324a;color:#cbd5e1}.dark .kh-workflow[data-status="WAITING_INPUT"] .kh-workflow-status{background:#3c3220;color:#f3ca7e}.dark .kh-workflow[data-status="SUCCEEDED"] .kh-workflow-status{background:#17392f;color:#83dcb1}.dark .kh-workflow-hint,.dark .kh-workflow-count{color:#94a3b8}
    .kh-input-caption{display:flex;align-items:flex-start;gap:8px}
    .kh-workflow-header>strong{flex:1;min-width:0}
    .kh-workflow .kh-workflow-header .kh-workflow-fold{display:grid;place-items:center;flex:0 0 30px;width:30px;height:30px;padding:5px;border:1px solid #d9e1ee;border-radius:8px;background:transparent;color:#7387a9;cursor:pointer}
    .kh-workflow-fold svg{width:16px;height:16px}.kh-workflow .kh-workflow-fold:hover{color:var(--kh-primary);background:color-mix(in srgb,var(--kh-primary) 12%,transparent)}
    .kh-workflow-fold:focus-visible{outline:2px solid var(--kh-primary);outline-offset:2px}
    .dark .kh-workflow .kh-workflow-header .kh-workflow-fold{border-color:#354158;color:#a8b6cd}
    .kh-workflow[data-collapsed="true"]>:not(.kh-workflow-header){display:none!important}
    .kh-workflow[data-collapsed="true"]>.kh-workflow-header{margin-bottom:0;padding-bottom:0;border-bottom:0}
    .kh-input-icon{display:grid;place-items:center;flex:0 0 26px;height:26px;border-radius:8px;background:color-mix(in srgb,var(--kh-primary) 12%,transparent);color:var(--kh-primary)}
    .kh-input-icon svg{width:15px;height:15px}
    .kh-workflow-progress.kh-processing{display:flex;flex-direction:column;gap:18px;padding:28px 8px;color:var(--kh-primary)}
    .kh-processing-graphic{display:flex;align-items:center;gap:10px;width:100%;max-width:300px}
    .kh-processing-source,.kh-processing-core{display:grid;place-items:center;flex:0 0 36px;height:36px;border-radius:11px;background:color-mix(in srgb,var(--kh-primary) 12%,transparent)}
    .kh-processing-source svg{width:19px;height:19px}
    .kh-processing-core{flex-basis:50px;height:50px;border-radius:15px;background:var(--kh-primary);color:#fff;animation:kh-processing-pulse 2s ease-in-out infinite}
    .kh-processing-core svg{width:26px;height:26px}
    .kh-processing-flow{display:flex;flex:1;justify-content:space-around;gap:3px}
    .kh-processing-flow b{width:4px;height:4px;border-radius:2px;background:currentColor;animation:kh-processing-data 1.5s ease-in-out infinite}
    .kh-processing-flow b:nth-child(2){animation-delay:.2s}.kh-processing-flow b:nth-child(3){animation-delay:.4s}
    .kh-processing-copy{display:grid;gap:6px;text-align:center}.kh-processing-copy strong{color:#172033;font-size:14px}.kh-processing-copy>span{color:#64748b;font-size:12px}
    .dark .kh-processing-copy strong{color:#e1e8f5}.dark .kh-processing-copy>span{color:#a8b6cd}
    .dark .kh-input-icon,.dark .kh-processing-graphic{color:color-mix(in srgb,var(--kh-primary) 60%,#fff)}
    @keyframes kh-processing-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.06)}}
    @keyframes kh-processing-data{0%,100%{opacity:.2;transform:translateX(-3px)}50%{opacity:1;transform:translateX(3px)}}
    @media(prefers-reduced-motion:reduce){.kh-processing-core,.kh-processing-flow b{animation:none}}
    @supports selector(::-webkit-scrollbar){
      .kh-embed-root :is(.kh-embed-messages,.kh-embed-table-wrap,.kh-embed-data){scrollbar-width:auto}
      .kh-embed-root :is(.kh-embed-messages,.kh-embed-table-wrap,.kh-embed-data)::-webkit-scrollbar{width:6px;height:6px}
    }
  `;
  const workflowApi = async body => {
    const response=await fetch(`${apiBase}/api/embed/chat`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identityToken:await identityToken(),embedId,sessionId,preview:isPreview,workflowToken,...body})});
    const data=await response.json();if(!response.ok||data.status!=='success')throw new Error(data.message||`HTTP ${response.status}`);return data;
  };
  function decorateWorkflowTable(wrapper,rows,keys) {
    const count=document.createElement('p');count.className='kh-workflow-count';count.textContent=`${rows.length} kết quả`;wrapper.before(count);
    wrapper.querySelectorAll('th').forEach(cell=>cell.scope='col');
    const numeric=keys.map(key=>rows.some(row=>typeof row[key]==='number')&&rows.every(row=>row[key]==null||typeof row[key]==='number'));
    wrapper.querySelectorAll('tbody tr').forEach((line,index)=>line.querySelectorAll('td').forEach((cell,column)=>{if(numeric[column]){cell.className='kh-cell-number';const value=rows[index][keys[column]];if(typeof value==='number')cell.textContent=new Intl.NumberFormat('vi-VN',{maximumFractionDigits:20}).format(value);}}));
  }
  function workflowIcon(kind) {
    const paths={number:'M9 3 7 21M17 3l-2 18M3 9h18M2 15h18',calendar:'M4 5h16v16H4zM8 3v4M16 3v4M4 10h16',toggle:'M8 6h8a6 6 0 0 1 0 12H8A6 6 0 0 1 8 6zM8 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',list:'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1',layers:'m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',text:'M4 5h16M12 5v15M8 20h8',data:'M4 6c0-4 16-4 16 0s-16 4-16 0M4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0',file:'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h6'};
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[kind]||paths.text}"/></svg>`;
  }
  function workflowInput(parent,schema,label,required=true) {
    const group=document.createElement(schema.type==='boolean'?'fieldset':'label');const title=document.createElement(schema.type==='boolean'?'legend':'span');title.textContent=label;group.appendChild(title);parent.appendChild(group);
    title.className='kh-input-caption';
    const kind=schema.enum?'list':schema.type==='boolean'?'toggle':['date','date-time'].includes(schema.format)?'calendar':['integer','number'].includes(schema.type)?'number':schema.type==='array'?'list':schema.type==='object'?'layers':'text';
    const icon=document.createElement('span');icon.className='kh-input-icon';icon.innerHTML=workflowIcon(kind);title.prepend(icon);
    if(schema.type==='boolean') {
      group.className='kh-boolean-field';
      const options=document.createElement('div');options.className='kh-boolean-choices';group.appendChild(options);
      const name=`kh-boolean-${createSessionId()}`;
      for(const value of schema.enum||[true,false]) {
        const card=document.createElement('label');card.className='kh-boolean-choice';
        const input=document.createElement('input');input.type='radio';input.name=name;input.value=String(value);input.required=required;
        const caption=document.createElement('span');caption.textContent=value?'C\u00f3':'Kh\u00f4ng';card.append(input,caption);options.appendChild(card);
      }
      if(required){const hint=document.createElement('span');hint.className='kh-workflow-hint';hint.textContent='B\u1eaft bu\u1ed9c';group.appendChild(hint);}
      return ()=>{const selected=options.querySelector('input:checked');return selected?selected.value==='true':undefined;};
    }
    if(schema.type==='object') {const reads=Object.entries(schema.properties||{}).map(([key,s])=>[key,workflowInput(group,s,s.title||key)]);return ()=>Object.fromEntries(reads.map(([key,read])=>[key,read()]));}
    if(schema.type==='array') {const reads=[];const add=document.createElement('button');add.type='button';add.textContent='Thêm mục';add.onclick=()=>reads.push(workflowInput(group,schema.items,`Mục ${reads.length+1}`));group.appendChild(add);return ()=>reads.map(read=>read());}
    const choices=schema.enum||(schema.type==='boolean'?[true,false]:null);const control=document.createElement(choices?'select':'input');
    if(choices) {control.appendChild(new Option('Chọn…',''));choices.forEach((value,index)=>control.appendChild(new Option(formatDisplayValue(value),String(index))));}
    else {control.type=['number','integer'].includes(schema.type)?'number':schema.format==='date'?'date':'text';if(control.type==='number')control.placeholder='0';if(schema.type==='integer')control.step='1';}
    control.required=required;for(const [key,attr]of [['minimum','min'],['maximum','max'],['minLength','minLength'],['maxLength','maxLength']])if(schema[key]!==undefined)control[attr]=schema[key];if(schema.type==='number')control.step='any';
    group.appendChild(control);const hint=document.createElement('span');hint.className='kh-workflow-hint';hint.textContent=schema.minimum!==undefined&&schema.maximum!==undefined?`Từ ${schema.minimum} đến ${schema.maximum}`:required?'Bắt buộc':'';if(hint.textContent)group.appendChild(hint);return ()=>choices?(control.value===''?undefined:choices[Number(control.value)]):control.value===''?undefined:['number','integer'].includes(schema.type)?Number(control.value):control.value;
  }
  function scheduleWorkflowPoll(node,execution){
    clearTimeout(workflowPollTimers.get(node));workflowPollTimers.delete(node);
    if(!['READY','QUEUED','RUNNING'].includes(execution.status)&&!execution.retryWaitingInput)return;
    const version=conversationVersion;
    workflowPollTimers.set(node,setTimeout(async()=>{
      if(version!==conversationVersion||!node.isConnected||workflowPanels.get(execution.id)!==node)return;
      try{
        const data=await workflowApi({workflowAction:'get',runId:execution.id});
        if(version===conversationVersion&&workflowPanels.get(execution.id)===node)mountWorkflow(node,data.execution);
      }catch{
        if(version===conversationVersion&&node.isConnected)scheduleWorkflowPoll(node,execution);
      }
    },1500));
  }
  function mountWorkflow(node,execution) {
    if(window.ChatStream?.holdWorkflowUpdate(node,execution)){
      const previous=workflowExecutions.get(execution.id);
      if(!previous||execution.revision>=previous.revision)workflowExecutions.set(execution.id,execution);
      scheduleWorkflowPoll(node,workflowExecutions.get(execution.id)||execution);
      return;
    }
    messageResizeObserver.observe(node);
    if(execution.id) {
      const previous=workflowPanels.get(execution.id);
      if(previous&&previous!==node&&previous.isConnected) {
        if(previous.compareDocumentPosition(node)&Node.DOCUMENT_POSITION_FOLLOWING) {
          previous.replaceChildren();previous.dataset.workflowArchived='true';
          previous.classList.remove('kh-workflow-processing');previous.setAttribute('aria-busy','false');
          const notice=document.createElement('span');notice.textContent='Tác vụ này được tiếp tục ở tin nhắn mới hơn. ';
          const link=document.createElement('button');link.type='button';link.textContent='Đến form hiện tại';link.onclick=()=>workflowPanels.get(execution.id)?.scrollIntoView({block:'center',behavior:'smooth'});
          previous.append(notice,link);
        } else return;
      }
      workflowPanels.set(execution.id,node);delete node.dataset.workflowArchived;
      const previousStatus = workflowExecutions.get(execution.id)?.status;
      workflowExecutions.set(execution.id,execution);
      updateToggleStatus(previousStatus !== execution.status && !['READY','RUNNING','QUEUED'].includes(execution.status));
    }
    if(execution.id&&!workflowRuns.includes(execution.id)){workflowRuns.push(execution.id);workflowRuns=workflowRuns.slice(-20);saveWorkflow();}
    node.replaceChildren();node.classList.add('kh-workflow');node.dataset.status=execution.status;const heading=document.createElement('strong');const states={READY:'Đang chờ chạy',RUNNING:'Đang xử lý',WAITING_INPUT:'Chờ bổ sung',SUCCEEDED:'Hoàn thành',FAILED:'Không thành công',CANCELLED:'Đã hủy',NEEDS_REVIEW:'Cần kiểm tra'};heading.textContent=execution.name||'Chọn nghiệp vụ';const header=document.createElement('div');header.className='kh-workflow-header';const badge=document.createElement('span');badge.className='kh-workflow-status';badge.textContent=states[execution.status]||execution.status;header.append(heading,badge);node.appendChild(header);
    const processing=['READY','RUNNING','QUEUED'].includes(execution.status);
    const fold=document.createElement('button');fold.type='button';fold.className='kh-workflow-fold';
    const updateFold=()=>{const collapsed=node.dataset.collapsed==='true';fold.setAttribute('aria-expanded',String(!collapsed));fold.setAttribute('aria-label',collapsed?'Mở rộng nghiệp vụ':'Thu gọn nghiệp vụ');fold.title=collapsed?'Mở rộng':'Thu gọn';fold.innerHTML=`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="${collapsed?'m6 9 6 6 6-6':'m6 15 6-6 6 6'}"/></svg>`;};
    fold.onclick=()=>{node.dataset.collapsed=String(node.dataset.collapsed!=='true');updateFold();};updateFold();header.appendChild(fold);
    node.classList.toggle('kh-workflow-processing',processing);node.setAttribute('aria-busy',String(processing));
    if(processing){
      heading.textContent=execution.name||'Xử lý nghiệp vụ';heading.className='kh-workflow-title';
      const progress=document.createElement('div');progress.className='kh-workflow-progress';progress.setAttribute('role','status');
      progress.classList.add('kh-processing');
      progress.innerHTML=`<div class="kh-processing-graphic" aria-hidden="true"><span class="kh-processing-source">${workflowIcon('data')}</span><span class="kh-processing-flow"><b></b><b></b><b></b></span><span class="kh-processing-core">${workflowIcon('layers')}</span><span class="kh-processing-flow"><b></b><b></b><b></b></span><span class="kh-processing-source">${workflowIcon('file')}</span></div><div class="kh-processing-copy"><strong>Đang xử lý thông tin</strong><span>Kết quả sẽ hiển thị khi hoàn tất.</span></div>`;node.appendChild(progress);
    }
    const actions=document.createElement('div');actions.className='kh-workflow-actions';
    const action=(text,body,primary=false)=>{
      const button=document.createElement('button');button.type='button';button.textContent=text;if(primary)button.className='primary';
      button.onclick=async()=>{
        if(button.disabled)return;
        const version=conversationVersion,originalText=button.textContent;let pending,form;
        button.disabled=true;
        try{
          if(typeof body==='function')form=node.querySelector('form');
          const payload=typeof body==='function'?body():body;
          if(payload.workflowAction==='inputs'){
            form=node.querySelector('form');form.querySelector('.workflow-input-error')?.remove();
            const ui=await streamApi();if(version!==conversationVersion||!node.isConnected)return;
            // Capture the enabled state before the shared helper locks controls.
            button.disabled=false;pending=ui.beginWorkflowSubmission(node,form,button,execution);button.disabled=true;
          }else if(payload.parentRunId)button.textContent='Đang mở form…';
          const data=await workflowApi(payload);pending?.received();
          if(version!==conversationVersion||!node.isConnected){pending?.release();return;}
          if(payload.workflowAction==='create'){
            if(payload.parentRunId)mountWorkflow(node,{...execution,retryRunId:data.execution.id,retryWaitingInput:data.execution.status==='WAITING_INPUT'});
            const next=append('','ai');mountWorkflow(next,data.execution);follower?.release();next.scrollIntoView({block:'start',behavior:'smooth'});next.querySelector('input,select,textarea')?.focus({preventScroll:true});
          }else mountWorkflow(node,data.execution);
        }catch(e){
          pending?.release();
          if(version===conversationVersion){
            if(form&&node.contains(form)){const error=document.createElement('p');error.className='workflow-input-error';error.setAttribute('role','alert');error.textContent=e.message;form.appendChild(error);}
            else append(escapeHtml(e.message),'ai','kh-embed-error');
          }
        }finally{if(!pending){button.disabled=false;button.textContent=originalText;}}
      };actions.appendChild(button);return button;
    };
    if(execution.status==='SELECT_TEMPLATE')for(const candidate of execution.candidates||[])action(candidate.name,{workflowAction:'create',templateId:candidate.id,requestId:createSessionId()});
    if(execution.status==='WAITING_INPUT'){const form=document.createElement('form');form.className='kh-workflow-form';node.appendChild(form);const reads=(execution.missingInputs||[]).map(slot=>[slot.key,workflowInput(form,slot.schema,slot.ask||slot.label,slot.required!==false)]);const submit=action('Bổ sung và tiếp tục',()=>{if(!form.reportValidity())throw new Error('Vui lòng hoàn thiện thông tin bắt buộc.');return {workflowAction:'inputs',runId:execution.id,revision:execution.revision,inputs:Object.fromEntries(reads.map(([key,read])=>[key,read()]))};},true);form.onsubmit=event=>{event.preventDefault();submit.click();};}
    for(const [key,value] of Object.entries(execution.result||{})){
      if(key==='empty'&&typeof value==='boolean')continue;
      const title=document.createElement('h4');title.textContent=execution.presentation?.labels?.[key]||key;node.appendChild(title);
      if(value?.kind==='bar-chart'&&Array.isArray(value.points)){const wrapper=document.createElement('div');wrapper.innerHTML=renderEmbedChart(value);node.appendChild(wrapper);continue;}
      if(Array.isArray(value)&&value.every(row=>row&&typeof row==='object')){const keys=execution.presentation?.columns?.[key]||[...new Set(value.flatMap(row=>Object.keys(row)))];const wrapper=document.createElement('div');wrapper.className='kh-embed-table-wrap';wrapper.innerHTML=value.length?`<table><thead><tr>${keys.map(column=>`<th>${escapeHtml(execution.presentation?.labels?.[`${key}.${column}`]||column)}</th>`).join('')}</tr></thead><tbody>${value.map(row=>`<tr>${keys.map(column=>`<td>${escapeHtml(formatDisplayValue(row[column],column))}</td>`).join('')}</tr>`).join('')}</tbody></table>`:escapeHtml(execution.presentation?.emptyText||'Không có dữ liệu.');node.appendChild(wrapper);decorateWorkflowTable(wrapper,value,keys);}
      else {const text=document.createElement('span');text.textContent=formatDisplayValue(value);node.appendChild(text);}
    }
    if(execution.error){const text=document.createElement('p');text.textContent=execution.error;node.appendChild(text);}
    for(const artifact of execution.artifacts||[]) {
      const download=document.createElement('button');download.type='button';download.className='kh-workflow-download';download.title=`Tải ${artifact.filename}`;download.setAttribute('aria-label',download.title);
      download.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/></svg>';
      download.onclick=async()=>{
        download.disabled=true;
        try {
          const response=await fetch(`${apiBase}/api/embed/chat`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identityToken:await identityToken(),embedId,sessionId,preview:isPreview,workflowToken,workflowAction:'artifact',runId:execution.id,artifactId:artifact.id})});
          if(!response.ok){const error=await response.json();throw new Error(error.message||'Không tải được file.');}
          const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');link.href=url;link.download=artifact.filename;document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
        }catch(error){append(escapeHtml(error.message),'ai','kh-embed-error');}finally{download.disabled=false;}
      };
      const filename=[...node.children].find(child=>child.tagName==='SPAN'&&child.textContent===artifact.filename);
      const row=document.createElement('div');row.className='kh-workflow-file';
      if(filename){filename.before(row);filename.className='kh-workflow-file-name';row.appendChild(filename);}
      else{const name=document.createElement('span');name.className='kh-workflow-file-name';name.textContent=artifact.filename;row.appendChild(name);node.appendChild(row);}
      row.appendChild(download);
    }
    if(['SUCCEEDED','FAILED','CANCELLED'].includes(execution.status)&&!execution.retryRunId&&!execution.retrySuperseded){const retry=action('Làm lại',{workflowAction:'create',templateId:execution.templateId,requestId:createSessionId(),parentRunId:execution.id});retry.disabled=Boolean(execution.retryWaitingInput);if(retry.disabled)retry.title='Hoàn thiện form làm lại để tiếp tục.';}
    else if(execution.id&&!['SUCCEEDED','FAILED','CANCELLED'].includes(execution.status))action('Hủy tác vụ',{workflowAction:'cancel',runId:execution.id,revision:execution.revision});
    node.appendChild(actions);
    follower?.sync();
    if(execution.parentRunId){const parent=workflowExecutions.get(execution.parentRunId),parentNode=workflowPanels.get(execution.parentRunId);if(parent&&parentNode?.isConnected&&parent.retryRunId===execution.id&&parent.retryWaitingInput!==(execution.status==='WAITING_INPUT'))mountWorkflow(parentNode,{...parent,retryWaitingInput:execution.status==='WAITING_INPUT'});}
    scheduleWorkflowPoll(node,execution);
  }
  // Keep host-page keyboard shortcuts (Space, arrows, etc.) away from chat input.
  // Do not preventDefault here: the input must retain its native text behavior.
  ['keydown', 'keypress', 'keyup', 'beforeinput', 'input'].forEach(eventName => {
    input.addEventListener(eventName, event => event.stopPropagation());
  });
  // The greeting types itself out when it is first seen: when the panel opens, or in a new
  // conversation. Rendered while the panel is closed it waits (data-pending) for the panel to open.
  // A conversation brought back after a page change, or reduced motion, shows it at once.
  let welcomeTimer = null;
  const pendingWelcome = () => messages.querySelector('.kh-embed-welcome [data-pending]');
  const finishWelcome = () => {
    clearInterval(welcomeTimer);
    const node = pendingWelcome() || messages.querySelector('.kh-embed-welcome [data-typing]');
    if (!node) return;
    node.removeAttribute('data-pending'); node.removeAttribute('data-typing');
    node.textContent = greeting;
  };
  const typeWelcome = () => {
    const node = pendingWelcome();
    if (!node || !root.classList.contains('open')) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return finishWelcome();
    node.removeAttribute('data-pending'); node.setAttribute('data-typing', '');
    const words = greeting.split(/(\s+)/);
    let shown = 0;
    clearInterval(welcomeTimer);
    welcomeTimer = setInterval(() => {
      if (!node.isConnected) return clearInterval(welcomeTimer);
      shown += 2; // a word and the space after it
      node.textContent = words.slice(0, shown).join('');
      if (shown >= words.length) finishWelcome();
    }, 45);
  };
  const renderWelcome = () => {
    clearInterval(welcomeTimer);
    messages.innerHTML = `<div class="kh-embed-welcome"><span class="kh-embed-mini-avatar">${botIcon}</span><div class="kh-embed-message ai" data-pending aria-label="${escapeHtml(greeting)}"></div></div>`;
    typeWelcome();
  };
  const resetConversation = () => {
    conversationVersion++;
    activeRequest?.abort(); activeRequest = null;
    history.splice(0, history.length); sessionId = createSessionId();
    workflowToken='';workflowRuns=[];workflowPanels.clear();workflowExecutions.clear();messageResizeObserver.disconnect();saveWorkflow();
    unreadResult = false; updateToggleStatus();
    input.value = ''; input.disabled = false; sendButton.disabled = false;
    pendingAttachments=[];renderFilePreview();
    forgetIntegrationState();
    renderWelcome(); toEnd(true); input.focus();
  };
  renderWelcome();
  // Restored workflow runs follow the greeting: it is shown whole, not typed above them.
  if(workflowToken) finishWelcome();
  if(workflowToken) {
    const version=conversationVersion;
    const savedRuns=[...new Set(workflowRuns)].map(runId=>({runId,node:append('Đang tải tác vụ đã lưu…','ai')}));
    (async()=>{
      for(const {runId,node} of savedRuns){
        if(version!==conversationVersion||!node.isConnected)return;
        try{const data=await workflowApi({workflowAction:'get',runId});if(version!==conversationVersion||!node.isConnected)return;mountWorkflow(node,data.execution);}
        catch(error){if(version!==conversationVersion||!node.isConnected)return;node.textContent=error.message==='DATA_CONFLICT'?'Chưa tải được tác vụ do dữ liệu đang cập nhật. Vui lòng thử lại.':error.message;}
      }
    })();
  }
  // "Page chat" mode, chosen in the admin's embed settings: the panel shows the chat client
  // (/chat) in a frame instead of the built-in chat, and visitors sign in with their
  // KnowledgeHub account there. The server sends the mode with each presence check.
  const embedModeKey = `knowledgehub-embed-mode:${apiBase}:${embedId}`;
  let pageMode = false;
  style.textContent += `
    .kh-embed-frame{display:none;flex:1;width:100%;min-height:0;border:0;background:#fff}.kh-embed-root.dark .kh-embed-frame{background:#111827}
    .kh-embed-root.page-mode .kh-embed-frame{display:block}
    .kh-embed-frame-loading{display:none}.kh-embed-root.page-mode .kh-embed-frame-loading{position:absolute;inset:64px 0 0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:inherit;color:#64748b;font:500 13px/1.4 var(--kh-font);z-index:1}.kh-embed-frame-loading span{width:28px;height:28px;border:3px solid rgba(99,102,241,.2);border-top-color:var(--kh-color,#4f46e5);border-radius:50%;animation:kh-frame-spin .8s linear infinite}@keyframes kh-frame-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.kh-embed-frame-loading span{animation:none}}
    .kh-embed-newtab{display:none;place-items:center;width:32px;height:32px;border-radius:9px;color:#fff;background:rgba(255,255,255,.1)}.kh-embed-newtab:hover{background:rgba(255,255,255,.2)}.kh-embed-newtab svg{width:17px;height:17px}.kh-embed-root.page-mode .kh-embed-newtab{display:grid}
    .kh-embed-root.page-mode :is(.kh-embed-messages,.kh-embed-footer,.kh-embed-reset,.kh-scroll-activity){display:none!important}
    .kh-embed-root.page-mode .kh-embed-panel{width:min(440px,calc(100vw - 32px));height:min(680px,calc(100vh - var(--kh-launcher-bottom,22px) - 83px));height:min(680px,calc(100dvh - var(--kh-launcher-bottom,22px) - 83px))}
    .kh-embed-root.page-mode.expanded .kh-embed-panel{width:min(1240px,calc(100vw - 32px));height:min(880px,calc(100dvh - 32px))}
    @media(max-width:520px){.kh-embed-root.page-mode .kh-embed-panel{width:calc(100vw - 24px);height:calc(100dvh - var(--kh-launcher-bottom,12px) - 82px)}.kh-embed-root.page-mode.expanded .kh-embed-panel{height:calc(100dvh - 24px)}}
  `;
  // Skin: solid header with the logo on a white tile, chat bubbles with a small avatar beside each
  // answer, a rounded input with a round send button, and a launcher in the same colour.
  // Added last so it wins over the earlier rules of the same weight.
  style.textContent += `
    .kh-embed-root{--kh-logo:url(${JSON.stringify(apiBase + '/favicon.svg')});--kh-ink:#1f2937;--kh-soft:#f1f3f7;--kh-tint:color-mix(in srgb,var(--kh-primary) 10%,#fff)}
    .kh-embed-root.dark{--kh-ink:#e5e7eb;--kh-soft:#1f2937;--kh-tint:color-mix(in srgb,var(--kh-primary) 22%,#111827)}
    .kh-embed-root .kh-embed-toggle{background:radial-gradient(120% 120% at 30% 18%,color-mix(in srgb,var(--kh-primary) 70%,#fff),var(--kh-primary) 55%,color-mix(in srgb,var(--kh-primary) 84%,#000));box-shadow:0 0 0 7px color-mix(in srgb,var(--kh-primary) 13%,transparent),0 12px 28px color-mix(in srgb,var(--kh-primary) 40%,transparent),inset 0 1px rgba(255,255,255,.28)}
    .kh-embed-root .kh-embed-toggle:hover{transform:translateY(-2px);box-shadow:0 0 0 9px color-mix(in srgb,var(--kh-primary) 16%,transparent),0 16px 34px color-mix(in srgb,var(--kh-primary) 46%,transparent),inset 0 1px rgba(255,255,255,.28)}
    .kh-embed-root .kh-embed-toggle svg{width:24px;height:24px;stroke-width:1.9}
    .kh-embed-root.open .kh-embed-toggle .kh-icon-close svg{animation:kh-toggle-turn .22s ease}
    @keyframes kh-toggle-turn{from{transform:rotate(-90deg) scale(.6);opacity:0}}
    .kh-embed-root .kh-embed-panel{border:1px solid rgba(15,23,42,.08);border-radius:22px;box-shadow:0 24px 60px rgba(15,23,42,.18),0 4px 14px rgba(15,23,42,.06)}
    .kh-embed-root .kh-embed-head{gap:12px;padding:14px 14px 14px 16px;background:linear-gradient(135deg,color-mix(in srgb,var(--kh-primary) 88%,#fff),var(--kh-primary) 55%,color-mix(in srgb,var(--kh-primary) 86%,#1e1b4b))}
    .kh-embed-root .kh-embed-head::after{display:none}
    .kh-embed-root .kh-embed-avatar,.kh-embed-root .kh-embed-avatar:has(.kh-embed-logo){position:relative;width:33px;height:33px;padding:0;border:0;border-radius:10px;background:transparent;box-shadow:0 2px 8px rgba(15,23,42,.16)}
    .kh-embed-root .kh-embed-logo{width:33px;height:33px;border-radius:10px}
    .kh-embed-root .kh-embed-avatar::after{content:"";position:absolute;right:-4px;bottom:-4px;width:11px;height:11px;border:2px solid var(--kh-primary);border-radius:50%;background:#22c55e}
    .kh-embed-root .kh-embed-identity strong{font-size:15px;font-weight:700;letter-spacing:-.01em}
    .kh-embed-root .kh-embed-status{margin-top:2px;color:rgba(255,255,255,.82);font-size:11.5px}.kh-embed-root .kh-embed-status::before{display:none}
    .kh-embed-root .kh-embed-head-actions{gap:2px;margin-right:-5px}
    .kh-embed-root :is(.kh-embed-expand,.kh-embed-reset,.kh-embed-close,.kh-embed-newtab){width:32px;height:32px;border:0;border-radius:8px;background:transparent;opacity:.88;transition:background .15s,opacity .15s}
    .kh-embed-root :is(.kh-embed-expand,.kh-embed-reset,.kh-embed-close,.kh-embed-newtab):is(:hover,:focus-visible){background:rgba(255,255,255,.18);opacity:1}
    .kh-embed-root :is(.kh-embed-expand,.kh-embed-reset,.kh-embed-close,.kh-embed-newtab):active{background:rgba(255,255,255,.28)}
    .kh-embed-root :is(.kh-embed-expand,.kh-embed-reset,.kh-embed-close,.kh-embed-newtab) svg{width:20px;height:20px;stroke-width:1.9}
    @media(pointer:coarse){.kh-embed-root :is(.kh-embed-expand,.kh-embed-reset,.kh-embed-close,.kh-embed-newtab){width:40px;height:40px}}
    .kh-embed-root .kh-embed-messages{padding:18px 16px 8px;background:#fff}
    .kh-embed-root .kh-embed-message.user{max-width:82%;margin-bottom:14px;padding:10px 14px;border:0;border-radius:18px 18px 6px 18px;background:var(--kh-primary);color:#fff;font-size:13px;line-height:1.5;box-shadow:0 4px 12px color-mix(in srgb,var(--kh-primary) 22%,transparent)}
    .kh-embed-root.dark .kh-embed-message.user{border:0;background:var(--kh-primary);color:#fff;box-shadow:none}
    .kh-embed-root .kh-embed-message.ai:not(.kh-workflow){position:relative;width:fit-content;max-width:calc(100% - 36px);margin:0 0 12px 36px;padding:11px 14px;border:0;border-radius:6px 18px 18px 18px;background:var(--kh-soft);color:var(--kh-ink);font-size:13px;line-height:1.6;box-shadow:none}
    .kh-embed-root .kh-embed-message.ai:not(.kh-workflow)::before{content:"";position:absolute;left:-36px;top:0;width:26px;height:26px;border-radius:8px;background:var(--kh-tint) var(--kh-logo) center/17px no-repeat}
    .kh-embed-root .kh-embed-message.ai.kh-embed-has-table{width:calc(100% - 36px)}
    .kh-embed-root .kh-embed-message.ai.kh-embed-thinking{width:300px;max-width:calc(100% - 36px);overflow:visible}.kh-embed-root .kh-embed-message.ai.kh-embed-thinking.has-answer-preview{width:fit-content}
    .kh-embed-root .kh-embed-message.ai.kh-embed-error{border:1px solid}
    .kh-embed-root .kh-embed-message.ai code{background:#fff}.kh-embed-root.dark .kh-embed-message.ai code{background:#111827}
    .kh-embed-root .kh-embed-message.kh-workflow{margin-left:36px;font-size:13px}
    .kh-embed-root :is(.kh-embed-table-wrap,.kh-embed-data) :is(table,th,td){font-size:13px}
    .kh-embed-root .kh-embed-welcome{display:block;margin-bottom:12px}.kh-embed-root .kh-embed-welcome .kh-embed-mini-avatar{display:none}
    .kh-embed-root .kh-embed-answer-actions{margin:-6px 0 12px 36px}
    .kh-embed-root .kh-host-actions{gap:6px;margin-top:10px}
    .kh-embed-root .kh-host-action{min-height:32px;padding:6px 10px 6px 14px;font-size:12.5px}
    .kh-embed-root .kh-host-action:not(.is-applied){border-color:color-mix(in srgb,var(--kh-primary) 20%,transparent);background:#fff}
    .kh-embed-root .kh-host-action:not(.is-applied):hover{border-color:var(--kh-primary);background:var(--kh-tint)}
    .kh-embed-root .kh-embed-footer{padding:8px 14px 10px;border-top:0;background:#fff}
    .kh-embed-root .kh-embed-form{gap:6px;padding:5px 5px 5px 16px;border:1px solid #e5e7eb;border-radius:999px;background:var(--kh-soft)}
    .kh-embed-root .kh-embed-form:has(.kh-embed-attach){padding-left:8px}
    .kh-embed-root .kh-embed-form:focus-within{border-color:color-mix(in srgb,var(--kh-primary) 45%,transparent);background:#fff;box-shadow:0 0 0 3px color-mix(in srgb,var(--kh-primary) 12%,transparent)}
    .kh-embed-root .kh-embed-input{height:34px;color:var(--kh-ink);font-size:13px}
    .kh-embed-root .kh-embed-send{flex:0 0 34px;width:34px;height:34px;border-radius:50%;box-shadow:0 3px 8px color-mix(in srgb,var(--kh-primary) 32%,transparent);transition:transform .15s,filter .15s}
    .kh-embed-root .kh-embed-send:hover:not(:disabled){transform:translateY(-1px);filter:brightness(1.06)}
    .kh-embed-root .kh-embed-send svg{width:17px;height:17px;stroke-width:2.2}
    .kh-embed-root .kh-embed-brand{padding-top:6px;font-size:10px}
    .kh-embed-root.dark .kh-embed-panel{border-color:#273244;background:#111827}
    .kh-embed-root.dark .kh-embed-head{background:linear-gradient(135deg,color-mix(in srgb,var(--kh-primary) 82%,#111827),color-mix(in srgb,var(--kh-primary) 62%,#0b1020))}
    .kh-embed-root.dark .kh-embed-footer{background:#111827}
    .kh-embed-root.dark .kh-embed-form{border-color:#374151;background:var(--kh-soft)}.kh-embed-root.dark .kh-embed-form:focus-within{background:#1f2937}
    .kh-embed-root.dark .kh-host-action:not(.is-applied){background:#1f2937}
    @media(max-width:700px){.kh-embed-root .kh-embed-send{flex-basis:40px;width:40px;height:40px}.kh-embed-root .kh-embed-input{font-size:16px}}
  `;
  function mountChatFrame() {
    if (root.querySelector('.kh-embed-frame')) return;
    const frame = document.createElement('iframe');
    frame.className = 'kh-embed-frame';
    frame.title = title;
    frame.allow = 'microphone; clipboard-write';
    const loading = document.createElement('div');
    loading.className = 'kh-embed-frame-loading'; loading.setAttribute('role', 'status');
    loading.innerHTML = '<span aria-hidden="true"></span>Đang mở trò chuyện…';
    const ready = event => {
      if (event.source !== frame.contentWindow || event.origin !== new URL(apiBase || location.origin, location.href).origin || event.data?.type !== 'kh-chat-ready') return;
      loading.remove();
      window.removeEventListener('message', ready);
    };
    window.addEventListener('message', ready);
    frame.addEventListener('load', () => { loading.remove(); window.removeEventListener('message', ready); }, { once: true });
    frame.src = apiBase + '/chat?embed=' + encodeURIComponent(embedId);
    messages.before(frame);
    frame.before(loading);
  }
  function applyEmbedMode(mode) {
    try { sessionStorage.setItem(embedModeKey, mode); } catch (_) {}
    if ((mode === 'page') === pageMode) return;
    pageMode = mode === 'page';
    root.classList.toggle('page-mode', pageMode);
    if (pageMode) mountChatFrame();
  }
  try { if (!integration && sessionStorage.getItem(embedModeKey) === 'page') applyEmbedMode('page'); } catch (_) {}
  // Start loading the chat page as soon as the visitor reaches for the button.
  const preloadChatFrame = () => { if (pageMode) mountChatFrame(); };
  for (const type of ['pointerenter', 'focus', 'touchstart']) toggleButton.addEventListener(type, preloadChatFrame, { passive: true });
  toggleButton.onclick = () => {
    root.classList.toggle('open');
    const isOpen = root.classList.contains('open');
    toggleButton.setAttribute('aria-label', isOpen ? 'Đóng trợ lý AI' : 'Mở trợ lý AI');
    updateToggleStatus();
    if (isOpen && pageMode) mountChatFrame();
    else if (isOpen) { typeWelcome(); followMessages(); setTimeout(() => input.focus(), 50); }
    writeIntegrationState({ open: isOpen });
  };
  root.querySelector('.kh-embed-close').onclick = () => { root.classList.remove('open'); updateToggleStatus(); toggleButton.focus(); writeIntegrationState({ open: false }); };
  root.querySelector('.kh-embed-reset').onclick = resetConversation;
  const expandButton = root.querySelector('.kh-embed-expand');
  const dragHeader = root.querySelector('.kh-embed-head');
  const dragPanel = root.querySelector('.kh-embed-panel');
  let dragState = null;
  function placeExpandedPanel(left, top) {
    const rect = dragPanel.getBoundingClientRect();
    const margin = 8;
    const x = Math.max(margin, Math.min(left, window.innerWidth - rect.width - margin));
    const y = Math.max(margin, Math.min(top, window.innerHeight - rect.height - margin));
    root.style.setProperty('--kh-drag-left', `${x}px`);
    root.style.setProperty('--kh-drag-top', `${y}px`);
    root.classList.add('dragged');
  }
  function clampExpandedPosition() {
    if (!root.classList.contains('expanded') || !root.classList.contains('dragged')) return;
    const rect = dragPanel.getBoundingClientRect();
    placeExpandedPanel(rect.left, rect.top);
  }
  function stopDragging() {
    const pointerId = dragState?.pointerId;
    dragState = null;
    root.classList.remove('dragging');
    if (pointerId != null && dragHeader.hasPointerCapture(pointerId)) dragHeader.releasePointerCapture(pointerId);
  }
  dragHeader.addEventListener('pointerdown', event => {
    if (!root.classList.contains('expanded') || !event.isPrimary || event.button !== 0
      || event.target.closest('button,a,input,select,textarea')) return;
    const rect = dragPanel.getBoundingClientRect();
    dragState = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
    placeExpandedPanel(rect.left, rect.top);
    root.classList.add('dragging');
    dragHeader.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  dragHeader.addEventListener('pointermove', event => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    placeExpandedPanel(dragState.left + event.clientX - dragState.x, dragState.top + event.clientY - dragState.y);
  });
  dragHeader.addEventListener('pointerup', stopDragging);
  dragHeader.addEventListener('pointercancel', stopDragging);
  dragHeader.addEventListener('lostpointercapture', stopDragging);
  window.addEventListener('resize', clampExpandedPosition);
  function setExpanded(expanded) {
    stopDragging();
    if (!expanded) {
      root.classList.remove('dragged');
      root.style.removeProperty('--kh-drag-left');
      root.style.removeProperty('--kh-drag-top');
    }
    root.classList.toggle('expanded', expanded);
    const label = expanded ? 'Thu gọn khung chat' : 'Mở rộng khung chat';
    expandButton.setAttribute('aria-pressed', String(expanded));
    expandButton.setAttribute('aria-label', label);
    expandButton.title = label;
    expandButton.innerHTML = expanded ? collapseIcon : expandIcon;
    if (following()) requestAnimationFrame(() => toEnd(true));
  }
  setExpanded(false);
  expandButton.onclick = () => setExpanded(!root.classList.contains('expanded'));
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && chartZoom) { event.preventDefault(); event.stopPropagation(); closeChartZoom(); return; }
    if (event.key === 'Escape' && root.classList.contains('expanded')) {
      event.preventDefault(); event.stopPropagation(); setExpanded(false); expandButton.focus();
    }
  });
  // Large view of one chart: a copy of its card over a dimmed page; Esc, the close button or the backdrop closes it.
  let chartZoom = null, chartZoomOpener = null;
  const closeChartZoom = () => {
    if (!chartZoom) return;
    chartZoom.remove(); chartZoom = null;
    chartZoomOpener?.focus(); chartZoomOpener = null;
  };
  const openChartZoom = button => {
    const card = button.closest('.kh-embed-chart'); if (!card) return;
    closeChartZoom();
    const copy = card.cloneNode(true), close = copy.querySelector('[data-kh-chart-zoom]'); copy.querySelector('.kh-chart-tip')?.remove();
    close.removeAttribute('data-kh-chart-zoom'); close.setAttribute('data-kh-chart-zoom-close', '');
    close.setAttribute('aria-label', 'Đóng'); close.title = 'Đóng (Esc)'; close.textContent = '×';
    chartZoom = document.createElement('div');
    chartZoom.className = 'kh-chart-zoom'; chartZoom.setAttribute('role', 'dialog'); chartZoom.setAttribute('aria-modal', 'true');
    chartZoom.setAttribute('aria-label', copy.querySelector('strong')?.textContent || 'Biểu đồ');
    chartZoom.appendChild(copy); root.appendChild(chartZoom);
    chartZoomOpener = button; close.focus();
  };
  // A small card with the numbers of the bar or point under the pointer, inside its chart card.
  const hideChartTip = card => card?.querySelector('.kh-chart-tip')?.remove();
  const showChartTip = mark => {
    const card = mark.closest('.kh-embed-chart'); if (!card) return;
    let tip = card.querySelector('.kh-chart-tip');
    if (!tip) { tip = document.createElement('div'); tip.className = 'kh-chart-tip'; tip.setAttribute('role', 'status'); card.appendChild(tip); }
    const { khTipLabel: label, khTipValue: value, khTipSeries: series } = mark.dataset;
    tip.innerHTML = `<b>${escapeHtml(label)}</b><span><i style="background:${escapeHtml(mark.getAttribute('fill') || '#6366f1')}"></i>${series ? `${escapeHtml(series)}: ` : ''}<strong>${escapeHtml(value)}</strong></span>`;
    const box = mark.getBoundingClientRect(), frame = card.getBoundingClientRect();
    const half = tip.offsetWidth / 2 + 6;
    const x = Math.min(Math.max(box.left + box.width / 2 - frame.left, half), frame.width - half);
    tip.style.left = `${x}px`; tip.style.top = `${Math.max(box.top - frame.top, tip.offsetHeight + 14)}px`;
  };
  root.addEventListener('pointerover', event => {
    const mark = event.target.closest?.('[data-kh-tip-label]');
    if (mark) showChartTip(mark);
  });
  root.addEventListener('pointerout', event => {
    const mark = event.target.closest?.('[data-kh-tip-label]');
    if (mark && !mark.contains(event.relatedTarget)) hideChartTip(mark.closest('.kh-embed-chart'));
  });
  root.addEventListener('click', event => {
    const mark = event.target.closest('[data-kh-tip-label]');
    if (mark) showChartTip(mark);
  });
  root.addEventListener('click', event => {
    const open = event.target.closest('[data-kh-chart-zoom]');
    if (open) { event.preventDefault(); openChartZoom(open); return; }
    if (chartZoom && (event.target === chartZoom || event.target.closest('[data-kh-chart-zoom-close]'))) { event.preventDefault(); closeChartZoom(); }
  });
  root.addEventListener('click', async event => {
    const button = event.target.closest('[data-kh-export]'); if (!button) return;
    event.preventDefault(); button.disabled = true;
    try {
      // Integration mode: the file is fetched with the access token of the signed-in host user.
      const response = integration
        ? await integrationFetch('export', { filename: button.dataset.khExport })
        : await fetch(`${apiBase}/api/embed/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identityToken:await identityToken(), embedId, sessionId, workflowToken, workflowAction: 'export_artifact', filename: button.dataset.khExport, preview: isPreview }) });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(integration && ![404, 413].includes(response.status) ? 'Không tải được file. Vui lòng thử lại.' : error.message || 'Không tải được file.');
      }
      const url = URL.createObjectURL(await response.blob()), link = document.createElement('a');
      link.href = url; link.download = button.dataset.khExport; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { append(escapeHtml(isUnreachable(error) ? UNREACHABLE_ERROR : error.message), 'ai', 'kh-embed-error'); }
    finally { button.disabled = false; }
  });
  function animateThinkingOrb(canvas) {
    const ctx = canvas?.getContext('2d');
    if (!ctx) return () => {};
    let frame = null, stopped = false;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    function draw() {
      if (stopped || !canvas.isConnected) return;
      const now = reduced ? 0 : Date.now() * 0.001;
      const cx = canvas.width / 2, cy = canvas.height / 2, radius = Math.min(cx, cy) - 2;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const points = [];
      for (let i = 0; i < 40; i++) {
        const phi = Math.acos(1 - 2 * (i + 0.5) / 40);
        const theta = Math.PI * (1 + Math.sqrt(5)) * (i + 0.5);
        const r = radius * (1 + 0.18 * Math.sin(phi * 2.5 + now * 3.5) * Math.cos(theta * 1.5 + now * 2.5));
        const x = r * Math.sin(phi) * Math.cos(theta), y = r * Math.sin(phi) * Math.sin(theta), z = r * Math.cos(phi);
        const x1 = x * Math.cos(now * 1.2) - z * Math.sin(now * 1.2);
        const z1 = x * Math.sin(now * 1.2) + z * Math.cos(now * 1.2);
        points.push({ x: x1, y: y * Math.cos(now * 0.7) - z1 * Math.sin(now * 0.7), z: y * Math.sin(now * 0.7) + z1 * Math.cos(now * 0.7) });
      }
      points.sort((a, b) => a.z - b.z);
      for (const p of points) {
        const depth = (p.z + radius * 1.2) / (radius * 2.4);
        ctx.beginPath();
        ctx.arc(cx + p.x, cy + p.y, 0.7 + 1.3 * depth, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${Math.floor(139 - 40 * depth)},${Math.floor(92 + 10 * depth)},${Math.floor(246 - 5 * depth)},${0.25 + 0.75 * depth})`;
        ctx.fill();
      }
      if (!reduced) frame = requestAnimationFrame(draw);
    }
    frame = requestAnimationFrame(draw);
    return () => { stopped = true; if (frame !== null) cancelAnimationFrame(frame); };
  }

  async function readChatResponse(response, onProgress, onAnswer) {
    return (await streamApi()).read(response,{onProgress,onAnswer});
  }

  // The choice shows at once; it reverts if the server does not save it.
  function addFeedbackButtons(actions, auditId) {
    const thumb = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3l4-7a2 2 0 0 1 2 2v5h5a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 17.6 21H7"/></svg>';
    actions.insertAdjacentHTML('beforeend', `<button type="button" data-rating="like" title="Hữu ích" aria-label="Câu trả lời hữu ích" aria-pressed="false">${thumb}</button><button type="button" class="kh-embed-dislike" data-rating="dislike" title="Chưa hữu ích" aria-label="Câu trả lời chưa hữu ích" aria-pressed="false">${thumb}</button>`);
    const buttons = [...actions.querySelectorAll('[data-rating]')];
    const select = chosen => buttons.forEach(button => { button.classList.toggle('is-selected', button === chosen); button.setAttribute('aria-pressed', String(button === chosen)); });
    for (const button of buttons) button.onclick = async () => {
      const previous = buttons.find(item => item.classList.contains('is-selected')) || null;
      if (previous === button) return;
      select(button);
      try {
        const response = integration
          ? await integrationFetch('feedback', { auditId, rating: button.dataset.rating })
          : await fetch(apiBase + '/api/embed/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identityToken: await identityToken(), embedId, sessionId, preview: isPreview, feedback: { auditId, rating: button.dataset.rating } }) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      } catch (_) { select(previous); }
    };
  }

  function addAnswerActions(node, question, copyText = null, auditId = null) {
    const actions = document.createElement('div');
    actions.className = 'kh-embed-answer-actions';
    actions.setAttribute('aria-label', 'Thao tác với câu trả lời');
    actions.innerHTML = '<button type="button" title="Sao chép" aria-label="Sao chép câu trả lời"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="3" width="12" height="14" rx="2"/><path d="M16 17v3a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V9a1 1 0 0 1 1-1h4"/></svg></button><button type="button" title="Thử lại" aria-label="Yêu cầu AI trả lời lại câu hỏi này"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M20 12a8 8 0 1 0-2 5"/></svg></button>';
    const [copy, retry] = actions.querySelectorAll('button');
    copy.onclick = async () => {
      try {
        const content = node.cloneNode(true);
        content.querySelectorAll('button,form').forEach(item => item.remove());
        await navigator.clipboard.writeText(copyText ?? (content.innerText || content.textContent || ''));
        copy.title = 'Đã sao chép';
        copy.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
        setTimeout(() => { if (copy.isConnected) { copy.title = 'Sao chép'; copy.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="3" width="12" height="14" rx="2"/><path d="M16 17v3a1 1 0 0 1-1 1H5a2 2 0 0 1-2-2V9a1 1 0 0 1 1-1h4"/></svg>'; } }, 1500);
      } catch (_) { copy.title = 'Không thể sao chép. Vui lòng kiểm tra quyền clipboard của trình duyệt.'; }
    };
    // Redo this answer where it stands (not as a new question at the bottom).
    retry.onclick = async () => {
      if (activeRequest || input.disabled) return;
      retry.disabled = true;
      try { await submitEmbedQuestion(question, true, { node, actions }); } finally { retry.disabled = false; }
    };
    if (auditId) addFeedbackButtons(actions, auditId);
    node.after(actions);
  }

  // A reply table cut to its first rows ("Hiển thị 10/47 kết quả.") pages through the full table the server sent
  // with it (same columns and cell text): the markdown header stays, the body shows one page, and a pager replaces
  // the notice. Anything that does not match one table with the same column count is left as it is.
  function enablePagedTable(answerNode, table) {
    if (!table || !Array.isArray(table.rows) || !Array.isArray(table.columns) || table.rows.length <= (table.pageSize || 10)) return;
    const tables = answerNode.querySelectorAll('table.kh-embed-markdown-table');
    if (tables.length !== 1 || tables[0].querySelectorAll('thead th').length !== table.columns.length) return;
    // The notice is prose (a text node) after the table, possibly between other sentences.
    const walker = document.createTreeWalker(answerNode, NodeFilter.SHOW_TEXT);
    let notice = null;
    while (!notice && walker.nextNode()) {
      const match = /Hiển thị \d+\/\d+ kết quả\./.exec(walker.currentNode.data);
      if (match && tables[0].compareDocumentPosition(walker.currentNode) & Node.DOCUMENT_POSITION_FOLLOWING) notice = { node: walker.currentNode, match };
    }
    const body = tables[0].tBodies[0];
    if (!notice || !body) return;
    const size = table.pageSize || 10, pages = Math.ceil(table.rows.length / size);
    const pager = document.createElement('div');
    pager.className = 'kh-embed-pager';
    pager.innerHTML = '<button type="button" data-step="-1" aria-label="Trang trước">‹</button><span aria-live="polite"></span><button type="button" data-step="1" aria-label="Trang sau">›</button>';
    const [previous, label, next] = pager.children;
    let page = 0;
    const show = () => {
      body.innerHTML = table.rows.slice(page * size, page * size + size).map(row => `<tr>${row.map(cell => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('');
      const shownTotal = table.total > table.rows.length ? `${table.rows.length}/${table.total}` : `${table.rows.length}`;
      label.textContent = `Trang ${page + 1}/${pages} · ${shownTotal} kết quả`;
      previous.disabled = page === 0; next.disabled = page >= pages - 1;
    };
    pager.addEventListener('click', event => {
      const step = Number(event.target.closest('button')?.dataset.step || 0);
      if (!step) return;
      page = Math.min(pages - 1, Math.max(0, page + step));
      show();
    });
    // Cut the notice out of its text node and put the pager in its place (a block: the blank lines around go).
    const rest = notice.node.splitText(notice.match.index);
    rest.data = rest.data.slice(notice.match[0].length).replace(/^\s+/, '');
    notice.node.data = notice.node.data.replace(/\s+$/, '');
    rest.before(pager);
    for (const side of ['previousSibling', 'nextSibling']) {
      let item = pager[side];
      while (item && (item.nodeName === 'BR' || (item.nodeType === Node.TEXT_NODE && !item.data.trim()))) { const drop = item; item = item[side]; drop.remove(); }
    }
    show();
  }

  // One answer bubble with its buttons; used for a new answer and for a restored conversation.
  function renderAnswer(question, data, { fresh = false, before = null } = {}) {
    const replyWithoutDownloadLink = stripInlineDownloadLink(data.reply || '', data.downloadUrl);
    const hasMarkdownTable = replyWithoutDownloadLink.includes('|') && /\|?\s*:?-+:?\s*\|/.test(replyWithoutDownloadLink);
    let result = renderRichText(replyWithoutDownloadLink); // as the typed preview showed it, lists and headings included
    const filename = data.downloadUrl ? decodeURIComponent(String(data.downloadUrl).split('/').at(-1)) : '';
    // Grouped exports already show one card per file in the reply.
    if (filename && !result.includes(`data-kh-export="${escapeHtml(filename)}"`)) result += renderExportCard(data.downloadUrl);
    result += renderEmbedChart(data.chartSpec);
    // Integration mode: host users see the answer only, not the raw rows behind it.
    if (!integration && !hasMarkdownTable && data.toolResult?.rows?.length) {
      const head = data.toolResult.columns.map(column => `<th>${escapeHtml(column)}</th>`).join('');
      const rows = data.toolResult.rows.slice(0, 20).map(row => `<tr>${row.map((cell, cellIndex) => `<td>${escapeHtml(formatDisplayValue(cell, data.toolResult.columns[cellIndex]))}</td>`).join('')}</tr>`).join('');
      result += `<details class="kh-embed-data"><summary style="padding:7px 8px;cursor:pointer">Xem dữ liệu (${data.toolResult.rows.length} dòng)</summary><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></details>`;
    }
    const answerNode = append(result, 'ai', hasMarkdownTable ? 'kh-embed-has-table' : '', before);
    if (hasMarkdownTable) enablePagedTable(answerNode, data.table || data.resultTable);
    renderHostActions(answerNode, data.actions, data.auditId, { autoRun: fresh });
    renderSuggestions(answerNode, data.followupSuggestions);
    addAnswerActions(answerNode, question, replyWithoutDownloadLink, data.auditId);
    return answerNode;
  }

  // Integration mode: the conversation of this browser tab survives a page change (for example a
  // button that opens another host page). Kept in sessionStorage of the host page, per client;
  // cleared by "new conversation" and when the signed-in host user changes.
  const integrationStoreKey = () => `knowledgehub-integration:${apiBase}:${embedId}`;
  const MAX_STORED_TURNS = 30;
  // A host that passes sessionKey (changes at every sign-in) gets a fresh conversation after signing out and
  // in again, or after its session expired: a stored conversation of another sign-in is dropped, never shown.
  function readIntegrationState() {
    if (!integration) return null;
    try {
      const value = JSON.parse(sessionStorage.getItem(integrationStoreKey()) || 'null');
      if (!value || value.v !== 1) return null;
      if (integration.sessionKey && value.hostSession !== integration.sessionKey) { sessionStorage.removeItem(integrationStoreKey()); return null; }
      return value;
    } catch (_) { return null; }
  }
  function writeIntegrationState(change) {
    if (!integration) return;
    try {
      const current = readIntegrationState() || { v: 1, turns: [] };
      const next = { ...current, ...change, v: 1, sessionId, subject: integrationSubject ?? current.subject ?? null, hostSession: integration.sessionKey || null };
      next.turns = (next.turns || []).slice(-MAX_STORED_TURNS);
      sessionStorage.setItem(integrationStoreKey(), JSON.stringify(next));
    } catch (_) { /* storage full or disabled: the conversation just does not survive a page change */ }
  }
  // Each stored turn has an id so an answer redone in place replaces its own turn. Returns the id.
  // The AI asked back (which kind of licence, which period...). Its question stays in the history
  // even though the turn is not complete, so a short reply such as "tất cả" is read against it.
  function isClarify(data) { return data?.disposition === 'clarify' || data?.answerEnvelope?.disposition === 'clarify'; }
  function keepsTurn(data) { return data?.completionStatus === 'SUCCESS' || isClarify(data); }
  function rememberIntegrationTurn(question, data, replaceId = null) {
    if (!integration) return null;
    const turn = { id: hex(8), question, data: { reply: data.reply || '', actions: data.actions || [], auditId: data.auditId || null,
      chartSpec: data.chartSpec || null, completionStatus: data.completionStatus || null, ...(data.table ? { table: data.table } : {}),
      ...(isClarify(data) ? { disposition: 'clarify' } : {}),
      ...(Array.isArray(data.followupSuggestions) && data.followupSuggestions.length ? { followupSuggestions: data.followupSuggestions } : {}) } };
    const turns = [...(readIntegrationState()?.turns || [])];
    const index = replaceId ? turns.findIndex(item => item?.id === replaceId) : -1;
    if (index >= 0) turns[index] = { ...turn, id: replaceId }; else turns.push(turn);
    writeIntegrationState({ turns });
    return index >= 0 ? replaceId : turn.id;
  }
  function forgetIntegrationState() {
    if (!integration) return;
    try { sessionStorage.removeItem(integrationStoreKey()); } catch (_) {}
  }

  // replace: { node, actions } of an answer redone in place — no new question bubble, the new answer takes
  // its place, the context sent is the conversation before it, and its history entry / stored turn is replaced.
  async function submitEmbedQuestion(question, isRetry = false, replace = null) {
    if (activeRequest || input.disabled) return;
    if (replace && !replace.node?.isConnected) replace = null;
    const attachedFiles=isRetry?[]:[...pendingAttachments];
    if (!question&&!attachedFiles.length) return;
    if(!question)question='Đã gửi tệp đính kèm';
    if (!embedId) return append('Widget chưa được cấu hình Embed ID.', 'ai', 'kh-embed-error');
    if (!isRetry) input.value = '';
    input.disabled = true; sendButton.disabled = true; followMessages();
    let requestIdentityToken;
    try { requestIdentityToken = await identityToken(); }
    catch (error) {
      input.disabled=false; sendButton.disabled=false;
      return append(escapeHtml(error.message), 'ai', 'kh-embed-error');
    }
    input.disabled=true; sendButton.disabled=true;
    const userNode=replace?null:append(escapeHtml(question), 'user');
    const sentFileGallery=attachedFiles.length?document.createElement('div'):null;
    if(sentFileGallery){userNode.append(sentFileGallery);(await attachmentsApi()).render(sentFileGallery,attachedFiles);}
    const thinking = append('<canvas class="kh-thinking-orb" width="22" height="22" aria-hidden="true"></canvas><div class="kh-thinking-copy"><strong>Đang xử lý yêu cầu</strong><span>Đang kết nối trợ lý…</span></div><time class="kh-thinking-elapsed">0s</time>', 'ai', 'kh-embed-thinking', replace?.node);
    // The old answer steps aside while the new one is prepared; it comes back if the new one fails.
    const oldPair = replace?.node._khPair || null;
    const restoreOld = () => { if (replace) { replace.node.hidden = false; if (replace.actions) replace.actions.hidden = false; } };
    if (replace) { replace.node.hidden = true; if (replace.actions) replace.actions.hidden = true; thinking.scrollIntoView({ block: 'nearest' }); }
    const pairIndex = oldPair ? history.indexOf(oldPair[0]) : -1;
    const contextHistory = pairIndex >= 0 ? history.slice(0, pairIndex) : history;
    // The server reads a redone answer's conversation up to that question, and replaces the last answer it kept.
    const askedLater = replace && [...messages.querySelectorAll('.kh-embed-message.user')].some(node => replace.node.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
    const retry = replace ? (askedLater ? 'earlier' : 'latest') : undefined;
    const stopOrb = animateThinkingOrb(thinking.querySelector('canvas'));
    thinking.setAttribute('role', 'status');
    const startedAt = Date.now();
    const elapsedTimer = setInterval(() => { thinking.querySelector('time').textContent = `${Math.floor((Date.now() - startedAt) / 1000)}s`; }, 1000);
    const requestVersion = conversationVersion;
    activeRequest = new AbortController();
    updateToggleStatus();
    let answerPreview, statusLine;
    try {
      if(attachedFiles.length){
        const helper=await attachmentsApi();
        const data=await helper.submit(attachedFiles,{identityToken:requestIdentityToken,embedId,sessionId,workflowToken,history:contextHistory.slice(-10),preview:isPreview,question},activeRequest.signal,apiBase+'/api/embed/chat');
        if(requestVersion!==conversationVersion)return;
        if(data.workflowToken){workflowToken=data.workflowToken;saveWorkflow();}
        const loader=async file=>{
          const response=await fetch(apiBase+'/api/embed/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({identityToken:await identityToken(),embedId,sessionId,preview:isPreview,attachmentAction:'file',batchId:file.batchId,fileId:file.id})});
          const payload=await response.json();if(!response.ok)throw new Error(payload.message||'Không mở được tệp.');
          return new Blob([Uint8Array.from(atob(payload.base64),char=>char.charCodeAt(0))],{type:payload.type});
        };
        helper.render(sentFileGallery,helper.describe(data.attachments,data.batchId),{loader});
        pendingAttachments=[];renderFilePreview();
        // These answers come whole: they are typed out here, like the streamed ones.
        answerPreview=await (await streamApi()).reveal(thinking,data.reply,{renderMarkdown:renderRichText});
        if(requestVersion!==conversationVersion)return;
        const top=messages.scrollTop,replyNode=append(renderRichText(data.reply),'ai','',thinking);thinking.remove();
        // Result files open through the widget's own identity, the same way as the files it sent.
        if(data.outputs?.length){const results=document.createElement('div');helper.render(results,helper.describe(data.outputs),{loader});replyNode.appendChild(results);}
        follower?.settle(top);
        history.push({role:'user',content:question},{role:'assistant',content:data.reply});return;
      }
      const streamUI=await streamApi();
      if(requestVersion!==conversationVersion)return;
      answerPreview=streamUI.createPreview(thinking,{renderMarkdown:renderRichText});
      const stepLabel=thinking.querySelector('.kh-thinking-copy span');
      statusLine=streamUI.createStatusLine(stepLabel,{onShow:label=>{stepLabel.title=label;}});
      const response = integration
        ? await integrationFetch('chat', { question, sessionId, history: contextHistory.slice(-20), retry, stream: true, context: integrationContext() }, { signal: activeRequest.signal })
        : await fetch(`${apiBase}/api/embed/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: activeRequest.signal, body: JSON.stringify({ identityToken:requestIdentityToken, embedId, question, sessionId,workflowToken, history: contextHistory.slice(-20), retry, preview: isPreview, stream: true }) });
      const data = await readChatResponse(response, progress => {
        if (requestVersion !== conversationVersion) return;
        statusLine.show(progress.label || 'Đang xử lý yêu cầu…');
      },event=>{if(requestVersion===conversationVersion)return answerPreview.update(event);});
      if (!response.ok || data.status !== 'success') throw httpError(data.message || data.title || `HTTP ${response.status}`, response.status);
      if (requestVersion !== conversationVersion) return;
      if(data.workflowToken){workflowToken=data.workflowToken;saveWorkflow();}
      const top = messages.scrollTop;
      const dropOld = () => { if (replace) { replace.node.remove(); replace.actions?.remove(); } };
      if(data.execution){const node=append('','ai','',thinking);thinking.remove();dropOld();mountWorkflow(node,data.execution);addAnswerActions(node,question,null,data.auditId);follower?.settle(top);return;}
      const answerNode = renderAnswer(question, data, { fresh: true, before: thinking });
      thinking.remove();
      dropOld();
      follower?.settle(top); // the typed text stays put, then the view moves on to the buttons, table or chart below it
      // History: a redone answer keeps its place in the conversation.
      const pair = [{ role: 'user', content: question }, { role: 'assistant', content: data.reply || '' }];
      const at = oldPair ? history.indexOf(oldPair[0]) : -1;
      if (at >= 0) history.splice(at, 2, ...(keepsTurn(data) ? pair : []));
      else if (keepsTurn(data)) history.push(...pair);
      if (keepsTurn(data)) answerNode._khPair = pair;
      answerNode._khTurnId = rememberIntegrationTurn(question, data, replace?.node._khTurnId || null);
    } catch (error) {
      if (error.name === 'AbortError' || requestVersion !== conversationVersion) return;
      // The browser hides a blocked or unreachable server behind "Failed to fetch".
      // Integration mode: one generic message; the server keeps the detail in its log.
      const message = isUnreachable(error)
        ? (integration ? UNREACHABLE_ERROR : 'Không kết nối được máy chủ trợ lý. Hãy kiểm tra máy chủ đang chạy và domain của trang này đã được khai báo trong cấu hình Embed.')
        : integration ? INTEGRATION_ERROR : error.message;
      // A failed redo keeps the old answer and shows the error right below it.
      restoreOld();
      const errorNode = append(escapeHtml(message), 'ai', 'kh-embed-error', replace ? (replace.actions || replace.node).nextElementSibling : null);
      thinking.remove();
      addAnswerActions(errorNode, question, message);
    } finally { if (replace?.node.isConnected && replace.node.hidden) restoreOld(); answerPreview?.dispose();statusLine?.dispose();stopOrb(); clearInterval(elapsedTimer); if (requestVersion === conversationVersion) { activeRequest = null; input.disabled = false; sendButton.disabled = false; updateToggleStatus(true); if (root.classList.contains('open')) input.focus(); } }
  }
  root.querySelector('form').onsubmit = event => {
    event.preventDefault();
    return submitEmbedQuestion(input.value.trim());
  };
  presenceTimer = setInterval(sendPresence, 30000);
  document.addEventListener('visibilitychange', onPresenceVisibility);
  sendPresence();
  // Integration mode: rebuild this tab's conversation after a page change, and reopen the panel
  // if it was open. Buttons work again (their handlers are rebuilt); the server memory continues
  // through the same sessionId.
  (() => {
    const saved = readIntegrationState();
    if (!saved?.turns?.length && !saved?.open) return;
    finishWelcome(); // already seen on an earlier page
    if (saved.sessionId) sessionId = saved.sessionId;
    if (saved.subject) integrationSubject = saved.subject;
    // Turns stored before ids existed get one, so "Thử lại" on them replaces the right turn.
    const turns = (saved.turns || []).map(turn => (turn && typeof turn === 'object' && !turn.id ? { ...turn, id: hex(8) } : turn));
    if (turns.some((turn, index) => turn !== saved.turns[index])) writeIntegrationState({ turns });
    for (const turn of turns) {
      if (typeof turn?.question !== 'string') continue;
      append(escapeHtml(turn.question), 'user');
      const node = renderAnswer(turn.question, turn.data || {});
      node._khTurnId = turn.id;
      if (keepsTurn(turn.data)) {
        const pair = [{ role: 'user', content: turn.question }, { role: 'assistant', content: turn.data.reply || '' }];
        history.push(...pair);
        node._khPair = pair;
      }
    }
    if (saved.open && !root.classList.contains('open')) toggleButton.click();
  })();
})();
