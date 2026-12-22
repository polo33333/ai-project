// "Đánh giá chất lượng AI" > "Kế hoạch mẫu": an admin turns real questions into example plans.
(function () {
  const { esc, tag, item: listItem, empty, back, answer, open } = window.reviewPane;
  const el = id => document.getElementById(id);
  const day = value => value ? new Date(value).toLocaleDateString('vi-VN') : '';
  const toast = (message, type = 'success', title = '') => { if (typeof showToast === 'function') showToast(message, type, title); };
  const state = { data: null, list: 'suggestions', tab: 'reviews', loadedFor: null, busy: false, selected: null, edits: new Map(), results: new Map() };
  const isAdmin = () => window.currentAccountRole === 'admin';
  const confirmUi = (message, options) => window.showUiConfirm ? window.showUiConfirm(message, options) : Promise.resolve(window.confirm(message));

  async function call(path, body) {
    const response = await fetch('/api/governance/examples' + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data.message || 'HTTP ' + response.status), { code: data.code, words: data.words });
    return data;
  }

  window.initFeedbackTabs = function () {
    if (!el('feedback-tabs')) return;
    el('feedback-tabs').hidden = !isAdmin();
    if (!isAdmin()) return window.openFeedbackTab('reviews');
    if (state.tab === 'examples') return window.loadExampleReview();
  };
  window.openFeedbackTab = function (name) {
    if (name === 'examples' && !isAdmin()) return;
    state.tab = name;
    for (const tab of ['reviews', 'examples']) {
      const active = tab === name;
      el('feedback-tab-' + tab).setAttribute('aria-selected', String(active));
      el('feedback-tab-' + tab).tabIndex = active ? 0 : -1;
      el('feedback-panel-' + tab).hidden = !active;
    }
    if (name === 'examples' && !state.data) return window.loadExampleReview();
  };
  window.reloadFeedbackTab = () => state.tab === 'examples' ? window.loadExampleReview() : window.fetchChatFeedback();
  document.addEventListener('keydown', event => {
    if (!event.target?.closest?.('#feedback-tabs') || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const next = state.tab === 'reviews' ? 'examples' : 'reviews';
    window.openFeedbackTab(next); el('feedback-tab-' + next).focus();
  });

  let request = 0;
  window.loadExampleReview = async function (sourceId) {
    if (!el('examples-list')) return;
    const mine = ++request;
    if (sourceId && sourceId !== state.data?.sourceId) { state.edits.clear(); state.results.clear(); state.selected = null; open(el('examples-body'), false); }
    if (!state.data) el('examples-list').innerHTML = window.tabSkeletonMarkup ? window.tabSkeletonMarkup() : '';
    try {
      const wanted = sourceId || state.data?.sourceId || '';
      const data = await call(wanted ? '?sourceId=' + encodeURIComponent(wanted) : '');
      if (mine !== request) return; // another source was chosen meanwhile
      state.data = data;
      window.renderExampleReview();
    } catch (error) {
      if (mine !== request) return;
      if (!state.data) el('examples-list').innerHTML = empty('Không tải được kế hoạch mẫu', error.message);
      toast(error.message, 'error', 'Không tải được kế hoạch mẫu');
    }
  };
  window.showExampleList = function (name) {
    state.list = name; state.selected = null;
    open(el('examples-body'), false);
    if (window.paginationState?.example_review) window.paginationState.example_review.currentPage = 1;
    window.renderExampleReview();
  };

  // "Nhóm theo: Nhà mạng" -> a label and its value; the first line says what is asked.
  const planMarkup = plan => '<dl class="rv-plan">' + (plan.length ? plan : ['Không đọc được với danh mục hiện tại']).map((line, index) => {
    const at = index ? line.indexOf(': ') : -1;
    const [label, value] = at > 0 ? [line.slice(0, at), line.slice(at + 2)] : [index ? 'Thứ tự' : 'Việc cần làm', line];
    return '<dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd>';
  }).join('') + '</dl>';
  const callout = (text, kind = '') => '<p class="rv-callout ' + kind + '">' + esc(text) + '</p>';
  const button = (action, label, className = 'btn-secondary-sm') => '<button type="button" class="' + className + '" data-example-action="' + action + '">' + label + '</button>';
  function resultBox(id) {
    const result = state.results.get(id);
    return '<div id="examples-result" role="status">' + (result ? result.html : '') + '</div>';
  }
  function suggestionMarkup(item) {
    const question = state.edits.get(item.id) ?? item.question;
    return back + '<div class="rv-scroll">'
      + (item.eligible ? '<label class="rv-field"><span>Câu hỏi sẽ lưu (sửa được)</span><input data-example-question maxlength="300" value="' + esc(question) + '"></label>' : '<h3>' + esc(item.question) + '</h3>')
      + '<div class="rv-meta">' + tag('gray', 'Hỏi ' + item.asked + ' lần') + (item.repaired ? tag('yellow', 'Phải sửa kế hoạch ' + item.repaired + ' lần') : '')
      + (item.liked ? tag('green', item.liked + ' lượt đánh giá tốt') : '') + (item.disliked ? tag('red', item.disliked + ' lượt bị chê') : '') + (!item.liked && !item.disliked ? tag('gray', 'Chưa ai đánh giá') : '')
      + '<span>Gần nhất ' + esc(day(item.lastAt)) + '</span></div>'
      + (item.reason ? callout('Chưa duyệt được: ' + item.reason) : '')
      + (item.otherPlans ? callout('Câu này còn ' + item.otherPlans + ' kế hoạch khác trong danh sách. Chỉ duyệt khi chắc kế hoạch này đúng.') : '')
      + (item.eligible && item.unknownWords.length ? callout('Các từ này có phải tên riêng hoặc gõ sai không: ' + item.unknownWords.join(', ')) : '')
      + '<h4>AI sẽ làm gì</h4>' + planMarkup(item.plan) + resultBox(item.id)
      + '<h4>Câu trả lời gần đây</h4>' + answer(item.reply && item.reply.length >= 600 ? item.reply + '…' : item.reply)
      + '<details class="rv-more"><summary>Câu người dùng đã hỏi</summary><ul>' + item.variants.map(text => '<li>' + esc(text) + '</li>').join('') + '</ul></details></div>'
      + '<div class="rv-actions"><div class="rv-buttons">' + (item.eligible ? button('approve', '<i class="fa-solid fa-check" aria-hidden="true"></i> Duyệt', 'btn-primary') + button('test', 'Chạy thử') : '') + button('reject', 'Bỏ gợi ý', 'btn-secondary-sm rv-push') + '</div></div>';
  }
  function exampleMarkup(item) {
    const usage = item.usage, figure = (value, label) => '<div><dt>' + label + '</dt><dd>' + value + '</dd></div>';
    return back + '<div class="rv-scroll"><h3>' + esc(item.question) + '</h3><div class="rv-meta">' + (item.disabled ? tag('gray', 'Đang tắt') : item.works ? tag('green', 'Đang dùng') : tag('red', 'Không còn khớp danh mục'))
      + '<span>' + esc(['Duyệt ' + day(item.approvedAt), item.approvedBy && 'bởi ' + item.approvedBy].filter(Boolean).join(' ')) + (usage.lastAt ? ' · Dùng gần nhất ' + esc(day(usage.lastAt)) : '') + '</span></div>'
      + '<h4>AI sẽ làm gì</h4>' + planMarkup(item.plan) + resultBox(item.id)
      + '<h4>Trong ' + state.data.days + ' ngày qua</h4><dl class="rv-usage">' + figure(usage.used, 'lần dùng') + figure(usage.repaired, 'lần vẫn phải sửa') + figure(usage.failed, 'lần không trả lời được') + figure(usage.disliked, 'lượt bị chê') + '</dl></div>'
      + '<div class="rv-actions"><div class="rv-buttons">' + button('test', 'Chạy thử') + (item.disabled ? button('enable', 'Bật') : button('disable', 'Tắt')) + button('delete', 'Xóa', 'btn-secondary-sm rv-push rv-danger') + '</div></div>';
  }
  const suggestionItem = item => ({ tone: !item.eligible ? 'red' : item.repaired || item.unknownWords.length || item.otherPlans ? 'yellow' : 'green',
    meta: esc([!item.eligible ? 'Chưa duyệt được' : '', 'Hỏi ' + item.asked + ' lần', item.repaired ? 'phải sửa ' + item.repaired + ' lần' : ''].filter(Boolean).join(' · ')) });
  const exampleItem = item => ({ tone: item.disabled ? 'gray' : item.works ? 'green' : 'red',
    meta: esc([item.disabled ? 'Đang tắt' : item.works ? '' : 'Không còn khớp danh mục', item.usage.used ? 'Dùng ' + item.usage.used + ' lần' : 'Chưa dùng'].filter(Boolean).join(' · ')) });
  window.renderExampleReview = function renderExampleReview() {
    const data = state.data, list = el('examples-list');
    if (!data || !list) return;
    window.paginationState ||= {};
    window.paginationState.example_review ||= { currentPage: 1, itemsPerPage: 10 };
    el('examples-source').innerHTML = data.sources.map(item => '<option value="' + esc(item.id) + '"' + (item.id === data.sourceId ? ' selected' : '') + '>' + esc(item.name) + (item.isDefault ? ' (mặc định)' : '') + '</option>').join('');
    el('examples-count-suggestions').textContent = data.total;
    el('examples-count-active').textContent = data.examples.length;
    for (const name of ['suggestions', 'active']) {
      const active = state.list === name;
      el('examples-show-' + name).setAttribute('aria-pressed', String(active));
    }
    el('examples-note').textContent = state.list === 'suggestions' ? 'AI xem các mẫu đã duyệt khi gặp câu hỏi tương tự. Gợi ý lấy từ câu hỏi trong ' + data.days + ' ngày gần nhất' + (data.total > data.suggestions.length ? '; đang hiện ' + data.suggestions.length + ' câu cần xem trước.' : '.')
      : 'AI chỉ xem các mẫu đang bật. Mỗi nguồn giữ tối đa ' + data.limit + ' mẫu.';
    const items = state.list === 'suggestions' ? data.suggestions : data.examples;
    const page = window.getAdminListPage ? window.getAdminListPage(items, 'example_review').items : items;
    const selected = page.find(item => item.id === state.selected) || page[0] || null, describe = state.list === 'suggestions' ? suggestionItem : exampleItem;
    state.selected = selected?.id ?? null;
    list.innerHTML = page.length ? page.map(item => listItem({ id: item.id, title: state.edits.get(item.id) ?? item.question, selected: item === selected, ...describe(item) })).join('')
      : state.list === 'suggestions' ? empty('Chưa có gợi ý', 'Gợi ý xuất hiện khi người dùng hỏi dữ liệu từ nguồn này.') : empty('Nguồn này chưa có mẫu', 'Duyệt một câu ở mục Gợi ý hoặc nhập từ file.');
    el('examples-detail').innerHTML = selected ? (state.list === 'suggestions' ? suggestionMarkup : exampleMarkup)(selected) : '';
    if (!selected) open(el('examples-body'), false);
    window.renderPaginationControls?.('examples-pagination', 'example_review', items.length, window.renderExampleReview);
  };

  function showResult(id, html) {
    state.results.set(id, { html });
    if (state.selected !== id) return;
    el('examples-result').innerHTML = html;
    el('examples-result').scrollIntoView({ block: 'nearest' });
  }
  const cell = value => value === null || value === '' ? '—' : typeof value === 'object' ? JSON.stringify(value) : typeof formatChatDisplayValue === 'function' ? formatChatDisplayValue(value) : String(value);
  function tableMarkup(part) {
    if (!part.rows.length) return '';
    const names = Object.keys(part.rows[0]).slice(0, 8);
    return '<div class="rv-table"><table><thead><tr>' + names.map(name => '<th>' + esc(name) + '</th>').join('') + '</tr></thead><tbody>'
      + part.rows.map(row => '<tr>' + names.map(name => '<td>' + esc(cell(row[name]).slice(0, 80)) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
  }
  const testMarkup = (result, masked) => callout('Chạy được, ' + result.parts.map(part => part.rowCount + ' dòng' + (result.parts.length > 1 ? ' từ ' + part.table : '')).join(', ') + '.' + (masked ? ' Tên riêng đã thay bằng X nên kết quả có thể bằng 0 hoặc trống.' : ''), 'is-ok')
    + result.parts.map(tableMarkup).join('') + '<details class="rv-more"><summary>Xem SQL</summary>' + result.parts.map(part => '<pre>' + esc(part.sql) + '</pre>').join('') + '</details>';

  async function act(action) {
    const node = el('examples-detail'), id = state.selected, data = state.data, own = state.list === 'active';
    const item = (own ? data.examples : data.suggestions).find(entry => entry.id === id);
    if (!item || state.busy) return;
    const base = { sourceId: data.sourceId, expectedRevision: data.revision };
    const question = node.querySelector('[data-example-question]')?.value.trim() || item.question;
    if (action === 'delete' && !await confirmUi('Xóa mẫu “' + item.question + '”? Không khôi phục được; nếu chỉ muốn ngừng dùng, hãy chọn Tắt.', { title: 'Xóa mẫu', confirmText: 'Xóa mẫu' })) return;
    state.busy = true;
    const order = [...document.querySelectorAll('#examples-list [data-review-item]')].map(entry => entry.dataset.reviewItem), next = order[order.indexOf(id) + 1] || order[order.indexOf(id) - 1] || null;
    const buttons = [...node.querySelectorAll('[data-example-action]')];
    buttons.forEach(entry => { entry.disabled = true; });
    try {
      if (action === 'test') return showResult(id, testMarkup(await call('/test', { ...base, ...(own ? { exampleId: id } : { id, question }) }), /(^|\s)[XYZ](?=\s|$)/.test(question)));
      if (action === 'approve') {
        try { await call('/approve', { ...base, id, question }); }
        catch (error) {
          if (error.code !== 'EXAMPLE_UNKNOWN_WORDS') throw error;
          if (!await confirmUi('Các từ này không có trong danh mục: ' + error.words.join(', ') + '. Nếu là tên riêng, hãy sửa thành X trước. Vẫn duyệt?', { title: 'Kiểm tra tên riêng', confirmText: 'Không phải tên riêng, duyệt' })) return;
          await call('/approve', { ...base, id, question, confirmWords: true });
        }
        toast('Đã duyệt mẫu.');
      } else if (action === 'reject') { await call('/reject', { ...base, id }); toast('Đã bỏ gợi ý.'); }
      else { await call('/update', { ...base, exampleId: id, action }); toast({ enable: 'Đã bật mẫu.', disable: 'Đã tắt mẫu.', delete: 'Đã xóa mẫu.' }[action]); }
      state.edits.delete(id); state.results.delete(id);
      if (['approve', 'reject', 'delete'].includes(action)) state.selected = next; // the list is worked through in order
      await window.loadExampleReview();
    } catch (error) {
      const stale = ['EXAMPLE_REVISION_CONFLICT', 'EXAMPLE_SUGGESTION_GONE', 'EXAMPLE_NOT_FOUND'].includes(error.code) || error.message === 'DATA_CONFLICT';
      showResult(id, callout(stale ? 'Danh sách vừa được người khác sửa nên đã tải lại. Hãy xem lại rồi bấm lại.' : error.message, 'is-error'));
      if (stale) await window.loadExampleReview();
    } finally {
      state.busy = false;
      buttons.forEach(entry => { entry.disabled = false; });
    }
  }
  document.addEventListener('click', event => {
    const target = event.target?.closest?.('#feedback-panel-examples :is([data-example-action],[data-review-item])');
    if (!target) return;
    if (target.dataset.exampleAction) return act(target.dataset.exampleAction);
    state.selected = target.dataset.reviewItem;
    window.renderExampleReview();
    open(el('examples-body'), true);
    document.querySelector('#examples-list [aria-current]')?.focus();
  });
  document.addEventListener('input', event => {
    if (event.target?.matches?.('#examples-detail [data-example-question]')) state.edits.set(state.selected, event.target.value);
  });

  window.exportExamplePlans = async function () {
    if (!state.data) return;
    try {
      const data = await call('/export?sourceId=' + encodeURIComponent(state.data.sourceId));
      if (!data.examples.length) return toast('Nguồn này chưa có mẫu đang bật.', 'info');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      link.download = 'ke-hoach-mau-' + (data.source || 'nguon').replace(/[^\w-]+/g, '-') + '-' + data.exportedAt.slice(0, 10) + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      toast('Đã xuất ' + data.examples.length + ' mẫu.');
    } catch (error) { toast(error.message, 'error', 'Không xuất được'); }
  };
  window.importExamplePlans = async function (input) {
    const file = input.files?.[0];
    input.value = '';
    if (!file || !state.data || state.busy) return;
    state.busy = true;
    const note = el('examples-note');
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('File lớn hơn 2 MB.');
      let content;
      try { content = JSON.parse(await file.text()); } catch { throw new Error('File không phải JSON hợp lệ.'); }
      note.textContent = 'Đang kiểm tra và chạy thử từng mẫu…';
      const body = { sourceId: state.data.sourceId, expectedRevision: state.data.revision, file: content };
      let result;
      try { result = await call('/import', body); }
      catch (error) {
        if (error.code !== 'EXAMPLE_UNKNOWN_WORDS') throw error;
        if (!await confirmUi('Các từ này không có trong danh mục: ' + error.words.join(', ') + '. Có phải tên riêng không? Nếu không thì tiếp tục nhập.', { title: 'Kiểm tra tên riêng', confirmText: 'Không phải tên riêng, nhập' })) return window.renderExampleReview();
        result = await call('/import', { ...body, confirmWords: true });
      }
      state.list = 'active';
      await window.loadExampleReview();
      note.textContent = 'Đã nhập ' + result.added + ' mẫu.' + (result.skipped.length ? ' Bỏ qua ' + result.skipped.length + ': ' + result.skipped.slice(0, 5).map(item => '“' + item.question + '” (' + String(item.reason).replace(/\.$/, '') + ')').join('; ') + (result.skipped.length > 5 ? '…' : '') : '');
    } catch (error) { window.renderExampleReview(); toast(error.message, 'error', 'Không nhập được'); }
    finally { state.busy = false; }
  };
})();
