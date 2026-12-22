'use strict';

// Checklist 5.4: the steps that ask for JSON in the answer text (v1
// schema review and scope, grouping binding, analysis task) read it with the shared extraction
// and syntax repair (llm/strategies/json_extract.js): prose around it, a code fence, think tags,
// a trailing comma or a cut-off end no longer fail the step. The request is not changed. When
// nothing is found the step's own parse runs and throws as it would.

function parse(text, legacy) {
  const found = require('../../llm/strategies/json_extract').extract(String(text ?? ''), { want: 'object' });
  return found.ok ? found.value : legacy(text);
}

module.exports = { parse };
