'use strict';
// Shared skill library: validation, who gets which shared skill (integration clients, chat page,
// embed widgets), the skill page trial and moving a client skill into the library.
const test = require('node:test');
const assert = require('node:assert/strict');
const governance = require('../src/backend/governance/context');
const skills = require('../src/backend/integrations/skills');
const shared = require('../src/backend/integrations/shared_skills');
const guidance = require('../src/backend/agent/harness/host_guidance');
const skillRoutes = require('../src/backend/integrations/skill_routes');

const EMBED = 'f3b0c6de-1111-4222-8333-944455556666';
const rftpms = { client_id: 'rftpms', client_name: 'RFTPMS', is_active: true, kh_environment: 'production',
  kh_action_manifest: { actions: [{ id: 'map.focus', title: 'Mở bản đồ' }] },
  kh_skills: skills.normalizeSkills([
    { id: 'giay-phep', name: 'Giấy phép (riêng)', applies_to: ['answer'], when: { keywords: ['giấy phép'] }, instructions: 'Bản riêng của client.' },
    { id: 'ban-do', name: 'Bản đồ', applies_to: ['actions'], when: { keywords: ['bản đồ'] }, requires_actions: ['map.focus'], instructions: 'Dùng map.focus.' }]) };

function reset() { shared.items = []; shared.persist(); }

function seed() {
  reset();
  shared.create({ id: 'giay-phep', name: 'Giấy phép (chung)', applies_to: ['answer'], when: { keywords: ['giấy phép'] }, instructions: 'Bản dùng chung.',
    targets: { chat: true, clients: ['*'], embeds: [] } });
  shared.create({ id: 'don-vi', name: 'Đơn vị', applies_to: ['answer'], when: { always: true }, instructions: 'Ghi rõ đơn vị tính.',
    targets: { chat: false, clients: ['rftpms'], embeds: [EMBED] } });
  shared.create({ id: 'tat', name: 'Đã tắt', applies_to: ['answer'], when: { always: true }, instructions: 'Không dùng.', enabled: false,
    targets: { chat: true, clients: ['*'], embeds: ['*'] } });
}

function mockClients(t) {
  const clients = require('../src/backend/integrations/clients');
  t.mock.method(clients, 'list', () => [rftpms]);
  t.mock.method(clients, 'get', id => id === 'rftpms' ? rftpms : null);
  t.mock.method(require('../src/backend/services/sql_connector'), 'getDefaultDbSource', () => ({ id: 'default' }));
  t.mock.method(require('../src/backend/services/embed_chat_service'), 'getConfigs', () => [{ id: EMBED, name: 'Website', isActive: true }]);
  return clients;
}

test('shared skills are validated like client skills, with targets', () => {
  reset();
  const skill = shared.create({ id: 'a', name: 'A', when: { always: true }, instructions: 'x', targets: { chat: true, clients: ['rftpms', '*'] } });
  assert.deepEqual(skill.targets, { chat: true, clients: ['*'], embeds: [] }, '"*" stands for every client');
  assert.deepEqual(skill.applies_to, ['answer', 'actions']);
  assert.throws(() => shared.create({ id: 'a', name: 'A', when: { always: true }, instructions: 'x' }), error => error.statusCode === 409);
  assert.throws(() => shared.create({ id: 'b', name: 'B', when: { always: true }, instructions: 'x', targets: { sites: [] } }), /không hỗ trợ: sites/);
  assert.throws(() => shared.create({ id: 'b', name: 'B', when: { always: true }, instructions: 'x', targets: { clients: ['bad id'] } }), /targets\.clients/);
  assert.throws(() => shared.create({ id: 'b', name: 'B', when: {}, instructions: 'x' }), /"skill\.when" cần/);
  assert.throws(() => shared.update('a', { id: 'other', name: 'A', when: { always: true }, instructions: 'x' }), /Không đổi được mã/);
  const updated = shared.update('a', { name: 'A2', when: { keywords: ['abc'] }, instructions: 'y', targets: { embeds: [EMBED] } });
  assert.equal(updated.created_at, skill.created_at);
  assert.deepEqual(updated.targets, { chat: false, clients: [], embeds: [EMBED] });
  shared.remove('a');
  assert.equal(shared.get('a'), null);
  assert.throws(() => shared.remove('a'), error => error.statusCode === 404);
});

test('each place gets the shared skills meant for it; a client keeps its own skill of the same id', () => {
  seed();
  assert.deepEqual(shared.forChat().map(skill => skill.id), ['giay-phep', 'tat']);
  assert.deepEqual(shared.forEmbed(EMBED).map(skill => skill.id), ['don-vi', 'tat']);
  assert.deepEqual(shared.forEmbed('other').map(skill => skill.id), ['tat']);
  assert.deepEqual(shared.forClient('other').map(skill => skill.id), ['giay-phep', 'tat']);
  assert.ok(!('targets' in shared.forClient('rftpms')[0]), 'selection gets plain skills');
  const merged = skills.merge(rftpms.kh_skills, shared.forClient('rftpms'));
  assert.deepEqual(merged.map(skill => `${skill.id}:${skill.name}`), ['giay-phep:Giấy phép (riêng)', 'ban-do:Bản đồ', 'don-vi:Đơn vị', 'tat:Đã tắt']);
  const picked = skills.select(merged, { question: 'giấy phép hôm qua', offered: ['map.focus'] });
  assert.deepEqual(picked.answer.map(skill => skill.id), ['giay-phep', 'don-vi']);
});

test('the chat page and a widget get their shared skills in the prompt', async t => {
  seed();
  mockClients(t);
  await governance.run(async () => {
    governance.setPrincipal({ subject: 'account:admin', role: 'admin', channel: 'chat' });
    guidance.setWorkspace({ question: 'giấy phép hôm qua', dbSourceId: 'default' });
    // The chat page's shared skills come first; a client skill with other text is a skill of its own.
    assert.equal(guidance.text(), '- Giấy phép (chung): Bản dùng chung.\n- Giấy phép (riêng): Bản riêng của client.');
    // Another SQL source: the integration clients' skills are left out, the chat page's shared ones stay.
    guidance.setWorkspace({ question: 'giấy phép hôm qua', dbSourceId: 'other' });
    assert.equal(guidance.text(), '- Giấy phép (chung): Bản dùng chung.');
  });
  await governance.run(async () => {
    governance.setPrincipal({ subject: `embed:${EMBED}:x`, channel: 'embed', embedId: EMBED });
    guidance.setWorkspace({ question: 'doanh thu tháng này' });
    assert.equal(guidance.text(), '- Đơn vị: Ghi rõ đơn vị tính.');
    assert.match(require('../src/backend/assistant/ai_persona_service').effectivePersona().systemPromptExtra, /Ghi rõ đơn vị tính/);
  });
  await governance.run(async () => {
    governance.setPrincipal({ subject: 'embed:other:x', channel: 'embed', embedId: 'other' });
    guidance.setWorkspace({ question: 'giấy phép hôm qua' });
    assert.equal(guidance.text(), '');
  });
});

test('the trial shows the chosen skills and where they come from', async t => {
  seed();
  mockClients(t);
  const client = skillRoutes.trial({ target: 'client', id: 'rftpms', question: 'mở bản đồ giấy phép' });
  assert.deepEqual(client.answer.map(skill => [skill.id, skill.source.kind]), [['giay-phep', 'client'], ['don-vi', 'shared']]);
  assert.deepEqual(client.actions.map(skill => skill.id), ['ban-do']);
  assert.match(client.prompt.answer, /^- Giấy phép \(riêng\): Bản riêng của client\.\n- Đơn vị/);
  const chat = skillRoutes.trial({ target: 'chat', question: 'giấy phép' });
  assert.deepEqual(chat.answer.map(skill => [skill.id, skill.source.kind, skill.source.id]), [['giay-phep', 'shared', undefined], ['giay-phep', 'client', 'rftpms']]);
  const embed = skillRoutes.trial({ target: 'embed', id: EMBED, question: 'xin chào' });
  assert.deepEqual(embed.answer.map(skill => skill.id), ['don-vi']);
  assert.throws(() => skillRoutes.trial({ target: 'chat', question: ' ' }), /Nhập câu hỏi/);
  assert.throws(() => skillRoutes.trial({ target: 'embed', id: 'nope', question: 'a' }), error => error.statusCode === 404);
  const overview = skillRoutes.overview();
  assert.deepEqual(overview.clients[0].actions, [{ id: 'map.focus', title: 'Mở bản đồ' }]);
  assert.deepEqual(overview.embeds, [{ id: EMBED, name: 'Website', isActive: true }]);
  assert.equal(overview.shared.length, 3);
});

test('a client skill moves into the library, aimed at that client', t => {
  reset();
  const clients = mockClients(t);
  const saved = [];
  t.mock.method(clients, 'setSkills', (id, list) => { saved.push([id, list.map(skill => skill.id)]); return rftpms; });
  const skill = skillRoutes.share({ clientId: 'rftpms', skillId: 'ban-do' });
  assert.deepEqual(skill.targets, { chat: false, clients: ['rftpms'], embeds: [] });
  assert.deepEqual(skill.requires_actions, ['map.focus']);
  assert.deepEqual(saved, [['rftpms', ['giay-phep']]]);
  assert.throws(() => skillRoutes.share({ clientId: 'rftpms', skillId: 'nope' }), error => error.statusCode === 404);
  // Already in the library: nothing changes on the client.
  assert.throws(() => skillRoutes.share({ clientId: 'rftpms', skillId: 'ban-do' }), error => error.statusCode === 409);
  assert.equal(saved.length, 1);
});
