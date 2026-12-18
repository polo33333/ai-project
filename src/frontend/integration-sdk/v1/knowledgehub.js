/*!
 * KnowledgeHub Integration SDK v1.0.0
 * For host systems registered as OAuth 2.0 clients of KnowledgeHub (RFC 7523 JWT bearer grant).
 *
 *   KnowledgeHub.init({
 *     clientId: 'rftpms',                                   // required: client_id of the registration
 *     getAssertion: async () => '<JWT signed by the host>', // required: user assertion (≤ 5 min, single use)
 *     onAction: async ({ id, params, auditId }) => ({ status: 'ok' }), // optional: perform a proposed action
 *     autoAction: ({ id, params }) => false,                // optional: true = run this action without a click
 *     getContext: () => ({ page: { title, path }, actions: ['map.filterBts'] }), // optional: page the user is on
 *     scope: 'chat chat:data actions feedback',             // optional: subset of the registered scope
 *     title, greeting, color, position: 'right'|'left', theme: 'auto'|'light'|'dark',
 *     width: 320–720, height: 420–900,                      // optional: panel size in px (desktop)
 *     sessionKey: '<opaque id of this sign-in>'             // optional: changes at every sign-in of the host user
 *   });
 * The conversation of a browser tab survives page changes of the host (sessionStorage),
 * until "new conversation", a change of the signed-in user, or a new sessionKey (sign out and in
 * again, or the host session expired and the user signed in again).
 *   KnowledgeHub.open(); KnowledgeHub.close(); KnowledgeHub.destroy();
 *   KnowledgeHub.on('ready' | 'error', handler);
 *
 * autoAction is synchronous and decided by the host only (typically: the action only changes the
 * view of the page already open). The first accepted action of a new answer runs once through
 * onAction, with the same permission checks; answers restored after a page change never auto-run.
 * getContext is asked at each question: page title (≤ 100 chars), path (≤ 200) and the ids of actions
 * that apply in place on that page. The AI then prefers those actions (on a map: questions about
 * what the map shows become map filters). It only orders suggestions; it never grants permissions.
 * onAction must check permissions itself; the AI only proposes. It resolves to
 * { status: 'ok' | 'forbidden' | 'invalid' | 'failed' | 'cancelled' }.
 * The SDK keeps access tokens in memory only (never localStorage).
 */
(function () {
  'use strict';
  if (window.KnowledgeHub && window.KnowledgeHub.version) return;
  const script = document.currentScript;
  const apiBase = new URL(script ? script.src : location.href).origin;
  const WIDGET_VERSION = '20261219-thinking-avatar';
  const listeners = { ready: [], error: [] };
  let loaded = false;

  function emit(name, value) {
    for (const handler of listeners[name] || []) { try { handler(value); } catch (_) { /* a host handler must not break the widget */ } }
  }

  function host() {
    return document.getElementById('knowledgehub-embed-host');
  }

  function root() {
    return host()?.shadowRoot?.querySelector('.kh-embed-root') || null;
  }

  function init(options) {
    if (loaded) throw new Error('KnowledgeHub.init() chỉ gọi một lần.');
    const config = options || {};
    if (typeof config.clientId !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(config.clientId)) throw new Error('KnowledgeHub.init: "clientId" không hợp lệ.');
    if (typeof config.getAssertion !== 'function') throw new Error('KnowledgeHub.init: cần hàm "getAssertion".');
    if (config.onAction !== undefined && typeof config.onAction !== 'function') throw new Error('KnowledgeHub.init: "onAction" phải là hàm.');
    if (config.autoAction !== undefined && typeof config.autoAction !== 'function') throw new Error('KnowledgeHub.init: "autoAction" phải là hàm.');
    if (config.getContext !== undefined && typeof config.getContext !== 'function') throw new Error('KnowledgeHub.init: "getContext" phải là hàm.');
    loaded = true;
    window.KnowledgeHubIntegration = Object.freeze({
      clientId: config.clientId,
      scope: typeof config.scope === 'string' ? config.scope : '',
      // Opaque id of the host sign-in: a stored conversation of another sign-in is not restored.
      sessionKey: typeof config.sessionKey === 'string' && config.sessionKey.length <= 200 ? config.sessionKey : '',
      getAssertion: () => Promise.resolve(config.getAssertion()),
      onAction: config.onAction ? action => Promise.resolve(config.onAction(Object.freeze({ ...action }))) : undefined,
      autoAction: config.onAction && config.autoAction ? action => {
        try { return config.autoAction(Object.freeze({ ...action })) === true; } catch (_) { return false; }
      } : undefined,
      // Plain JSON copy: no functions or DOM nodes leave the host.
      getContext: config.getContext ? () => {
        try { const value = JSON.parse(JSON.stringify(config.getContext() ?? null)); return value && typeof value === 'object' ? value : null; } catch (_) { return null; }
      } : undefined
    });
    const widget = document.createElement('script');
    widget.src = `${apiBase}/embed/knowledgehub-chat.js?v=${WIDGET_VERSION}`;
    widget.async = true;
    widget.dataset.integration = '1';
    widget.dataset.apiBase = apiBase;
    for (const key of ['title', 'greeting', 'color', 'position', 'theme']) {
      if (typeof config[key] === 'string' && config[key]) widget.dataset[key] = config[key];
    }
    for (const key of ['width', 'height']) {
      if (Number.isFinite(config[key])) widget.dataset[key] = String(Math.round(config[key]));
    }
    widget.onload = () => emit('ready');
    widget.onerror = () => { loaded = false; emit('error', new Error('Không tải được trợ lý AI.')); };
    (document.body || document.head).appendChild(widget);
  }

  function setOpen(open) {
    const node = root();
    if (!node || node.classList.contains('open') === open) return;
    node.querySelector('.kh-embed-toggle')?.click();
  }

  window.KnowledgeHub = Object.freeze({
    version: '1.0.0',
    init,
    open: () => setOpen(true),
    close: () => setOpen(false),
    destroy: () => { host()?.destroyEmbed?.(); loaded = false; },
    on: (name, handler) => { if (listeners[name] && typeof handler === 'function') listeners[name].push(handler); }
  });
})();
