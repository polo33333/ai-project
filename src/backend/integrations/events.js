'use strict';
// Action events reported by integration widgets (CloudEvents 1.0, type
// kh.action.executed): which proposed button a user pressed and what the host
// answered. Newest first, capped; for statistics and lookup in the admin page.
const crypto = require('node:crypto');
const StorageHelper = require('../utils/storage_helper');

const FILE = 'integration_events.json';
const MAX_EVENTS = 5000;

class IntegrationEvents {
  constructor() {
    StorageHelper.bind(this, 'events', FILE, []);
  }

  add(event) {
    const record = { id: crypto.randomUUID(), receivedAt: new Date().toISOString(), ...event };
    this.events = [record, ...this.events].slice(0, MAX_EVENTS);
    StorageHelper.saveJson(FILE, this.events);
    return record;
  }

  list(clientId, limit = 100) {
    return this.events.filter(event => !clientId || event.clientId === clientId).slice(0, Math.min(500, Math.max(1, limit)));
  }
}

module.exports = new IntegrationEvents();
module.exports.FILE = FILE;
