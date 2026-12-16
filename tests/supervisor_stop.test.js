'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const { stopChild } = require('../scripts/supervisor');

async function fixture(source) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kh-supervisor-test-'));
  const file = path.join(directory, 'child.js');
  await fs.writeFile(file, source);
  return { file, cleanup: () => fs.rm(directory, { recursive: true, force: true }) };
}

const exited = child => new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
const ready = child => new Promise(resolve => child.once('message', message => { if (message === 'ready') resolve(); }));

test('a server that honours the IPC shutdown request exits with code 0 (restore can proceed on Windows)', async () => {
  const { file, cleanup } = await fixture(`
    process.on('message', m => { if (m?.type === 'shutdown') setTimeout(() => process.exit(0), 20); });
    setInterval(() => {}, 1000);
    process.send('ready');
  `);
  try {
    const child = fork(file, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    await ready(child);
    const done = exited(child);
    stopChild(child, 5000);
    assert.deepEqual(await done, { code: 0, signal: null });
  } finally { await cleanup(); }
});

test('a server that ignores the shutdown request is killed after the grace period', async () => {
  const { file, cleanup } = await fixture(`
    process.on('message', () => {});
    setInterval(() => {}, 1000);
    process.send('ready');
  `);
  try {
    const child = fork(file, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    await ready(child);
    const done = exited(child);
    stopChild(child, 200);
    const result = await done;
    assert.equal(result.code, null);
    assert.equal(result.signal, 'SIGKILL');
  } finally { await cleanup(); }
});

test('a child without an IPC channel falls back to kill', async () => {
  const { file, cleanup } = await fixture('setInterval(() => {}, 1000);');
  try {
    const child = spawn(process.execPath, [file], { stdio: 'ignore' });
    await new Promise(resolve => child.once('spawn', resolve));
    const done = exited(child);
    stopChild(child, 5000);
    const result = await done;
    assert.notEqual(result.code, 0);
  } finally { await cleanup(); }
});
