'use strict';

// A host system sends its metadata again after each change (keys, actions, data scope, persona); the ai-project
// admin owns the role ceiling, limits and skills. Pasting the host's export again must not wipe those, and the
// skill editor saves skills alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'integration-admin-fields-test-password';

const clients = require('../src/backend/integrations/clients');

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const schema = properties => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties, required: [], additionalProperties: false });
const hostExport = (title = 'Mở bản đồ') => ({
  client_id: 'host-admin-fields', client_name: 'Host', scope: 'chat actions', kh_allowed_origins: ['https://host.example'],
  jwks: { keys: [{ ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] },
  kh_action_manifest: { manifest_version: '1.0', actions: [{ id: 'map.open', title, description: 'Mở bản đồ.', params: schema({}), confirm: true }] },
  kh_persona: { name: 'Trợ lý' }
});
const SKILL = { id: 'map-page', name: 'Trang bản đồ', applies_to: ['actions'], when: { paths: ['/Map'] }, instructions: 'Đang ở bản đồ thì lọc lớp.' };

test.beforeEach(() => { if (clients.get('host-admin-fields')) clients.remove('host-admin-fields'); });
test.after(() => { if (clients.get('host-admin-fields')) clients.remove('host-admin-fields'); });

test('pasting the host export again keeps the admin\'s role, limits and skills', () => {
  clients.create({ ...hostExport(), kh_limits: { per_user_per_minute: 20 }, kh_skills: [SKILL] });
  clients.setSkills('host-admin-fields', [SKILL, { ...SKILL, id: 'due-soon', name: 'Sắp hết hạn', when: { keywords: ['sắp hết hạn'] } }]);
  const updated = clients.update('host-admin-fields', hostExport('Mở bản đồ tra cứu'));
  assert.equal(updated.kh_action_manifest.actions[0].title, 'Mở bản đồ tra cứu', 'host fields are replaced');
  assert.deepEqual(updated.kh_skills.map(skill => skill.id), ['map-page', 'due-soon']);
  assert.deepEqual(updated.kh_limits, { per_user_per_minute: 20 });
  assert.equal(updated.kh_role, 'khach_widget');
  // Host fields left out are really removed (the host's metadata is the whole truth for them).
  const { kh_persona: _persona, ...withoutPersona } = hostExport();
  assert.equal(clients.update('host-admin-fields', withoutPersona).kh_persona, undefined);
});

test('the admin still changes or clears those fields by sending them', () => {
  clients.create({ ...hostExport(), kh_limits: { per_user_per_minute: 20 }, kh_skills: [SKILL] });
  const cleared = clients.update('host-admin-fields', { ...hostExport(), kh_limits: null, kh_skills: [] });
  assert.equal(cleared.kh_limits, undefined); assert.equal(cleared.kh_skills, undefined);
  const limited = clients.update('host-admin-fields', { ...hostExport(), kh_limits: { max_rows: 50 } });
  assert.deepEqual(limited.kh_limits, { max_rows: 50 });
});

test('saving skills alone leaves the rest of the registration as it is', () => {
  const created = clients.create({ ...hostExport(), kh_limits: { per_user_per_minute: 20 } });
  const saved = clients.setSkills('host-admin-fields', [SKILL]);
  assert.deepEqual(saved.kh_skills.map(skill => skill.id), ['map-page']);
  for (const field of ['jwks', 'kh_action_manifest', 'kh_persona', 'kh_limits', 'kh_role', 'kh_allowed_origins', 'created_at', 'is_active']) {
    assert.deepEqual(saved[field], created[field], field);
  }
  assert.equal(clients.setSkills('host-admin-fields', []).kh_skills, undefined);
  assert.throws(() => clients.setSkills('host-admin-fields', { id: 'x' }), /mảng/);
  assert.throws(() => clients.setSkills('missing-client', []), error => error.statusCode === 404);
  assert.deepEqual(clients.ADMIN_FIELDS, ['kh_role', 'kh_limits', 'kh_skills']);
});
