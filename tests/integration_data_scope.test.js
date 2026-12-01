'use strict';
// Row scope of integration users (kh_data_scope + kh_data_scope_mapping) enforced on the SQL
// statement, and table limits from host entitlements (kh_entitlement_tables).
const test = require('node:test');
const assert = require('node:assert/strict');
const { Parser } = require('node-sql-parser');

process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'integration-data-scope-test-password';

const dataScope = require('../src/backend/integrations/data_scope');

// Same shape as the RFTPMS registration: direct columns, a join through the organization,
// a detail table through its license, a table the host does not limit by ward, catalogs.
const MAPPING = dataScope.normalizeMapping({
  ward: {
    T_Organization: 'WardID', T_BTS: 'WardID', 'dbo.T_Wifi': 'WardID',
    T_TelecomLicense: { via: 'T_Organization', on: 'OrganizationID' },
    T_TLLicenseType: { via: 'T_TelecomLicense', on: 'TelecomLicenseID' },
    T_CableRoute: '*'
  },
  organization: {
    T_Organization: 'OrganizationID', T_BTS: 'OrganizationID', T_TelecomLicense: 'OrganizationID',
    T_TLLicenseType: { via: 'T_TelecomLicense', on: 'TelecomLicenseID' }, T_CableRoute: 'OrganizationID', T_Wifi: '*'
  },
  unscoped: ['M_Master', 'M_Constant']
});
const client = scope => ({ kh_data_scope_mapping: MAPPING, kh_entitlement_tables: { 'Manage_TelecomLicense.View': ['T_TelecomLicense', 'T_TLLicenseType'] }, scope });
const actor = (scope, entitlements = ['*']) => ({ dataRestriction: dataScope.restrictionFor(client(), { kh_data_scope: scope, entitlements }) });
const ward = actor({ ward: [12] });
const parse = sql => new Parser().astify(sql, { database: 'TransactSQL' });

test('mapping is validated: dimensions, names, via chains and unscoped tables', () => {
  assert.deepEqual(MAPPING.ward.T_TelecomLicense, { via: 'T_Organization', on: 'OrganizationID', key: 'OrganizationID' });
  assert.equal(MAPPING.ward.T_Wifi, 'WardID', '"dbo." is dropped from table names');
  const bad = [
    [{}, /ít nhất một chiều/],
    [{ Ward: { T: 'A' } }, /chiều "Ward"/],
    [{ ward: { 'T;DROP': 'A' } }, /tên bảng/],
    [{ ward: { T: 'A]' } }, /tên cột/],
    [{ ward: { T: { via: 'P', on: 'X' } } }, /chưa có ánh xạ/],
    [{ ward: { A: { via: 'B', on: 'X' }, B: { via: 'A', on: 'Y' } } }, /vòng/],
    [{ ward: { M_Master: 'X' }, unscoped: ['M_Master'] }, /unscoped/],
    [{ ward: { T: 5 } }, /tên cột, "\*"/]
  ];
  for (const [value, message] of bad) assert.throws(() => dataScope.normalizeMapping(value), message);
  assert.throws(() => dataScope.normalizeEntitlementTables({ '*': ['T'] }), /không hợp lệ/);
});

test('restriction: no row limit for {}, nothing for an unmapped dimension, tables mapped in every restricted dimension', () => {
  const open = dataScope.restrictionFor(client(), { kh_data_scope: {}, entitlements: ['*'] });
  assert.equal(open.dimensions, null);
  assert.deepEqual(open.allow, ['m_constant', 'm_master', 't_bts', 't_cableroute', 't_organization', 't_telecomlicense', 't_tllicensetype', 't_wifi'], 'a mapped client reads only the tables it names');
  assert.equal(dataScope.restrictionFor({}, { kh_data_scope: {} }).allow, null, 'no mapping, no table limit');
  assert.deepEqual(dataScope.restrictionFor({ kh_hidden_columns: ['T_Organization.PersonalPhone'] }, { kh_data_scope: {} }).hiddenColumns, ['t_organization.personalphone']);
  assert.deepEqual(dataScope.normalizeHiddenColumns(['dbo.T_Organization.PersonalEmail', 'T_Organization.PersonalEmail']), ['T_Organization.PersonalEmail']);
  assert.throws(() => dataScope.normalizeHiddenColumns(['PersonalEmail']), /Bảng\.Cột/);
  assert.equal(dataScope.restrictionFor(client(), { kh_data_scope: { province: [1] } }), null);
  assert.equal(dataScope.restrictionFor({}, { kh_data_scope: { ward: [1] } }), null);
  assert.equal(dataScope.restrictionFor(client(), {}), null, 'missing kh_data_scope = no data');
  const both = dataScope.restrictionFor(client(), { kh_data_scope: { ward: [1], organization: [2] }, entitlements: [] });
  assert.ok(both.allow.includes('t_bts') && both.allow.includes('m_master'));
  assert.deepEqual(both.deny, ['t_telecomlicense', 't_tllicensetype'], 'tables of an entitlement the user lacks');
  assert.deepEqual(dataScope.deniedByEntitlement({ A: ['T1'], B: ['T1', 'T2'] }, ['B']), []);
  assert.deepEqual(dataScope.deniedByEntitlement({ A: ['T1'], B: ['T1', 'T2'] }, undefined), ['t1', 't2'], 'no entitlements claim = closed');
});

test('no restriction leaves the statement unchanged', () => {
  const sql = 'SELECT TOP 5 BTSName FROM dbo.T_BTS';
  assert.equal(dataScope.enforce(sql, null), sql);
  assert.equal(dataScope.enforce(sql, actor({})), sql);
  assert.equal(dataScope.enforce('SELECT Name FROM M_Master', ward), 'SELECT Name FROM M_Master', 'catalog tables need no filter');
  assert.equal(dataScope.enforce('SELECT CableRouteName FROM T_CableRoute', ward), 'SELECT CableRouteName FROM T_CableRoute', '"*" = not limited by ward');
});

test('a mapped table is shadowed by a filtered CTE and "dbo." is removed', () => {
  const sql = dataScope.enforce('SELECT COUNT(*) AS n FROM [dbo].[T_BTS] t0 WHERE t0.StatusID = 1', ward);
  assert.equal(sql, 'WITH T_BTS AS (SELECT s0.* FROM [dbo].[T_BTS] s0 WHERE s0.[WardID] IN (12)) SELECT COUNT(*) AS n FROM [T_BTS] t0 WHERE t0.StatusID = 1');
  assert.doesNotThrow(() => parse(sql));
});

test('joins, subqueries, unions and the statement\'s own CTEs are all covered', () => {
  const sql = dataScope.enforce(`WITH recent AS (SELECT TelecomLicenseID FROM dbo.T_TelecomLicense WHERE ExpiredDate > '2026-01-01')
SELECT o.OrganizationName, (SELECT COUNT(*) FROM T_BTS b WHERE b.OrganizationID = o.OrganizationID) AS bts
FROM dbo.T_Organization o JOIN recent r ON 1 = 1 LEFT JOIN M_Master w ON w.MasterID = o.WardID
WHERE o.OrganizationID IN (SELECT OrganizationID FROM T_TelecomLicense)
UNION ALL SELECT 'x', 0 FROM T_Wifi`, ward);
  const ast = parse(sql);
  const names = ast.with.map(cte => cte.name.value);
  assert.deepEqual(names.slice(0, 4).sort(), ['T_BTS', 'T_Organization', 'T_TelecomLicense', 'T_Wifi']);
  assert.equal(names[4], 'recent', 'the statement\'s own CTE comes after the shadows');
  assert.match(sql, /T_TelecomLicense AS \(SELECT s0\.\* FROM \[dbo\]\.\[T_TelecomLicense\] s0 WHERE s0\.\[OrganizationID\] IN \(SELECT s1\.\[OrganizationID\] FROM \[dbo\]\.\[T_Organization\] s1 WHERE s1\.\[WardID\] IN \(12\)\)\)/);
  assert.doesNotMatch(sql.slice(sql.indexOf('recent AS')), /dbo\./i, 'no qualified reference left outside the shadow CTEs');
  assert.match(sql, /FROM T_Organization o JOIN recent/);
  assert.match(sql, /'2026-01-01'/);
});

test('a detail table follows its parent chain; several dimensions and string values', () => {
  const sql = dataScope.enforce('SELECT LicenseTypeID FROM T_TLLicenseType', actor({ ward: [12, 13], organization: ["O'1"] }));
  assert.match(sql, /s0\.\[TelecomLicenseID\] IN \(SELECT s1\.\[TelecomLicenseID\] FROM \[dbo\]\.\[T_TelecomLicense\] s1 WHERE s1\.\[OrganizationID\] IN \(SELECT s2\.\[OrganizationID\] FROM \[dbo\]\.\[T_Organization\] s2 WHERE s2\.\[WardID\] IN \(12, 13\)\)\) AND s0\.\[TelecomLicenseID\] IN \(SELECT s1\.\[TelecomLicenseID\] FROM \[dbo\]\.\[T_TelecomLicense\] s1 WHERE s1\.\[OrganizationID\] IN \(N'O''1'\)\)/);
  assert.doesNotThrow(() => parse(sql));
});

test('closed when missing: unmapped tables, multi-part names, table functions, clashing CTEs, unparsable SQL', () => {
  const denied = [
    ['SELECT * FROM S_User', 'DATA_SCOPE_TABLE_DENIED'],
    ['SELECT * FROM T_BTS b JOIN T_Antena a ON a.AntenaPoleID = b.AntenaPoleID', 'DATA_SCOPE_TABLE_DENIED'],
    ['SELECT * FROM RFTPMS.dbo.T_BTS', 'DATA_SCOPE_SQL_UNSUPPORTED'],
    ['SELECT * FROM sales.T_BTS', 'DATA_SCOPE_SQL_UNSUPPORTED'],
    ["SELECT value FROM STRING_SPLIT('1,2', ',')", 'DATA_SCOPE_SQL_UNSUPPORTED'],
    ['WITH T_BTS AS (SELECT * FROM dbo.T_BTS) SELECT * FROM T_BTS', 'DATA_SCOPE_SQL_UNSUPPORTED'],
    ['SELECT FROM WHERE', 'DATA_SCOPE_SQL_UNSUPPORTED']
  ];
  for (const [sql, code] of denied) assert.throws(() => dataScope.enforce(sql, ward), error => error.code === code && error.statusCode === 403, sql);
  // T_Wifi is "*" for organization users but T_Organization is still limited.
  assert.throws(() => dataScope.enforce('SELECT * FROM T_Antena', actor({ organization: [1] })), { code: 'DATA_SCOPE_TABLE_DENIED' });
});

test('"dbo." inside strings and comments is left alone', () => {
  const sql = dataScope.enforce("SELECT 'dbo.T_BTS' AS label /* dbo.T_BTS */ FROM dbo.T_BTS -- dbo.T_BTS\n", ward);
  assert.match(sql, /'dbo\.T_BTS' AS label \/\* dbo\.T_BTS \*\/ FROM T_BTS -- dbo\.T_BTS/);
});

test('governance scope hides tables outside the row scope and tables of missing entitlements', () => {
  const scopes = require('../src/backend/governance/scope');
  const dictionary = require('../src/backend/services/dictionary_service');
  const column = (name, extra = {}) => ({ columnName: name, dataType: 'int', isVisible: true, ...extra });
  const tables = ['T_BTS', 'T_TelecomLicense', 'T_Organization', 'S_User', 'M_Master'].map(name => ({ tableId: `src-ds::dbo.${name}`, tableName: name, schemaName: 'dbo', dbSourceId: 'src-ds', isActive: true, columns: [column('ID', { isPrimaryKey: true }), column('WardID')] }));
  const original = dictionary.tablesStore;
  dictionary.tablesStore = tables;
  try {
    const source = { id: 'src-ds', governedPolicy: {} };
    const base = { subject: 'integration:host:u', role: 'khach_widget', accessRevision: 't' };
    const entries = actorValue => [...scopes.effectiveScope(source, actorValue).entries.values()].map(entry => entry.table.tableName).sort();
    assert.deepEqual(entries(base), ['M_Master', 'S_User', 'T_BTS', 'T_Organization', 'T_TelecomLicense']);
    assert.deepEqual(entries({ ...base, ...actor({ ward: [1] }, []) }), ['M_Master', 'T_BTS', 'T_Organization']);
    assert.deepEqual(entries({ ...base, ...actor({}, []) }), ['M_Master', 'T_BTS', 'T_Organization'], 'no row limit: mapped tables minus missing entitlements');
    const unmapped = { dataRestriction: dataScope.restrictionFor({ kh_hidden_columns: ['T_Organization.WardID'] }, { kh_data_scope: {}, entitlements: [] }) };
    assert.deepEqual(entries({ ...base, ...unmapped }), ['M_Master', 'S_User', 'T_BTS', 'T_Organization', 'T_TelecomLicense'], 'a client without mapping keeps the role\'s tables');
    const org = scopes.effectiveScope(source, { ...base, ...unmapped }).entries.get('src-ds::dbo.T_Organization');
    assert.deepEqual([...org.columns], ['id'], 'the client\'s hidden column is gone');
    const scope = scopes.effectiveScope(source, { ...base, ...actor({ ward: [1] }, []) });
    assert.match(scopes.denialMessage(scope, 'S_User'), /phạm vi dữ liệu hoặc quyền/);
    // The SQL policy refuses those tables and columns too.
    const governance = require('../src/backend/governance/context');
    const policy = require('../src/backend/governance/sql_policy');
    governance.run(() => {
      governance.setPrincipal({ ...base, ...actor({ ward: [1] }, []) });
      assert.throws(() => policy.check('SELECT ID FROM T_TelecomLicense', source), { code: 'SQL_TABLE_DENIED' });
      assert.throws(() => policy.check('SELECT ID FROM dbo.S_Unknown', source), { code: 'SQL_TABLE_DENIED' }, 'unknown tables are out too');
    });
    governance.run(() => {
      governance.setPrincipal({ ...base, ...unmapped });
      assert.throws(() => policy.check('SELECT WardID FROM T_Organization', source), { code: 'SQL_COLUMN_DENIED' });
      assert.equal(policy.check('SELECT * FROM T_Organization', source), 'SELECT TOP 100 [ID] FROM [T_Organization]', 'SELECT * becomes the readable columns');
    });
  } finally { dictionary.tablesStore = original; }
});
