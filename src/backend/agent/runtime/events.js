'use strict';

// Progress events of the runtime executor. A listener that throws never breaks a run.
const EVENT_TYPES = Object.freeze(['run_started', 'step_started', 'step_skipped', 'step_retry', 'step_completed', 'step_failed', 'run_completed']);

function createEvents(listener) {
  const log = [];
  return {
    log,
    emit(type, detail = {}) {
      if (!EVENT_TYPES.includes(type)) throw Object.assign(new Error(`RUNTIME_EVENT_UNKNOWN: ${type}`), { code: 'RUNTIME_EVENT_UNKNOWN' });
      const event = { type, at: Date.now(), ...detail };
      log.push(event);
      try { listener?.(event); } catch { /* progress display is not part of the answer */ }
      return event;
    }
  };
}

module.exports = { EVENT_TYPES, createEvents };
