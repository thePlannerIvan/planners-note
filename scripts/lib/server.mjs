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
import { readAssetCached } from './assets.mjs';
import { sha256, stateDirFor } from './doc-io.mjs';
import { acquireLease, isPidAlive, leasePathFor, presencePathFor, readLease, readPublicLeaseSync } from './lease.mjs';
import { openDocumentSnapshot, syncSidecarHead } from './review-queue.mjs';
import { dispatchRoute, httpStatusForError, resolveHttpRoute } from './router.mjs';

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
export const DEFAULT_IDLE_EXIT_GRACE_MS = 120_000;
const SSE_KEEPALIVE_MS = 25_000;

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
    sessionId: (payload?.session_id || req?.headers?.['x-doc-session-id']) || null,
    bindToken: (payload?.bind_token || req?.headers?.['x-doc-bind-token']) || null,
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
    await acquireLease(file, {
      sessionId: `local-${process.pid}`,
      runtime,
      ownerPid: process.pid,
      waiter: false,
      requireToken: false,
    });
  }

  // Ensure sidecar bucket & baseline exist from startup
  const initialSnap = await openDocumentSnapshot(file);

  const sseClients = new Set();
  let hadSseClient = false;
  let activeHttpRequests = 0;
  let exitTimer = null;
  let closed = false;
  let lastDocSha = initialSnap.sha256;
  const sidecarShas = new Map();

  const WATCHED_SIDECAR_LIST = [
    'suggestions.json',
    'tasks.json',
    'notes.json',
    'lease.json',
    'presence.json',
    'lease-history.json',
  ];
  const LEASE_SIDECAR_FILES = new Set(['lease.json', 'presence.json', 'lease-history.json']);
  const CONTENT_SIDECAR_MAP = [
    ['suggestions.json', 'suggestions_updated'],
    ['tasks.json', 'tasks_updated'],
    ['notes.json', 'notes_updated'],
  ];

  function matchWatchedSidecar(filename) {
    if (!filename) return '*';
    for (const name of WATCHED_SIDECAR_LIST) {
      if (filename === name || filename.startsWith(`${name}.`)) return name;
    }
    return null;
  }

  function leaseTransitionSig(view) {
    if (!view) return 'null';
    return JSON.stringify([
      view.session_id ?? null,
      Boolean(view.bound),
      Boolean(view.requires_token),
      view.runtime ?? null,
      view.status ?? null,
      view.taken_by ?? null,
      Boolean(view.waiter_online),
      view.waiter?.pid ?? null,
      view.offline_reason ?? null,
    ]);
  }

  const leaseFile = leasePathFor(file);
  const presenceFile = presencePathFor(file);

  function statSigOf(filePath) {
    try {
      const st = statSync(filePath);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  }

  let lastLeaseView = readPublicLeaseSync(file);
  let lastLeaseSig = leaseTransitionSig(lastLeaseView);
  let lastLeaseFileStat = statSigOf(leaseFile);
  let lastPresenceFileStat = statSigOf(presenceFile);
  let presenceMonitorTimer = null;
  let sseKeepaliveTimer = null;

  function armIdleExitTimer() {
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (
      !closed
      && hadSseClient
      && sseClients.size === 0
      && activeHttpRequests === 0
      && Number.isFinite(idleExitGraceMs)
      && idleExitGraceMs > 0
    ) {
      exitTimer = setTimeout(() => {
        if (sseClients.size > 0 || activeHttpRequests > 0) {
          armIdleExitTimer();
          return;
        }
        close().catch(() => {});
      }, idleExitGraceMs);
    }
  }

  function syncSseKeepalive() {
    if (sseClients.size > 0 && !closed) {
      if (!sseKeepaliveTimer) {
        sseKeepaliveTimer = setInterval(() => {
          if (closed || sseClients.size === 0) {
            syncSseKeepalive();
            return;
          }
          for (const client of sseClients) {
            try {
              client.write(': keepalive\n\n');
            } catch {
              sseClients.delete(client);
            }
          }
          if (sseClients.size === 0) {
            syncPresenceMonitor();
            syncSseKeepalive();
            armIdleExitTimer();
          }
        }, SSE_KEEPALIVE_MS);
        sseKeepaliveTimer.unref?.();
      }
    } else if (sseKeepaliveTimer) {
      clearInterval(sseKeepaliveTimer);
      sseKeepaliveTimer = null;
    }
  }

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

  function pollLeaseTransition() {
    lastLeaseFileStat = statSigOf(leaseFile);
    lastPresenceFileStat = statSigOf(presenceFile);
    const nextView = readPublicLeaseSync(file);
    const nextSig = leaseTransitionSig(nextView);
    if (nextSig !== lastLeaseSig) {
      lastLeaseView = nextView;
      lastLeaseSig = nextSig;
      broadcast('lease_updated', { lease: nextView });
    }
  }

  // Lightweight stat-only + PID-liveness monitor while SSE clients are connected:
  // - Zero file writes, zero write.lock, zero JSON reads when file stat metadata is unchanged.
  // - Guarantees delivery of presence/takeover transitions even if OS FSEvents coalesces/drops
  //   a fresh-directory event or a waiter process crashes via SIGKILL.
  function syncPresenceMonitor() {
    if (sseClients.size > 0 && !closed) {
      if (!presenceMonitorTimer) {
        presenceMonitorTimer = setInterval(() => {
          if (closed || sseClients.size === 0) {
            syncPresenceMonitor();
            return;
          }
          const curLeaseStat = statSigOf(leaseFile);
          const curPresenceStat = statSigOf(presenceFile);
          const curPid = lastLeaseView?.waiter_online ? lastLeaseView.waiter?.pid : null;
          const waiterDied = Boolean(curPid && !isPidAlive(curPid));
          if (curLeaseStat !== lastLeaseFileStat || curPresenceStat !== lastPresenceFileStat || waiterDied) {
            pollLeaseTransition();
          }
        }, 250);
        presenceMonitorTimer.unref?.();
      }
    } else if (presenceMonitorTimer) {
      clearInterval(presenceMonitorTimer);
      presenceMonitorTimer = null;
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

  function pollSidecarChanges(changedFiles = null) {
    const sdir = stateDirFor(file);
    const checkAll = !changedFiles || changedFiles.has('*');
    for (const [name, evName] of CONTENT_SIDECAR_MAP) {
      if (!checkAll && !changedFiles.has(name)) continue;
      const full = join(sdir, name);
      const sig = sidecarFileSig(full);
      if (sig && sig !== sidecarShas.get(name)) {
        sidecarShas.set(name, sig);
        broadcast(evName, { updated_at: new Date().toISOString() });
      }
    }
    const leaseTouched = checkAll || [...LEASE_SIDECAR_FILES].some((name) => changedFiles.has(name));
    if (leaseTouched) {
      pollLeaseTransition();
    }
  }

  // Prime sidecar sigs so initial state doesn't re-fire spuriously
  for (const [name] of CONTENT_SIDECAR_MAP) {
    const sig = sidecarFileSig(join(stateDirFor(file), name));
    if (sig) sidecarShas.set(name, sig);
  }

  const docName = basename(file);
  const docDir = dirname(file);
  const sdir = stateDirFor(file);
  let docWatchTimer = null;
  let stateWatchTimer = null;
  const pendingSidecarFiles = new Set();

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
          syncSidecarHead(file, { source: 'external_watch' }).catch(() => {});
          broadcast('file_changed', { sha256: nextSha });
        }
      } catch {
        /* ignore transient rename window */
      }
    }, 15);
  });

  const stateWatcher = watch(sdir, (_ev, filename) => {
    if (closed) return;
    const matched = matchWatchedSidecar(filename);
    if (!matched) return;
    pendingSidecarFiles.add(matched);
    if (stateWatchTimer) clearTimeout(stateWatchTimer);
    stateWatchTimer = setTimeout(() => {
      const batch = new Set(pendingSidecarFiles);
      pendingSidecarFiles.clear();
      if (!closed) pollSidecarChanges(batch);
    }, 15);
  });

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
    let trackedHttp = true;
    activeHttpRequests += 1;
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    const releaseHttpRequest = () => {
      if (!trackedHttp) return;
      trackedHttp = false;
      activeHttpRequests = Math.max(0, activeHttpRequests - 1);
      armIdleExitTimer();
    };
    res.once('finish', releaseHttpRequest);
    res.once('close', releaseHttpRequest);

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
        trackedHttp = false;
        activeHttpRequests = Math.max(0, activeHttpRequests - 1);
        if (exitTimer) {
          clearTimeout(exitTimer);
          exitTimer = null;
        }
        hadSseClient = true;
        req.setTimeout?.(0);
        res.setTimeout?.(0);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        sseClients.add(res);
        syncPresenceMonitor();
        syncSseKeepalive();
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, sha256: lastDocSha })}\n\n`);
        req.on('close', () => {
          sseClients.delete(res);
          syncPresenceMonitor();
          syncSseKeepalive();
          armIdleExitTimer();
        });
        return;
      }

      const httpRoute = resolveHttpRoute(url.pathname);
      if (httpRoute) {
        if (req.method !== httpRoute.method) {
          return sendJson(res, 405, { ok: false, code: 'method', error: `Use ${httpRoute.method}` });
        }
        let payload = {};
        if (httpRoute.mutating) {
          if (!allowWrite(req, res, server, host)) return;
          const parsed = JSON.parse((await readBody(req)) || '{}');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw Object.assign(Error('Request body must be a JSON object'), { code: 'sync_request' });
          }
          payload = parsed;
        } else {
          for (const [k, v] of url.searchParams.entries()) {
            if (v !== '') payload[k] = v;
          }
        }
        const out = await dispatchRoute(httpRoute.route, payload, {
          docPath: file,
          auth: extractAuth(payload, req),
          allowUnbound: !boundRequested,
          activeSessionId,
          deliverTask,
          browser: true,
          emit: (eventName, data) => {
            if (eventName === 'doc_sha') {
              lastDocSha = data.sha256;
              return;
            }
            const sidecarFile = eventName === 'suggestions_updated'
              ? 'suggestions.json'
              : eventName === 'tasks_updated'
                ? 'tasks.json'
                : eventName === 'notes_updated'
                  ? 'notes.json'
                  : null;
            if (sidecarFile) {
              const sig = sidecarFileSig(join(sdir, sidecarFile));
              if (sig) sidecarShas.set(sidecarFile, sig);
            }
            broadcast(eventName, data);
          },
        });
        const status = out?.ok === false ? httpStatusForError(out) : 200;
        return sendJson(res, status, out);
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
      const status = httpStatusForError(err);
      return sendJson(res, status, {
        ok: false,
        code: err?.code ?? (err instanceof SyntaxError ? 'bad_json' : 'server_error'),
        error: err?.message ?? String(err),
        ...(err?.details ? { details: err.details } : {}),
      });
    }
  });
  // Disable Node's default 5-minute requestTimeout so long-lived SSE streams are never severed mid-session.
  server.requestTimeout = 0;

  async function close() {
    if (closed) return;
    closed = true;
    if (exitTimer) clearTimeout(exitTimer);
    if (docWatchTimer) clearTimeout(docWatchTimer);
    if (stateWatchTimer) clearTimeout(stateWatchTimer);
    if (presenceMonitorTimer) {
      clearInterval(presenceMonitorTimer);
      presenceMonitorTimer = null;
    }
    if (sseKeepaliveTimer) {
      clearInterval(sseKeepaliveTimer);
      sseKeepaliveTimer = null;
    }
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
    requestTimeout: server.requestTimeout,
    close,
  };
}
