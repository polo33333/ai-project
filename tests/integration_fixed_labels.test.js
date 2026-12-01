'use strict';

// A host may fix the label of an action's buttons ("Xem bản đồ"): the model cannot rename them.
const test = require('node:test');
const assert = require('node:assert/strict');
const actions = require('../src/backend/integrations/actions');

const schema = (properties, required = []) => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties, required, additionalProperties: false });
const MANIFEST = {
  manifest_version: '1.0',
  actions: [
    { id: 'map.filterBts', title: 'Lọc trạm BTS trên bản đồ', label: ' Xem   bản đồ ', description: 'Lọc trạm.', params: schema({ technology: { enum: ['4G', '5G'] } }), confirm: true },
    { id: 'map.focus', title: 'Xem trên bản đồ', label: 'Xem bản đồ', description: 'Một điểm.', params: schema({ lat: { type: 'number' }, lng: { type: 'number' } }, ['lat', 'lng']), confirm: true },
    { id: 'page.list', title: 'Mở danh sách', description: 'Danh sách.', params: schema({}), confirm: true }
  ]
};

test('a fixed label replaces whatever the model proposes; actions without one keep the old behaviour', () => {
  const offered = actions.forUser(actions.normalizeManifest(MANIFEST), ['*']);
  assert.equal(offered[0].label, 'Xem bản đồ');
  const filter = actions.propose(offered, { action: 'map.filterBts', params: { technology: '4G' }, label: 'Lọc trạm BTS' }).proposal;
  assert.equal(filter.label, 'Xem bản đồ');
  assert.equal(actions.propose(offered, { action: 'page.list', params: {}, label: 'Mở GP' }).proposal.label, 'Mở GP');
  assert.deepEqual(actions.finalLabels([filter]), [{ id: 'map.filterBts', params: { technology: '4G' }, label: 'Xem bản đồ' }]);
});

test('two buttons that would read the same show their own short labels so they can be told apart', () => {
  const offered = actions.forUser(actions.normalizeManifest(MANIFEST), ['*']);
  const a = actions.propose(offered, { action: 'map.focus', params: { lat: 10.8, lng: 106.7 }, label: 'Vị trí trạm A' }).proposal;
  const b = actions.propose(offered, { action: 'map.focus', params: { lat: 10.9, lng: 106.6 }, label: 'Vị trí trạm B' }).proposal;
  const list = actions.finalLabels([a, b, actions.propose(offered, { action: 'page.list', params: {} }).proposal]);
  assert.deepEqual(list.map(item => item.label), ['Vị trí trạm A', 'Vị trí trạm B', 'Mở danh sách']);
  assert.ok(list.every(item => !('hint' in item)));
});

test('a fixed label must be short plain text', () => {
  const bad = label => assert.throws(() => actions.normalizeManifest({ ...MANIFEST, actions: [{ ...MANIFEST.actions[0], label }] }), /"label"/);
  bad('x'.repeat(33));
  bad('');
  bad('<b>Xem</b>');
  bad(12);
});
