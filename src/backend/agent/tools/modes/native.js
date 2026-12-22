'use strict';

// native: the provider's own tool calling. The request and the answer pass unchanged; the
// harness checks the arguments with Ajv as before.
const request = ({ provider, messages, definitions }) => ({ provider, messages, tools: definitions });
const normalize = response => response;

module.exports = { mode: 'native', request, normalize };
