'use strict';
// Skills of an integration client (kh_skills): validation, selection per question, and where the
// selected instructions reach (persona prompt, v2 host guidance, action planner).
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.BOOTSTRAP_ADMIN_PASSWORD ||= 'integration-skills-test-password';

const skills = require('../src/backend/integrations/skills');

const SKILLS = skills.normalizeSkills([
  { id: 'map-layers', name: 'Lọc lớp bản đồ', applies_to: ['actions'], when: { always: true }, requires_actions: ['map.filterBts'], instructions: 'Dùng map.filterBts cho nhóm trạm.' },
  { id: 'map-page', name: 'Trang bản đồ', applies_to: ['actions'], when: { paths: ['/Map'] }, instructions: 'Đang ở bản đồ: lọc lớp.' },
  { id: 'due-soon', name: 'Sắp hết hạn', applies_to: ['answer'], when: { keywords: ['sắp hết hạn', 'due soon'] }, instructions: 'Nêu rõ khoảng ngày.' },
  { id: 'off', name: 'Tắt', when: { always: true }, instructions: 'Không dùng.', enabled: false }
]);

test('skills are validated', () => {
  assert.deepEqual(SKILLS[2], { id: 'due-soon', name: 'Sắp hết hạn', applies_to: ['answer'], when: { keywords: ['sắp hết hạn', 'due soon'] }, instructions: 'Nêu rõ khoảng ngày.', enabled: true });
  assert.deepEqual(SKILLS[3].applies_to, ['answer', 'actions'], 'both targets by default');
  const bad = [
    ['x', /mảng/],
    [[{ id: 'A', name: 'a', when: { always: true }, instructions: 'x' }], /\.id/],
    [[{ id: 'a', name: 'a', when: {}, instructions: 'x' }], /always.*paths.*keywords/],
    [[{ id: 'a', name: 'a', when: { paths: ['Map'] }, instructions: 'x' }], /paths/],
    [[{ id: 'a', name: 'a', when: { always: true }, instructions: 'x'.repeat(2001) }], /instructions/],
    [[{ id: 'a', name: 'a', when: { always: true }, instructions: 'x', applies_to: ['sql'] }], /applies_to/],
    [[{ id: 'a', name: 'a', when: { always: true }, instructions: 'x', extra: 1 }], /không hỗ trợ: extra/],
    [[{ id: 'a', name: 'a', when: { always: true }, instructions: 'x' }, { id: 'a', name: 'b', when: { always: true }, instructions: 'y' }], /Trùng id/],
    [Array.from({ length: 21 }, (_, i) => ({ id: `s${i}`, name: 'n', when: { always: true }, instructions: 'x' })), /tối đa 20/]
  ];
  for (const [value, message] of bad) assert.throws(() => skills.normalizeSkills(value), message);
});

test('selection: always, page path prefix, keywords without accents, required actions, disabled skills', () => {
  const pick = (question, path, offered) => {
    const result = skills.select(SKILLS, { question, path, offered });
    return { answer: result.answer.map(item => item.id), actions: result.actions.map(item => item.id) };
  };
  assert.deepEqual(pick('Có bao nhiêu trạm?', '/Manage/BTS', [{ id: 'map.filterBts' }]), { answer: [], actions: ['map-layers'] });
  assert.deepEqual(pick('trạm 5G', '/map/index', ['map.filterBts']), { answer: [], actions: ['map-layers', 'map-page'] }, 'path prefix ignores case');
  assert.deepEqual(pick('trạm 5G', '/Map', []), { answer: [], actions: ['map-page'] }, 'map-layers needs map.filterBts');
  assert.deepEqual(pick('Giấy phép nào SAP HET HAN?', '', []), { answer: ['due-soon'], actions: [] }, 'accents and case ignored');
  assert.deepEqual(pick('', '', []), { answer: [], actions: [] });
  assert.equal(skills.text([{ name: 'A', instructions: 'x' }, { name: 'B', instructions: 'y' }]), '- A: x\n- B: y');
  // At most 5 per target, and a long skill that does not fit is skipped.
  const many = skills.normalizeSkills(Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, name: `S${i}`, when: { always: true }, instructions: i === 0 ? 'x'.repeat(2000) : 'y' })));
  assert.equal(skills.select(many, {}).answer.length, 5);
});

test('a short reply is matched with the last two messages; a full question only by itself', () => {
  const pick = (question, history) => skills.select(SKILLS, { question, history }).answer.map(item => item.id);
  const history = [{ role: 'user', content: 'giấy phép sắp hết hạn' }, { role: 'assistant', content: 'Bạn muốn xem loại giấy phép nào?' }];
  assert.deepEqual(pick('tất cả', history), ['due-soon'], 'the request before the question back carries the keyword');
  assert.deepEqual(pick('tất cả', []), []);
  assert.deepEqual(pick('có bao nhiêu trạm BTS ở phường Bến Nghé', history), [], 'more than four words: the question alone');
  // Only the last two messages count.
  assert.deepEqual(pick('tất cả', [...history, { role: 'user', content: 'trạm BTS' }, { role: 'assistant', content: 'Loại nào?' }]), []);
});

test('answer skills reach the persona prompt and the v2 host guidance; nothing outside an integration request', () => {
  const governance = require('../src/backend/governance/context');
  const persona = require('../src/backend/assistant/ai_persona_service');
  const guidance = require('../src/backend/agent/harness/host_guidance');
  assert.equal(guidance.note(), '');
  const before = persona.effectivePersona().systemPromptExtra || '';
  governance.run(() => {
    governance.setPrincipal({ subject: 'integration:host:u', channel: 'integration', integration: { clientId: 'host', skills: { answer: '- Sắp hết hạn: Nêu rõ khoảng ngày.' } } });
    const extra = persona.effectivePersona().systemPromptExtra;
    assert.ok(extra.startsWith(before));
    assert.match(extra, /Kỹ năng riêng của hệ thống này[^]*Nêu rõ khoảng ngày\./);
    assert.match(persona.buildSystemPrompt('', []), /Nêu rõ khoảng ngày\./);
    assert.match(guidance.note(), /^HOST_GUIDANCE[^]*never grants access[^]*Nêu rõ khoảng ngày\./);
  });
});

test('action skills reach the action planner prompt', async t => {
  const adapters = require('../src/backend/assistant/adapters');
  const manager = require('../src/backend/services/ai_provider_manager');
  t.mock.method(manager, 'getActiveProvider', () => ({ id: 'p', name: 'P', model: 'm' }));
  const seen = [];
  t.mock.method(adapters, 'dispatchToProvider', async (provider, messages) => { seen.push(messages); return { content: 'KHONG', tool_calls: [] }; });
  const planner = require('../src/backend/integrations/action_planner');
  const offered = [{ id: 'map.open', title: 'Mở bản đồ', description: 'Mở bản đồ.', params: { type: 'object', properties: {}, additionalProperties: false } }];
  await planner.plan({ question: 'mở bản đồ', offered, mode: 'navigation', guidance: '- Lọc lớp bản đồ: Dùng map.filterBts cho nhóm trạm.' });
  await planner.plan({ question: 'mở bản đồ', offered, mode: 'navigation' });
  assert.match(seen[0][0].content, /Hướng dẫn riêng của hệ thống này[^]*\n- Lọc lớp bản đồ: Dùng map\.filterBts/);
  assert.doesNotMatch(seen[1][0].content, /Hướng dẫn riêng/);
  assert.doesNotMatch(seen[1][0].content, /wifi|bưu cục|phường\/xã/i, 'no host-specific examples left in the shared prompt');
});
