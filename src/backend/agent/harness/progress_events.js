'use strict';

const ALLOWED_STATUSES = new Set(['running', 'done', 'error', 'warning']);

// Steps go to every reader of the chat, embedded pages included: they say what is being done, never how much
// data was found. The number of rows is business data, so an event does not carry it.
function sanitizeProgressEvent(event = {}) {
  const clean = {
    type: String(event.type || 'progress').slice(0, 64),
    label: String(event.label || '').slice(0, 240),
    status: ALLOWED_STATUSES.has(event.status) ? event.status : 'running',
    icon: String(event.icon || 'circle-notch').replace(/[^a-z0-9-]/gi, '').slice(0, 40),
    timestamp: event.timestamp || new Date().toISOString()
  };
  if (event.iteration != null) clean.iteration = Number(event.iteration) || 0;
  if (event.toolName) clean.toolName = String(event.toolName).slice(0, 80);
  if (event.workflowName) clean.workflowName = String(event.workflowName).slice(0, 160);
  if (event.templateId) clean.templateId = String(event.templateId).slice(0, 120);
  if (event.durationMs != null) clean.durationMs = Math.max(0, Number(event.durationMs) || 0);
  // Short names of what a step picked (skills, memory items, kinds of masked values); never business values.
  if (Array.isArray(event.items)) clean.items = event.items.filter(item => typeof item === 'string' && item).slice(0, 20).map(item => item.slice(0, 160));
  // The harness stage a model call belongs to (v2_contract, v2_narration, …), for the chat flow page.
  if (event.stage) clean.stage = String(event.stage).replace(/[^a-z0-9_]/gi, '').slice(0, 40);
  if (event.providerName) clean.providerName = String(event.providerName).slice(0, 100);
  if (clean.type === 'reasoning_delta' && typeof event.delta === 'string') clean.delta = event.delta.slice(0, 8192);
  if (clean.type === 'reasoning_delta' && event.reasoningId) clean.reasoningId = String(event.reasoningId).slice(0, 100);
  return clean;
}

function emitProgress(callback, event) {
  if (typeof callback !== 'function') return;
  try { callback(sanitizeProgressEvent(event)); } catch (_) {}
}

function toolLabel(toolName, phase = 'running') {
  const labels = {
    execute_sql_query: ['Đang truy vấn dữ liệu', 'Truy vấn dữ liệu hoàn tất'],
    plan_data_query: ['Đang phân loại ý định dữ liệu', 'Đã xác định ý định dữ liệu'],
    render_chart: ['Đang tạo biểu đồ', 'Đã tạo biểu đồ'],
    search_schema: ['Đang tìm bảng và cột phù hợp', 'Đã tìm schema phù hợp'],
    search_knowledge_base: ['Đang tìm trong kho tri thức', 'Đã tìm kiếm kho tri thức'],
    get_current_datetime: ['Đang kiểm tra thời gian hệ thống', 'Đã lấy thời gian hệ thống'],
    calculate_expression: ['Đang thực hiện phép tính', 'Đã tính toán xong'],
    calculate_stats: ['Đang tính toán thống kê', 'Đã tính toán thống kê'],
    export_data: ['Đang xuất dữ liệu', 'Đã xuất dữ liệu'],
    list_workflows: ['Đang tìm quy trình nghiệp vụ phù hợp', 'Đã tìm quy trình nghiệp vụ'],
    run_workflow: ['Đang chạy quy trình nghiệp vụ', 'Đã chạy quy trình nghiệp vụ'],
    resume_workflow: ['Đang tiếp tục quy trình nghiệp vụ', 'Đã tiếp tục quy trình nghiệp vụ']
  };
  const pair = labels[toolName] || [`Đang chạy ${toolName}`, `Đã chạy ${toolName}`];
  return phase === 'done' ? pair[1] : pair[0];
}

module.exports = { sanitizeProgressEvent, emitProgress, toolLabel };
