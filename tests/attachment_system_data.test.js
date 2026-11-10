'use strict';
// System data for attached files: the bridge to the governed chat pipeline, the working table it
// becomes in a spreadsheet session, and the rule that it joins only when the user asks for it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const bridge = require('../src/backend/services/attachment_system_data');
const { ensureStores, SheetSessionClient } = require('../src/backend/services/sheets/sheet_runner');
const { runSheetAgent, scopeFooter } = require('../src/backend/services/sheets/sheet_agent');
const { xlsx } = require('./helpers/sheet_fixtures');

test('system data is requested only in the user\'s words or by agreeing to the offer', () => {
  assert.equal(bridge.requested('Đối chiếu file này với dữ liệu hệ thống'), true);
  assert.equal(bridge.requested('tra cứu các mã khách hàng trong tệp'), true);
  assert.equal(bridge.requested('So sánh với CSDL IPMS giúp tôi'), true);
  assert.equal(bridge.requested('Đối chiếu sheet mua vào với sheet bán ra'), false);
  assert.equal(bridge.requested('tóm tắt tệp này'), false);
  assert.equal(bridge.requested('có', [{ role: 'assistant', content: 'Bạn có muốn đối chiếu với dữ liệu hệ thống không?' }]), true);
  assert.equal(bridge.requested('có', [{ role: 'assistant', content: 'Bạn có muốn ghi đè không?' }]), false);
});

test('a lookup runs as the account, data only, in its own conversation, and is limited per turn', async () => {
  assert.equal(bridge.create({ account: null }), null);
  const seen = [], logged = [];
  const chat = async (question, options) => {
    seen.push({ question, options });
    return { success: true, completionStatus: 'SUCCESS', replyText: 'Đã tra cứu được 2 bản ghi.',
      sqlExecutions: [{ rows: [{ 'Mã khách hàng': 'KA0021', Ngày: new Date('2024-02-01T00:00:00Z'), 'Tiền': 6652704 }, { 'Mã khách hàng': 'x001', Ngày: null, 'Tiền': 10 }] }],
      toolCalls: [{ toolName: 'execute_sql_query', success: true, result: { hasMore: true } }] };
  };
  const lookup = bridge.create({ account: { id: 'a1', tenantId: 't1' }, permissions: ['sql:read'], dbSourceId: 'db1', chat, onLookup: event => logged.push(event) });
  const data = await lookup('Danh sách khách hàng', { providerId: 'p1' });
  assert.deepEqual([data.ok, data.rowCount, data.hasMore, data.columns], [true, 2, true, ['Mã khách hàng', 'Ngày', 'Tiền']]);
  assert.equal(data.rows[0]['Ngày'], '2024-02-01');
  const { options } = seen[0];
  assert.deepEqual([options.dataOnly, options.fullRows, options.knowledgeSearchEnabled, options.webSearch, options.providerId, options.dbSourceId], [true, true, false, false, 'p1', 'db1']);
  assert.deepEqual([options.permissions, options.session.accountId, options.history], [['sql:read'], 'a1', []]);
  assert.match(options.session.id, /attachment/);
  assert.deepEqual(logged, [{ question: 'Danh sách khách hàng', rowCount: 2, status: 'SUCCESS', ok: true }]);
  for (let index = 1; index < bridge.MAX_LOOKUPS; index++) await lookup('thêm');
  await assert.rejects(() => lookup('quá giới hạn'), { code: 'SYSTEM_DATA_LIMIT' });
  await assert.rejects(() => bridge.create({ account: { id: 'a1' }, chat })(' '), { code: 'SYSTEM_DATA_BAD_QUESTION' });
});

async function session(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet system '));
  const bytes = xlsx({ 'Khách hàng': [['Mã KH', 'Tên trong tệp'], ['KA0021', 'Honoroad'], ['ZZ999', 'Không có trong hệ thống']] });
  const id = crypto.randomUUID(), storedName = `${id}.xlsx`;
  fs.writeFileSync(path.join(directory, storedName), bytes);
  const stores = await ensureStores([{ id, name: 'kh.xlsx', storedName, directory, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }]);
  const client = new SheetSessionClient({ stores, directories: [directory] });
  t.after(async () => { await client.close(); fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  return client;
}
const toolCall = (name, args) => ({ content: null, tool_calls: [{ id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const provider = { id: 'p1', model: 'm', supportsToolCalling: true };

test('the spreadsheet agent loads system rows as a working table and joins them with the file', async t => {
  const client = await session(t);
  const [sheet] = (await client.describe()).tables;
  const asked = [];
  const systemData = async (question, options) => { asked.push({ question, options });
    return { ok: true, reply: 'Danh sách khách hàng.', columns: ['Mã khách hàng', 'Tên khách hàng'], rows: [{ 'Mã khách hàng': 'KA0021', 'Tên khách hàng': 'HONOROAD' }, { 'Mã khách hàng': 'DC6011', 'Tên khách hàng': 'Long Giang' }], rowCount: 2, hasMore: false }; };
  const offered = [];
  const script = [
    () => toolCall('load_system_data', { question: 'Danh sách khách hàng gồm mã và tên', saveAs: 'kh_he_thong' }),
    messages => { const result = JSON.parse(messages.at(-1).content).result;
      return toolCall('run_query', { sql: `SELECT f.${sheet.columns[0].name} AS ma, h.${result.columns[1].name} AS ten FROM ${sheet.table} f LEFT JOIN kh_he_thong h ON h.${result.columns[0].name} = f.${sheet.columns[0].name} ORDER BY ma` }); },
    () => ({ content: 'KA0021 có trong hệ thống, ZZ999 không có.' })
  ];
  let step = 0;
  const result = await runSheetAgent({ session: client, question: 'Đối chiếu mã khách hàng trong tệp với dữ liệu hệ thống', provider, systemData,
    callModel: async (model, messages, tools) => { offered.push(tools.map(tool => tool.function?.name || tool.name)); return script[step++](messages); } });
  assert.ok(offered[0].includes('load_system_data'));
  assert.deepEqual([asked[0].question, asked[0].options.providerId], ['Danh sách khách hàng gồm mã và tên', 'p1']);
  const [loaded, joined] = result.log;
  assert.deepEqual([loaded.tool, loaded.ok, loaded.rowCount, loaded.savedAs], ['load_system_data', true, 2, 'kh_he_thong']);
  assert.deepEqual([joined.ok, joined.rowCount], [true, 2]);
  assert.equal(client.log.length, 0, 'system rows are not logged for replay');
  assert.match(scopeFooter({ log: result.log, tables: result.tables, outputs: [], stopReason: result.stopReason }), /Đã lấy dữ liệu từ hệ thống 1 lần \(2 dòng\)/);
});

test('without a governed lookup the tool is not offered at all', async t => {
  const client = await session(t);
  let tools;
  await runSheetAgent({ session: client, question: 'Đối chiếu với dữ liệu hệ thống', provider,
    callModel: async (model, messages, offered) => { tools = offered.map(tool => tool.function?.name || tool.name); return { content: 'Xong.' }; } });
  assert.ok(tools.length > 5 && !tools.includes('load_system_data'));
});

test('the upload route loads the stores a chat turn needs: memory, library and the data catalog', () => {
  const files = require('../src/backend/storage/request_stores').requestStores({ method: 'POST', url: '/api/chat/attachments' });
  for (const file of ['ai_providers.json', 'tool_settings.json', 'conversation_memory.json', 'library.json', 'dictionary.json', 'db_sources.json', 'accounts.json'])
    assert.ok(files.includes(file), file);
  assert.ok(!files.includes('chat_history.json'));
});
