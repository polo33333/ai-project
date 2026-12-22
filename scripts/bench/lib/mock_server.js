'use strict';

// A model server for benchmarks that speaks the OpenAI chat-completions protocol on 127.0.0.1.
// What it answers is decided by a responder function, so the same server plays an oracle
// (recorded contracts), a model with a latency profile, or a faulty provider.
//
// responder(body, info) returns (or resolves to) a plan:
//   content        text answer
//   toolCalls      [{ name, arguments }] (arguments: object or string)
//   delayMs        wait before answering (non-streaming) or before the first chunk (streaming)
//   chunkDelayMs   wait between streamed chunks
//   status, headers, json   an HTTP error answer (e.g. 429 with retry-after)
//   hang           never answer (until the client gives up or the server closes)
//   destroy        drop the connection without an answer
//   cutAfterChunks streaming: drop the connection after this many chunks
//   finishReason, usage     override what is reported
// The usage numbers are estimates (characters / 3.2): a mock has no tokenizer. Reports mark
// them as such.

const http = require('node:http');

const estimate = text => Math.ceil(String(text || '').length / 3.2);
const sleep = (ms, signal) => new Promise(resolve => {
  if (!ms) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

function normalizeCalls(toolCalls = []) {
  return toolCalls.map((call, index) => ({ id: call.id || `call_bench_${index}`, type: 'function',
    function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) } }));
}

async function startMockServer({ responder, host = '127.0.0.1', port = 0, name = 'bench-mock' } = {}) {
  if (typeof responder !== 'function') throw new Error('responder is required');
  const requests = [];
  const sockets = new Set();
  let sequence = 0;

  const server = http.createServer(async (req, res) => {
    const closed = new AbortController();
    res.on('close', () => closed.abort());
    const path = req.url.split('?')[0];
    if (req.method === 'GET' && /\/models$/.test(path)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: name, object: 'model', owned_by: 'bench' }] }));
    }
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(path)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `No route ${req.method} ${path}` } }));
    }
    const raw = await new Promise(resolve => { const parts = []; req.on('data', part => parts.push(part)); req.on('end', () => resolve(Buffer.concat(parts).toString('utf8'))); });
    let body;
    try { body = JSON.parse(raw || '{}'); }
    catch { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Invalid JSON body' } })); }
    const record = { seq: ++sequence, at: Date.now(), stream: Boolean(body.stream), model: body.model || null,
      tools: (body.tools || []).map(tool => tool.function?.name || tool.name).filter(Boolean), outcome: null };
    requests.push(record);
    let plan;
    try { plan = (await responder(body, { seq: record.seq, requests })) || {}; }
    catch (error) { plan = { status: 500, json: { error: { message: `responder failed: ${error.message}` } } }; }
    record.plan = Object.keys(plan).filter(key => plan[key] !== undefined);
    if (plan.destroy) { record.outcome = 'destroyed'; return req.socket.destroy(); }
    if (plan.hang) { record.outcome = 'hang'; return; }
    await sleep(plan.status ? plan.delayMs : (body.stream ? 0 : plan.delayMs), closed.signal);
    if (closed.signal.aborted) { record.outcome = 'client_closed'; return; }
    if (plan.status && plan.status >= 400) {
      record.outcome = `http_${plan.status}`;
      res.writeHead(plan.status, { 'content-type': 'application/json', ...(plan.headers || {}) });
      return res.end(JSON.stringify(plan.json || { error: { message: `bench status ${plan.status}` } }));
    }
    const content = plan.content ?? (plan.toolCalls?.length ? null : '');
    const calls = normalizeCalls(plan.toolCalls);
    const finishReason = plan.finishReason || (calls.length ? 'tool_calls' : 'stop');
    const promptTokens = estimate(JSON.stringify(body.messages || [])) + estimate(JSON.stringify(body.tools || []));
    const completionTokens = estimate(content) + estimate(calls.map(call => call.function.arguments).join(''));
    const usage = plan.usage || { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
    const id = `${name}-${record.seq}`, created = Math.floor(Date.now() / 1000);

    if (!body.stream) {
      record.outcome = 'ok';
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id, object: 'chat.completion', created, model: body.model || name,
        choices: [{ index: 0, message: { role: 'assistant', content, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishReason }], usage }));
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const chunks = [{ choices: [{ index: 0, delta: { role: 'assistant' } }] }];
    if (content) {
      const pieces = String(content).match(/[\s\S]{1,24}/g) || [];
      for (const piece of pieces) chunks.push({ choices: [{ index: 0, delta: { content: piece } }] });
    }
    calls.forEach((call, index) => chunks.push({ choices: [{ index: 0, delta: { tool_calls: [{ index, id: call.id, type: 'function', function: call.function }] } }] }));
    chunks.push({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
    chunks.push({ choices: [], usage });
    await sleep(plan.delayMs, closed.signal);
    for (let index = 0; index < chunks.length; index++) {
      if (closed.signal.aborted) { record.outcome = 'client_closed'; return; }
      if (plan.cutAfterChunks !== undefined && index >= plan.cutAfterChunks) { record.outcome = 'cut'; return req.socket.destroy(); }
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model || name, ...chunks[index] })}\n\n`);
      if (index > 0) await sleep(plan.chunkDelayMs, closed.signal);
    }
    record.outcome = 'ok';
    res.end('data: [DONE]\n\n');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  return {
    url: `http://${host}:${address.port}/v1`, port: address.port, requests,
    close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

module.exports = { startMockServer, estimate };
