'use strict';
// Bearer-protected API of the integration platform (RFC 6750; errors RFC 9457):
//   POST /api/v1/integrations/chat      scope "chat"      — ask (JSON or text/event-stream)
//   POST /api/v1/integrations/feedback  scope "feedback"  — rate an answer of one's own conversation
//   POST /api/v1/integrations/events    scope "actions"   — CloudEvents kh.action.executed (button pressed)
//   POST /api/v1/integrations/export    scope "chat"      — download a file an answer of one's own produced
// Router internals (AI core, payload builder, logger, memory) are passed in as deps.
const crypto = require('node:crypto');
const config = require('./config');
const clients = require('./clients');
const tokens = require('./tokens');
const limits = require('./limits');
const actions = require('./actions');
const events = require('./events');
const problem = require('./problem');
const planner = require('./action_planner');
const recordIds = require('./record_ids');
const dataScope = require('./data_scope');
const skills = require('./skills');
// Integration users see one generic message; the detail goes to the server log only.
const GENERIC_ERROR = 'Đã có lỗi xảy ra, vui lòng thử lại.';

const PREFIX = '/api/v1/integrations/';
const BODY_LIMIT = 64 * 1024;
const HARD_MAX_HISTORY = 50;
const HARD_MAX_ROWS = 1000;
const MAX_ACTIONS_PER_ANSWER = 5;
const SESSION_ID = /^[-a-zA-Z0-9_]{1,100}$/;
const counter = new limits.Counter();
const ROUTES = { chat: 'chat', feedback: 'feedback', events: 'actions', export: 'chat' };
const EXPORT_TYPES = { '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.csv': 'text/csv; charset=UTF-8', '.pdf': 'application/pdf' };
const EXPORT_MAX_BYTES = 20 * 1024 * 1024;

function fail(status, title, extra = {}) {
  return Object.assign(new Error(title), { status, extra });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > BODY_LIMIT) { reject(fail(413, 'Yêu cầu quá lớn.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        resolve(value);
      } catch { reject(fail(400, 'Nội dung JSON không hợp lệ.')); }
    });
    req.on('error', reject);
  });
}

// W3C Trace Context: keep the caller's trace id when its header is well formed.
function traceId(req) {
  const match = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(String(req.headers.traceparent || '').trim());
  return match && !/^0+$/.test(match[1]) ? match[1] : crypto.randomBytes(16).toString('hex');
}

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && clients.allowsOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Retry-After');
    return true;
  }
  return false;
}

function hit(key, limit, windowMs) {
  const result = counter.hit(key, limit, windowMs);
  if (!result.ok) throw fail(429, 'Bạn gửi quá nhiều yêu cầu. Vui lòng thử lại sau.', { headers: { 'Retry-After': String(result.retryAfter) }, type: 'urn:knowledgehub:problem:rate-limited' });
}

function authenticate(req, res, scope) {
  const header = String(req.headers.authorization || '');
  if (!/^Bearer [A-Za-z0-9._~+/=-]+$/.test(header)) { problem.bearerError(res, 401, null, 'Cần thẻ truy cập.'); return null; }
  let verified;
  try { verified = tokens.verify(header.slice(7), { clients }); } catch (error) {
    if (!(error instanceof tokens.TokenError)) throw error;
    problem.bearerError(res, 401, 'invalid_token', error.reason === 'expired' ? 'Thẻ truy cập đã hết hạn.' : 'Thẻ truy cập không hợp lệ.');
    return null;
  }
  const { client, claims } = verified;
  const origin = String(req.headers.origin || '').toLowerCase();
  if (origin && !client.kh_allowed_origins.includes(origin)) { problem.problem(res, 403, { type: 'urn:knowledgehub:problem:origin', title: 'Domain này không được phép dùng client.' }); return null; }
  if (!String(claims.scope || '').split(' ').includes(scope)) { problem.bearerError(res, 403, 'insufficient_scope', 'Thẻ không có quyền này.', scope); return null; }
  return verified;
}

const subjectOf = (client, claims) => `integration:${client.client_id}:${claims.sub}`;
const conversationId = (client, claims, sessionId) => 'int-' + crypto.createHash('sha256').update(JSON.stringify([client.client_id, claims.sub, sessionId])).digest('hex');

// Data needs scope "chat:data" and a row scope the client can enforce: a restricted dimension
// without a kh_data_scope_mapping for it reads no data (closed when missing).
function dataAllowed(client, claims) {
  return String(claims.scope || '').split(' ').includes('chat:data') && dataScope.restrictionFor(client, claims) !== null;
}

function principalFor(client, claims) {
  const role = require('../services/account_roles').forEmbed({ role: client.kh_role });
  const offered = String(claims.scope || '').split(' ').includes('actions') ? actions.forUser(client.kh_action_manifest, claims.entitlements) : [];
  const restriction = dataScope.restrictionFor(client, claims);
  return { subject: subjectOf(client, claims), channel: 'integration', clientId: client.client_id, ...role,
    // Read by governance/scope (tables) and integrations/data_scope (rows) on every SQL statement.
    ...(restriction ? { dataRestriction: restriction } : {}),
    integration: { clientId: client.client_id, sub: claims.sub, dataScope: claims.kh_data_scope, actions: offered,
      ...(client.kh_persona ? { persona: structuredClone(client.kh_persona) } : {}) } };
}

function proposals(toolCalls = []) {
  const seen = new Set(), list = [];
  for (const call of toolCalls) {
    const proposal = call.toolName === 'host_action' && call.success ? call.result?.proposal : null;
    if (!proposal) continue;
    const key = JSON.stringify([proposal.id, proposal.params]);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(proposal);
    if (list.length >= MAX_ACTIONS_PER_ANSWER) break;
  }
  return list;
}

// Deterministic "view on map" buttons from the coordinates in the rows (no model guess): when the
// user asks where something is, or the answer is about one to three records.
const MAP_WORDS = /bản đ|ban d|\bmap\b|vị trí|vi tri|ở đâu|o dau|định vị|dinh vi|tọa độ|toa do/i;
function mapButtons(question, withIds, offered, existing, onMapPage = false) {
  // Any map action already proposed (a layer with its filter, or a point) is the better button.
  if (!withIds?.rows?.length || existing.some(item => item.id.startsWith('map.')) || !offered.some(item => item.id === 'map.focus')) return [];
  // On the map page itself a location button is always relevant.
  if (!onMapPage && !MAP_WORDS.test(question) && withIds.rows.length > 3) return [];
  const technical = new Set([recordIds.ID_ALIAS, recordIds.LAT_ALIAS, recordIds.LNG_ALIAS]);
  const buttons = [];
  for (const row of withIds.rows.slice(0, 3)) {
    if (row[recordIds.LAT_ALIAS] === undefined || row[recordIds.LNG_ALIAS] === undefined) continue;
    const name = String(Object.entries(row).find(([column, value]) => !technical.has(column) && value !== null && value !== '')?.[1] ?? '').slice(0, 80);
    // Short label ("Vị trí 359106"); the full name stays in the map popup title.
    const short = name.length > actions.MAX_LABEL - 7 ? `${name.slice(0, actions.MAX_LABEL - 8).trimEnd()}…` : name;
    const result = actions.propose(offered, { action: 'map.focus', params: { lat: row[recordIds.LAT_ALIAS], lng: row[recordIds.LNG_ALIAS], ...(name ? { title: name } : {}) },
      label: short ? `Vị trí ${short}` : 'Xem vị trí' });
    if (result.ok) buttons.push(result.proposal);
  }
  return buttons;
}

async function ownRun(auditId, client, claims) {
  if (typeof auditId !== 'string' || !auditId || auditId.length > 200) return null;
  const [run] = await require('../services/audit_reader').records([auditId]);
  const payload = run?.requestPayload;
  return payload?.integrationClientId === client.client_id && payload?.integrationSubject === claims.sub ? run : null;
}

// The page the user is on, as reported by the host (getContext of the SDK): a short title and
// path, plus the actions that apply in place on that page, kept only if the user is entitled.
// Untrusted text: it only steers which buttons come first, never permissions.
function pageContext(value, offered) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const clean = (text, max) => typeof text === 'string' ? text.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max) : '';
  const page = value.page && typeof value.page === 'object' ? value.page : {};
  const title = clean(page.title, 100), path = clean(page.path, 200);
  const actions = [...new Set((Array.isArray(value.actions) ? value.actions : [])
    .filter(id => typeof id === 'string' && offered.some(action => action.id === id)))].slice(0, 10);
  return title || path || actions.length ? { title, path, actions } : null;
}

// Actions of the current page first, in the host's order (a layer filter before a single point),
// otherwise in the proposed order.
function preferPage(list, context) {
  if (!context?.actions.length) return list;
  const rank = item => (context.actions.includes(item.id) ? context.actions.indexOf(item.id) : context.actions.length);
  return [...list].sort((a, b) => rank(a) - rank(b));
}

async function chat(req, res, { client, claims }, body, deps) {
  const { intelligentCore, buildChatClientPayload, buildChatDiagnostics, conversationMemoryService, loggerService, aiProviderManager } = deps;
  const started = Date.now();
  const trace = traceId(req);
  const question = String(body.question || '').trim();
  if (!question) throw fail(400, 'Câu hỏi không được để trống.');
  const maxChars = limits.get(client, 'max_question_chars');
  if (maxChars && question.length > maxChars) throw fail(413, `Câu hỏi vượt quá ${maxChars} ký tự.`);
  const sessionId = body.sessionId === undefined ? null : String(body.sessionId);
  if (sessionId !== null && !SESSION_ID.test(sessionId)) throw fail(400, 'sessionId không hợp lệ.');
  hit(`day:${client.client_id}:${claims.sub}`, limits.get(client, 'per_user_per_day'), 86400000);
  const maxHistory = Math.min(HARD_MAX_HISTORY, limits.get(client, 'max_history') || HARD_MAX_HISTORY);
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter(item => item && ['user', 'assistant'].includes(item.role) && typeof item.content === 'string')
    .slice(-maxHistory).map(item => ({ role: item.role, content: item.content.slice(0, maxChars || 8000) }));
  const governance = require('../governance/context');
  const principal = principalFor(client, claims);
  const offered = principal.integration.actions;
  const context = pageContext(body.context, offered);
  // Skills of the client (its own kh_skills, then the shared skills meant for it) that fit this question:
  // "answer" ones reach the answer prompts through the principal, "actions" ones the action planner.
  const clientSkills = skills.merge(client.kh_skills, require('./shared_skills').forClient(client.client_id));
  const selected = skills.select(clientSkills, { question, path: context?.path, offered, history });
  if (selected.answer.length) principal.integration.skills = { answer: skills.text(selected.answer) };
  governance.setPrincipal(principal);
  req.storageOwner = principal.subject;
  const memorySessionId = sessionId ? conversationMemoryService.normalizeSessionId(conversationId(client, claims, sessionId)) : null;
  const identity = { id: crypto.createHash('sha256').update(JSON.stringify([client.client_id, claims.sub])).digest('hex'), subject: claims.sub,
    name: claims.name || claims.preferred_username || claims.sub, issuer: client.client_id, verified: true };
  const auditPayload = { endpoint: '/api/v1/integrations/chat', integrationClientId: client.client_id, integrationSubject: claims.sub,
    dataScope: claims.kh_data_scope, origin: req.headers.origin || null, ip: config.clientIp(req), traceId: trace, sessionId, visitorIdentity: identity, historyCount: history.length };
  const streaming = body.stream === true;
  const abort = new AbortController();
  req.once('aborted', () => abort.abort());
  res.once('close', () => { if (!res.writableEnded) abort.abort(); });
  const send = (name, value) => { if (!res.destroyed && !res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`); };
  if (streaming) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=UTF-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
  }
  let provider = null;
  if (context) auditPayload.pageContext = context;
  if (selected.answer.length || selected.actions.length) auditPayload.skills = { answer: selected.answer.map(item => item.id), actions: selected.actions.map(item => item.id) };
  const guidance = skills.text(selected.actions);
  const finish = (response, audit) => {
    response.auditId = audit.id;
    if (streaming) { send('result', response); res.end(); }
    else problem.json(res, 200, response);
  };
  // An answer redone in place reads the conversation as it was before that question.
  const memory = conversationMemoryService.requestView({ sessionId: memorySessionId, accountId: principal.subject, question, history,
    retry: ['latest', 'earlier'].includes(body.retry), latest: body.retry === 'latest' });
  try {
    // A navigation request that needs no data ("mở bản đồ", "mở danh sách sắp hết hạn") is answered
    // with buttons directly; the answer pipeline is not involved. On a page with in-place actions
    // (a map), every question first gets the chance to be answered by an action on that page.
    // A follow-up of an answer that was a button ("phường Bình Đông thì sao" after a map filter) goes there too,
    // with the last turns, so it is read as the previous request with one condition changed.
    if (offered.length && (planner.isNavigation(question) || context?.actions.length || planner.followsAction(history, offered))) {
      if (streaming) send('progress', { type: 'actions_started', label: 'Đang chuẩn bị thao tác', status: 'running' });
      const direct = await planner.plan({ question, offered, mode: 'navigation', context, guidance, history, signal: abort.signal });
      if (abort.signal.aborted) return;
      if (direct.error) loggerService.addLog('WARN', 'Integration actions', direct.error, { clientId: client.client_id, traceId: trace, mode: 'navigation' });
      if (direct.proposals.length) {
        direct.proposals = actions.finalLabels(preferPage(direct.proposals, context));
        provider = aiProviderManager.getActiveProvider();
        const reply = planner.summarize(direct.proposals, offered);
        if (memorySessionId) {
          memory.persistSuccessfulExchange({ sessionId: memorySessionId, accountId: principal.subject, question, reply, toolCalls: [], completionStatus: 'SUCCESS' });
          memory.commitRetry?.();
        }
        const audit = loggerService.addChatAudit(question, reply, null, provider, Date.now() - started, 'SUCCESS', null, {
          ...auditPayload, actions: direct.proposals, executionMode: 'integration_actions', tokenUsage: direct.usage || null });
        finish({ status: 'success', reply, actions: direct.proposals, completionStatus: 'SUCCESS', citations: [], sessionId,
          executionTime: `${Date.now() - started}ms`, traceId: trace }, audit);
        return;
      }
    }
    const result = await intelligentCore.chat(question, {
      history, memoryService: memory,
      onAnswer: streaming ? event => send(event.type, event) : undefined,
      onProgress: streaming ? event => { if (event.type !== 'reasoning_delta') send('progress', { type: event.type, label: event.label, status: event.status, toolName: event.toolName, durationMs: event.durationMs }); } : undefined,
      useTools: true,
      signal: abort.signal,
      pageContext: context ? { title: context.title, path: context.path } : null,
      permissions: dataAllowed(client, claims) ? ['sql:read', 'knowledge:read'] : [],
      session: memorySessionId ? { id: memorySessionId, accountId: principal.subject, tenantId: `integration:${client.client_id}`, source: 'integration' } : undefined
    });
    if (abort.signal.aborted) return;
    provider = result.usedProvider || aiProviderManager.getActiveProvider();
    if (!result.success) throw Object.assign(new Error(result.error || 'AI không phản hồi.'), { code: result.errorCode });
    const payload = buildChatClientPayload(result, Date.now() - started);
    const maxRows = Math.min(HARD_MAX_ROWS, limits.get(client, 'max_rows') || HARD_MAX_ROWS);
    if (payload.toolResult?.rows) payload.toolResult.rows = payload.toolResult.rows.slice(0, maxRows);
    let proposed = proposals(result.toolCalls);
    // The table(s) the shown rows (with count > 0) came from: buttons open the host page(s) that show them.
    const activeTables = recordIds.activeTables(result.sqlExecutions);
    const sourceTable = activeTables.length === 1 ? activeTables[0].table : (activeTables.length === 0 ? recordIds.sourceTable(result.sqlExecutions) : null);
    const alignTarget = activeTables.length > 1 ? activeTables.map(item => item.table) : sourceTable;
    // Rows were shown: offer buttons for the records or points in them (ids/coordinates from the rows).
    const rows = payload.toolResult?.rows || [];
    const hasPlannerData = (rows.length > 0 && rows.length <= 50) || activeTables.length > 0;
    const needsMoreButtons = !proposed.length || (activeTables.length > 1 && proposed.length < activeTables.length);
    if (needsMoreButtons && offered.length && hasPlannerData && !abort.signal.aborted) {
      if (streaming) send('progress', { type: 'actions_started', label: 'Đang chuẩn bị thao tác', status: 'running' });
      // The shown rows rarely carry record ids or coordinates; fetch them for the planner only.
      const withIds = await recordIds.enrich({ sqlExecutions: result.sqlExecutions, signal: abort.signal });
      if (abort.signal.aborted) return;
      const fallbackExec = activeTables.length === 1 ? activeTables[0].execution : null;
      const plannerColumns = withIds?.columns || payload.toolResult?.columns || fallbackExec?.columns || [];
      const plannerRows = withIds?.rows || (rows.length ? rows : (fallbackExec?.rows || []));
      const sourceTablesSummary = activeTables.length > 1 ? activeTables.map(({ table, count }) => ({ table, count })) : null;
      const planned = await planner.plan({ question, offered, mode: 'data', reply: payload.reply, guidance, sourceTable,
        sourceTables: sourceTablesSummary, columns: plannerColumns, rows: plannerRows, context, signal: abort.signal, provider });
      if (abort.signal.aborted) return;
      if (planned.error) loggerService.addLog('WARN', 'Integration actions', planned.error, { clientId: client.client_id, traceId: trace, mode: 'data' });
      if (planned.rejected?.length) loggerService.addLog('WARN', 'Integration actions', 'Đề xuất nút bị loại.', { clientId: client.client_id, traceId: trace, mode: 'data', rejected: planned.rejected, columns: plannerColumns });
      const seenKeys = new Set(proposed.map(item => JSON.stringify([item.id, item.params])));
      for (const item of planned.proposals) {
        const key = JSON.stringify([item.id, item.params]);
        if (!seenKeys.has(key)) { seenKeys.add(key); proposed.push(item); }
      }
      proposed = [...proposed, ...mapButtons(question, withIds, offered, proposed, context?.actions.includes('map.focus'))];
    }
    if (activeTables.length > 1) proposed = actions.listButtons(offered, activeTables, proposed, table => {
      try {
        const key = String(table || '').replace(/[[\]]/g, '').split('.').pop().toLowerCase();
        const found = (require('../services/dictionary_service').getGroupedTables() || []).find(item => item.isActive !== false && String(item.tableName || '').toLowerCase() === key);
        return found?.displayName || found?.tableDescription || found?.description || found?.tableName || '';
      } catch { return ''; }
    });
    proposed = actions.finalLabels(preferPage(actions.alignSourceTables(offered, proposed, alignTarget), context).slice(0, MAX_ACTIONS_PER_ANSWER));
    const status = result.trace?.completionStatus || 'PARTIAL';
    const kept = memorySessionId ? memory.remember({ sessionId: memorySessionId, accountId: principal.subject, question, result }) : {};
    const audit = loggerService.addChatAudit(question, result.replyText, payload.generatedSql, provider, Date.now() - started, status, null, {
      ...auditPayload, toolCalls: payload.toolCalls, actions: proposed, executionMode: result.executionMode, tokenUsage: result.tokenUsage || null,
      memoryDecision: result.trace?.memoryDecision || null, ...kept, diagnostics: buildChatDiagnostics(result.trace) });
    // No raw rows for host users: the answer text presents the result. A reply table cut to its first rows
    // comes with the rest of that same table (same columns, ids left out, cell text as shown), up to max_rows,
    // so the widget can page through it.
    const table = payload.resultTable ? { ...payload.resultTable, rows: payload.resultTable.rows.slice(0, Math.max(payload.resultTable.pageSize, maxRows)) } : null;
    finish({
      status: 'success', reply: payload.reply, chartSpec: payload.chartSpec, ...(table ? { table } : {}),
      toolCalls: (payload.toolCalls || []).map(({ name, success, rowCount, durationMs }) => ({ name, success, rowCount, durationMs })),
      actions: proposed, completionStatus: status, citations: payload.citations || [], answerEnvelope: payload.answerEnvelope,
      // Next questions the answer offers ("Liệt kê ..."): the widget asks one when it is pressed.
      followupSuggestions: (Array.isArray(result.followupSuggestions) ? result.followupSuggestions : []).filter(item => item?.prompt)
        .slice(0, 4).map(item => ({ label: String(item.label || item.prompt).slice(0, 80), prompt: String(item.prompt).slice(0, 300) })),
      sessionId, executionTime: payload.executionTime, tokenUsage: payload.tokenUsage, traceId: trace
    }, audit);
  } catch (error) {
    if (abort.signal.aborted || res.destroyed) return;
    loggerService.addLog('ERROR', 'Integration Chat', error.message, { clientId: client.client_id, traceId: trace });
    try {
      loggerService.addChatAudit(question, null, null, provider || aiProviderManager.getActiveProvider(), Date.now() - started, 'ERROR', error.message, { ...auditPayload, errorCode: error.code || null });
    } catch (_) { /* the error response still goes out */ }
    if (streaming) { send('error', { status: 'error', message: GENERIC_ERROR, traceId: trace }); res.end(); return; }
    problem.problem(res, 502, { type: 'urn:knowledgehub:problem:ai-unavailable', title: GENERIC_ERROR, message: GENERIC_ERROR, traceId: trace });
  }
}

async function feedback(req, res, { client, claims }, body, deps) {
  if (!['like', 'dislike'].includes(body.rating)) throw fail(400, 'Đánh giá không hợp lệ.');
  const run = await ownRun(body.auditId, client, claims);
  if (!run) throw fail(404, 'Không tìm thấy câu trả lời để đánh giá.');
  const saved = deps.loggerService.addChatFeedback(run.id, body.rating, { providerId: run.requestPayload?.providerId || null, model: run.modelName || null });
  problem.json(res, 200, { status: 'success', rating: saved.rating });
}

// CloudEvents 1.0 structured mode (application/cloudevents+json).
async function event(req, res, { client, claims }, body) {
  const data = body.data;
  if (body.specversion !== '1.0' || body.type !== 'kh.action.executed' || typeof body.id !== 'string' || !body.id || body.id.length > 200
    || typeof body.source !== 'string' || body.source.length > 500 || !data || typeof data !== 'object') {
    throw fail(400, 'Sự kiện phải theo CloudEvents 1.0, type "kh.action.executed".');
  }
  if (!['ok', 'forbidden', 'invalid', 'failed', 'cancelled'].includes(data.status)) throw fail(400, 'data.status không hợp lệ.');
  const run = await ownRun(body.subject, client, claims);
  const offered = run?.requestPayload?.actions || [];
  const match = offered.find(item => item.id === data.action && JSON.stringify(item.params) === JSON.stringify(data.params ?? item.params));
  if (!run || !match) throw fail(404, 'Không tìm thấy thao tác đã đề xuất trong câu trả lời này.');
  events.add({ clientId: client.client_id, subject: claims.sub, auditId: run.id, eventId: body.id, action: match.id, params: match.params, status: data.status, traceId: traceId(req) });
  problem.json(res, 202, { status: 'accepted' });
}

// A file (Excel/CSV/PDF) made for this user's answer. The file belongs to the principal that
// produced it (governance/artifacts): another user of the same client, or an expired file, is a 404.
async function exportFile(req, res, { client, claims }, body) {
  const path = require('node:path');
  const filename = typeof body.filename === 'string' ? body.filename : '';
  const type = EXPORT_TYPES[path.extname(filename).toLowerCase()];
  if (!filename || filename.length > 200 || path.basename(filename) !== filename || !type) throw fail(400, 'Tên file không hợp lệ.');
  const governance = require('../governance/context');
  governance.setPrincipal(principalFor(client, claims));
  await governance.refresh();
  try { require('../governance/artifacts').authorize(filename); }
  catch { throw fail(404, 'Không tìm thấy file hoặc quyền tải đã hết hạn.'); }
  const filePath = path.join(require('../utils/export_paths').getExportsDirectory(), filename);
  const stats = await require('node:fs').promises.stat(filePath).catch(() => null);
  if (!stats?.isFile()) throw fail(404, 'Không tìm thấy file hoặc quyền tải đã hết hạn.');
  if (stats.size > EXPORT_MAX_BYTES) throw fail(413, 'File vượt giới hạn tải.');
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stats.size, 'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` });
  res.end(await require('node:fs').promises.readFile(filePath));
}

// OpenAPI 3.1 description of this API (docs/integration/openapi.json), public. The server list is
// this server's configured address, so the document always describes the server serving it.
let openApiCache = null;
function openApi(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { problem.problem(res, 405, { title: 'Chỉ nhận GET.' }, { Allow: 'GET, HEAD' }); return; }
  if (!openApiCache) openApiCache = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../docs/integration/openapi.json'), 'utf8');
  const document = JSON.parse(openApiCache);
  const base = config.publicBase();
  if (base) document.servers = [{ url: base }];
  const body = JSON.stringify(document);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handle(req, res, deps) {
  if (req.khPrefixed) return false;
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (!pathname.startsWith(PREFIX)) return false;
  const name = pathname.slice(PREFIX.length);
  if (name === 'openapi.json') { openApi(req, res); return true; }
  const scope = ROUTES[name];
  cors(req, res);
  if (!scope) { problem.problem(res, 404, { title: 'Không tìm thấy.' }); return true; }
  if (req.method === 'OPTIONS') {
    if (!res.getHeader('Access-Control-Allow-Origin')) { res.writeHead(403); res.end(); return true; }
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, traceparent', 'Access-Control-Max-Age': '600' });
    res.end();
    return true;
  }
  if (req.method !== 'POST') { problem.problem(res, 405, { title: 'Chỉ nhận POST.' }, { Allow: 'POST, OPTIONS' }); return true; }
  try {
    const ip = config.clientIp(req);
    hit(`ip:${ip}`, limits.get(null, 'per_ip_per_minute'), 60000);
    const verified = authenticate(req, res, scope);
    if (!verified) return true;
    const { client, claims } = verified;
    hit(`client:${client.client_id}`, limits.get(client, 'per_client_per_minute'), 60000);
    if (name === 'chat') hit(`user:${client.client_id}:${claims.sub}`, limits.get(client, 'per_user_per_minute'), 60000);
    const type = String(req.headers['content-type'] || '');
    const expected = name === 'events' ? /^application\/(cloudevents\+)?json(\s*;|$)/i : /^application\/json(\s*;|$)/i;
    if (!expected.test(type)) throw fail(415, 'Content-Type không được hỗ trợ.');
    const body = await readJson(req);
    if (name === 'chat') await chat(req, res, verified, body, deps);
    else if (name === 'feedback') await feedback(req, res, verified, body, deps);
    else if (name === 'export') await exportFile(req, res, verified, body);
    else await event(req, res, verified, body);
  } catch (error) {
    if (!error.status) {
      // Unexpected failure: full detail in the server log, a generic message to the caller.
      require('../services/logger_service').addLog('ERROR', 'Integration API', error.message, { path: pathname, stack: String(error.stack || '').split('\n').slice(0, 5).join('\n') });
      problem.problem(res, 500, { type: 'urn:knowledgehub:problem:internal', title: GENERIC_ERROR, message: GENERIC_ERROR });
      return true;
    }
    problem.problem(res, error.status, { type: error.extra?.type || 'about:blank', title: error.message, message: error.message }, error.extra?.headers || {});
  }
  return true;
}

function resetForTests() { counter.reset(); }

module.exports = { handle, resetForTests, dataAllowed, principalFor };
