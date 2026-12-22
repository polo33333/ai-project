'use strict';

// Code scan for ADR 0001 (one door for model calls). It fails when a new file reaches a model
// around the gateway. The exception lists below may only shrink: each entry moves to llm/ in
// Phase 4 (src/backend/llm/purposes.js DIRECT_CALLERS).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const backend = path.join(__dirname, '../src/backend');
const files = (function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
})(backend).map(full => ({ name: path.relative(backend, full).replace(/\\/g, '/'), text: fs.readFileSync(full, 'utf8') }));

const inside = (name, ...dirs) => dirs.some(dir => name.startsWith(dir));
const using = pattern => files.filter(file => pattern.test(file.text)).map(file => file.name).sort();

test('protocol adapters are reached only through the gateway', () => {
  // Nothing outside llm/ may require its protocol adapters.
  assert.deepEqual(using(/require\([^)]*llm\/adapters/).filter(name => !inside(name, 'llm/')), []);
  // Phase 8 removed the older adapters: assistant/adapters is only the door to the gateway.
  assert.deepEqual(files.filter(file => inside(file.name, 'assistant/adapters/')).map(file => file.name), ['assistant/adapters/index.js']);
  assert.deepEqual(using(/require\([^)]*adapters\/(openai|openai_chat|openai_responses|gemini|anthropic|ollama|sse)['"]/).filter(name => !inside(name, 'llm/')), []);
});

test('no new file calls a model generation endpoint with its own fetch', () => {
  const generation = /fetch\([^)]*(\/chat\/completions|\/api\/generate|\/api\/chat|generateContent|\/v1\/messages|\/responses\b)|fetch\(\s*geminiUrl/;
  // Phase 8 removed text2sql_agent's own HTTP calls, the last exception.
  assert.deepEqual(using(generation).filter(name => !inside(name, 'llm/')), []);
});

test('every file that calls dispatchToProvider is a known caller', () => {
  // Phase 4 moved the seven direct callers and text2sql_agent to llm.dispatch(purpose, ...):
  // only core.js (the harness's own path) still calls dispatchToProvider.
  const known = new Set(['assistant/core.js']);
  const callers = using(/dispatchToProvider\s*\(|\bdispatchToProvider\b\s*[,}]/).filter(name => !inside(name, 'assistant/adapters/', 'llm/'));
  assert.deepEqual(callers.filter(name => !known.has(name)), [], 'a new direct caller: route it through llm.dispatch(purpose, ...) instead');
});

test('each former direct caller names its purpose at the gateway door', () => {
  const { DIRECT_CALLERS, PURPOSES } = require('../src/backend/llm/purposes');
  const byName = Object.fromEntries(files.map(file => [file.name, file.text]));
  for (const caller of DIRECT_CALLERS) {
    assert.ok(PURPOSES[caller.purpose], caller.purpose);
    // The spreadsheet agent gets its model calls from attachment_processing (callModel).
    const file = caller.file === 'services/sheets/sheet_agent.js' ? 'services/attachment_processing.js' : caller.file;
    assert.ok(byName[file].includes(`'${caller.purpose}'`) && /require\('\.\.?\/(?:\.\.\/)?llm'\)\.dispatch\(/.test(byName[file]), `${caller.file} calls llm.dispatch('${caller.purpose}', ...)`);
  }
});
