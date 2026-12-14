/**
 * Event-driven background waiter (`fs.watch` on sidecar state dir + 5s lock-free fallback).
 * - Writes Waiter Presence (`presence.json`) ONCE on start and clears ONCE on exit.
 * - ZERO periodic disk writes (`lease.json` is never touched while waiting).
 * - On startup before blocking on `fs.watch`, immediately surfaces any unfinished `claimed`
 *   task owned by the caller's bound `session_id` (`resumed: true`).
 * - On task arrival (including adopted offline unbound tasks), atomically claims
 *   `pending -> claimed` inside the document write lock (`resumed: false`).
 * - Exits cleanly on task claim/resume, session takeover (`superseded`), timeout, or SIGINT/SIGTERM.
 */
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { readJsonSafe, stateDirFor, watchDir } from './doc-io.mjs';
import {
  acquireLease,
  leasePathFor,
  readLease,
  releaseWaiter,
  resolveAmbientSession,
} from './lease.mjs';
import {
  claimNextWaiterTask,
  isResumableClaimedTaskForSession,
  isTaskEligibleForSession,
  queuePathFor,
} from './collab-queue.mjs';

export const DEFAULT_FALLBACK_POLL_MS = 5000;

export async function waitForTask({
  docPath,
  sessionId = null,
  bindToken = null,
  timeoutMs = null,
  fallbackMs = DEFAULT_FALLBACK_POLL_MS,
  runtime = null,
  signal = null,
} = {}) {
  if (!docPath) throw Object.assign(Error('Document path is required'), { code: 'wait_doc' });
  const resolved = resolve(docPath);
  if (!existsSync(resolved)) throw Object.assign(Error(`Document not found: ${resolved}`), { code: 'wait_doc' });
  const file = realpathSync(resolved);
  if (!statSync(file).isFile()) throw Object.assign(Error(`Not a file: ${file}`), { code: 'wait_doc' });

  const ambient = resolveAmbientSession({ sessionId, runtime });
  const explicitToken = typeof bindToken === 'string' && bindToken.trim() ? bindToken.trim() : null;
  const safeFallbackMs = Number.isFinite(fallbackMs) && fallbackMs >= 100 ? fallbackMs : DEFAULT_FALLBACK_POLL_MS;

  let activeSessionId = null;
  let activeBindToken = null;
  let unboundMode = false;

  if (ambient.sessionId || explicitToken) {
    const acquired = await acquireLease(file, {
      sessionId: ambient.sessionId,
      bindToken: explicitToken,
      runtime: ambient.runtime,
      preserveRuntime: !runtime,
      ownerPid: process.pid,
      waiter: true,
    });
    activeSessionId = acquired.lease.session_id;
    activeBindToken = acquired.lease.bind_token;
  } else {
    const existing = await readLease(file);
    if (existing?.bound && existing.status === 'active' && existing.session_id && existing.bind_token) {
      const acquired = await acquireLease(file, {
        sessionId: existing.session_id,
        bindToken: existing.bind_token,
        runtime: ambient.runtime,
        preserveRuntime: !runtime,
        ownerPid: process.pid,
        waiter: true,
      });
      activeSessionId = acquired.lease.session_id;
      activeBindToken = acquired.lease.bind_token;
    } else {
      unboundMode = true;
    }
  }

  const sdir = stateDirFor(file);
  mkdirSync(sdir, { recursive: true });
  const leaseFile = leasePathFor(file);
  const queueFile = queuePathFor(file);

  const releasePresence = async () => {
    if (unboundMode) return;
    try {
      await releaseWaiter(file, {
        sessionId: activeSessionId,
        bindToken: activeBindToken,
        ownerPid: process.pid,
      });
    } catch {
      /* ignore cleanup failure */
    }
  };

  const checkSuperseded = async () => {
    const fastLease = readJsonSafe(leaseFile, null);
    if (unboundMode) {
      const takenOver = Boolean(
        fastLease
        && fastLease.status !== 'superseded'
        && ((fastLease.require_token !== false && Boolean(fastLease.bind_token)) || fastLease.runtime === 'dsh'),
      );
      if (takenOver) {
        return {
          ok: true,
          event: 'superseded',
          session_id: null,
          taken_by: fastLease.session_id ?? null,
        };
      }
      return null;
    }
    const stillActiveOwner = Boolean(
      fastLease
      && fastLease.session_id === activeSessionId
      && fastLease.bind_token === activeBindToken
      && fastLease.status !== 'superseded',
    );
    if (!stillActiveOwner) {
      const view = await readLease(file, { sessionId: activeSessionId, bindToken: activeBindToken });
      if (view.status === 'superseded') {
        return {
          ok: true,
          event: 'superseded',
          session_id: activeSessionId,
          taken_by: view.taken_by ?? null,
        };
      }
    }
    return null;
  };

  const tryClaimCandidate = async ({ allowResume }) => {
    let hasCandidateTask = false;
    if (existsSync(queueFile)) {
      const rawQueue = readJsonSafe(queueFile, null);
      if (!rawQueue) {
        hasCandidateTask = true;
      } else if (Array.isArray(rawQueue.tasks)) {
        hasCandidateTask = rawQueue.tasks.some(
          (t) => (allowResume && isResumableClaimedTaskForSession(t, activeSessionId))
            || isTaskEligibleForSession(t, activeSessionId),
        );
      }
    }
    if (!hasCandidateTask) return null;
    const claimed = await claimNextWaiterTask(file, {
      sessionId: activeSessionId,
      bindToken: activeBindToken,
      allowResume,
      enforceLease: true,
    });
    if (claimed?.superseded) {
      return {
        superseded: true,
        payload: {
          ok: true,
          event: 'superseded',
          session_id: activeSessionId,
          taken_by: claimed.taken_by ?? null,
        },
      };
    }
    return claimed?.task ? claimed : null;
  };

  if (signal?.aborted) {
    await releasePresence();
    return { ok: true, event: 'aborted', session_id: activeSessionId };
  }

  // Startup check BEFORE blocking on fs.watch:
  // Immediately surface any unfinished same-session `claimed` task (`resumed: true`) or pre-existing eligible `pending` task (`resumed: false`).
  try {
    const sup = await checkSuperseded();
    if (sup) return sup;
    const initial = await tryClaimCandidate({ allowResume: true });
    if (initial?.superseded) return initial.payload;
    if (initial) {
      await releasePresence();
      return {
        ok: true,
        event: 'task',
        resumed: Boolean(initial.resumed),
        session_id: activeSessionId,
        task: initial.task,
      };
    }
  } catch {
    /* transient read error retried once watcher starts */
  }

  return new Promise((done) => {
    let finished = false;
    let watcher = null;
    let fallbackTimer = null;
    let timeoutTimer = null;
    let debounceTimer = null;
    let checking = false;
    let recheckQueued = false;

    const finish = async (payload, { release = true } = {}) => {
      if (finished) return;
      finished = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (fallbackTimer) clearInterval(fallbackTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (watcher) {
        try { watcher.close(); } catch { /* ignore */ }
      }
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      if (signal) signal.removeEventListener('abort', onAbort);

      if (release) {
        await releasePresence();
      }
      done(payload);
    };

    const checkOnce = async () => {
      if (finished) return;
      if (checking) {
        recheckQueued = true;
        return;
      }
      checking = true;
      try {
        do {
          recheckQueued = false;
          if (finished) return;

          const sup = await checkSuperseded();
          if (sup) {
            await finish(sup, { release: false });
            return;
          }

          const claimed = await tryClaimCandidate({ allowResume: false });
          if (claimed?.superseded) {
            await finish(claimed.payload, { release: false });
            return;
          }
          if (claimed) {
            await finish({
              ok: true,
              event: 'task',
              resumed: false,
              session_id: activeSessionId,
              task: claimed.task,
            }, { release: true });
            return;
          }
        } while (recheckQueued && !finished);
      } catch {
        /* transient read error retried on next event/fallback */
      } finally {
        checking = false;
      }
    };

    const scheduleCheck = () => {
      if (finished) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        checkOnce().catch(() => {});
      }, 10);
    };

    const onSig = () => {
      finish({ ok: true, event: 'aborted', session_id: activeSessionId }, { release: true }).catch(() => {});
    };
    const onAbort = () => onSig();

    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const WATCHED_WAIT_FILES = ['queue.json', 'lease.json', 'lease-history.json'];
    watcher = watchDir(sdir, (_ev, filename) => {
      if (finished) return;
      if (!filename || WATCHED_WAIT_FILES.some((name) => filename === name || filename.startsWith(`${name}.`))) {
        scheduleCheck();
      }
    });

    fallbackTimer = setInterval(() => {
      checkOnce().catch(() => {});
    }, safeFallbackMs);

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        finish({ ok: true, event: 'timeout', session_id: activeSessionId }, { release: true }).catch(() => {});
      }, timeoutMs);
    }

    // Immediate initial check (adopts any pre-existing offline unbound tasks)
    checkOnce().catch(() => {});
  });
}
