'use strict';
// One SQLite file per attached workbook. Each sheet is stored as a raw grid (original row number and
// one typed column per sheet column). Table layouts are only metadata, so correcting a misread header
// later never rewrites any data.
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { readWorkbook, identifier } = require('./workbook_reader');

const STORE_VERSION = 1;
const INSERT_BATCH = 5000;

function writeSheet(db, sheet, index) {
  const rawTable = `raw_${index}`;
  const columns = Array.from({ length: sheet.columnCount }, (_, column) => `c${column}`);
  // Columns are declared without a type on purpose: any declared type would coerce 00123 to 123.
  db.exec(`CREATE TABLE ${rawTable} (_row INTEGER PRIMARY KEY${columns.map(column => `, ${column}`).join('')})`);
  if (!sheet.rows.length) return rawTable;
  const insert = db.prepare(`INSERT INTO ${rawTable} VALUES (${new Array(columns.length + 1).fill('?').join(',')})`);
  const values = new Array(columns.length + 1);
  for (const row of sheet.rows) {
    values[0] = row.index + 1;
    for (let column = 0; column < columns.length; column++) {
      const value = row.cells[column] ?? null;
      // Whole numbers go in as integers, otherwise SQLite would show 123 as 123.0 when read as text.
      values[column + 1] = Number.isSafeInteger(value) ? BigInt(value) : value;
    }
    insert.run(...values);
  }
  return rawTable;
}
const oneBased = layout => ({ ...layout,
  headerRows: layout.headerRows.map(row => row + 1),
  firstRow: layout.firstRow === null ? null : layout.firstRow + 1,
  lastRow: layout.lastRow === null ? null : layout.lastRow + 1 });

function metaFor(sheet, index, rawTable, tableName) {
  return { index, name: sheet.name, tableName, rawTable, hidden: sheet.hidden, rowCount: sheet.rows.length, columnCount: sheet.columnCount,
    merges: sheet.merges.slice(0, 2000).map(({ s, e }) => ({ fromRow: s.r + 1, toRow: e.r + 1, fromColumn: s.c, toColumn: e.c })), mergeCount: sheet.merges.length,
    hiddenRows: sheet.hiddenRows, hiddenColumns: sheet.hiddenColumns, hasFilter: sheet.hasFilter,
    errorCells: sheet.errorCells, formulasWithoutValue: sheet.formulasWithoutValue, columnsCut: Boolean(sheet.columnsCut),
    layout: oneBased(sheet.layout) };
}

// Builds into a temporary file and renames it, so a killed process never leaves half a store behind.
function build(bytes, { kind, name, sha256, target, limits }) {
  const sheets = readWorkbook(bytes, kind, name, limits);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.rmSync(temporary, { force: true });
  const db = new DatabaseSync(temporary);
  try {
    db.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN');
    db.exec('CREATE TABLE _meta (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)');
    const taken = new Set();
    const meta = sheets.map((sheet, index) => metaFor(sheet, index, writeSheet(db, sheet, index), identifier(sheet.name, `sheet_${index + 1}`, taken)));
    db.prepare('INSERT INTO _meta VALUES (1, ?)').run(JSON.stringify({ storeVersion: STORE_VERSION, name, kind, sha256, sheets: meta }));
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  db.close();
  fs.renameSync(temporary, target);
  return summary(target);
}
function readMeta(db, schema = 'main') {
  return JSON.parse(db.prepare(`SELECT json FROM ${schema}._meta WHERE id = 1`).get().json);
}
function summary(target) {
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    const meta = readMeta(db);
    return { name: meta.name, sha256: meta.sha256, storeVersion: meta.storeVersion, sheets: meta.sheets.map(({ name, tableName, rowCount, columnCount }) => ({ name, tableName, rowCount, columnCount })) };
  } finally { db.close(); }
}
function isCurrent(target, sha256) {
  try { const stored = summary(target); return stored.storeVersion === STORE_VERSION && stored.sha256 === sha256; }
  catch { return false; }
}

module.exports = { build, summary, isCurrent, readMeta, STORE_VERSION, INSERT_BATCH };
