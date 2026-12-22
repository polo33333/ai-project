'use strict';

// 04 §9 step 3 and the way back of step 9: phone numbers, ID numbers and coordinates are
// replaced before a model that is not local sees them, and put back in its answer, streamed
// text and tool calls (assistant/pii_pseudonymizer.js decides which models count as local).
module.exports = function pii(req, next) {
  return require('../../assistant/pii_pseudonymizer').run(req.provider, req.messages, req.options,
    (outgoing, outgoingOptions) => next({ ...req, messages: outgoing, options: outgoingOptions }));
};
