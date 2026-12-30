/**
 * Dual-host transport for `Planners-note`:
 *   - Local HTTP + SSE (`/api/*` + `EventSource('/api/events')`) — ZERO polling!
 *   - DSH Sidebar (`ReviewBridge` `review.command(...)` + `review.on('changed', ...)` + `review.wake(...)`)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppTransport = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ROUTES = {
    open: '/api/doc',
    sync: '/api/sync',
    lease: '/api/lease',
    suggestions: '/api/suggestions',
    suggest_decide: '/api/suggest/decide',
    suggest_accept_all: '/api/suggest/accept-all',
    flags_verify: '/api/flags/verify',
    notes: '/api/notes',
    note_add: '/api/note',
    note_update: '/api/note/update',
    note_delete: '/api/note/delete',
    note_reopen: '/api/note/reopen',
    note_submit: '/api/note/submit',
    tasks: '/api/tasks',
    task_release: '/api/task/release',
    task_cancel: '/api/task/cancel',
    history: '/api/history',
    restore: '/api/history/restore',
    asset_upload: '/api/assets/upload',
  };

  function bridgeUsable() {
    const inFrame = globalThis.parent && globalThis.parent !== globalThis;
    return typeof globalThis.ReviewBridge !== 'undefined' && (inFrame || typeof globalThis.__REVIEW_BASE__ === 'string');
  }

  async function httpJson(path, body) {
    const init = body === undefined
      ? undefined
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    const response = await fetch(path, init);
    let receipt;
    try {
      receipt = await response.json();
    } catch {
      receipt = {};
    }
    if (!receipt || typeof receipt !== 'object') receipt = {};
    if (typeof receipt.ok !== 'boolean') receipt.ok = response.ok;
    if (!response.ok) receipt.ok = false;
    receipt.http_status = response.status;
    if (typeof receipt.status !== 'string') receipt.status = response.status;
    return receipt;
  }

  function localTransport() {
    const send = (route, body) => httpJson(ROUTES[route], body);
    const withQuery = (path, query) => {
      if (!query || typeof query !== 'object') return path;
      const params = new URLSearchParams();
      if (query.bind_token) params.set('bind_token', query.bind_token);
      if (query.session_id) params.set('session_id', query.session_id);
      const qs = params.toString();
      return qs ? `${path}?${qs}` : path;
    };

    return {
      mode: 'local',
      send,
      open: (query) => httpJson(withQuery(ROUTES.open, query)),
      sync: (body) => send('sync', body),
      lease: (query) => httpJson(withQuery(ROUTES.lease, query)),
      suggestions: () => httpJson(ROUTES.suggestions),
      decideSuggestion: (body) => send('suggest_decide', body),
      acceptAllSuggestions: (body) => send('suggest_accept_all', body),
      flagsVerify: (body) => send('flags_verify', body),
      notes: () => httpJson(ROUTES.notes),
      addNote: (body) => send('note_add', body),
      noteUpdate: (body) => send('note_update', body),
      updateNote: (body) => send('note_update', body),
      deleteNote: (body) => send('note_delete', body),
      reopenNote: (body) => send('note_reopen', body),
      submitNotes: (body) => send('note_submit', body),
      tasks: (query) => {
        if (!query || typeof query !== 'object') return httpJson(ROUTES.tasks);
        const params = new URLSearchParams();
        if (query.status) params.set('status', query.status);
        if (query.all || query.includeAll || query.include_all) params.set('all', 'true');
        const qs = params.toString();
        return httpJson(qs ? `${ROUTES.tasks}?${qs}` : ROUTES.tasks);
      },
      releaseTask: (body) => send('task_release', body),
      cancelTask: (body) => send('task_cancel', body),
      history: () => httpJson(ROUTES.history),
      restore: (body) => send('restore', body),
      uploadAsset: (body) => send('asset_upload', body),
      imageUrl: (path, version) => {
        const base = `/asset?path=${encodeURIComponent(path)}`;
        const stamp = typeof version === 'string' ? version.slice(0, 12) : '';
        return Promise.resolve(stamp ? `${base}&v=${encodeURIComponent(stamp)}` : base);
      },
      subscribe: (handlers = {}) => {
        if (typeof EventSource === 'undefined') return () => {};
        const es = new EventSource('/api/events');
        let connectedOnce = false;
        const names = ['connected', 'file_changed', 'suggestions_updated', 'tasks_updated', 'lease_updated', 'notes_updated'];
        for (const ev of names) {
          es.addEventListener(ev, (msg) => {
            let data = {};
            try { data = msg.data ? JSON.parse(msg.data) : {}; } catch { data = {}; }
            handlers[ev]?.(data);
            // SSE has no replay log. Re-read sidecars even when Markdown did not change.
            if (ev === 'connected') {
              if (connectedOnce) {
                handlers.lease_updated?.({});
                handlers.tasks_updated?.({});
                handlers.notes_updated?.({});
                handlers.suggestions_updated?.({});
              }
              connectedOnce = true;
            }
          });
        }
        es.onerror = () => { handlers.error?.(); };
        return () => es.close();
      },
    };
  }

  function sidebarTransport(review) {
    if (!Array.isArray(review.capabilities) || !review.capabilities.includes('command')) {
      throw Error('侧栏宿主未声明 command 能力');
    }
    const send = async (route, body) => {
      const receipt = await review.command({ route, body: body || {} });
      if (!receipt || typeof receipt !== 'object') throw Error(`侧栏命令 ${route} 无回执`);
      return receipt;
    };
    const dispatchWithWake = async (route, payload) => {
      const receipt = await send(route, payload);
      const dispatch = receipt.dispatch || {};
      if (receipt.ok && dispatch.channel === 'wake') {
        if (typeof review.wake === 'function') {
          try {
            const woke = await review.wake({ unit: receipt.task?.id, text: dispatch.text });
            receipt.dispatch = { ...dispatch, woke: woke?.ok !== false };
          } catch (error) {
            receipt.dispatch = { ...dispatch, woke: false, error: error?.message ?? String(error) };
          }
        }
      }
      return receipt;
    };

    return {
      mode: 'sidebar',
      canWake: typeof review.wake === 'function',
      send,
      open: (body) => send('open', body),
      sync: (body) => send('sync', body),
      lease: (body) => send('lease', body),
      suggestions: () => send('suggestions'),
      decideSuggestion: (body) => send('suggest_decide', body),
      acceptAllSuggestions: (body) => send('suggest_accept_all', body),
      flagsVerify: (body) => dispatchWithWake('flags_verify', body),
      notes: () => send('notes'),
      addNote: (body) => send('note_add', body),
      noteUpdate: (body) => send('note_update', body),
      updateNote: (body) => send('note_update', body),
      deleteNote: (body) => send('note_delete', body),
      reopenNote: (body) => send('note_reopen', body),
      submitNotes: (body) => dispatchWithWake('note_submit', body),
      tasks: (body) => send('tasks', body),
      releaseTask: (body) => send('task_release', body),
      cancelTask: (body) => send('task_cancel', body),
      history: () => send('history'),
      restore: (body) => send('restore', body),
      uploadAsset: (body) => send('asset_upload', body),
      mermaidBundle: (body) => send('mermaid_bundle', body),
      imageUrl: (path, version) => review.asset(String(path), version ? { v: version } : undefined),
      subscribe: (handlers = {}) => {
        if (typeof review.on === 'function') {
          review.on('changed', (payload) => {
            handlers.file_changed?.(payload);
            handlers.suggestions_updated?.(payload);
            handlers.tasks_updated?.(payload);
            handlers.notes_updated?.(payload);
            handlers.lease_updated?.(payload);
          });
        }
        return () => {};
      },
    };
  }

  async function connect() {
    if (bridgeUsable()) {
      const review = await Promise.race([
        Promise.resolve().then(() => globalThis.ReviewBridge.connect()),
        new Promise((_, reject) => setTimeout(() => reject(Error('侧栏桥接超时')), 1500)),
      ]);
      return sidebarTransport(review);
    }
    return localTransport();
  }

  return { connect, ROUTES };
});
