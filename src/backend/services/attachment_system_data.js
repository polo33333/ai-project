'use strict';
// Bridge from the attachment agents to the system's own data. A lookup is a plain question
// that goes through the same governed chat pipeline as a typed question: the signed-in
// account's permissions, the SQL guard, the AI-sharing policy for the model that will read
// the rows, and the usage quota all apply. The file never reaches the SQL source; only the
// question does, and only when the user asked to compare with or look up system data.
const crypto = require('node:crypto');

const MAX_LOOKUPS = 4;
const fail = (code, message) => Object.assign(new Error(message), { code });

const SYSTEM_WORDS = /\b(?:he thong|co so du lieu|csdl|database|sql server|ipms|phan mem|tra cuu|du lieu (?:noi bo|cong ty|goc|quan ly|hien co|dang luu))\b/;
// The user asks for it in words, or agrees right after the assistant offered it.
function requested(question, history = []) {
  const normalize = require('../utils/lexical_normalize');
  if (SYSTEM_WORDS.test(normalize(question))) return true;
  const previous = [...history].reverse().find(item => item?.role === 'assistant');
  return Boolean(previous) && SYSTEM_WORDS.test(normalize(previous.content))
    && /^\s*(có|ok|okay|đồng ý|được|yes|ừ|uh)(?![\p{L}\p{N}])/iu.test(String(question));
}

function cell(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, value.getUTCHours() || value.getUTCMinutes() ? 19 : 10);
  if (['number', 'string', 'boolean'].includes(typeof value)) return value;
  return String(value);
}

// account: the signed-in account. chat: the core chat function (injected for tests).
function create({ account, permissions = [], dbSourceId = null, chat = null, onLookup = null } = {}) {
  if (!account?.id) return null;
  let lookups = 0;
  return async function systemData(question, { providerId = null, signal = null } = {}) {
    const asked = String(question || '').trim().slice(0, 1000);
    if (!asked) throw fail('SYSTEM_DATA_BAD_QUESTION', 'Thiếu câu hỏi tra cứu dữ liệu hệ thống.');
    if (++lookups > MAX_LOOKUPS) throw fail('SYSTEM_DATA_LIMIT', `Mỗi lượt chỉ tra cứu dữ liệu hệ thống tối đa ${MAX_LOOKUPS} lần. Hãy dùng các bảng đã nạp.`);
    const { memoryService } = require('../memory');
    // Its own short-lived conversation: a lookup never inherits filters from the chat, and
    // nothing of it is written to the user's conversation memory.
    const session = memoryService.normalizeSessionId(`attachment-${crypto.randomUUID()}`);
    const run = chat || ((text, options) => require('../assistant').core.chat(text, options));
    const result = await run(asked, { providerId, history: [], memoryService: memoryService.requestView({ sessionId: session, accountId: account.id, question: asked, history: [] }),
      useTools: true, dataOnly: true, fullRows: true, knowledgeSearchEnabled: false, knowledgeSourceIds: [], dbSourceId, webSearch: false,
      permissions, session: { id: session, accountId: account.id, tenantId: account.tenantId }, signal });
    const execution = (result.sqlExecutions || []).at(-1) || null;
    const source = [...(result.toolCalls || [])].reverse().find(call => ['execute_sql_query', 'query_sql_metric'].includes(call.toolName) && call.success);
    const rows = (execution?.rows || []).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, cell(value)])));
    const answer = { ok: result.success !== false, status: result.completionStatus || null, reply: String(result.replyText || result.error || '').slice(0, 2000),
      columns: rows.length ? Object.keys(rows[0]) : [], rows, rowCount: rows.length, hasMore: Boolean(source?.result?.hasMore) };
    onLookup?.({ question: asked, rowCount: answer.rowCount, status: answer.status, ok: answer.ok });
    return answer;
  };
}

module.exports = { create, requested, MAX_LOOKUPS };
