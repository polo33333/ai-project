/**
 * SQL Server Direct Live Connection Module
 */

window.dbSourcesData = [];
window.editingDbSourceId = null;
window.dbSourcesPage = 1;
window.dbSourcesPageSize = 10;

function getDbSourcesPage(sources, page, pageSize) {
  const size = [10, 20, 50].includes(Number(pageSize)) ? Number(pageSize) : 10;
  const pages = Math.max(1, Math.ceil(sources.length / size));
  const current = Math.min(pages, Math.max(1, Math.floor(Number(page) || 1)));
  const start = (current - 1) * size;
  return { items: sources.slice(start, start + size), page: current, size, pages, start, total: sources.length };
}

function changeDbSourcesPage(page) {
  window.dbSourcesPage = page;
  renderDbSourcesTable();
}

function changeDbSourcesPageSize(size) {
  window.dbSourcesPageSize = Number(size);
  window.dbSourcesPage = 1;
  renderDbSourcesTable();
}

function renderDbSourcesPagination(data) {
  const root = document.getElementById('sql-pagination');
  if (!root) return;
  const start = Math.max(1, Math.min(data.page - 2, data.pages - 4));
  const pages = Array.from({ length: Math.min(5, data.pages) }, (_, index) => start + index);
  root.innerHTML = `<div class="sql-pagination-summary">Hiển thị <strong>${data.total ? data.start + 1 : 0}–${Math.min(data.start + data.size, data.total)}</strong> / ${data.total} nguồn CSDL</div><div class="sql-pagination-controls"><label>Số dòng <select aria-label="Số dòng mỗi trang" onchange="changeDbSourcesPageSize(this.value)">${[10, 20, 50].map(size => `<option value="${size}" ${size === data.size ? 'selected' : ''}>${size}</option>`).join('')}</select></label><nav aria-label="Phân trang nguồn CSDL"><button type="button" class="btn-secondary-sm" onclick="changeDbSourcesPage(1)" ${data.page === 1 ? 'disabled' : ''} aria-label="Trang đầu">«</button><button type="button" class="btn-secondary-sm" onclick="changeDbSourcesPage(${data.page - 1})" ${data.page === 1 ? 'disabled' : ''} aria-label="Trang trước">‹</button>${pages.map(page => `<button type="button" class="btn-secondary-sm ${page === data.page ? 'is-current' : ''}" ${page === data.page ? 'aria-current="page"' : ''} onclick="changeDbSourcesPage(${page})">${page}</button>`).join('')}<button type="button" class="btn-secondary-sm" onclick="changeDbSourcesPage(${data.page + 1})" ${data.page === data.pages ? 'disabled' : ''} aria-label="Trang sau">›</button><button type="button" class="btn-secondary-sm" onclick="changeDbSourcesPage(${data.pages})" ${data.page === data.pages ? 'disabled' : ''} aria-label="Trang cuối">»</button></nav></div>`;
}

function escapeDbSourceHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function fetchDbSources() {
  try {
    const res = await fetch('/api/sql/sources');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    window.dbSourcesData = await res.json();
    renderDbSourcesTable();
  } catch (err) {
    console.error("Lỗi nạp DB Sources:", err);
    return false;
  }
}

async function updateDashboardSqlMetrics() {
  const sources = window.dbSourcesData || [];
  const response = await fetch('/api/dictionary');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const dictionary = await response.json();
  renderDashboardSqlMetrics(sources, Array.isArray(dictionary) ? dictionary : (dictionary.tables || []));
}

function renderDbSourcesTable() {
  const tbody = document.getElementById('page-db-sources-tbody') || document.getElementById('db-sources-tbody');
  if (!tbody) return;
  tbody.innerHTML = '';

  const sources = window.dbSourcesData || [];

  const pagination = getDbSourcesPage(sources, window.dbSourcesPage, window.dbSourcesPageSize);
  window.dbSourcesPage = pagination.page;
  window.dbSourcesPageSize = pagination.size;
  renderDbSourcesPagination(pagination);

  if (sources.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="8" style="text-align: center; padding: 30px; color: var(--text-muted);">
          <i class="fa-solid fa-plug" style="font-size: 24px; color: #cbd5e1; margin-bottom: 8px; display: block;"></i>
          <strong>Chưa có Nguồn Database SQL Server nào được nạp.</strong>
        </td>
      </tr>
    `;
    return;
  }

  pagination.items.forEach((src, index) => {
    const sourceId = escapeDbSourceHtml(src.id);
    const isDefault = !!src.isDefault;
    const tr = document.createElement('tr');
    if (isDefault) tr.classList.add('db-source-default');
    tr.style.borderBottom = '1px solid #f1f5f9';
    tr.innerHTML = `
      <td class="sql-source-index">${pagination.start + index + 1}</td>
      <td style="vertical-align: middle; padding: 14px;">
        <div style="display: flex; align-items: center; gap: 10px;">
          <span style="background: var(--primary-light); color: var(--primary); width: 34px; height: 34px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 14px; flex-shrink: 0;">
            <i class="fa-solid fa-database"></i>
          </span>
          <div>
            <strong style="color: var(--text-primary); font-size: 14px;">${escapeDbSourceHtml(src.dbName)}</strong>
            ${isDefault ? '<span class="metric-tag green" style="margin-left: 6px; font-size: 10px;"><i class="fa-solid fa-star"></i> Mặc định</span>' : ''}
            <div style="font-size: 11px; color: var(--text-muted);">User: ${escapeDbSourceHtml(src.user || '-')}</div>
          </div>
        </div>
      </td>
      <td style="vertical-align: middle; padding: 14px;">
        <span class="metric-tag purple" style="font-size: 11px;"><i class="fa-solid fa-network-wired" style="margin-right: 4px;"></i> ${escapeDbSourceHtml(src.type || 'Direct Live Connection')}</span>
      </td>
      <td style="vertical-align: middle; padding: 14px;">
        <code style="background: var(--bg-hover); color: var(--text-primary); padding: 4px 8px; border-radius: 6px; font-size: 12px; font-weight: 600; white-space: nowrap;">${escapeDbSourceHtml(src.host || '-')}</code>
      </td>
      <td style="vertical-align: middle; padding: 14px;">
        <strong style="font-size: 13px; color: var(--text-primary);">${Number(src.tablesCount || 0).toLocaleString('vi-VN')} bảng</strong>
        <div style="font-size: 11px; color: var(--text-muted);">${Number(src.columnsCount || 0).toLocaleString('vi-VN')} cột</div>
      </td>
      <td style="vertical-align: middle; padding: 14px;">
        <span class="metric-tag green" style="font-size: 11.5px;">
          <i class="fa-solid fa-circle-check"></i> ${escapeDbSourceHtml(src.status || 'Live Read-Only')}
        </span>
      </td>
      <td style="vertical-align: middle; padding: 14px; font-size: 12px; color: var(--text-muted);">
        ${escapeDbSourceHtml(src.lastSync || 'Vừa xong')}
      </td>
      <td style="vertical-align: middle; padding: 14px; text-align: right;">
        <div style="display: flex; gap: 6px; justify-content: flex-end; white-space: nowrap;">
          <button class="btn-primary" style="padding: 5px 12px; font-size: 12px; white-space: nowrap;" onclick="switchMainTab('dictionary')"><i class="fa-solid fa-book-atlas"></i> Lược đồ</button>
          ${isDefault ? '' : `<button class="icon-action-btn" onclick="setDefaultDbSource('${sourceId}', this)" title="Đặt làm nguồn mặc định cho AI" aria-label="Đặt ${escapeDbSourceHtml(src.dbName)} làm nguồn mặc định"><i class="fa-solid fa-star"></i></button>`}
          <button class="icon-action-btn" onclick="testDbConnection('${sourceId}', this)" title="Kiểm tra kết nối" aria-label="Kiểm tra kết nối ${escapeDbSourceHtml(src.dbName)}"><i class="fa-solid fa-bolt"></i></button>
          <button class="icon-action-btn" onclick="reloadDbSourceSchema('${sourceId}', this)" title="Nạp lại lược đồ" aria-label="Nạp lại lược đồ ${escapeDbSourceHtml(src.dbName)}"><i class="fa-solid fa-rotate"></i></button>
          <button class="icon-action-btn" onclick="editDbSource('${sourceId}')" title="Chỉnh sửa kết nối" aria-label="Chỉnh sửa kết nối ${escapeDbSourceHtml(src.dbName)}"><i class="fa-solid fa-pen"></i></button>
          <button class="icon-action-btn danger-soft" onclick="deleteDbSource('${sourceId}')" title="Xóa nguồn CSDL" aria-label="Xóa nguồn ${escapeDbSourceHtml(src.dbName)}">
            <i class="fa-solid fa-trash-can"></i>
          </button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

// Icon buttons show a spinner while their request runs (a second click is ignored).
function busyDbSourceButton(button) {
  return button && typeof window.busyButton === 'function' ? window.busyButton(button) : () => {};
}

async function setDefaultDbSource(id, button) {
  const idle = busyDbSourceButton(button);
  if (idle === null) return;
  try {
    const res = await fetch('/api/sql/set-default-source', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id })
    });
    const data = await res.json();
    if (!res.ok || data.status !== 'success') throw new Error(data.message || `HTTP ${res.status}`);
    window.invalidateRelatedTabData?.('sql');
    await fetchDbSources();
    if (typeof fetchDataDictionary === 'function') await fetchDataDictionary({ force: true });
    if (typeof showToast === 'function') showToast('Đã đặt nguồn CSDL mặc định.', 'success');
  } catch (err) {
    if (typeof showToast === 'function') showToast(`Không thể đặt nguồn mặc định: ${err.message}`, 'error');
  } finally {
    idle();
  }
}

function editDbSource(id) {
  const source = (window.dbSourcesData || []).find(item => String(item.id) === String(id));
  if (!source) return;
  window.editingDbSourceId = source.id;
  const values = {
    'page-live-host': source.host || '',
    'page-live-dbname': source.dbName || '',
    'page-live-user': source.user || '',
    'page-live-pass': ''
  };
  Object.entries(values).forEach(([fieldId, value]) => {
    const field = document.getElementById(fieldId);
    if (field) field.value = value;
  });
  const password = document.getElementById('page-live-pass');
  if (password) password.placeholder = 'Để trống để giữ nguyên mật khẩu';
  const label = document.getElementById('page-live-submit-label');
  if (label) label.textContent = 'Kiểm tra & lưu kết nối';
  const cancel = document.getElementById('page-live-cancel-edit');
  if (cancel) cancel.style.display = '';
  document.querySelector('.sql-ingest-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function cancelEditDbSource() {
  window.editingDbSourceId = null;
  document.getElementById('page-live-source-form')?.reset();
  const password = document.getElementById('page-live-pass');
  if (password) password.placeholder = '••••••••';
  const label = document.getElementById('page-live-submit-label');
  if (label) label.textContent = 'Kết nối & nạp lược đồ';
  const cancel = document.getElementById('page-live-cancel-edit');
  if (cancel) cancel.style.display = 'none';
}

async function testDbConnection(id, button) {
  const source = (window.dbSourcesData || []).find(item => item.id === id);
  if (!source) {
    showToast('Không tìm thấy nguồn dữ liệu cần kiểm tra.', 'error');
    return;
  }
  const idle = busyDbSourceButton(button);
  if (idle === null) return;
  try {
    const res = await fetch('/api/sql/test-source', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id })
    });
    const data = await res.json();
    if (!res.ok || data.status !== 'success') throw new Error(data.message || `HTTP ${res.status}`);
    showToast(`Kết nối ${source.dbName} thành công (${Number(data.latencyMs || 0)} ms).`, 'success');
  } catch (err) {
    showToast(`Không thể kết nối ${source.dbName}: ${err.message}`, 'error');
  } finally {
    idle();
  }
}

async function reloadDbSourceSchema(id, button) {
  const source = (window.dbSourcesData || []).find(item => item.id === id);
  if (!source || button?.classList.contains('is-busy')) return;
  const message = `Đọc lại toàn bộ bảng, cột và khóa của "${source.dbName}" từ SQL Server? Quan hệ đã xác minh vẫn giữ nguyên, trừ quan hệ có cột hoặc khóa thực sự thay đổi; bảng không còn trong CSDL sẽ bị tắt.`;
  if (!await showUiConfirm(message, { title: 'Nạp lại lược đồ', confirmText: 'Nạp lại' })) return;
  const idle = busyDbSourceButton(button);
  if (idle === null) return;
  try {
    if (typeof showToast === 'function') showToast(`Đang nạp lại lược đồ ${source.dbName}.`, 'info');
    const res = await fetch('/api/sql/refresh-source', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id })
    });
    const data = await res.json();
    if (!res.ok || data.status !== 'success') throw new Error(data.message || `HTTP ${res.status}`);
    window.invalidateRelatedTabData?.('sql');
    await fetchDbSources();
    if (typeof fetchDataDictionary === 'function') await fetchDataDictionary({ force: true });
    if (typeof showToast === 'function') showToast(`Đã nạp lại ${data.tablesCount || 0} bảng từ ${source.dbName}.`, 'success');
  } catch (err) {
    if (typeof showToast === 'function') showToast(`Không thể nạp lại lược đồ: ${err.message}`, 'error');
  } finally {
    idle();
  }
}

async function deleteDbSource(id) {
  if (!await showUiConfirm('Xóa nguồn CSDL này khỏi danh sách?', { title: 'Xóa nguồn dữ liệu', confirmText: 'Xóa nguồn', tone: 'danger' })) return;
  try {
    const res = await fetch('/api/sql/delete-source', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id })
    });
    const data = await res.json();
    if (!res.ok || data.status !== 'success') throw new Error(data.message || `HTTP ${res.status}`);
    window.invalidateRelatedTabData?.('sql');
    await fetchDbSources();
    if (typeof showToast === 'function') showToast('Đã xóa nguồn CSDL.', 'success');
  } catch (err) {
    if (typeof showToast === 'function') showToast(`Không thể xóa nguồn CSDL: ${err.message}`, 'error');
  }
}

async function submitPageSchemaIngestion() {
  const editingId = window.editingDbSourceId;
  const config = {
    host: document.getElementById('page-live-host')?.value.trim(),
    dbName: document.getElementById('page-live-dbname')?.value.trim(),
    user: document.getElementById('page-live-user')?.value.trim(),
    password: document.getElementById('page-live-pass')?.value || '',
    port: 1433,
    sourceId: editingId || undefined
  };
  if (!config.host || !config.dbName || !config.user || (!editingId && !config.password)) {
    if (typeof showToast === 'function') showToast('Vui lòng nhập đầy đủ Host, Database, tài khoản và mật khẩu.', 'warn', 'Thiếu thông tin kết nối');
    return;
  }
  const button = document.querySelector('.sql-ingest-submit');
  if (button) { button.disabled = true; button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang kết nối...'; }
  try {
    if (typeof showToast === 'function') showToast(`Đang kết nối tới ${config.host}/${config.dbName}.`, 'info', 'Kết nối SQL Server');
    const res = await fetch('/api/sql/add-live', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config)
    });
    const data = await res.json();
    if (data.status !== 'success') throw new Error(data.message || `HTTP ${res.status}`);
    cancelEditDbSource();
    window.invalidateRelatedTabData?.('sql');
    await fetchDbSources();
    if (typeof fetchDataDictionary === 'function') await fetchDataDictionary();
    if (typeof showToast === 'function') showToast(data.reloaded === false
      ? `Đã lưu kết nối ${config.dbName}. Lược đồ và quan hệ giữ nguyên; bấm "Nạp lại lược đồ" khi cấu trúc CSDL thay đổi.`
      : `Đã nạp ${data.tablesCount || 0} bảng từ ${config.dbName}.`, 'success', 'Kết nối thành công');
  } catch (err) {
    if (typeof showToast === 'function') showToast(err.message, 'error', 'Không thể kết nối SQL Server');
  } finally {
    if (button) {
      button.disabled = false;
      button.innerHTML = `<i class="fa-solid fa-plug-circle-check"></i> <span id="page-live-submit-label">${window.editingDbSourceId ? 'Kiểm tra & lưu kết nối' : 'Kết nối & nạp lược đồ'}</span>`;
    }
  }
}

// Auto init when loaded
window.fetchDbSources = fetchDbSources;
window.renderDbSourcesTable = renderDbSourcesTable;
window.submitPageSchemaIngestion = submitPageSchemaIngestion;
window.testDbConnection = testDbConnection;
window.deleteDbSource = deleteDbSource;
window.reloadDbSourceSchema = reloadDbSourceSchema;
window.setDefaultDbSource = setDefaultDbSource;
window.editDbSource = editDbSource;
window.cancelEditDbSource = cancelEditDbSource;
