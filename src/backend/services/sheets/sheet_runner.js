'use strict';
// Parent-side handle on the isolated child process: starts it, enforces time limits, and restores the
// working tables when a killed child has to be replaced.
const { fork } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const WORKER = path.join(__dirname, 'sheet_worker.js');
const number = (name, fallback) => { const value = Number(process.env[name]); return Number.isFinite(value) && value > 0 ? value : fallback; };
const config = () => ({
  maxRows: number('CHAT_SHEET_MAX_ROWS', 500000), maxCells: number('CHAT_SHEET_MAX_CELLS', 10000000),
  queryTimeoutMs: number('CHAT_SHEET_QUERY_TIMEOUT_MS', 30000), loadTimeoutMs: number('CHAT_SHEET_LOAD_TIMEOUT_MS', 120000),
  memoryMb: number('CHAT_SHEET_MEMORY_MB', 1024), tempMb: number('CHAT_SHEET_TEMP_MB', 1024), maxWorkers: number('CHAT_SHEET_MAX_WORKERS', 2) });
const fail = (code, message) => Object.assign(new Error(message), { code });

let running = 0;
const waiting = [];
function acquire(signal) {
  if (signal?.aborted) return Promise.reject(fail('SHEET_CANCELLED', 'Đã hủy.'));
  if (running < config().maxWorkers) { running++; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const entry = { resolve };
    waiting.push(entry);
    signal?.addEventListener('abort', () => {
      const position = waiting.indexOf(entry);
      if (position >= 0) { waiting.splice(position, 1); reject(fail('SHEET_CANCELLED', 'Đã hủy.')); }
    }, { once: true });
  });
}
function release() {
  const next = waiting.shift();
  if (next) next.resolve(); else running--;
}
function packageDirectory(name) {
  const marker = `${path.sep}node_modules${path.sep}${name}${path.sep}`;
  const resolved = require.resolve(name === 'csv-parse' ? 'csv-parse/sync' : name);
  const at = resolved.lastIndexOf(marker);
  return at < 0 ? path.dirname(resolved) : resolved.slice(0, at + marker.length - 1);
}
const within = directory => `${path.resolve(directory)}${path.sep}*`;
function permissions({ read = [], write = [] }) {
  const readable = [__dirname, packageDirectory('xlsx'), packageDirectory('csv-parse'), ...read];
  return ['--permission', ...new Set(readable.map(directory => `--allow-fs-read=${within(directory)}`)), ...new Set(write.map(directory => `--allow-fs-write=${within(directory)}`))];
}
function start({ read, write, memoryMb }) {
  const temp = os.tmpdir();
  // No inherited environment: the child must never see API keys or database passwords.
  const child = fork(WORKER, [], { env: { TMP: temp, TEMP: temp, TMPDIR: temp, SQLITE_TMPDIR: temp, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    execArgv: ['--disable-warning=ExperimentalWarning', `--max-old-space-size=${memoryMb}`, ...permissions({ read, write })], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'json' });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-2000); });
  child.startupErrors = () => errors;
  return child;
}

class SheetWorker {
  constructor({ read = [], write = [], signal, memoryMb = config().memoryMb, timeoutMs = config().queryTimeoutMs }) {
    Object.assign(this, { read, write, signal, memoryMb, timeoutMs, child: null, nextId: 1, pending: new Map(), closed: false, held: false });
    this.onAbort = () => { this.killChild(fail('SHEET_CANCELLED', 'Đã hủy.')); };
    signal?.addEventListener('abort', this.onAbort);
  }
  async ensureChild() {
    if (this.closed) throw fail('SHEET_CLOSED', 'Phiên xử lý đã đóng.');
    if (this.signal?.aborted) throw fail('SHEET_CANCELLED', 'Đã hủy.');
    if (this.child) return false;
    if (!this.held) { await acquire(this.signal); this.held = true; }
    const child = start({ read: this.read, write: this.write, memoryMb: this.memoryMb });
    this.child = child;
    await new Promise((resolve, reject) => {
      const onExit = code => {
        if (this.child === child) this.child = null;
        reject(fail('SHEET_WORKER_FAILED', `Không khởi động được bộ xử lý (${code}): ${child.startupErrors().slice(0, 300)}`));
      };
      child.once('message', () => { child.removeListener('exit', onExit); resolve(); });
      child.once('error', reject);
      child.once('exit', onExit);
    });
    child.on('message', message => {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.ok) waiter.resolve(message.result);
      else waiter.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    });
    child.on('exit', (code, signal) => {
      // A child killed on purpose exits later, when its replacement may already be working.
      if (this.child !== child) return;
      this.child = null;
      console.error('[Sheets] Worker exited:', code ?? signal, child.startupErrors().slice(-500));
      this.rejectAll(fail('SHEET_WORKER_CRASHED', 'Bộ xử lý dừng đột ngột, có thể do truy vấn dùng quá nhiều bộ nhớ. Hãy thu hẹp truy vấn.'));
    });
    return true;
  }
  rejectAll(error) {
    for (const [id, waiter] of this.pending) { clearTimeout(waiter.timer); this.pending.delete(id); waiter.reject(error); }
  }
  killChild(error) {
    const child = this.child;
    this.child = null;
    this.rejectAll(error);
    if (child) {
      this.lastExit = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGKILL');
    }
  }
  send(op, args, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.killChild(fail('SHEET_TIMEOUT', `Thao tác vượt quá ${Math.round(timeoutMs / 1000)} giây và đã bị dừng. Hãy thu hẹp truy vấn hoặc kiểm tra điều kiện nối.`)), timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.send({ id, op, args });
    });
  }
  async call(op, args, { timeoutMs = this.timeoutMs } = {}) {
    await this.ensureChild();
    return this.send(op, args, timeoutMs);
  }
  // Resolves once the child has really exited, so its files can be removed right after.
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener('abort', this.onAbort);
    this.killChild(fail('SHEET_CLOSED', 'Phiên xử lý đã đóng.'));
    await this.lastExit;
    if (this.held) { this.held = false; release(); }
  }
}

const storePath = file => path.join(file.directory, `${file.id}.tables.sqlite`);
const kindOf = file => path.extname(file.storedName).slice(1).toUpperCase();
const isTabular = file => ['XLSX', 'CSV'].includes(kindOf(file));

// Builds any missing store. Write access covers only the folders that hold these files.
async function ensureStores(files, { signal } = {}) {
  const settings = config();
  const directories = [...new Set(files.map(file => file.directory))];
  const worker = new SheetWorker({ read: directories, write: directories, signal, timeoutMs: settings.loadTimeoutMs });
  try {
    const stores = [];
    for (const file of files) {
      const summary = await worker.call('ensureStore', { file: path.join(file.directory, file.storedName), target: storePath(file), sha256: file.sha256,
        kind: kindOf(file), name: file.name, limits: { maxRows: settings.maxRows, maxCells: settings.maxCells } });
      stores.push({ fileId: file.id, path: storePath(file), file: path.join(file.directory, file.storedName), name: file.name, summary });
    }
    return stores;
  } finally { await worker.close(); }
}

// A working session on the stores. Successful state changes are logged so a replacement child, or a
// later turn of the conversation, can rebuild the working tables without storing any more data.
class SheetSessionClient {
  constructor({ stores, directories, signal, replay = [], outputDirectory = null }) {
    const settings = config();
    Object.assign(this, { stores, log: [...replay], settings, opened: false, replayFailures: [], outputDirectory });
    this.worker = new SheetWorker({ read: directories, write: outputDirectory ? [outputDirectory] : [], signal, timeoutMs: settings.queryTimeoutMs, memoryMb: settings.memoryMb });
  }
  async ready() {
    const fresh = await this.worker.ensureChild();
    if (fresh || !this.opened) {
      const { failed } = await this.worker.send('open', { stores: this.stores.map(({ path: storeFile, file, name }) => ({ path: storeFile, file, name })), limits: { tempMb: this.settings.tempMb }, replay: this.log, outputDirectory: this.outputDirectory }, this.settings.loadTimeoutMs);
      this.opened = true;
      if (failed.length) this.replayFailures.push(...failed);
    }
  }
  async request(op, args, { logged = false } = {}) {
    await this.ready();
    const result = await this.worker.send(op, args, this.settings.queryTimeoutMs);
    if (logged) this.log.push({ op, args });
    return result;
  }
  describe(args) { return this.request('describe', args); }
  describeTable(table, sampleRows) { return this.request('describeTable', { table, sampleRows }); }
  inspectRange(args) { return this.request('inspectRange', args); }
  defineTable(args) { return this.request('defineTable', args, { logged: true }); }
  profileColumn(args) { return this.request('profileColumn', args); }
  checkJoin(args) { return this.request('checkJoin', args); }
  matchCodes(args) { return this.request('matchCodes', args, { logged: true }); }
  matchKeyName(args) { return this.request('matchKeyName', args, { logged: true }); }
  createOutputFile(args) { return this.request('createOutputFile', args); }
  // Not logged: rows of system data are never written beside the upload, so a later turn loads them again.
  importTable(args) { return this.request('importTable', args); }
  fillWorkbook(args) { return this.request('fillWorkbook', args); }
  runQuery(args) {
    const saved = args.saveAs !== undefined && args.saveAs !== null;
    // Replays do not need a preview, so the log stores only what rebuilds the table.
    return this.request('runQuery', args).then(result => {
      if (saved) this.log.push({ op: 'runQuery', args: { sql: args.sql, saveAs: args.saveAs, previewRows: 0 } });
      return result;
    });
  }
  close() { return this.worker.close(); }
}

module.exports = { SheetWorker, SheetSessionClient, ensureStores, storePath, isTabular, kindOf, config };
