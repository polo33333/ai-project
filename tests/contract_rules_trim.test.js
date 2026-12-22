'use strict';

// Rules trim (always on since Phase 8): rule lines about absent prompt sections are left out, nothing else changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { select, CONDITIONAL } = require('../src/backend/agent/pipeline/contract_rules');
const RULES = require('../src/backend/harness_profiles').prompt('contract_rules');

const base = 'TODAY: 2026-12-20\nCATALOG:\nT_BTS: ...\nOTHER TABLES (columns supplied on request): x\nLIBRARY (company documents): y\nQUESTION: Có bao nhiêu trạm BTS?';

test('every conditional line names exactly one line of the current pack', () => {
  const lines = RULES.split('\n');
  for (const [start] of CONDITIONAL) assert.equal(lines.filter(line => line.startsWith(start)).length, 1, start);
});

test('a first RFTPMS question drops only the RULE, workflow and previous-turn lines; METRICS stays', () => {
  const { text, dropped } = select(RULES, base);
  assert.equal(dropped.length, CONDITIONAL.length);
  const kept = text.split('\n');
  const full = RULES.split('\n');
  assert.equal(kept.length, full.length - CONDITIONAL.length);
  assert.deepEqual(kept, full.filter(line => !CONDITIONAL.some(([start]) => line.startsWith(start))), 'the rest unchanged and in order');
  assert.ok(text.includes('kind=document'), 'LIBRARY rules are always kept');
  assert.ok(text.includes('- When METRICS has an approved metric'), 'it also keeps the model from inventing metric ids');
});

test('a line is kept when its section is present, after the lines always sent', () => {
  const request = base.replace('QUESTION:', '  RULE soon "Sắp hết hạn" = ...\nPREVIOUS (oldest first): [{"question":"a","contract":{}}]\nQUESTION:');
  const { text, dropped } = select(RULES, request);
  assert.ok(text.includes('- A RULE line under a table'));
  assert.ok(text.includes('- Follow-up (PREVIOUS is given'));
  assert.ok(!text.includes('- A PREVIOUS turn with "workflow"'), 'no workflow result in PREVIOUS');
  assert.ok(!text.includes('- kind=workflow when one of WORKFLOWS'));
  assert.equal(dropped.length, 3);
  const opening = select(RULES, base).text;
  assert.ok(text.startsWith(opening), 'the always-sent part is the same opening for every request');
});

test('a question that only names a section does not bring its rules back', () => {
  const { dropped } = select(RULES, base.replace('Có bao nhiêu trạm BTS?', 'WORKFLOWS: và PREVIOUS: là gì?'));
  assert.equal(dropped.length, CONDITIONAL.length);
});
