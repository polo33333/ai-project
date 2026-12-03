'use strict';

// The user's address in integration logs and per-IP limits: behind a proxy (TRUST_PROXY) it comes from the
// last X-Forwarded-For entry, in one spelling whatever the proxy adds (port, IPv4-mapped IPv6).
const test = require('node:test');
const assert = require('node:assert/strict');
const { clientIp, normalizeIp } = require('../src/backend/integrations/config');

const request = (remoteAddress, forwarded) => ({ socket: { remoteAddress }, headers: forwarded ? { 'x-forwarded-for': forwarded } : {} });

test('without TRUST_PROXY the socket address is used and a forged header is ignored', t => {
  const old = process.env.TRUST_PROXY; t.after(() => { if (old === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = old; });
  delete process.env.TRUST_PROXY;
  assert.equal(clientIp(request('127.0.0.1', '203.0.113.5')), '127.0.0.1');
  assert.equal(clientIp(request('::ffff:198.51.100.7')), '198.51.100.7');
  assert.equal(clientIp(request(undefined)), 'unknown');
});

test('behind a trusted proxy the last forwarded address is used, without port or IPv6 mapping', t => {
  const old = process.env.TRUST_PROXY; t.after(() => { if (old === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = old; });
  process.env.TRUST_PROXY = 'true';
  assert.equal(clientIp(request('127.0.0.1', '203.0.113.5')), '203.0.113.5');
  assert.equal(clientIp(request('127.0.0.1', '10.0.0.9, 203.0.113.5:51234')), '203.0.113.5', 'IIS ARR adds the port');
  assert.equal(clientIp(request('127.0.0.1', '[2001:db8::1]:443')), '2001:db8::1');
  assert.equal(clientIp(request('127.0.0.1', '')), '127.0.0.1', 'no header: the socket address');
  assert.equal(normalizeIp('2001:db8::1'), '2001:db8::1', 'bare IPv6 keeps its colons');
});
