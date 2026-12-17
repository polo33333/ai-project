// Admin: the skill page — every assistant skill in one place (API /api/integrations/skills*).
// Shared skills live in one library and are given to the chat page, embed widgets and integration
// clients; each client keeps its own kh_skills too (saved through /api/integrations/clients/:id/skills).
(() => {
  const state = { shared: [], clients: [], embeds: [], limits: { instructions: 2000 }, editing: null, loaded: false, tab: '' };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const fold = value => String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();
  const split = value => String(value || '').split(/[,\n]/).map(item => item.trim()).filter(Boolean);
  const $ = id => document.getElementById(id);
  const toast = (message, type = 'success') => (window.showToast ? window.showToast(message, type) : alert(message));

  async function request(url, options = {}) {
    const response = await fetch(url, { cache: 'no-store', ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
    return data;
  }

  const clientName = id => state.clients.find(client => client.client_id === id)?.client_name || id;
  const embedName = id => state.embeds.find(embed => embed.id === id)?.name || id;

  // Every skill as one row: { kind: 'shared' | 'client', skill, client? }.
  function rows() {
    return [...state.shared.map(skill => ({ kind: 'shared', skill })),
      ...state.clients.flatMap(client => client.skills.map(skill => ({ kind: 'client', skill, client })))];
  }

  // The chat page also takes the "answer" skills of usable clients that need no page or host action.
  const reachesChatThroughClient = row => row.kind === 'client' && row.client.usable && row.skill.applies_to.includes('answer')
    && !row.skill.requires_actions?.length && (row.skill.when.always || row.skill.when.keywords?.length);

  function appliesAt(row, place) {
    if (!place) return true;
    const [kind, id] = place.split(':');
    if (row.kind === 'client') return kind === 'client' ? row.client.client_id === id : kind === 'chat' && reachesChatThroughClient(row);
    const targets = row.skill.targets || {};
    if (kind === 'chat') return targets.chat === true;
    const list = kind === 'embed' ? targets.embeds : targets.clients;
    return Boolean(list?.includes('*') || list?.includes(id));
  }

  // Where a skill is used, as small tags.
  function placeTags(row) {
    if (row.kind === 'client') {
      const chat = reachesChatThroughClient(row) ? '<span class="skill-tag dashed" title="Trang Trò chuyện dùng skill trả lời của các client đang bật khi câu hỏi hỏi nguồn dữ liệu mặc định.">Trang chat (qua client)</span>' : '';
      // The section already names the client; only the chat page is worth saying.
      return chat;
    }
    const targets = row.skill.targets || {};
    const tags = [];
    if (targets.chat) tags.push('<span class="skill-tag"><i class="fa-solid fa-comments"></i>Trang chat</span>');
    const group = (list, icon, all, name, exists) => {
      if (!list?.length) return;
      if (list.includes('*')) { tags.push(`<span class="skill-tag"><i class="fa-solid ${icon}"></i>${all}</span>`); return; }
      for (const id of list) tags.push(`<span class="skill-tag${exists(id) ? '' : ' warn'}"${exists(id) ? '' : ' title="Không còn tồn tại"'}><i class="fa-solid ${icon}"></i>${esc(name(id))}</span>`);
    };
    group(targets.embeds, 'fa-window-maximize', 'Mọi widget', embedName, id => state.embeds.some(embed => embed.id === id));
    group(targets.clients, 'fa-plug', 'Mọi client', clientName, id => state.clients.some(client => client.client_id === id));
    return tags.join('') || '<span class="skill-tag warn">Chưa gán cho đâu</span>';
  }

  // When a skill is loaded; long lists are cut to a few items with the rest in a tooltip.
  function trigger(skill) {
    const few = (list, max = 4) => {
      const shown = list.slice(0, max).map(item => `<code>${esc(item)}</code>`).join('');
      return list.length > max ? `${shown}<span class="skill-more" title="${esc(list.slice(max).join(', '))}">+${list.length - max}</span>` : shown;
    };
    const parts = [];
    if (skill.when.always) parts.push('<span class="skill-when"><i class="fa-solid fa-infinity"></i>Luôn dùng</span>');
    if (skill.when.keywords?.length) parts.push(`<span class="skill-when"><i class="fa-solid fa-key"></i>${few(skill.when.keywords)}</span>`);
    if (skill.when.paths?.length) parts.push(`<span class="skill-when"><i class="fa-solid fa-link"></i>${few(skill.when.paths)}</span>`);
    if (skill.requires_actions?.length) parts.push(`<span class="skill-when" title="Chỉ khi người dùng có một trong các thao tác: ${esc(skill.requires_actions.join(', '))}"><i class="fa-solid fa-hand-pointer"></i>${skill.requires_actions.length} thao tác</span>`);
    return parts.join('');
  }

  const keyOf = row => row.kind === 'shared' ? `shared:${row.skill.id}` : `client:${row.client.client_id}:${row.skill.id}`;

  function card(row) {
    const { skill } = row, key = esc(keyOf(row));
    const uses = skill.applies_to.map(target => target === 'answer' ? 'Câu trả lời' : 'Chọn nút').join(' · ');
    return `<article class="skill-card${skill.enabled ? '' : ' is-off'}" data-key="${key}">
      <header class="skill-card-head">
        <label class="skill-switch" title="${skill.enabled ? 'Đang bật — bấm để tắt' : 'Đang tắt — bấm để bật'}"><input type="checkbox" ${skill.enabled ? 'checked' : ''} onchange="toggleSkillCenter('${key}', this.checked)" aria-label="Bật skill ${esc(skill.name)}"><span></span></label>
        <div class="skill-card-title"><strong>${esc(skill.name)}</strong><span><code>${esc(skill.id)}</code> ${uses}</span></div>
        <div class="skill-card-actions">
          <button class="skill-icon-btn" type="button" onclick="openSkillEditor('${key}')" title="Sửa" aria-label="Sửa skill ${esc(skill.name)}"><i class="fa-solid fa-pen"></i></button>
          ${row.kind === 'client' ? `<button class="skill-icon-btn" type="button" onclick="shareSkillCenter('${key}')" title="Đưa vào thư viện dùng chung" aria-label="Đưa ${esc(skill.name)} vào thư viện dùng chung"><i class="fa-solid fa-share-nodes"></i></button>` : ''}
          <button class="skill-icon-btn danger" type="button" onclick="deleteSkillCenter('${key}')" title="Xóa" aria-label="Xóa skill ${esc(skill.name)}"><i class="fa-solid fa-trash-can"></i></button>
        </div>
      </header>
      <div class="skill-card-when">${trigger(skill)}</div>
      <p class="skill-card-text" title="Bấm để xem đủ" onclick="this.classList.toggle('open')">${esc(skill.instructions)}</p>
      ${(tags => tags ? `<footer class="skill-card-places">${tags}</footer>` : '')(placeTags(row))}
    </article>`;
  }

  function fillSelect(select, options) {
    const current = select.value;
    select.innerHTML = options;
    if ([...select.options].some(option => option.value === current)) select.value = current;
  }

  // Sections of the list: the shared library, then one per client.
  function sections() {
    return [{ key: 'shared', title: 'Dùng chung', icon: 'fa-share-nodes', rows: state.shared.map(skill => ({ kind: 'shared', skill })) },
      ...state.clients.map(client => ({ key: `client:${client.client_id}`, title: client.client_name, icon: 'fa-plug', client,
        rows: client.skills.map(skill => ({ kind: 'client', skill, client })) }))];
  }

  function renderFilters() {
    const clients = state.clients.map(client => `<option value="client:${esc(client.client_id)}">${esc(client.client_name)}</option>`).join('');
    const embeds = state.embeds.map(embed => `<option value="embed:${esc(embed.id)}">${esc(embed.name)}</option>`).join('');
    fillSelect($('skill-center-place'), `<option value="">Dùng ở: mọi nơi</option><option value="chat">Trang chat</option>${embeds ? `<optgroup label="Widget nhúng">${embeds}</optgroup>` : ''}${clients ? `<optgroup label="Client tích hợp">${clients}</optgroup>` : ''}`);
    const all = rows(), on = all.filter(row => row.skill.enabled).length;
    fillSelect($('skill-center-state'), `<option value="">Mọi trạng thái</option><option value="on">Đang bật (${on})</option><option value="off">Đang tắt (${all.length - on})</option>`);
    fillSelect($('skill-trial-target'), `<option value="chat">Trang Trò chuyện</option>${embeds ? `<optgroup label="Widget nhúng">${embeds}</optgroup>` : ''}${clients ? `<optgroup label="Client tích hợp">${clients}</optgroup>` : ''}`);
    syncSkillTrialPath();
  }

  function renderTabs() {
    const tab = (key, label, count) => `<button type="button" role="tab" class="skill-tab${state.tab === key ? ' active' : ''}" aria-selected="${state.tab === key}" onclick="selectSkillCenterTab('${esc(key)}')">${label}<span>${count}</span></button>`;
    $('skill-center-tabs').innerHTML = tab('', 'Tất cả', rows().length)
      + sections().map(section => tab(section.key, `<i class="fa-solid ${section.icon}"></i>${esc(section.title)}`, section.rows.length)).join('');
  }

  window.selectSkillCenterTab = function selectSkillCenterTab(key) { state.tab = key; window.renderSkillCenter(); };

  window.renderSkillCenter = function renderSkillCenter() {
    const list = $('skill-center-list');
    if (!list) return;
    if (!sections().some(section => section.key === state.tab)) state.tab = '';
    renderTabs();
    const query = fold($('skill-center-search').value.trim());
    const place = $('skill-center-place').value, status = $('skill-center-state').value;
    const keep = row => appliesAt(row, place) && (!status || (status === 'on') === row.skill.enabled)
      && (!query || fold([row.skill.id, row.skill.name, row.skill.instructions, ...(row.skill.when.keywords || [])].join(' ')).includes(query));
    const filtering = Boolean(query || place || status);
    const html = sections().filter(section => !state.tab || section.key === state.tab).map(section => {
      const shown = section.rows.filter(keep);
      if (filtering && !shown.length) return '';
      const client = section.client;
      const status = client ? `<span class="skill-pill ${client.usable ? 'ok' : 'off'}">${client.usable ? 'Đang hoạt động' : client.is_active ? 'Chỉ chạy khi phát triển' : 'Đang tắt'}</span><code>${esc(client.client_id)}</code>` : '<span class="skill-section-hint">Gán cho trang chat, widget, client</span>';
      const add = client ? `<button class="btn-secondary-sm" type="button" onclick="openSkillEditor('new-client:${esc(client.client_id)}')"><i class="fa-solid fa-plus"></i> Skill riêng</button>`
        : '<button class="btn-secondary-sm" type="button" onclick="openSkillEditor()"><i class="fa-solid fa-plus"></i> Skill dùng chung</button>';
      const body = shown.length ? `<div class="skill-grid">${shown.map(card).join('')}</div>`
        : `<div class="skill-empty">${client ? 'Client này chưa có skill riêng.' : 'Chưa có skill dùng chung. Viết một lần rồi gán cho trang chat, widget nhúng và các client — hoặc bấm <i class="fa-solid fa-share-nodes"></i> trên skill của client để đưa vào đây.'}</div>`;
      return `<section class="skill-section"><div class="skill-section-head"><h4><i class="fa-solid ${section.icon}"></i>${esc(section.title)}<span>${shown.length}</span></h4>${status}<div class="skill-section-tools">${add}</div></div>${body}</section>`;
    }).join('');
    list.innerHTML = html || '<div class="skill-empty"><i class="fa-solid fa-filter"></i> Không có skill nào khớp bộ lọc.</div>';
  };

  window.fetchSkillCenter = async function fetchSkillCenter() {
    const list = $('skill-center-list');
    if (!list) return;
    if (!state.loaded) list.innerHTML = '<div class="skill-empty"><i class="fa-solid fa-circle-notch fa-spin"></i> Đang tải…</div>';
    try {
      const data = await request('/api/integrations/skills');
      Object.assign(state, { shared: data.shared || [], clients: data.clients || [], embeds: data.embeds || [], limits: data.limits || state.limits, loaded: true });
      renderFilters();
      window.renderSkillCenter();
    } catch (error) {
      list.innerHTML = `<div class="skill-empty error"><i class="fa-solid fa-circle-exclamation"></i> ${esc(error.message)}</div>`;
    }
  };

  function find(key) { return rows().find(row => keyOf(row) === key) || null; }

  // A client's skills are saved as its whole list.
  async function saveClientList(client, list) {
    await request(`/api/integrations/clients/${encodeURIComponent(client.client_id)}/skills`, { method: 'PUT', body: JSON.stringify({ kh_skills: list }) });
  }

  window.toggleSkillCenter = async function toggleSkillCenter(key, enabled) {
    const row = find(key);
    if (!row) return;
    try {
      if (row.kind === 'shared') await request(`/api/integrations/skills/shared/${encodeURIComponent(row.skill.id)}`, { method: 'PUT', body: JSON.stringify({ ...row.skill, enabled }) });
      else await saveClientList(row.client, row.client.skills.map(skill => skill.id === row.skill.id ? { ...skill, enabled } : skill));
      toast(`Đã ${enabled ? 'bật' : 'tắt'} skill "${row.skill.name}".`);
    } catch (error) { toast(error.message, 'error'); }
    await window.fetchSkillCenter();
  };

  window.deleteSkillCenter = async function deleteSkillCenter(key) {
    const row = find(key);
    if (!row) return;
    const where = row.kind === 'shared' ? 'khỏi thư viện dùng chung (mọi nơi đang dùng sẽ mất skill này)' : `khỏi client "${row.client.client_name}"`;
    if (!confirm(`Xóa skill "${row.skill.name}" ${where}? Không hoàn tác được.`)) return;
    try {
      if (row.kind === 'shared') await request(`/api/integrations/skills/shared/${encodeURIComponent(row.skill.id)}`, { method: 'DELETE' });
      else await saveClientList(row.client, row.client.skills.filter(skill => skill.id !== row.skill.id));
      toast('Đã xóa skill.');
    } catch (error) { toast(error.message, 'error'); }
    await window.fetchSkillCenter();
  };

  window.shareSkillCenter = async function shareSkillCenter(key) {
    const row = find(key);
    if (!row || row.kind !== 'client') return;
    if (!confirm(`Chuyển skill "${row.skill.name}" vào thư viện dùng chung? Skill vẫn chỉ gán cho "${row.client.client_name}"; sau đó có thể gán thêm cho trang chat, widget hay client khác.`)) return;
    try {
      await request('/api/integrations/skills/share', { method: 'POST', body: JSON.stringify({ clientId: row.client.client_id, skillId: row.skill.id }) });
      toast('Đã chuyển vào thư viện dùng chung.');
    } catch (error) { toast(error.message, 'error'); }
    await window.fetchSkillCenter();
  };

  // ── Editor ────────────────────────────────────────────────────────────────
  const radio = name => document.querySelector(`input[name="${name}"]:checked`)?.value || 'none';
  const setRadio = (name, value) => { const input = document.querySelector(`input[name="${name}"][value="${value}"]`); if (input) input.checked = true; };
  const mode = list => !list?.length ? 'none' : list.includes('*') ? 'all' : 'some';

  function options(containerId, items, chosen) {
    const box = $(containerId);
    box.innerHTML = items.length ? items.map(item => `<label class="integration-skill-check"><input type="checkbox" value="${esc(item.id)}" ${chosen.includes(item.id) ? 'checked' : ''}> ${esc(item.name)}${item.off ? ' <small>(đang tắt)</small>' : ''}</label>`).join('')
      : '<span class="skill-center-note">Chưa có mục nào.</span>';
  }

  window.syncSkillTargets = function syncSkillTargets() {
    $('skill-edit-embeds').hidden = radio('skill-embed-mode') !== 'some';
    $('skill-edit-clients').hidden = radio('skill-client-mode') !== 'some';
  };
  window.syncSkillEditorWhen = function syncSkillEditorWhen() {
    const always = $('skill-edit-always').checked;
    $('skill-edit-keywords').disabled = always; $('skill-edit-paths').disabled = always;
  };
  window.updateSkillCounter = function updateSkillCounter() {
    $('skill-edit-counter').textContent = `${$('skill-edit-instructions').value.length}/${state.limits.instructions || 2000}`;
  };

  window.openSkillEditor = function openSkillEditor(key = null) {
    // key: a row to edit, "new-client:<id>" for a new skill of that client, nothing for a new shared skill.
    const newClient = key?.startsWith('new-client:') ? state.clients.find(client => client.client_id === key.slice(11)) : null;
    const row = key && !newClient ? find(key) : null;
    const owner = row?.client || newClient;
    const skill = row?.skill || { id: '', name: '', enabled: true, applies_to: ['answer'], when: { keywords: [] }, instructions: '', targets: { chat: true, clients: [], embeds: [] } };
    state.editing = row ? { kind: row.kind, id: row.skill.id, clientId: owner?.client_id } : newClient ? { kind: 'client', id: null, clientId: newClient.client_id } : { kind: 'shared', id: null };
    const shared = state.editing.kind === 'shared';
    $('skill-editor-title').textContent = row ? `Sửa skill — ${skill.name}` : shared ? 'Thêm skill dùng chung' : `Thêm skill riêng — ${owner.client_name}`;
    $('skill-editor-owner').textContent = shared ? 'Skill dùng chung: viết một lần, gán cho nhiều nơi bên dưới.' : `Skill riêng của client "${owner.client_name}". Muốn dùng ở nơi khác: lưu rồi bấm nút "Đưa vào thư viện dùng chung".`;
    $('skill-edit-id').value = skill.id; $('skill-edit-id').readOnly = Boolean(row && shared);
    $('skill-edit-name').value = skill.name;
    $('skill-edit-enabled').checked = skill.enabled !== false;
    $('skill-edit-answer').checked = skill.applies_to.includes('answer');
    $('skill-edit-actions').checked = skill.applies_to.includes('actions');
    $('skill-edit-always').checked = Boolean(skill.when.always);
    $('skill-edit-keywords').value = (skill.when.keywords || []).join(', ');
    $('skill-edit-paths').value = (skill.when.paths || []).join(', ');
    $('skill-edit-requires').value = (skill.requires_actions || []).join(', ');
    $('skill-edit-instructions').value = skill.instructions;
    const actions = shared ? state.clients.flatMap(client => client.actions) : owner.actions;
    $('skill-edit-action-list').innerHTML = [...new Map(actions.map(action => [action.id, action])).values()]
      .map(action => `<option value="${esc(action.id)}">${esc(action.title || '')}</option>`).join('');
    $('skill-edit-targets').hidden = !shared;
    if (shared) {
      const targets = skill.targets || {};
      $('skill-edit-chat').checked = targets.chat === true;
      setRadio('skill-embed-mode', mode(targets.embeds)); setRadio('skill-client-mode', mode(targets.clients));
      options('skill-edit-embeds', state.embeds.map(embed => ({ id: embed.id, name: embed.name, off: !embed.isActive })), targets.embeds || []);
      options('skill-edit-clients', state.clients.map(client => ({ id: client.client_id, name: client.client_name, off: !client.usable })), targets.clients || []);
      window.syncSkillTargets();
    }
    window.syncSkillEditorWhen(); window.updateSkillCounter();
    window.openModal('skill-editor-modal');
    setTimeout(() => (row ? $('skill-edit-name') : $('skill-edit-id')).focus(), 50);
  };

  function editorSkill() {
    const appliesTo = [$('skill-edit-answer').checked && 'answer', $('skill-edit-actions').checked && 'actions'].filter(Boolean);
    if (!appliesTo.length) throw new Error('Chọn ít nhất "Câu trả lời" hoặc "Chọn nút thao tác".');
    const always = $('skill-edit-always').checked;
    const keywords = always ? [] : split($('skill-edit-keywords').value), paths = always ? [] : split($('skill-edit-paths').value);
    if (!always && !keywords.length && !paths.length) throw new Error('Chọn "Luôn dùng", hoặc nhập từ khóa hay đường dẫn trang.');
    if (paths.some(path => !path.startsWith('/'))) throw new Error('Đường dẫn trang phải bắt đầu bằng "/".');
    const requires = split($('skill-edit-requires').value);
    return { id: $('skill-edit-id').value.trim(), name: $('skill-edit-name').value.trim(), applies_to: appliesTo,
      when: { ...(always ? { always: true } : {}), ...(paths.length ? { paths } : {}), ...(keywords.length ? { keywords } : {}) },
      ...(requires.length ? { requires_actions: requires } : {}), instructions: $('skill-edit-instructions').value.trim(), enabled: $('skill-edit-enabled').checked };
  }

  function editorTargets() {
    const picked = id => [...$(id).querySelectorAll('input:checked')].map(input => input.value);
    const list = (name, id) => ({ none: [], all: ['*'], some: picked(id) })[radio(name)];
    return { chat: $('skill-edit-chat').checked, embeds: list('skill-embed-mode', 'skill-edit-embeds'), clients: list('skill-client-mode', 'skill-edit-clients') };
  }

  window.saveSkillEditor = async function saveSkillEditor(event) {
    event.preventDefault();
    const editing = state.editing;
    const button = event.submitter || event.target.querySelector('[type="submit"]');
    button.disabled = true;
    try {
      const skill = editorSkill();
      if (editing.kind === 'shared') {
        const body = JSON.stringify({ ...skill, targets: editorTargets() });
        if (editing.id) await request(`/api/integrations/skills/shared/${encodeURIComponent(editing.id)}`, { method: 'PUT', body });
        else await request('/api/integrations/skills/shared', { method: 'POST', body });
      } else {
        const client = state.clients.find(item => item.client_id === editing.clientId);
        if (client.skills.some(item => item.id === skill.id && item.id !== editing.id)) throw new Error(`Client đã có skill mã "${skill.id}".`);
        await saveClientList(client, editing.id ? client.skills.map(item => item.id === editing.id ? skill : item) : [...client.skills, skill]);
      }
      window.closeModal('skill-editor-modal');
      toast('Đã lưu skill.');
      await window.fetchSkillCenter();
    } catch (error) { toast(error.message, 'error'); } finally { button.disabled = false; }
  };

  // ── Trial ─────────────────────────────────────────────────────────────────
  window.syncSkillTrialPath = function syncSkillTrialPath() {
    $('skill-trial-path-row').hidden = !$('skill-trial-target').value.startsWith('client:');
  };

  function sourceLabel(source) {
    return source.kind === 'shared' ? '<span class="skill-source shared">Dùng chung</span>' : `<span class="skill-source client">${esc(clientName(source.id))}</span>`;
  }

  window.runSkillTrial = async function runSkillTrial(event) {
    event.preventDefault();
    const result = $('skill-trial-result');
    const [target, ...rest] = $('skill-trial-target').value.split(':');
    result.innerHTML = '<p class="skill-center-note"><i class="fa-solid fa-circle-notch fa-spin"></i> Đang thử…</p>';
    try {
      const data = await request('/api/integrations/skills/test', { method: 'POST', body: JSON.stringify({ target, id: rest.join(':'), question: $('skill-trial-question').value, path: $('skill-trial-path').value.trim() }) });
      const group = (title, list, prompt) => list.length ? `<h4>${title} <small>${list.length}</small></h4><ul>${list.map(skill => `<li><strong>${esc(skill.name)}</strong> <code>${esc(skill.id)}</code> ${sourceLabel(skill.source)}</li>`).join('')}</ul>
        <details><summary>Nội dung đưa vào lời nhắc</summary><pre>${esc(prompt)}</pre></details>` : '';
      const body = group('Câu trả lời', data.answer, data.prompt.answer) + group('Chọn nút thao tác', data.actions, data.prompt.actions);
      result.innerHTML = body || `<p class="skill-center-note"><i class="fa-solid fa-circle-info"></i> Không skill nào khớp câu hỏi này. Tối đa ${state.limits.selected || 5} skill được nạp cho mỗi câu.</p>`;
    } catch (error) {
      result.innerHTML = `<p class="skill-center-note error"><i class="fa-solid fa-circle-exclamation"></i> ${esc(error.message)}</p>`;
    }
  };
})();
