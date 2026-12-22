'use strict';

// Recent gateway spans of this process (LLM_CALL, route.shadow), for reports and benchmarks
// when a call has no request trace to write to (calls made through the legacy
// dispatchToProvider). A bounded ring; entries hold ids, models, purposes, timings and error
// classes, never message text.
const LIMIT = 500;
const ring = [];

function record(entry) {
  ring.push({ at: Date.now(), ...entry });
  if (ring.length > LIMIT) ring.splice(0, ring.length - LIMIT);
}

const recent = (type = null) => (type ? ring.filter(entry => entry.type === type) : [...ring]);
const clear = () => { ring.length = 0; };

module.exports = { LIMIT, record, recent, clear };
