'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../src/backend/assistant/security_guard');

const allowed = [
  'SELECT [Order ID] FROM [Sales Data]',
  'SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)',
  'WITH recent AS (SELECT id FROM orders) SELECT id FROM recent',
  // Words that are only dangerous as statement structure stay usable as data and names.
  "SELECT Name FROM T_Customer WHERE Name = N'Chuyển into sys.objects'",
  "SELECT Name FROM T_Customer WHERE Note LIKE '%waitfor%' -- into",
  'SELECT m.MasterID, m.MasterType FROM M_Master m',
  'SELECT model.Name FROM T_Model model',
  "SELECT Name FROM T_Customer WHERE Name = 'O''Brien [x'"
];
const denied = [
  'SELECT * INTO tmp_x FROM T_Customer',
  'SELECT Name INTO #tmp FROM T_Customer',
  'SELECT * /* x */ INTO [tmp_x] FROM T_Customer',
  "SELECT * FROM T WHERE 1=1 WAITFOR DELAY '0:0:20'",
  'SELECT * FROM sys.objects',
  'SELECT * FROM [sys].[sql_modules]',
  'SELECT * FROM sys . tables',
  'SELECT * FROM INFORMATION_SCHEMA.COLUMNS',
  'SELECT name FROM master..sysdatabases',
  'SELECT name FROM [master].[dbo].[sysobjects]',
  'SELECT * FROM msdb.dbo.backupset',
  "SELECT * FROM OPENQUERY(L, 'select 1')",
  "SELECT * FROM OPENXML(@h, '/r', 1)",
  'SELECT * FROM T WHERE x = xp_dirtree',
  "SELECT * FROM fn_x(sp_helptext)",
  "SELECT Name FROM T_Customer WHERE Name = 'a",
  'SELECT Name FROM T_Customer /* open',
  'SELECT Name FROM [T_Customer',
  'DELETE FROM users',
  'SELECT 1; DROP TABLE users',
  'WITH changed AS (DELETE FROM users OUTPUT deleted.id) SELECT id FROM changed',
  'EXEC sp_who'
];

for (const sql of allowed) test(`allows read-only corpus: ${sql}`, () => {
  const result = guard.validateSqlQuery(sql);
  assert.equal(result.safe, true, result.error);
  assert.match(result.cleanedSql, /SELECT TOP 100/i);
});
for (const sql of denied) test(`rejects unsafe corpus: ${sql}`, () => {
  assert.equal(guard.validateSqlQuery(sql).safe, false);
});
