'use strict';
// The step line under "Đang xử lý" is seen by every reader of a chat, embedded pages included.
// It says what is being done, never how many rows were found: that number is business data.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { emitProgress, sanitizeProgressEvent, toolLabel } = require('../src/backend/agent/harness/progress_events');
const { withToolProgress } = require('../src/backend/agent/harness/steps/common');

test('a step event does not carry a number of rows', () => {
  const events = [];
  emitProgress(event => events.push(event), { type: 'tool_end', label: 'Đã lấy dữ liệu từ hệ thống', status: 'done', rowCount: 120, durationMs: 40 });
  assert.equal('rowCount' in events[0], false);
  assert.equal(events[0].durationMs, 40);
  assert.equal('rowCount' in sanitizeProgressEvent({ rowCount: 0 }), false);
  assert.equal(toolLabel('execute_sql_query', 'done', 120), 'Truy vấn dữ liệu hoàn tất');
});

test('a finished query reports its step without the size of its result', async () => {
  const events = [];
  const manager = withToolProgress({ executeTool: async () => ({ success: true, result: { rows: [], rowCount: 120 } }) }, event => events.push(event));
  await manager.executeTool('execute_sql_query', {});
  assert.deepEqual(events.map(event => event.label), ['Đang truy vấn dữ liệu', 'Truy vấn dữ liệu hoàn tất']);
  assert.doesNotMatch(JSON.stringify(events.map(({ timestamp, ...event }) => event)), /120|rowCount/);
});

test('no step message is built from a number of rows or passages', () => {
  const files = fs.readdirSync('src/backend', { recursive: true }).filter(file => file.endsWith('.js')).map(file => path.join('src/backend', file));
  const found = [];
  for (const file of files) for (const call of fs.readFileSync(file, 'utf8').matchAll(/(?:emitProgress|onProgress\?\.)\([^;]*;/g))
    if (/rowCount|rows\.length|relevant\.length\}|\} dòng/.test(call[0])) found.push(`${file}: ${call[0].slice(0, 120)}`);
  assert.deepEqual(found, []);
});
