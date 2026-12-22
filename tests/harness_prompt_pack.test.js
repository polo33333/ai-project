'use strict';

// Phase 5.5: the fixed prompts of the v2 steps live in harness_profiles/default. The hashes
// below are those of the texts as they were written in the step files before the move
// (19/12/2026): a model sees exactly the same instructions. Change a text only on purpose,
// together with its hash here.
const test = require('node:test');
const assert = require('node:assert/strict');
const pack = require('../src/backend/harness_profiles');

const BEFORE_MOVE = {
  // 21/12/2026: shortened on purpose (rules the code already enforces, merged repeats); the text
  // before is in backups/contract_rules-2026-12-21 (hash c5382b6c…). Roll back with
  // HARNESS_PROMPT_OVERRIDES=backups/contract_rules-2026-12-21/contract_rules_old.json.
  // 22/12/2026: the follow-up line leaves the kept filters to CONTEXT (conversation_context.js).
  contract_rules: '2c094c9f9d93528eecc98c2721966795e507472614014ea28ea58f0540997cca',
  chat_instruction: '1fb710ff7257c6156af69dce50518b90b4d69dc0539a63dab0202bc95cd47ecd',
  // 22/12/2026: highest and lowest rows come from the code ("extremes"); a number stays with its own row's name.
  narration_instruction: '2e9816ad9f1e694797864b8e68c2275983496e3a18595d594207857d39f3ccf3',
  calculation_rules: '0f38bf249aac3ffe004101af26a13d5ccb89bf899549438fdf38542823968583',
  calculation_evidence: '2780eab4b1fe4fd8aed96e7b3fa238069487080f5e72bc8c7a39b785edaacd98',
};

test('the default pack holds the prompts unchanged from before the move', () => {
  const hashes = pack.hashes();
  for (const [key, hash] of Object.entries(BEFORE_MOVE)) assert.equal(hashes[key], hash, key);
  // Added later, not part of the move: the two-stage contract (5.17).
  assert.deepEqual(Object.keys(hashes).filter(key => !BEFORE_MOVE[key]), ['contract_stage_a', 'contract_stage_b']);
  assert.match(pack.prompt('contract_rules'), /^You translate the user's business question into a query contract over CATALOG\./);
  assert.equal(pack.prompt('contract_rules').includes('\r'), false);
});

test('lookups: unknown keys fail, unknown packs fall back to default, every model gets default today', () => {
  assert.throws(() => pack.prompt('nope'), /Unknown prompt/);
  assert.equal(pack.prompt('narration_instruction', 'qwen'), pack.prompt('narration_instruction'));
  assert.deepEqual(pack.packs(), ['default']);
  assert.equal(pack.packFor({ model: 'qwen3:8b', apiFormat: 'ollama', baseUrl: 'http://localhost:11434' }), 'default');
  assert.equal(pack.packFor({ model: 'gemini-3-flash-preview', apiFormat: 'gemini' }), 'default');
});

test('the steps read their prompts from the pack', async () => {
  const seen = [];
  const { assessCalculation } = require('../src/backend/agent/harness/calculation_scope');
  await assessCalculation(async (tools, messages) => {
    seen.push(messages);
    return { content: '', tool_calls: [{ function: { name: 'assess_calculation', arguments: '{"allowed":true,"answer":""}' } }] };
  }, 'Tổng tiền?', { expression: '1+2' });
  assert.equal(seen[0][0].content, pack.prompt('calculation_rules'));
  assert.equal(seen[0][1].content, pack.prompt('calculation_evidence'));
});
