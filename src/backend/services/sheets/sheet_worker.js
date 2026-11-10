'use strict';
// Child process entry. It is started with no environment variables and restricted file access, and the
// parent kills it on timeout: SQLite running native code cannot be interrupted from a worker thread.
const fs = require('node:fs');
const store = require('./sheet_store');
const { SheetSession } = require('./sheet_session');

let session = null;
const handlers = {
  ensureStore({ file, target, sha256, kind, name, limits }) {
    if (store.isCurrent(target, sha256)) return store.summary(target);
    return store.build(fs.readFileSync(file), { kind, name, sha256, target, limits });
  },
  open({ stores, limits, replay = [], outputDirectory = null }) {
    session?.close();
    session = new SheetSession({ stores, limits, outputDirectory });
    const failed = [];
    // Rebuilding the tables of an earlier turn is not a new decision, so it is not questioned again.
    session.replaying = true;
    for (const { op, args } of replay) {
      try { session[op](args); } catch (error) { failed.push({ op, message: String(error.message).slice(0, 200) }); }
    }
    session.replaying = false;
    return { failed };
  },
  describe: args => session.describe(args),
  describeTable: ({ table, sampleRows }) => session.describeTable(table, sampleRows),
  inspectRange: args => session.inspectRange(args),
  defineTable: args => session.defineTable(args),
  profileColumn: args => session.profileColumn(args),
  runQuery: args => session.runQuery(args),
  importTable: args => session.importTable(args),
  checkJoin: args => session.checkJoin(args),
  matchCodes: args => session.matchCodes(args),
  matchKeyName: args => session.matchKeyName(args),
  createOutputFile: args => session.createOutputFile(args),
  fillWorkbook: args => session.fillWorkbook(args)
};

process.on('message', ({ id, op, args }) => {
  try {
    const handler = handlers[op];
    if (!handler) throw Object.assign(new Error(`Thao tác không hợp lệ: ${op}`), { code: 'SHEET_BAD_OPERATION' });
    process.send({ id, ok: true, result: handler(args) });
  } catch (error) {
    process.send({ id, ok: false, error: { code: error.code || 'SHEET_ERROR', message: String(error.message || error).slice(0, 3000) } });
  }
});
process.send({ ready: true });
