// "Đánh giá chất lượng AI" > "Phản hồi người dùng": a list on the left, one answer to review on the right.
window.chatFeedbackData = [];

// Shared by both tabs of the page (example_review.js).
window.reviewPane = (function () {
  const esc = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const tag = (color, text) => `<span class="metric-tag ${color}">${esc(text)}</span>`;
  const item = ({ id, title, meta, tone = '', selected }) => `<button type="button" class="rv-item" data-review-item="${esc(id)}"${selected ? ' aria-current="true"' : ''}>
    <span class="rv-item-title">${esc(title)}</span><span class="rv-item-meta">${tone ? `<i class="rv-dot ${tone}" aria-hidden="true"></i>` : ''}${meta}</span></button>`;
  const empty = (title, text = '') => `<div class="rv-empty"><strong>${esc(title)}</strong>${text ? `<p>${esc(text)}</p>` : ''}</div>`;
  const back = '<button type="button" class="btn-secondary-sm rv-back" data-review-back><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> Danh sách</button>';
  // Answers are shown as in chat: tables and lists, not raw Markdown.
  const answer = text => `<div class="rv-answer">${text ? (typeof parseMarkdown === 'function' ? parseMarkdown(text) : esc(text)) : 'Không có câu trả lời.'}</div>`;
  // On a narrow screen the list and the detail take turns.
  const open = (body, value) => {
    const changed = body.classList.contains('is-open') !== value;
    body.classList.toggle('is-open', value);
    if (changed && window.matchMedia?.('(max-width:900px)').matches) body.scrollIntoView({ block: 'start' });
  };
  document.addEventListener('click', event => {
    const button = event.target?.closest?.('#view-chat-feedback [data-review-back]');
    if (!button) return;
    const body = button.closest('.rv-body');
    open(body, false);
    body.querySelector('.rv-item[aria-current]')?.focus();
  });
  return { esc, tag, item, empty, back, answer, open };
})();

(function () {
  const { esc, tag, item: listItem, empty, back, answer, open } = window.reviewPane;
  const el = id => document.getElementById(id);
  const LABELS = { pending: 'Chờ xem xét', needs_review: 'Cần xem lại', approved: 'Đạt' }, TONES = { pending: 'yellow', needs_review: 'red', approved: 'green' };
  const state = { status: null, selected: null, drafts: new Map(), saving: false };
  const statusOf = item => item.reviewStatus || 'pending';
  const questionOf = item => item.audit?.question || 'Không tìm thấy câu hỏi';
  const modelOf = item => item.model || item.audit?.modelName || 'Không rõ model';
  const timeOf = item => item.audit?.timestamp || new Date(item.updatedAt || item.createdAt).toLocaleString('vi-VN');

  window.fetchChatFeedback = async function fetchChatFeedback() {
    try {
      const res = await fetch('/api/chat-feedback?list=1');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      window.chatFeedbackData = await res.json();
      // Open on the work that is left, or on everything when there is none.
      state.status ??= window.chatFeedbackData.some(item => statusOf(item) === 'pending') ? 'pending' : 'all';
      window.renderChatFeedbackTable();
    } catch (err) {
      console.error('Lỗi nạp đánh giá AI:', err);
      if (typeof showToast === 'function') showToast(err.message, 'error', 'Không thể tải đánh giá');
    }
  };

  function tokens(audit) {
    const usage = audit?.requestPayload?.tokenUsage || audit?.tokenUsage || {};
    const input = Number(usage.inputTokens ?? usage.promptTokens ?? 0), output = Number(usage.outputTokens ?? usage.completionTokens ?? 0);
    const total = Number(usage.totalTokens ?? input + output);
    return total ? `${total.toLocaleString('vi-VN')} token (${input.toLocaleString('vi-VN')} vào, ${output.toLocaleString('vi-VN')} ra)` : '';
  }
  // Search and rating narrow the counters too: they say what each status button would show.
  function matching() {
    const keyword = String(el('feedback-search')?.value || '').toLocaleLowerCase('vi').trim(), rating = el('feedback-rating-filter')?.value || 'all';
    return (window.chatFeedbackData || []).filter(item => (rating === 'all' || item.rating === rating)
      && (!keyword || `${item.audit?.question || ''} ${item.audit?.replyText || ''} ${modelOf(item)}`.toLocaleLowerCase('vi').includes(keyword)));
  }

  function detailMarkup(item) {
    const audit = item.audit || {}, status = statusOf(item), draft = state.drafts.get(item.auditId) || {};
    return `${back}<div class="rv-scroll"><h3 class="rv-question">${esc(questionOf(item))}</h3>
      <div class="rv-meta">${tag(item.rating === 'like' ? 'green' : 'red', item.rating === 'like' ? 'Người dùng thích' : 'Người dùng không thích')}${tag(TONES[status], LABELS[status])}
        <span>${esc([modelOf(item), timeOf(item), tokens(audit)].filter(Boolean).join(' · '))}</span></div>
      <h4>Câu trả lời</h4>${answer(audit.replyText)}
      ${audit.sqlQuery ? `<details class="rv-more"><summary>Xem SQL</summary><pre>${esc(audit.sqlQuery)}</pre></details>` : ''}</div>
      <form class="rv-actions" data-feedback-form>
        <label>Ghi chú<textarea name="note" rows="2" placeholder="Sai ở đâu, vì sao">${esc(draft.note ?? item.reviewNote ?? '')}</textarea></label>
        <label>Kết quả đúng<textarea name="expected" rows="2" maxlength="4000" placeholder="Dùng để kiểm thử lại sau này">${esc(draft.expected ?? item.reviewExpectedOutcome ?? '')}</textarea></label>
        <div class="rv-buttons"><button type="button" class="btn-primary" data-feedback-review="approved"><i class="fa-solid fa-check" aria-hidden="true"></i> Đạt</button>
          <button type="button" class="btn-secondary-sm" data-feedback-review="needs_review">Cần xem lại</button></div>
      </form>`;
  }

  // Named: the pagination controls call it back by name.
  window.renderChatFeedbackTable = function renderChatFeedbackTable() {
    const list = el('feedback-list');
    if (!list) return;
    const found = matching(), status = state.status || 'all';
    for (const button of document.querySelectorAll('#feedback-panel-reviews [data-feedback-status]')) {
      const own = button.dataset.feedbackStatus;
      button.setAttribute('aria-pressed', String(own === status));
      button.querySelector('span').textContent = own === 'all' ? found.length : found.filter(item => statusOf(item) === own).length;
    }
    const items = status === 'all' ? found : found.filter(item => statusOf(item) === status);
    const page = window.getAdminListPage ? window.getAdminListPage(items, 'chat_feedback').items : items;
    const selected = page.find(item => item.auditId === state.selected) || page[0] || null;
    state.selected = selected?.auditId ?? null;
    list.innerHTML = page.length ? page.map(item => listItem({ id: item.auditId, title: questionOf(item), tone: TONES[statusOf(item)], selected: item === selected,
      meta: `<i class="fa-solid fa-thumbs-${item.rating === 'like' ? 'up' : 'down'}" role="img" aria-label="${item.rating === 'like' ? 'Thích' : 'Không thích'}"></i> ${esc(modelOf(item))} · ${esc(timeOf(item))}` })).join('')
      : (window.chatFeedbackData.length ? empty('Không có phản hồi phù hợp', 'Thử chọn trạng thái khác hoặc xóa từ khóa tìm kiếm.') : empty('Chưa có phản hồi nào', 'Phản hồi xuất hiện khi người dùng bấm thích hoặc không thích trong cuộc trò chuyện.'));
    el('feedback-detail').innerHTML = selected ? detailMarkup(selected) : '';
    if (!selected) open(el('feedback-body'), false);
    window.renderPaginationControls?.('feedback-pagination', 'chat_feedback', items.length, window.renderChatFeedbackTable);
  };
  const firstPage = () => { if (window.paginationState?.chat_feedback) window.paginationState.chat_feedback.currentPage = 1; };
  window.filterChatFeedback = function () { firstPage(); window.renderChatFeedbackTable(); };

  window.reviewChatFeedback = async function (auditId, reviewStatus) {
    if (state.saving) return;
    const item = window.chatFeedbackData.find(entry => entry.auditId === auditId), draft = state.drafts.get(auditId) || {};
    if (!item) return;
    // The next one of the list opens after saving, so a queue is read without going back.
    const order = [...document.querySelectorAll('#feedback-list [data-review-item]')].map(node => node.dataset.reviewItem), next = order[order.indexOf(auditId) + 1] || order[order.indexOf(auditId) - 1] || null;
    state.saving = true;
    document.querySelectorAll('#feedback-detail [data-feedback-review]').forEach(button => { button.disabled = true; });
    try {
      const res = await fetch('/api/chat-feedback/review', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auditId, reviewStatus, reviewNote: draft.note ?? item.reviewNote ?? '', expectedOutcome: draft.expected ?? item.reviewExpectedOutcome ?? '' }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`);
      state.drafts.delete(auditId);
      if (typeof showToast === 'function') showToast(`Đã lưu: ${LABELS[reviewStatus]}.`, 'success');
      if (state.status !== 'all' && state.status !== reviewStatus) state.selected = next;
      await window.fetchChatFeedback();
    } catch (err) {
      if (typeof showToast === 'function') showToast(err.message, 'error', 'Không thể lưu');
    } finally {
      state.saving = false;
      document.querySelectorAll('#feedback-detail [data-feedback-review]').forEach(button => { button.disabled = false; });
    }
  };

  document.addEventListener('click', event => {
    const target = event.target?.closest?.('#feedback-panel-reviews :is([data-review-item],[data-feedback-status],[data-feedback-review])');
    if (!target) return;
    if (target.dataset.feedbackReview) return window.reviewChatFeedback(state.selected, target.dataset.feedbackReview);
    if (target.dataset.feedbackStatus) { state.status = target.dataset.feedbackStatus; return window.filterChatFeedback(); }
    state.selected = target.dataset.reviewItem;
    window.renderChatFeedbackTable();
    open(el('feedback-body'), true);
    [...document.querySelectorAll('#feedback-list [aria-current]')][0]?.focus();
  });
  document.addEventListener('input', event => {
    const form = event.target?.closest?.('[data-feedback-form]');
    if (form) state.drafts.set(state.selected, { note: form.elements.note.value, expected: form.elements.expected.value });
  });
  document.addEventListener('submit', event => { if (event.target?.matches?.('[data-feedback-form]')) event.preventDefault(); });
})();
