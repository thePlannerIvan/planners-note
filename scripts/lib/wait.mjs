/**
 * Event-driven background waiter (`fs.watch` on sidecar state dir + 5s fallback).
 * Zero 150ms polling. Exits cleanly on task arrival, session takeover (`superseded`),
 * timeout, or SIGINT/SIGTERM.
 */
import { existsSync, mkdirSync, realpathSync, statSync, watch } from 'node:fs';
import { resolve } from 'node:path';
import { stateDirFor } from './doc-io.mjs';
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_LEASE_TTL_MS,
  acquireLease,
  readLease,
  releaseWaiter,
  renewLease,
} from './lease.mjs';
import { consumePendingWaiterTask } from './review-queue.mjs';

export const DEFAULT_FALLBACK_POLL_MS = 5000;

export async function waitForTask({
  docPath,
  sessionId = null,
  bindToken = null,
  timeoutMs = null,
  fallbackMs = DEFAULT_FALLBACK_POLL_MS,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  runtime = null,
  signal = null,
} = {}) {
  if (!docPath) throw Object.assign(Error('Document path is required'), { code: 'wait_doc' });
  const resolved = resolve(docPath);
  if (!existsSync(resolved)) throw Object.assign(Error(`Document not found: ${resolved}`), { code: 'wait_doc' });
  const file = realpathSync(resolved);
  if (!statSync(file).isFile()) throw Object.assign(Error(`Not a file: ${file}`), { code: 'wait_doc' });

  const envSession = (process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
  const resolvedSession = (sessionId && String(sessionId).trim()) || envSession;
  const resolvedRuntime = runtime || (envSession ? 'antigravity' : 'local');
  const safeFallbackMs = Number.isFinite(fallbackMs) && fallbackMs >= 100 ? fallbackMs : DEFAULT_FALLBACK_POLL_MS;
  const safeTtlMs = Number.isFinite(ttlMs) && ttlMs >= 100 ? ttlMs : DEFAULT_LEASE_TTL_MS;
  const heartbeatMs = Math.min(DEFAULT_HEARTBEAT_MS, Math.max(40, Math.floor(safeTtlMs / 2)));

  const startedAt = new Date().toISOString();
  const acquired = await acquireLease(file, {
    sessionId: resolvedSession,
    bindToken,
    runtime: resolvedRuntime,
    ownerPid: process.pid,
    ttlMs: safeTtlMs,
    waiter: true,
  });
  const activeSessionId = acquired.lease.session_id;
  const activeBindToken = acquired.lease.bind_token;

  const sdir = stateDirFor(file);
  mkdirSync(sdir, { recursive: true });

  return new Promise((done) => {
    let finished = false;
    let watcher = null;
    let fallbackTimer = null;
    let hbTimer = null;
    let timeoutTimer = null;
    let debounceTimer = null;
    let checking = false;
    let recheckQueued = false;

    const finish = async (payload, { release = true } = {}) => {
      if (finished) return;
      finished = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (fallbackTimer) clearInterval(fallbackTimer);
      if (hbTimer) clearInterval(hbTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (watcher) {
        try { watcher.close(); } catch { /* ignore */ }
      }
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      if (signal) signal.removeEventListener('abort', onAbort);

      if (release) {
        try {
          await releaseWaiter(file, {
            sessionId: activeSessionId,
            bindToken: activeBindToken,
            ownerPid: process.pid,
          });
        } catch {
          /* ignore cleanup failure */
        }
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
          const view = await readLease(file, { sessionId: activeSessionId, bindToken: activeBindToken });
          if (view.status === 'superseded') {
            await finish({
              ok: true,
              event: 'superseded',
              session_id: activeSessionId,
              taken_by: view.taken_by ?? null,
            }, { release: false });
            return;
          }
          const task = await consumePendingWaiterTask(file, {
            sessionId: activeSessionId,
            startedAt,
          });
          if (task) {
            await finish({
              ok: true,
              event: 'task',
              session_id: activeSessionId,
              task,
            }, { release: true });
            return;
          }
        } while (recheckQueued && !finished);
      } catch {
        /* transient lock/read error retried on next event/fallback */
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

    const heartbeat = async () => {
      if (finished) return;
      try {
        await renewLease(file, {
          sessionId: activeSessionId,
          bindToken: activeBindToken,
          ownerPid: process.pid,
          ttlMs: safeTtlMs,
          waiter: true,
          role: 'waiter',
        });
      } catch (err) {
        if (err?.code === 'session_superseded') {
          await finish({
            ok: true,
            event: 'superseded',
            session_id: activeSessionId,
            taken_by: err?.details?.taken_by ?? null,
          }, { release: false });
        }
      }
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

    watcher = watch(sdir, (_ev, filename) => {
      if (finished) return;
      if (!filename || filename === 'tasks.json' || filename === 'lease.json' || filename === 'lease-history.json') {
        scheduleCheck();
      }
    });

    fallbackTimer = setInterval(() => {
      checkOnce().catch(() => {});
    }, safeFallbackMs);

    hbTimer = setInterval(() => {
      heartbeat().catch(() => {});
    }, heartbeatMs);

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        finish({ ok: true, event: 'timeout', session_id: activeSessionId }, { release: true }).catch(() => {});
      }, timeoutMs);
    }

    // Immediate initial check
    checkOnce().catch(() => {});
  });
}
