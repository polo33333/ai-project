'use strict';

// Checklist 7.8: the results document's tables are rebuilt from result files, never typed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { render, BLOCKS } = require('../scripts/bench/results_doc');

test('text outside the markers is kept and every block is reported when absent', () => {
  const { out, changed, missing } = render('# Title\n\nprose only\n');
  assert.equal(out, '# Title\n\nprose only\n');
  assert.deepEqual(changed, []);
  assert.deepEqual(missing, Object.keys(BLOCKS));
});

test('an unknown block name is refused instead of being left as typed text', () => {
  assert.throws(() => render('<!-- gen:typed -->\n| 1 |\n<!-- /gen:typed -->'), /Unknown block: typed/);
});
