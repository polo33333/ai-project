'use strict';

// 29/12/2026: "npm start" started PostgreSQL and Qdrant but never the web search container.
const test = require('node:test');
const assert = require('node:assert/strict');
const child = require('node:child_process');
const file = require.resolve('../scripts/start');

// docker: (args) → whether the command succeeds; answers: whether the instance replies, call by call.
async function start(t, { env = {}, docker = () => true, answers = [], timeout = 3000 }) {
  for (const [name, value] of Object.entries({ WEB_SEARCH_PROVIDER: 'searxng', WEB_SEARCH_ENDPOINT: 'http://localhost:8080', ...env })) {
    const saved = process.env[name];
    process.env[name] = value;
    t.after(() => { saved === undefined ? delete process.env[name] : process.env[name] = saved; });
  }
  const commands = [], asked = [], said = [], pending = [...answers];
  t.mock.method(child, 'spawnSync', (command, args) => { assert.equal(command, 'docker'); commands.push(args.join(' ')); return { status: docker(args) ? 0 : 1 }; });
  t.mock.method(globalThis, 'fetch', async url => { asked.push(String(url)); if (!(pending.length > 1 ? pending.shift() : pending[0])) throw new Error('refused'); return { ok: true }; });
  for (const level of ['log', 'warn']) t.mock.method(console, level, text => said.push(text));
  delete require.cache[file]; // start.js takes spawnSync when it is loaded
  t.after(() => { delete require.cache[file]; });
  await require(file).ensureSearxng({ timeout });
  return { commands, asked, said: said.join('\n') };
}

test('a stopped container is started and waited for', async t => {
  const { commands, asked, said } = await start(t, { answers: [false, true] });
  assert.ok(commands.includes('start knowledgehub-searxng'));
  assert.ok(!commands.some(command => command.startsWith('compose')));
  assert.ok(asked.every(url => url === 'http://localhost:8080/healthz'));
  assert.match(said, /\[OK\] SearXNG is ready/);
});

test('a missing container is created from the compose file, without the other services', async t => {
  const { commands } = await start(t, { answers: [false, true], docker: args => args[0] !== 'container' });
  assert.match(commands.at(-1), /^compose .*compose\.docker\.yml.* up -d --no-deps searxng$/);
});

test('a running instance, another provider or a remote address leaves Docker alone', async t => {
  assert.deepEqual((await start(t, { answers: [true] })).commands, []);
  const other = await start(t, { env: { WEB_SEARCH_PROVIDER: 'brave' }, answers: [false] });
  assert.deepEqual([other.commands, other.asked], [[], []]);
  const remote = await start(t, { env: { WEB_SEARCH_ENDPOINT: 'https://search.example.com' }, answers: [false] });
  assert.deepEqual(remote.commands, []);
  assert.match(remote.said, /unavailable \(no answer from https:\/\/search\.example\.com\)/);
});

test('web search that cannot start never stops the application', async t => {
  const failed = await start(t, { answers: [false], docker: args => args[0] !== 'start' });
  assert.match(failed.said, /cannot start its container\)\. Continuing/);
  const silent = await start(t, { answers: [false], timeout: 10 });
  assert.match(silent.said, /did not become ready[^]*Continuing/);
  assert.match((await start(t, { env: { WEB_SEARCH_ENDPOINT: '' }, answers: [false] })).said, /WEB_SEARCH_ENDPOINT is not set/);
});
