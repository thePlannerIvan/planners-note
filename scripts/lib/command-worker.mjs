/**
 * Command & `worker_stdio` Transport Adapter (`review-backend/1`):
 *   - Single-shot `--command-json` execution
 *   - Persistent NDJSON `--worker-stdio` loop with external file watch syncing `head.json`
 *   - Delegates all business routing and browser/model boundaries to `./router.mjs`
 */
import { existsSync, readFileSync, watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { taskNotice } from './desktop-feedback.mjs';
import { acquireLease, readLease } from './lease.mjs';
import { sha256 } from './doc-io.mjs';
import { syncSidecarHead } from './doc-sync.mjs';
import { dispatchRoute, MODEL_ONLY_ROUTES, resolveRouteName, ROUTES } from './router.mjs';
import { fail } from './sidecar-store.mjs';
import {
  docBindingOf,
  loadSurfaceFromEnv,
  validateContainedSurface,
} from './surface.mjs';

const CLI_ENTRY_PATH = fileURLToPath(new URL('../planners-note.mjs', import.meta.url));

function dispatchReceipt(surface, task) {
  return {
    channel: task.active_delivery ? 'wake' : 'tasks',
    task_id: task.id,
    status: task.status,
    mode: 'queue',
    text: taskNotice(task),
    next: surface?.file ? `node ${CLI_ENTRY_PATH} tasks ${surface.file}` : '',
  };
}

function errorReceipt(err) {
  return {
    ok: false,
    code: err?.code ?? 'planners_note_command',
    error: err?.message ?? String(err),
    ...(err?.details ? { details: err.details } : {}),
  };
}

export async function runCommand(surface, payload, { browser = true, hostEnv = {} } = {}) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      fail('command_shape', 'Command must be a JSON object');
    }
    const route = payload.route ?? payload.op;
    if (typeof route !== 'string' || !route) fail('command_shape', 'Command requires non-empty route or op');
    const body = payload.body === undefined ? {} : payload.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail('command_shape', 'Command body must be a JSON object');
    }
    const canonical = resolveRouteName(route);
    if (browser && (MODEL_ONLY_ROUTES.has(route) || (canonical && MODEL_ONLY_ROUTES.has(canonical)))) {
      fail('command_operation', `Browser cannot execute model-only route "${route}"`);
    }
    if (!canonical) fail('command_operation', `Unknown route: ${route}`);
    const { docPath } = docBindingOf(surface);
    // A shared worker may serve different conversations. Trust only this envelope.
    const thread = surface.host === 'dsh' && hostEnv?.PLANNERS_ORIGIN_HOST === 'dsh'
      ? hostEnv.PLANNERS_ORIGIN_THREAD?.trim() : null;
    let auth;
    if (thread) {
      if (canonical === 'open') {
        await acquireLease(docPath, { sessionId: thread, runtime: 'dsh', takeover: false }).catch(err => {
          if (err.code !== 'lease_busy') throw err;
        });
      }
      const lease = await readLease(docPath, { sessionId: thread });
      const owned = lease.runtime === 'dsh' && lease.status === 'active' && lease.session_id === thread;
      auth = { sessionId: thread, bindToken: owned ? lease.bind_token : null };
      // Reject stale views even if a page knows a different writer's token.
      if (!owned && ROUTES[canonical].mutating) {
        fail('session_superseded', '文档已由其他会话接管');
      }
    }
    const out = await dispatchRoute(canonical, body, {
      docPath,
      auth,
      allowUnbound: !thread,
      activeDelivery: Boolean(thread),
      activeSessionId: thread,
      deliverTask: (task) => dispatchReceipt(surface, task),
      browser,
    });
    if (out.lease && thread) out.lease.active_delivery = Boolean(auth.bindToken);
    return out;
  } catch (err) {
    return errorReceipt(err);
  }
}

export async function runCommandJson({ rootArg = null, browser = true, rawInput = null } = {}) {
  try {
    const raw = typeof rawInput === 'string' ? rawInput : readFileSync(0, 'utf8');
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      fail('command_shape', 'stdin is not valid JSON');
    }
    const surface = loadSurfaceFromEnv(rootArg);
    return await runCommand(surface, payload, { browser, hostEnv: process.env });
  } catch (err) {
    return errorReceipt(err);
  }
}

export async function runWorkerStdio({
  rootArg = null,
  browser = true,
  input = process.stdin,
  output = process.stdout,
} = {}) {
  const watchedDocs = new Map();
  const ensureWorkerDocWatch = (surface) => {
    let docPath;
    try {
      docPath = docBindingOf(surface).docPath;
    } catch {
      return;
    }
    if (watchedDocs.has(docPath)) return;
    const docDir = dirname(docPath);
    const docName = basename(docPath);
    const state = { watcher: null, timer: null, lastSha: null };
    try {
      state.lastSha = sha256(readFileSync(docPath, 'utf8'));
    } catch {
      /* ignore */
    }
    try {
      const watcher = watch(docDir, (_ev, filename) => {
        if (filename && filename !== docName) return;
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(() => {
          if (!existsSync(docPath)) return;
          try {
            const nextSha = sha256(readFileSync(docPath, 'utf8'));
            if (nextSha !== state.lastSha) {
              state.lastSha = nextSha;
              syncSidecarHead(docPath, { source: 'external_watch' }).catch(() => {});
            }
          } catch {
            /* ignore transient rename window */
          }
        }, 15);
        state.timer.unref?.();
      });
      watcher.on('error', () => {});
      watcher.unref?.();
      state.watcher = watcher;
      watchedDocs.set(docPath, state);
    } catch {
      /* ignore watch unsupported errors */
    }
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify({ receipt: { ok: false, code: 'command_shape', error: 'Invalid NDJSON line' } })}\n`);
        continue;
      }
      const reqId = msg && typeof msg === 'object' && 'id' in msg ? msg.id : undefined;
      let receipt;
      try {
        if (msg && 'surface' in msg && msg.surface !== undefined && (typeof msg.surface !== 'object' || msg.surface === null || Array.isArray(msg.surface))) {
          fail('command_shape', 'msg.surface must be a JSON object');
        }
        const surfaceOverride = (msg && typeof msg.surface === 'object' && msg.surface) ? msg.surface : {};
        const hasFullOverride = surfaceOverride.base !== undefined && surfaceOverride.projectRoot !== undefined;
        if (hasFullOverride && (!surfaceOverride.base || typeof surfaceOverride.base !== 'string')) {
          fail('doc_binding_missing', 'surface.base must be a non-empty string');
        }
        const surface = hasFullOverride
          ? validateContainedSurface({
            rootLimit: rootArg || '',
            projectRoot: surfaceOverride.projectRoot,
            base: surfaceOverride.base,
            dir: surfaceOverride.dir ?? '',
            file: surfaceOverride.file ?? '',
            host: surfaceOverride.host ?? 'dsh',
            extra: surfaceOverride,
          })
          : loadSurfaceFromEnv(rootArg, {
            ...surfaceOverride,
            surface_file: msg?.surface_file,
            surface_base: msg?.surface_base,
            env: msg?.env,
          });
        const payload = msg?.payload && typeof msg.payload === 'object' ? msg.payload : msg;
        receipt = await runCommand(surface, payload, { browser, hostEnv: msg.env });
        if (receipt?.ok) {
          ensureWorkerDocWatch(surface);
          try {
            const { docPath } = docBindingOf(surface);
            const entry = watchedDocs.get(docPath);
            if (entry && typeof receipt.sha256 === 'string') entry.lastSha = receipt.sha256;
          } catch {
            /* ignore */
          }
        }
      } catch (err) {
        receipt = errorReceipt(err);
      }
      const out = reqId !== undefined ? { id: reqId, receipt } : { receipt };
      output.write(`${JSON.stringify(out)}\n`);
    }
  } finally {
    for (const entry of watchedDocs.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try { entry.watcher?.close(); } catch { /* ignore */ }
    }
    watchedDocs.clear();
  }
}
