'use strict';

// Circuit breaker per provider + model (04 §H.3). The last 20 calls within 60 s count; the
// circuit opens when at least 5 of them ran and half or more failed with overloaded, timeout or
// network, or after 3 such failures in a row. Open: 30 s for a cloud model, 15 s for a local
// one, then half-open: one probe call goes through; success closes, failure opens again.
// State lives in this process (one server process); `createBreakers({ store })` is the seam for
// a shared store if several processes ever run.

const COUNTED = new Set(['overloaded', 'timeout', 'network']);
const WINDOW_CALLS = 20;
const WINDOW_MS = 60 * 1000;
const MIN_CALLS = 5;
const RATE = 0.5;
const STREAK = 3;
const OPEN_MS = { cloud: 30 * 1000, local: 15 * 1000 };

function createBreakers({ now = Date.now, store = new Map() } = {}) {
  const stateOf = key => {
    if (!store.has(key)) store.set(key, { calls: [], streak: 0, state: 'closed', openedAt: null, openMs: 0, probing: false, opened: 0 });
    return store.get(key);
  };
  const prune = entry => { const since = now() - WINDOW_MS; entry.calls = entry.calls.filter(call => call.at >= since).slice(-WINDOW_CALLS); };

  // Whether a call may go now; a half-open circuit lets exactly one probe through.
  function allow(key) {
    const entry = stateOf(key);
    if (entry.state === 'open' && now() - entry.openedAt >= entry.openMs) { entry.state = 'half_open'; entry.probing = false; }
    if (entry.state === 'closed') return { allowed: true, state: 'closed' };
    if (entry.state === 'half_open' && !entry.probing) { entry.probing = true; return { allowed: true, state: 'half_open', probe: true }; }
    return { allowed: false, state: entry.state, retryInMs: entry.state === 'open' ? Math.max(0, entry.openMs - (now() - entry.openedAt)) : null };
  }

  // outcome: the error class, or null for a success. Returns the state after it.
  function record(key, errorClass, { local = false } = {}) {
    const entry = stateOf(key);
    const failed = COUNTED.has(errorClass);
    entry.calls.push({ at: now(), failed });
    prune(entry);
    entry.streak = failed ? entry.streak + 1 : errorClass ? entry.streak : 0;
    if (entry.state === 'half_open') {
      entry.probing = false;
      if (failed) open(entry, local); else if (!errorClass) Object.assign(entry, { state: 'closed', streak: 0, calls: [] });
      return entry.state;
    }
    const failures = entry.calls.filter(call => call.failed).length;
    if (entry.state === 'closed' && (entry.streak >= STREAK || (entry.calls.length >= MIN_CALLS && failures / entry.calls.length >= RATE))) open(entry, local);
    return entry.state;
  }
  function open(entry, local) { Object.assign(entry, { state: 'open', openedAt: now(), openMs: local ? OPEN_MS.local : OPEN_MS.cloud, probing: false }); entry.opened++; }

  function snapshot(key) {
    const entry = stateOf(key);
    if (entry.state === 'open' && now() - entry.openedAt >= entry.openMs) { entry.state = 'half_open'; entry.probing = false; }
    prune(entry);
    return { state: entry.state, recentCalls: entry.calls.length, recentFailures: entry.calls.filter(call => call.failed).length, streak: entry.streak,
      opened: entry.opened, retryInMs: entry.state === 'open' ? Math.max(0, entry.openMs - (now() - entry.openedAt)) : null };
  }
  return { allow, record, snapshot, keys: () => [...store.keys()], reset: () => store.clear() };
}

const keyOf = provider => `${provider?.id || ''}|${provider?.model || ''}`;
const shared = createBreakers();

module.exports = { createBreakers, keyOf, shared, COUNTED, OPEN_MS };
