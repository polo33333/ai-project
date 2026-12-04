'use strict';

// A host may declare which tables each page shows ("x-kh-source-tables"): a record button then opens the page
// of the table its id came from, whatever page the model guessed (a T_RFLicense id once opened RadioFrequency/Edit).
const test = require('node:test');
const assert = require('node:assert/strict');
const actions = require('../src/backend/integrations/actions');
const recordIds = require('../src/backend/integrations/record_ids');

const schema = (properties, required = []) => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties, required, additionalProperties: false });
const page = (values, tables) => ({ enum: values, 'x-kh-source-tables': tables });
const MANIFEST = {
  manifest_version: '1.0',
  actions: [
    { id: 'page.detail', title: 'Mở chi tiết', label: 'Xem chi tiết', description: 'Một bản ghi.', confirm: true,
      params: schema({ page: page(['frequencyLicense', 'radioLicense', 'organization', 'bts'], { frequencyLicense: ['T_RFLicense'], radioLicense: ['dbo.T_RadioLicense'], organization: ['T_Organization'] }),
        id: { type: 'integer', minimum: 1 } }, ['page', 'id']),
      requires: { param: 'page', entitlements: { frequencyLicense: 'Manage_RFLicense.View', radioLicense: 'Manage_RadioLicense.View', organization: 'Manage_Organization.View', bts: 'Manage_BTS.View' } } },
    { id: 'page.list', title: 'Mở danh sách', description: 'Danh sách.', confirm: true,
      params: schema({ page: page(['frequencyLicense', 'radioFrequency'], { frequencyLicense: ['T_RFLicense'] }) }, ['page']) },
    { id: 'map.focus', title: 'Xem trên bản đồ', description: 'Một điểm.', confirm: true, params: schema({ lat: { type: 'number' }, lng: { type: 'number' } }, ['lat', 'lng']) }
  ]
};
const offered = (entitlements = ['*']) => actions.forUser(actions.normalizeManifest(MANIFEST), entitlements);
const detail = (pageKey, id = 852) => ({ id: 'page.detail', params: { page: pageKey, id }, label: 'Xem chi tiết' });

test('the manifest keeps the source tables and rejects malformed ones', () => {
  const manifest = actions.normalizeManifest(MANIFEST);
  assert.deepEqual(manifest.actions[0].params.properties.page['x-kh-source-tables'].frequencyLicense, ['T_RFLicense']);
  const bad = (property, pattern) => assert.throws(() => actions.normalizeManifest({ manifest_version: '1.0', actions: [{ ...MANIFEST.actions[1], params: schema({ page: property }, ['page']) }] }), pattern);
  bad({ type: 'string', maxLength: 20, 'x-kh-source-tables': { a: ['T_A'] } }, /chỉ dùng cho enum/);
  bad(page(['a'], { b: ['T_B'] }), /không có trong enum/);
  bad(page(['a'], { a: [] }), /mảng 1–20 tên bảng/);
  bad(page(['a'], { a: ['T_A; DROP TABLE x'] }), /mảng 1–20 tên bảng/);
  bad(page(['a'], ['T_A']), /object/);
});

test('a record button opens the page of the table its id came from', () => {
  const list = offered();
  // The model guessed a page declared for another table: the one page showing T_RFLicense replaces it.
  assert.deepEqual(actions.alignSourceTables(list, [detail('radioLicense')], 'dbo.T_RFLicense'), [detail('frequencyLicense')]);
  // Bracketed and case-insensitive names match; a correct choice is returned as it is.
  const right = detail('frequencyLicense');
  assert.equal(actions.alignSourceTables(list, [right], '[dbo].[t_rflicense]')[0], right);
  // An undeclared value (bts) is replaced as well when exactly one value shows the table.
  assert.deepEqual(actions.alignSourceTables(list, [detail('bts')], 'dbo.T_Organization'), [detail('organization')]);
  // The list action is aligned the same way; actions without the annotation are untouched.
  const focus = { id: 'map.focus', params: { lat: 10.8, lng: 106.7 }, label: 'Xem bản đồ' };
  assert.deepEqual(actions.alignSourceTables(list, [{ id: 'page.list', params: { page: 'radioFrequency' }, label: 'Xem danh sách' }, focus], 'dbo.T_RFLicense'),
    [{ id: 'page.list', params: { page: 'frequencyLicense' }, label: 'Xem danh sách' }, focus]);
  // Unknown table (no compiled list query): nothing changes.
  const guess = [detail('radioLicense')];
  assert.equal(actions.alignSourceTables(list, guess, null), guess);
});

test('without a page the user may open for that table, a button declared for another table is dropped', () => {
  // The user lacks Manage_RFLicense.View: frequencyLicense is not offered, so no page shows T_RFLicense.
  const list = offered(['Manage_RadioLicense.View', 'Manage_BTS.View']);
  assert.deepEqual(actions.alignSourceTables(list, [detail('radioLicense')], 'dbo.T_RFLicense'), []);
  // A value the host did not declare stays: the server cannot tell it is wrong.
  assert.deepEqual(actions.alignSourceTables(list, [detail('bts')], 'dbo.T_RFLicense'), [detail('bts')]);
});

test('the source table is the root table of the newest list query with rows', () => {
  const sql = table => `SELECT TOP 100 t0.[LicenseNo] AS [Số giấy phép] FROM [dbo].[${table}] t0 LEFT JOIN [dbo].[T_Organization] t1 ON t1.[OrganizationID] = t0.[OrganizationID]`;
  const countSql = table => `SELECT COUNT(*) AS [SoBanGhi] FROM [dbo].[${table}] t0`;
  assert.equal(recordIds.sourceTable([{ sql: sql('T_BTS'), rows: [{}] }, { sql: sql('T_RFLicense'), rows: [{}] }]), 'dbo.T_RFLicense');
  assert.equal(recordIds.sourceTable([{ sql: sql('T_BTS'), rows: [{}] }, { sql: sql('T_RFLicense'), rows: [] }]), 'dbo.T_BTS');
  // A trailing COUNT(*) = 0 query must not hide earlier tables that actually have records.
  assert.equal(recordIds.sourceTable([
    { sql: countSql('T_RFLicense'), rows: [{ SoBanGhi: 17 }] },
    { sql: countSql('T_ARLicense'), rows: [{ SoBanGhi: 0 }] }
  ]), 'dbo.T_RFLicense');
  assert.deepEqual(recordIds.activeTables([
    { sql: countSql('T_TelecomLicense'), rows: [{ SoBanGhi: 0 }] },
    { sql: countSql('T_RFLicense'), rows: [{ SoBanGhi: 17 }] },
    { sql: countSql('T_RadioLicense'), rows: [{ SoBanGhi: 4 }] },
    { sql: countSql('T_ARLicense'), rows: [{ SoBanGhi: 0 }] }
  ]).map(({ table, count }) => ({ table, count })), [
    { table: 'dbo.T_RFLicense', count: 17 },
    { table: 'dbo.T_RadioLicense', count: 4 }
  ]);
  assert.equal(recordIds.sourceTable([{ sql: 'SELECT name FROM T_BTS', rows: [{}] }]), null);
  assert.equal(recordIds.sourceTable(), null);
});

test('multi-table alignSourceTables keeps buttons for active tables and drops buttons for empty tables', () => {
  const list = offered();
  const rfList = { id: 'page.list', params: { page: 'frequencyLicense' }, label: 'DS GP tần số' };
  const radioList = { id: 'page.detail', params: { page: 'radioLicense', id: 12 }, label: 'Chi tiết' };
  const orgList = { id: 'page.detail', params: { page: 'organization', id: 99 }, label: 'Đơn vị' };
  // Keeps buttons for any table in the active list, drops buttons for tables not in the active list when ambiguous.
  assert.deepEqual(
    actions.alignSourceTables(list, [rfList, radioList, orgList], ['dbo.T_RFLicense', 'dbo.T_RadioLicense']),
    [rfList, radioList]
  );
});

test('listButtons adds missing list buttons for every active table with distinct labels', () => {
  const manifest = actions.normalizeManifest({
    manifest_version: '1.0',
    actions: [{
      id: 'page.list',
      title: 'Mở danh sách',
      label: 'Xem danh sách',
      description: 'Danh sách.',
      confirm: true,
      params: schema({
        page: page(['frequencyLicense', 'radioLicense', 'arLicense'], {
          frequencyLicense: ['T_RFLicense'],
          radioLicense: ['T_RadioLicense'],
          arLicense: ['T_ARLicense']
        })
      }, ['page'])
    }]
  });
  const list = actions.forUser(manifest, ['*']);
  const first = actions.propose(list, { action: 'page.list', params: { page: 'frequencyLicense' }, label: 'Xem danh sách' }).proposal;
  const active = [{ table: 'dbo.T_RFLicense', count: 17 }, { table: 'dbo.T_RadioLicense', count: 4 }];
  const names = { 'dbo.T_RFLicense': 'Mạng nội bộ', 'dbo.T_RadioLicense': 'Giấy phép đài tàu' };
  const buttons = actions.finalLabels(actions.listButtons(list, active, [first], table => names[table] || table));
  assert.deepEqual(buttons, [
    { id: 'page.list', params: { page: 'frequencyLicense' }, label: 'Mạng nội bộ' },
    { id: 'page.list', params: { page: 'radioLicense' }, label: 'Giấy phép đài tàu' }
  ]);
});
