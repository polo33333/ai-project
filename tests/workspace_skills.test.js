'use strict';
// The ai-project chat page gets the "answer" skills of the integration clients (kh_skills) that fit
// the question, as the widget does, when it asks the default SQL source the integrations use.
const test = require('node:test');
const assert = require('node:assert/strict');
const governance = require('../src/backend/governance/context');
const skills = require('../src/backend/integrations/skills');
const guidance = require('../src/backend/agent/harness/host_guidance');

const LICENCE = 'Giấy phép không nêu loại: đếm mọi loại giấy phép, mỗi loại theo ngày cấp của nó.';
const rftpms = { client_id: 'rftpms', is_active: true, kh_environment: 'production', kh_skills: skills.normalizeSkills([
  { id: 'giay-phep', name: 'Giấy phép', applies_to: ['answer'], when: { keywords: ['giấy phép'] }, instructions: LICENCE },
  { id: 'map-layers', name: 'Lọc lớp bản đồ', applies_to: ['actions'], when: { keywords: ['giấy phép'] }, instructions: 'Chọn lớp bản đồ.' },
  { id: 'map-page', name: 'Trang bản đồ', applies_to: ['answer'], when: { paths: ['/Map'] }, instructions: 'Chỉ trên trang bản đồ.' },
  { id: 'needs-action', name: 'Cần thao tác', applies_to: ['answer'], when: { always: true }, requires_actions: ['map.focus'], instructions: 'Cần map.focus.' }]) };
const copy = { ...rftpms, client_id: 'rftpms-dev-copy', kh_skills: [rftpms.kh_skills[0]] };
const inactive = { ...rftpms, client_id: 'old', is_active: false, kh_skills: skills.normalizeSkills([
  { id: 'old', name: 'Cũ', applies_to: ['answer'], when: { always: true }, instructions: 'Client đã tắt.' }]) };

test('the chat page takes the answer skills that fit, once, without path-only or host-action skills', () => {
  const chosen = skills.forWorkspace([rftpms, copy], { question: 'hqua có giấy phép nào đc cấp ko' });
  assert.deepEqual(chosen.map(skill => skill.id), ['giay-phep']);
  assert.deepEqual(skills.forWorkspace([rftpms], { question: 'xin chào' }), []);
});

function setup(t, { channel = 'chat', integration } = {}) {
  const clients = require('../src/backend/integrations/clients');
  t.mock.method(clients, 'list', () => [rftpms, inactive]);
  t.mock.method(require('../src/backend/services/sql_connector'), 'getDefaultDbSource', () => ({ id: 'default' }));
  governance.setPrincipal({ subject: 'account:admin', role: 'admin', channel, ...(integration ? { integration } : {}) });
}

test('a chat-page question on the default source gets HOST_GUIDANCE and the persona skills', async t => governance.run(async () => {
  setup(t);
  guidance.setWorkspace({ question: 'hqua có giấy phép nào đc cấp ko', dbSourceId: 'default' });
  assert.match(guidance.note(), /^HOST_GUIDANCE[\s\S]*- Giấy phép: Giấy phép không nêu loại/);
  assert.doesNotMatch(guidance.note(), /Client đã tắt|Chỉ trên trang bản đồ|Cần map\.focus/);
  assert.match(require('../src/backend/assistant/ai_persona_service').effectivePersona().systemPromptExtra, /Kỹ năng riêng của hệ thống này[\s\S]*Giấy phép không nêu loại/);
  // The next question of the same request scope does not keep the previous skills.
  guidance.setWorkspace({ question: 'xin chào', dbSourceId: 'default' });
  assert.equal(guidance.text(), '');
}));

test('another SQL source, another channel or an integration client does not take the workspace skills', async t => {
  await governance.run(async () => {
    setup(t);
    guidance.setWorkspace({ question: 'hqua có giấy phép nào đc cấp ko', dbSourceId: 'other-source' });
    assert.equal(guidance.text(), '');
  });
  await governance.run(async () => {
    setup(t, { channel: 'embed' });
    guidance.setWorkspace({ question: 'hqua có giấy phép nào đc cấp ko' });
    assert.equal(guidance.text(), '');
  });
  await governance.run(async () => {
    setup(t, { channel: 'integration', integration: { clientId: 'other', skills: { answer: '- Riêng: của client này' } } });
    guidance.setWorkspace({ question: 'hqua có giấy phép nào đc cấp ko' });
    assert.equal(guidance.text(), '- Riêng: của client này');
  });
});
