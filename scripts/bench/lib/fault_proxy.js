'use strict';

// An HTTP proxy between the harness and a model server that injects transport faults, and
// optionally records answers into a cassette or replays them. Requests keep their path and
// go to the upstream origin; only content-type and retry-after come back as headers.
//
// Transport scenarios (06 §2.5):
//   F1  first `count` requests answer 429 with retry-after (default 1 request, 2 s)
//   F2  first `count` requests answer 503 (default 3)
//   F4  first request waits `slowMs` before anything is sent (default 40 s)
//   F5  first request is cut after `cutAfterBytes` bytes of the answer (default 120)
//   F9  every request in the first `downMs` after the proxy starts is dropped (default 20 s)
// F3 (nothing listening) is a closed port, and F6–F8 (bad answer content) are mock responders.

const http = require('node:http');
const { keyOf } = require('./cassette');

const SCENARIOS = {
  F1: { kind: 'status', status: 429, count: 1, retryAfter: 2 },
  F2: { kind: 'status', status: 503, count: 3 },
  F4: { kind: 'slow', slowMs: 40000, count: 1 },
  F5: { kind: 'cut', cutAfterBytes: 120, count: 1 },
  F9: { kind: 'down', downMs: 20000 },
};

const sleep = (ms, signal) => new Promise(resolve => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function startFaultProxy({ upstream, scenario = null, options = {}, host = '127.0.0.2', port = 0, record = null, replay = null, basePath: replayBase = null } = {}) {
  if (!upstream && !replay) throw new Error('upstream or replay is required');
  const origin = upstream ? new URL(upstream).origin : null;
  const plan = scenario ? { ...(SCENARIOS[scenario] || (() => { throw new Error(`Unknown scenario ${scenario}`); })()), ...options } : null;
  const startedAt = Date.now();
  const requests = [];
  const sockets = new Set();
  let faulted = 0;

  const server = http.createServer(async (req, res) => {
    const closed = new AbortController();
    res.on('close', () => closed.abort());
    const body = await new Promise(resolve => { const parts = []; req.on('data', part => parts.push(part)); req.on('end', () => resolve(Buffer.concat(parts))); });
    const urlPath = req.url.split('?')[0];
    const entry = { at: Date.now() - startedAt, path: urlPath, outcome: null };
    requests.push(entry);
    // BENCH_PROXY_DUMP=<folder>: keep each request body, to see why a replay misses (local only, not in git).
    if (process.env.BENCH_PROXY_DUMP) { try { require('node:fs').mkdirSync(process.env.BENCH_PROXY_DUMP, { recursive: true }); require('node:fs').writeFileSync(require('node:path').join(process.env.BENCH_PROXY_DUMP, `${String(requests.length).padStart(3, '0')}.json`), body); } catch { /* debugging aid only */ } }

    if (plan?.kind === 'down' && Date.now() - startedAt < plan.downMs) { entry.outcome = 'dropped'; return req.socket.destroy(); }
    if (plan?.kind === 'status' && faulted < plan.count) {
      faulted++;
      entry.outcome = `http_${plan.status}`;
      res.writeHead(plan.status, { 'content-type': 'application/json', ...(plan.retryAfter ? { 'retry-after': String(plan.retryAfter) } : {}) });
      return res.end(JSON.stringify({ error: { message: `bench fault ${scenario}`, code: plan.status } }));
    }
    let cutAt = null;
    if (plan?.kind === 'slow' && faulted < plan.count) { faulted++; entry.outcome = 'slow'; await sleep(plan.slowMs, closed.signal); if (closed.signal.aborted) { entry.outcome = 'slow_client_closed'; return; } }
    if (plan?.kind === 'cut' && faulted < plan.count) { faulted++; cutAt = plan.cutAfterBytes; }

    if (replay) {
      const found = replay.get(keyOf(req.method, urlPath, body.toString('utf8')));
      if (!found) { entry.outcome = 'cassette_miss'; res.writeHead(599, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'CASSETTE_MISS' } })); }
      entry.outcome = 'replayed';
      res.writeHead(found.status, { 'content-type': found.contentType });
      return res.end(found.body);
    }

    const started = Date.now();
    let upstreamResponse;
    try {
      const headers = { ...req.headers };
      for (const name of ['host', 'content-length', 'connection', 'accept-encoding']) delete headers[name];
      upstreamResponse = await fetch(`${origin}${req.url}`, { method: req.method, headers: { ...headers, 'accept-encoding': 'identity' },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body, signal: closed.signal });
    } catch (error) {
      entry.outcome = closed.signal.aborted ? 'client_closed' : `upstream_error:${error.cause?.code || error.code || error.message}`;
      if (!res.headersSent && !closed.signal.aborted) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'upstream unreachable' } })); }
      return;
    }
    const contentType = upstreamResponse.headers.get('content-type') || 'application/json';
    res.writeHead(upstreamResponse.status, { 'content-type': contentType,
      ...(upstreamResponse.headers.get('retry-after') ? { 'retry-after': upstreamResponse.headers.get('retry-after') } : {}) });
    let sent = 0, ttftMs = null;
    const kept = [];
    try {
      for await (const chunk of upstreamResponse.body || []) {
        if (closed.signal.aborted) break;
        if (ttftMs === null) ttftMs = Date.now() - started;
        const buffer = Buffer.from(chunk);
        if (cutAt !== null && sent + buffer.length >= cutAt) {
          res.write(buffer.subarray(0, Math.max(0, cutAt - sent)));
          entry.outcome = 'cut';
          return req.socket.destroy();
        }
        sent += buffer.length;
        if (record) kept.push(buffer);
        res.write(buffer);
      }
    } catch (error) {
      entry.outcome = `upstream_stream_error:${error.code || error.message}`;
      return req.socket.destroy();
    }
    res.end();
    entry.outcome ||= `http_${upstreamResponse.status}`;
    // A refused request (4xx, not a timeout or rate limit) is part of the run: the harness reacts to
    // it (structured output moves to the next mode), so a replay needs it too.
    const refused = upstreamResponse.status >= 400 && upstreamResponse.status < 500 && ![408, 429].includes(upstreamResponse.status);
    if (record && (upstreamResponse.ok || refused)) record.put(keyOf(req.method, urlPath, body.toString('utf8')),
      { status: upstreamResponse.status, contentType, body: Buffer.concat(kept).toString('utf8'), ttftMs, totalMs: Date.now() - started });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  // A replay serves the path the recorded provider used (Gemini has none, OpenAI-compatible servers /v1).
  const basePath = upstream ? new URL(upstream).pathname.replace(/\/$/, '') : (replayBase ?? '/v1');
  return {
    url: `http://${host}:${address.port}${basePath}`, port: address.port, requests, scenario, plan,
    close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

module.exports = { startFaultProxy, SCENARIOS };
