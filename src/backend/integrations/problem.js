'use strict';
// Error responses in the standard shapes: RFC 6749 §5.2 for the token
// endpoint, RFC 6750 §3 for Bearer-protected APIs, RFC 9457 elsewhere.

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

function json(res, status, body, headers = {}) {
  if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8', ...NO_STORE, ...headers });
  res.end(JSON.stringify(body));
}

function oauthError(res, status, error, description, headers = {}) {
  json(res, status, { error, ...(description ? { error_description: description } : {}) }, headers);
}

function quote(value) {
  return String(value).replace(/["\\]/g, '');
}

// RFC 6750 §3: error_description is US-ASCII, so the header carries a fixed
// English text; the Vietnamese description goes in the problem body.
const ASCII_DESCRIPTIONS = {
  invalid_request: 'The request is missing a required parameter or is malformed',
  invalid_token: 'The access token is expired, revoked, malformed or invalid',
  insufficient_scope: 'The access token does not have the required scope'
};

// error: invalid_request | invalid_token | insufficient_scope (or none for "no token")
function bearerError(res, status, error, description, scope) {
  const parts = ['realm="knowledgehub"'];
  if (error) parts.push(`error="${quote(error)}"`);
  if (error && ASCII_DESCRIPTIONS[error]) parts.push(`error_description="${ASCII_DESCRIPTIONS[error]}"`);
  if (scope) parts.push(`scope="${quote(scope).replace(/[^\x20-\x7e]/g, '')}"`);
  problem(res, status, { type: `urn:knowledgehub:problem:${error || 'unauthorized'}`, title: description || 'Cần thẻ truy cập.' }, { 'WWW-Authenticate': `Bearer ${parts.join(', ')}` });
}

function problem(res, status, { type = 'about:blank', title, detail, ...extra }, headers = {}) {
  if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
  res.writeHead(status, { 'Content-Type': 'application/problem+json; charset=UTF-8', ...NO_STORE, ...headers });
  res.end(JSON.stringify({ type, title, status, ...(detail ? { detail } : {}), ...extra }));
}

module.exports = { NO_STORE, json, oauthError, bearerError, problem };
