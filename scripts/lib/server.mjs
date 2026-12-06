/**
 * Local HTTP + SSE server for `Planners-note`.
 * - Single `/api/events` SSE channel (`file_changed`, `suggestions_updated`, `tasks_updated`, `lease_updated`)
 * - `fs.watch` on document parent dir + sidecar state dir
 * - Auto-exit grace timer after last SSE client disconnects
 * - Strict single-doc session lease verification on ALL mutating routes
 */
import { existsSync, readFileSync, realpathSync, statSync, watch } from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAssetCached, saveUploadedAsset } from './assets.mjs';
import { readJsonSafe, sha256, stateDirFor } from './doc-io.mjs';
import { listVersions } from './history.mjs';
import { acquireLease, publicLeaseView, readLease, renewLease, verifyLease } from './lease.mjs';
import {
  acceptAllSuggestions,
  addNote,
  decideSuggestion,
  deleteNote,
  dispatchCmdk,
  dispatchFlags,
  listNotes,
  listSuggestions,
  listTasks,
  openDocumentSnapshot,
  reopenNote,
  restoreHistoryVersion,
  submitNotes,
  syncDocument,
} from './review-queue.mjs';

const HERE = fileURLToPath(new URL('../..', import.meta.url));
const ASSETS_DIR = realpathSync(join(HERE, 'assets'));
const DEFAULT_HTML_PATH = join(ASSETS_DIR, 'index.html');
const STATIC_MIME = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
});
const staticCache = new Map();

function serveStaticShellAsset(reqPath, res) {
  const rel = reqPath.replace(/^\/+/, '');
  if (!rel || rel.includes('/') || rel.includes('\\') || rel.includes('..')) return false;
  const mime = STATIC_MIME[extname(rel).toLowerCase()];
  if (!mime) return false;
  const full = resolve(ASSETS_DIR, rel);
  if (!full.startsWith(ASSETS_DIR + sep) || !existsSync(full) || !statSync(full).isFile()) return false;
  const real = realpathSync(full);
  if (!real.startsWith(ASSETS_DIR + sep)) return false;
  const st = statSync(real);
  const cached = staticCache.get(real);
  const bytes = cached && cached.mtimeMs === st.mtimeMs ? cached.bytes : readFileSync(real);
  if (!cached || cached.mtimeMs !== st.mtimeMs) {
    staticCache.set(real, { mtimeMs: st.mtimeMs, bytes });
  }
  res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store' });
  res.end(bytes);
  return true;
}
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_IDLE_EXIT_GRACE_MS = 5000;

const BAD_REQUEST_CODES = new Set([
  'sync_request', 'suggest_shape', 'suggest_kind', 'suggest_source', 'suggest_severity',
  'suggest_replacement', 'suggest_request', 'suggest_decision', 'suggest_missing',
  'suggestion_anchor', 'cmdk_prompt', 'flags_empty',
  'note_text', 'note_scope', 'note_id', 'note_missing', 'notes_empty',
  'history_request', 'history_id', 'history_missing',
  'asset_request', 'asset_type', 'asset_content', 'asset_missing',
]);

let cachedIndexHtml = null;
function loadIndexHtml(htmlPath = DEFAULT_HTML_PATH) {
  const st = statSync(htmlPath);
  if (cachedIndexHtml && cachedIndexHtml.path === htmlPath && cachedIndexHtml.mtimeMs === st.mtimeMs) {
    return cachedIndexHtml.bytes;
  }
  const bytes = readFileSync(htmlPath);
  cachedIndexHtml = { path: htmlPath, mtimeMs: st.mtimeMs, bytes };
  return bytes;
}

function sendJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) {
        rejectBody(Object.assign(Error('Request body too large'), { code: 'sync_request' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectBody);
  });
}

function allowWrite(req, res, server, host) {
  const port = server.address()?.port;
  const allowedHost = `${host}:${port}`;
  const allowedOrigin = `http://${allowedHost}`;
  if (req.headers.host !== allowedHost || (req.headers.origin !== undefined && req.headers.origin !== allowedOrigin)) {
    sendJson(res, 403, { ok: false, code: 'forbidden_origin', error: 'Cross-origin write rejected' });
    return false;
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    sendJson(res, 415, { ok: false, code: 'unsupported_content_type', error: 'Expected application/json' });
    return false;
  }
  return true;
}

function extractAuth(payload, req) {
  return {
    sessionId: payload?.session_id ?? req?.headers?.['x-doc-session-id'] ?? null,
    bindToken: payload?.bind_token ?? req?.headers?.['x-doc-bind-token'] ?? null,
  };
}

export async function startServer({
  docPath,
  port = 0,
  host = '127.0.0.1',
  sessionId = null,
  bindToken = null,
  runtime = 'local',
  onTask = null,
  idleExitGraceMs = DEFAULT_IDLE_EXIT_GRACE_MS,
  onClose = null,
  htmlPath = DEFAULT_HTML_PATH,
} = {}) {
  if (!docPath) throw Error('docPath is required');
  const file = realpathSync(resolve(docPath));
  if (!statSync(file).isFile()) throw Error(`Not a file: ${file}`);

  const boundRequested = Boolean(sessionId || bindToken);
  let activeSessionId = null;
  let activeBindToken = null;
  if (boundRequested) {
    const acquired = await acquireLease(file, {
      sessionId,
      bindToken,
      runtime,
      ownerPid: process.pid,
      waiter: false,
      requireToken: true,
    });
    activeSessionId = acquired.lease.session_id;
    activeBindToken = acquired.lease.bind_token;
  } else if ((await readLease(file)).bound) {
    const acquired = await acquireLease(file, {
      sessionId: `local-${process.pid}`,
      runtime,
      ownerPid: process.pid,
      waiter: false,
      requireToken: false,
    });
    activeSessionId = acquired.lease.session_id;
  }

  // Ensure sidecar bucket & baseline exist from startup
  const initialSnap = await openDocumentSnapshot(file);

  const sseClients = new Set();
  let hadSseClient = false;
  let exitTimer = null;
  let closed = false;
  let lastDocSha = initialSnap.sha256;
  const sidecarShas = new Map();

  function broadcast(eventName, data) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function sidecarFileSig(filePath) {
    if (!existsSync(filePath)) return null;
    try {
      return sha256(readFileSync(filePath));
    } catch {
      return null;
    }
  }

  function pollSidecarChanges() {
    const sdir = stateDirFor(file);
    const map = [
      ['suggestions.json', 'suggestions_updated'],
      ['tasks.json', 'tasks_updated'],
      ['lease.json', 'lease_updated'],
      ['notes.json', 'notes_updated'],
    ];
    for (const [name, evName] of map) {
      const full = join(sdir, name);
      const sig = sidecarFileSig(full);
      if (sig && sig !== sidecarShas.get(name)) {
        sidecarShas.set(name, sig);
        if (name === 'lease.json') {
          const rawLease = readJsonSafe(full, {});
          const { bind_token: _secret, ...safe } = rawLease ?? {};
          broadcast(evName, { lease: safe });
        } else {
          broadcast(evName, { updated_at: new Date().toISOString() });
        }
      }
    }
  }

  // Prime sidecar sigs so initial state doesn't re-fire spuriously
  for (const name of ['suggestions.json', 'tasks.json', 'lease.json', 'notes.json']) {
    const sig = sidecarFileSig(join(stateDirFor(file), name));
    if (sig) sidecarShas.set(name, sig);
  }

  const docName = basename(file);
  const docDir = dirname(file);
  const sdir = stateDirFor(file);
  let docWatchTimer = null;
  let stateWatchTimer = null;

  const docWatcher = watch(docDir, (_ev, filename) => {
    if (closed) return;
    if (filename && filename !== docName) return;
    if (docWatchTimer) clearTimeout(docWatchTimer);
    docWatchTimer = setTimeout(() => {
      if (closed || !existsSync(file)) return;
      try {
        const raw = readFileSync(file, 'utf8');
        const nextSha = sha256(raw);
        if (nextSha !== lastDocSha) {
          lastDocSha = nextSha;
          broadcast('file_changed', { sha256: nextSha });
        }
      } catch {
        /* ignore transient rename window */
      }
    }, 15);
  });

  const stateWatcher = watch(sdir, () => {
    if (closed) return;
    if (stateWatchTimer) clearTimeout(stateWatchTimer);
    stateWatchTimer = setTimeout(() => {
      if (!closed) pollSidecarChanges();
    }, 15);
  });

  const enforceLease = async (payload, req) => {
    const { sessionId: sid, bindToken: tok } = extractAuth(payload, req);
    await verifyLease(file, {
      sessionId: sid,
      bindToken: tok,
      allowUnbound: !boundRequested,
    });
  };

  async function deliverTask(task) {
    if (typeof onTask === 'function') {
      try {
        return await onTask(task);
      } catch (err) {
        return { channel: 'wake', task_id: task.id, error: err?.message ?? String(err) };
      }
    }
    return { channel: 'tasks', task_id: task.id, status: task.status };
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}`);
    try {
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(loadIndexHtml(htmlPath));
      }

      if (req.method === 'GET' && serveStaticShellAsset(url.pathname, res)) {
        return;
      }

      if (url.pathname === '/api/events') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET for SSE' });
        if (exitTimer) {
          clearTimeout(exitTimer);
          exitTimer = null;
        }
        hadSseClient = true;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        sseClients.add(res);
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, sha256: lastDocSha })}\n\n`);
        req.on('close', () => {
          sseClients.delete(res);
          if (!closed && hadSseClient && sseClients.size === 0 && Number.isFinite(idleExitGraceMs) && idleExitGraceMs > 0) {
            exitTimer = setTimeout(() => {
              close().catch(() => {});
            }, idleExitGraceMs);
          }
        });
        return;
      }

      if (url.pathname === '/api/doc') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET' });
        const token = url.searchParams.get('bind_token') || null;
        const sid = url.searchParams.get('session_id') || null;
        const snap = await openDocumentSnapshot(file);
        lastDocSha = snap.sha256;
        return sendJson(res, 200, {
          ...snap,
          lease: await publicLeaseView(file, { bindToken: token, sessionId: sid }),
        });
      }

      if (url.pathname === '/api/lease') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET' });
        const token = url.searchParams.get('bind_token') || null;
        const sid = url.searchParams.get('session_id') || null;
        return sendJson(res, 200, { ok: true, lease: await publicLeaseView(file, { bindToken: token, sessionId: sid }) });
      }

      if (url.pathname === '/api/lease/heartbeat') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        const { sessionId: sid, bindToken: tok } = extractAuth(payload, req);
        const renewed = await renewLease(file, {
          sessionId: sid,
          bindToken: tok,
          ownerPid: payload.owner_pid ?? null,
          ttlMs: payload.ttl_ms,
          waiter: Boolean(payload.waiter),
          role: payload.role ?? null,
        });
        return sendJson(res, 200, { ok: true, lease: await publicLeaseView(renewed.lease) });
      }

      if (url.pathname === '/api/sync') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const out = await syncDocument(file, payload);
        lastDocSha = out.sha256;
        broadcast('file_changed', { sha256: out.sha256 });
        if (out.conflicts.length > 0) broadcast('suggestions_updated', { added: out.conflicts.length });
        return sendJson(res, 200, { ...out, lease: await publicLeaseView(file, extractAuth(payload, req)) });
      }

      if (url.pathname === '/api/suggestions') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET' });
        return sendJson(res, 200, await listSuggestions(file));
      }

      if (url.pathname === '/api/suggest/decide') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const out = await decideSuggestion(file, payload);
        if (out.applied) {
          lastDocSha = out.sha256;
          broadcast('file_changed', { sha256: out.sha256 });
        }
        broadcast('suggestions_updated', { id: out.suggestion.id, status: out.suggestion.status });
        return sendJson(res, 200, out);
      }

      if (url.pathname === '/api/suggest/accept-all') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const out = await acceptAllSuggestions(file, payload);
        if (out.applied > 0) {
          lastDocSha = out.sha256;
          broadcast('file_changed', { sha256: out.sha256 });
        }
        broadcast('suggestions_updated', { applied: out.applied });
        return sendJson(res, 200, out);
      }

      if (url.pathname === '/api/cmdk') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const { sessionId: sid } = extractAuth(payload, req);
        const out = await dispatchCmdk(file, { ...payload, sessionId: sid ?? activeSessionId });
        const dispatch = await deliverTask(out.task);
        broadcast('tasks_updated', { task_id: out.task.id, kind: 'cmdk' });
        return sendJson(res, 200, { ...out, dispatch });
      }

      if (url.pathname === '/api/flags/verify') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const { sessionId: sid } = extractAuth(payload, req);
        const out = await dispatchFlags(file, { ...payload, sessionId: sid ?? activeSessionId });
        const dispatch = await deliverTask(out.task);
        broadcast('tasks_updated', { task_id: out.task.id, kind: 'flag_verify' });
        return sendJson(res, 200, { ...out, dispatch });
      }

      if (url.pathname === '/api/notes') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET' });
        return sendJson(res, 200, await listNotes(file));
      }

      if (url.pathname === '/api/note') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        return sendJson(res, 200, await addNote(file, payload));
      }

      if (url.pathname === '/api/note/delete') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        return sendJson(res, 200, await deleteNote(file, payload));
      }

      if (url.pathname === '/api/note/reopen') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        return sendJson(res, 200, await reopenNote(file, payload));
      }

      if (url.pathname === '/api/note/submit') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const { sessionId: sid } = extractAuth(payload, req);
        const out = await submitNotes(file, { sessionId: sid ?? activeSessionId });
        const dispatch = await deliverTask(out.task);
        broadcast('tasks_updated', { task_id: out.task.id, kind: 'notes' });
        return sendJson(res, 200, { ...out, dispatch });
      }

      if (url.pathname === '/api/tasks') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET' });
        return sendJson(res, 200, await listTasks(file));
      }

      if (url.pathname === '/api/history') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET' });
        return sendJson(res, 200, { ok: true, ...listVersions(file) });
      }

      if (url.pathname === '/api/history/restore') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const out = await restoreHistoryVersion(file, payload);
        lastDocSha = out.sha256;
        broadcast('file_changed', { sha256: out.sha256 });
        return sendJson(res, 200, out);
      }

      if (url.pathname === '/api/assets/upload') {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use POST' });
        if (!allowWrite(req, res, server, host)) return;
        const payload = JSON.parse((await readBody(req)) || '{}');
        await enforceLease(payload, req);
        const uploaded = saveUploadedAsset(file, {
          filename: payload.filename,
          ext: payload.ext,
          bytesBase64: payload.bytes_base64,
          sourcePath: payload.source_path,
        });
        return sendJson(res, 200, uploaded);
      }

      if (url.pathname === '/asset') {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, code: 'method', error: 'Use GET' });
        const rel = url.searchParams.get('path') ?? '';
        const asset = readAssetCached(file, rel);
        if (!asset) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        const headers = {
          'content-type': asset.mime,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        };
        if (asset.mime === 'image/svg+xml') {
          headers['content-security-policy'] = "sandbox; script-src 'none'";
        }
        res.writeHead(200, headers);
        return res.end(asset.buffer);
      }

      return sendJson(res, 404, { ok: false, code: 'not_found', error: 'Route not found' });
    } catch (err) {
      const status = BAD_REQUEST_CODES.has(err?.code) || err instanceof SyntaxError ? 400 : 409;
      return sendJson(res, status, {
        ok: false,
        code: err?.code ?? (err instanceof SyntaxError ? 'bad_json' : 'server_error'),
        error: err?.message ?? String(err),
        ...(err?.details ? { details: err.details } : {}),
      });
    }
  });

  async function close() {
    if (closed) return;
    closed = true;
    if (exitTimer) clearTimeout(exitTimer);
    if (docWatchTimer) clearTimeout(docWatchTimer);
    if (stateWatchTimer) clearTimeout(stateWatchTimer);
    docWatcher.close();
    stateWatcher.close();
    for (const client of sseClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    server.closeAllConnections?.();
    await new Promise((done) => server.close(() => done()));
    if (typeof onClose === 'function') onClose();
  }

  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(port, host, done);
  });

  const addr = server.address();
  const baseUrl = `http://${host}:${addr.port}`;
  const url = activeBindToken ? `${baseUrl}/#session=${encodeURIComponent(activeBindToken)}` : baseUrl;

  return {
    url,
    baseUrl,
    port: addr.port,
    path: file,
    sessionId: activeSessionId,
    bindToken: activeBindToken,
    close,
  };
}
