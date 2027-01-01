/**
 * Unified Collaboration Queue (`queue.json`, `planners-note-queue/2`):
 *   - Annotation (`批注`) lifecycle: draft -> submitted -> handled, with tiered in-flight locking
 *   - Unified task pickup, claiming, completion, and waiter consumption
 *   - Checked `flag` verification task dispatch (`flag_verify`)
 */
import { isDeepStrictEqual } from 'node:util';
import { activeFlagTasks } from './review-scope.mjs';
import { queuePathFor, readQueueStore, readQueueStoreCached } from './queue-store.mjs';
import { canonicalDocPath, readJsonSafe, withDocLock } from './doc-io.mjs';
import { leasePathFor, readLeaseUnlocked, verifyLeaseUnlocked } from './lease.mjs';
import { parseDocument } from './markdown.mjs';
import { resolveAnchor, resolveExactAnchor } from './sidecar-anchor.mjs';
import {
  fail,
  genId,
  normalizeAnchorInput,
  readDiskDoc,
  readParsedDocCached,
  readStore,
  touchSmallLru,
  writeStore,
} from './sidecar-store.mjs';
import {
  SUGGESTIONS_CONTRACT,
  suggestionsPathFor,
} from './suggestions-store.mjs';

export { QUEUE_CONTRACT, queuePathFor } from './queue-store.mjs';

const resolvedNotesCache = new Map();

function getResolvedNotesCached(docEntry) {
  const { sig: storeSig, store } = readQueueStoreCached(docEntry.file);
  const cacheSig = `${docEntry.sig}|${storeSig}`;
  const hit = resolvedNotesCache.get(docEntry.file);
  if (hit && hit.sig === cacheSig) {
    touchSmallLru(resolvedNotesCache, docEntry.file, hit);
    return structuredClone(hit.list);
  }
  const list = store.notes.map((n) => ({
    ...n,
    resolved: n.scope === 'doc'
      ? { status: 'doc', from: null, to: null, tier: 1, confidence: 1 }
      : resolveAnchor(docEntry.raw, n.anchor, docEntry.parsed),
  }));
  touchSmallLru(resolvedNotesCache, docEntry.file, { sig: cacheSig, list });
  return structuredClone(list);
}

export function readCollabSnapshotCached(file) {
  const { store } = readQueueStoreCached(file);
  return {
    notes: structuredClone(store.notes),
    tasks: structuredClone(store.tasks),
  };
}

// ───────────── Notes ─────────────

export async function listNotes(docPath) {
  const docEntry = readParsedDocCached(docPath);
  return {
    ok: true,
    notes: getResolvedNotesCached(docEntry),
  };
}

export async function addNote(docPath, { text, draft_key = null, scope = 'fragment', anchor = null, from = null, to = null } = {}, checkLease = null) {
  if (typeof text !== 'string' || !text.trim()) fail('note_text', 'Note text cannot be empty');
  if (scope !== 'fragment' && scope !== 'doc') fail('note_scope', `Invalid note scope: ${scope}`);
  return withDocLock(docPath, () => {
    checkLease?.();
    const { file, raw } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const store = readQueueStore(file);
    const normalized = scope === 'doc' ? null : normalizeAnchorInput(raw, parsed, anchor, from, to);
    if (draft_key !== null && (typeof draft_key !== 'string' || !/^[a-f0-9]{32}$/.test(draft_key))) {
      fail('note_id', 'Invalid draft key');
    }
    const id = draft_key ? 'n_' + draft_key : genId('n');
    const existing = draft_key && store.notes.find(n => n.id === id);
    if (existing) {
      if (existing.scope !== scope || existing.text !== text.trim() || !isDeepStrictEqual(existing.anchor, normalized)) {
        fail('note_changed', '该批注已保存且内容有变化，请核对右栏中的已保存批注');
      }
      return { ok: true, note: existing, notes: store.notes, replayed: true };
    }
    const nowIso = new Date().toISOString();
    const note = {
      id,
      scope,
      text: text.trim(),
      anchor: normalized,
      status: 'draft',
      task_id: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.notes.push(note);
    writeStore(queuePathFor(file), store);
    return { ok: true, note, notes: store.notes };
  });
}

function formatNotesTaskSummary(items) {
  return items
    .map((item, i) => `${i + 1}. [${item.scope === 'doc' ? '整篇' : (item.anchor?.exact?.slice(0, 24) || '片段')}] ${item.text}`)
    .join('\n');
}

function buildLockedNoteReceipt(note, linkedTask) {
  return {
    ok: false,
    code: 'note_locked',
    error: '该批注正在由对话处理中，暂不可修改、撤回或删除',
    details: {
      note_id: note.id,
      task_id: linkedTask.id,
      task_status: linkedTask.status,
    },
  };
}

function removeNoteFromPendingTask(linkedTask, noteId, nowIso) {
  const prevItems = Array.isArray(linkedTask.items) ? linkedTask.items : [];
  linkedTask.items = prevItems.filter((item) => item.note_id !== noteId);
  let taskCancelled = false;
  if (linkedTask.items.length === 0) {
    linkedTask.status = 'cancelled';
    linkedTask.text = '';
    linkedTask.cancelled_at = nowIso;
    taskCancelled = true;
  } else {
    linkedTask.text = formatNotesTaskSummary(linkedTask.items);
  }
  return { taskCancelled };
}

export async function updateNote(docPath, { id, text } = {}, checkLease = null) {
  if (!id || typeof id !== 'string') fail('note_id', 'Note id is required');
  if (typeof text !== 'string' || !text.trim()) fail('note_text', 'Note text cannot be empty');
  const nextText = text.trim();
  return withDocLock(docPath, () => {
    checkLease?.();
    const { file } = readDiskDoc(docPath);
    const store = readQueueStore(file);
    const note = store.notes.find((n) => n.id === id);
    if (!note) fail('note_missing', `Note not found: ${id}`);
    if (note.status === 'handled') {
      fail('note_state', 'Handled notes must be reopened before editing');
    }

    const nowIso = new Date().toISOString();
    let taskUpdated = false;
    let linkedTask = null;
    if (note.status === 'submitted' && note.task_id) {
      linkedTask = store.tasks.find((t) => t.id === note.task_id);
      if (linkedTask?.status === 'claimed') {
        return buildLockedNoteReceipt(note, linkedTask);
      }
      if (linkedTask && linkedTask.status !== 'pending') {
        fail('note_state', `Submitted note task is ${linkedTask.status} and cannot be edited directly`);
      }
      if (linkedTask?.status === 'pending') {
        const items = Array.isArray(linkedTask.items) ? linkedTask.items : [];
        for (const item of items) {
          if (item.note_id === note.id) item.text = nextText;
        }
        linkedTask.text = formatNotesTaskSummary(items);
        taskUpdated = true;
      }
    }

    note.text = nextText;
    note.updated_at = nowIso;
    writeStore(queuePathFor(file), store);
    return {
      ok: true,
      note,
      notes: store.notes,
      task_updated: taskUpdated,
      ...(taskUpdated ? { task_id: linkedTask.id, task: linkedTask, tasks: store.tasks } : {}),
    };
  });
}

export async function deleteNote(docPath, { id } = {}, checkLease = null) {
  if (!id) fail('note_id', 'Note id is required');
  return withDocLock(docPath, () => {
    checkLease?.();
    const { file } = readDiskDoc(docPath);
    const store = readQueueStore(file);
    const idx = store.notes.findIndex((n) => n.id === id);
    if (idx === -1) fail('note_missing', `Note not found: ${id}`);
    const target = store.notes[idx];
    const nowIso = new Date().toISOString();

    let taskUpdated = false;
    let taskCancelled = false;
    let linkedTask = null;
    if (target.status === 'submitted' && target.task_id) {
      linkedTask = store.tasks.find((t) => t.id === target.task_id);
      if (linkedTask?.status === 'claimed') {
        return buildLockedNoteReceipt(target, linkedTask);
      }
      if (linkedTask?.status === 'pending') {
        ({ taskCancelled } = removeNoteFromPendingTask(linkedTask, target.id, nowIso));
        taskUpdated = true;
      }
    }

    const [removed] = store.notes.splice(idx, 1);
    writeStore(queuePathFor(file), store);
    return {
      ok: true,
      deleted: removed,
      notes: store.notes,
      task_updated: taskUpdated,
      ...(taskUpdated ? { task_id: linkedTask.id, task_cancelled: taskCancelled, task: linkedTask, tasks: store.tasks } : {}),
    };
  });
}

export async function reopenNote(docPath, { id } = {}, checkLease = null) {
  if (!id) fail('note_id', 'Note id is required');
  return withDocLock(docPath, () => {
    checkLease?.();
    const { file } = readDiskDoc(docPath);
    const store = readQueueStore(file);
    const note = store.notes.find((n) => n.id === id);
    if (!note) fail('note_missing', `Note not found: ${id}`);
    const nowIso = new Date().toISOString();
    const prevTaskId = note.task_id;

    let taskUpdated = false;
    let taskCancelled = false;
    let linkedTask = null;
    if (note.status === 'submitted' && prevTaskId) {
      linkedTask = store.tasks.find((t) => t.id === prevTaskId);
      if (linkedTask?.status === 'claimed') {
        return buildLockedNoteReceipt(note, linkedTask);
      }
      if (linkedTask?.status === 'pending') {
        ({ taskCancelled } = removeNoteFromPendingTask(linkedTask, note.id, nowIso));
        taskUpdated = true;
      }
    }

    note.status = 'draft';
    note.task_id = null;
    note.updated_at = nowIso;
    writeStore(queuePathFor(file), store);
    return {
      ok: true,
      note,
      notes: store.notes,
      task_updated: taskUpdated,
      ...(taskUpdated ? { task_id: prevTaskId, task_cancelled: taskCancelled, task: linkedTask, tasks: store.tasks } : {}),
    };
  });
}

// ───────────── Unified Tasks (notes / flag_verify) ─────────────

function createTaskRecord({ activeDelivery, file, digest, kind, priority, sessionId, text, items = [], anchor = null }) {
  const nowIso = new Date().toISOString();
  return {
    id: genId('t'),
    ...(activeDelivery ? { active_delivery: true, delivery_host: activeLeaseSession(file)?.runtime } : {}),
    kind,
    priority,
    status: 'pending',
    session_id: sessionId ?? null,
    text,
    items,
    anchor,
    doc: { path: file, sha256: digest },
    created_at: nowIso,
    claimed_at: null,
    completed_at: null,
    cancelled_at: null,
  };
}

export async function submitNotes(docPath, { sessionId = null, activeDelivery = false } = {}, checkLease = null) {
  return withDocLock(docPath, () => {
    checkLease?.();
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const store = readQueueStore(file);
    const drafts = store.notes.filter((n) => n.status === 'draft');
    if (drafts.length === 0) fail('notes_empty', 'No draft notes to submit');

    const items = drafts.map((n) => ({
      note_id: n.id,
      scope: n.scope,
      text: n.text,
      anchor: n.anchor,
      resolved: n.scope === 'doc' ? null : resolveAnchor(raw, n.anchor, parsed),
    }));
    const summaryText = formatNotesTaskSummary(items);
    const task = createTaskRecord({
      activeDelivery,
      file,
      digest,
      kind: 'notes',
      priority: 'normal',
      sessionId,
      text: summaryText,
      items,
    });
    store.tasks.push(task);

    const nowIso = new Date().toISOString();
    for (const d of drafts) {
      d.status = 'submitted';
      d.task_id = task.id;
      d.updated_at = nowIso;
    }
    writeStore(queuePathFor(file), store);

    return { ok: true, task, notes: store.notes };
  });
}

function formatFlagTaskSummary(items) {
  return items.map((s, i) => {
    const detail = s.detail.trim();
    return `${i + 1}. 「${s.anchor.exact}」：${s.reason || ''}${detail ? `（${detail}）` : ''}`;
  }).join('\n');
}

export async function dispatchFlags(docPath, { activeDelivery = false, ids, sessionId = null, bindToken = null, allowUnbound = true } = {}) {
  return withDocLock(docPath, () => {
    const { bound, lease } = verifyLeaseUnlocked(docPath, { sessionId, bindToken, allowUnbound });
    const taskSession = bound ? lease.session_id : (lease.session_id ? null : normalizeTaskSessionId(sessionId));
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const { suggestions } = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const requested = ids === undefined
      ? suggestions.filter(s => s.kind === 'flag' && s.status === 'checked').map(s => s.id)
      : ids;
    if (!Array.isArray(requested) || !requested.length) fail('flags_empty', '请选择待跟进的存疑');

    const store = readQueueStore(file);
    const active = activeFlagTasks(store.tasks);
    const byId = new Map(suggestions.map(s => [s.id, s]));
    const items = [];
    const seen = new Set();
    let existingTask = null;
    const results = requested.map(id => {
      const reject = code => ({ id, status: 'rejected', code });
      const flag = byId.get(id);
      if (!flag) return reject('suggest_missing');
      if (flag.kind !== 'flag') return reject('suggest_kind');
      if (flag.status !== 'checked') return reject('flag_unchecked');
      const owner = active.get(id);
      if (seen.has(id)) return { id, status: 'duplicate', task_id: owner?.id };
      const resolved = resolveExactAnchor(raw, flag.anchor, parsed);
      if (resolved.status !== 'resolved' || !flag.anchor.exact) {
        return reject('suggestion_stale');
      }
      seen.add(id);
      if (owner) {
        existingTask ??= owner;
        return { id, status: 'existing', task_id: owner.id };
      }
      items.push({
        suggestion_id: id, anchor: flag.anchor, reason: flag.reason,
        detail: typeof flag.detail === 'string' ? flag.detail : '', resolved,
      });
      return { id, status: 'created' };
    });
    if (!items.length && existingTask) return { ok: true, task: existingTask, created: false, results };
    if (!items.length) fail('flags_empty', '所选存疑已变动，请重新确认', { results });

    const text = formatFlagTaskSummary(items);
    const task = createTaskRecord({
      activeDelivery,
      file, digest, kind: 'flag_verify', priority: 'normal', sessionId: taskSession, text, items,
    });
    store.tasks.push(task);
    writeStore(queuePathFor(file), store);
    for (const result of results) {
      if (result.status !== 'rejected') result.task_id ??= task.id;
    }
    return { ok: true, task, created: true, results };
  });
}

const VALID_TASK_STATUSES = new Set(['pending', 'claimed', 'completed', 'cancelled']);
const ACTIVE_TASK_STATUSES = new Set(['pending', 'claimed']);

export async function listTasks(docPath, { status = null, includeAll = false, all = false } = {}) {
  const file = canonicalDocPath(docPath);
  const { store } = readQueueStoreCached(file);
  if (status !== null && status !== undefined && status !== '') {
    if (typeof status !== 'string' || !VALID_TASK_STATUSES.has(status)) {
      fail('task_status', `Invalid task status: ${status} (expected pending|claimed|completed|cancelled)`);
    }
    return { ok: true, tasks: structuredClone(store.tasks.filter((t) => t.status === status)) };
  }
  const showAll = Boolean(includeAll || all);
  const filtered = showAll
    ? store.tasks
    : store.tasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status));
  return { ok: true, tasks: structuredClone(filtered) };
}

const UNBOUND_PLACEHOLDER_SESSION_RE = /^(?:local-\d+|planners-note\/.+)$/;

function normalizeSessionId(sessionId) {
  return (typeof sessionId === 'string' && sessionId.trim()) ? sessionId.trim() : null;
}

function normalizeTaskSessionId(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid || UNBOUND_PLACEHOLDER_SESSION_RE.test(sid)) return null;
  return sid;
}

function activeLeaseSession(file) {
  const lease = readJsonSafe(leasePathFor(file), null);
  if (!lease || lease.status === 'superseded') return null;
  const sid = normalizeSessionId(lease.session_id);
  if (!sid) return null;
  return {
    sessionId: sid,
    runtime: lease.runtime,
    bound: lease.require_token !== false && Boolean(lease.bind_token),
  };
}

function ownsActiveBatch(file, task, sessionId) {
  const lease = activeLeaseSession(file);
  return Boolean(sessionId && lease?.bound && lease.sessionId === sessionId
    && task.session_id === sessionId && lease.runtime === task.delivery_host);
}

function compareTasksByPriority(a, b) {
  const pa = a.priority === 'high' ? 0 : 1;
  const pb = b.priority === 'high' ? 0 : 1;
  if (pa !== pb) return pa - pb;
  return String(a.created_at).localeCompare(String(b.created_at));
}

/**
 * Eligibility for an explicit manual pickup:
 * - Unbound offline tasks (`!task.session_id` or unbound placeholder `local-<pid>` / `planners-note/<bucket>`)
 *   are ALWAYS eligible for adoption by any active session.
 * - Explicitly bound tasks are ONLY eligible when `sessionId` matches.
 */
export function isTaskEligibleForSession(task, sessionId = null) {
  if (!task || task.status !== 'pending') return false;
  const taskSid = normalizeTaskSessionId(task.session_id);
  const callerSid = normalizeSessionId(sessionId);
  if (!taskSid) return true;
  if (!callerSid) return false;
  return taskSid === callerSid;
}

/**
 * Pure predicate identifying an unfinished `claimed` task owned by the caller's bound `session_id`
 * so a restarted same-session `wait` resumes in-flight work immediately instead of deadlocking.
 */
export function isResumableClaimedTaskForSession(task, sessionId = null) {
  if (!task || task.status !== 'claimed') return false;
  const callerSid = normalizeTaskSessionId(sessionId);
  if (!callerSid) return false;
  const taskSid = normalizeTaskSessionId(task.session_id);
  return Boolean(taskSid && taskSid === callerSid);
}

export function isWaiterCandidate(task, sessionId) {
  return !task.active_delivery && task.status === 'pending' && Boolean(sessionId)
    && normalizeTaskSessionId(task.session_id) === sessionId;
}

export async function takeNextTask(docPath, { sessionId = null, session_id = null } = {}) {
  const requestedSid = sessionId ?? session_id;
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readQueueStore(file);
    const explicitSid = normalizeSessionId(requestedSid);
    const leaseInfo = explicitSid ? null : activeLeaseSession(file);
    const filterSid = explicitSid ?? (leaseInfo?.bound ? leaseInfo.sessionId : null);
    const adoptSid = explicitSid ?? (leaseInfo?.bound ? leaseInfo.sessionId : null);

    const pending = store.tasks
      .filter((t) => !t.active_delivery && isTaskEligibleForSession(t, filterSid))
      .sort(compareTasksByPriority);
    const next = pending[0];
    if (!next) return { ok: true, task: null };
    if (!normalizeTaskSessionId(next.session_id) && adoptSid) {
      next.session_id = adoptSid;
    }
    next.status = 'claimed';
    next.claimed_at = new Date().toISOString();
    writeStore(queuePathFor(file), store);
    return { ok: true, task: next };
  });
}

export async function claimTask(docPath, opts = {}) {
  const taskId = typeof opts === 'string' ? opts : (opts?.task_id ?? opts?.taskId);
  if (!taskId) fail('task_id', 'task_id is required');
  const callerSid = (opts && typeof opts === 'object')
    ? normalizeSessionId(opts?.session_id ?? opts?.sessionId)
    : null;
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readQueueStore(file);
    const task = store.tasks.find((t) => t.id === taskId);
    if (!task) fail('task_missing', `Task not found: ${taskId}`);
    if (task.status === 'cancelled') fail('task_cancelled', `Task is cancelled: ${taskId}`);
    if (task.status === 'completed') {
      fail('task_state', `Only pending tasks can be claimed (task ${taskId} is completed)`);
    }
    const owner = normalizeTaskSessionId(task.session_id);
    if ((owner && callerSid && owner !== callerSid) ||
        (task.active_delivery && !ownsActiveBatch(file, task, callerSid))) {
      fail('task_state', 'This batch belongs to a different session or lease');
    }
    if (task.status === 'claimed') {
      const ownerSid = normalizeTaskSessionId(task.session_id);
      if (ownerSid !== callerSid) {
        fail('task_state', `Task ${taskId} is already claimed by ${ownerSid ? `session ${ownerSid}` : 'another caller'}`);
      }
      return { ok: true, task, resumed: true };
    }
    if (task.status !== 'pending') {
      fail('task_state', `Only pending tasks can be claimed (task ${taskId} is ${task.status})`);
    }
    if (!normalizeTaskSessionId(task.session_id) && callerSid) {
      task.session_id = callerSid;
    }
    task.status = 'claimed';
    task.claimed_at = new Date().toISOString();
    writeStore(queuePathFor(file), store);
    return { ok: true, task, resumed: false };
  });
}

function checkRecoveryClaim(task, expected) {
  if (expected !== undefined && (task.status !== 'claimed' || !expected || task.claimed_at !== expected)) {
    fail('task_state', '领取状态已变化，请核对最新任务');
  }
}

export async function releaseTask(docPath, opts = {}, checkLease = null) {
  const taskId = typeof opts === 'string' ? opts : (opts?.task_id ?? opts?.taskId);
  if (!taskId || typeof taskId !== 'string') fail('task_id', 'task_id is required');
  return withDocLock(docPath, () => {
    checkLease?.();
    const file = canonicalDocPath(docPath);
    const store = readQueueStore(file);
    const task = store.tasks.find((t) => t.id === taskId);
    if (!task) fail('task_missing', `Task not found: ${taskId}`);
    checkRecoveryClaim(task, opts.expected_claimed_at);
    if (task.status !== 'claimed') {
      fail('task_state', `Only claimed tasks can be released (task ${taskId} is ${task.status})`);
    }
    task.status = 'pending';
    task.claimed_at = null;
    if (!task.active_delivery) task.session_id = null;
    writeStore(queuePathFor(file), store);
    return {
      ok: true,
      task,
      notes: store.notes,
      tasks: store.tasks,
    };
  });
}

export async function cancelTask(docPath, opts = {}, checkLease = null) {
  const taskId = typeof opts === 'string' ? opts : (opts?.task_id ?? opts?.taskId);
  if (!taskId || typeof taskId !== 'string') fail('task_id', 'task_id is required');
  return withDocLock(docPath, () => {
    checkLease?.();
    const file = canonicalDocPath(docPath);
    const store = readQueueStore(file);
    const task = store.tasks.find((t) => t.id === taskId);
    if (!task) fail('task_missing', `Task not found: ${taskId}`);
    checkRecoveryClaim(task, opts.expected_claimed_at);
    if (task.status !== 'pending' && task.status !== 'claimed') {
      fail('task_state', `Only pending or claimed tasks can be cancelled (task ${taskId} is ${task.status})`);
    }
    // A normal withdrawal is conditional on still being pending. The explicit
    // recovery command (no flag_ids) can also cancel an interrupted claim.
    if (opts.flag_ids !== undefined) {
      if (task.kind !== 'flag_verify' || task.status !== 'pending') {
        fail('task_state', 'Only pending follow-up items may be withdrawn');
      }
      const ids = Array.isArray(opts.flag_ids) ? new Set(opts.flag_ids) : new Set();
      const remaining = task.items.filter(item => !ids.has(item.suggestion_id));
      if (!ids.size || task.items.length - remaining.length !== ids.size) {
        fail('task_request', 'Select pending flags from the same task');
      }
      if (remaining.length) {
        task.items = remaining;
        task.text = formatFlagTaskSummary(remaining);
        writeStore(queuePathFor(file), store);
        return { ok: true, task, tasks: store.tasks, notes: store.notes, reverted_note_ids: [] };
      }
    }
    const nowIso = new Date().toISOString();
    task.status = 'cancelled';
    task.cancelled_at = nowIso;
    const revertedNoteIds = [];
    for (const note of store.notes) {
      if (note.task_id === task.id && note.status === 'submitted') {
        note.status = 'draft';
        note.task_id = null;
        note.updated_at = nowIso;
        revertedNoteIds.push(note.id);
      }
    }
    writeStore(queuePathFor(file), store);
    return {
      ok: true,
      task,
      reverted_note_ids: revertedNoteIds,
      notes: store.notes,
      tasks: store.tasks,
    };
  });
}

const ALLOWED_COMPLETE_TASK_KEYS = new Set(['task_id', 'taskId', 'summary', 'session_id', 'bind_token']);

export async function completeTask(docPath, opts = {}) {
  const { task_id = null, taskId = null, summary = null } = opts ?? {};
  if (opts && typeof opts === 'object') {
    for (const key of Object.keys(opts)) {
      if (opts[key] !== undefined && !ALLOWED_COMPLETE_TASK_KEYS.has(key)) {
        fail(
          'task_request',
          `Unsupported option "${key}" on completeTask (to dismiss flags, use dismissFlags() or suggest --dismiss <flag-id>)`,
        );
      }
    }
  }
  const resolvedTaskId = task_id ?? taskId;
  if (!resolvedTaskId) fail('task_id', 'task_id is required');
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readQueueStore(file);
    const task = store.tasks.find((t) => t.id === resolvedTaskId);
    if (!task) fail('task_missing', `Task not found: ${resolvedTaskId}`);
    if (task.status === 'cancelled') {
      fail('task_cancelled', `Cannot complete cancelled task: ${resolvedTaskId}`);
    }
    // A release lets a different session pick up the same task ID and revised notes.
    // Keep legacy unscoped requests valid, but never discard an explicit claimant.
    const caller = normalizeSessionId(opts.session_id);
    if (task.active_delivery && (task.status !== 'claimed' || !ownsActiveBatch(file, task, caller))) {
      fail('task_state', 'This session no longer owns the task.');
    }
    if (caller && normalizeTaskSessionId(task.session_id) !== caller) {
      fail('task_state', 'This session no longer owns the task. Check the active task before completing it.');
    }
    const nowIso = new Date().toISOString();
    task.status = 'completed';
    task.completed_at = nowIso;
    if (typeof summary === 'string') task.summary = summary;

    if (task.kind === 'notes') {
      for (const note of store.notes) {
        if (note.task_id === task.id && note.status === 'submitted') {
          note.status = 'handled';
          note.updated_at = nowIso;
        }
      }
    }

    writeStore(queuePathFor(file), store);

    return {
      ok: true,
      task,
    };
  });
}

/**
 * Used by event-driven `wait` to atomically wake-and-claim the next eligible task inside
 * the document write lock:
 * 1. If `allowResume` is enabled and `queue.json` already holds an unfinished `claimed`
 *    task owned by the caller's bound `session_id`, immediately return it (`resumed: true`)
 *    without mutating disk so a restarted same-session Agent never deadlocks behind its own lock.
 * 2. Otherwise select the oldest eligible same-session backup task by priority,
 *    atomically transition `pending -> claimed`, bind `session_id` and `claimed_at`, persist once,
 *    and return `{ ok: true, task, resumed: false }`.
 */
export async function claimNextWaiterTask(docPath, {
  sessionId = null,
  bindToken = null,
  allowResume = true,
  enforceLease = undefined,
} = {}) {
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const callerSid = normalizeSessionId(sessionId);
    const callerToken = typeof bindToken === 'string' && bindToken.trim() ? bindToken.trim() : null;
    const shouldVerifyLease = enforceLease !== undefined ? Boolean(enforceLease) : Boolean(callerToken);

    // Re-verify lease ownership atomically inside withDocLock BEFORE mutating queue.json
    if (shouldVerifyLease) {
      if (callerSid || callerToken) {
        const leaseView = readLeaseUnlocked(file, { sessionId: callerSid, bindToken: callerToken });
        if (leaseView.status === 'superseded') {
          return { ok: true, task: null, resumed: false, superseded: true, taken_by: leaseView.taken_by ?? null };
        }
      } else {
        const currentLease = readJsonSafe(leasePathFor(file), null);
        if (
          currentLease
          && currentLease.status !== 'superseded'
          && ((currentLease.require_token !== false && Boolean(currentLease.bind_token)) || currentLease.runtime === 'dsh')
        ) {
          return { ok: true, task: null, resumed: false, superseded: true, taken_by: currentLease.session_id ?? null };
        }
      }
    }

    const store = readQueueStore(file);

    if (allowResume) {
      const resumable = store.tasks
        .filter((t) => !t.active_delivery && isResumableClaimedTaskForSession(t, callerSid))
        .sort(compareTasksByPriority);
      if (resumable[0]) {
        return { ok: true, task: structuredClone(resumable[0]), resumed: true };
      }
    }

    const pending = store.tasks
      .filter((t) => isWaiterCandidate(t, callerSid))
      .sort(compareTasksByPriority);
    const task = pending[0];
    if (!task) return { ok: true, task: null, resumed: false };
    task.status = 'claimed';
    task.claimed_at = new Date().toISOString();
    writeStore(queuePathFor(file), store);
    return { ok: true, task: structuredClone(task), resumed: false };
  });
}
