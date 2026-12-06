/**
 * Strict single-document active session lease (`planners-note-lease/1`).
 * ALL reads, acquisitions, verifications, heartbeats, and releases execute inside `withDocLock`
 * so heartbeat renewals can never overwrite a concurrent session takeover.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readJsonSafe, stateDirFor, withDocLock, writeJsonAtomic } from './doc-io.mjs';

export const LEASE_CONTRACT = 'planners-note-lease/1';
export const LEASE_RUNTIMES = ['antigravity', 'dsh', 'local'];
export const DEFAULT_HEARTBEAT_MS = 3000;
export const DEFAULT_LEASE_TTL_MS = 5000;

const fail = (code, message, details = null) => {
  const err = Error(message);
  err.code = code;
  if (details) err.details = details;
  throw err;
};

export const leasePathFor = (docPath) => join(stateDirFor(docPath), 'lease.json');
export const leaseHistoryPathFor = (docPath) => join(stateDirFor(docPath), 'lease-history.json');

export function sessionShortOf(sessionId) {
  const text = String(sessionId ?? '').trim();
  return text ? text.slice(0, 8) : '';
}

function readSupersededHistory(docPath) {
  const data = readJsonSafe(leaseHistoryPathFor(docPath), null);
  return Array.isArray(data?.superseded) ? data.superseded : [];
}

function recordSuperseded(docPath, prev, takenBy, nowIso) {
  if (!prev?.bind_token && !prev?.session_id) return;
  const history = readSupersededHistory(docPath);
  history.push({
    session_id: prev.session_id ?? null,
    bind_token: prev.bind_token ?? null,
    runtime: prev.runtime ?? 'local',
    taken_by: takenBy,
    superseded_at: nowIso,
  });
  writeJsonAtomic(leaseHistoryPathFor(docPath), {
    contract: LEASE_CONTRACT,
    superseded: history.slice(-64),
  });
}

function findSuperseded(docPath, { sessionId = null, bindToken = null } = {}) {
  const history = readSupersededHistory(docPath);
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (bindToken && entry.bind_token === bindToken) return entry;
    if (!bindToken && sessionId && entry.session_id === sessionId) return entry;
  }
  return null;
}

function computeView(lease, { now = () => Date.now() } = {}) {
  if (!lease) {
    return {
      contract: LEASE_CONTRACT,
      bound: false,
      requires_token: false,
      session_id: null,
      session_short: '',
      runtime: null,
      status: 'unbound',
      waiter_online: false,
      offline_reason: 'waiter_offline',
      lease_expires_at: null,
      owner_pid: null,
      updated_at: null,
    };
  }
  if (lease.require_token === false || !lease.bind_token) {
    return {
      ...lease,
      bound: false,
      requires_token: false,
      session_short: sessionShortOf(lease.session_id),
      status: lease.status === 'superseded' ? 'superseded' : 'unbound',
      waiter_online: false,
      offline_reason: 'waiter_offline',
    };
  }
  const nowMs = now();
  const leaseExpMs = Date.parse(lease.lease_expires_at);
  const expired = Number.isFinite(leaseExpMs) ? nowMs > leaseExpMs : true;
  const waiterExpMs = lease.waiter_expires_at ? Date.parse(lease.waiter_expires_at) : NaN;
  const waiterExpired = Number.isFinite(waiterExpMs) ? nowMs > waiterExpMs : false;
  const effectiveStatus = lease.status === 'superseded' ? 'superseded' : (expired ? 'expired' : 'active');
  const waiterOnline = effectiveStatus === 'active' && Boolean(lease.waiter_active) && !waiterExpired;
  const offlineReason = waiterOnline ? null : (effectiveStatus === 'expired' || waiterExpired ? 'lease_expired' : 'waiter_offline');
  return {
    ...lease,
    bound: true,
    requires_token: true,
    session_short: sessionShortOf(lease.session_id),
    status: effectiveStatus,
    waiter_online: waiterOnline,
    offline_reason: offlineReason,
  };
}

function verifyLeaseUnlocked(docPath, { sessionId = null, bindToken = null, allowUnbound = true, now = () => Date.now() } = {}) {
  const current = readJsonSafe(leasePathFor(docPath), null);
  if (!current) {
    const old = (bindToken || sessionId) ? findSuperseded(docPath, { sessionId, bindToken }) : null;
    if (old) {
      fail('session_superseded', `Session superseded by ${old.taken_by}`, { taken_by: old.taken_by, session_id: old.session_id });
    }
    if (allowUnbound) {
      return { ok: true, bound: false, lease: computeView(null, { now }) };
    }
    fail('lease_invalid', 'No active session lease on document');
  }

  if (current.require_token === false || !current.bind_token) {
    if (bindToken || (sessionId && current.session_id !== sessionId)) {
      const old = findSuperseded(docPath, { sessionId, bindToken });
      if (old) {
        fail('session_superseded', `Session superseded by ${old.taken_by}`, { taken_by: old.taken_by, session_id: old.session_id });
      }
      if (sessionId && current.session_id !== sessionId) {
        fail('session_superseded', `Session superseded by ${current.session_id}`, { taken_by: current.session_id, session_id: sessionId });
      }
      fail('lease_invalid', 'Session bind token invalid or expired', { current_session_id: current.session_id });
    }
    if (!allowUnbound) {
      fail('lease_invalid', 'Document does not have a token-bound active session lease', { current_session_id: current.session_id });
    }
    return { ok: true, bound: false, lease: computeView(current, { now }) };
  }

  const tokenMatches = Boolean(bindToken) && current.bind_token === bindToken;
  const sessionMatches = !sessionId || current.session_id === sessionId;
  if (!tokenMatches || !sessionMatches) {
    const old = findSuperseded(docPath, { sessionId, bindToken });
    if (old) {
      fail('session_superseded', `Session superseded by ${old.taken_by}`, { taken_by: old.taken_by, session_id: old.session_id });
    }
    if (sessionId && current.session_id !== sessionId) {
      fail('session_superseded', `Session superseded by ${current.session_id}`, { taken_by: current.session_id, session_id: sessionId });
    }
    fail('lease_invalid', 'Session bind token invalid or expired', { current_session_id: current.session_id });
  }

  return { ok: true, bound: true, lease: computeView(current, { now }) };
}

function readLeaseUnlocked(docPath, { sessionId = null, bindToken = null, now = () => Date.now() } = {}) {
  const current = readJsonSafe(leasePathFor(docPath), null);
  if (bindToken || sessionId) {
    const old = findSuperseded(docPath, { sessionId, bindToken });
    if (old && (!current || (bindToken && current.bind_token !== bindToken) || (sessionId && current.session_id !== sessionId))) {
      return {
        contract: LEASE_CONTRACT,
        bound: true,
        session_id: old.session_id,
        session_short: sessionShortOf(old.session_id),
        runtime: old.runtime ?? 'local',
        status: 'superseded',
        taken_by: old.taken_by,
        waiter_online: false,
        offline_reason: 'session_superseded',
        updated_at: old.superseded_at,
      };
    }
    if (current && ((bindToken && current.bind_token !== bindToken) || (sessionId && current.session_id !== sessionId))) {
      return {
        contract: LEASE_CONTRACT,
        bound: true,
        session_id: sessionId ?? current.session_id,
        session_short: sessionShortOf(sessionId ?? current.session_id),
        runtime: current.runtime,
        status: 'superseded',
        taken_by: current.session_id,
        waiter_online: false,
        offline_reason: 'session_superseded',
        updated_at: current.updated_at,
      };
    }
  }
  return computeView(current, { now });
}

export async function acquireLease(docPath, {
  sessionId = null,
  bindToken = null,
  runtime = 'local',
  ownerPid = process.pid,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  waiter = false,
  requireToken = true,
  now = () => Date.now(),
} = {}) {
  if (!LEASE_RUNTIMES.includes(runtime)) {
    fail('lease_runtime', `Unsupported lease runtime: ${runtime}`);
  }
  return withDocLock(docPath, () => {
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const prev = readJsonSafe(leasePathFor(docPath), null);

    const nextSessionId = (typeof sessionId === 'string' && sessionId.trim())
      ? sessionId.trim()
      : `sess-${randomBytes(4).toString('hex')}`;

    const sameSession = prev && prev.session_id === nextSessionId;
    const explicitNewToken = requireToken && typeof bindToken === 'string' && bindToken.trim()
      && (!prev || bindToken.trim() !== prev.bind_token);
    const nextBindToken = !requireToken
      ? null
      : ((typeof bindToken === 'string' && bindToken.trim())
        ? bindToken.trim()
        : (sameSession && prev?.bind_token ? prev.bind_token : `tok_${randomBytes(12).toString('hex')}`));

    let superseded = null;
    if (prev && (!sameSession || explicitNewToken || (!requireToken && prev.bind_token))) {
      recordSuperseded(docPath, prev, nextSessionId, nowIso);
      superseded = {
        ...prev,
        status: 'superseded',
        taken_by: nextSessionId,
        updated_at: nowIso,
      };
    }

    const expiresIso = new Date(nowMs + ttlMs).toISOString();
    const keepWaiter = requireToken && (sameSession && !explicitNewToken && !waiter ? Boolean(prev?.waiter_active) : waiter);
    const lease = {
      contract: LEASE_CONTRACT,
      session_id: nextSessionId,
      bind_token: nextBindToken,
      require_token: Boolean(requireToken),
      runtime,
      lease_expires_at: expiresIso,
      owner_pid: ownerPid ?? process.pid,
      status: 'active',
      waiter_active: keepWaiter,
      waiter_pid: keepWaiter ? (ownerPid ?? prev?.waiter_pid ?? process.pid) : null,
      waiter_expires_at: keepWaiter ? (waiter ? expiresIso : (prev?.waiter_expires_at ?? expiresIso)) : null,
      updated_at: nowIso,
    };

    const path = leasePathFor(docPath);
    writeJsonAtomic(path, lease);
    return {
      ok: true,
      path,
      lease: computeView(lease, { now: () => nowMs }),
      superseded,
    };
  });
}

export async function verifyLease(docPath, options = {}) {
  return withDocLock(docPath, () => verifyLeaseUnlocked(docPath, options));
}

export async function renewLease(docPath, {
  sessionId = null,
  bindToken = null,
  ownerPid = null,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  waiter = false,
  role = null,
  now = () => Date.now(),
} = {}) {
  return withDocLock(docPath, () => {
    const verified = verifyLeaseUnlocked(docPath, { sessionId, bindToken, allowUnbound: false, now });
    const current = readJsonSafe(leasePathFor(docPath), null);
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();

    if (role === 'client' && !waiter) {
      const next = {
        ...current,
        client_seen_at: nowIso,
        updated_at: nowIso,
      };
      writeJsonAtomic(leasePathFor(docPath), next);
      return { ok: true, lease: computeView(next, { now: () => nowMs }) };
    }

    const expiresIso = new Date(nowMs + ttlMs).toISOString();
    const next = {
      ...current,
      status: 'active',
      lease_expires_at: expiresIso,
      ...(ownerPid ? { owner_pid: ownerPid } : {}),
      ...(waiter ? {
        waiter_active: true,
        waiter_pid: ownerPid ?? current.waiter_pid ?? process.pid,
        waiter_expires_at: expiresIso,
      } : {}),
      updated_at: nowIso,
    };
    writeJsonAtomic(leasePathFor(docPath), next);
    return { ok: true, lease: computeView(next, { now: () => nowMs }), previous_status: verified.lease.status };
  });
}

export async function releaseWaiter(docPath, { sessionId = null, bindToken = null, ownerPid = null, now = () => Date.now() } = {}) {
  return withDocLock(docPath, () => {
    const current = readJsonSafe(leasePathFor(docPath), null);
    if (!current) return { ok: true, released: false };
    if (sessionId && current.session_id !== sessionId) return { ok: true, released: false };
    if (bindToken && current.bind_token !== bindToken) return { ok: true, released: false };
    if (ownerPid && current.waiter_pid && current.waiter_pid !== ownerPid) return { ok: true, released: false };

    const nowIso = new Date(now()).toISOString();
    const next = {
      ...current,
      waiter_active: false,
      waiter_pid: null,
      waiter_expires_at: null,
      updated_at: nowIso,
    };
    writeJsonAtomic(leasePathFor(docPath), next);
    return { ok: true, released: true, lease: computeView(next, { now }) };
  });
}

export async function readLease(docPath, options = {}) {
  return withDocLock(docPath, () => readLeaseUnlocked(docPath, options));
}

export async function publicLeaseView(docPathOrLease, options = {}) {
  const view = typeof docPathOrLease === 'string'
    ? await readLease(docPathOrLease, options)
    : (docPathOrLease ?? computeView(null, options));
  const { bind_token: _secret, ...safe } = view;
  return safe;
}
