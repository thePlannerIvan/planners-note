/**
 * Unified route dispatcher for `Planners-note` (`planners-note/1`).
 * Single source of truth shared by:
 *   - Local HTTP + SSE server (`scripts/lib/server.mjs`)
 *   - CLI `command` & persistent `--worker-stdio` backend (`scripts/planners-note.mjs`)
 *
 * Protocol adapters handle transport concerns only (HTTP parsing, same-origin/JSON
 * guards, SSE broadcasts, static serving, CLI/NDJSON framing, surface containment);
 * ALL route definitions, lease enforcement, model-only boundaries, and business
 * dispatch live here.
 */
import { readMermaidBundlePayload, saveUploadedAsset } from './assets.mjs';
import { listVersions } from './history.mjs';
import { readPublicLeaseCached, verifyLease, verifyLeaseUnlocked } from './lease.mjs';
import {
  openDocumentSnapshot,
  restoreHistoryVersion,
  syncDocument,
} from './doc-sync.mjs';
import {
  acceptAllSuggestions,
  decideSuggestion,
  listSuggestions,
  pushSuggestions,
} from './suggestions-store.mjs';
import {
  addNote,
  cancelTask,
  claimTask,
  completeTask,
  deleteNote,
  dispatchFlags,
  listNotes,
  listTasks,
  releaseTask,
  reopenNote,
  submitNotes,
  updateNote,
} from './collab-queue.mjs';

export const MODEL_ONLY_ROUTES = new Set(['claim', 'complete', 'suggest']);

export const ROUTE_ALIASES = Object.freeze({
  doc: 'open',
  decide: 'suggest_decide',
  accept_all: 'suggest_accept_all',
});

export const FORBIDDEN_CODES = new Set([
  'asset_forbidden',
  'forbidden_origin',
]);

export const BAD_REQUEST_CODES = new Set([
  'sync_request', 'suggest_shape', 'suggest_kind', 'suggest_source', 'suggest_severity',
  'suggest_replacement', 'suggest_request', 'suggest_decision', 'suggest_missing',
  'suggestion_anchor', 'anchor_not_found', 'anchor_ambiguous', 'anchor_nth_out_of_range', 'flags_empty',
  'note_text', 'note_scope', 'note_id', 'note_missing', 'note_state', 'notes_empty',
  'task_id', 'task_missing', 'task_status', 'task_cancelled', 'task_request',
  'history_request', 'history_id', 'history_missing',
  'asset_request', 'asset_type', 'asset_content', 'asset_missing',
]);

const fail = (code, message, details = null) => {
  const err = Error(message);
  err.code = code;
  if (details) err.details = details;
  throw err;
};

export function httpStatusForError(err) {
  if (FORBIDDEN_CODES.has(err?.code)) return 403;
  if (BAD_REQUEST_CODES.has(err?.code) || err instanceof SyntaxError) return 400;
  return 409;
}

function defaultDeliverTask(task) {
  return { channel: 'tasks', task_id: task.id, status: task.status };
}

function resolveTaskSessionId(verifiedLease, auth, activeSessionId) {
  if (!verifiedLease?.bound) return null;
  return verifiedLease.lease?.session_id ?? auth?.sessionId ?? activeSessionId ?? null;
}

export const ROUTES = Object.freeze({
  open: Object.freeze({
    http: Object.freeze({ method: 'GET', path: '/api/doc' }),
    mutating: false,
    requireLease: false,
    handler: async ({ docPath, auth, emit }) => {
      const snap = await openDocumentSnapshot(docPath);
      emit?.('doc_sha', { sha256: snap.sha256 });
      return {
        ...snap,
        lease: readPublicLeaseCached(docPath, auth),
      };
    },
  }),

  lease: Object.freeze({
    http: Object.freeze({ method: 'GET', path: '/api/lease' }),
    mutating: false,
    requireLease: false,
    handler: async ({ docPath, auth }) => ({
      ok: true,
      lease: readPublicLeaseCached(docPath, auth),
    }),
  }),

  sync: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/sync' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, auth, emit }) => {
      const out = await syncDocument(docPath, body, checkLease);
      if (!out.ok) {
        return { ...out, lease: readPublicLeaseCached(docPath, auth) };
      }
      emit?.('doc_sha', { sha256: out.sha256 });
      if (out.content_changed !== false) {
        emit?.('file_changed', { sha256: out.sha256 });
      }
      if (out.conflicts.length > 0 || out.suggestions_mutated) {
        emit?.('suggestions_updated', {
          ...(out.conflicts.length > 0 ? { added: out.conflicts.length } : {}),
          ...(out.applied_suggestion_ops?.length ? { ops: out.applied_suggestion_ops } : {}),
        });
      }
      return { ...out, lease: readPublicLeaseCached(docPath, auth) };
    },
  }),

  suggestions: Object.freeze({
    http: Object.freeze({ method: 'GET', path: '/api/suggestions' }),
    mutating: false,
    requireLease: false,
    handler: async ({ docPath }) => listSuggestions(docPath),
  }),

  suggest: Object.freeze({
    http: null,
    mutating: true,
    requireLease: false,
    modelOnly: true,
    handler: async ({ docPath, body, emit }) => {
      const out = await pushSuggestions(docPath, body);
      const committed = (out.added?.length ?? 0) + (out.dismissed?.length ?? 0) + (out.flag_results?.length ?? 0);
      if (committed > 0) {
        emit?.('suggestions_updated', {
          added: out.added?.length ?? 0,
          ...(out.dismissed?.length ? { dismissed: out.dismissed } : {}),
        });
      }
      return out;
    },
  }),

  suggest_decide: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/suggest/decide' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await decideSuggestion(docPath, body, checkLease);
      if (out.applied) {
        emit?.('doc_sha', { sha256: out.sha256 });
        emit?.('file_changed', { sha256: out.sha256 });
      }
      emit?.('suggestions_updated', { id: out.suggestion.id, status: out.suggestion.status });
      return out;
    },
  }),

  suggest_accept_all: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/suggest/accept-all' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await acceptAllSuggestions(docPath, body, checkLease);
      if (out.applied > 0) {
        emit?.('doc_sha', { sha256: out.sha256 });
        emit?.('file_changed', { sha256: out.sha256 });
      }
      emit?.('suggestions_updated', { applied: out.applied });
      return out;
    },
  }),

  flags_verify: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/flags/verify' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, auth, verifiedLease, activeDelivery, deliverTask, emit }) => {
      const out = await dispatchFlags(docPath, {
        ids: body.ids, activeDelivery, ...auth, allowUnbound: !verifiedLease.bound,
      });
      if (!out.created) return { ...out, dispatch: defaultDeliverTask(out.task) };
      const dispatch = await (deliverTask ?? defaultDeliverTask)(out.task);
      emit?.('tasks_updated', { task_id: out.task.id, kind: 'flag_verify' });
      return { ...out, dispatch };
    },
  }),

  notes: Object.freeze({
    http: Object.freeze({ method: 'GET', path: '/api/notes' }),
    mutating: false,
    requireLease: false,
    handler: async ({ docPath }) => listNotes(docPath),
  }),

  note_add: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/note' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await addNote(docPath, body, checkLease);
      if (out?.ok && !out.replayed) emit?.('notes_updated', { id: out.note.id, action: 'add' });
      return out;
    },
  }),

  note_update: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/note/update' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await updateNote(docPath, body, checkLease);
      if (out?.ok) {
        emit?.('notes_updated', { id: out.note.id, action: 'update' });
        if (out.task_updated) {
          emit?.('tasks_updated', { task_id: out.task_id, action: 'update' });
        }
      }
      return out;
    },
  }),

  note_delete: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/note/delete' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await deleteNote(docPath, body, checkLease);
      if (out?.ok) {
        emit?.('notes_updated', { id: out.deleted.id, action: 'delete' });
        if (out.task_updated) {
          emit?.('tasks_updated', { task_id: out.task_id, action: out.task_cancelled ? 'cancel' : 'update' });
        }
      }
      return out;
    },
  }),

  note_reopen: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/note/reopen' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await reopenNote(docPath, body, checkLease);
      if (out?.ok) {
        emit?.('notes_updated', { id: out.note.id, action: 'reopen' });
        if (out.task_updated) {
          emit?.('tasks_updated', { task_id: out.task_id, action: out.task_cancelled ? 'cancel' : 'update' });
        }
      }
      return out;
    },
  }),

  note_submit: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/note/submit' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, auth, activeSessionId, verifiedLease, activeDelivery, deliverTask, checkLease, emit }) => {
      const out = await submitNotes(docPath, {
        activeDelivery,
        sessionId: resolveTaskSessionId(verifiedLease, auth, activeSessionId),
      }, checkLease);
      const dispatch = await (deliverTask ?? defaultDeliverTask)(out.task);
      emit?.('notes_updated', { task_id: out.task.id, action: 'submit' });
      emit?.('tasks_updated', { task_id: out.task.id, kind: 'notes' });
      return { ...out, dispatch };
    },
  }),

  tasks: Object.freeze({
    http: Object.freeze({ method: 'GET', path: '/api/tasks' }),
    mutating: false,
    requireLease: false,
    handler: async ({ docPath, body }) => {
      const includeAll = body?.includeAll === true
        || body?.include_all === true
        || body?.all === true
        || body?.all === '1'
        || body?.all === 'true';
      return listTasks(docPath, {
        status: body?.status ?? null,
        includeAll,
      });
    },
  }),

  task_retry: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/task/retry' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, activeSessionId, retryTask, checkLease }) => {
      const { tasks } = await listTasks(docPath);
      const task = tasks.find(t => t.id === body.task_id);
      if (!retryTask || !task?.active_delivery || task.status !== 'pending' || task.session_id !== activeSessionId) {
        fail('task_state', '当前批次不能重试通知');
      }
      checkLease();
      return { ok: true, dispatch: await retryTask(task) };
    },
  }),

  task_release: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/task/release' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await releaseTask(docPath, body, checkLease);
      emit?.('tasks_updated', { task_id: out.task.id, status: out.task.status, action: 'release' });
      if (out.task?.kind === 'notes') {
        emit?.('notes_updated', { task_id: out.task.id, action: 'release' });
      }
      return out;
    },
  }),

  task_cancel: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/task/cancel' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await cancelTask(docPath, body, checkLease);
      emit?.('tasks_updated', { task_id: out.task.id, status: out.task.status, action: out.task.status === 'pending' ? 'update' : 'cancel' });
      if (out.task?.kind === 'notes' || (out.reverted_note_ids?.length ?? 0) > 0) {
        emit?.('notes_updated', { task_id: out.task.id, action: 'cancel' });
      }
      return out;
    },
  }),

  claim: Object.freeze({
    http: null,
    mutating: true,
    requireLease: false,
    modelOnly: true,
    handler: async ({ docPath, body }) => claimTask(docPath, body),
  }),

  complete: Object.freeze({
    http: null,
    mutating: true,
    requireLease: false,
    modelOnly: true,
    handler: async ({ docPath, body, emit }) => {
      const out = await completeTask(docPath, body);
      emit?.('tasks_updated', { task_id: out.task.id, status: out.task.status });
      if (out.task?.kind === 'notes') {
        emit?.('notes_updated', { task_id: out.task.id, action: 'complete' });
      }
      return out;
    },
  }),

  history: Object.freeze({
    http: Object.freeze({ method: 'GET', path: '/api/history' }),
    mutating: false,
    requireLease: false,
    handler: async ({ docPath }) => ({ ok: true, ...listVersions(docPath) }),
  }),

  restore: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/history/restore' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body, checkLease, emit }) => {
      const out = await restoreHistoryVersion(docPath, body, checkLease);
      emit?.('doc_sha', { sha256: out.sha256 });
      emit?.('file_changed', { sha256: out.sha256 });
      return out;
    },
  }),

  asset_upload: Object.freeze({
    http: Object.freeze({ method: 'POST', path: '/api/assets/upload' }),
    mutating: true,
    requireLease: true,
    handler: async ({ docPath, body }) => saveUploadedAsset(docPath, {
      filename: body?.filename,
      ext: body?.ext,
      bytesBase64: body?.bytes_base64,
      sourcePath: body?.source_path,
    }),
  }),

  mermaid_bundle: Object.freeze({
    http: null,
    mutating: false,
    requireLease: false,
    handler: async ({ body }) => readMermaidBundlePayload(body),
  }),
});

export const COMMAND_ROUTE_NAMES = Object.freeze([
  ...Object.keys(ROUTES),
  ...Object.keys(ROUTE_ALIASES),
]);

const httpEntries = {};
for (const [route, spec] of Object.entries(ROUTES)) {
  if (!spec.http) continue;
  httpEntries[spec.http.path] = Object.freeze({
    route,
    method: spec.http.method,
    mutating: spec.mutating,
  });
}
export const HTTP_ROUTES = Object.freeze(httpEntries);

export function resolveRouteName(route) {
  if (typeof route !== 'string' || !route) return null;
  if (Object.hasOwn(ROUTES, route)) return route;
  if (Object.hasOwn(ROUTE_ALIASES, route)) return ROUTE_ALIASES[route];
  return null;
}

export function resolveHttpRoute(pathname) {
  if (typeof pathname !== 'string') return null;
  return Object.hasOwn(HTTP_ROUTES, pathname) ? HTTP_ROUTES[pathname] : null;
}

export async function dispatchRoute(route, body = {}, ctx = {}) {
  const canonical = resolveRouteName(route);
  if (!canonical) {
    fail('command_operation', `Unknown route: ${route}`);
  }
  if (ctx.browser && MODEL_ONLY_ROUTES.has(canonical)) {
    fail('command_operation', `Browser cannot execute model-only route "${route}"`);
  }
  const spec = ROUTES[canonical];
  const payload = body && typeof body === 'object' ? body : {};
  const auth = {
    sessionId: (ctx.auth?.sessionId || payload.session_id) || null,
    bindToken: (ctx.auth?.bindToken || payload.bind_token) || null,
  };
  let verifiedLease = null;
  if (spec.requireLease) {
    verifiedLease = await verifyLease(ctx.docPath, {
      sessionId: auth.sessionId,
      bindToken: auth.bindToken,
      allowUnbound: ctx.allowUnbound ?? true,
    });
  }
  return spec.handler({
    docPath: ctx.docPath,
    body: payload,
    auth,
    activeSessionId: ctx.activeSessionId ?? null,
    verifiedLease,
    checkLease: () => verifyLeaseUnlocked(ctx.docPath, { ...auth, allowUnbound: ctx.allowUnbound ?? true }),
    activeDelivery: ctx.activeDelivery === true,
    deliverTask: ctx.deliverTask ?? null,
    retryTask: ctx.retryTask ?? null,
    emit: ctx.emit ?? null,
  });
}
