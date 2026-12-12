/**
 * Strict single-document Session Lease (`planners-note-lease/1`) split from
 * Waiter Presence (`planners-note-presence/1`):
 *
 * - Session Lease (`lease.json`): ownership & anti-crosstalk credential.
 *   Valid indefinitely once bound until explicitly superseded by another session
 *   (NO 5s fake TTL, NO idle expiration).
 * - Waiter Presence (`presence.json`): live `wait` listener online status.
 *   Written ONLY on real online/offline transitions with OS PID liveness fallback
 *   so crashed waiters honestly report offline without periodic heartbeat disk writes.
 * - All mutating transitions execute inside `withDocLock` so concurrent heartbeats
 *   or releases can never clobber a session takeover.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  isPidAlive,
  readJsonCached,
  readJsonSafe,
  sha256,
  stateDirFor,
  withDocLock,
  writeJsonAtomic,
} from './doc-io.mjs';

export { isPidAlive };

export const LEASE_CONTRACT = 'planners-note-lease/1';
export const PRESENCE_CONTRACT = 'planners-note-presence/1';
export const LEASE_RUNTIMES = ['antigravity', 'dsh', 'local'];

const fail = (code, message, details = null) => {
  const err = Error(message);
  err.code = code;
  if (details) err.details = details;
  throw err;
};

export const leasePathFor = (docPath) => join(stateDirFor(docPath), 'lease.json');
export const presencePathFor = (docPath) => join(stateDirFor(docPath), 'presence.json');
export const leaseHistoryPathFor = (docPath) => join(stateDirFor(docPath), 'lease-history.json');

export function sessionShortOf(sessionId) {
  const text = String(sessionId ?? '').trim();
  return text ? text.slice(0, 8) : '';
}

export function resolveAmbientSession({ sessionId = null, runtime = null, env = process.env } = {}) {
  const explicitSession = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
  const explicitRuntime = typeof runtime === 'string' && runtime.trim() ? runtime.trim() : null;
  const envSession = (env?.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
  if (explicitSession) {
    return {
      sessionId: explicitSession,
      runtime: explicitRuntime || (envSession && explicitSession === envSession ? 'antigravity' : 'local'),
      explicit: true,
    };
  }
  if (explicitRuntime && explicitRuntime !== 'antigravity') {
    return { sessionId: null, runtime: explicitRuntime, explicit: false };
  }
  if (envSession) {
    return {
      sessionId: envSession,
      runtime: explicitRuntime || 'antigravity',
      explicit: false,
    };
  }
  return {
    sessionId: null,
    runtime: explicitRuntime || 'local',
    explicit: false,
  };
}

function tokenHashOf(bindToken) {
  return bindToken ? sha256(String(bindToken)) : null;
}

function readSupersededHistory(docPath, { cached = false } = {}) {
  const path = leaseHistoryPathFor(docPath);
  const data = cached ? readJsonCached(path, null).data : readJsonSafe(path, null);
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

function findSuperseded(docPath, { sessionId = null, bindToken = null, cached = false } = {}) {
  const history = readSupersededHistory(docPath, { cached });
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (bindToken && entry.bind_token === bindToken) return entry;
    if (!bindToken && sessionId && entry.session_id === sessionId) return entry;
  }
  return null;
}

function buildOfflineWaiter(presence = null) {
  return {
    online: false,
    pid: null,
    started_at: null,
    updated_at: presence?.updated_at ?? null,
  };
}

function computeView(lease, presence = null, { isPidAlive: checkPid = isPidAlive } = {}) {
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
      waiter: buildOfflineWaiter(presence),
      offline_reason: 'waiter_offline',
      lease_expires_at: null,
      owner_pid: null,
      acquired_at: null,
      updated_at: null,
    };
  }

  if (lease.require_token === false || !lease.bind_token) {
    return {
      contract: lease.contract ?? LEASE_CONTRACT,
      session_id: lease.session_id ?? null,
      bind_token: null,
      require_token: false,
      runtime: lease.runtime ?? 'local',
      owner_pid: lease.owner_pid ?? null,
      acquired_at: lease.acquired_at ?? lease.updated_at ?? null,
      updated_at: lease.updated_at ?? null,
      bound: false,
      requires_token: false,
      session_short: sessionShortOf(lease.session_id),
      status: lease.status === 'superseded' ? 'superseded' : 'unbound',
      waiter_online: false,
      waiter: buildOfflineWaiter(presence),
      offline_reason: 'waiter_offline',
      lease_expires_at: null,
    };
  }

  // Session Lease NEVER expires on idle timeout; only explicit takeover transitions to superseded.
  const effectiveStatus = lease.status === 'superseded' ? 'superseded' : 'active';
  const expectedTokenHash = tokenHashOf(lease.bind_token);
  const presenceMatches = Boolean(
    effectiveStatus === 'active'
    && presence?.online === true
    && presence.session_id === lease.session_id
    && presence.bind_token_hash === expectedTokenHash,
  );
  const pidAlive = presenceMatches
    ? (Number.isInteger(presence.waiter_pid) && presence.waiter_pid > 0 ? Boolean(checkPid(presence.waiter_pid)) : true)
    : false;
  const waiterOnline = presenceMatches && pidAlive;

  return {
    contract: lease.contract ?? LEASE_CONTRACT,
    session_id: lease.session_id,
    bind_token: lease.bind_token,
    require_token: true,
    runtime: lease.runtime ?? 'local',
    owner_pid: lease.owner_pid ?? null,
    acquired_at: lease.acquired_at ?? lease.updated_at ?? null,
    updated_at: lease.updated_at ?? null,
    bound: true,
    requires_token: true,
    session_short: sessionShortOf(lease.session_id),
    status: effectiveStatus,
    waiter_online: waiterOnline,
    waiter: waiterOnline
      ? {
        online: true,
        pid: presence.waiter_pid ?? null,
        started_at: presence.started_at ?? null,
        updated_at: presence.updated_at ?? null,
      }
      : buildOfflineWaiter(presence),
    offline_reason: waiterOnline
      ? null
      : (effectiveStatus === 'superseded' ? 'session_superseded' : 'waiter_offline'),
    lease_expires_at: null,
  };
}

function readCurrentPair(docPath, { cached = false } = {}) {
  const leaseFile = leasePathFor(docPath);
  const presenceFile = presencePathFor(docPath);
  if (cached) {
    return {
      current: readJsonCached(leaseFile, null).data,
      presence: readJsonCached(presenceFile, null).data,
    };
  }
  return {
    current: readJsonSafe(leaseFile, null),
    presence: readJsonSafe(presenceFile, null),
  };
}

function verifyLeaseUnlocked(docPath, {
  sessionId = null,
  bindToken = null,
  allowUnbound = true,
  isPidAlive: checkPid = isPidAlive,
} = {}) {
  const { current, presence } = readCurrentPair(docPath);
  if (!current) {
    const old = (bindToken || sessionId) ? findSuperseded(docPath, { sessionId, bindToken }) : null;
    if (old) {
      fail('session_superseded', `Session superseded by ${old.taken_by}`, { taken_by: old.taken_by, session_id: old.session_id });
    }
    if (allowUnbound) {
      return { ok: true, bound: false, lease: computeView(null, presence, { isPidAlive: checkPid }) };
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
      fail('lease_invalid', 'Session bind token invalid', { current_session_id: current.session_id });
    }
    if (!allowUnbound) {
      fail('lease_invalid', 'Document does not have a token-bound active session lease', { current_session_id: current.session_id });
    }
    return { ok: true, bound: false, lease: computeView(current, presence, { isPidAlive: checkPid }) };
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
    fail('lease_invalid', 'Session bind token invalid', { current_session_id: current.session_id });
  }

  return { ok: true, bound: true, lease: computeView(current, presence, { isPidAlive: checkPid }) };
}

function readLeaseUnlocked(docPath, {
  sessionId = null,
  bindToken = null,
  isPidAlive: checkPid = isPidAlive,
  cached = false,
} = {}) {
  const { current, presence } = readCurrentPair(docPath, { cached });
  if (bindToken || sessionId) {
    const old = findSuperseded(docPath, { sessionId, bindToken, cached });
    if (old && (!current || (bindToken && current.bind_token !== bindToken) || (sessionId && current.session_id !== sessionId))) {
      return {
        contract: LEASE_CONTRACT,
        bound: true,
        requires_token: true,
        session_id: old.session_id,
        session_short: sessionShortOf(old.session_id),
        runtime: old.runtime ?? 'local',
        status: 'superseded',
        taken_by: old.taken_by,
        waiter_online: false,
        waiter: buildOfflineWaiter(null),
        offline_reason: 'session_superseded',
        lease_expires_at: null,
        updated_at: old.superseded_at,
      };
    }
    if (current && ((bindToken && current.bind_token !== bindToken) || (sessionId && current.session_id !== sessionId))) {
      return {
        contract: LEASE_CONTRACT,
        bound: true,
        requires_token: true,
        session_id: sessionId ?? current.session_id,
        session_short: sessionShortOf(sessionId ?? current.session_id),
        runtime: current.runtime,
        status: 'superseded',
        taken_by: current.session_id,
        waiter_online: false,
        waiter: buildOfflineWaiter(null),
        offline_reason: 'session_superseded',
        lease_expires_at: null,
        updated_at: current.updated_at,
      };
    }
  }
  return computeView(current, presence, { isPidAlive: checkPid });
}

export async function acquireLease(docPath, {
  sessionId = null,
  bindToken = null,
  runtime = 'local',
  preserveRuntime = false,
  ownerPid = process.pid,
  waiter = false,
  requireToken = true,
  now = () => Date.now(),
  isPidAlive: checkPid = isPidAlive,
} = {}) {
  if (!LEASE_RUNTIMES.includes(runtime)) {
    fail('lease_runtime', `Unsupported lease runtime: ${runtime}`);
  }
  return withDocLock(docPath, () => {
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseFile = leasePathFor(docPath);
    const presenceFile = presencePathFor(docPath);
    const prev = readJsonSafe(leaseFile, null);
    const prevPresence = readJsonSafe(presenceFile, null);

    const nextSessionId = (typeof sessionId === 'string' && sessionId.trim())
      ? sessionId.trim()
      : `sess-${randomBytes(4).toString('hex')}`;

    const sameSession = Boolean(prev && prev.session_id === nextSessionId);
    const effectiveRuntime = (preserveRuntime && sameSession && prev?.runtime && LEASE_RUNTIMES.includes(prev.runtime))
      ? prev.runtime
      : runtime;
    const explicitNewToken = Boolean(
      requireToken && typeof bindToken === 'string' && bindToken.trim()
      && (!prev || bindToken.trim() !== prev.bind_token),
    );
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

    const ownershipUnchanged = Boolean(
      prev
      && sameSession
      && !explicitNewToken
      && Boolean(prev.require_token) === Boolean(requireToken)
      && prev.bind_token === nextBindToken
      && prev.runtime === effectiveRuntime
      && prev.status === 'active'
      && !('lease_expires_at' in prev)
      && !('waiter_active' in prev),
    );

    const lease = ownershipUnchanged
      ? prev
      : {
        contract: LEASE_CONTRACT,
        session_id: nextSessionId,
        bind_token: nextBindToken,
        require_token: Boolean(requireToken),
        runtime: effectiveRuntime,
        owner_pid: (sameSession && prev?.owner_pid) ? prev.owner_pid : (ownerPid ?? process.pid),
        status: 'active',
        acquired_at: (sameSession && !explicitNewToken && prev?.acquired_at) ? prev.acquired_at : nowIso,
        updated_at: nowIso,
      };

    if (!ownershipUnchanged) {
      writeJsonAtomic(leaseFile, lease);
    }

    // Update Waiter Presence ONLY on real transition
    let nextPresence = prevPresence;
    const expectedHash = tokenHashOf(nextBindToken);
    if (requireToken && waiter) {
      const targetPid = ownerPid ?? process.pid;
      const alreadySamePresence = Boolean(
        prevPresence?.online === true
        && prevPresence.session_id === nextSessionId
        && prevPresence.bind_token_hash === expectedHash
        && prevPresence.waiter_pid === targetPid,
      );
      if (!alreadySamePresence) {
        nextPresence = {
          contract: PRESENCE_CONTRACT,
          online: true,
          session_id: nextSessionId,
          bind_token_hash: expectedHash,
          waiter_pid: targetPid,
          started_at: nowIso,
          updated_at: nowIso,
        };
        writeJsonAtomic(presenceFile, nextPresence);
      }
    } else if (!sameSession || explicitNewToken || !requireToken) {
      // Takeover / unbound transition clears any stale waiter presence from previous session
      if (prevPresence?.online) {
        nextPresence = {
          contract: PRESENCE_CONTRACT,
          online: false,
          session_id: prevPresence.session_id ?? null,
          bind_token_hash: null,
          waiter_pid: null,
          started_at: null,
          updated_at: nowIso,
        };
        writeJsonAtomic(presenceFile, nextPresence);
      }
    }

    return {
      ok: true,
      path: leaseFile,
      lease: computeView(lease, nextPresence, { isPidAlive: checkPid }),
      superseded,
    };
  });
}

export async function verifyLease(docPath, options = {}) {
  return withDocLock(docPath, () => verifyLeaseUnlocked(docPath, options));
}

/**
 * Backward-compatible heartbeat / presence renewal:
 * - Verifies active bound lease ownership (still rejects `session_superseded` / `lease_invalid`).
 * - NEVER writes `lease.json` (Session Lease has no TTL).
 * - For client/read-only heartbeats (`!waiter`): ZERO disk writes.
 * - For waiter presence (`waiter: true`): writes `presence.json` ONLY when transitioning
 *   from offline -> online or switching waiter PID; ZERO disk writes when unchanged.
 */
export async function renewLease(docPath, {
  sessionId = null,
  bindToken = null,
  ownerPid = null,
  waiter = false,
  now = () => Date.now(),
  isPidAlive: checkPid = isPidAlive,
} = {}) {
  return withDocLock(docPath, () => {
    const verified = verifyLeaseUnlocked(docPath, {
      sessionId,
      bindToken,
      allowUnbound: false,
      isPidAlive: checkPid,
    });
    const { current, presence } = readCurrentPair(docPath);

    if (!waiter) {
      return {
        ok: true,
        changed: false,
        lease: verified.lease,
        previous_status: verified.lease.status,
      };
    }

    const targetPid = ownerPid ?? presence?.waiter_pid ?? process.pid;
    const expectedHash = tokenHashOf(current.bind_token);
    const alreadySamePresence = Boolean(
      presence?.online === true
      && presence.session_id === current.session_id
      && presence.bind_token_hash === expectedHash
      && presence.waiter_pid === targetPid,
    );
    if (alreadySamePresence) {
      return {
        ok: true,
        changed: false,
        lease: verified.lease,
        previous_status: verified.lease.status,
      };
    }

    const nowIso = new Date(now()).toISOString();
    const nextPresence = {
      contract: PRESENCE_CONTRACT,
      online: true,
      session_id: current.session_id,
      bind_token_hash: expectedHash,
      waiter_pid: targetPid,
      started_at: nowIso,
      updated_at: nowIso,
    };
    writeJsonAtomic(presencePathFor(docPath), nextPresence);
    return {
      ok: true,
      changed: true,
      lease: computeView(current, nextPresence, { isPidAlive: checkPid }),
      previous_status: verified.lease.status,
    };
  });
}

export async function releaseWaiter(docPath, {
  sessionId = null,
  bindToken = null,
  ownerPid = null,
  now = () => Date.now(),
  isPidAlive: checkPid = isPidAlive,
} = {}) {
  return withDocLock(docPath, () => {
    const { current, presence } = readCurrentPair(docPath);
    if (!presence || !presence.online) return { ok: true, released: false };
    if (sessionId && presence.session_id !== sessionId) return { ok: true, released: false };
    if (bindToken && presence.bind_token_hash && presence.bind_token_hash !== tokenHashOf(bindToken)) {
      return { ok: true, released: false };
    }
    if (ownerPid && presence.waiter_pid && presence.waiter_pid !== ownerPid) {
      return { ok: true, released: false };
    }

    const nowIso = new Date(now()).toISOString();
    const nextPresence = {
      contract: PRESENCE_CONTRACT,
      online: false,
      session_id: presence.session_id ?? current?.session_id ?? null,
      bind_token_hash: null,
      waiter_pid: null,
      started_at: null,
      updated_at: nowIso,
    };
    writeJsonAtomic(presencePathFor(docPath), nextPresence);
    return {
      ok: true,
      released: true,
      lease: computeView(current, nextPresence, { isPidAlive: checkPid }),
    };
  });
}

export async function readLease(docPath, options = {}) {
  return withDocLock(docPath, () => readLeaseUnlocked(docPath, options));
}

/** Lock-free stat-cached (`ino`, `size`, `mtimeNs`) public lease+presence snapshot with full auth/superseded verification. */
export function readPublicLeaseCached(docPath, options = {}) {
  const view = readLeaseUnlocked(docPath, { ...options, cached: true });
  const { bind_token: _secret, ...safe } = view;
  return safe;
}

/** Lock-free synchronous public lease+presence snapshot (safe on POSIX atomic rename). */
export function readPublicLeaseSync(docPath, options = {}) {
  return readPublicLeaseCached(docPath, options);
}

export async function publicLeaseView(docPathOrLease, options = {}) {
  const view = typeof docPathOrLease === 'string'
    ? await readLease(docPathOrLease, options)
    : (docPathOrLease ?? computeView(null, null, options));
  const { bind_token: _secret, ...safe } = view;
  return safe;
}
