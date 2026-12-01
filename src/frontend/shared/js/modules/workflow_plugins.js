/* Phase 1 definitions, version management and owner-scoped run controls. */
(() => {
  const state = { packages: [], templates: [], runs: [], settings: {}, admin: false, search: '', domain: '', layout: 'grid' };
  const views = new Map();
  const restoringRuns = new Map();
  const restoringPanels = new WeakSet();
  const chatScrollStates = new WeakMap();
  const observedChatPanels = new WeakSet();
  function followChatPanel(node) {
    const container = node.closest('#page-chat-messages-container');
    if (!container) return null;
    let state = chatScrollStates.get(container);
    if (!state) {
      state = { pinned: container.scrollHeight - container.scrollTop - container.clientHeight < 60, scheduled: false };
      container.addEventListener('scroll', () => { if (!state.scheduled) state.pinned = container.scrollHeight - container.scrollTop - container.clientHeight < 60; }, { passive: true });
      chatScrollStates.set(container, state);
    }
    if (container.scrollHeight - container.scrollTop - container.clientHeight < 60) state.pinned = true;
    const settle = () => {
      if (!state.pinned || state.scheduled) return;
      state.scheduled = true;
      requestAnimationFrame(() => {
        if (container.isConnected) container.scrollTo({ top: container.scrollHeight, behavior: 'instant' });
        state.scheduled = false;
      });
    };
    if (!observedChatPanels.has(node)) {
      const observer = new ResizeObserver(() => { if (!node.isConnected) observer.disconnect(); else settle(); }); observer.observe(node); observedChatPanels.add(node);
    }
    return settle;
  }
  const h = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const statuses = { CREATED: 'Đã tạo', READY: 'Đang chờ chạy', RUNNING: 'Đang thực hiện', WAITING_INPUT: 'Chờ bổ sung', SUCCEEDED: 'Hoàn thành', FAILED: 'Thất bại', CANCELLED: 'Đã hủy', NEEDS_REVIEW: 'Cần kiểm tra', SELECT_TEMPLATE: 'Chọn quy trình' };
  const done = value => ['SUCCEEDED', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW'].includes(value);
  // Mirrors the publish guard in registry.js: __NAME__ marks a fixture input nobody filled in.
  const isPlaceholder = value => typeof value === 'string' ? /^__[A-Z0-9_]+__$/.test(value) : Boolean(value && typeof value === 'object' && Object.values(value).some(isPlaceholder));
  const placeholderFixtureCount = fixtures => (fixtures || []).filter(fixture => isPlaceholder(fixture.input)).length;
  async function api(url, method = 'GET', body) {
    const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await response.json(); if (!response.ok) throw new Error(data.message || data.error || 'Không thể xử lý yêu cầu.'); return data;
  }
  function notify(message, failed = false) { const box = document.getElementById('wp-message'); if (box) { box.textContent = message; box.style.color = failed ? '#b91c1c' : ''; } else if (typeof showToast === 'function') showToast(message, failed ? 'error' : 'success'); }
  function button(text, action) { const element = document.createElement('button'); element.type = 'button'; element.className = 'btn-secondary-sm'; element.textContent = text; element.onclick = async () => { const idle = window.busyButton?.(element); if (idle === null) return; if (!idle) element.disabled = true; try { await action(); } catch (failure) { notify(failure.message, true); } finally { if (idle) idle(); else element.disabled = false; } }; return element; }
  const nodeIcons = { chart: 'fa-chart-column', transform: 'fa-wand-magic-sparkles', condition: 'fa-code-branch', assert: 'fa-shield-halved', collect: 'fa-list-check', delay: 'fa-clock', sql: 'fa-database', source: 'fa-layer-group', export: 'fa-file-export' };
  // One Vietnamese name per step type, shared by the type picker and the badge on each step card.
  const stepTypeLabels = { chart: 'Vẽ biểu đồ', transform: 'Chuẩn hóa dữ liệu', condition: 'Kiểm tra điều kiện', assert: 'Xác thực dữ liệu', collect: 'Thu thập thông tin', delay: 'Chờ', sql: 'Truy vấn dữ liệu', source: 'Đọc nguồn dữ liệu', export: 'Xuất file' };
  function icon(className) { const element = document.createElement('i'); element.className = `fa-solid ${className}`; element.setAttribute('aria-hidden', 'true'); return element; }
  function confirmDelete(message, { heading = 'Xác nhận xóa', action = 'Xóa', symbol = 'fa-trash-can' } = {}) {
    return new Promise(resolve => {
      const previousFocus = document.activeElement, backdrop = document.createElement('div'); backdrop.className = 'modal-backdrop workflow-modal wp-confirm-backdrop show';
      const dialog = document.createElement('div'); dialog.className = 'workflow-dialog wp-confirm-dialog'; dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true');
      const titleId = `confirm-${crypto.randomUUID()}`, textId = `${titleId}-text`; dialog.setAttribute('aria-labelledby', titleId); dialog.setAttribute('aria-describedby', textId);
      const visual = document.createElement('span'); visual.className = 'wp-confirm-icon'; visual.appendChild(icon(symbol));
      const title = document.createElement('h3'); title.id = titleId; title.textContent = heading;
      const text = document.createElement('p'); text.id = textId; text.textContent = message;
      const footer = document.createElement('footer');
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn-secondary-sm'; cancel.textContent = 'Hủy';
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'wp-confirm-delete'; remove.textContent = action; footer.append(cancel, remove);
      function close(confirmed) { document.removeEventListener('keydown', keydown, true); backdrop.remove(); if (previousFocus?.isConnected) previousFocus.focus(); resolve(confirmed); }
      function keydown(event) { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(false); } else if (event.key === 'Tab') { event.preventDefault(); (document.activeElement === cancel ? remove : cancel).focus(); } }
      cancel.onclick = () => close(false); remove.onclick = () => close(true); backdrop.onclick = event => { if (event.target === backdrop) close(false); };
      dialog.append(visual, title, text, footer); backdrop.appendChild(dialog); document.body.appendChild(backdrop); document.addEventListener('keydown', keydown, true); cancel.focus();
    });
  }
  function decorateCard(card, template) {
    card.tabIndex = 0;
    card.addEventListener('click', event => {
      if (!event.target.closest('button, a, input, select, textarea, summary')) card.focus({ preventScroll: true });
    });
    const type = template.workflow?.steps.some(step => step.type === 'export') ? 'export' : template.workflow?.steps.some(step => step.type === 'sql') ? 'sql' : Object.values(template.inputs || {}).some(slot => slot.schema?.format === 'date') ? 'delay' : 'transform';
    const head = document.createElement('div'); head.className = `wp-template-head wp-tone-${type}`;
    const badge = document.createElement('span'); badge.className = 'wp-template-icon'; badge.appendChild(icon(nodeIcons[type])); head.append(badge, card.querySelector('h3')); card.prepend(head); card.classList.add('wp-template-card');
  }
  function emptyState(container, symbol, title, description) {
    const box = document.createElement('div'); box.className = 'wp-empty-state';
    const visual = document.createElement('span'); visual.className = 'wp-empty-icon'; visual.appendChild(icon(symbol));
    const text = document.createElement('div'), heading = document.createElement('strong'), detail = document.createElement('p'); heading.textContent = title; detail.textContent = description; text.append(heading, detail); box.append(visual, text); container.appendChild(box);
  }
  function domainBadge(domain) { const badge = document.createElement('span'); badge.className = 'wp-domain-badge'; badge.appendChild(icon('fa-folder-open')); badge.appendChild(document.createTextNode(`Lĩnh vực: ${domain || 'Chưa phân loại'}`)); return badge; }
  function cardMetadata(card, domain, tags, available) {
    const metadata=document.createElement('div'); metadata.className='wp-card-metadata'; metadata.appendChild(domainBadge(domain));
    const status=document.createElement('span'); status.className='wp-card-status'+(available?' ready':''); status.append(icon(available?'fa-circle-check':'fa-clock'),document.createTextNode(available?'Sẵn sàng trong chat':'Chưa sẵn sàng')); metadata.appendChild(status); card.appendChild(metadata);
    const values=[...new Set((tags||[]).filter(Boolean))];
    if(values.length) { const list=document.createElement('div'); list.className='wp-card-tags'; list.setAttribute('aria-label','Từ khóa mẫu'); values.forEach(tag=>{const chip=document.createElement('span'); chip.append(icon('fa-hashtag'),document.createTextNode(tag));list.appendChild(chip);});card.appendChild(list); }
  }
  function modal(title, { closeOnBackdrop = true } = {}) {
    const backdrop = document.createElement('div'); backdrop.className = 'modal-backdrop workflow-modal show';
    backdrop.innerHTML = `<div class="workflow-dialog workflow-editor-dialog"><header><strong>${h(title)}</strong><button type="button" aria-label="Đóng">×</button></header><div class="workflow-editor-body"></div><footer></footer></div>`;
    backdrop.querySelector('header button').onclick = () => backdrop.remove(); backdrop.onclick = event => { if (closeOnBackdrop && event.target === backdrop) backdrop.remove(); }; document.body.appendChild(backdrop);
    return { backdrop, body: backdrop.querySelector('.workflow-editor-body'), footer: backdrop.querySelector('footer') };
  }
  async function aiConnectionDialog() {
    const dialog = modal('Kết nối Claude / Codex', { closeOnBackdrop: false });
    dialog.backdrop.classList.add('wp-ai-connection-modal');
    const previousFocus = document.activeElement;
    const dialogBox = dialog.backdrop.querySelector('.workflow-dialog');
    dialogBox.setAttribute('role', 'dialog'); dialogBox.setAttribute('aria-modal', 'true'); dialogBox.setAttribute('aria-label', 'Kết nối Claude / Codex');
    dialog.backdrop.addEventListener('keydown', event => {
      if (event.key === 'Escape') { dialog.backdrop.remove(); previousFocus?.focus(); }
      if (event.key === 'Tab') {
        const controls = [...dialogBox.querySelectorAll('button, input, textarea, summary')].filter(control => !control.disabled && control.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    });
    dialog.body.setAttribute('aria-busy', 'true');
    const loading = document.createElement('div'); loading.className = 'wp-ai-loading';
    loading.setAttribute('role', 'status');
    loading.innerHTML = '<strong>Đang tải thiết lập kết nối…</strong><p>Đang lấy cấu hình và danh sách client của bạn.</p><div class="wp-ai-loading-placeholder" aria-hidden="true"></div><div class="wp-ai-loading-placeholder" aria-hidden="true"></div>';
    dialog.body.appendChild(loading);
    try {
      const data = await api('/api/workflow-plugins/mcp');
      if (!dialog.backdrop.isConnected) return;
      let config = data.settings;
      const intro = document.createElement('div'); intro.className = 'wp-ai-intro';
      intro.innerHTML = '<span class="wp-ai-intro-icon"><i class="fa-solid fa-plug" aria-hidden="true"></i></span><div><strong>Tạo nghiệp vụ bằng cuộc trò chuyện</strong><p>Cho phép Claude hoặc Codex tạo và cập nhật mẫu nghiệp vụ qua MCP.</p></div>';
      const host = document.createElement('section'); host.className = 'wp-ai-section wp-ai-host';
      const hostHeading = document.createElement('div'); hostHeading.className = 'wp-ai-section-heading';
      hostHeading.innerHTML = '<h3>Thiết lập kết nối</h3>';
      const hostState = document.createElement('span'); hostState.className = 'wp-ai-host-state'; hostHeading.appendChild(hostState); host.appendChild(hostHeading);
      const publicOrigin = field(host, 'Địa chỉ host công khai', config.publicOrigin || location.origin);
      publicOrigin.type = 'url'; publicOrigin.placeholder = 'https://knowledgehub.example.com';
      const enabled = field(host, 'Cho phép AI kết nối', '', { type: 'checkbox' }); enabled.checked = config.enabled;
      enabled.parentElement.classList.add('wp-ai-toggle'); enabled.setAttribute('role', 'switch');
      const status = document.createElement('p'); status.className = 'wp-ai-status'; status.setAttribute('role', 'status');
      const action = (label, operation) => button(label, async () => { try { await operation(); } catch (failure) { status.textContent = failure.message; } });
      const endpoint = document.createElement('input'); endpoint.readOnly = true; endpoint.setAttribute('aria-label', 'URL MCP'); endpoint.className = 'wp-ai-endpoint';
      const updateEndpoint = () => { endpoint.value = config.publicOrigin ? config.publicOrigin + '/mcp/workflows' : ''; };
      updateEndpoint();
      const actions = document.createElement('div'); actions.className = 'wp-ai-actions';
      const copyText = async value => { try { await navigator.clipboard.writeText(value); status.textContent = 'Đã sao chép.'; } catch { status.textContent = 'Hãy chọn và sao chép nội dung trong ô.'; } };
      const saveButton = action('Lưu kết nối', async () => {
        const saved = await api('/api/workflow-plugins/mcp', 'PUT', { publicOrigin: publicOrigin.value.trim(), enabled: enabled.checked, revision: config.revision });
        config = saved.settings; publicOrigin.value = config.publicOrigin; updateEndpoint(); syncState();
        status.textContent = config.enabled ? 'Đã bật kết nối AI trên host.' : 'Đã tắt kết nối AI. Các client không thể truy cập.';
      }); saveButton.classList.add('wp-ai-primary'); saveButton.prepend(icon('fa-check'));
      const copyURL = action('Sao chép URL', () => { if (!endpoint.value || !config.enabled) throw new Error('Lưu và bật kết nối trước.'); return copyText(endpoint.value); }); copyURL.prepend(icon('fa-copy'));
      actions.append(saveButton,
      action('Kiểm tra URL', async () => {
        if (!config.enabled || !config.publicOrigin) throw new Error('Lưu và bật kết nối trước.');
        const response = await fetch(config.publicOrigin + '/.well-known/oauth-protected-resource/mcp/workflows', { credentials: 'omit', signal: AbortSignal.timeout(15000) });
        const result = await response.json(); if (!response.ok || result.resource !== endpoint.value) throw new Error('URL chưa trả về MCP của host này. Kiểm tra domain, HTTPS và reverse proxy.');
        status.textContent = 'URL trả về metadata MCP hợp lệ. Bạn có thể thêm URL vào Claude/Codex.';
      }));
      const note = document.createElement('p'); note.className = 'wp-ai-hint'; note.textContent = 'Host dùng HTTPS. Localhost chỉ dành cho client trên cùng máy.';
      const urlBox = document.createElement('div'); urlBox.className = 'wp-ai-url-box';
      const urlTitle = document.createElement('span'); urlTitle.textContent = 'URL MCP dành cho Claude / Codex';
      const urlRow = document.createElement('div'); urlRow.className = 'wp-ai-url-row'; urlRow.append(endpoint, copyURL); urlBox.append(urlTitle, urlRow);
      host.append(note, actions, urlBox);
      const connect = document.createElement('details'); connect.className = 'wp-ai-help';
      connect.innerHTML = '<summary><i class="fa-regular fa-circle-question" aria-hidden="true"></i> Cách kết nối với Claude / Codex</summary><ol><li>Sao chép URL MCP.</li><li>Thêm URL trong Connectors của Claude hoặc MCP servers (HTTP) của Codex.</li><li>Đăng nhập KnowledgeHub và chọn “Cho phép kết nối”.</li></ol><p>Sau đó yêu cầu AI tạo nghiệp vụ và lưu bản nháp. Bạn xem lại và Publish trong KnowledgeHub.</p>';
      const tokenSection = document.createElement('details'); tokenSection.className = 'wp-ai-section';
      const summary = document.createElement('summary'); summary.innerHTML = '<span><i class="fa-solid fa-key" aria-hidden="true"></i> Tạo Bearer token</span><small>Dành cho client dùng token</small>'; tokenSection.appendChild(summary);
      const tokenGrid = document.createElement('div'); tokenGrid.className = 'wp-ai-token-grid'; tokenSection.appendChild(tokenGrid);
      const tokenLabel = field(tokenGrid, 'Tên kết nối', 'Codex');
      const days = field(tokenGrid, 'Thời hạn (ngày)', 7, { type: 'number' }); days.min = 1; days.max = 90;
      const secretBox = document.createElement('div'); secretBox.className = 'wp-ai-secret'; secretBox.hidden = true;
      const tokenValue = document.createElement('textarea'); tokenValue.className = 'wp-ai-token-value'; tokenValue.readOnly = true; tokenValue.rows = 2; tokenValue.setAttribute('aria-label', 'Bearer token mới');
      const secretNote = document.createElement('p'); secretNote.textContent = 'Token đã sẵn sàng. Sao chép và lưu lại trước khi đóng cửa sổ.';
      secretBox.append(secretNote, tokenValue, action('Sao chép token', () => copyText(tokenValue.value)));
      const list = document.createElement('section'); list.className = 'wp-ai-section';
      const renderConnections = connections => {
        list.replaceChildren(); const title = document.createElement('h3'); title.textContent = 'Kết nối của bạn'; list.appendChild(title);
        if (!connections.length) { const empty = document.createElement('div'); empty.className = 'wp-ai-empty'; empty.innerHTML = '<i class="fa-solid fa-link" aria-hidden="true"></i><strong>Chưa có client kết nối</strong><p>Thêm URL trong Claude/Codex hoặc tạo token bên dưới.</p>'; list.appendChild(empty); }
        for (const connection of connections) {
          const row = document.createElement('div'); row.className = 'wp-ai-connection-row';
          const text = document.createElement('div'), name = document.createElement('strong'), detail = document.createElement('small'); name.textContent = connection.label;
          detail.textContent = (connection.revoked ? 'Đã thu hồi' : connection.expiresAt <= Date.now() ? 'Đã hết hạn' : connection.clientId ? 'OAuth · Đã cấp quyền' : 'Token · Đang hoạt động') + ' · Hết hạn ' + new Date(connection.expiresAt).toLocaleDateString('vi-VN');
          const mark = document.createElement('span'); mark.className = 'wp-ai-client-icon'; mark.appendChild(icon(connection.clientId ? 'fa-link' : 'fa-key'));
          text.append(name, detail); row.append(mark, text);
          if (!connection.revoked) row.appendChild(action('Thu hồi', async () => { await api('/api/workflow-plugins/mcp/revoke', 'POST', { id: connection.id }); tokenValue.value = ''; secretBox.hidden = true; renderConnections((await api('/api/workflow-plugins/mcp')).connections); }));
          list.appendChild(row);
        }
      };
      const createToken = action('Tạo token', async () => {
        const created = await api('/api/workflow-plugins/mcp/tokens', 'POST', { label: tokenLabel.value.trim(), days: Number(days.value) });
        tokenValue.value = created.token; secretBox.hidden = false; renderConnections((await api('/api/workflow-plugins/mcp')).connections);
      }); createToken.classList.add('wp-ai-primary'); createToken.prepend(icon('fa-plus'));
      const tokenHint = document.createElement('p'); tokenHint.className = 'wp-ai-hint';
      tokenSection.append(createToken, tokenHint, secretBox);
      function syncState() {
        const dirty = publicOrigin.value.trim() !== (config.publicOrigin || location.origin) || enabled.checked !== config.enabled;
        hostState.textContent = dirty ? 'Chưa lưu thay đổi' : config.enabled ? 'Đang bật' : 'Đang tắt';
        hostState.dataset.state = dirty ? 'pending' : config.enabled ? 'enabled' : 'disabled';
        createToken.disabled = !config.enabled || dirty;
        copyURL.disabled = !config.enabled || !endpoint.value || dirty;
        tokenHint.textContent = dirty ? 'Lưu thay đổi kết nối ở trên trước khi tạo token.' : !config.enabled ? 'Bật và lưu kết nối để tạo token.' : 'Token chỉ hiển thị một lần sau khi tạo.';
        saveButton.replaceChildren(icon('fa-check'), document.createTextNode(dirty ? ' Lưu thay đổi' : ' Lưu kết nối'));
      }
      publicOrigin.addEventListener('input', syncState); enabled.addEventListener('change', syncState); syncState();
      renderConnections(data.connections);
      dialog.body.replaceChildren(intro, host, connect, list, tokenSection);
      dialog.footer.appendChild(status);
      dialog.footer.appendChild(action('Làm mới kết nối', async () => renderConnections((await api('/api/workflow-plugins/mcp')).connections)));
      dialog.footer.appendChild(button('Đóng', () => dialog.backdrop.remove()));
      publicOrigin.focus();
    } catch (failure) { dialog.body.textContent = failure.message; }
    finally { dialog.body.removeAttribute('aria-busy'); }
  }
  function typeBadge(label) {
    const badge=document.createElement('span'); badge.className='wp-field-type';
    const symbols={SQL:'fa-database',JSON:'fa-code',API:'fa-globe',File:'fa-file-lines','Bước trước':'fa-arrow-turn-down',Nhóm:'fa-layer-group','Danh sách':'fa-list','Văn bản':'fa-font',Số:'fa-hashtag','Có / Không':'fa-toggle-on',Trống:'fa-minus'};
    badge.dataset.kind=label; if(symbols[label]) badge.appendChild(icon(symbols[label])); badge.appendChild(document.createTextNode(label)); return badge;
  }
  function showFixtureReport(report) {
    const dialog = modal('Kết quả kiểm thử');
    dialog.backdrop.classList.add('wp-fixture-report-modal');
    const results = Array.isArray(report.results) ? report.results : [];
    const passed = results.filter(result => result.passed === true).length;
    const failed = results.length - passed;
    const success = report.passed === true && failed === 0 && results.length > 0;
    const section = document.createElement('section'); section.className = 'wp-fixture-report';
    section.innerHTML = `<div class="wp-report-banner ${success ? 'is-success' : 'is-failed'}"><span class="wp-report-mark"><i class="fa-solid ${success ? 'fa-circle-check' : 'fa-circle-exclamation'}" aria-hidden="true"></i></span><div><h3>${success ? 'Tất cả ca kiểm thử đều đạt' : results.length ? 'Có ca kiểm thử chưa đạt' : 'Chưa có ca kiểm thử'}</h3><p>Kiểm tra bằng dữ liệu giả lập, không thực thi truy vấn nguồn dữ liệu.</p></div></div>
      <div class="wp-report-stats"><div><span>Tổng số ca</span><strong>${results.length}</strong></div><div class="is-success"><span>Đạt</span><strong>${passed}</strong></div><div class="is-failed"><span>Chưa đạt</span><strong>${failed}</strong></div></div>
      <div class="wp-report-table-wrap"><table class="wp-report-table"><thead><tr><th scope="col">Mẫu nghiệp vụ</th><th scope="col">Ca thử</th><th scope="col">Kết quả</th></tr></thead><tbody>${results.map(result => {
        const template = state.packages.flatMap(item => item.draft?.templates || []).find(item => item.id === result.templateId);
        return `<tr><td><strong>${h(template?.name || result.templateId || 'Mẫu nghiệp vụ')}</strong><small>${h(result.templateId)}</small>${result.error ? `<p class="wp-report-error">${h(result.error)}</p>` : ''}</td><td><span class="wp-report-case">#${h(result.fixture)}</span></td><td><span class="wp-report-status ${result.passed === true ? 'is-success' : 'is-failed'}"><i class="fa-solid ${result.passed === true ? 'fa-check' : 'fa-xmark'}" aria-hidden="true"></i>${result.passed === true ? 'Đạt' : 'Chưa đạt'}</span></td></tr>`;
      }).join('')}</tbody></table></div>`;
    const technical = document.createElement('details'); technical.className = 'wp-report-technical';
    const summary = document.createElement('summary'); summary.textContent = 'Chi tiết kỹ thuật (JSON)';
    const pre = document.createElement('pre'); pre.textContent = JSON.stringify(report, null, 2); technical.append(summary, pre); section.appendChild(technical);
    dialog.body.appendChild(section);
    const note = document.createElement('span'); note.className = 'wp-report-time';
    const date = new Date(report.at); if (!Number.isNaN(date.getTime())) note.textContent = 'Kiểm thử lúc ' + date.toLocaleString('vi-VN');
    dialog.footer.append(note, button('Đóng', () => dialog.backdrop.remove()));
  }
  let codeFieldId=0;
  function formatBusinessSql(sql) {
    // Keep quoted values, identifiers and comments intact; only change whitespace.
    const tokens = String(sql).match(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|\[(?:\]\]|[^\]])*\]|\s+|[(),;]|[^\s(),'"\[;]+/g) || [];
    let result = '', depth = 0, clause = '';
    const newline = (indent = '') => { result = result.trimEnd() + '\n' + indent; };
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (/^\s+$/.test(token)) { if (result && !/\s$/.test(result)) result += ' '; continue; }
      const keyword = token.toUpperCase();
      if (depth === 0 && /^(SELECT|FROM|WHERE|HAVING|JOIN|LEFT|RIGHT|INNER|FULL|CROSS|ORDER|GROUP|UNION|EXCEPT|INTERSECT|OFFSET|FETCH)$/.test(keyword)) {
        // JOIN belongs on the same line as its LEFT/INNER/etc. modifier.
        if (!(keyword === 'JOIN' && /\b(?:LEFT|RIGHT|INNER|FULL|CROSS)(?:\s+OUTER)?\s*$/i.test(result))) {
          if (result.trim()) newline();
          clause = keyword;
        }
      } else if (depth === 0 && /^(ON|AND|OR)$/.test(keyword)) newline('  ');
      if (token === '(') depth++;
      if (token === ')') { depth = Math.max(0, depth - 1); result = result.trimEnd(); }
      if (token === ',') {
        result = result.trimEnd() + ',';
        if (depth === 0 && /^(SELECT|ORDER|GROUP)$/.test(clause)) newline('  ');
        continue;
      }
      result += token;
      if (token.startsWith('--') || token === ';') newline();
    }
    return result.trim();
  }
  function codeField(input,language) {
    if (language === 'sql') input.value = formatBusinessSql(input.value);
    input.id ||= `wp-code-input-${++codeFieldId}`;input.parentElement.setAttribute('for',input.id);
    const shell=document.createElement('div');shell.className='wp-code-editor';shell.dataset.language=language;input.parentElement.insertBefore(shell,input);
    const toolbar=document.createElement('div');toolbar.className='wp-code-toolbar';toolbar.append(typeBadge(language.toUpperCase()));
    const copy = button('Sao chép', async () => {
      const start = input.selectionStart, end = input.selectionEnd;
      await navigator.clipboard.writeText(start !== end ? input.value.slice(start, end) : input.value);
      input.focus(); input.setSelectionRange(start, end);
    });
    copy.title = 'Sao chép phần đang chọn; nếu chưa chọn thì sao chép toàn bộ';
    copy.setAttribute('aria-label', copy.title);
    copy.addEventListener('pointerdown', event => event.preventDefault()); toolbar.appendChild(copy);
    if(language==='json'){const format=button('Định dạng',()=>{try{input.value=JSON.stringify(JSON.parse(input.value),null,2);input.dispatchEvent(new Event('input',{bubbles:true}));}catch(_){notify('JSON chưa hợp lệ, hãy kiểm tra nội dung trước khi định dạng.',true);}});format.setAttribute('aria-label','Định dạng JSON');toolbar.appendChild(format);}
    if(language==='sql'){const format=button('Định dạng',()=>{input.value=formatBusinessSql(input.value);input.dispatchEvent(new Event('input',{bubbles:true}));});format.setAttribute('aria-label','Định dạng SQL');toolbar.appendChild(format);}
    const surface=document.createElement('div');surface.className='wp-code-surface';const preview=document.createElement('pre');preview.setAttribute('aria-hidden','true');preview.className='wp-code-highlight';
    shell.append(toolbar,surface);surface.append(preview,input);input.classList.add('wp-code-input');input.spellcheck=false;input.setAttribute('autocapitalize','off');input.wrap='off';
    function highlight(line) {
      const tokens=language==='sql'?/--.*$|'(?:''|[^'])*'|\[[^\]]*\]|\b(?:SELECT|TOP|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|ON|AS|AND|OR|NOT|NULL|IS|IN|LIKE|ORDER|BY|GROUP|HAVING|ASC|DESC|DISTINCT|CASE|WHEN|THEN|ELSE|END|WITH|UNION|ALL|OFFSET|FETCH|EXISTS|COUNT|SUM|AVG|MIN|MAX|CONCAT|REPLACE|CAST|CONVERT)\b|@[\w]+|\b\d+(?:\.\d+)?\b/gi: /"(?:\\.|[^"\\])*"(?:\s*(?=:))?|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
      let html='',cursor=0;for(const match of line.matchAll(tokens)){html+=h(line.slice(cursor,match.index));const token=match[0];const kind=language==='sql'?(token.startsWith('--')?'comment':token.startsWith("'")?'string':token.startsWith('[')?'identifier':token.startsWith('@')?'parameter':/^\d/.test(token)?'number':'keyword'):(token.startsWith('"')?line.slice(match.index+token.length).trimStart().startsWith(':')?'key':'string':/^[-\d]/.test(token)?'number':'keyword');html+=`<span class="wp-code-${kind}">${h(token)}</span>`;cursor=match.index+token.length;}return html+h(line.slice(cursor));
    }
    const sync = () => {
      // Match the textarea's viewport, excluding its native scrollbars.
      preview.style.width = `${input.clientWidth}px`; preview.style.height = `${input.clientHeight}px`;
      preview.scrollTop = input.scrollTop; preview.scrollLeft = input.scrollLeft;
    };
    const render=()=>{preview.innerHTML=input.value.split('\n').map((line,index)=>`<span class="wp-code-line" data-line="${index+1}">${highlight(line)||' '}</span>`).join('');sync();};
    input.addEventListener('input',render);input.addEventListener('scroll',sync);
    const sizeObserver = new ResizeObserver(sync); sizeObserver.observe(input);
    const removalObserver = new MutationObserver(() => { if (!shell.isConnected) { sizeObserver.disconnect(); removalObserver.disconnect(); } });
    removalObserver.observe(document.body, { childList:true, subtree:true });
    input.addEventListener('keydown',event=>{if(event.key==='Tab' && !event.shiftKey){event.preventDefault();input.setRangeText('  ',input.selectionStart,input.selectionEnd,'end');input.dispatchEvent(new Event('input',{bubbles:true}));}});
    input._renderCode=render;render();
  }
  function field(container, label, value, { multiline = false, type = 'text', code = '' } = {}) {
    const wrapper = document.createElement('label'); wrapper.textContent = label;
    const input = document.createElement(multiline ? 'textarea' : 'input'); if (multiline) { input.className = 'wp-textarea'; input.rows = 3; } else input.type = type;
    input.setAttribute('aria-label', label);
    input.value = value ?? ''; if (type === 'checkbox') wrapper.prepend(input); else wrapper.appendChild(input); container.appendChild(wrapper); if(code)codeField(input,code);return input;
  }
  function slugId(text, fallback) {
    const slug = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).replace(/_+$/, '');
    return /^[a-z]/.test(slug) ? slug : `${fallback}${slug ? `_${slug}` : ''}`;
  }
  // Keep an ID in step with its name until the user types an ID of their own.
  function autoId(source, target, fallback) {
    if (target.readOnly) return;
    target.dataset.auto = String(!target.value || target.value === slugId(source.value, fallback));
    const sync = () => { if (target.dataset.auto === 'true') target.value = slugId(source.value, fallback); };
    source.addEventListener('input', sync); target.addEventListener('input', () => { target.dataset.auto = String(!target.value); }); sync();
  }
  // Common rules become checkboxes; the saved instructions text stays a plain sentence list.
  const guardrails = [
    'Chỉ dùng thông tin người dùng đã cung cấp, không tự đoán giá trị còn thiếu.',
    'Không đổi nguồn dữ liệu mặc định của ứng dụng.',
    'Không có dữ liệu thì báo chưa có số liệu, không coi là 0.'
  ];
  function splitGuardrails(instructions, isNew) {
    let notes = String(instructions || '');
    const checked = guardrails.map(rule => { const found = notes.includes(rule); if (found) notes = notes.replace(rule, ''); return found || (isNew && !instructions); });
    return { notes: notes.replace(/[ \t]{2,}/g, ' ').trim(), checked };
  }
  const advancedPreference = 'wp-editor-advanced';
  function readAdvancedPreference() { try { return localStorage.getItem(advancedPreference) === '1'; } catch (_) { return false; } }
  const captions = { mapping: 'Trường kết quả', schema: 'Kiểu dữ liệu và giới hạn', properties: 'Các trường dữ liệu', required: 'Trường bắt buộc', presentation: 'Cách hiển thị', labels: 'Nhãn hiển thị', input: 'Đầu vào thử nghiệm', expected: 'Kết quả mong đợi', stepResults: 'Dữ liệu giả lập từng bước', type: 'Kiểu dữ liệu', format: 'Định dạng', enum: 'Giá trị được phép', items: 'Cấu trúc mỗi phần tử', minimum: 'Giá trị nhỏ nhất', maximum: 'Giá trị lớn nhất', minLength: 'Độ dài tối thiểu', maxLength: 'Độ dài tối đa', additionalProperties: 'Cho phép trường khác', emptyText: 'Thông báo khi trống', sourceId: 'Nguồn dữ liệu', sql: 'Câu truy vấn', parameters: 'Tham số', tables: 'Bảng được phép', binding: 'Nguồn truy vấn', filename: 'Tên file', rows: 'Dữ liệu xuất', milliseconds: 'Thời gian chờ (ms)' };
  function resultMappingEditor(container, mappings) {
    const group = document.createElement('section'); group.className = 'wp-mapping-list'; container.appendChild(group);
    const help = document.createElement('p'); help.className = 'wp-section-help'; help.textContent = 'Mỗi thẻ là một cột kết quả. Cột nguồn và quan hệ liên kết với cấu trúc bảng; tên hiển thị được kiểm tra theo mapping đang active khi chạy.'; group.appendChild(help);
    const list = document.createElement('div'); group.appendChild(list); const rows = [];
    function add(original) {
      const card = document.createElement('article'); card.className = 'wp-mapping-card'; list.appendChild(card);
      const header = document.createElement('div'); header.className = 'wp-mapping-heading'; const title = document.createElement('strong'); header.append(icon('fa-table-columns'), title); card.appendChild(header);
      const row = { original }; rows.push(row);
      const remove = button('', () => { rows.splice(rows.indexOf(row), 1); card.remove(); }); remove.className = 'wp-field-remove'; remove.setAttribute('aria-label', 'Xóa cột kết quả'); remove.appendChild(icon('fa-trash-can')); header.appendChild(remove);
      const grid = document.createElement('div'); grid.className = 'wp-form-grid'; card.appendChild(grid);
      const key = field(grid, 'Cột trong kết quả SQL', original.key), label = field(grid, 'Tên hiển thị', original.label);
      key.placeholder = 'Tên cột hoặc bí danh trong SELECT'; label.placeholder = 'Tên người dùng nhìn thấy';
      const source = document.createElement('p'); source.className = 'wp-mapping-source'; card.appendChild(source);
      const technical = document.createElement('details'); technical.className = 'wp-advanced'; technical.innerHTML = '<summary>Liên kết với cấu trúc bảng</summary>'; card.appendChild(technical);
      const note = document.createElement('p'); note.className = 'wp-section-help'; note.textContent = 'Các mã này dùng để đối chiếu với bảng và quan hệ đã định nghĩa. Đổi liên kết cần đồng bộ câu SQL tương ứng.'; technical.appendChild(note);
      const table = field(technical, 'ID bảng nguồn', original.tableId), column = field(technical, 'Cột nguồn trong bảng', original.columnName), relation = field(technical, 'ID quan hệ (để trống nếu lấy trực tiếp)', original.relationId);
      function describe() { title.textContent = label.value || key.value || 'Cột kết quả mới'; source.textContent = `Bảng nguồn: ${table.value ? table.value.split('::').slice(-2).join('.') : 'Chưa liên kết'} · Cột: ${column.value || 'Chưa chọn'} · ${relation.value ? 'Lấy tên qua quan hệ' : 'Lấy giá trị trực tiếp'}`; }
      [key, label, table, column, relation].forEach(input => input.addEventListener('input', describe)); describe();
      row.read = () => {
        const result = { ...original };
        for (const [name, input] of [['key', key], ['label', label], ['tableId', table], ['columnName', column], ['relationId', relation]]) {
          if (input.value !== String(original[name] ?? '')) result[name] = name === 'relationId' && !input.value.trim() ? null : input.value;
        }
        return result;
      };
    }
    mappings.forEach(add); const addButton = button('Thêm cột liên kết', () => add({ key: '', label: '', tableId: '', columnName: '', relationId: null })); addButton.prepend(icon('fa-plus')); group.appendChild(addButton);
    return () => rows.map(row => row.read());
  }
  function chooseFieldType(onChoose, sqlOnly = false) {
    const dialog = modal(sqlOnly ? 'Thêm nguồn truy vấn' : 'Bạn muốn thêm loại dữ liệu nào?');
    const choices = sqlOnly ? [
      ['sql', 'Truy vấn SQL', 'Tạo sẵn ô câu truy vấn, nguồn kết nối, bảng và tham số.'],
      ['api', 'API', 'HTTP/HTTPS, phương thức, xác thực, header, body và dữ liệu từ bước trước.'],
      ['file', 'File trong Thư viện', 'Đọc nội dung tài liệu hoặc bảng dữ liệu CSV, Excel, JSON.'],
      ['previous', 'Kết quả bước trước', 'Dùng lại toàn bộ kết quả hoặc một phần dữ liệu của bước đã chạy.']
    ] : [
      ['string', 'Văn bản', 'Tên, mô tả hoặc một giá trị dạng chữ.'],
      ['number', 'Số', 'Số lượng hoặc giá trị tính toán.'],
      ['boolean', 'Có / Không', 'Một lựa chọn bật hoặc tắt.'],
      ['object', 'Nhóm trường', 'Gom nhiều thông tin liên quan vào cùng nhóm.'],
      ['array', 'Danh sách', 'Nhiều mục có cùng cấu trúc.']
    ];
    const list = document.createElement('div'); list.className = 'wp-type-options'; dialog.body.appendChild(list);
    choices.forEach(([type, title, hint]) => {
      const option = button('', () => { dialog.backdrop.remove(); onChoose(type); }); option.className = 'wp-type-option';
      const heading = document.createElement('strong'); heading.textContent = title; const detail = document.createElement('span'); detail.textContent = hint;
      const visual=document.createElement('span'); visual.className='wp-type-choice-icon'; visual.appendChild(icon({sql:'fa-database',api:'fa-globe',file:'fa-file-lines',previous:'fa-arrow-turn-down',string:'fa-font',number:'fa-hashtag',boolean:'fa-toggle-on',object:'fa-layer-group',array:'fa-list'}[type]));
      const copy=document.createElement('span'); copy.className='wp-type-choice-copy'; copy.append(heading,detail); option.append(visual,copy,icon('fa-chevron-right')); list.appendChild(option);
    });
    dialog.footer.appendChild(button('Hủy', () => dialog.backdrop.remove())); list.querySelector('button')?.focus();
  }
  function referenceInput(container, label, value, context = {}) {
    const input = field(container,label,value);
    const picker = document.createElement('select'); picker.className = 'wp-reference-picker'; picker.setAttribute('aria-label', `Lấy dữ liệu cho ${label}`); picker.appendChild(new Option('Lấy từ đầu vào hoặc bước trước…',''));
    const template = context.template;
    for (const [key, slot] of Object.entries(template?.inputs || {})) picker.appendChild(new Option(`Đầu vào · ${slot.label || key}`, `{{input.${key}}}`));
    const consumer = template?.workflow.steps.findIndex(step => step.config?.bindingRef === context.bindingKey) ?? -1;
    const previous = consumer < 0 ? template?.workflow.steps || [] : template.workflow.steps.slice(0,consumer);
    previous.forEach(step => {
      const paths = new Set(['']);
      if (['sql','source'].includes(step.type)) { paths.add('.rows'); paths.add('.rowCount'); if(step.type === 'source') paths.add('.data');
        const binding = template.bindings?.[step.config.bindingRef]; (binding?.resultMapping || []).forEach(column => paths.add(`.rows.0.${column.key}`));
      }
      Object.keys(step.config?.mapping || {}).forEach(key => paths.add(`.${key}`));
      paths.forEach(suffix => picker.appendChild(new Option(`${step.name || step.id} · ${suffix ? suffix.slice(1) : 'Toàn bộ kết quả'}`, `{{steps.${step.id}${suffix}}}`)));
    });
    picker.onchange = () => { if (picker.value) { input.value = picker.value; input.dispatchEvent(new Event('input', { bubbles:true })); } };
    input.parentElement.appendChild(picker); return input;
  }
  function multipartEditor(container, initial, context) {
    const list=document.createElement('div');list.className='wp-multipart-list';container.appendChild(list);const rows=[];
    let documentsRequest;
    function add(name,value) {
      const card=document.createElement('article');card.className='wp-mapping-card';list.appendChild(card);const grid=document.createElement('div');grid.className='wp-form-grid';card.appendChild(grid);
      const key=field(grid,'Tên trường gửi lên',name),wrapper=document.createElement('label');wrapper.textContent='Loại nội dung';const type=document.createElement('select');type.setAttribute('aria-label','Loại nội dung');type.append(new Option('Văn bản / dữ liệu','text'),new Option('File trong Thư viện','file'));type.value=value && typeof value==='object' && value.documentId?'file':'text';wrapper.appendChild(type);grid.appendChild(wrapper);
      const host=document.createElement('div');card.appendChild(host);let read,active=type.value;const cache={[active]:value};
      function render(){host.replaceChildren();const current=cache[active];if(active==='file'){
        const id=referenceInput(host,'File cần gửi (mã hoặc tham chiếu)',current?.documentId,context);const label=document.createElement('label');label.textContent='Chọn tài liệu';const select=document.createElement('select');select.setAttribute('aria-label','Chọn tài liệu');select.appendChild(new Option('Chọn file trong Thư viện…',''));label.appendChild(select);host.appendChild(label);
        documentsRequest ||= api('/api/library');documentsRequest.then(documents=>{if(!select.isConnected)return;documents.forEach(document=>select.appendChild(new Option(document.title || document.name || document.id,document.id)));select.value=id.value;}).catch(failure=>notify(failure.message,true));select.onchange=()=>{id.value=select.value;};
        read=()=>({...current,documentId:id.value});
      }else{const input=referenceInput(host,'Giá trị trường',current && typeof current==='object'?'':current,context);read=()=>input.value;}}
      render();type.onchange=()=>{cache[active]=read();active=type.value;render();};const row={read:()=>[key.value.trim(),read()]};rows.push(row);card.appendChild(button('Xóa mục',()=>{rows.splice(rows.indexOf(row),1);card.remove();}));
    }
    Object.entries(initial).forEach(([name,value])=>add(name,value));container.appendChild(button('Thêm',()=>add('', '')));
    return ()=>{const result=Object.create(null);rows.forEach(row=>{const [key,value]=row.read();if(!key || ['__proto__','constructor','prototype'].includes(key) || Object.hasOwn(result,key))throw new Error('Tên trường multipart phải khác nhau và không được trống.');result[key]=value;});return result;};
  }
  function sourceEditor(container, value, context) {
    const card = document.createElement('section'); card.className = 'wp-source-form'; container.appendChild(card);
    const heading = document.createElement('h4'); heading.textContent = { api:'API',file:'File trong Thư viện',previous:'Kết quả bước trước' }[value.type]; card.appendChild(heading);
    const readers = {};
    if(value.type === 'api') {
      const selectField=(host,label,options,current)=>{const wrapper=document.createElement('label');wrapper.textContent=label;const select=document.createElement('select');select.setAttribute('aria-label',label);options.forEach(([key,name])=>select.appendChild(new Option(name,key)));select.value=current;wrapper.appendChild(select);host.appendChild(wrapper);return select;};
      const method=selectField(card,'Phương thức',['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].map(name=>[name,name]),value.method || 'GET');readers.method=()=>method.value;
      method.dataset.method = method.value;
      [...method.options].forEach(option => { option.dataset.method = option.value; });
      const url=field(card,'Địa chỉ API HTTP/HTTPS',value.url); url.placeholder='https://…/resource/{{steps.lookup.rows.0.ID}}'; readers.url=()=>url.value;
      const authType=selectField(card,'Xác thực',[['none','Không xác thực'],['bearer','Bearer token'],['basic','Basic Auth'],['apiKey','API key']],value.auth?.type || 'none');
      const requestRow=document.createElement('div');requestRow.className='wp-api-request-row';card.insertBefore(requestRow,method.parentElement);
      method.parentElement.classList.add('wp-api-method');url.parentElement.classList.add('wp-api-url');authType.parentElement.classList.add('wp-api-auth-type');
      requestRow.append(method.parentElement,url.parentElement,authType.parentElement);
      const authHost=document.createElement('div');authHost.className='wp-api-auth';card.appendChild(authHost);const authCache={[authType.value]:value.auth || {type:'none'}};let activeAuth=authType.value,readAuth;
      function renderAuth(){authHost.replaceChildren();authHost.hidden=activeAuth==='none';const auth=authCache[activeAuth] || {type:activeAuth},fields={};
        const add=(key,label,current)=>{const input=field(authHost,label,current);fields[key]=()=>input.value;};
        if(activeAuth==='bearer'){add('tokenEnv','Biến môi trường chứa token',auth.tokenEnv);const token=referenceInput(authHost,'Hoặc lấy token từ bước trước',auth.token,context);fields.token=()=>token.value;}
        if(activeAuth==='basic'){const username=referenceInput(authHost,'Tên đăng nhập',auth.username,context);fields.username=()=>username.value;add('passwordEnv','Biến môi trường chứa mật khẩu',auth.passwordEnv);}
        if(activeAuth==='apiKey'){add('name','Tên header / tham số API key',auth.name);add('valueEnv','Biến môi trường chứa API key',auth.valueEnv);const location=selectField(authHost,'Gửi API key ở',[['header','Header'],['query','Query string']],auth.location || 'header');fields.location=()=>location.value;}
        readAuth=()=>{const result={...auth,type:activeAuth};Object.entries(fields).forEach(([key,read])=>{const next=read();if(next)result[key]=next;else delete result[key];});return result;};
      }
      renderAuth();authType.onchange=()=>{authCache[activeAuth]=readAuth();activeAuth=authType.value;renderAuth();};readers.auth=()=>readAuth();
      readers.headers=structuredField(card,'Header gửi tới API',value.headers || {},'', '',{...context,referencesAll:true});
      const dataPath=field(card,'Đường dẫn dữ liệu trong JSON (để trống lấy toàn bộ)',value.dataPath); dataPath.placeholder='Ví dụ: data.items'; readers.dataPath=()=>dataPath.value;
      readers.query=structuredField(card,'Tham số gửi tới API',value.query || {},'', '', { ...context,referencesAll:true });
      const bodyFormat=selectField(card,'Dữ liệu gửi (body)',[['none','Không gửi body'],['json','JSON'],['text','Văn bản'],['form','Form URL encoded'],['multipart','Multipart / gửi file'],['binary','Nội dung file (binary)']],value.bodyFormat || (value.body===undefined?'none':'json'));
      const bodyHost=document.createElement('div');card.appendChild(bodyHost);const bodyCache={[bodyFormat.value]:value.body};let activeBody=bodyFormat.value,readBody=()=>undefined;
      function renderBody(){bodyHost.replaceChildren();const current=bodyCache[activeBody];
        if(activeBody==='none'){readBody=()=>undefined;return;}
        if(activeBody==='binary'){const input=referenceInput(bodyHost,'Mã file trong Thư viện',typeof current==='object'?current?.documentId:current,context);readBody=()=>input.value;return;}
        const full=referenceInput(bodyHost,'Lấy toàn bộ body từ bước trước (tùy chọn)',typeof current==='string' && /^\{\{/.test(current)?current:'',context);
        const editor=document.createElement('div');bodyHost.appendChild(editor);
        const initial=activeBody==='text'?(typeof current==='string' && !/^\{\{/.test(current)?current:''):current && typeof current==='object'?current:{};
        const read=activeBody==='multipart'?multipartEditor(editor,initial,context):activeBody==='json'?structuredField(editor,'Body JSON',initial,'','',{...context,referencesAll:true}):valueEditor(editor,initial,'Nội dung body','',{...context,referencesAll:true});
        if(activeBody==='json')editor.firstElementChild.open=true;
        readBody=()=>full.value || read();
      }
      renderBody();bodyFormat.onchange=()=>{try{bodyCache[activeBody]=readBody();activeBody=bodyFormat.value;renderBody();}catch(failure){bodyFormat.value=activeBody;notify(failure.message,true);}};
      method.onchange=()=>{method.dataset.method=method.value;if(['GET','HEAD'].includes(method.value)){bodyFormat.value='none';bodyFormat.onchange();}};
      readers.bodyFormat=()=>bodyFormat.value;readers.body=()=>readBody();
      const response=selectField(card,'Kiểu phản hồi',[['json','JSON'],['text','Văn bản'],['binary','File tải xuống'],['auto','Tự nhận diện']],value.responseFormat || 'json');readers.responseFormat=()=>response.value;
      const advanced=document.createElement('details');advanced.className='wp-advanced';advanced.innerHTML='<summary>Thời gian chờ và redirect</summary>';card.appendChild(advanced);
      const timeout=field(advanced,'Thời gian chờ (ms)',value.timeoutMs || 30000,{type:'number'}),redirects=field(advanced,'Số lần redirect tối đa (cùng origin)',value.maxRedirects || 0,{type:'number'});timeout.min=1000;timeout.max=60000;redirects.min=0;redirects.max=5;
      readers.timeoutMs=()=>Number(timeout.value);readers.maxRedirects=()=>Number(redirects.value);
    }
    if(value.type === 'file') {
      const wrapper=document.createElement('label'); wrapper.textContent='Chọn file'; const picker=document.createElement('select'); picker.appendChild(new Option('Chọn tài liệu trong Thư viện…',''));
      picker.appendChild(new Option(value.documentId || 'Chưa chọn',value.documentId || '')); picker.value=value.documentId || ''; wrapper.appendChild(picker); card.appendChild(wrapper);
      api('/api/library').then(documents=>{ if(!picker.isConnected)return; documents.forEach(document=>{if(![...picker.options].some(option=>option.value===document.id))picker.appendChild(new Option(document.title || document.name || document.id,document.id));}); }).catch(failure=>notify(failure.message,true));
      const id=referenceInput(card,'Mã file hoặc tham chiếu từ bước trước',value.documentId,context); picker.onchange=()=>{id.value=picker.value;}; readers.documentId=()=>id.value;
      const formatLabel=document.createElement('label'); formatLabel.textContent='Định dạng dữ liệu'; const format=document.createElement('select');
      [['auto','Tự nhận diện'],['text','Nội dung văn bản'],['json','JSON'],['csv','Bảng CSV'],['xlsx','Bảng Excel']].forEach(([key,name])=>format.appendChild(new Option(name,key)));format.value=value.format || 'auto';formatLabel.appendChild(format);card.appendChild(formatLabel);readers.format=()=>format.value;
      const sheet=field(card,'Tên sheet Excel (để trống dùng sheet đầu)',value.sheet); readers.sheet=()=>sheet.value;
    }
    if(value.type === 'previous') { const input=referenceInput(card,'Dữ liệu cần kế thừa',value.reference,context); input.placeholder='Chọn kết quả bước đã chạy ở danh sách bên dưới'; readers.reference=()=>input.value; }
    return () => { const result={...value}; Object.entries(readers).forEach(([key,read])=>{const next=read(); if(JSON.stringify(next)!==JSON.stringify(value[key] ?? ''))result[key]=next;});return result; };
  }
  function sqlParametersEditor(container, parameters, context) {
    const section=document.createElement('section');section.className='wp-source-parameters';container.appendChild(section);
    const heading=document.createElement('h4');heading.textContent='Tham số SQL';section.appendChild(heading);
    const hint=document.createElement('p');hint.className='wp-section-help';hint.textContent='Mỗi tham số @name lấy giá trị từ đầu vào, kết quả bước trước hoặc giá trị cố định. Câu SQL phải khai báo cùng tên tham số.';section.appendChild(hint);
    const list=document.createElement('div');section.appendChild(list);const rows=[];
    function add(name,original) {
      const card=document.createElement('article');card.className='wp-mapping-card';list.appendChild(card);const grid=document.createElement('div');grid.className='wp-form-grid';card.appendChild(grid);
      const key=field(grid,'Tên tham số (không có @)',name);const typeLabel=document.createElement('label');typeLabel.textContent='Kiểu dữ liệu';const type=document.createElement('select');[['string','Văn bản'],['integer','Số nguyên'],['number','Số'],['boolean','Có / Không'],['date','Ngày']].forEach(([value,label])=>type.appendChild(new Option(label,value)));type.value=original.type || 'string';typeLabel.appendChild(type);grid.appendChild(typeLabel);
      const initial=Object.hasOwn(original,'slot')?`{{input.${original.slot}}}`:original.value ?? '';
      const input=referenceInput(card,'Giá trị tham số',initial,context);const row={};rows.push(row);
      row.read=()=>{const result={...original,type:type.value};if(input.value!==String(initial)){
        delete result.slot;delete result.value;const slot=input.value.match(/^\{\{input\.([\w.-]+)\}\}$/);
        if(slot)result.slot=slot[1];else result.value=/\{\{/.test(input.value)||type.value==='string'||type.value==='date'?input.value:type.value==='boolean'?input.value==='true':input.value.trim()?Number(input.value):null;
      }return [key.value.trim(),result];};
      const remove=button('Xóa tham số',()=>{rows.splice(rows.indexOf(row),1);card.remove();});card.appendChild(remove);
    }
    Object.entries(parameters).forEach(([name,mapping])=>add(name,mapping));section.appendChild(button('Thêm tham số',()=>{const slot=Object.keys(context.template?.inputs || {})[0];add('',slot?{slot,type:context.template.inputs[slot].schema.format==='date'?'date':context.template.inputs[slot].schema.type}:{value:'',type:'string'});}));
    return ()=>{const result=Object.create(null);rows.forEach(row=>{const [key,mapping]=row.read();if(!key || ['__proto__','constructor','prototype'].includes(key) || Object.hasOwn(result,key))throw new Error('Tên tham số phải khác nhau và không được trống.');result[key]=mapping;});return result;};
  }
  function valueEditor(container, value, label = 'Giá trị', propertyKey = '', context = {}) {
    if(value && typeof value === 'object' && ['api','file','previous'].includes(value.type)) return sourceEditor(container,value,context);
    if(propertyKey === 'parameters' && value && typeof value === 'object' && !Array.isArray(value)) return sqlParametersEditor(container,value,context);
    if (propertyKey === 'resultMapping' && Array.isArray(value) && value.every(item => item && typeof item === 'object' && !Array.isArray(item))) return resultMappingEditor(container, value);
    if (value !== null && typeof value === 'object') {
      const group = document.createElement('fieldset'); group.className = 'wp-value-group';
      const legend = document.createElement('legend'); legend.textContent = label; group.appendChild(legend); container.appendChild(group);
      const list = document.createElement('div'); group.appendChild(list); const rows = [], array = Array.isArray(value);
      const technical = !array && typeof value.sql === 'string' ? document.createElement('details') : null;
      if (technical) { technical.className = 'wp-advanced wp-query-advanced'; technical.innerHTML = '<summary>Cấu hình truy vấn nâng cao</summary><p class="wp-section-help">Nguồn kết nối, bảng được phép, tham số và mapping của truy vấn. Các thiết lập này vẫn được giữ khi lưu mẫu.</p>'; }
      function add(key, child) {
        const row = document.createElement('div'); row.className = 'wp-value-row' + (child !== null && typeof child === 'object' ? ' wp-complex-row' : '') + (array ? ' wp-array-row' : '') + (key === 'sql' ? ' wp-sql-row' : '');
        const keyInput = array ? null : field(row, 'Tên trường', key);
        if (!array && key !== 'sql' && ['string', 'number'].includes(typeof child)) row.classList.add('wp-scalar-row');
        const fieldType=propertyKey==='bindings'?(child?.type || (typeof child?.sql==='string'?'sql':'object')):key==='sql' && typeof child==='string'?'sql':child===null?'null':Array.isArray(child)?'array':typeof child;
        const typeNames={sql:'SQL',api:'API',file:'File',previous:'Bước trước',object:'Nhóm',array:'Danh sách',string:'Văn bản',number:'Số',boolean:'Có / Không',null:'Trống'};
        const badge=typeBadge(typeNames[fieldType] || fieldType);row.classList.add('wp-typed-row');
        if(keyInput) { const label=keyInput.parentElement; const heading=document.createElement('span'); heading.className='wp-field-heading'; heading.append(label.firstChild,badge); label.prepend(heading); }
        if (key === 'resultMapping' && keyInput) keyInput.parentElement.hidden = true;
        if (technical && key === 'sql' && keyInput) keyInput.parentElement.hidden = true;
        const content = document.createElement('div'); row.appendChild(content);
        const childContext = propertyKey === 'bindings' ? {...context,bindingKey:key} : context;
        const read = valueEditor(content, child, propertyKey==='bindings'?`Cấu hình ${typeNames[fieldType] || fieldType}`:array ? `Mục ${rows.length + 1}` : captions[key] || 'Giá trị', array ? '' : key, childContext);
        if (!keyInput) {
          const label = content.querySelector(':scope > label');
          if (label) {
            const heading = document.createElement('span'); heading.className = 'wp-field-heading';
            heading.append(label.firstChild, badge); label.prepend(heading);
          } else content.prepend(badge);
        }
        const item = { keyInput, read }; rows.push(item);
        const remove = button('', () => { rows.splice(rows.indexOf(item), 1); row.remove(); if(propertyKey==='bindings' && context.template?.bindings)delete context.template.bindings[keyInput.value]; }); remove.className = 'wp-field-remove'; remove.appendChild(icon('fa-trash-can')); remove.title = array ? 'Xóa mục' : 'Xóa trường'; remove.setAttribute('aria-label', array ? 'Xóa mục' : `Xóa trường ${key}`); row.appendChild(remove); (technical && key !== 'sql' ? technical : list).appendChild(row);
        if(propertyKey==='bindings' && keyInput) {
          row.classList.add('wp-source-card');
          // Keep the delete button outside the label: label activation would
          // otherwise forward clicks on its heading to the delete button.
        }
        if (technical && key === 'sql') remove.hidden = true;
      }
      Object.entries(value).forEach(([key, child]) => add(key, child));
      if (technical) group.appendChild(technical);
      const tools = document.createElement('div'); tools.className = 'wp-inline-actions';
      const addButton = button('Thêm', () => chooseFieldType(kind => {
        if (['sql','api','file','previous'].includes(kind)) {
          let number = 1; while (rows.some(row => row.keyInput?.value.trim() === `query_${number}`)) number++;
          const sources = [...new Set(Object.values(value).map(binding => binding?.dbSourceId).filter(Boolean))];
          const defaults = { sql:{ sql:'',dbSourceId:sources.length===1?sources[0]:'',tables:[],parameters:{},resultMapping:[] },api:{type:'api',url:'',method:'GET',query:{},dataPath:''},file:{type:'file',documentId:'',format:'auto',sheet:''},previous:{type:'previous',reference:''} };
          add(`query_${number}`,defaults[kind]);
          if(context.template) { context.template.bindings ||= {}; context.template.bindings[`query_${number}`]=defaults[kind]; }
        } else add(array ? String(rows.length) : '', ({ string: '', number: 0, boolean: false, object: {}, array: [] })[kind]);
        list.lastElementChild?.querySelector('input,textarea,select')?.focus();
      }, propertyKey === 'bindings'));
      addButton.prepend(icon('fa-plus')); addButton.setAttribute('aria-label', propertyKey === 'bindings' ? 'Thêm nguồn truy vấn' : `Thêm vào ${label}`); tools.appendChild(addButton); (technical || group).appendChild(tools);
      return () => {
        if (array) return rows.map(item => item.read());
        const result = Object.create(null);
        for (const item of rows) { const key = item.keyInput.value.trim(); if (!key || ['__proto__', 'constructor', 'prototype'].includes(key) || Object.hasOwn(result, key)) throw new Error('Tên trường phải khác nhau và không được để trống.'); result[key] = item.read(); }
        return result;
      };
    }
    if (typeof value === 'boolean') { const input = field(container, label, '', { type: 'checkbox' }); input.checked = value; return () => input.checked; }
    if (value === null) { const hint = document.createElement('p'); hint.textContent = `${label}: không có giá trị`; container.appendChild(hint); return () => null; }
    const sql = propertyKey === 'sql' && typeof value === 'string';
    const input = typeof value === 'string' && (context.referencesAll || propertyKey === 'value') ? referenceInput(container,label,value,context) : field(container, label, value, { type: typeof value === 'number' ? 'number' : 'text', multiline: typeof value === 'string' && (sql || value.includes('\n')) });
    if (sql) { input.classList.add('wp-sql-editor'); input.rows = 10; codeField(input,'sql'); }
    if (typeof value === 'number') input.step = 'any';
    return () => { if (typeof value !== 'number') return input.value; if (!input.value.trim() || !Number.isFinite(Number(input.value))) throw new Error(`${label}: hãy nhập số hợp lệ.`); return Number(input.value); };
  }
  function structuredField(container, label, value, hint = '', propertyKey = '', context = {}) {
    const section = document.createElement('details'); section.className = 'wp-editor-section';
    const summary = document.createElement('summary'); summary.textContent = label; section.appendChild(summary); container.appendChild(section);
    if (hint) { const text = document.createElement('p'); text.textContent = hint; section.appendChild(text); }
    const content = document.createElement('div'); section.appendChild(content); let read = valueEditor(content, value, label, propertyKey,context);
    const advanced = document.createElement('details'); advanced.className = 'wp-advanced'; const title = document.createElement('summary'); title.textContent = 'Nâng cao: chỉnh JSON'; advanced.appendChild(title); section.appendChild(advanced);
    const raw = field(advanced, 'JSON dành cho quản trị kỹ thuật', '', { multiline: true,code:'json' }); raw.classList.add('workflow-json-editor','short'); let dirty = false;
    raw.oninput = () => { dirty = true; try { const parsed = JSON.parse(raw.value); content.replaceChildren(); read = valueEditor(content, parsed, label, propertyKey,context); dirty = false; } catch (_) { /* Show parse error on save without losing the last valid form. */ } };
    advanced.ontoggle = () => { if (advanced.open && !dirty) {raw.value = JSON.stringify(read(), null, 2);raw._renderCode?.();} };
    return () => dirty ? JSON.parse(raw.value) : read();
  }
  function slotsEditor(container, initial) {
    const section = document.createElement('section'); section.className = 'wp-slot-section'; section.innerHTML = '<h4>Thông tin cần hỏi người dùng</h4><p>Thêm ô nhập và câu hỏi để người dùng bổ sung khi chạy quy trình.</p>'; container.appendChild(section);
    const list = document.createElement('div'); section.appendChild(list); const rows = [];
    function add(key, slot) {
      const card = document.createElement('fieldset'); card.className = 'wp-slot-card wp-business-field'; const legend = document.createElement('legend'); legend.append(icon('fa-keyboard'), document.createTextNode(' ' + (slot.label || 'Ô nhập mới'))); card.appendChild(legend); list.appendChild(card);
      const grid = document.createElement('div'); grid.className = 'wp-form-grid'; card.appendChild(grid);
      const id = field(grid, 'Mã trường', key), label = field(grid, 'Tên hiển thị', slot.label || key);
      id.parentElement.classList.add('wp-advanced-only'); if (!key) autoId(label, id, 'field');
      const ask = field(card, 'Câu hỏi khi thiếu thông tin', slot.ask || '');
      const typeWrap = document.createElement('label'); typeWrap.textContent = 'Kiểu ô nhập'; const type = document.createElement('select');
      [['string', 'Văn bản'], ['date', 'Ngày tháng'], ['integer', 'Số nguyên'], ['number', 'Số thập phân'], ['boolean', 'Có / Không'], ['object', 'Nhóm thông tin'], ['array', 'Danh sách']].forEach(([key, text]) => type.appendChild(new Option(text, key)));
      type.value = slot.schema.format === 'date' ? 'date' : slot.schema.type; typeWrap.appendChild(type); grid.appendChild(typeWrap);
      const required = field(grid, 'Bắt buộc nhập', '', { type: 'checkbox' }); required.checked = slot.required === true;
      const choices = field(card, 'Các lựa chọn cho người dùng (mỗi dòng một giá trị)', (slot.schema.enum || []).map(value => typeof value === 'object' ? JSON.stringify(value) : String(value)).join('\n'), { multiline: true });
      const limits = document.createElement('div'); limits.className = 'wp-form-grid wp-advanced-only'; card.appendChild(limits);
      const minimum = field(limits, 'Giá trị tối thiểu', slot.schema.minimum ?? '', { type: 'number' }), maximum = field(limits, 'Giá trị tối đa', slot.schema.maximum ?? '', { type: 'number' }); minimum.step = maximum.step = 'any';
      const minLength = field(limits, 'Số ký tự tối thiểu', slot.schema.minLength ?? '', { type: 'number' }), maxLength = field(limits, 'Số ký tự tối đa', slot.schema.maxLength ?? '', { type: 'number' });
      const useDefault = field(card, 'Dùng giá trị mặc định khi người dùng chưa cung cấp', '', { type: 'checkbox' }); useDefault.checked = Object.hasOwn(slot, 'default');
      const defaultHost = document.createElement('div'); card.appendChild(defaultHost); const defaultRead = valueEditor(defaultHost, slot.default ?? '', 'Giá trị mặc định'); defaultHost.hidden = !useDefault.checked; useDefault.onchange = () => { defaultHost.hidden = !useDefault.checked; };
      const restSchema = { ...slot.schema }; for (const key of ['type', 'format', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength']) delete restSchema[key];
      const more = structuredField(card, 'Cấu trúc nhóm và giới hạn khác (nâng cao)', restSchema); card.lastElementChild.classList.add('wp-advanced-only');
      const extras = { ...slot }; for (const key of ['label', 'ask', 'schema', 'required', 'default']) delete extras[key];
      const readExtras = structuredField(card, 'Điều kiện bổ sung (nâng cao)', extras); card.lastElementChild.classList.add('wp-advanced-only');
      const item = { read: () => {
        const schema = { ...more(), type: type.value === 'date' ? 'string' : type.value }; if (type.value === 'date') schema.format = 'date'; else if (slot.schema.format && slot.schema.format !== 'date') schema.format = slot.schema.format;
        for (const [key, input] of [['minimum', minimum], ['maximum', maximum], ['minLength', minLength], ['maxLength', maxLength]]) if (input.value !== '') schema[key] = Number(input.value);
        const originalChoices = (slot.schema.enum || []).map(value => typeof value === 'object' ? JSON.stringify(value) : String(value)).join('\n');
        if (choices.value === originalChoices && slot.schema.enum) schema.enum = structuredClone(slot.schema.enum);
        else if (choices.value.trim()) schema.enum = choices.value.split('\n').map(value => value.trim()).filter(Boolean).map(value => { if (['integer', 'number'].includes(schema.type)) { if (!Number.isFinite(Number(value))) throw new Error('Lựa chọn phải là số hợp lệ.'); return Number(value); } if (schema.type === 'boolean') { if (!['true', 'false'].includes(value)) throw new Error('Lựa chọn Có/Không dùng true hoặc false.'); return value === 'true'; } return value; });
        const result = { ...readExtras(), label: label.value, ask: ask.value, required: required.checked, schema };
        if (useDefault.checked) { const value = defaultRead(); result.default = ['number', 'integer'].includes(schema.type) && typeof value === 'string' ? Number(value) : schema.type === 'boolean' && typeof value === 'string' ? value === 'true' : value; }
        return [id.value.trim(), result];
      } }; rows.push(item);
      card.appendChild(button('Xóa ô nhập', () => { rows.splice(rows.indexOf(item), 1); card.remove(); }));
    }
    Object.entries(initial).forEach(([key, slot]) => add(key, slot)); section.appendChild(button('Thêm ô nhập', () => add('', { label: '', schema: { type: 'string' }, required: true })));
    return () => { const result = Object.create(null); for (const item of rows) { const [key, slot] = item.read(); if (!key || Object.hasOwn(result, key) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Mã ô nhập không được trống hoặc trùng nhau.'); result[key] = slot; } return result; };
  }
  async function refresh() {
    const panel=document.getElementById('workflow-plugin-panel'), message=document.getElementById('wp-message');
    panel?.setAttribute('aria-busy','true');
    if(message) { message.classList.add('tab-loading-label'); message.style.color=''; message.innerHTML='<span class="wp-library-loader" aria-hidden="true"></span><span>Đang tải mẫu nghiệp vụ<span class="wp-loading-detail">Chuẩn bị kịch bản của bạn…</span></span>'; }
    const packagesContainer = document.getElementById('wp-packages');
    const previousPackageNodes = packagesContainer ? [...packagesContainer.childNodes] : [];
    if (packagesContainer) {
      packagesContainer.replaceChildren();
      for (let index = 0; index < 3; index++) {
        const skeleton = document.createElement('div'); skeleton.className = 'wp-skeleton-card'; skeleton.setAttribute('aria-hidden', 'true');
        skeleton.innerHTML = window.workflowSkeletonCardMarkup();
        packagesContainer.appendChild(skeleton);
      }
    }
    try {
    const accountRequest = api('/api/auth/me');
    const packagesRequest = accountRequest.then(account => account.account?.role === 'admin' ? api('/api/workflow-plugins') : { packages: [] });
    // Usage counts are a nicety on the cards: a failure here must not block the list.
    const usageRequest = accountRequest.then(account => account.account?.role === 'admin' ? api('/api/workflow-plugins/usage').catch(() => ({ usage: {} })) : { usage: {} });
    const [account, catalog, runs, packages, usage] = await Promise.all([accountRequest, api('/api/question-templates'), api('/api/automation-runs?summary=1'), packagesRequest, usageRequest]);
    state.admin = account.account?.role === 'admin'; state.templates = catalog.templates; state.runs = runs.runs; state.settings = catalog.settings;
    // The server lists packages by last update; keep cards in creation order so a card does not jump to the top after it is switched on or off.
    state.packages = [...packages.packages].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(a.id).localeCompare(String(b.id))); state.usage = usage.usage || {};
    render();
    if(message) message.replaceChildren();
    } catch(failure) { packagesContainer?.replaceChildren(...previousPackageNodes); notify(failure.message,true); throw failure; }
    finally { message?.classList.remove('tab-loading-label'); panel?.removeAttribute('aria-busy'); packagesContainer?.querySelectorAll('.wp-skeleton-card').forEach(node => node.remove()); }
  }
  function render() {
    const toolbar = document.getElementById('wp-toolbar'); if (!toolbar) return;
    toolbar.replaceChildren(); const heading = document.querySelector('#workflow-plugin-panel > .module-section-heading'); heading.querySelector('.wp-status')?.remove(); const status = document.createElement('span'); status.className = 'wp-status' + (state.settings.enabled ? ' enabled' : ''); status.textContent = state.settings.enabled ? 'Đang hoạt động' : 'Chưa bật'; heading.appendChild(status);
    const toolbarActions = document.createElement('div'); toolbarActions.className = 'wp-toolbar-actions';
    const refreshButton = button('Làm mới', refresh); refreshButton.classList.add('wp-refresh'); refreshButton.prepend(icon('fa-rotate')); toolbarActions.appendChild(refreshButton);
    const search = document.createElement('input'); search.type = 'search'; search.placeholder = 'Tìm mẫu nghiệp vụ…'; search.value = state.search; search.setAttribute('aria-label', 'Tìm mẫu và nhóm nghiệp vụ'); search.className = 'wp-search'; const searchBox = document.createElement('label'); searchBox.className = 'wp-search-box'; searchBox.append(icon('fa-magnifying-glass'), search); toolbar.appendChild(searchBox);
    const domains = document.createElement('select'); domains.setAttribute('aria-label', 'Lọc lĩnh vực');
    const draftDomains = state.admin ? state.packages.flatMap(record => record.draft.templates.map(template => template.domain || record.draft.manifest.domain || '')) : [];
    for (const domain of ['', ...new Set([...state.templates.map(template => template.domain), ...draftDomains].filter(Boolean))]) { const option = document.createElement('option'); option.value = domain; option.textContent = domain || 'Tất cả'; domains.appendChild(option); }
    domains.value = state.domain; const domainBox = document.createElement('div'); domainBox.className = 'wp-domain-filter'; domainBox.append(icon('fa-filter'), domains); toolbar.appendChild(domainBox);
    const layoutSwitch = document.createElement('div'); layoutSwitch.className = 'wp-layout-switch'; layoutSwitch.setAttribute('role', 'group'); layoutSwitch.setAttribute('aria-label', 'Kiểu hiển thị nghiệp vụ');
    const nextLayout = state.layout === 'grid' ? 'list' : 'grid';
    const layoutControl = button('', () => { state.layout = nextLayout; render(); document.querySelector('#wp-toolbar .wp-layout-switch button')?.focus(); });
    const layoutLabel = nextLayout === 'list' ? 'Chuyển sang dạng danh sách' : 'Chuyển sang dạng lưới';
    layoutControl.appendChild(icon(nextLayout === 'list' ? 'fa-list' : 'fa-table-cells-large')); layoutControl.title = layoutLabel; layoutControl.setAttribute('aria-label', layoutLabel); layoutSwitch.appendChild(layoutControl);
    toolbar.appendChild(layoutSwitch);
    const matches = definition => (!state.domain || definition.domain === state.domain) && `${definition.name} ${definition.description || ''} ${(definition.tags || []).join(' ')}`.toLocaleLowerCase().includes(state.search.toLocaleLowerCase());
    search.oninput = () => { state.search = search.value; render(); const input = document.querySelector('#wp-toolbar input'); input.focus(); input.setSelectionRange(state.search.length, state.search.length); }; domains.onchange = () => { state.domain = domains.value; render(); };
    if (state.admin) {
      const connectAI = button('Kết nối Claude / Codex', aiConnectionDialog); connectAI.classList.add('wp-ai-connect'); connectAI.title = 'Cho phép Claude hoặc Codex tạo và cập nhật mẫu nghiệp vụ qua MCP.'; connectAI.prepend(icon('fa-plug')); toolbarActions.appendChild(connectAI);
      if (!state.settings.enabled && !state.settings.disabledByEnvironment) toolbarActions.appendChild(button('Bật workflow/plugin', async () => { await api('/api/workflow-plugins/settings', 'PUT', { enabled: true, revision: state.settings.revision }); await refresh(); }));
      const importButton = button('Nhập nhóm nghiệp vụ', () => importDialog()); importButton.prepend(icon('fa-arrow-up-from-bracket')); toolbarActions.appendChild(importButton);
      const createButton = button('Tạo mẫu', () => editDialog({ draft: blankBundle(), revision: null })); createButton.className = 'btn-primary wp-create-template'; createButton.prepend(icon('fa-plus')); toolbarActions.appendChild(createButton);
    }
    for (const control of toolbarActions.children) {
      if (control.classList.contains('wp-create-template') || control.classList.contains('wp-ai-connect')) continue;
      const label = control.textContent;
      const symbol = control.querySelector('i') || icon('fa-power-off');
      control.replaceChildren(symbol); control.title = label; control.setAttribute('aria-label', label); control.classList.add('wp-toolbar-icon');
    }
    const toolbarFilters = document.createElement('div'); toolbarFilters.className = 'wp-toolbar-filters'; toolbarFilters.append(searchBox, domainBox, layoutSwitch); toolbar.append(toolbarFilters, toolbarActions);
    const packages = document.getElementById('wp-packages'); packages.replaceChildren(); packages.classList.toggle('wp-list-layout', state.layout === 'list');
    document.querySelector('#wp-drafts-section .wp-section-heading').appendChild(toolbar);
    document.getElementById('wp-drafts-section').hidden = false;
    document.querySelector('#wp-drafts-section h3').textContent = state.admin ? 'Thiết kế nghiệp vụ' : 'Mẫu nghiệp vụ';
    document.querySelector('#wp-drafts-section .wp-section-heading p').textContent = state.admin ? 'Soạn kịch bản và chạy thử trước khi đưa vào hội thoại.' : 'Chọn mẫu hoặc hỏi trợ lý về nghiệp vụ để bắt đầu.';
    for (const record of state.packages) for (const [templateIndex, definition] of record.draft.templates.entries()) {
      const domain = definition.domain || record.draft.manifest.domain || '';
      if (!matches({ ...record.draft.manifest, ...definition, domain })) continue;
      const card = document.createElement('article'); card.className = 'workflow-manager-card';
      card.dataset.templateId = definition.id;
      const published = record.published && JSON.stringify(record.published.templates.find(item => item.id === definition.id)) === JSON.stringify(definition);
      card.classList.toggle('wp-draft-card', !published);
      card.innerHTML = `<h3>${h(definition.name)}</h3><p class="wp-template-description">${h(definition.description)}</p><div class="wp-template-stats"><span><i class="fa-regular fa-clock" aria-hidden="true"></i> ${definition.workflow.steps.length} bước</span><span>${Object.keys(definition.inputs).length} ô nhập</span>${placeholderFixtureCount(definition.fixtures) ? '<span class="wp-test-placeholder" title="Trường hợp chạy thử còn giá trị giả, chưa phát hành được"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> Dữ liệu thử còn giá trị giả</span>' : `<span class="${record.lastTest?.passed ? 'wp-test-passed' : ''}" title="Chạy bằng dữ liệu giả lập, chưa thực thi truy vấn thật"><i class="fa-solid ${record.lastTest?.passed ? 'fa-circle-check' : 'fa-circle-minus'}" aria-hidden="true"></i> ${record.lastTest ? (record.lastTest.passed ? 'Chạy thử đạt' : 'Chạy thử chưa đạt') : 'Chưa chạy thử'}</span>`}</div>`;
      const used = state.usage?.[`${record.id}/${definition.id}`];
      if (record.published) {
        const usage = document.createElement('span'); usage.className = 'wp-usage-stat'; usage.append(icon('fa-chart-simple'), document.createTextNode(used?.total ? ` Đã dùng ${used.total} lần` : ' Chưa có lượt dùng'));
        if (used?.total) usage.title = [`${used.succeeded} lượt thành công`, used.failed ? `${used.failed} lượt lỗi` : '', used.lastAt ? `lần gần nhất ${new Date(used.lastAt).toLocaleString('vi-VN')}` : ''].filter(Boolean).join(' · ');
        if (used?.failed && used.failed * 4 >= used.total) usage.classList.add('wp-usage-warning');
        card.querySelector('.wp-template-stats')?.appendChild(usage);
      }
      decorateCard(card, definition);
      const cardHead = card.querySelector('.wp-template-head');
      const cardCopy = document.createElement('div'); cardCopy.className = 'wp-template-heading-copy';
      const publication = document.createElement('span'); publication.className = 'wp-publication-badge' + (published ? ' published' : ''); publication.textContent = published ? 'Đã phát hành' : 'Bản nháp'; publication.title = `${record.draft.manifest.name} · Bản nháp v${record.draft.manifest.version}${record.published ? ` · Đã phát hành v${record.published.manifest.version}` : ''}`;
      cardCopy.append(publication, cardHead.querySelector('h3')); cardHead.appendChild(cardCopy);
      const enabled = button('', async () => { await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}/enabled`, 'POST', { enabled: !record.enabled, revision: record.revision }); await refresh(); });
      enabled.className = 'wp-card-enabled'; enabled.setAttribute('role', 'switch'); enabled.setAttribute('aria-checked', String(Boolean(record.enabled))); enabled.setAttribute('aria-label', `Kích hoạt nhóm${record.draft.manifest.name}`); enabled.title = 'Áp dụng cho toàn bộ mẫu trong gói'; enabled.append(icon(record.enabled ? 'fa-toggle-on' : 'fa-toggle-off')); cardHead.appendChild(enabled);
      const available = state.templates.find(template => template.id === `${record.id}/${definition.id}`);
      cardMetadata(card,domain,[...(record.draft.manifest.tags||[]),...(definition.tags||[])],Boolean(available));
      const actions = document.createElement('div'); actions.className = 'workflow-card-actions';
      actions.appendChild(button('Sửa mẫu', () => editDialog(record, templateIndex)));
      if (available) actions.appendChild(chatButton(available));
      if (available) actions.appendChild(button('Thử kịch bản', async () => { const { execution } = await api('/api/automation-runs', 'POST', { templateId: available.id, inputs: {}, conversationId: `manual-${crypto.randomUUID()}`, requestId: crypto.randomUUID() }); showRun(execution); await refresh(); }));
      const deleteTemplate = button('Xóa mẫu', async () => { if (!await confirmDelete(`Xóa mẫu “${definition.name}”? Mẫu sẽ không còn được chọn cho tác vụ mới.`)) return; await api(`/api/question-templates/${encodeURIComponent(`${record.id}/${definition.id}`)}`, 'DELETE', { revision: record.revision }); await refresh(); }); deleteTemplate.classList.add('wp-danger-action'); actions.appendChild(deleteTemplate);
      for (const [label, operation] of [['Kiểm tra cấu hình', 'validate'], ['Chạy thử', 'test'], ['Phát hành', 'publish']]) actions.appendChild(button(label, async () => { const report = await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}/${operation}`, 'POST', { revision: record.revision }); if (report.results) showFixtureReport(report); await refresh(); }));
      actions.appendChild(button(record.enabled ? 'Vô hiệu hóa' : 'Kích hoạt', async () => { await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}/enabled`, 'POST', { enabled: !record.enabled, revision: record.revision }); await refresh(); }));
      actions.appendChild(button('Sửa thông tin nhóm', () => editDialog(record, templateIndex, { showPackage: true })));
      actions.appendChild(button('Thêm mẫu vào nhóm', () => editDialog(record, record.draft.templates.length, { addTemplate: true })));
      // A copy starts as a new unsaved group, so the original and its published versions stay untouched.
      actions.appendChild(button('Nhân bản mẫu', () => {
        const copy = structuredClone(definition); copy.id = ''; copy.name = `${definition.name} (bản sao)`;
        const { domain: groupDomain, tags: groupTags } = record.draft.manifest;
        editDialog({ draft: { manifest: { id: '', name: `${record.draft.manifest.name} (bản sao)`, version: 1, engineContractVersion: 1, ...(groupDomain ? { domain: groupDomain } : {}), ...(groupTags?.length ? { tags: [...groupTags] } : {}) }, templates: [copy] }, revision: null });
      }));
      actions.appendChild(button('Xuất nhóm nghiệp vụ', () => { const blob = new Blob([JSON.stringify(record.published || record.draft, null, 2)], { type: 'application/json' }); const anchor = document.createElement('a'); anchor.href = URL.createObjectURL(blob); anchor.download = `${record.id}.json`; anchor.click(); setTimeout(() => URL.revokeObjectURL(anchor.href), 1000); }));
      if (record.published) {
        actions.appendChild(button('Tùy chỉnh theo phạm vi', () => overlayDialog(record)));
        actions.appendChild(button('Lịch sử phiên bản', () => rollbackDialog(record)));
      }
      const more = document.createElement('details'); more.className = 'wp-more-menu';
      const trigger = document.createElement('summary'); trigger.setAttribute('role', 'button'); trigger.setAttribute('aria-label', 'Thêm thao tác'); trigger.setAttribute('aria-expanded', 'false'); trigger.appendChild(icon('fa-ellipsis')); more.appendChild(trigger);
      const menu = document.createElement('div'); menu.className = 'wp-more-items'; more.appendChild(menu);
      const icons = { 'Sửa mẫu': 'fa-pen', 'Chạy thử': 'fa-flask', 'Phát hành': 'fa-cloud-arrow-up', 'Kiểm tra cấu hình': 'fa-check-double', 'Xuất nhóm nghiệp vụ': 'fa-download', 'Sửa thông tin nhóm': 'fa-folder-open', 'Thêm mẫu vào nhóm': 'fa-plus', 'Nhân bản mẫu': 'fa-copy', 'Vô hiệu hóa': 'fa-pause', 'Kích hoạt': 'fa-play', 'Xóa mẫu': 'fa-trash-can', 'Tùy chỉnh theo phạm vi': 'fa-sliders', 'Lịch sử phiên bản': 'fa-clock-rotate-left' };
      for (const action of [...actions.children]) {
        const label = action.textContent; action.prepend(icon(icons[label] || 'fa-gear'));
        if (label === 'Sửa mẫu') action.classList.add('wp-edit-primary');
        if (!['Sửa mẫu', 'Chạy thử', 'Phát hành', 'Dùng trong chat'].includes(label)) menu.appendChild(action);
      }
      menu.addEventListener('click', event => { if (event.target.closest('button')) more.open = false; });
      more.addEventListener('toggle', () => {
        trigger.setAttribute('aria-expanded', String(more.open)); if (!more.open) return;
        document.querySelectorAll('.wp-more-menu[open]').forEach(item => { if (item !== more) item.open = false; });
        // The card grid is its own scroll box, so open upward when the menu would be clipped at its bottom edge.
        more.classList.remove('wp-more-up');
        const box = packages.getBoundingClientRect(), items = menu.getBoundingClientRect();
        if (items.bottom > box.bottom && items.height < trigger.getBoundingClientRect().top - box.top) more.classList.add('wp-more-up');
      });
      more.addEventListener('keydown', event => { if (event.key === 'Escape') { more.open = false; trigger.focus(); } });
      actions.appendChild(more);
      card.appendChild(actions); packages.appendChild(card);
    }
    const templates = packages;
    for (const template of state.admin ? [] : state.templates.filter(matches)) {
      const card = document.createElement('article'); card.className = 'workflow-manager-card'; card.innerHTML = `<h3>${h(template.name)}</h3><p>${h(template.description)}</p><small>v${template.packageVersion}${template.overlayVersion ? ` · Tùy chỉnh v${template.overlayVersion}` : ''}</small>`;
      decorateCard(card, template);
      cardMetadata(card,template.domain,template.tags,true);
      const examples = document.createElement('p'); examples.className = 'wp-example'; examples.textContent = template.examples?.[0] ? `Cách hỏi: “${template.examples[0]}”` : 'Hỏi trợ lý về nghiệp vụ này để bắt đầu.'; card.appendChild(examples);
      card.appendChild(chatButton(template));
      if (state.admin) card.appendChild(button('Thử kịch bản', async () => { const { execution } = await api('/api/automation-runs', 'POST', { templateId: template.id, inputs: {}, conversationId: `manual-${crypto.randomUUID()}`, requestId: crypto.randomUUID() }); showRun(execution); await refresh(); })); templates.appendChild(card);
    }
    if (!packages.children.length && state.admin) emptyState(packages, 'fa-pen-ruler', 'Chưa có mẫu đang thiết kế', state.search || state.domain ? 'Thử đổi từ khóa hoặc lĩnh vực để tìm mẫu.' : 'Chọn Tạo mẫu để định nghĩa nghiệp vụ, hoặc Nạp 5 mẫu để bắt đầu từ ví dụ.');
    if (!templates.children.length && !state.admin) emptyState(templates, 'fa-comment-dots', 'Chưa có mẫu sẵn sàng', state.search || state.domain ? 'Không có mẫu phù hợp với bộ lọc hiện tại.' : 'Mẫu sẽ xuất hiện tại đây sau khi quản trị viên kiểm thử và phát hành.');
    const runs = document.getElementById('wp-runs'); runs.replaceChildren();
    for (const execution of state.runs) { const row = button(`${execution.name} · ${statuses[execution.status]} · ${new Date(execution.updatedAt).toLocaleString('vi-VN')}`, () => showRun(execution)); row.classList.add('workflow-run-row'); runs.appendChild(row); }
    if (!state.runs.length) emptyState(runs, 'fa-clock-rotate-left', 'Chưa có lần thực hiện nào', 'Khi bạn hỏi một nghiệp vụ trong chat, tiến trình và kết quả sẽ được lưu tại đây.');
  }
  document.addEventListener('click', event => { document.querySelectorAll('.wp-more-menu[open]').forEach(menu => { if (!menu.contains(event.target)) menu.open = false; }); });
  function chatButton(template) { return button('Dùng trong chat', async () => { await window.switchMainTab('page_chat'); const input = document.getElementById('page-chat-user-input'); if (input) { input.value = template.examples?.[0] || template.name; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus(); } }); }
  function blankTemplate() {
    return { id: '', name: 'Nghiệp vụ mới', description: '', examples: [], inputs: {}, allowedCapabilities: ['data.transform'], workflow: { steps: [{ id: 'prepare', name: 'Chuẩn bị kết quả', type: 'transform', config: { mapping: {} } }] }, output: { mapping: {}, schema: { type: 'object', properties: {}, additionalProperties: true } }, fixtures: [{ input: {}, expected: {} }] };
  }
  function blankBundle() { return { manifest: { id: '', name: 'Nghiệp vụ mới', version: 1, engineContractVersion: 1 }, templates: [blankTemplate()] }; }
  function outputForm(container, initial) {
    if (initial.schema.type !== 'object' || Array.isArray(initial.mapping) || typeof initial.mapping !== 'object') return structuredField(container, 'Kết quả trả về trong chat', initial);
    const section = document.createElement('details'); section.className = 'wp-editor-section wp-output-section';
    section.innerHTML = '<summary><i class="fa-solid fa-table-list" aria-hidden="true"></i> Kết quả trả về trong chat</summary><p class="wp-section-help">Mỗi dòng là một cột trong câu trả lời. Đặt tên dễ hiểu và chọn giá trị lấy từ bước xử lý.</p>'; container.appendChild(section);
    const list = document.createElement('div'); section.appendChild(list); const rows = [];
    function add(key, schema, mapped) {
      const card = document.createElement('div'); card.className = 'wp-output-column'; list.appendChild(card);
      const heading = document.createElement('div'); heading.className = 'wp-output-column-heading'; heading.appendChild(icon('fa-table-columns')); const caption = document.createElement('strong'); caption.textContent = initial.presentation?.labels?.[key] || key || 'Cột mới'; heading.appendChild(caption); card.appendChild(heading);
      const grid = document.createElement('div'); grid.className = 'wp-form-grid'; card.appendChild(grid);
      const code = field(grid, 'Mã cột', key), label = field(grid, 'Tên hiển thị', initial.presentation?.labels?.[key] || key);
      label.oninput = () => { caption.textContent = label.value || code.value || 'Cột mới'; };
      const wrap = document.createElement('label'); wrap.textContent = 'Kiểu dữ liệu'; const type = document.createElement('select'); type.setAttribute('aria-label', 'Kiểu dữ liệu cột');
      [['string', 'Văn bản'], ['date', 'Ngày tháng'], ['integer', 'Số nguyên'], ['number', 'Số thập phân'], ['boolean', 'Có / Không'], ['object', 'Nhóm thông tin'], ['array', 'Danh sách']].forEach(([key, text]) => type.appendChild(new Option(text, key))); type.value = schema?.format === 'date' ? 'date' : schema?.type || 'string'; wrap.appendChild(type); grid.appendChild(wrap);
      const required = field(grid, 'Bắt buộc có trong kết quả', '', { type: 'checkbox' }); required.checked = (initial.schema.required || []).includes(key);
      const mappedRead = valueEditor(card, mapped === undefined ? '' : mapped, 'Giá trị lấy từ kịch bản');
      const hint = document.createElement('p'); hint.className = 'wp-field-hint'; hint.textContent = 'Ví dụ: {{steps.prepare.code}} lấy mã từ bước prepare.'; card.appendChild(hint);
      const extraSchema = { ...(schema || {}) }; delete extraSchema.type; delete extraSchema.format;
      const constraints = structuredField(card, 'Giới hạn dữ liệu (nâng cao)', extraSchema);
      const row = { read: () => { const resultSchema = { ...constraints(), type: type.value === 'date' ? 'string' : type.value }; if (type.value === 'date') resultSchema.format = 'date'; else if (schema?.format && schema.format !== 'date') resultSchema.format = schema.format; return { key: code.value.trim(), label: label.value, schema: resultSchema, mapped: mappedRead(), required: required.checked }; } }; rows.push(row);
      const remove = button('', () => { rows.splice(rows.indexOf(row), 1); card.remove(); }); remove.className = 'wp-field-remove'; remove.setAttribute('aria-label', 'Xóa cột kết quả'); remove.appendChild(icon('fa-trash-can')); heading.appendChild(remove);
    }
    const keys = [...new Set([...Object.keys(initial.schema.properties || {}), ...Object.keys(initial.mapping)])]; keys.forEach(key => add(key, initial.schema.properties?.[key], initial.mapping[key]));
    const addButton = button('Thêm cột kết quả', () => add('', { type: 'string' }, '')); addButton.prepend(icon('fa-plus')); section.appendChild(addButton);
    return () => {
      const result = structuredClone(initial); result.mapping = {}; result.schema.properties = {}; const required = [];
      for (const row of rows) { const item = row.read(); if (!item.key || Object.hasOwn(result.mapping, item.key) || ['__proto__', 'constructor', 'prototype'].includes(item.key)) throw new Error('Mã cột kết quả phải khác nhau và không được trống.'); result.mapping[item.key] = item.mapped; result.schema.properties[item.key] = item.schema; if (item.required) required.push(item.key); if (item.label !== (initial.presentation?.labels?.[item.key] || item.key)) { result.presentation ||= {}; result.presentation.labels ||= {}; result.presentation.labels[item.key] = item.label; } }
      if (initial.schema.required || required.length) result.schema.required = required;
      return result;
    };
  }
  function nodeForm(container, type, config, template, onSourceSelected, onAddSource) {
    const value = structuredClone(config), readers = {};
    const text = (key, label, fallback = '') => { const input = field(container, label, value[key] ?? fallback); readers[key] = () => input.value; };
    const choose = (key, label, options, fallback) => {
      const wrap = document.createElement('label'); wrap.textContent = label; const select = document.createElement('select'); select.setAttribute('aria-label',label); options.forEach(([key, name]) => select.appendChild(new Option(name, key))); select.value = value[key] ?? fallback; wrap.appendChild(select); container.appendChild(wrap); readers[key] = () => select.value;
    };
    if (type === 'chart') { readers.data = valueEditor(container, value.data ?? '', 'Dữ liệu biểu đồ'); text('x', 'Cột tháng'); text('y', 'Cột sản lượng'); text('title', 'Tiêu đề'); text('unit', 'Đơn vị', 'kWh'); }
    if (type === 'transform') readers.mapping = valueEditor(container, value.mapping || {}, 'Trường dữ liệu cần tạo');
    if (['condition', 'assert'].includes(type)) {
      choose('operator', 'Phép so sánh', [['equals', 'Bằng'], ['notEquals', 'Khác'], ['greaterThan', 'Lớn hơn'], ['lessThan', 'Nhỏ hơn'], ['exists', 'Có giá trị'], ['contains', 'Chứa'], ['in', 'Thuộc danh sách']], 'equals');
      readers.left = valueEditor(container, value.left ?? '', 'Vế trái (giữ kiểu dữ liệu)');
      readers.right = valueEditor(container, value.right ?? '', 'Giá trị so sánh');
      if (type === 'assert') text('message', 'Thông báo khi không đạt', 'Dữ liệu chưa hợp lệ.');
    }
    if (type === 'delay') { const input = field(container, 'Thời gian chờ (mili giây)', value.delayMs ?? 1000, { type: 'number' }); input.min = 0; input.max = 60000; readers.delayMs = () => Number(input.value); }
    if (['sql','source'].includes(type)) {
      const options=Object.entries(template.bindings || {}).map(([key,binding])=>[key,`${key} · ${binding.type || 'sql'}`]);
      choose('bindingRef','Nguồn dữ liệu sử dụng',options,value.bindingRef || options[0]?.[0] || '');
      const select=container.lastElementChild.querySelector('select');
      const hint=document.createElement('p'); hint.className='wp-section-help'; container.appendChild(hint);
      const update=()=>{const previous=select.value;select.replaceChildren();Object.entries(template.bindings || {}).forEach(([key,binding])=>select.appendChild(new Option(`${key} · ${binding.type || 'sql'}`,key)));if([...select.options].some(option=>option.value===previous))select.value=previous;
        if(!select.options.length) select.appendChild(new Option('Chưa có nguồn dữ liệu',''));
        hint.textContent='Danh sách lấy từ tab Nguồn dữ liệu. Thêm nguồn SQL, API, file hoặc kết quả bước trước tại tab đó để có thêm lựa chọn.';
      };
      update();
      select.onchange=()=>onSourceSelected?.(select.value,template.bindings?.[select.value]?.type || 'sql');
      select.addEventListener('focus',update); select.addEventListener('pointerdown',update);
      if(onAddSource) { const add=button('Thêm nguồn dữ liệu',onAddSource); add.prepend(icon('fa-plus')); container.appendChild(add); }
    }
    if (type === 'collect') {
      const picked = [];
      for (const [key, slot] of Object.entries(template.inputs)) { const input = field(container, slot.label || key, '', { type: 'checkbox' }); input.checked = (value.slots || []).includes(key); picked.push([key, input]); }
      readers.slots = () => picked.filter(([, input]) => input.checked).map(([key]) => key);
      if (!picked.length) { const hint = document.createElement('p'); hint.textContent = 'Định nghĩa ô nhập ở phần nhận diện nghiệp vụ trước khi chọn thông tin cần thu thập.'; container.appendChild(hint); }
    }
    if (type === 'export') { readers.data = valueEditor(container, value.data ?? '', 'Dữ liệu xuất'); text('filename', 'Tên file', 'Bao_cao'); choose('format', 'Định dạng file', [['csv', 'CSV'], ['xlsx', 'Excel']], 'csv'); }
    for (const key of Object.keys(readers)) delete value[key];
    const extras = structuredField(container, 'Cấu hình bổ sung (nâng cao)', value);
    return () => ({ ...extras(), ...Object.fromEntries(Object.entries(readers).map(([key, read]) => [key, read()])) });
  }
  function fixturesForm(container, initial, getInputs, getOutput) {
    const section = document.createElement('details'); section.className = 'wp-editor-section wp-fixtures-section';
    section.innerHTML = '<summary><i class="fa-solid fa-flask" aria-hidden="true"></i> Các trường hợp chạy thử</summary><p class="wp-section-help">Lưu ý: các bước đọc CSDL dùng dữ liệu giả lập trong phần nâng cao, chưa chạy câu truy vấn thật.</p>'; container.appendChild(section);
    const list = document.createElement('div'); section.appendChild(list); const cases = [];
    function valuesForm(host, current, definitions, labels, mode = 'expected') {
      if (!current || typeof current !== 'object' || Array.isArray(current)) return valueEditor(host, current, 'Kết quả mong đợi');
      const readers = [];
      for (const key of new Set([...Object.keys(definitions), ...Object.keys(current)])) {
        const schema = definitions[key]?.schema || definitions[key] || { type: 'string' }, label = labels[key] || key;
        const row = document.createElement('div'); row.className = 'wp-test-value'; host.appendChild(row);
        const required = mode === 'input' && definitions[key]?.required === true;
        const include = field(row, label, '', { type: 'checkbox' }); include.checked = required || Object.hasOwn(current, key); include.parentElement.classList.add('wp-test-field-heading'); include.parentElement.prepend(include);
        // Required inputs are always sent, so a checkbox would only invite mistakes.
        if (required) include.hidden = true;
        else if (mode === 'input') { include.title = 'Bật nếu trường hợp này có nhập thông tin này'; const optional = document.createElement('small'); optional.className = 'wp-test-optional'; optional.textContent = 'không bắt buộc'; include.parentElement.appendChild(optional); }
        else include.title = 'So sánh trường này khi chạy thử';
        const content = document.createElement('div'); row.appendChild(content);
        const initial=Object.hasOwn(current,key)?current[key]:schema.type==='boolean'?false:['integer','number'].includes(schema.type)?0:schema.type==='object'?{}:schema.type==='array'?[]:'';
        const complex=initial!==null && typeof initial==='object'; let editor=content;
        if(complex) {
          row.classList.add('wp-test-complex');
          const details=document.createElement('details'); details.className='wp-test-data-details';
          const summary=document.createElement('summary'); summary.textContent=Array.isArray(initial)?`${initial.length} mục · Xem và chỉnh dữ liệu`:`${Object.keys(initial).length} trường · Xem và chỉnh dữ liệu`; details.appendChild(summary); content.appendChild(details); editor=details;
        }
        const read = valueEditor(editor, initial, label);
        if(!complex) { const valueLabel=editor.querySelector(':scope > label'); if(valueLabel?.firstChild?.nodeType===Node.TEXT_NODE) valueLabel.firstChild.remove(); }
        const dateInput = !complex && schema.format === 'date' ? editor.querySelector('input') : null;
        if (dateInput && (initial === '' || /^\d{4}-\d{2}-\d{2}$/.test(initial))) dateInput.type = 'date';
        content.hidden = !include.checked; include.onchange = () => { content.hidden = !include.checked; }; readers.push([key, include, read]);
      }
      if (!readers.length) { const hint = document.createElement('p'); hint.textContent = 'Không có trường dữ liệu trong trường hợp này.'; host.appendChild(hint); }
      return () => Object.fromEntries(readers.filter(([, include]) => include.checked).map(([key, , read]) => [key, read()]));
    }
    function add(fixture) {
      const card = document.createElement('article'); card.className = 'wp-fixture-card'; list.appendChild(card);
      const title = document.createElement('div'); title.className = 'wp-output-column-heading'; title.appendChild(icon('fa-vial-circle-check')); card.appendChild(title);
      const caseName = field(title, 'Tên trường hợp', fixture.name || `Trường hợp ${cases.length + 1}`);
      const grid = document.createElement('div'); grid.className = 'wp-fixture-grid'; card.appendChild(grid);
      const inputHost = document.createElement('section'), expectedHost = document.createElement('section'); inputHost.innerHTML = '<h4><i class="fa-solid fa-arrow-right-to-bracket" aria-hidden="true"></i> Dữ liệu đầu vào</h4>'; expectedHost.innerHTML = '<h4><i class="fa-solid fa-circle-check" aria-hidden="true"></i> Kết quả mong đợi</h4>'; grid.append(inputHost, expectedHost);
      const expectedHint=document.createElement('p'); expectedHint.className='wp-section-help'; expectedHint.textContent='Chỉ chọn các trường cần so sánh khi chạy thử.'; expectedHost.appendChild(expectedHint);
      const inputs = getInputs(), output = getOutput();
      const readInput = valuesForm(inputHost, fixture.input, inputs, Object.fromEntries(Object.entries(inputs).map(([key, slot]) => [key, slot.label || key])), 'input');
      if (isPlaceholder(fixture.input)) { const warning = document.createElement('p'); warning.className = 'wp-fixture-warning'; warning.setAttribute('role', 'note'); warning.append(icon('fa-triangle-exclamation'), document.createTextNode(' Trường hợp này còn giá trị giả (dạng __TÊN__). Hãy thay bằng dữ liệu thật đã đối chiếu, mẫu không phát hành được khi còn giá trị giả.')); card.insertBefore(warning, grid); }
      const readExpected = output.schema.type === 'object' ? valuesForm(expectedHost, fixture.expected, output.schema.properties || {}, output.presentation?.labels || {}) : valueEditor(expectedHost, fixture.expected, 'Kết quả mong đợi');
      const extras = { ...fixture }; delete extras.input; delete extras.expected; delete extras.name;
      const readExtras = structuredField(card, 'Dữ liệu giả lập từng bước và tùy chọn khác (nâng cao)', extras);
      const row = { read: () => { const result = { ...readExtras(), input: readInput(), expected: readExpected() }; if (fixture.name !== undefined || caseName.value !== `Trường hợp ${cases.indexOf(row) + 1}`) result.name = caseName.value; return result; } }; cases.push(row);
      const remove = button('', () => { cases.splice(cases.indexOf(row), 1); card.remove(); }); remove.className = 'wp-field-remove'; remove.setAttribute('aria-label', 'Xóa trường hợp chạy thử'); remove.appendChild(icon('fa-trash-can')); title.appendChild(remove);
    }
    initial.forEach(add);
    let definitions = JSON.stringify([getInputs(), getOutput()]);
    section.addEventListener('toggle', () => { if (!section.open) return; try { const current = JSON.stringify([getInputs(), getOutput()]); if (current === definitions) return; const fixtures = cases.map(row => row.read()); list.replaceChildren(); cases.length = 0; fixtures.forEach(add); definitions = current; } catch (failure) { notify(failure.message, true); } });
    const create = button('Thêm trường hợp chạy thử', () => add({ input: {}, expected: getOutput().schema.type === 'object' ? {} : '' })); create.prepend(icon('fa-plus')); section.appendChild(create);
    return () => cases.map(row => row.read());
  }
  function importExamples(bundle, prefix = 'phase1_example') {
    const dialog = modal('Nạp các mẫu minh họa riêng biệt');
    const note = document.createElement('p'); note.textContent = 'Mỗi mẫu được lưu riêng để chỉnh sửa, kiểm thử và phát hành độc lập.'; dialog.body.appendChild(note);
    bundle.templates.forEach(template => { const row = document.createElement('article'); row.className = 'wp-example'; row.textContent = `${template.name} · ${template.workflow.steps.length} bước`; dialog.body.appendChild(row); });
    const errors = document.createElement('p'); errors.setAttribute('role', 'alert'); dialog.body.appendChild(errors);
    dialog.footer.appendChild(button('Import draft', async () => {
      try {
        for (const template of bundle.templates) {
          const id = `${prefix}_${template.id}`, previous = state.packages.find(item => item.id === id);
          if (previous) continue;
          const single = { manifest: { ...bundle.manifest, id, name: template.name }, templates: [structuredClone(template)] };
          if (bundle.legacySkills) single.legacySkills = bundle.legacySkills.filter(skill => skill.id === template.legacySkillRef?.id);
          await api('/api/workflow-plugins', 'POST', { bundle: single, revision: null });
        }
        dialog.backdrop.remove(); await refresh();
      } catch (failure) { errors.textContent = failure.message; await refresh(); }
    }));
  }
  function importDialog(bundle) {
    const dialog = modal('Nhập nhóm nghiệp vụ từ file');
    const file = document.createElement('input'); file.type = 'file'; file.accept = '.json,application/json'; dialog.body.appendChild(file);
    const advanced = document.createElement('details'); advanced.className = 'wp-advanced'; advanced.innerHTML = '<summary>Nâng cao: xem hoặc sửa nội dung nhóm</summary>'; dialog.body.appendChild(advanced);
    const editor = field(advanced, 'Nội dung file (JSON)',JSON.stringify(bundle || { manifest: { id: 'my_package', name: 'Gói mới', version: 1, engineContractVersion: 1 }, templates: [] }, null, 2), { multiline: true });
    const summary = document.createElement('p'); dialog.body.insertBefore(summary, advanced); const describe = () => { try { const data = JSON.parse(editor.value); summary.textContent = `${data.manifest.name} · ${data.templates.length} mẫu quy trình`; } catch (_) { summary.textContent = 'File chưa đúng cấu trúc nhóm nghiệp vụ.'; } }; describe(); file.onchange = async () => { if (file.files[0]) { editor.value = await file.files[0].text(); describe(); } };
    const errors = document.createElement('p'); errors.setAttribute('role', 'alert'); dialog.body.appendChild(errors);
    dialog.footer.appendChild(button('Import draft', async () => { try { const parsed = JSON.parse(editor.value); const previous = state.packages.find(item => item.id === parsed.manifest.id); await api('/api/workflow-plugins', 'POST', { bundle: parsed, revision: previous?.revision ?? null }); dialog.backdrop.remove(); await refresh(); } catch (failure) { errors.textContent = failure.message; } }));
  }
  let configTabsId = 0;
  function configTabs(container, activeIndex, onSelect) {
    const sections = [...container.children].filter(child => child.tagName === 'DETAILS');
    // Panels keep their original indexes; only the tab strip is regrouped: the three business
    // questions first, then the two sections a technical reviewer checks.
    const labels = ['1. Hỏi gì', 'Nguồn dữ liệu', 'Các bước xử lý', '2. Trả về gì', '3. Kiểm tra'];
    const order = [0, 3, 4, 1, 2], businessCount = 3;
    const tabList = document.createElement('div'); tabList.className = 'wp-config-tabs'; tabList.setAttribute('role', 'tablist'); tabList.setAttribute('aria-label', 'Cấu hình chung của mẫu');
    container.insertBefore(tabList, sections[0]);
    const prefix = `wp-config-${++configTabsId}`;
    const tabs = [], panels = [];
    sections.forEach((section, index) => {
      const panel = document.createElement('section'); panel.className = section.className + ' wp-config-tab-panel'; panel.id = `${prefix}-panel-${index}`;
      panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', `${prefix}-tab-${index}`);
      const summary = section.querySelector(':scope > summary');
      const heading = document.createElement('div'); heading.className = 'wp-config-panel-heading';
      heading.append(...summary.childNodes); heading.querySelector(':scope > i:last-child')?.remove();
      summary.remove(); panel.append(heading, ...section.childNodes); section.replaceWith(panel); panels.push(panel);
      const tab = button(labels[index], () => activate(index)); tab.id = `${prefix}-tab-${index}`; tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', panel.id);
      const symbol = heading.querySelector('.wp-config-icon i'); if (symbol) tab.prepend(symbol.cloneNode(true));
      const mark = document.createElement('span'); mark.className = 'wp-tab-mark'; mark.hidden = true; tab.appendChild(mark);
      tabs.push(tab);
      tab.addEventListener('keydown', event => {
        const position = order.indexOf(index);
        const next = event.key === 'ArrowRight' ? (position + 1) % order.length : event.key === 'ArrowLeft' ? (position + order.length - 1) % order.length : event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : null;
        if (next !== null) { event.preventDefault(); activate(order[next]); tabs[order[next]].focus(); }
      });
    });
    order.forEach((index, position) => {
      if (position === businessCount) { const divider = document.createElement('span'); divider.className = 'wp-tab-group-label'; divider.setAttribute('role', 'presentation'); divider.append(icon('fa-screwdriver-wrench'), document.createTextNode(' Dành cho kỹ thuật')); tabList.appendChild(divider); }
      if (position >= businessCount) tabs[index].classList.add('wp-tab-technical');
      tabList.appendChild(tabs[index]);
    });
    function activate(index) {
      tabs.forEach((tab, position) => { tab.setAttribute('aria-selected', String(position === index)); tab.tabIndex = position === index ? 0 : -1; panels[position].hidden = position !== index; });
      onSelect(index);
    }
    const navigation = document.createElement('div'); navigation.className = 'wp-editor-navigation';
    let selectedIndex = activeIndex;
    // Back/next stay inside one group, so the business flow ends at "Kiểm tra" instead of leading into SQL.
    const step = offset => activate(order[order.indexOf(selectedIndex) + offset]);
    const previous = button('Quay lại', () => step(-1));
    const progress = document.createElement('span'); progress.setAttribute('aria-live', 'polite');
    const next = button('Tiếp theo', () => step(1));
    navigation.append(previous, progress, next); container.appendChild(navigation);
    const originalSelect = onSelect;
    onSelect = index => {
      selectedIndex = index; const position = order.indexOf(index), business = position < businessCount;
      previous.hidden = position === 0 || position === businessCount; next.hidden = position === businessCount - 1 || position === order.length - 1;
      progress.textContent = business ? `Bước ${position + 1} / ${businessCount}` : 'Phần dành cho kỹ thuật';
      container.classList.toggle('wp-with-preview', business);
      originalSelect(index);
    };
    activate(activeIndex);
    // problem === '' marks the section complete; a message marks it as needing attention.
    setStatus.activate = index => { activate(index); tabs[index].focus(); };
    return setStatus;
    function setStatus(index, problem) {
      const mark = tabs[index]?.querySelector('.wp-tab-mark'); if (!mark) return;
      mark.hidden = false; mark.className = 'wp-tab-mark ' + (problem ? 'is-warning' : 'is-complete');
      mark.replaceChildren(icon(problem ? 'fa-circle-exclamation' : 'fa-circle-check'));
      const hidden = document.createElement('span'); hidden.className = 'sr-only'; hidden.textContent = problem ? ` — cần bổ sung: ${problem}` : ' — đã đủ'; mark.appendChild(hidden);
      tabs[index].title = problem || 'Đã đủ thông tin';
    }
  }
  function pipelineConnectors(pipeline) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.classList.add('wp-pipeline-connectors'); svg.setAttribute('aria-hidden', 'true'); pipeline.prepend(svg);
    let frame;
    function draw() {
      svg.replaceChildren();
      const bounds = pipeline.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      svg.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);
      const nodes = [...pipeline.querySelectorAll('.wp-node-shell')].map(node => {
        const rect = node.getBoundingClientRect();
        return { left: rect.left - bounds.left, right: rect.right - bounds.left, top: rect.top - bounds.top, bottom: rect.bottom - bounds.top, height: rect.height };
      });
      nodes.slice(0, -1).forEach((from, index) => {
        const to = nodes[index + 1];
        const wrapped = to.top > from.top + from.height / 2;
        const x = wrapped ? (to.left + to.right) / 2 : to.left;
        const y = wrapped ? to.top : to.top + to.height / 2;
        const startX = wrapped ? (from.left + from.right) / 2 : from.right;
        const startY = wrapped ? from.bottom : from.top + from.height / 2;
        const middle = (from.bottom + to.top) / 2;
        const direction = Math.sign(x - startX);
        const radius = Math.min(16, (to.top - from.bottom) / 2, Math.abs(x - startX) / 2);
        const path = document.createElementNS(ns, 'path');
        path.setAttribute('d', wrapped
          ? direction === 0 ? `M ${startX} ${startY} V ${y}`
            : `M ${startX} ${startY} V ${middle - radius} Q ${startX} ${middle} ${startX + direction * radius} ${middle} H ${x - direction * radius} Q ${x} ${middle} ${x} ${middle + radius} V ${y}`
          : `M ${startX + 8} ${startY} C ${(startX + x) / 2} ${startY} ${(startX + x) / 2} ${y} ${x - 8} ${y}`);
        const arrow = document.createElementNS(ns, 'path');
        arrow.setAttribute('d', wrapped ? `M ${x - 4} ${y - 6} L ${x} ${y} L ${x + 4} ${y - 6}` : `M ${x - 14} ${y - 5} L ${x - 8} ${y} L ${x - 14} ${y + 5}`);
        svg.append(path, arrow);
      });
    }
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(draw); };
    const observer = new ResizeObserver(schedule); observer.observe(pipeline);
    pipeline.querySelectorAll('.wp-node-shell').forEach(node => observer.observe(node));
    schedule();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }
  function moveWorkflowStep(steps, from, to) {
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= steps.length || to >= steps.length || from === to) return false;
    [steps[from], steps[to]] = [steps[to], steps[from]];
    return true;
  }
  // Calls the drafting endpoint, which reports each stage as one JSON line, and shows them as a checklist.
  // What a revised draft changes compared with the template in the form, in the author's terms.
  function templateChanges(before, after) {
    const changes = [], labelsOf = template => template.output?.presentation?.labels || {}, sqlOf = template => Object.values(template.bindings || {}).map(binding => binding?.sql || '').filter(Boolean).join('\n\n');
    if (before.name !== after.name) changes.push(`Tên: “${before.name}” → “${after.name}”`);
    if ((before.description || '') !== (after.description || '')) changes.push('Mục đích và phạm vi được viết lại');
    const names = (template, keys) => keys.map(key => template.inputs[key]?.label || key).join(', ');
    const addedInputs = Object.keys(after.inputs || {}).filter(key => !Object.hasOwn(before.inputs || {}, key)), removedInputs = Object.keys(before.inputs || {}).filter(key => !Object.hasOwn(after.inputs || {}, key));
    if (addedInputs.length) changes.push(`Thêm thông tin cần hỏi: ${names(after, addedInputs)}`);
    if (removedInputs.length) changes.push(`Bỏ thông tin cần hỏi: ${names(before, removedInputs)}`);
    const old = labelsOf(before), next = labelsOf(after);
    const addedColumns = Object.keys(next).filter(key => !Object.hasOwn(old, key)), removedColumns = Object.keys(old).filter(key => !Object.hasOwn(next, key)), renamed = Object.keys(next).filter(key => Object.hasOwn(old, key) && old[key] !== next[key]);
    if (addedColumns.length) changes.push(`Thêm cột kết quả: ${addedColumns.map(key => next[key]).join(', ')}`);
    if (removedColumns.length) changes.push(`Bỏ cột kết quả: ${removedColumns.map(key => old[key]).join(', ')}`);
    if (renamed.length) changes.push(`Đổi tên cột: ${renamed.map(key => `${old[key]} → ${next[key]}`).join(', ')}`);
    const exported = template => (template.workflow?.steps || []).some(step => step.type === 'export');
    if (exported(before) !== exported(after)) changes.push(exported(after) ? 'Thêm bước xuất file' : 'Bỏ bước xuất file');
    const added = (after.examples || []).filter(item => !(before.examples || []).includes(item)).length;
    if (added) changes.push(`Thêm ${added} câu hỏi mẫu`);
    const sqlBefore = sqlOf(before), sqlAfter = sqlOf(after);
    if (sqlBefore !== sqlAfter) changes.push('Câu truy vấn thay đổi (xem hai bản bên dưới)');
    return { changes, sqlBefore, sqlAfter, sqlChanged: sqlBefore !== sqlAfter };
  }
  // Shows the changes of a revised draft and resolves true only when the author accepts them.
  function confirmRevision(before, after) {
    return new Promise(resolve => {
      const dialog = modal('Xem thay đổi trước khi áp dụng', { closeOnBackdrop: false }); dialog.backdrop.classList.add('wp-revision-dialog');
      const { changes, sqlBefore, sqlAfter, sqlChanged } = templateChanges(before, after);
      const intro = document.createElement('p'); intro.textContent = changes.length ? 'AI đề xuất các thay đổi sau. Mẫu chỉ đổi khi bạn bấm Áp dụng.' : 'AI không đề xuất thay đổi nào so với mẫu hiện tại.'; dialog.body.appendChild(intro);
      const list = document.createElement('ul'); list.className = 'wp-revision-changes'; changes.forEach(text => { const item = document.createElement('li'); item.textContent = text; list.appendChild(item); }); dialog.body.appendChild(list);
      if (sqlChanged) {
        const compare = document.createElement('div'); compare.className = 'wp-revision-compare';
        for (const [title, sql] of [['Câu truy vấn hiện tại', sqlBefore], ['Câu truy vấn sau khi sửa', sqlAfter]]) { const column = document.createElement('div'), heading = document.createElement('strong'), code = document.createElement('pre'); heading.textContent = title; code.textContent = sql || '(chưa có)'; column.append(heading, code); compare.appendChild(column); }
        dialog.body.appendChild(compare);
      }
      const note = document.createElement('p'); note.className = 'wp-section-help'; note.textContent = 'Sau khi áp dụng, các trường hợp kiểm tra cũ được thay bằng bản nháp. Hãy chạy lại bằng dữ liệu thật ở phần Kiểm tra.'; dialog.body.appendChild(note);
      let settled = false; const finish = accepted => { if (settled) return; settled = true; dialog.backdrop.remove(); resolve(accepted); };
      dialog.backdrop.querySelector('header button').onclick = () => finish(false);
      const apply = button('Áp dụng thay đổi', () => finish(true)); apply.className = 'btn-primary'; apply.disabled = !changes.length;
      dialog.footer.append(button('Bỏ', () => finish(false)), apply);
    });
  }
  async function draftWithProgress(request, host, controls, extra = {}) {
    const controller = new AbortController(), started = Date.now(), steps = [];
    const list = document.createElement('ol'), footer = document.createElement('div'), elapsed = document.createElement('span');
    footer.className = 'wp-ai-progress-footer'; list.className = 'wp-ai-progress-steps';
    const stop = button('Dừng', () => controller.abort()); stop.prepend(icon('fa-stop'));
    footer.append(elapsed, stop); host.replaceChildren(list, footer); host.hidden = false;
    const tick = () => { elapsed.textContent = `Đã chạy ${Math.round((Date.now() - started) / 1000)} giây`; };
    const timer = setInterval(tick, 1000); tick();
    const add = (message, state = 'running') => {
      steps.at(-1)?.done();
      const item = document.createElement('li'); item.className = `is-${state}`;
      const mark = icon(state === 'running' ? 'fa-spinner fa-spin' : state === 'failed' ? 'fa-circle-xmark' : state === 'warning' ? 'fa-rotate' : 'fa-circle-check');
      const text = document.createElement('span'); text.textContent = message; item.append(mark, text); list.appendChild(item);
      const entry = { done: () => { if (item.className === 'is-running') { item.className = 'is-done'; mark.className = 'fa-solid fa-circle-check'; } } }; steps.push(entry);
    };
    controls.forEach(control => { control.hidden = true; });
    try {
      add('Đang gửi yêu cầu cho AI');
      const response = await fetch('/api/workflow-plugins/draft-template', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request, ...extra }), signal: controller.signal });
      if (!response.ok || !response.body) { const data = await response.json().catch(() => ({})); throw new Error(data.message || data.error || 'Không thể soạn mẫu.'); }
      const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '', result = null;
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1); if (!line) continue;
          const event = JSON.parse(line);
          if (event.progress) add(event.progress.message, event.progress.stage === 'retry' ? 'warning' : event.progress.stage === 'done' ? 'done' : event.progress.stage === 'tables_done' ? 'done' : 'running');
          if (event.error) throw new Error(event.error);
          if (event.result) result = event.result;
        }
      }
      if (!result) throw new Error('Kết nối bị ngắt trước khi AI soạn xong.');
      steps.at(-1)?.done(); host.hidden = true; return result;
    } catch (failure) {
      const message = controller.signal.aborted ? 'Đã dừng soạn mẫu.' : failure.message;
      steps.at(-1)?.done(); add(message, 'failed'); stop.remove();
      if (!controller.signal.aborted) throw new Error(message);
      return null;
    } finally { clearInterval(timer); controls.forEach(control => { control.hidden = false; }); }
  }
  // Plain-language summary of one data source, shown in place of the query until the reader opens it.
  function describeBinding(binding, template) {
    if (!binding || typeof binding !== 'object') return '';
    if (binding.type === 'api') { let host = ''; try { host = new URL(binding.url).host; } catch (_) { /* Address not filled in yet. */ } return host ? `Gọi dịch vụ bên ngoài tại ${host}.` : 'Gọi một dịch vụ bên ngoài (chưa nhập địa chỉ).'; }
    if (binding.type === 'file') return binding.documentId ? 'Đọc dữ liệu từ một file trong Thư viện.' : 'Đọc dữ liệu từ file trong Thư viện (chưa chọn file).';
    if (binding.type === 'previous') return 'Dùng lại kết quả của một bước đã chạy trước đó.';
    if (typeof binding.sql !== 'string') return '';
    if (!binding.sql.trim()) return 'Chưa có câu truy vấn. Mở chi tiết để nhập, hoặc dùng “Soạn nhanh bằng AI”.';
    const named = (Array.isArray(binding.tables) ? binding.tables : []).map(table => typeof table === 'string' ? table : table?.name || table?.table || '').filter(Boolean);
    const tables = named.length ? named : [...new Set([...binding.sql.matchAll(/\b(?:from|join)\s+([\w.[\]"]+)/gi)].map(match => match[1].replace(/[[\]"]/g, '').split('.').pop()).filter(Boolean))];
    const filters = Object.entries(binding.parameters || {}).map(([name, parameter]) => template.inputs?.[parameter?.slot]?.label || name);
    const columns = (Array.isArray(binding.resultMapping) ? binding.resultMapping : []).map(item => item?.label || item?.column).filter(Boolean);
    return [`Lấy dữ liệu từ ${tables.length ? `bảng ${tables.join(', ')}` : 'cơ sở dữ liệu'}`, filters.length ? `lọc theo ${filters.join(', ')}` : '', columns.length ? `trả về ${columns.length} cột: ${columns.slice(0, 6).join(', ')}${columns.length > 6 ? '…' : ''}` : ''].filter(Boolean).join('; ') + '.';
  }
  // Sketch of the conversation this template produces: sample question, follow-up for missing details, result card.
  // Values come from the first test case when it has real ones; nothing is executed.
  function renderChatPreview(host, template, goTo) {
    host.replaceChildren();
    const head = document.createElement('div'); head.className = 'wp-preview-head';
    const title = document.createElement('strong'); title.append(icon('fa-comments'), document.createTextNode(' Xem trước trong trò chuyện'));
    const note = document.createElement('small'); note.textContent = 'Minh họa theo nội dung đang soạn, chưa chạy dữ liệu thật.'; head.append(title, note);
    const thread = document.createElement('div'); thread.className = 'wp-preview-thread'; host.append(head, thread);
    const bubble = (who, ...content) => { const node = document.createElement('div'); node.className = `wp-preview-bubble is-${who}`; node.append(...content); thread.appendChild(node); };
    const empty = text => { const node = document.createElement('span'); node.className = 'wp-preview-empty'; node.textContent = text; return node; };
    const fixture = template.fixtures?.[0] || {}, real = value => value !== null && value !== undefined && typeof value !== 'object' && value !== '' && !/^__.*__$/.test(String(value));
    bubble('user', template.examples?.[0] || empty('Câu hỏi mẫu đầu tiên sẽ hiện ở đây'));
    const asks = Object.entries(template.inputs || {}).filter(([, slot]) => slot.required && !Object.hasOwn(slot, 'default'));
    if (asks.length) {
      const list = document.createElement('ul'); asks.forEach(([key, slot]) => { const line = document.createElement('li'); line.textContent = slot.ask || slot.label || key; list.appendChild(line); });
      bubble('bot', 'Nếu câu hỏi chưa đủ thông tin, trợ lý hỏi lại:', list);
      const answers = asks.map(([key, slot]) => real(fixture.input?.[key]) ? `${slot.label || key}: ${fixture.input[key]}` : '').filter(Boolean);
      bubble('user', answers.length ? answers.join(' · ') : empty('Người dùng trả lời…'));
    }
    const mapping = template.output?.mapping, labels = template.output?.presentation?.labels || {};
    const keys = mapping && typeof mapping === 'object' && !Array.isArray(mapping) ? Object.keys(mapping) : [];
    const card = document.createElement('div'); card.className = 'wp-preview-result';
    const name = document.createElement('strong'); name.textContent = template.name || 'Kết quả'; card.appendChild(name);
    if (keys.length) {
      const table = document.createElement('dl');
      keys.forEach(key => {
        const term = document.createElement('dt'), value = document.createElement('dd'), expected = fixture.expected?.[key];
        term.textContent = labels[key] || key;
        const rows = Array.isArray(expected) ? expected.filter(row => row && typeof row === 'object' && !Array.isArray(row)) : [];
        if (rows.length) {
          // A list result shows as a small table: first columns and rows only, the rest summarised.
          const columns = [...new Set(rows.flatMap(row => Object.keys(row)))], shown = columns.slice(0, 3);
          const grid = document.createElement('table'), headRow = grid.createTHead().insertRow(), body = grid.createTBody();
          shown.forEach(column => { const cell = document.createElement('th'); cell.textContent = column; headRow.appendChild(cell); });
          rows.slice(0, 3).forEach(row => { const line = body.insertRow(); shown.forEach(column => { line.insertCell().textContent = real(row[column]) ? String(row[column]) : '…'; }); });
          const more = [rows.length > 3 ? `còn ${rows.length - 3} dòng` : '', columns.length > 3 ? `còn ${columns.length - 3} cột` : ''].filter(Boolean).join(', ');
          value.appendChild(grid); if (more) { const rest = document.createElement('small'); rest.textContent = `… ${more}`; value.appendChild(rest); }
        } else value.textContent = real(expected) ? String(expected) : Array.isArray(expected) && expected.length ? `${expected.length} giá trị` : '…';
        table.append(term, value);
      });
      card.appendChild(table);
    } else {
      const link = document.createElement('button'); link.type = 'button'; link.className = 'wp-preview-link'; link.textContent = 'Chưa chọn dữ liệu trả về. Bấm để thêm.'; link.onclick = () => goTo(3); card.appendChild(link);
    }
    const types = new Set((template.workflow?.steps || []).map(step => step.type)), extras = document.createElement('div'); extras.className = 'wp-preview-extras';
    for (const [type, symbol, text] of [['chart', 'fa-chart-column', 'Kèm biểu đồ'], ['export', 'fa-file-export', 'Kèm file tải về']]) if (types.has(type)) { const chip = document.createElement('span'); chip.append(icon(symbol), document.createTextNode(' ' + text)); extras.appendChild(chip); }
    if (extras.childNodes.length) card.appendChild(extras);
    bubble('bot', card);
  }
  function editDialog(record, initialIndex = 0, { showPackage = false, addTemplate = false } = {}) {
    // Backdrop clicks must not discard a half-finished template.
    const dialog = modal('Thiết lập mẫu nghiệp vụ', { closeOnBackdrop: false }); dialog.backdrop.classList.add('wp-business-editor'); const bundle = structuredClone(record.draft);
    // Basic mode hides IDs, colours and raw schema; they are generated or kept as they are.
    const advancedLabel = document.createElement('label'); advancedLabel.className = 'wp-advanced-toggle';
    const advancedToggle = document.createElement('input'); advancedToggle.type = 'checkbox'; advancedToggle.checked = readAdvancedPreference();
    advancedLabel.append(advancedToggle, document.createTextNode('Thiết lập nâng cao'));
    const applyMode = () => dialog.backdrop.classList.toggle('wp-mode-basic', !advancedToggle.checked);
    advancedToggle.onchange = () => { applyMode(); try { localStorage.setItem(advancedPreference, advancedToggle.checked ? '1' : '0'); } catch (_) {} };
    dialog.backdrop.querySelector('header button').before(advancedLabel); applyMode();
    if (addTemplate) bundle.templates.push(blankTemplate());
    const currentIndex = Math.min(initialIndex, bundle.templates.length - 1);
    // Package fields apply to every template in the package, so they stay out of the way unless asked for.
    const packageSection = document.createElement('details'); packageSection.className = 'wp-editor-section'; packageSection.open = !record.id || showPackage; packageSection.hidden = Boolean(record.id) && !showPackage; packageSection.innerHTML = '<summary>Thông tin lưu trữ và phân loại mẫu</summary>'; dialog.body.appendChild(packageSection);
    const packageFields = document.createElement('div'); packageFields.className = 'wp-form-grid wp-package-fields'; packageSection.appendChild(packageFields);
    const packageId = field(packageFields, 'Mã nhóm nghiệp vụ', bundle.manifest.id); packageId.readOnly = Boolean(record.id);
    const packageName = field(packageFields, 'Tên nhóm nghiệp vụ', bundle.manifest.name);
    const domain = field(packageFields, 'Lĩnh vực', bundle.manifest.domain || '');
    const tags = field(packageFields, 'Từ khóa (phân cách bằng dấu phẩy)', (bundle.manifest.tags || []).join(', '));
    packageId.parentElement.classList.add('wp-advanced-only'); autoId(packageName, packageId, 'goi');
    packageId.placeholder = 'Mã định danh duy nhất';
    // AI suggestions fill the package only while it is new. A field is replaced when it is empty,
    // still the default, or still exactly what the previous AI draft put there; anything the user
    // typed stays. A saved package is shared by other templates, so it is never changed from here.
    const aiPackage = { name: 'Nghiệp vụ mới', domain: '', tags: '' };
    const applyPackageSuggestion = suggestion => {
      if (!suggestion || packageId.readOnly) return;
      const replaceable = (input, previous) => !input.value.trim() || input.value === previous;
      if (suggestion.name && replaceable(packageName, aiPackage.name)) { packageName.value = aiPackage.name = suggestion.name; packageName.dispatchEvent(new Event('input')); }
      if (suggestion.domain && replaceable(domain, aiPackage.domain)) domain.value = aiPackage.domain = suggestion.domain;
      if (suggestion.tags?.length && replaceable(tags, aiPackage.tags)) tags.value = aiPackage.tags = suggestion.tags.join(', ');
    }; packageName.placeholder = 'Ví dụ: Đối chiếu hóa đơn điện'; domain.placeholder = 'Ví dụ: Nhân sự, Kế toán'; tags.placeholder = 'Nhập các từ khóa để tìm mẫu';
    if (packageSection.hidden) {
      const packageNote = document.createElement('div'); packageNote.className = 'wp-package-note';
      const noteText = document.createElement('span'); noteText.append(icon('fa-folder-open'), document.createTextNode(` Thuộc nhóm “${bundle.manifest.name}” · ${bundle.templates.length} mẫu${bundle.manifest.domain ? ` · Lĩnh vực: ${bundle.manifest.domain}` : ''}`));
      const editPackage = button('Sửa thông tin nhóm', () => { packageSection.hidden = false; packageSection.open = true; packageNote.remove(); packageSection.scrollIntoView({ block: 'nearest' }); });
      packageNote.append(noteText, editPackage); dialog.body.insertBefore(packageNote, packageSection);
    }
    const fields = document.createElement('div'); dialog.body.appendChild(fields); let saveCurrent, activeConfigTab = 0, clearConnectors, setTabStatus, lastReport = null, assistNote = null, assistText = '', assistOpen = null, startWithAi = null, refreshPreview = null; const liveValues = {};
    const removalObserver = new MutationObserver(() => { if (!dialog.backdrop.isConnected) { clearConnectors?.(); removalObserver.disconnect(); } });
    removalObserver.observe(document.body, { childList: true });
    function renderTemplate() {
      clearConnectors?.();
      fields.replaceChildren(); fields.className = 'wp-builder-grid'; const template = bundle.templates[currentIndex];
      // A blank template opens on the AI prompt alone; the manual form appears after a draft or on request.
      if (startWithAi === null) startWithAi = !template.id && !template.examples.length && !Object.keys(template.bindings || {}).length;
      dialog.backdrop.classList.toggle('wp-start-ai', startWithAi);
      const main = document.createElement('div'); main.className = 'wp-builder-main'; fields.appendChild(main);
      const shared = document.createElement('section'); shared.className = 'wp-shared-config';
      const recognition = document.createElement('details'); recognition.className = 'wp-editor-section wp-recognition-section'; recognition.open = !template.id;
      const recognitionTitle = document.createElement('summary'); recognitionTitle.append(icon('fa-bullseye'), document.createTextNode(' Nhận diện nghiệp vụ và thông tin cần hỏi')); recognition.appendChild(recognitionTitle); main.appendChild(recognition);
      const about = document.createElement('div'); about.className = 'wp-recognition-about'; about.innerHTML = '<h4>Nghiệp vụ này xử lý việc gì?</h4><p class="wp-section-help">Tên và mô tả giúp trợ lý chọn đúng kịch bản từ câu hỏi của người dùng.</p>'; recognition.appendChild(about);
      const templateId = field(about, 'Mã mẫu nghiệp vụ', template.id); templateId.readOnly = Boolean(record.id && record.draft.templates.some(item => item.id === template.id));
      const name = field(about, 'Tên nghiệp vụ', template.name), description = field(about, 'Mục đích và phạm vi xử lý', template.description, { multiline: true });
      name.placeholder = 'Ví dụ: Tra cứu hợp đồng khách hàng'; description.placeholder = '1–2 câu: nghiệp vụ trả về thông tin gì và không xử lý trường hợp nào.';
      templateId.placeholder = 'Ví dụ: lookup_contract (không dấu, không khoảng trắng)';
      about.insertBefore(name.parentElement, templateId.parentElement); templateId.parentElement.classList.add('wp-advanced-only'); autoId(name, templateId, 'nghiep_vu');
      const assist = document.createElement('details'); assist.className = 'wp-ai-assist'; assist.open = startWithAi || (assistOpen ?? (!template.examples.length || Boolean(assistNote))); assist.addEventListener('toggle', () => { if (startWithAi) assist.open = true; else assistOpen = assist.open; });
      assist.innerHTML = startWithAi
        ? '<summary><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> Bạn muốn hỏi trợ lý việc gì?</summary><p class="wp-section-help">Mô tả bằng lời như đang nói với đồng nghiệp. AI sẽ tìm dữ liệu phù hợp và soạn sẵn mẫu để bạn xem lại, chạy thử rồi phát hành.</p>'
        : '<summary><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> Soạn nhanh bằng AI</summary><p class="wp-section-help">Mô tả nghiệp vụ bằng lời. <b>Soạn trọn mẫu</b>: AI chọn bảng trong danh mục dữ liệu, viết truy vấn chỉ đọc, các bước, kết quả và dữ liệu chạy thử. <b>Chỉ phần nhận diện</b>: chỉ điền tên, mục đích, câu hỏi mẫu và thông tin cần hỏi.</p>';
      const assistRequest = field(assist, startWithAi ? 'Mô tả nghiệp vụ' : 'Bạn muốn trợ lý làm gì?', assistText, { multiline: true }); assistRequest.addEventListener('input', () => { assistText = assistRequest.value; }); assistRequest.placeholder = 'Ví dụ: Tôi muốn xem tổng tiền hóa đơn điện của một khách hàng trong một khoảng ngày, tách trước thuế, VAT và sau thuế.';
      const assistButton = button('Soạn nháp', async () => {
        const result = await api('/api/workflow-plugins/draft-assist', 'POST', { request: assistRequest.value });
        const draft = result.draft; saveCurrent(); applyPackageSuggestion(draft.package);
        const keepAuto = templateId.dataset.auto === 'true';
        // Keep only the old inputs that a data source, step or result still uses; the rest are replaced by the new draft.
        const used = new Set();
        for (const match of JSON.stringify({ bindings: template.bindings, workflow: template.workflow, output: template.output }).matchAll(/input\.([a-zA-Z0-9_-]+)/g)) used.add(match[1]);
        Object.values(template.bindings || {}).forEach(binding => Object.values(binding.parameters || {}).forEach(parameter => { if (parameter.slot) used.add(parameter.slot); }));
        template.workflow.steps.forEach(step => (step.config?.slots || []).forEach(key => used.add(key)));
        const kept = Object.fromEntries(Object.entries(template.inputs).filter(([key]) => used.has(key)));
        const merged = { ...draft.inputs, ...kept };
        Object.assign(template, { name: draft.name, description: draft.description, examples: draft.examples, inputs: merged,
          instructions: [draft.instructions, ...guardrails.filter((_, index) => guardrailBoxes[index].checked)].filter(Boolean).join(' ') });
        if (keepAuto) template.id = slugId(draft.name, 'nghiep_vu');
        startWithAi = false; activeConfigTab = 0; renderTemplate(); updateTabStatus();
        notify('AI đã điền nháp phần nhận diện. Hãy xem lại trước khi lưu.');
      });
      assistButton.textContent = 'Chỉ phần nhận diện'; assistButton.classList.add('wp-ai-assist-button');
      const assistStatus = document.createElement('div'); assistStatus.className = 'wp-ai-progress'; assistStatus.setAttribute('aria-live', 'polite');
      const fullButton = button('Soạn trọn mẫu', async () => {
        saveCurrent();
        const configured = Object.keys(template.bindings || {}).length || template.workflow.steps.some(step => step.type !== 'transform') || Object.keys(template.output?.mapping || {}).length;
        if (configured && !await confirmDelete('AI sẽ thay nguồn dữ liệu, các bước, kết quả và dữ liệu chạy thử hiện có của mẫu này.', { heading: 'Soạn lại trọn mẫu?', action: 'Soạn lại', symbol: 'fa-wand-magic-sparkles' })) return;
        try {
          assist.querySelector('.wp-ai-review')?.remove(); assistNote = null;
          const result = await draftWithProgress(assistRequest.value, assistStatus, [fullButton, assistButton]);
          if (!result) return;
          const keepAuto = templateId.dataset.auto === 'true', draft = result.template; applyPackageSuggestion(result.package);
          draft.id = keepAuto ? slugId(draft.name, 'nghiep_vu') : template.id;
          draft.enabled = enabled.checked;
          draft.instructions = [draft.instructions, ...guardrails.filter((_, index) => guardrailBoxes[index].checked)].filter(Boolean).join(' ');
          Object.keys(template).forEach(key => delete template[key]); Object.assign(template, draft);
          assistNote = { tables: result.tables, unmapped: result.unmappedColumns || [], exportFile: result.exportFile, columns: result.columns || [],
            sql: draft.bindings?.query?.sql || '', inputs: Object.values(draft.inputs).map(slot => slot.label), steps: draft.workflow.steps.map(step => step.name), at: new Date() };
          startWithAi = false; lastReport = null; activeConfigTab = 0; renderTemplate(); updateTabStatus();
          setPublishable(false, 'AI đã soạn bản nháp. Xem lại rồi bấm Lưu & chạy thử.');
        } catch (failure) { notify(failure.message, true); }
      });
      fullButton.className = 'btn-primary wp-ai-assist-button'; fullButton.prepend(icon('fa-wand-magic-sparkles'));
      // Revise in words: the same drafting pipeline receives the current template and returns it changed;
      // nothing is applied until the author accepts the comparison.
      const reviseButton = button('Sửa theo mô tả', async () => {
        saveCurrent();
        try {
          assist.querySelector('.wp-ai-review')?.remove(); assistNote = null;
          const result = await draftWithProgress(assistRequest.value, assistStatus, [fullButton, assistButton, reviseButton], { current: template });
          if (!result) return;
          const draft = result.template; draft.id = template.id; draft.enabled = enabled.checked;
          draft.instructions = [draft.instructions, ...guardrails.filter((_, index) => guardrailBoxes[index].checked)].filter(Boolean).join(' ');
          if (!await confirmRevision(template, draft)) { notify('Đã bỏ đề xuất của AI, mẫu giữ nguyên.'); return; }
          // Real values of the first test case stay ready in the live-run form, since the old cases are replaced.
          for (const [key, value] of Object.entries(template.fixtures?.[0]?.input || {})) if (Object.hasOwn(draft.inputs, key) && liveValues[key] === undefined && !/^__.*__$/.test(String(value))) liveValues[key] = value;
          Object.keys(template).forEach(key => delete template[key]); Object.assign(template, draft);
          lastReport = null; activeConfigTab = 4; renderTemplate(); updateTabStatus();
          setPublishable(false, 'Đã áp dụng thay đổi. Chạy lại bằng dữ liệu thật rồi bấm Lưu & chạy thử.');
        } catch (failure) { notify(failure.message, true); }
      });
      reviseButton.classList.add('wp-ai-assist-button'); reviseButton.prepend(icon('fa-pen-to-square'));
      reviseButton.title = 'Mô tả điều cần đổi, ví dụ: thêm cột sản lượng, lọc thêm theo kỳ';
      const revisable = Object.values(template.bindings || {}).some(binding => typeof binding?.sql === 'string' && binding.sql.trim());
      const assistActions = document.createElement('div'); assistActions.className = 'wp-ai-assist-actions'; assistActions.append(fullButton, ...(revisable ? [reviseButton] : []), assistButton);
      if (revisable) { const tip = document.createElement('p'); tip.className = 'wp-section-help'; tip.innerHTML = '<b>Sửa theo mô tả</b>: giữ mẫu hiện tại và chỉ đổi điều bạn nêu (ví dụ “thêm cột sản lượng”), có bảng so sánh trước khi áp dụng.'; assist.appendChild(tip); }
      if (startWithAi) {
        assistRequest.rows = 5; assistButton.hidden = true;
        const manual = button('Tự điền từng phần', () => { saveCurrent(); startWithAi = false; assistOpen = false; renderTemplate(); updateTabStatus(); });
        manual.className = 'wp-start-manual'; assistActions.appendChild(manual);
      }
      assist.append(assistActions, assistStatus);
      if (assistNote) {
        const review = document.createElement('div'); review.className = 'wp-ai-review'; review.setAttribute('role', 'note');
        const replaced = document.createElement('div'); replaced.className = 'wp-ai-replaced';
        const replacedTitle = document.createElement('strong'); replacedTitle.textContent = `Đã thay toàn bộ mẫu lúc ${assistNote.at.toLocaleTimeString('vi-VN')}:`;
        const facts = document.createElement('ul');
        [`Thông tin cần hỏi: ${assistNote.inputs.join(', ') || 'không có'}`, `Các bước: ${assistNote.steps.join(' → ')}`, `Cột kết quả: ${assistNote.columns.join(', ')}`]
          .forEach(item => { const line = document.createElement('li'); line.textContent = item; facts.appendChild(line); });
        const sql = document.createElement('pre'); sql.className = 'wp-ai-sql'; sql.textContent = assistNote.sql;
        replaced.append(replacedTitle, facts, sql); review.appendChild(replaced);
        const title = document.createElement('strong'); title.textContent = 'Trước khi phát hành, hãy kiểm tra:';
        const list = document.createElement('ul');
        [`Bảng đã dùng: ${assistNote.tables.join(', ')}. Xem câu truy vấn ở phần “Nguồn dữ liệu” (dành cho kỹ thuật).`,
          'Thông tin cần hỏi và câu hỏi mẫu ở tab này có đúng nghiệp vụ không.',
          ...(assistNote.exportFile ? ['Đã thêm bước Xuất file ở phần “Các bước xử lý”.'] : []),
          'Dữ liệu chạy thử AI tạo chỉ kiểm tra trường hợp không có dữ liệu. Hãy thay giá trị dạng __MA__ bằng dữ liệu thật đã đối chiếu và nhập kết quả mong đợi.',
          ...(assistNote.unmapped.length ? [`Các cột tính toán chưa gắn cột gốc: ${assistNote.unmapped.join(', ')}.`] : [])
        ].forEach(item => { const line = document.createElement('li'); line.textContent = item; list.appendChild(line); });
        const dismiss = button('Đã xem', () => { assistNote = null; review.remove(); });
        review.append(title, list, dismiss); assist.appendChild(review);
        if (assistNote.at && Date.now() - assistNote.at < 2000) review.scrollIntoView({ block: 'nearest' });
      }
      // Starting point for a new business flow, so it sits above the package and the tabs.
      dialog.body.querySelector(':scope > .wp-ai-assist')?.remove(); dialog.body.prepend(assist);
      const enabledLabel = document.createElement('label'); enabledLabel.textContent = 'Cho phép dùng mẫu này trong trò chuyện sau khi phát hành'; const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.checked = template.enabled !== false; enabledLabel.prepend(enabled);
      const matching = document.createElement('div'); matching.className = 'wp-recognition-about'; matching.innerHTML = '<h4>Khi nào dùng nghiệp vụ này?</h4><p class="wp-section-help">Ghi các câu người dùng hay hỏi, mỗi ô một câu. Bấm <b>Thử</b> để xem trợ lý có chọn đúng nghiệp vụ này không.</p>'; recognition.appendChild(matching);
      // One row per sample question, each with its own recognition check and pass/miss mark.
      const exampleList = document.createElement('div'); exampleList.className = 'wp-example-list'; exampleList.setAttribute('role', 'group'); exampleList.setAttribute('aria-label', 'Câu hỏi mẫu'); matching.appendChild(exampleList);
      const exampleRows = [];
      const readExamples = () => exampleRows.map(item => item.input.value.trim()).filter(Boolean);
      const examplesChanged = () => exampleList.dispatchEvent(new Event('change', { bubbles: true }));
      const renumberExamples = () => exampleRows.forEach((item, index) => { item.input.setAttribute('aria-label', `Câu hỏi mẫu ${index + 1}`); item.remove.setAttribute('aria-label', `Xóa câu hỏi mẫu ${index + 1}`); });
      const markExample = (item, state) => {
        item.mark.className = 'wp-example-mark' + (state ? ` is-${state}` : ''); item.mark.hidden = !state;
        item.mark.replaceChildren(...(state ? [icon(state === 'match' ? 'fa-circle-check' : state === 'miss' ? 'fa-circle-exclamation' : 'fa-spinner fa-spin')] : []));
        item.mark.title = state === 'match' ? 'Trợ lý chọn đúng nghiệp vụ này' : state === 'miss' ? 'Trợ lý chưa chọn đúng nghiệp vụ này' : '';
      };
      const addExample = (text = '', after = null) => {
        const row = document.createElement('div'); row.className = 'wp-example-row';
        const input = document.createElement('input'); input.type = 'text'; input.value = text; input.placeholder = 'Ví dụ: Tra cứu thông tin khách hàng theo mã';
        const mark = document.createElement('span'); mark.hidden = true;
        const item = { row, input, mark };
        const test = button('Thử', () => tryExample(item)); test.prepend(icon('fa-vial')); test.classList.add('wp-example-test'); test.title = 'Thử xem trợ lý có nhận ra câu này không';
        item.remove = button('', () => { exampleRows.splice(exampleRows.indexOf(item), 1); row.remove(); if (!exampleRows.length) addExample(); renumberExamples(); examplesChanged(); });
        item.remove.className = 'wp-example-remove'; item.remove.title = 'Xóa câu hỏi này'; item.remove.appendChild(icon('fa-xmark'));
        input.addEventListener('input', () => markExample(item, ''));
        input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); addExample('', item).input.focus(); } });
        // Pasting several lines fills one row per line.
        input.addEventListener('paste', event => {
          const lines = (event.clipboardData?.getData('text') || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
          if (lines.length < 2) return;
          event.preventDefault(); let last = item;
          lines.forEach((line, index) => { if (index === 0 && !input.value.trim()) input.value = line; else last = addExample(line, last); });
          markExample(item, ''); examplesChanged();
        });
        row.append(input, mark, test, item.remove);
        if (after) { after.row.after(row); exampleRows.splice(exampleRows.indexOf(after) + 1, 0, item); } else { exampleList.appendChild(row); exampleRows.push(item); }
        renumberExamples(); return item;
      };
      (template.examples.length ? template.examples : ['']).forEach(text => addExample(text));
      const addExampleButton = button('Thêm câu hỏi', () => addExample().input.focus()); addExampleButton.prepend(icon('fa-plus')); addExampleButton.classList.add('wp-example-add'); matching.appendChild(addExampleButton);
      const tryResult = document.createElement('div'); tryResult.className = 'wp-route-result'; tryResult.setAttribute('aria-live', 'polite'); matching.appendChild(tryResult);
      const tryExample = async item => {
        const question = item.input.value.trim();
        if (!question) { item.input.focus(); return; }
        saveCurrent(); markExample(item, 'pending'); tryResult.className = 'wp-route-result'; tryResult.textContent = 'Đang hỏi trợ lý…';
        try {
          const result = await api('/api/workflow-plugins/route-test', 'POST', { question, packageId: bundle.manifest.id || record.id, templates: bundle.templates });
          const own = result.status === 'matched' && result.draft && result.templateId === template.id;
          tryResult.classList.add(own ? 'is-match' : 'is-miss'); markExample(item, own ? 'match' : result.status === 'unavailable' ? '' : 'miss');
          const headline = document.createElement('strong');
          headline.textContent = `“${question}” — ` + (own ? 'chọn đúng nghiệp vụ này.'
            : result.status === 'matched' ? `Trợ lý chọn nghiệp vụ khác: “${result.name}”.`
            : result.status === 'unavailable' ? 'Chưa thử được: mô hình AI chưa sẵn sàng.'
            : 'Trợ lý không chọn nghiệp vụ nào và sẽ trả lời như trò chuyện thường.');
          const detail = document.createElement('span');
          detail.textContent = own ? (result.inputs.length ? `Lấy được: ${result.inputs.map(item => `${item.label} = ${typeof item.value === 'object' ? JSON.stringify(item.value) : item.value}`).join('; ')}.` : 'Chưa lấy được thông tin nào từ câu hỏi; trợ lý sẽ hỏi lại người dùng.')
            : result.status === 'unavailable' ? '' : 'Hãy thêm cách hỏi tương tự hoặc làm rõ mục đích để phân biệt.';
          tryResult.replaceChildren(headline, detail);
          if (!own && result.status === 'matched') {
            // Two workflows compete for this question: show both side by side and what they share.
            const words = value => new Set(String(value || '').normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2));
            const mine = words([name.value, description.value, ...readExamples()].join(' ')), theirs = words([result.name, result.description, ...(result.examples || [])].join(' '));
            const shared = [...mine].filter(word => theirs.has(word)).slice(0, 12);
            const compare = document.createElement('div'); compare.className = 'wp-route-compare';
            for (const [title, purpose, samples] of [[`Nghiệp vụ này: ${name.value}`, description.value, readExamples()], [`Trợ lý đã chọn: ${result.name}`, result.description, result.examples || []]]) {
              const column = document.createElement('div'), heading = document.createElement('strong'), text = document.createElement('p'), list = document.createElement('ul');
              heading.textContent = title; text.textContent = purpose || '(chưa có mục đích)';
              samples.slice(0, 3).forEach(sample => { const line = document.createElement('li'); line.textContent = sample; list.appendChild(line); });
              column.append(heading, text, list); compare.appendChild(column);
            }
            const advice = document.createElement('p');
            advice.textContent = (shared.length ? `Hai nghiệp vụ cùng dùng các từ: ${shared.join(', ')}. ` : '') + 'Hãy nêu rõ điểm khác nhau trong Mục đích (ví dụ: “là tiền trên hóa đơn, không phải số tiền đã thu”), hoặc ghi chú phân biệt bên dưới.';
            const distinguish = document.createElement('button'); distinguish.type = 'button'; distinguish.className = 'btn-secondary-sm'; distinguish.textContent = 'Ghi chú phân biệt';
            distinguish.onclick = () => {
              const starter = `Khác với “${result.name}”: `;
              if (!instructions.value.includes(starter)) instructions.value = [instructions.value.trim(), starter].filter(Boolean).join(' ');
              moreOptions.open = true; instructions.focus(); instructions.setSelectionRange(instructions.value.length, instructions.value.length);
              instructions.dispatchEvent(new Event('input', { bubbles: true }));
            };
            tryResult.append(compare, advice, distinguish);
          }
        } catch (failure) { markExample(item, ''); tryResult.classList.add('is-miss'); tryResult.textContent = failure.message; }
      };
      // Notes, shared rules and the on/off switch are rarely changed, so they stay folded below the main fields.
      const moreOptions = document.createElement('details'); moreOptions.className = 'wp-more-options';
      const moreSummary = document.createElement('summary'); moreSummary.append(icon('fa-sliders'), document.createTextNode(' Tùy chọn thêm')); const moreHint = document.createElement('small'); moreSummary.appendChild(moreHint); moreOptions.appendChild(moreSummary);
      const ruleState = splitGuardrails(template.instructions, !template.id);
      const instructions = field(moreOptions, 'Lưu ý riêng của nghiệp vụ', ruleState.notes, { multiline: true });
      instructions.placeholder = 'Chỉ ghi điều riêng của nghiệp vụ này. Ví dụ: Đây là tiền trên hóa đơn, không phải số tiền đã thu.';
      const duplicate = document.createElement('p'); duplicate.className = 'wp-duplicate-note'; instructions.parentElement.after(duplicate);
      const checkDuplicate = () => {
        const purpose = description.value.trim();
        duplicate.hidden = !(purpose.length > 20 && instructions.value.includes(purpose));
        if (duplicate.hidden) return;
        const removeCopy = button('Bỏ đoạn lặp', () => { instructions.value = instructions.value.replace(purpose, '').replace(/[ \t]{2,}/g, ' ').trim(); checkDuplicate(); });
        duplicate.replaceChildren(icon('fa-circle-info'), document.createTextNode(' Lưu ý đang lặp lại nguyên văn phần Mục đích. Trợ lý đã đọc phần Mục đích nên có thể bỏ đoạn lặp. '), removeCopy);
      };
      description.addEventListener('input', checkDuplicate); instructions.addEventListener('input', checkDuplicate); checkDuplicate();
      const rules = document.createElement('fieldset'); rules.className = 'wp-guardrails'; const rulesLegend = document.createElement('legend'); rulesLegend.textContent = 'Quy tắc chung (bật sẵn cho nghiệp vụ mới)'; rules.appendChild(rulesLegend);
      const guardrailBoxes = guardrails.map((rule, index) => { const box = field(rules, rule, '', { type: 'checkbox' }); box.checked = ruleState.checked[index]; return box; });
      duplicate.after(rules);
      const composeInstructions = () => [instructions.value.trim(), ...guardrails.filter((_, index) => guardrailBoxes[index].checked)].filter(Boolean).join(' ');
      const describeOptions = () => { const active = guardrailBoxes.filter(box => box.checked).length; moreHint.textContent = [instructions.value.trim() ? 'có lưu ý riêng' : 'chưa có lưu ý riêng', `${active}/${guardrails.length} quy tắc chung`, enabled.checked ? 'đang cho phép dùng' : 'đang tắt'].join(' · '); };
      moreOptions.appendChild(enabledLabel); moreOptions.addEventListener('input', describeOptions); moreOptions.addEventListener('change', describeOptions); describeOptions();
      moreOptions.open = !duplicate.hidden;
      const slots = slotsEditor(recognition, template.inputs);
      recognition.appendChild(moreOptions);
      const scriptHeader = document.createElement('div'); scriptHeader.className = 'wp-script-header'; main.appendChild(scriptHeader);
      const heading = document.createElement('h4'); heading.textContent = 'Các bước xử lý'; scriptHeader.appendChild(heading);
      const hint = document.createElement('p'); hint.textContent = 'Chọn bước để chỉnh sửa. Kéo tay cầm và thả lên bước khác để hoán đổi hai bước; các bước chạy từ trái sang phải, từ trên xuống dưới.'; main.appendChild(hint);
      const workspace = document.createElement('div'); workspace.className = 'wp-script-workspace'; main.appendChild(workspace);
      const pipeline = document.createElement('div'); pipeline.className = 'wp-script-pipeline'; pipeline.setAttribute('aria-label', 'Các bước trong kịch bản'); workspace.appendChild(pipeline);
      // Basic mode reads the steps as a numbered list; the drag-and-drop diagram is kept for advanced mode.
      hint.classList.add('wp-advanced-only'); workspace.classList.add('wp-advanced-only');
      const outlineHint = document.createElement('p'); outlineHint.className = 'wp-basic-only'; outlineHint.textContent = 'Các bước chạy lần lượt từ trên xuống. Chọn một bước để xem hoặc chỉnh.'; hint.after(outlineHint);
      const outline = document.createElement('ol'); outline.className = 'wp-step-outline wp-basic-only'; outline.setAttribute('aria-label', 'Các bước xử lý theo thứ tự'); workspace.after(outline);
      const syncOutline = () => [...outline.children].forEach((item, position) => { const selected = stepButtons[position]?.classList.contains('selected'); item.classList.toggle('selected', Boolean(selected)); item.querySelector('.wp-outline-select')?.setAttribute('aria-pressed', String(Boolean(selected))); });
      shared.append(recognition);
      const steps = document.createElement('aside'); steps.className = 'wp-step-inspector'; steps.innerHTML = '<div class="wp-inspector-heading"><strong>Thiết lập bước đang chọn</strong><p>Chọn thẻ phía trên, rồi cấu hình thao tác và dữ liệu của bước đó tại đây.</p></div>'; fields.appendChild(steps); const stepEditors = [], stepPanels = [], stepButtons = [];
      for (const [index, step] of template.workflow.steps.entries()) {
        const wrapper = document.createElement('fieldset'); wrapper.hidden = index !== 0; stepPanels.push(wrapper); const legend = document.createElement('legend'); legend.textContent = `Bước ${index + 1}`; wrapper.appendChild(legend);
        const stepButton = button(`${index + 1}. ${step.name || step.id}`, () => { stepPanels.forEach((panel, selected) => { panel.hidden = selected !== index; }); stepButtons.forEach((item, selected) => { item.classList.toggle('selected', selected === index); item.setAttribute('aria-pressed', String(selected === index)); }); });
        const shell = document.createElement('div'); shell.className = 'wp-node-shell'; shell.dataset.index = index; pipeline.appendChild(shell);
        const moveTo = target => {
          if (target === index) return;
          try {
            saveCurrent();
            if (!moveWorkflowStep(template.workflow.steps, index, target)) return;
            renderTemplate();
            fields.querySelectorAll('.wp-node-select')[target]?.click();
            fields.querySelectorAll('.wp-node-drag')[target]?.focus();
          } catch (failure) { notify(failure.message, true); }
        };
        const drag = button('', () => {}); drag.className = 'wp-node-drag';
        drag.title = 'Kéo lên bước khác để hoán đổi vị trí. Dùng phím mũi tên để đổi với bước kế bên.';
        drag.setAttribute('aria-label', `Di chuyển bước ${index + 1}`); drag.appendChild(icon('fa-grip-vertical')); shell.appendChild(drag);
        let dragTarget = index;
        const clearDrag = () => { shell.classList.remove('wp-node-dragging'); pipeline.querySelectorAll('.wp-drop-target').forEach(node => node.classList.remove('wp-drop-target')); };
        drag.onpointerdown = event => {
          if (event.button !== 0) return;
          event.preventDefault(); dragTarget = index; drag.setPointerCapture(event.pointerId); shell.classList.add('wp-node-dragging');
        };
        drag.onpointermove = event => {
          if (!drag.hasPointerCapture(event.pointerId)) return;
          const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.wp-node-shell');
          if (!target || !pipeline.contains(target)) { clearDrag(); shell.classList.add('wp-node-dragging'); dragTarget = index; return; }
          clearDrag(); shell.classList.add('wp-node-dragging'); dragTarget = Number(target.dataset.index);
          if (dragTarget !== index) target.classList.add('wp-drop-target');
        };
        drag.onpointerup = event => {
          if (!drag.hasPointerCapture(event.pointerId)) return;
          const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.wp-node-shell');
          const dropIndex = target && pipeline.contains(target) ? Number(target.dataset.index) : index;
          drag.releasePointerCapture(event.pointerId); clearDrag(); moveTo(dropIndex);
        };
        drag.onpointercancel = clearDrag; drag.onlostpointercapture = clearDrag;
        drag.onkeydown = event => {
          const offset = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
          if (!offset) return;
          event.preventDefault(); moveTo(Math.max(0, Math.min(template.workflow.steps.length - 1, index + offset)));
        };
        stepButton.className = 'wp-phase-card wp-node-select' + (index === 0 ? ' selected' : ''); stepButton.setAttribute('aria-pressed', String(index === 0)); shell.appendChild(stepButton); stepButtons.push(stepButton);
        const title = document.createElement('span'); title.className = 'wp-node-title'; title.textContent = step.name || step.id;
        const number = document.createElement('span'); number.className = 'wp-node-number'; number.textContent = index + 1;
        const nodeIcon = document.createElement('span'); nodeIcon.className = 'wp-node-icon'; nodeIcon.appendChild(icon(nodeIcons[step.type]));
        const descriptions = { collect: 'Đọc yêu cầu và thu thập thông tin cần thiết.', transform: 'Chuẩn hóa và tổng hợp dữ liệu cho bước tiếp theo.', sql: 'Truy vấn và tổng hợp dữ liệu từ nguồn SQL.', condition: 'Kiểm tra dữ liệu theo điều kiện đã cấu hình.', assert: 'Xác thực tính hợp lệ của dữ liệu.', chart: 'Tạo biểu đồ trực quan từ dữ liệu kết quả.', export: 'Xuất dữ liệu thành file theo định dạng yêu cầu.', source: 'Đọc dữ liệu từ nguồn đã chọn.', delay: 'Chờ trước khi thực hiện bước tiếp theo.' };
        const nodeDescription = document.createElement('span'); nodeDescription.className = 'wp-node-description'; nodeDescription.textContent = step.description || descriptions[step.type] || '';
        stepButton.dataset.type = step.type; stepButton.setAttribute('aria-label', `Bước ${index + 1}: ${step.name || step.id}`);
        stepButton.replaceChildren(number, nodeIcon, title, nodeDescription);
        const remove = button('', async () => { if (!await confirmDelete(`Xóa bước “${stepName.value || step.id}” khỏi kịch bản?`)) return; saveCurrent(); template.workflow.steps.splice(index, 1); renderTemplate(); });
        remove.className = 'wp-node-remove'; remove.title = 'Xóa bước'; remove.setAttribute('aria-label', `Xóa bước ${step.name || step.id}`); remove.appendChild(icon('fa-xmark')); shell.appendChild(remove);
        const badge = document.createElement('small'); badge.textContent = stepTypeLabels[step.type] || step.type; stepButton.appendChild(badge);
        const stepName = field(wrapper, 'Tên bước', step.name || step.id), stepId = field(wrapper, 'ID bước', step.id); stepId.parentElement.classList.add('wp-advanced-only');
        const descriptionInput = field(wrapper, 'Mô tả bước', step.description || '', { multiline: true });
        descriptionInput.rows = 1;
        descriptionInput.oninput = () => { nodeDescription.textContent = descriptionInput.value || descriptions[type.value] || ''; };
        let backgroundColor = /^#[\da-f]{6}$/i.test(step.ui?.backgroundColor || '') ? step.ui.backgroundColor : undefined;
        const color = field(wrapper, 'Màu nền thẻ bước', backgroundColor || '#eef2ff', { type: 'color' });
        const applyColor = () => {
          stepButton.style.backgroundColor = backgroundColor || '';
          if (backgroundColor) {
            const rgb = backgroundColor.slice(1).match(/../g).map(value => parseInt(value, 16) / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            const foreground = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722 > 0.179 ? '#000000' : '#ffffff';
            stepButton.style.color = foreground;
            stepButton.parentElement.style.setProperty('--wp-node-foreground', foreground);
          } else {
            stepButton.style.color = '';
            stepButton.parentElement.style.removeProperty('--wp-node-foreground');
          }
          stepButton.classList.toggle('wp-custom-color', Boolean(backgroundColor));
        };
        color.oninput = () => { backgroundColor = color.value; applyColor(); };
        const resetColor = button('Màu mặc định', () => { backgroundColor = undefined; color.value = '#eef2ff'; applyColor(); });
        resetColor.classList.add('wp-color-reset');
        resetColor.title = 'Khôi phục màu mặc định';
        resetColor.setAttribute('aria-label', 'Khôi phục màu mặc định');
        resetColor.innerHTML = '<i class="fas fa-rotate-left" aria-hidden="true"></i>';
        color.title = 'Chọn màu nền thẻ bước';
        color.setAttribute('aria-label', 'Chọn màu nền thẻ bước');
        const colorControls = document.createElement('div'); colorControls.className = 'wp-node-color-controls';
        color.parentElement.appendChild(colorControls); colorControls.append(color, resetColor); applyColor(); colorControls.parentElement.classList.add('wp-advanced-only');
        const typeLabel = document.createElement('label'); typeLabel.textContent = 'Thao tác của bước';
        const type = document.createElement('select'); type.setAttribute('aria-label', 'Thao tác của bước'); Object.entries({ ...stepTypeLabels, sql: 'Truy vấn dữ liệu (SQL)', source: 'Đọc nguồn dữ liệu (SQL, API, file, bước trước)' }).forEach(([value, text]) => type.appendChild(new Option(text, value))); type.value = step.type; typeLabel.appendChild(type); wrapper.appendChild(typeLabel);
        wrapper.appendChild(colorControls.parentElement);
        const configHost = document.createElement('div'); wrapper.appendChild(configHost);
        const savedConfigs = { [step.type]: structuredClone(step.config || {}) }; let activeType = step.type;
        const sourceSelected = (bindingRef, sourceType) => {
          if(activeType !== 'sql' || sourceType === 'sql') return;
          savedConfigs.source = { ...(savedConfigs.source || {}), bindingRef };
          type.value = 'source'; type.onchange();
        };
        const addSource = () => chooseFieldType(kind => {
          try {
            saveCurrent();
            const sources=[...new Set(Object.values(template.bindings || {}).map(binding=>binding.dbSourceId).filter(Boolean))];
            const defaults={sql:{sql:'',dbSourceId:sources.length===1?sources[0]:'',tables:[],parameters:{},resultMapping:[]},api:{type:'api',url:'',method:'GET',query:{},dataPath:''},file:{type:'file',documentId:'',format:'auto',sheet:''},previous:{type:'previous',reference:''}};
            template.bindings ||= {}; let number=1; while(Object.hasOwn(template.bindings,`query_${number}`)) number++;
            const key=`query_${number}`; template.bindings[key]=defaults[kind];
            const selected=template.workflow.steps[index]; selected.type=kind==='sql'?'sql':'source'; selected.config={bindingRef:key};
            activeConfigTab=1; renderTemplate();
            fields.querySelectorAll('.wp-node-select')[index]?.click();
            fields.querySelector('.wp-bindings-section')?.scrollIntoView({block:'nearest'});
          } catch(failure) { notify(failure.message,true); }
        },true);
        let config = nodeForm(configHost, activeType, savedConfigs[activeType], template, sourceSelected, addSource);
        type.onchange = () => { try { savedConfigs[activeType] = config(); activeType = type.value; configHost.replaceChildren(); config = nodeForm(configHost, activeType, savedConfigs[activeType] || {}, template, sourceSelected, addSource); badge.textContent = stepTypeLabels[activeType] || activeType; stepButton.dataset.type = activeType; nodeIcon.replaceChildren(icon(nodeIcons[activeType])); nodeDescription.textContent = descriptionInput.value || descriptions[activeType] || ''; } catch (failure) { type.value = activeType; notify(failure.message, true); } };
        stepName.oninput = () => { title.textContent = stepName.value; stepButton.setAttribute('aria-label', `Bước ${index + 1}: ${stepName.value}`); remove.setAttribute('aria-label', `Xóa bước ${stepName.value || step.id}`); };
        const conditionEnabled = field(wrapper, 'Chỉ chạy khi thỏa điều kiện', '', { type: 'checkbox' }); conditionEnabled.checked = Boolean(step.when);
        const whenHost = document.createElement('div'); wrapper.appendChild(whenHost); whenHost.hidden = !conditionEnabled.checked;
        const when = structuredField(whenHost, 'Điều kiện chạy', step.when || { left: '', operator: 'equals', right: '' });
        conditionEnabled.onchange = () => { whenHost.hidden = !conditionEnabled.checked; };
        const outlineItem = document.createElement('li'), outlineSelect = document.createElement('button'); outlineSelect.type = 'button'; outlineSelect.className = 'wp-outline-select';
        const outlineIcon = document.createElement('span'); outlineIcon.className = 'wp-outline-icon'; outlineIcon.dataset.type = step.type;
        const outlineText = document.createElement('span'), outlineTitle = document.createElement('strong'), outlineDetail = document.createElement('small'); outlineText.className = 'wp-outline-text'; outlineText.append(outlineTitle, outlineDetail);
        const describeOutline = () => { outlineIcon.replaceChildren(icon(nodeIcons[type.value])); outlineIcon.dataset.type = type.value; outlineTitle.textContent = stepName.value || stepTypeLabels[type.value]; outlineDetail.textContent = `${stepTypeLabels[type.value] || type.value}: ${descriptionInput.value || descriptions[type.value] || ''}`; };
        outlineSelect.append(outlineIcon, outlineText); outlineSelect.onclick = () => stepButton.click(); stepButton.addEventListener('click', syncOutline);
        wrapper.addEventListener('input', describeOutline); wrapper.addEventListener('change', describeOutline); describeOutline();
        const outlineTools = document.createElement('span'); outlineTools.className = 'wp-outline-tools';
        for (const [offset, symbol, text] of [[-1, 'fa-arrow-up', 'Đưa lên trước'], [1, 'fa-arrow-down', 'Đưa xuống sau']]) {
          const move = document.createElement('button'); move.type = 'button'; move.title = text; move.setAttribute('aria-label', `${text}: bước ${index + 1}`); move.appendChild(icon(symbol));
          move.disabled = index + offset < 0 || index + offset >= template.workflow.steps.length; move.onclick = () => moveTo(index + offset); outlineTools.appendChild(move);
        }
        const outlineRemove = document.createElement('button'); outlineRemove.type = 'button'; outlineRemove.className = 'wp-outline-remove'; outlineRemove.title = 'Xóa bước'; outlineRemove.setAttribute('aria-label', `Xóa bước ${index + 1} khỏi danh sách`); outlineRemove.appendChild(icon('fa-xmark')); outlineRemove.onclick = () => remove.click(); outlineTools.appendChild(outlineRemove);
        outlineItem.append(outlineSelect, outlineTools); outline.appendChild(outlineItem);
        steps.appendChild(wrapper); stepEditors.push(() => ({ ...step, description: descriptionInput.value, ui: { ...step.ui, backgroundColor }, id: stepId.value.trim(), name: stepName.value, type: type.value, config: config(), when: conditionEnabled.checked ? when() : undefined }));
      }
      syncOutline();
      if (!template.workflow.steps.length) { const empty = document.createElement('p'); empty.className = 'wp-empty-script'; empty.textContent = 'Chưa có bước. Thêm ít nhất một bước để lưu nghiệp vụ.'; workspace.after(empty); }
      const addStep = button('Thêm bước', () => { saveCurrent(); let number = template.workflow.steps.length + 1; while (template.workflow.steps.some(step => step.id === `step_${number}`)) number++; template.workflow.steps.push({ id: `step_${number}`, name: 'Bước mới', type: 'transform', config: { mapping: {} } }); renderTemplate(); [...fields.querySelectorAll('.wp-node-select')].at(-1).click(); }); addStep.prepend(icon('fa-plus')); scriptHeader.appendChild(addStep);
      fields.appendChild(shared);
      const bindings = structuredField(shared, 'Nguồn dữ liệu và truy vấn', template.bindings || {}, '', 'bindings',{template}); const bindingsSection = shared.lastElementChild;
      const script = document.createElement('details'); script.className='wp-editor-section wp-script-section';
      const scriptSummary=document.createElement('summary'); scriptSummary.textContent='Các bước xử lý'; script.append(scriptSummary,main,steps); shared.appendChild(script);
      const output = outputForm(shared, template.output);
      const fixtures = fixturesForm(shared, template.fixtures, slots, output);
      const sectionDesign = [
        ['fa-folder-open', 'Nhóm nghiệp vụ và phân loại', 'Một nhóm chứa nhiều mẫu nghiệp vụ liên quan. Lĩnh vực và từ khóa ở đây áp dụng cho mọi mẫu trong nhóm.'],
        ['fa-bullseye', 'Nhận diện nghiệp vụ và thông tin cần hỏi', 'Định nghĩa khi nào chạy mẫu và thông tin cần người dùng cung cấp.'],
        ['fa-database', 'Nguồn dữ liệu và truy vấn', 'Thêm nguồn SQL, API hoặc file để sử dụng trong các bước xử lý. Nếu chỉ xử lý thông tin người dùng nhập, có thể bỏ qua phần này.'],
        ['fa-diagram-project', 'Các bước xử lý', 'Sắp xếp thứ tự thực hiện và cấu hình từng bước sử dụng nguồn dữ liệu.'],
        ['fa-table-list', 'Kết quả trả về trong chat', 'Chọn dữ liệu trả về, kiểu dữ liệu và nhãn hiển thị.'],
        ['fa-flask', 'Chuẩn bị dữ liệu chạy thử', 'Nhập dữ liệu thật đã đối chiếu và kết quả mong đợi, rồi bấm Lưu & chạy thử ở cuối khung.']
      ];
      [packageSection, ...[...shared.children].filter(child => child.tagName === 'DETAILS')].forEach((section, index) => {
        const [symbol, title, hint] = sectionDesign[index]; section.classList.add('wp-config-section');
        const summary = section.querySelector(':scope > summary'); summary.replaceChildren();
        const visual = document.createElement('span'); visual.className = 'wp-config-icon'; visual.appendChild(icon(symbol));
        const copy = document.createElement('span'); copy.className = 'wp-config-copy'; const heading = document.createElement('strong'); heading.textContent = title; const description = document.createElement('small'); description.textContent = hint; copy.append(heading, description);
        summary.append(visual, copy, icon('fa-chevron-down'));
        if (index === 2) section.classList.add('wp-bindings-section');
      });
      // Each saved source opens as one plain sentence; the query and its settings unfold on request.
      [...bindingsSection.querySelectorAll('.wp-source-card')].forEach((card, index) => {
        const text = describeBinding(Object.values(template.bindings || {})[index], template); if (!text) return;
        const plain = document.createElement('div'); plain.className = 'wp-source-plain';
        const sentence = document.createElement('p'); sentence.append(icon('fa-circle-info'), document.createTextNode(' ' + text));
        const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'btn-secondary-sm';
        const sync = () => { const collapsed = card.classList.contains('wp-source-collapsed'); toggle.textContent = collapsed ? 'Xem câu truy vấn và cấu hình' : 'Thu gọn'; toggle.setAttribute('aria-expanded', String(!collapsed)); };
        toggle.onclick = () => { card.classList.toggle('wp-source-collapsed'); sync(); card.querySelectorAll('textarea').forEach(input => input._renderCode?.()); };
        // The summary sits above the card, not inside its grid, and leaves with it when the source is deleted.
        plain.append(sentence, toggle); card.before(plain); card.querySelector(':scope > .wp-field-remove')?.addEventListener('click', () => plain.remove());
        if (!advancedToggle.checked) card.classList.add('wp-source-collapsed'); sync();
      });
      setTabStatus = configTabs(shared, activeConfigTab, index => { activeConfigTab = index; });
      const preview = document.createElement('aside'); preview.className = 'wp-chat-preview'; preview.setAttribute('aria-label', 'Xem trước trong trò chuyện'); shared.appendChild(preview);
      refreshPreview = () => renderChatPreview(preview, template, index => setTabStatus.activate(index)); refreshPreview();
      shared.querySelector('.wp-fixtures-section > .wp-config-panel-heading')?.after(liveRunCard(template));
      if (lastReport) shared.querySelector('.wp-fixtures-section > .wp-config-panel-heading')?.after(inlineFixtureReport(lastReport, template));
      clearConnectors = pipelineConnectors(pipeline);
      saveCurrent = () => { Object.assign(template, { id: templateId.value.trim(), name: name.value, description: description.value, enabled: enabled.checked, examples: readExamples(), instructions: composeInstructions(), inputs: slots(), bindings: bindings(), output: output(), fixtures: fixtures(), workflow: { steps: stepEditors.map(read => read()) } }); template.allowedCapabilities = [...new Set(template.workflow.steps.map(step => ({ chart: 'data.chart', transform: 'data.transform', condition: 'data.condition', assert: 'data.validate', collect: 'input.collect', delay: 'runtime.delay', sql: 'sql.read', source: 'data.read', export: 'artifact.export' }[step.type])))]; };
    }
    const errors = document.createElement('p'); errors.setAttribute('role', 'alert');
    const saveNote = document.createElement('span'); saveNote.className = 'wp-editor-save-note'; saveNote.setAttribute('aria-live', 'polite');
    // The footer note says what happens next; below it, each unfinished section is a link to its tab.
    const noteText = document.createElement('span'), missing = document.createElement('span'); missing.className = 'wp-editor-missing'; saveNote.append(noteText, missing);
    let canPublish = false;
    function updateTabStatus() {
      if (!setTabStatus) return;
      try { saveCurrent(); } catch (_) { return; }
      refreshPreview?.();
      const template = bundle.templates[currentIndex], mapping = template.output?.mapping;
      const sourceSteps = template.workflow.steps.filter(step => ['sql', 'source'].includes(step.type) && step.config?.bindingRef);
      const problems = [
        template.id && template.name && template.examples.length ? '' : template.name && template.examples.length ? 'Cần mã mẫu (bật Thiết lập nâng cao để nhập)' : 'Cần tên nghiệp vụ và ít nhất một câu hỏi mẫu',
        sourceSteps.every(step => template.bindings?.[step.config.bindingRef]) ? '' : 'Có bước dùng nguồn dữ liệu chưa khai báo',
        template.workflow.steps.length ? '' : 'Chưa có bước xử lý',
        mapping && (typeof mapping !== 'object' || Object.keys(mapping).length) ? '' : 'Chưa chọn dữ liệu trả về',
        !template.fixtures.length ? 'Chưa có trường hợp chạy thử' : placeholderFixtureCount(template.fixtures) ? 'Dữ liệu thử còn giá trị giả' : ''
      ];
      problems.forEach((problem, index) => setTabStatus(index, problem));
      missing.replaceChildren();
      problems.forEach((problem, index) => {
        if (!problem) return;
        if (!missing.childNodes.length) missing.append('Còn thiếu: ');
        const link = document.createElement('button'); link.type = 'button'; link.className = 'wp-missing-link'; link.textContent = problem;
        link.title = 'Mở phần cần bổ sung'; link.onclick = () => setTabStatus.activate(index); missing.appendChild(link);
      });
    }
    // One primary action at a time: test until a run passes, then publish.
    function setPublishable(value, note) {
      canPublish = value; publishButton.disabled = !value; publishButton.hidden = !value; noteText.textContent = note;
      testButton.classList.toggle('btn-primary', !value); testButton.classList.toggle('btn-secondary-sm', value);
    }
    // Real-data check: the author enters the details a user would give, sees the live (read-only) result,
    // and keeps it as a test case only after confirming the numbers.
    function liveRunCard(template) {
      const card = document.createElement('section'); card.className = 'wp-live-run';
      card.innerHTML = '<h4><i class="fa-solid fa-bolt" aria-hidden="true"></i> Chạy thử bằng dữ liệu thật</h4><p class="wp-section-help">Nhập thông tin như người dùng sẽ cung cấp. Hệ thống chỉ đọc dữ liệu, không lưu lượt chạy. Nếu kết quả đúng, giữ lại làm trường hợp kiểm tra.</p>';
      // Values typed here are not part of the template, so they must not mark the draft as changed.
      for (const type of ['change', 'input']) card.addEventListener(type, event => event.stopPropagation());
      const grid = document.createElement('div'); grid.className = 'wp-form-grid'; card.appendChild(grid);
      const readers = [], stored = template.fixtures?.[0]?.input || {};
      for (const [key, slot] of Object.entries(template.inputs || {})) {
        const schema = slot.schema || { type: 'string' }, label = (slot.label || key) + (slot.required ? '' : ' (không bắt buộc)');
        const initial = liveValues[key] ?? (stored[key] !== undefined && typeof stored[key] !== 'object' && !/^__.*__$/.test(String(stored[key])) ? stored[key] : '');
        let input;
        if (schema.type === 'boolean' || Array.isArray(schema.enum)) {
          const wrapper = document.createElement('label'); wrapper.textContent = label; input = document.createElement('select'); input.setAttribute('aria-label', label);
          input.appendChild(new Option('— Chưa chọn —', ''));
          (schema.type === 'boolean' ? [['true', 'Có'], ['false', 'Không']] : schema.enum.map(value => [String(value), String(value)])).forEach(([value, text]) => input.appendChild(new Option(text, value)));
          input.value = String(initial); wrapper.appendChild(input); grid.appendChild(wrapper);
        } else {
          input = field(grid, label, initial, { type: schema.format === 'date' ? 'date' : ['integer', 'number'].includes(schema.type) ? 'number' : 'text' });
          if (schema.type === 'number') input.step = 'any';
          if (slot.ask) input.title = slot.ask;
        }
        readers.push(() => {
          liveValues[key] = input.value;
          if (input.value === '') return null;
          return [key, ['integer', 'number'].includes(schema.type) ? Number(input.value) : schema.type === 'boolean' ? input.value === 'true' : input.value];
        });
      }
      if (!readers.length) { const none = document.createElement('p'); none.className = 'wp-section-help'; none.textContent = 'Mẫu này không cần người dùng cung cấp thông tin.'; card.appendChild(none); }
      const result = document.createElement('div'); result.className = 'wp-live-result'; result.setAttribute('aria-live', 'polite');
      const run = button('Chạy với dữ liệu thật', async () => {
        saveCurrent(); result.replaceChildren();
        const input = Object.fromEntries(readers.map(read => read()).filter(Boolean));
        let report;
        try { report = await api('/api/workflow-plugins/live-run', 'POST', { template, input, packageId: bundle.manifest.id || record.id }); }
        catch (failure) { const problem = document.createElement('p'); problem.className = 'wp-live-error'; problem.append(icon('fa-circle-exclamation'), document.createTextNode(' ' + failure.message)); result.appendChild(problem); return; }
        const summary = document.createElement('p'); summary.className = 'wp-live-summary';
        const counted = report.steps.filter(step => Number.isInteger(step.rowCount));
        summary.append(icon('fa-circle-check'), document.createTextNode(' Đã đọc dữ liệu thật' + (counted.length ? ': ' + counted.map(step => `${step.name} — ${step.rowCount} dòng`).join('; ') : '') + '.'));
        const view = document.createElement('div'); view.className = 'wp-live-view'; view.appendChild(renderResult(report.result, template.output?.presentation || {}));
        const keep = button('Kết quả này đúng — lưu làm trường hợp kiểm tra', () => {
          saveCurrent();
          // Generated placeholder cases cannot be published, so the confirmed case replaces them.
          const kept = template.fixtures.filter(fixture => !placeholderFixtureCount([fixture]));
          template.fixtures = [...kept, structuredClone(report.fixture)];
          lastReport = null; activeConfigTab = 4; renderTemplate(); updateTabStatus();
          setPublishable(false, 'Đã lưu trường hợp kiểm tra từ dữ liệu thật. Bấm Lưu & chạy thử.');
        });
        keep.className = 'btn-primary'; keep.prepend(icon('fa-check'));
        const caution = document.createElement('p'); caution.className = 'wp-section-help';
        caution.textContent = 'Hãy đối chiếu số liệu với nguồn bạn tin cậy trước khi lưu.' + (report.truncated ? ` Trường hợp kiểm tra chỉ giữ ${report.fixtureRows} dòng đầu của mỗi nguồn.` : '');
        result.append(summary, view, caution, keep);
      });
      run.prepend(icon('fa-play')); run.classList.add('wp-live-run-button');
      card.append(run, result);
      return card;
    }
    function inlineFixtureReport(report, template) {
      const results = report.results.filter(result => result.templateId === template.id), passed = results.filter(result => result.passed).length;
      const success = results.length > 0 && passed === results.length;
      const box = document.createElement('section'); box.className = 'wp-fixture-report wp-inline-report';
      const banner = document.createElement('div'); banner.className = `wp-report-banner ${success ? 'is-success' : 'is-failed'}`;
      const mark = document.createElement('span'); mark.className = 'wp-report-mark'; mark.appendChild(icon(success ? 'fa-circle-check' : 'fa-circle-exclamation'));
      const copy = document.createElement('div'), title = document.createElement('h3'), detail = document.createElement('p');
      title.textContent = success ? `Chạy thử đạt ${passed}/${results.length} trường hợp` : results.length ? `Chưa đạt ${results.length - passed}/${results.length} trường hợp` : 'Mẫu chưa có trường hợp chạy thử';
      const notes = ['Chạy bằng dữ liệu giả lập, chưa thực thi truy vấn thật.'];
      if (success && !report.passed) notes.push('Một mẫu khác trong nhóm chưa đạt nên cả nhóm chưa phát hành được.');
      if (placeholderFixtureCount(template.fixtures)) notes.push('Dữ liệu thử còn giá trị giả nên chưa phát hành được.');
      detail.textContent = notes.join(' '); copy.append(title, detail); banner.append(mark, copy); box.appendChild(banner);
      for (const result of results.filter(item => !item.passed)) {
        const row = document.createElement('div'); row.className = 'wp-inline-report-row';
        const message = document.createElement('p'); message.textContent = `Trường hợp ${result.fixture}: ${result.error}`; row.appendChild(message);
        if (result.actual !== undefined) {
          const actual = document.createElement('details'); actual.innerHTML = '<summary>Xem kết quả thực tế</summary>';
          const pre = document.createElement('pre'); pre.textContent = JSON.stringify(result.actual, null, 2); actual.appendChild(pre);
          // Simulated step data only proves the mapping; the reviewer still has to confirm the numbers.
          const adopt = button('Dùng kết quả này làm mong đợi', () => {
            saveCurrent(); template.fixtures[result.fixture - 1].expected = structuredClone(result.actual);
            lastReport = null; activeConfigTab = 4; renderTemplate(); updateTabStatus();
            setPublishable(false, 'Đã cập nhật kết quả mong đợi. Hãy đối chiếu số liệu rồi bấm Lưu & chạy thử.');
          });
          row.append(actual, adopt);
        }
        box.appendChild(row);
      }
      return box;
    }
    async function persist() {
      saveCurrent(); bundle.manifest.id = packageId.value.trim(); bundle.manifest.name = packageName.value; bundle.manifest.domain = domain.value; bundle.manifest.tags = tags.value.split(',').map(value => value.trim()).filter(Boolean);
      if (record.published) bundle.manifest.version = Math.max(bundle.manifest.version, ...(record.versions || []).map(version => version.manifest.version + 1));
      record = (await api('/api/workflow-plugins', 'POST', { bundle, revision: record.revision })).package; packageId.readOnly = true;
    }
    renderTemplate(); updateTabStatus();
    dialog.body.appendChild(errors);
    // Any edit invalidates the last test run; the server would reject publishing it anyway.
    let statusTimer;
    dialog.body.addEventListener('change', () => { if (canPublish) setPublishable(false, 'Đã có thay đổi. Bấm Lưu & chạy thử lại trước khi phát hành.'); clearTimeout(statusTimer); statusTimer = setTimeout(updateTabStatus, 250); });
    // Typing refreshes the preview and the checklist without waiting for the field to lose focus.
    dialog.body.addEventListener('input', () => { clearTimeout(statusTimer); statusTimer = setTimeout(updateTabStatus, 400); });
    const cancelButton = button('Hủy', () => dialog.backdrop.remove()); cancelButton.classList.add('wp-cancel-action');
    const draftButton = button('Lưu & đóng', async () => { try { errors.textContent = ''; await persist(); dialog.backdrop.remove(); await refresh(); } catch (failure) { errors.textContent = failure.message; } });
    const testButton = button('Lưu & chạy thử', async () => {
      try {
        errors.textContent = ''; await persist();
        lastReport = await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}/test`, 'POST', {});
        record = (await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}`)).package;
        activeConfigTab = 4; renderTemplate(); updateTabStatus();
        const placeholders = bundle.templates.reduce((total, template) => total + placeholderFixtureCount(template.fixtures), 0);
        if (lastReport.passed && !placeholders) setPublishable(true, 'Chạy thử đạt. Có thể phát hành để dùng trong trò chuyện.');
        else setPublishable(false, lastReport.passed ? 'Chạy thử đạt nhưng dữ liệu thử còn giá trị giả.' : 'Chạy thử chưa đạt. Xem chi tiết ở phần Kiểm tra.');
        refresh().catch(() => {});
      } catch (failure) { errors.textContent = failure.message; }
    });
    testButton.className = 'btn-primary';
    const publishButton = button('Phát hành', async () => {
      if (!canPublish) return;
      try { errors.textContent = ''; await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}/publish`, 'POST', { revision: record.revision }); dialog.backdrop.remove(); await refresh(); notify(`Đã phát hành “${bundle.templates[currentIndex].name}”.`); }
      catch (failure) { errors.textContent = failure.message; publishButton.disabled = !canPublish; }
    });
    publishButton.className = 'btn-primary wp-publish-action';
    dialog.footer.append(saveNote, cancelButton, draftButton, testButton, publishButton);
    draftButton.title = 'Lưu bản nháp để làm tiếp sau, chưa chạy thử';
    setPublishable(false, 'Chạy thử đạt thì nút Phát hành sẽ hiện ra.');
  }
  function overlayDialog(record) {
    const dialog = modal('Tùy chỉnh theo scope'); dialog.backdrop.classList.add('wp-scope-editor'); const scope = field(dialog.body, 'Scope tài khoản (account:<ID>) hoặc tenant đã xác thực', '');
    const definition = structuredField(dialog.body, 'Nội dung tùy chỉnh', record.published);
    dialog.footer.appendChild(button('Kiểm thử và publish tùy chỉnh', async () => { await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}/overlay`, 'POST', { scopeId: scope.value, bundle: definition(), revision: record.revision }); dialog.backdrop.remove(); await refresh(); }));
  }
  function rollbackDialog(record) {
    // Every publication is kept; going back only changes which one the chat uses, never the draft.
    const dialog = modal('Lịch sử phiên bản'); dialog.backdrop.classList.add('wp-version-dialog');
    const intro = document.createElement('p'); intro.textContent = 'Mỗi lần phát hành tạo một phiên bản. “Dùng lại bản này” đưa trò chuyện quay về phiên bản đó; bản nháp đang soạn không đổi.'; dialog.body.appendChild(intro);
    const list = document.createElement('ol'); list.className = 'wp-version-list'; dialog.body.appendChild(list);
    const current = record.published, same = (first, second) => JSON.stringify(first) === JSON.stringify(second);
    for (const bundle of [...(record.versions || [])].reverse()) {
      const version = bundle.manifest.version, active = current?.manifest.version === version;
      const item = document.createElement('li'), copy = document.createElement('div'), title = document.createElement('strong'), detail = document.createElement('small');
      title.textContent = `Phiên bản ${version}`;
      if (active) { const badge = document.createElement('span'); badge.className = 'wp-version-active'; badge.textContent = 'Đang dùng'; title.append(' ', badge); }
      const changed = active || !current ? [] : bundle.templates.filter(template => !same(template, current.templates.find(item => item.id === template.id))).map(template => template.name);
      const missing = active || !current ? [] : current.templates.filter(template => !bundle.templates.some(item => item.id === template.id)).map(template => template.name);
      detail.textContent = [`${bundle.templates.length} mẫu: ${bundle.templates.map(template => template.name).join(', ')}`,
        active ? '' : changed.length ? `Khác bản đang dùng ở: ${changed.join(', ')}` : 'Nội dung các mẫu giống bản đang dùng', missing.length ? `Chưa có: ${missing.join(', ')}` : ''].filter(Boolean).join(' · ');
      copy.append(title, detail); item.appendChild(copy);
      if (!active) item.appendChild(button('Dùng lại bản này', async () => {
        if (!await confirmDelete(`Trò chuyện sẽ dùng lại phiên bản ${version} của “${record.draft.manifest.name}”. Có thể đổi lại bất cứ lúc nào.`, { heading: 'Quay về phiên bản này?', action: 'Dùng lại', symbol: 'fa-clock-rotate-left' })) return;
        await api(`/api/workflow-plugins/${encodeURIComponent(record.id)}/rollback`, 'POST', { version, revision: record.revision });
        dialog.backdrop.remove(); await refresh(); notify(`Đã quay về phiên bản ${version}.`);
      }));
      list.appendChild(item);
    }
    if (!list.children.length) { const none = document.createElement('p'); none.textContent = 'Chưa có phiên bản nào được phát hành.'; dialog.body.appendChild(none); }
  }
  async function showRun(execution) {
    const dialog = modal(execution.name);
    const node = document.createElement('div'); node.setAttribute('role', 'status'); node.textContent = 'Đang tải chi tiết lượt chạy…'; dialog.body.appendChild(node);
    try {
      const full = execution.id ? (await api(`/api/automation-runs/${encodeURIComponent(execution.id)}`)).execution : execution;
      if (!dialog.backdrop.isConnected) return;
      node.removeAttribute('role');
      const metadata = document.createElement('p');
      metadata.textContent = [full.createdAt && `Bắt đầu: ${new Date(full.createdAt).toLocaleString('vi-VN')}`, full.updatedAt && `Cập nhật: ${new Date(full.updatedAt).toLocaleString('vi-VN')}`].filter(Boolean).join(' · ');
      dialog.body.insertBefore(metadata, node);
      if (Object.keys(full.inputs || {}).length) {
        const inputs = document.createElement('details'); const summary = document.createElement('summary'); summary.textContent = 'Dữ liệu đầu vào';
        inputs.append(summary, renderResult(full.inputs, { labels: full.inputLabels || {} })); dialog.body.insertBefore(inputs, node);
      }
      mount(node, full);
      node.querySelectorAll('.wp-execution-details').forEach(details => { details.open = true; });
    } catch (failure) {
      node.setAttribute('role', 'alert'); node.textContent = `Không tải được chi tiết lượt chạy: ${failure.message}`;
      node.appendChild(button('Thử lại', () => { dialog.backdrop.remove(); return showRun(execution); }));
    }
  }
  function schemaInput(container, schema, label, required = true) {
    const decorateLabel = wrapper => {
      const heading = wrapper.tagName === 'FIELDSET' ? wrapper.querySelector(':scope > legend') : wrapper;
      const text = heading.firstChild;
      if (!text || text.nodeType !== Node.TEXT_NODE) return;
      const caption = document.createElement('span'); caption.className = 'wp-input-caption';
      const icon = document.createElement('i');
      const symbol = schema.enum ? 'fa-list-ul' : schema.type === 'boolean' ? 'fa-toggle-on' : ['date', 'date-time'].includes(schema.format) ? 'fa-calendar-alt' : ['integer', 'number'].includes(schema.type) ? 'fa-hashtag' : schema.type === 'array' ? 'fa-list' : schema.type === 'object' ? 'fa-layer-group' : 'fa-font';
      icon.className = `fas ${symbol} wp-input-icon`; icon.setAttribute('aria-hidden', 'true');
      text.replaceWith(caption); caption.appendChild(text);
      const input = wrapper.tagName === 'FIELDSET' ? null : wrapper.querySelector(':scope > input, :scope > select, :scope > textarea');
      if (input) {
        const control = document.createElement('span'); control.className = 'wp-input-control';
        input.replaceWith(control); control.append(icon, input);
      } else {
        caption.prepend(icon);
      }
    };
    if (schema.type === 'boolean') {
      const group = document.createElement('div'); group.className = 'wp-boolean-field'; group.setAttribute('role', 'group');
      const legend = document.createElement('span'); legend.className = 'wp-boolean-caption'; legend.id = `wp-caption-${crypto.randomUUID()}`; legend.textContent = label; group.appendChild(legend); group.setAttribute('aria-labelledby', legend.id);
      const choices = document.createElement('div'); choices.className = 'wp-boolean-choices'; group.appendChild(choices);
      const name = `wp-boolean-${crypto.randomUUID()}`;
      const values = schema.enum || [true, false];
      values.forEach(value => {
        const card = document.createElement('label'); card.className = 'wp-boolean-choice';
        const input = document.createElement('input'); input.type = 'radio'; input.name = name; input.value = String(value); input.required = required;
        const caption = document.createElement('span'); caption.textContent = value ? 'Có' : 'Không';
        card.append(input, caption); choices.appendChild(card);
      });
      container.appendChild(group);
      return () => { const selected = choices.querySelector('input:checked'); return selected ? selected.value === 'true' : undefined; };
    }
    if (schema.enum) {
      const wrapper = document.createElement('label'); wrapper.textContent = label;
      const input = document.createElement('select'), values = schema.enum || [true, false];
      input.appendChild(new Option('Chọn…', ''));
      values.forEach((value, index) => input.appendChild(new Option(typeof value === 'boolean' ? (value ? 'Có' : 'Không') : typeof value === 'object' ? `Lựa chọn ${index + 1}` : String(value), String(index))));
      input.required = required; wrapper.appendChild(input); container.appendChild(wrapper);
      decorateLabel(wrapper);
      return () => input.value === '' ? undefined : values[Number(input.value)];
    }
    if (schema.type === 'object') {
      const group = document.createElement('fieldset'); const legend = document.createElement('legend'); legend.textContent = label; group.appendChild(legend); container.appendChild(group);
      decorateLabel(group);
      if (!Object.keys(schema.properties || {}).length) return valueEditor(group, {}, 'Thông tin');
      const readers = Object.entries(schema.properties).map(([key, child]) => [key, schemaInput(group, child, child.title || key, (schema.required || []).includes(key))]);
      return () => Object.fromEntries(readers.map(([key, read]) => [key, read()]).filter(([, value]) => value !== undefined));
    }
    if (schema.type === 'array') {
      const group = document.createElement('fieldset'); const legend = document.createElement('legend'); legend.textContent = label; group.appendChild(legend); container.appendChild(group);
      decorateLabel(group);
      const rows = [], list = document.createElement('div'); group.appendChild(list);
      function add() {
        const row = document.createElement('div'); row.className = 'wp-array-item'; list.appendChild(row);
        const item = { read: schemaInput(row, schema.items || { type: 'string' }, `Mục ${rows.length + 1}`) }; rows.push(item);
        row.appendChild(button('Xóa mục', () => { rows.splice(rows.indexOf(item), 1); row.remove(); }));
      }
      for (let index = 0; index < (schema.minItems || (required ? 1 : 0)); index++) add();
      group.appendChild(button('Thêm mục', () => { if (schema.maxItems === undefined || rows.length < schema.maxItems) add(); }));
      return () => { if (rows.length < (schema.minItems || 0)) throw new Error(`${label}: chưa đủ số mục.`); return rows.map(item => item.read()); };
    }
    const input = field(container, label, '', { type: schema.format === 'date' ? 'date' : schema.format === 'date-time' ? 'datetime-local' : ['number', 'integer'].includes(schema.type) ? 'number' : 'text' });
    input.required = required;
    if (['number', 'integer'].includes(schema.type)) input.placeholder = '0';
    decorateLabel(input.parentElement);
    for (const [key, attr] of [['minimum', 'min'], ['maximum', 'max'], ['minLength', 'minLength'], ['maxLength', 'maxLength']]) if (schema[key] !== undefined) input[attr] = schema[key];
    if (schema.type === 'number') input.step = 'any';
    return () => input.value === '' ? undefined : ['number', 'integer'].includes(schema.type) ? Number(input.value) : schema.format === 'date-time' ? new Date(input.value).toISOString() : input.value;
  }
  function resultText(value) {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'boolean') return value ? 'Có' : 'Không';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value))) {
      return new Intl.DateTimeFormat('vi-VN', { timeZone: 'UTC' }).format(new Date(value));
    }
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  function renderResult(value, presentation = {}, prefix = '') {
    if (value?.kind === 'bar-chart' && Array.isArray(value.points)) {
      const figure = document.createElement('figure'); figure.className = 'wp-result-chart';
      const caption = document.createElement('figcaption'); caption.textContent = value.title + ' (' + value.unit + ')'; figure.appendChild(caption);
      if (!value.points.length) { const empty = document.createElement('p'); empty.textContent = 'Không có dữ liệu sản lượng điện bán ra.'; figure.appendChild(empty); return figure; }
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 800 360'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', caption.textContent);
      svg.style.cssText = 'display:block;width:100%;max-width:1000px;height:auto;background:var(--wp-chart-bg,#fff);color:var(--wp-chart-label,#475569)';
      const draw = (tag, attributes, text) => {
        const node = document.createElementNS(svg.namespaceURI, tag);
        for (const [key, val] of Object.entries(attributes)) node.setAttribute(key, String(val));
        if (text !== undefined) node.textContent = text;
        svg.appendChild(node); return node;
      };
      const max = Math.max(1, ...value.points.map(point => point.value)) * 1.15;
      for (let i = 0; i <= 4; i++) {
        const y = 300 - i * 65;
        draw('line', { x1: 95, y1: y, x2: 780, y2: y, stroke: 'var(--wp-chart-grid,#e2e8f0)' });
        draw('text', { x: 85, y: y + 4, 'text-anchor': 'end', 'font-size': 12, fill: 'var(--wp-chart-label,#475569)' }, new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1, notation: 'compact' }).format(max * i / 4));
      }
      draw('path', { d: 'M95 35 V300 H780', fill: 'none', stroke: 'var(--wp-chart-axis,#64748b)', 'stroke-width': 2 });
      draw('text', { x: 95, y: 20, 'font-size': 12, fill: 'var(--wp-chart-label,#475569)' }, value.unit);
      const slot = 685 / value.points.length;
      value.points.forEach((point, index) => {
        const x = 95 + slot * (index + 0.5), height = point.value / max * 260;
        const bar = draw('rect', { x: x - slot * 0.3, y: 300 - height, width: slot * 0.6, height, fill: 'var(--wp-chart-bar,#2563eb)', rx: 3 });
        const title = document.createElementNS(svg.namespaceURI, 'title'); title.textContent = `${point.label}: ${resultText(point.value)} ${value.unit}`; bar.appendChild(title);
        if (point.value === 0) draw('circle', { cx: x, cy: 300, r: 3, fill: 'var(--wp-chart-bar,#2563eb)' });
        draw('text', { x, y: 290 - height, 'text-anchor': 'middle', 'font-size': 12, fill: 'var(--wp-chart-value,#1e293b)' }, resultText(point.value));
        draw('text', { x, y: 323, 'text-anchor': 'middle', 'font-size': 12, fill: 'var(--wp-chart-label,#475569)' }, point.label);
      });
      draw('text', { x: 780, y: 350, 'text-anchor': 'end', 'font-size': 12, fill: 'var(--wp-chart-label,#475569)' }, 'Tháng');
      figure.appendChild(svg);
      return figure;
    }
    const label = key => presentation.labels?.[prefix ? `${prefix}.${key}` : key] || key;
    if (Array.isArray(value) && value.every(row => row && typeof row === 'object' && !Array.isArray(row))) {
      const section = document.createElement('section'); section.className = 'wp-table-section';
      const wrapper = document.createElement('div'); wrapper.className = 'workflow-result-table';
      if (!value.length) { wrapper.classList.add('wp-result-empty'); wrapper.append(icon('fa-inbox'), document.createTextNode(presentation.emptyText || 'Không có dữ liệu.')); return wrapper; }
      const keys = presentation.columns?.[prefix] ?? [...new Set(value.flatMap(row => Object.keys(row)))];
      if (!keys.length) { wrapper.textContent = 'Không có cột được bật hiển thị trong cấu trúc bảng.'; return wrapper; }
      const toolbar = document.createElement('div'); toolbar.className = 'wp-table-toolbar';
      const count = document.createElement('span'); count.className = 'wp-table-count'; count.textContent = `${value.length} kết quả`; toolbar.appendChild(count);
      const numericKeys = new Set(keys.filter(key => value.some(row => typeof row[key] === 'number') && value.every(row => row[key] == null || typeof row[key] === 'number')));
      const table = document.createElement('table'), header = document.createElement('tr');
      table.setAttribute('aria-label', presentation.labels?.[prefix] || 'Kết quả nghiệp vụ');
      keys.forEach(key => { const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = label(key); if (numericKeys.has(key)) cell.className = 'wp-cell-number'; header.appendChild(cell); });
      const head = document.createElement('thead'); head.appendChild(header); table.appendChild(head);
      const body = document.createElement('tbody');
      value.forEach(row => { const line = document.createElement('tr'); keys.forEach(key => { const cell = document.createElement('td'); cell.textContent = typeof row[key] === 'number' ? new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 20 }).format(row[key]) : resultText(row[key]); if (numericKeys.has(key)) cell.className = 'wp-cell-number'; if (row[key] == null || row[key] === '') cell.classList.add('wp-cell-empty'); line.appendChild(cell); }); body.appendChild(line); });
      const empty = document.createElement('p'); empty.className = 'wp-table-no-match'; empty.textContent = 'Không có kết quả phù hợp.'; empty.hidden = true;
      if (value.length > 8) {
        const search = document.createElement('label'); search.className = 'wp-table-search'; search.appendChild(icon('fa-magnifying-glass'));
        const input = document.createElement('input'); input.type = 'search'; input.placeholder = 'Tìm trong kết quả…'; input.setAttribute('aria-label', 'Tìm trong kết quả nghiệp vụ'); search.appendChild(input); toolbar.appendChild(search);
        const normalize = text => text.toLocaleLowerCase('vi-VN').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd');
        input.oninput = () => { const query = normalize(input.value.trim()); let shown = 0; for (const line of body.children) { line.hidden = !normalize(line.textContent).includes(query); if (!line.hidden) shown++; } count.textContent = query ? `${shown} / ${value.length} kết quả` : `${value.length} kết quả`; empty.hidden = shown !== 0; };
      }
      table.appendChild(body); wrapper.appendChild(table); section.append(toolbar, wrapper, empty); return section;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const tables = Object.entries(value).filter(([, child]) => Array.isArray(child) && child.every(row => row && typeof row === 'object' && !Array.isArray(row)));
      if (tables.length) {
        const section = document.createElement('div'); section.className = 'wp-result-content';
        const summary = document.createElement('div'); summary.className = 'wp-result-summary';
        for (const [key, child] of Object.entries(value)) {
          if (tables.some(([tableKey]) => tableKey === key) || (key === 'empty' && typeof child === 'boolean')) continue;
          if (child?.kind === 'bar-chart') { section.appendChild(renderResult(child, presentation)); continue; }
          const badge = document.createElement('span'); badge.textContent = `${label(key)}: ${resultText(child)}`; summary.appendChild(badge);
        }
        if (summary.childElementCount) section.appendChild(summary);
        for (const [key, child] of tables) {
          const heading = document.createElement('h4'); heading.textContent = label(key); section.append(heading, renderResult(child, presentation, prefix ? `${prefix}.${key}` : key));
        }
        return section;
      }
      const list = document.createElement('dl');
      for (const [key, child] of Object.entries(value)) { const term = document.createElement('dt'); term.textContent = label(key); const detail = document.createElement('dd'); detail.appendChild(renderResult(child, presentation, prefix ? `${prefix}.${key}` : key)); list.append(term, detail); }
      return list;
    }
    const text = document.createElement('span'); text.textContent = Array.isArray(value) ? value.map(resultText).join(', ') : resultText(value); return text;
  }
  function archivePanel(node, execution, latest) {
    views.delete(node);
    delete node.dataset.restoring;
    node.dataset.executionArchived = 'true';
    node.replaceChildren();
    const message = document.createElement('span');
    message.textContent = 'Tác vụ này được tiếp tục ở tin nhắn mới hơn. ';
    node.append(message, button('Đến form hiện tại', () => focusCurrentPanel(execution.id)));
    node.dispatchEvent(new CustomEvent('workflow-execution-updated', { bubbles: true, detail: { execution } }));
  }
  function focusCurrentPanel(id) {
    const target = [...document.querySelectorAll('[data-automation-run]')].reverse().find(item => item.dataset.automationRun === id && !item.dataset.executionArchived);
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  // The result is a card, not text, so it is revealed in reading order: summary, heading, then the table
  // row by row. Web Animations leave no class or style behind, so the saved chat markup is unaffected.
  function revealResult(node) {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || document.hidden) return;
    const parts = [...node.querySelectorAll('.wp-result-summary > span, .wp-result-content > h4, .wp-table-toolbar, .workflow-result-table thead tr, .workflow-result-table tbody tr, .wp-result-chart, .wp-result-empty')];
    parts.slice(0, 60).forEach((part, index) => part.animate?.([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 220, delay: Math.min(index, 30) * 45, easing: 'ease-out', fill: 'backwards' }));
  }
  function mount(node, execution) {
    if(window.ChatStream?.holdWorkflowUpdate(node,execution)){
      if(!views.has(node)||execution.revision>=views.get(node).revision)views.set(node,execution);
      return;
    }
    // Remove stale snapshot badges from restored messages as well as live updates.
    const bubble = node.closest('.chat-ai-message-bubble, .chat-bubble.ai');
    bubble?.querySelectorAll('.answer-status').forEach(status => status.remove());
    // Chat history snapshots this node during workflow-execution-updated.
    // Loading state belongs to the live request, never to the saved markup.
    const restored = node.dataset.restoring === 'true', before = views.get(node);
    delete node.dataset.restoring;
    const settleScroll = followChatPanel(node);
    node.dataset.automationRun = execution.id || '';
    if (execution.id) {
      for (const [other, previous] of views) {
        if (other === node || !other.isConnected || previous.id !== execution.id) continue;
        if (other.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) archivePanel(other, previous, node);
        else { archivePanel(node, execution, other); return; }
      }
    }
    delete node.dataset.executionArchived;
    views.set(node, execution); renderExecution(node, execution);
    node.dispatchEvent(new CustomEvent('workflow-execution-updated', { bubbles: true, detail: { execution } }));
    // A run that finishes while the user watches shows its result piece by piece; saved runs appear as they are.
    if (execution.status === 'SUCCEEDED' && !restored && (before ? before.id === execution.id && before.status !== 'SUCCEEDED' : true)) revealResult(node);
    settleScroll?.();
    if (execution.parentRunId) {
      for (const [parentNode, parent] of views) {
        if (parent.id !== execution.parentRunId || parent.retryRunId !== execution.id || !parentNode.isConnected) continue;
        const updated = { ...parent, retryWaitingInput: execution.status === 'WAITING_INPUT' };
        if (updated.retryWaitingInput === parent.retryWaitingInput) continue;
        views.set(parentNode, updated); renderExecution(parentNode, updated);
        parentNode.dispatchEvent(new CustomEvent('workflow-execution-updated', { bubbles: true, detail: { execution: updated } }));
      }
    }
  }
  function renderExecution(node, execution) {
    node.replaceChildren(); node.classList.add('workflow-execution-panel');
    node.classList.toggle('wp-suggestion-panel', execution.status === 'SELECT_TEMPLATE');
    const processing = ['READY', 'RUNNING', 'QUEUED'].includes(execution.status);
    node.setAttribute('aria-busy', String(processing));
    if (execution.status === 'SELECT_TEMPLATE') {
      const heading = document.createElement('div'); heading.className = 'wp-suggestion-heading';
      const headingIcon = document.createElement('span'); headingIcon.className = 'wp-suggestion-mark'; headingIcon.appendChild(icon('fa-wand-magic-sparkles'));
      const copy = document.createElement('div'); const title = document.createElement('strong'); title.textContent = 'Bạn muốn xử lý nghiệp vụ nào?';
      const help = document.createElement('p'); help.textContent = 'Chọn mẫu phù hợp. Trợ lý sẽ hỏi thêm thông tin cần thiết trước khi xử lý.'; copy.append(title, help); heading.append(headingIcon, copy); node.appendChild(heading);
      const choices = document.createElement('div'); choices.className = 'wp-workflow-choices';
      for (const candidate of execution.candidates || []) {
        const template = state.templates.find(item => item.id === candidate.id);
        const choice = button('', async () => { const data = await api('/api/automation-runs', 'POST', { templateId: candidate.id, conversationId: execution.conversationId, inputs: {}, requestId: crypto.randomUUID() }); mount(node, data.execution); }); choice.classList.add('wp-workflow-choice');
        const visual = document.createElement('span'); visual.className = 'wp-choice-icon'; visual.appendChild(icon(template?.workflow?.steps.some(step => step.type === 'sql') ? 'fa-database' : 'fa-diagram-project'));
        const content = document.createElement('span'); content.className = 'wp-choice-copy';
        const titleRow = document.createElement('span'); titleRow.className = 'wp-choice-title-row';
        const title = document.createElement('strong'); title.textContent = candidate.name; titleRow.appendChild(title);
        if (template?.domain || candidate.domain) { const domain = document.createElement('span'); domain.className = 'wp-choice-domain'; domain.textContent = template?.domain || candidate.domain; titleRow.appendChild(domain); }
        content.appendChild(titleRow);
        if (candidate.description) { const description = document.createElement('span'); description.className = 'wp-choice-description'; description.textContent = candidate.description; content.appendChild(description); }
        const action = document.createElement('span'); action.className = 'wp-choice-action'; action.setAttribute('aria-hidden', 'true'); action.appendChild(icon('fa-arrow-right'));
        choice.append(visual, content, action); choices.appendChild(choice);
      } node.appendChild(choices); return;
    }
    node.dataset.status = execution.status;
    const header = document.createElement('div'); header.className = 'wp-execution-header';
    const visual = document.createElement('span'); visual.className = 'wp-execution-icon'; visual.appendChild(icon(execution.status === 'SUCCEEDED' ? 'fa-check' : 'fa-layer-group'));
    const title = document.createElement('strong'); title.textContent = execution.name; title.className = 'wp-execution-title';
    const badge = document.createElement('span'); badge.className = 'wp-execution-status'; badge.textContent = statuses[execution.status] || execution.status;
    header.append(visual, title, badge); node.appendChild(header);
    const fold = document.createElement('button'); fold.type = 'button'; fold.className = 'wp-execution-fold';
    const updateFold = () => {
      const collapsed = node.dataset.collapsed === 'true';
      fold.setAttribute('aria-expanded', String(!collapsed));
      fold.setAttribute('aria-label', collapsed ? 'Mở rộng nghiệp vụ' : 'Thu gọn nghiệp vụ');
      fold.title = collapsed ? 'Mở rộng' : 'Thu gọn';
      fold.innerHTML = `<i class="fas fa-chevron-${collapsed ? 'down' : 'up'}" aria-hidden="true"></i>`;
    };
    fold.onclick = () => { node.dataset.collapsed = String(node.dataset.collapsed !== 'true'); updateFold(); };
    updateFold(); header.appendChild(fold);
    const actions = document.createElement('div'); actions.className = 'wp-execution-actions';
    if (processing) {
      const loading = document.createElement('div'); loading.className = 'wp-execution-loading wp-processing'; loading.setAttribute('role', 'status');
      loading.innerHTML = '<div class="wp-processing-graphic" aria-hidden="true"><span class="wp-processing-source"><i class="fas fa-database"></i></span><span class="wp-processing-flow"><b></b><b></b><b></b></span><span class="wp-processing-core"><i class="fas fa-layer-group"></i></span><span class="wp-processing-flow"><b></b><b></b><b></b></span><span class="wp-processing-source"><i class="fas fa-file-alt"></i></span></div><div class="wp-processing-copy"><strong>Đang xử lý thông tin</strong><span>Kết quả sẽ hiển thị khi hoàn tất.</span></div>';
      node.appendChild(loading);
    }
    if (!processing && execution.steps?.length) { const list = document.createElement('ol'); for (const step of execution.steps) { const item = document.createElement('li'); if (step.status === 'SUCCEEDED') { item.appendChild(document.createTextNode(step.name + ': ')); const check = document.createElement('span'); check.className = 'wp-step-check'; check.textContent = '✓'; check.setAttribute('role', 'img'); check.setAttribute('aria-label', statuses.SUCCEEDED); check.title = statuses.SUCCEEDED; item.appendChild(check); } else item.textContent = `${step.name}: ${statuses[step.status] || ({ PENDING: 'Ch\u01b0a ch\u1ea1y', SKIPPED: 'B\u1ecf qua' }[step.status]) || step.status}`; list.appendChild(item); } if (done(execution.status) || execution.status === 'WAITING_INPUT') { const details = document.createElement('details'); details.className = 'wp-execution-details'; const summary = document.createElement('summary'); summary.textContent = 'Chi tiết thực hiện'; details.append(summary, list); node.appendChild(details); } else node.appendChild(list); }
    if (execution.error) { const message = document.createElement('p'); message.className = 'wp-execution-error'; message.setAttribute('role', 'alert'); message.textContent = execution.error; node.appendChild(message); }
    if (execution.status === 'WAITING_INPUT') {
      const form = document.createElement('form'); form.className = 'wp-execution-form'; const inputs = [];
      const hint = document.createElement('p'); hint.className = 'wp-form-intro'; hint.textContent = 'Hoàn thiện thông tin bên dưới để tiếp tục nghiệp vụ.'; form.appendChild(hint);
      const fields = document.createElement('div'); fields.className = 'wp-form-fields'; form.appendChild(fields);
      for (const slot of execution.missingInputs || []) {
        inputs.push({ slot, read: schemaInput(fields, slot.schema, slot.ask || slot.label, slot.required !== false) });
        const wrapper = fields.lastElementChild; wrapper.classList.add('wp-form-field');
        const helper = document.createElement('span'); helper.className = 'wp-input-hint';
        if (slot.schema.minimum !== undefined && slot.schema.maximum !== undefined) helper.textContent = `Từ ${slot.schema.minimum} đến ${slot.schema.maximum}`;
        else if (slot.required !== false) helper.textContent = 'Bắt buộc';
        if (helper.textContent) wrapper.appendChild(helper);
      }
      const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn-primary'; submit.textContent = 'Bổ sung và tiếp tục'; actions.appendChild(submit); form.appendChild(actions);
      const message = document.createElement('p'); message.className = 'wp-execution-error'; message.setAttribute('role', 'alert'); form.appendChild(message);
      form.onsubmit = async event => {
        event.preventDefault();if(submit.disabled||!form.reportValidity())return;
        let pending;
        try {
          const values=Object.fromEntries(inputs.map(({slot,read})=>[slot.key,read()]));
          message.textContent='';
          pending=window.ChatStream?.beginWorkflowSubmission(node,form,submit,execution);
          submit.disabled=true;submit.textContent='Đang xử lý…';
          const data=await api(`/api/automation-runs/${encodeURIComponent(execution.id)}/inputs`,'POST',{inputs:values,revision:execution.revision});
          pending?.received();mount(node,data.execution);
        }catch(failure){pending?.release();message.textContent=failure.message;}
        finally{if(!pending&&node.contains(form)){submit.disabled=false;submit.textContent='Bổ sung và tiếp tục';node.setAttribute('aria-busy','false');}}
      }; node.appendChild(form);
    }
    const defaults = Object.entries(execution.provenance || {}).filter(([, source]) => source.source === 'default');
    if (defaults.length) { const info = document.createElement('p'); info.textContent = 'Giá trị mặc định: ' + defaults.map(([key]) => `${execution.inputLabels?.[key] || key} = ${JSON.stringify(execution.inputs[key])}`).join(', '); node.appendChild(info); }
    if (execution.result !== null && execution.result !== undefined) node.appendChild(renderResult(execution.result, execution.presentation));
    for (const artifact of execution.artifacts || []) { const link = document.createElement('a'); link.href = artifact.downloadUrl; link.textContent = `Tải ${artifact.filename}`; link.className = 'btn-secondary-sm'; node.appendChild(link); }
    if (!['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(execution.status)) actions.appendChild(button('Hủy tác vụ', async () => { const data = await api(`/api/automation-runs/${encodeURIComponent(execution.id)}/cancel`, 'POST', { revision: execution.revision }); mount(node, data.execution); }));
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(execution.status) && execution.templateId && execution.conversationId && !execution.retryRunId && !execution.retrySuperseded) {
      const retry = button('Làm lại', async () => {
      retry.textContent = 'Đang mở form…';
      try {
      const data = await api('/api/automation-runs', 'POST', { templateId: execution.templateId, conversationId: execution.conversationId, inputs: {}, requestId: crypto.randomUUID(), parentRunId: execution.id });
      mount(node, { ...execution, retryRunId: data.execution.id, retryWaitingInput: data.execution.status === 'WAITING_INPUT' });
      // Retry cards share this reply container. Keep only the new form expanded.
      for (const previous of node.parentElement.querySelectorAll('.workflow-execution-panel')) {
        if (previous.dataset.collapsed !== 'true') previous.querySelector(':scope > .wp-execution-header > .wp-execution-fold')?.click();
      }
      const next = document.createElement('div'); node.after(next); mount(next, data.execution); next.scrollIntoView({ block: 'start', behavior: 'smooth' });
      next.querySelector('input, select, textarea')?.focus({ preventScroll: true });
      } finally { retry.textContent = 'Làm lại'; }
      });
      retry.disabled = Boolean(execution.retryWaitingInput);
      if (retry.disabled) retry.title = 'Hoàn thiện form làm lại để tiếp tục.';
      actions.appendChild(retry);
    }
    if (!actions.parentNode && actions.childElementCount) node.appendChild(actions);
  }
  window.renderWorkflowExecution = execution => {
    if (!execution) return ''; const key = crypto.randomUUID();
    setTimeout(() => { document.querySelectorAll(`[data-execution-key="${key}"]`).forEach(node => mount(node, execution)); }, 0);
    return `<div class="workflow-execution-panel" data-execution-key="${key}" data-automation-run="${h(execution.id || '')}">${h(statuses[execution.status])}</div>`;
  };
  window.initWorkflowsView = async () => { try { await refresh(); } catch (failure) { notify(failure.message, true); } };
  window.restoreWorkflowExecutions = async root => {
    const jobs = [];
    const panels = [...root.querySelectorAll('[data-automation-run]')];
    // Bind waiting forms before spending connections on historical result cards.
    panels.sort((a, b) => Number(Boolean(b.querySelector('form'))) - Number(Boolean(a.querySelector('form'))));
    for (const node of panels) {
      if (node.dataset.executionArchived) {
        const link = node.querySelector('button');
        if (link) link.onclick = () => focusCurrentPanel(node.dataset.automationRun);
        continue;
      }
      // Old saved replies may contain data-restoring="true" without a live
      // request or click handlers. Only the in-memory set can guard reentry.
      if (!node.dataset.automationRun || node.dataset.executionArchived || views.has(node) || restoringPanels.has(node)
        || node.getClientRects?.().length === 0) continue;
      restoringPanels.add(node);
      node.dataset.restoring = 'true';
      node.setAttribute('aria-busy', 'true');
      node.querySelectorAll('button, input, select, textarea').forEach(control => { control.disabled = true; });
      if (!node.querySelector('strong')) node.textContent = 'Đang tải tác vụ đã lưu…';
      jobs.push(async () => {
        const id = node.dataset.automationRun;
        let request = restoringRuns.get(id);
        if (!request) {
          request = api(`/api/automation-runs/${encodeURIComponent(id)}`).finally(() => restoringRuns.delete(id));
          restoringRuns.set(id, request);
        }
        try { const { execution } = await request; if (node.isConnected) mount(node, execution); }
        catch (_) { if (!node.querySelector('strong')) node.textContent = 'Không thể tải tác vụ đã lưu. Đang thử lại…'; }
        finally { restoringPanels.delete(node); delete node.dataset.restoring; }
      });
    }
    // Historical cards can number in the dozens. Leave pool capacity for
    // navigation, live workflow execution and writes while restoring them.
    await Promise.all(Array.from({ length: Math.min(2, jobs.length) }, async () => {
      while (jobs.length) await jobs.shift()();
    }));
  };
  // Rehydrate saved chat HTML and poll only mounted panels. Owner checks are server-side.
  let pollInFlight = false;
  setInterval(async () => {
    if (pollInFlight || document.hidden) return;
    pollInFlight = true;
    try {
    await window.restoreWorkflowExecutions(document);
    const cached = new Map();
    for (const [node, execution] of views) {
      if (!node.isConnected) { views.delete(node); continue; }
      if (node.getClientRects?.().length === 0) continue;
      if (!execution.id || (done(execution.status) && !execution.retryWaitingInput)) continue;
      try { let data = cached.get(execution.id); if (!data) { data = await api(`/api/automation-runs/${encodeURIComponent(execution.id)}`); cached.set(execution.id, data); } if (data.execution.revision !== execution.revision || data.execution.retryWaitingInput !== execution.retryWaitingInput) mount(node, data.execution); } catch (_) { /* Retry while mounted. */ }
    }
    } finally { pollInFlight = false; }
  }, 1500);
})();
