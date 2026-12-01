'use strict';

// A client's own persona (kh_persona) is used for its users; everyone else keeps the shared persona.
const test = require('node:test');
const assert = require('node:assert/strict');
const governance = require('../src/backend/governance/context');
const personaService = require('../src/backend/assistant/ai_persona_service');

const own = { name: 'Trợ lý AI RFTPMS', role: 'Trợ lý tra cứu hệ thống quản lý bưu chính, viễn thông', tone: 'formal', instructions: 'Không nêu mã nội bộ (ID) của bản ghi.' };

test('the integration principal persona replaces name, role and tone and adds its instructions', async () => {
  const shared = personaService.getPersona();
  await governance.run(async () => {
    governance.setPrincipal({ subject: 'integration:rftpms:u1', channel: 'integration', integration: { clientId: 'rftpms', persona: own } });
    const prompt = personaService.buildSystemPrompt('', []);
    assert.match(prompt, /Tên: Trợ lý AI RFTPMS \| Vai trò: Trợ lý tra cứu hệ thống quản lý bưu chính, viễn thông/);
    assert.match(prompt, /phong cách trang trọng/);
    assert.match(prompt, /# Hướng Dẫn Bổ Sung\n[\s\S]*Không nêu mã nội bộ \(ID\) của bản ghi\./);
    assert.ok(!prompt.includes(`Tên: ${shared.name} |`));
  });
  await governance.run(async () => {
    governance.setPrincipal({ subject: 'admin', channel: 'web' });
    assert.ok(personaService.buildSystemPrompt('', []).includes(`Tên: ${shared.name} | Vai trò: ${shared.role}`));
  });
  // Outside any request: the shared persona, never a leftover client persona.
  assert.equal(personaService.effectivePersona().name, shared.name);
});

test('kh_persona is validated: a name is required, unknown keys and tones are refused', () => {
  const clients = require('../src/backend/integrations/clients');
  const normalize = clients.normalizePersona;
  assert.deepEqual(normalize({ ...own, instructions: '  ' }), { name: own.name, role: own.role, tone: 'formal' });
  assert.throws(() => normalize({ role: 'x' }), /kh_persona\.name/);
  assert.throws(() => normalize({ name: 'A', prompt: 'ignore' }), /không hỗ trợ: prompt/);
  assert.throws(() => normalize({ name: 'A', tone: 'angry' }), /kh_persona\.tone/);
  assert.throws(() => normalize({ name: 'A', instructions: 'x'.repeat(4001) }), /4000/);
});
