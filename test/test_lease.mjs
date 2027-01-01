import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as leaseMod from '../scripts/lib/lease.mjs';
import {
  acquireLease,
  leasePathFor,
  publicLeaseView,
  readLease,
  releaseWaiter,
  verifyLease,
} from '../scripts/lib/lease.mjs';
import * as collabQueueMod from '../scripts/lib/collab-queue.mjs';
import {
  addNote,
  claimNextWaiterTask,
  completeTask,
  listTasks,
  queuePathFor,
  submitNotes,
  takeNextTask,
  updateNote,
} from '../scripts/lib/collab-queue.mjs';
import { waitForTask } from '../scripts/lib/wait.mjs';
import { assertPropertyAsync, gen, runStateMachineAsync } from './lib/prop.mjs';

function makeTempDoc() {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-lease-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, '# Lease Test\n', 'utf8');
  return { dir, docPath };
}

test('lease lifecycle: acquire, verify, public view strips bind_token, DSH takeover supersedes (and renewLease is retired)', async () => {
  assert.equal('renewLease' in leaseMod, false, 'renewLease must be deleted from lease.mjs');
  const { dir, docPath } = makeTempDoc();
  try {
    const a1 = await acquireLease(docPath, { sessionId: 'sess-alpha', runtime: 'antigravity', waiter: true });
    assert.equal(a1.lease.status, 'active');
    assert.equal(a1.lease.waiter_online, true);
    assert.ok(a1.lease.bind_token);

    const pub = await publicLeaseView(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token });
    assert.equal('bind_token' in pub, false);
    assert.equal(pub.session_id, 'sess-alpha');

    await verifyLease(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token, allowUnbound: false });

    // DSH takeover with requireToken: false supersedes sess-alpha
    const a2 = await acquireLease(docPath, { sessionId: 'planners-note/dsh-1', runtime: 'dsh', requireToken: false });
    assert.equal(a2.superseded.session_id, 'sess-alpha');
    assert.equal('lease_expires_at' in a2.lease, false, 'unbound lease view must omit retired lease_expires_at');

    await assert.rejects(
      () => verifyLease(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token, allowUnbound: true }),
      { code: 'session_superseded' },
    );
    const oldView = await readLease(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token });
    assert.equal(oldView.status, 'superseded');
    assert.equal(oldView.taken_by, 'planners-note/dsh-1');
    assert.equal('lease_expires_at' in oldView, false, 'superseded lease view must omit retired lease_expires_at');

    // Old waiter release does not clobber new session
    const rel = await releaseWaiter(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token });
    assert.equal(rel.released, false);
    const curView = await readLease(docPath, { sessionId: 'planners-note/dsh-1' });
    assert.equal(curView.session_id, 'planners-note/dsh-1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('releaseWaiter vs takeover race inside write lock never lets old waiter clobber new takeover', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    const s1 = await acquireLease(docPath, { sessionId: 'sess-old', runtime: 'antigravity', waiter: true });
    const oldToken = s1.lease.bind_token;

    // Fire concurrent waiter releases from old session alongside takeover from new session
    const results = await Promise.allSettled([
      releaseWaiter(docPath, { sessionId: 'sess-old', bindToken: oldToken }),
      acquireLease(docPath, { sessionId: 'sess-new', runtime: 'local', waiter: true }),
      releaseWaiter(docPath, { sessionId: 'sess-old', bindToken: oldToken }),
    ]);

    // Takeover must succeed
    assert.equal(results[1].status, 'fulfilled');
    const newToken = results[1].value.lease.bind_token;

    // Final owner on disk MUST be sess-new with active waiter presence intact
    const current = await readLease(docPath);
    assert.equal(current.session_id, 'sess-new');
    assert.equal(current.status, 'active');
    assert.equal(current.waiter_online, true);

    // Old session MUST be rejected
    await assert.rejects(
      () => verifyLease(docPath, { sessionId: 'sess-old', bindToken: oldToken, allowUnbound: true }),
      { code: 'session_superseded' },
    );
    await verifyLease(docPath, { sessionId: 'sess-new', bindToken: newToken, allowUnbound: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-10: Session Lease has no 5s fake TTL — stays active across arbitrary idle time until explicitly superseded', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const unbound = await readLease(docPath, { now });
    assert.equal(unbound.status, 'unbound');
    assert.equal('lease_expires_at' in unbound, false, 'empty lease view must omit retired lease_expires_at');

    const acq = await acquireLease(docPath, {
      sessionId: 'sess-indefinite',
      runtime: 'antigravity',
      waiter: false,
      now,
    });
    const token = acq.lease.bind_token;
    assert.equal(acq.lease.status, 'active');
    assert.equal(acq.lease.waiter_online, false);
    assert.equal('lease_expires_at' in acq.lease, false, 'active lease view must omit retired lease_expires_at');

    // Advance virtual clock by 10 hours
    clock += 10 * 60 * 60 * 1000;

    const view = await readLease(docPath, { sessionId: 'sess-indefinite', bindToken: token, now });
    assert.equal(view.status, 'active', 'Lease must NEVER expire due to idle time');
    assert.equal('lease_expires_at' in view, false, 'readLease view must omit retired lease_expires_at');
    assert.equal(view.waiter_online, false);
    assert.equal(view.offline_reason, 'waiter_offline');

    const verified = await verifyLease(docPath, {
      sessionId: 'sess-indefinite',
      bindToken: token,
      allowUnbound: false,
      now,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.lease.status, 'active');

    const pub = await publicLeaseView(docPath, { sessionId: 'sess-indefinite', bindToken: token, now });
    assert.equal('bind_token' in pub, false);
    assert.equal(pub.status, 'active');
    assert.equal(pub.waiter_online, false);
    assert.equal(pub.waiter?.online, false);

    // Explicit takeover by another session transitions old session to superseded
    clock += 1000;
    const taken = await acquireLease(docPath, { sessionId: 'sess-next', runtime: 'local', now });
    assert.equal(taken.superseded?.session_id, 'sess-indefinite');

    await assert.rejects(
      () => verifyLease(docPath, { sessionId: 'sess-indefinite', bindToken: token, allowUnbound: true, now }),
      { code: 'session_superseded' },
    );
    const oldView = await readLease(docPath, { sessionId: 'sess-indefinite', bindToken: token, now });
    assert.equal(oldView.status, 'superseded');
    assert.equal(oldView.taken_by, 'sess-next');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-10: Waiter Presence splits from lease.json — zero lease.json writes on presence transitions and dead-PID crash fallback', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    const acq = await acquireLease(docPath, {
      sessionId: 'sess-split',
      runtime: 'local',
      ownerPid: process.pid,
      waiter: false,
    });
    const token = acq.lease.bind_token;
    const leaseFile = leasePathFor(docPath);
    const statBefore = statSync(leaseFile);
    const rawBefore = readFileSync(leaseFile, 'utf8');

    await new Promise((r) => setTimeout(r, 25));

    // Waiter comes online via same-session acquireLease -> lease.json untouched, waiter_online becomes true
    const acqWait = await acquireLease(docPath, {
      sessionId: 'sess-split',
      runtime: 'local',
      ownerPid: process.pid,
      waiter: true,
    });
    assert.equal(acqWait.lease.bind_token, token);
    assert.equal(acqWait.lease.waiter_online, true);
    assert.equal(acqWait.lease.waiter?.online, true);
    assert.equal(acqWait.lease.waiter?.pid, process.pid);
    assert.equal(statSync(leaseFile).mtimeMs, statBefore.mtimeMs, 'same-session waiter online must not rewrite lease.json');
    assert.equal(readFileSync(leaseFile, 'utf8'), rawBefore);

    // Repeated same-session acquireLease with unchanged online state performs ZERO disk writes
    const presenceFile = join(dir, '.planners-note', leaseFile.split('.planners-note/')[1].split('/')[0], 'presence.json');
    assert.equal(existsSync(presenceFile), true, 'Waiter presence must be tracked separately in presence.json');
    const presStatBefore = statSync(presenceFile);
    await new Promise((r) => setTimeout(r, 25));

    const acqRepeat = await acquireLease(docPath, {
      sessionId: 'sess-split',
      bindToken: token,
      runtime: 'local',
      ownerPid: process.pid,
      waiter: true,
    });
    assert.equal(acqRepeat.ok, true);
    assert.equal(acqRepeat.lease.waiter_online, true);
    assert.equal(statSync(leaseFile).mtimeMs, statBefore.mtimeMs, 'unchanged same-session acquire must not rewrite lease.json');
    assert.equal(statSync(presenceFile).mtimeMs, presStatBefore.mtimeMs, 'unchanged same-session acquire must not rewrite presence.json');

    // Releasing waiter updates presence.json ONCE and NEVER touches lease.json
    const rel = await releaseWaiter(docPath, { sessionId: 'sess-split', bindToken: token, ownerPid: process.pid });
    assert.equal(rel.released, true);
    assert.equal(rel.lease.status, 'active');
    assert.equal(rel.lease.waiter_online, false);
    assert.equal(statSync(leaseFile).mtimeMs, statBefore.mtimeMs, 'releaseWaiter must not rewrite lease.json');

    // Second releaseWaiter is a zero-write no-op
    const presStatAfterRel = statSync(presenceFile);
    await new Promise((r) => setTimeout(r, 25));
    const rel2 = await releaseWaiter(docPath, { sessionId: 'sess-split', bindToken: token, ownerPid: process.pid });
    assert.equal(rel2.released, false);
    assert.equal(statSync(presenceFile).mtimeMs, presStatAfterRel.mtimeMs);

    // Dead-PID crash fallback: spawn a short-lived child so its PID is guaranteed dead
    const deadPid = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      const pid = child.pid;
      child.on('error', reject);
      child.on('close', () => resolve(pid));
    });
    await acquireLease(docPath, {
      sessionId: 'sess-split',
      bindToken: token,
      runtime: 'local',
      ownerPid: deadPid,
      waiter: true,
    });
    const afterCrash = await publicLeaseView(docPath, { sessionId: 'sess-split', bindToken: token });
    assert.equal(afterCrash.status, 'active', 'Lease ownership stays active when waiter process crashes');
    assert.equal(afterCrash.waiter_online, false, 'Dead waiter PID must fall back to waiter_online: false');
    assert.equal(afterCrash.waiter?.online, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-12 + Ticket #03: wait atomically claims pending->claimed (locking linked notes), resumes same-session claimed tasks, and isolates foreign sessions', async () => {
  assert.equal('consumePendingWaiterTask' in collabQueueMod, false, 'consumePendingWaiterTask must be replaced by claimNextWaiterTask');
  const { dir, docPath } = makeTempDoc();
  try {
    // 1. Offline task created BEFORE any session starts wait (CE-12 exact counterexample)
    const n1 = await addNote(docPath, { text: 'Offline note submitted while agent away', scope: 'doc' });
    const offlineSub = await submitNotes(docPath, { sessionId: 'sess-online-1' });
    assert.equal(offlineSub.task.session_id, 'sess-online-1');
    assert.equal('acked_by_waiter' in offlineSub.task, false, 'acked_by_waiter must be completely deleted from task records');

    await new Promise((r) => setTimeout(r, 30));

    // Active session starts wait -> MUST immediately wake and atomically claim (pending -> claimed)
    const woke = await waitForTask({
      docPath,
      sessionId: 'sess-online-1',
      timeoutMs: 1500,
    });
    assert.equal(woke.ok, true);
    assert.equal(woke.event, 'task', `Expected wait to wake on same-session task, got ${JSON.stringify(woke)}`);
    assert.equal(woke.resumed, false, 'Fresh wake-and-claim must report resumed: false');
    assert.equal(woke.session_id, 'sess-online-1');
    assert.equal(woke.task.id, offlineSub.task.id);
    assert.equal(woke.task.status, 'claimed', 'Local wait must atomically transition pending -> claimed');
    assert.ok(woke.task.claimed_at, 'Atomically claimed task must set claimed_at');
    assert.equal(woke.task.session_id, 'sess-online-1', 'Waiter must preserve the active session');
    assert.equal('acked_by_waiter' in woke.task, false, 'acked_by_waiter must be deleted from task records');

    // Persisted in queue.json as claimed; linked submitted note is IMMEDIATELY locked (zero pending-to-claimed edit race!)
    const persisted = (await listTasks(docPath)).tasks.find((t) => t.id === offlineSub.task.id);
    assert.equal(persisted.session_id, 'sess-online-1');
    assert.equal(persisted.status, 'claimed');
    assert.equal('acked_by_waiter' in persisted, false);
    const lockedAttempt = await updateNote(docPath, { id: n1.note.id, text: 'Attempt race edit after wait wake' });
    assert.equal(lockedAttempt.ok, false);
    assert.equal(lockedAttempt.code, 'note_locked');

    // No redundant second pickup via takeNextTask
    assert.equal((await takeNextTask(docPath, { sessionId: 'sess-online-1' })).task, null);

    // 1b. Same-session crash/abort resumption: restarted same-session wait surfaces unfinished claimed task immediately with resumed: true (and zero queue.json rewrite)!
    const queueFile = queuePathFor(docPath);
    const queueRawBeforeResume = readFileSync(queueFile, 'utf8');
    const resumed = await waitForTask({
      docPath,
      sessionId: 'sess-online-1',
      timeoutMs: 1500,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.event, 'task');
    assert.equal(resumed.resumed, true, 'Same-session restart with unfinished claimed task must return resumed: true');
    assert.equal(resumed.session_id, 'sess-online-1');
    assert.equal(resumed.task.id, offlineSub.task.id);
    assert.equal(resumed.task.status, 'claimed');
    assert.equal(readFileSync(queueFile, 'utf8'), queueRawBeforeResume, 'Same-session resume must not spuriously rewrite queue.json');

    // Complete task1 before testing next tasks
    await completeTask(docPath, { task_id: offlineSub.task.id, summary: 'done 1' });

    // 2. Offline unbound task claimed directly via takeNextTask (without wait) is also adopted
    await addNote(docPath, { text: 'Second offline note', scope: 'doc' });
    const offlineSub2 = await submitNotes(docPath, { sessionId: null });
    assert.equal(offlineSub2.task.session_id, null);

    const claimed2 = await takeNextTask(docPath, { sessionId: 'sess-online-1' });
    assert.equal(claimed2.task?.id, offlineSub2.task.id);
    assert.equal(claimed2.task?.status, 'claimed');
    assert.equal(claimed2.task?.session_id, 'sess-online-1', 'takeNextTask must adopt unbound task');
    await completeTask(docPath, { task_id: offlineSub2.task.id, summary: 'done 2' });

    // 3. Anti-crosstalk: task explicitly bound to a DIFFERENT session (pending OR claimed) MUST NOT be stolen or resumed
    await addNote(docPath, { text: 'Task for foreign session', scope: 'doc' });
    const foreignSub = await submitNotes(docPath, { sessionId: 'sess-foreign' });
    assert.equal(foreignSub.task.session_id, 'sess-foreign');

    const skipped = await claimNextWaiterTask(docPath, { sessionId: 'sess-online-1' });
    assert.equal(skipped.task, null, 'Must never steal a task explicitly bound to another session');
    assert.equal(skipped.resumed, false);

    const takeSkipped = await takeNextTask(docPath, { sessionId: 'sess-online-1' });
    assert.equal(takeSkipped.task, null, 'takeNextTask must not steal foreign-session task');

    const waitTimeout = await waitForTask({
      docPath,
      sessionId: 'sess-online-1',
      timeoutMs: 120,
      fallbackMs: 100,
    });
    assert.equal(waitTimeout.event, 'timeout', 'wait must not wake on a foreign-session task');

    // Foreign session itself CAN still claim its own task and resume it if restarted
    const foreignClaim = await takeNextTask(docPath, { sessionId: 'sess-foreign' });
    assert.equal(foreignClaim.task?.id, foreignSub.task.id);
    assert.equal(foreignClaim.task?.session_id, 'sess-foreign');

    // Other session MUST NOT resume foreign session's claimed task either
    const waitForeignClaimedTimeout = await waitForTask({
      docPath,
      sessionId: 'sess-online-1',
      timeoutMs: 120,
      fallbackMs: 100,
    });
    assert.equal(waitForeignClaimedTimeout.event, 'timeout', 'Must never resume another session claimed task');

    // Foreign session DOES immediately resume its own claimed task
    await acquireLease(docPath, { sessionId: 'sess-foreign' });
    const foreignResumed = await waitForTask({
      docPath,
      sessionId: 'sess-foreign',
      timeoutMs: 1500,
    });
    assert.equal(foreignResumed.event, 'task');
    assert.equal(foreignResumed.resumed, true);
    assert.equal(foreignResumed.task.id, foreignSub.task.id);

    // Unbound waiter (no bound session_id) must NOT resume a bound session's claimed task
    await acquireLease(docPath, { sessionId: 'local-unbound', runtime: 'local', requireToken: false });
    const unboundTimeout = await waitForTask({
      docPath,
      timeoutMs: 120,
      fallbackMs: 100,
    });
    assert.equal(unboundTimeout.event, 'timeout', 'Unbound wait must not resume a bound session claimed task');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('property (P19 / CE-10 / CE-12): lease, presence, dead-PID fallback & offline task adoption state machine', async () => {
  const SESSION_IDS = ['sess-A', 'sess-B', 'sess-C'];
  const cmdGen = gen.commandSequence(
    {
      acquire: gen.record({
        sessionIdx: gen.int(0, 2),
        runtime: gen.constantFrom('local', 'antigravity', 'dsh'),
        waiter: gen.bool(0.5),
        requireToken: gen.bool(0.8),
        explicitNewToken: gen.bool(0.2),
      }),
      release: gen.record({
        sessionIdx: gen.int(0, 2),
        wrongPid: gen.bool(0.25),
      }),
      killWaiter: gen.constant({}),
      tick: gen.record({
        deltaMs: gen.int(1_000, 86_400_000),
      }),
      verify: gen.record({
        sessionIdx: gen.int(0, 2),
      }),
      submitTask: gen.record({
        boundSessionIdx: gen.nullable(gen.int(0, 2), 0.5),
      }),
      waitConsume: gen.record({
        sessionIdx: gen.int(0, 2),
      }),
      takeTask: gen.record({
        sessionIdx: gen.int(0, 2),
      }),
    },
    { minLength: 5, maxLength: 18 },
  );

  await assertPropertyAsync(
    cmdGen,
    async (commands) => {
      await runStateMachineAsync(commands, {
        setup() {
          const { dir, docPath } = makeTempDoc();
          return {
            dir,
            docPath,
            clock: 1_700_000_000_000,
            nextPid: 50_000,
            nextTok: 1,
            alivePids: new Set(),
            // Reference model
            lease: null, // { sessionId, bindToken, requireToken, runtime }
            presence: null, // { online, sessionId, bindToken, pid }
            superseded: new Set(), // tokens or sessionIds superseded
            credentials: new Map(), // sessionId -> latest { bindToken }
            tasks: [], // { id, sessionId, status }
          };
        },
        async apply(cmd, st) {
          const now = () => st.clock;
          const isPidAlive = (pid) => st.alivePids.has(pid);

          if (cmd.type === 'tick') {
            st.clock += cmd.deltaMs;
            return;
          }

          if (cmd.type === 'killWaiter') {
            if (st.presence?.online && st.presence.pid) {
              st.alivePids.delete(st.presence.pid);
            }
            return;
          }

          if (cmd.type === 'acquire') {
            const sid = SESSION_IDS[cmd.sessionIdx];
            const pid = st.nextPid++;
            st.alivePids.add(pid);
            const customToken = (cmd.requireToken && cmd.explicitNewToken) ? `tok_custom_${st.nextTok++}` : null;

            const prev = st.lease;
            const sameSession = Boolean(prev && prev.sessionId === sid);
            const isExplicitNew = Boolean(cmd.requireToken && customToken && (!prev || customToken !== prev.bindToken));
            const takeover = Boolean(prev && (!sameSession || isExplicitNew || (!cmd.requireToken && prev.bindToken)));

            const leaseFile = leasePathFor(st.docPath);
            const existedBefore = existsSync(leaseFile);
            const rawBefore = existedBefore ? readFileSync(leaseFile, 'utf8') : null;

            const res = await acquireLease(st.docPath, {
              sessionId: sid,
              bindToken: customToken,
              runtime: cmd.runtime,
              ownerPid: pid,
              waiter: cmd.waiter,
              requireToken: cmd.requireToken,
              now,
              isPidAlive,
            });

            assert.equal(res.ok, true);
            const nextToken = cmd.requireToken ? res.lease.bind_token : null;
            if (cmd.requireToken) assert.ok(nextToken);

            // If pure same-session acquire with same requireToken & runtime & no explicit new token, lease.json must not change
            if (existedBefore && sameSession && !isExplicitNew && prev.requireToken === cmd.requireToken && prev.runtime === cmd.runtime) {
              assert.equal(readFileSync(leaseFile, 'utf8'), rawBefore, 'Same-session acquire with unchanged metadata must not rewrite lease.json');
            }

            if (takeover) {
              if (prev.bindToken) st.superseded.add(`tok:${prev.bindToken}`);
              else st.superseded.add(`sid:${prev.sessionId}`);
            }

            st.lease = {
              sessionId: sid,
              bindToken: nextToken,
              requireToken: cmd.requireToken,
              runtime: cmd.runtime,
            };
            st.credentials.set(sid, { bindToken: nextToken });

            if (cmd.requireToken && cmd.waiter) {
              st.presence = { online: true, sessionId: sid, bindToken: nextToken, pid };
            } else if (!sameSession || isExplicitNew || !cmd.requireToken) {
              if (st.presence?.online) {
                st.presence = { online: false, sessionId: st.presence.sessionId, bindToken: null, pid: null };
              }
            }
            return;
          }

          if (cmd.type === 'release') {
            const sid = SESSION_IDS[cmd.sessionIdx];
            const cred = st.credentials.get(sid);
            if (!cred) return;
            const leaseFile = leasePathFor(st.docPath);
            const rawLeaseBefore = existsSync(leaseFile) ? readFileSync(leaseFile, 'utf8') : null;
            const pidArg = cmd.wrongPid ? 999_999 : (st.presence?.pid ?? null);

            const res = await releaseWaiter(st.docPath, {
              sessionId: sid,
              bindToken: cred.bindToken,
              ownerPid: pidArg,
              now,
              isPidAlive,
            });
            assert.equal(res.ok, true);

            const matchesPresence = Boolean(
              st.presence?.online
              && st.presence.sessionId === sid
              && (!cred.bindToken || st.presence.bindToken === cred.bindToken)
              && (!pidArg || !st.presence.pid || st.presence.pid === pidArg),
            );
            assert.equal(res.released, matchesPresence);
            if (matchesPresence) {
              st.presence = { online: false, sessionId: sid, bindToken: null, pid: null };
            }
            if (rawLeaseBefore !== null) {
              assert.equal(readFileSync(leaseFile, 'utf8'), rawLeaseBefore, 'releaseWaiter must NEVER write lease.json');
            }
            return;
          }

          if (cmd.type === 'verify') {
            const sid = SESSION_IDS[cmd.sessionIdx];
            const cred = st.credentials.get(sid);
            if (!cred) return;
            const isActiveBound = Boolean(
              st.lease?.requireToken
              && st.lease.sessionId === sid
              && st.lease.bindToken === cred.bindToken,
            );
            const isActiveUnbound = Boolean(
              st.lease
              && !st.lease.requireToken
              && st.lease.sessionId === sid
              && !cred.bindToken,
            );
            if (isActiveBound || isActiveUnbound) {
              const v = await verifyLease(st.docPath, {
                sessionId: sid,
                bindToken: cred.bindToken,
                allowUnbound: true,
                now,
                isPidAlive,
              });
              assert.equal(v.ok, true);
              assert.equal(v.lease.status, isActiveBound ? 'active' : 'unbound');
            } else {
              await assert.rejects(
                () => verifyLease(st.docPath, {
                  sessionId: sid,
                  bindToken: cred.bindToken,
                  allowUnbound: true,
                  now,
                  isPidAlive,
                }),
                (err) => err?.code === 'session_superseded' || err?.code === 'lease_invalid',
              );
            }
            return;
          }

          if (cmd.type === 'submitTask') {
            const targetSid = cmd.boundSessionIdx === null ? null : SESSION_IDS[cmd.boundSessionIdx];
            await addNote(st.docPath, { text: `Note ${st.tasks.length + 1}`, scope: 'doc' });
            const sub = await submitNotes(st.docPath, { sessionId: targetSid });
            st.tasks.push({
              id: sub.task.id,
              sessionId: targetSid,
              status: 'pending',
            });
            return;
          }

          if (cmd.type === 'waitConsume') {
            const sid = SESSION_IDS[cmd.sessionIdx];
            const res = await claimNextWaiterTask(st.docPath, { sessionId: sid });
            const resumable = st.tasks.find((t) => t.status === 'claimed' && t.sessionId === sid);
            if (resumable) {
              assert.ok(res.task, `Expected waiter for ${sid} to resume claimed task ${resumable.id}`);
              assert.equal(res.resumed, true);
              assert.equal(res.task.id, resumable.id);
              assert.equal(res.task.status, 'claimed');
              assert.equal(res.task.session_id, sid);
              return;
            }
            const expected = st.tasks.find(
              (t) => t.status === 'pending' && t.sessionId === sid,
            );
            if (!expected) {
              assert.equal(res.task, null);
              assert.equal(res.resumed, false);
            } else {
              assert.ok(res.task, `Expected waiter for ${sid} to atomically claim task ${expected.id}`);
              assert.equal(res.resumed, false);
              assert.equal(res.task.id, expected.id);
              assert.equal(res.task.status, 'claimed');
              assert.equal(res.task.session_id, sid, 'Claimed unbound/owned task must be bound to waiter session');
              expected.status = 'claimed';
              expected.sessionId = sid;
            }
            return;
          }

          if (cmd.type === 'takeTask') {
            const sid = SESSION_IDS[cmd.sessionIdx];
            const res = await takeNextTask(st.docPath, { sessionId: sid });
            const expected = st.tasks.find(
              (t) => t.status === 'pending' && (!t.sessionId || t.sessionId === sid),
            );
            if (!expected) {
              assert.equal(res.task, null);
            } else {
              assert.ok(res.task);
              assert.equal(res.task.id, expected.id);
              assert.equal(res.task.status, 'claimed');
              assert.equal(res.task.session_id, sid, 'Taken unbound/owned task must be bound to caller session');
              expected.status = 'claimed';
              expected.sessionId = sid;
            }
          }
        },
        async invariant(st) {
          const now = () => st.clock;
          const isPidAlive = (pid) => st.alivePids.has(pid);
          const pub = await publicLeaseView(st.docPath, { now, isPidAlive });

          // 1. Public view NEVER leaks bind_token or retired lease_expires_at
          assert.equal('bind_token' in pub, false, 'publicLeaseView must NEVER contain bind_token');
          assert.equal('lease_expires_at' in pub, false, 'publicLeaseView must NEVER contain retired lease_expires_at');

          // 2. Lease NEVER expires
          assert.notEqual(pub.status, 'expired', 'Session Lease must NEVER transition to expired');

          // 3. Ownership and waiter presence match reference model exactly
          if (!st.lease) {
            assert.equal(pub.status, 'unbound');
            assert.equal(pub.waiter_online, false);
          } else {
            assert.equal(pub.session_id, st.lease.sessionId);
            assert.equal(pub.status, st.lease.requireToken ? 'active' : 'unbound');
            const expectedWaiterOnline = Boolean(
              st.lease.requireToken
              && st.presence?.online
              && st.presence.sessionId === st.lease.sessionId
              && st.presence.bindToken === st.lease.bindToken
              && st.alivePids.has(st.presence.pid),
            );
            assert.equal(pub.waiter_online, expectedWaiterOnline);
            assert.equal(pub.waiter?.online, expectedWaiterOnline);
          }

          // 4. Every superseded session credential is rejected by verifyLease and reported superseded by publicLeaseView
          for (const [sid, cred] of st.credentials.entries()) {
            const isCurrent = Boolean(
              st.lease
              && st.lease.sessionId === sid
              && st.lease.bindToken === cred.bindToken,
            );
            if (!isCurrent) {
              const sView = await publicLeaseView(st.docPath, {
                sessionId: sid,
                bindToken: cred.bindToken,
                now,
                isPidAlive,
              });
              assert.equal('bind_token' in sView, false);
              assert.equal(sView.status, 'superseded');
              assert.equal(sView.waiter_online, false);
            }
          }

          // 5. Foreign tasks remain untouched in queue.json
          const diskTasks = (await listTasks(st.docPath, { includeAll: true })).tasks;
          assert.equal(diskTasks.length, st.tasks.length);
          for (let i = 0; i < st.tasks.length; i += 1) {
            assert.equal(diskTasks[i].id, st.tasks[i].id);
            assert.equal(diskTasks[i].status, st.tasks[i].status);
            assert.equal(diskTasks[i].session_id, st.tasks[i].sessionId);
          }
        },
        teardown(st) {
          rmSync(st.dir, { recursive: true, force: true });
        },
      });
    },
    { name: 'P19-CE10-CE12-lease-presence-task-adoption', runs: 30 },
  );
});

test('Review Fix #8: claimNextWaiterTask re-verifies lease inside withDocLock and aborts without writing queue.json when superseded', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    // 1. Session A acquires lease, an unbound task + session-A task exist
    const acqA = await acquireLease(docPath, { sessionId: 'sess-toctou-A', runtime: 'local', waiter: true });
    const tokenA = acqA.lease.bind_token;

    await addNote(docPath, { text: 'Need review', scope: 'doc' });
    const sub = await submitNotes(docPath, { sessionId: 'sess-toctou-A' });
    const pendingTaskId = sub.task.id;

    // 2. Session B takes over the lease right before A enters claimNextWaiterTask
    await acquireLease(docPath, { sessionId: 'sess-toctou-B', runtime: 'local', waiter: false });

    const qPath = queuePathFor(docPath);
    const rawBefore = readFileSync(qPath, 'utf8');

    // 3. Stale Session A calls claimNextWaiterTask with its now-superseded (sessionId, bindToken)
    const claimRes = await claimNextWaiterTask(docPath, {
      sessionId: 'sess-toctou-A',
      bindToken: tokenA,
      allowResume: false,
    });
    assert.equal(claimRes.superseded, true, 'superseded waiter must be rejected inside withDocLock');
    assert.equal(claimRes.taken_by, 'sess-toctou-B');
    assert.equal(claimRes.task, null);

    // Zero queue.json write: task MUST still be pending
    const rawAfter = readFileSync(qPath, 'utf8');
    assert.equal(rawAfter, rawBefore, 'superseded claimNextWaiterTask must NOT write queue.json');
    const tasksAfter = (await listTasks(docPath, { includeAll: true })).tasks;
    assert.equal(tasksAfter.find((t) => t.id === pendingTaskId)?.status, 'pending');

    // 4. Unbound waiter (sessionId=null, bindToken=null, enforceLease=true) entering while Session B holds bound lease must also abort with superseded
    const unboundRes = await claimNextWaiterTask(docPath, {
      sessionId: null,
      bindToken: null,
      allowResume: false,
      enforceLease: true,
    });
    assert.equal(unboundRes.superseded, true);
    assert.equal(unboundRes.taken_by, 'sess-toctou-B');
    assert.equal(unboundRes.task, null);
    assert.equal(readFileSync(qPath, 'utf8'), rawBefore);

    // 5. Live waitForTask: Session C waits, Session D takes over AND an unbound task arrives concurrently -> C emits superseded & leaves task pending
    const { dir: dir2, docPath: doc2 } = makeTempDoc();
    try {
      const waitPromise = waitForTask({
        docPath: doc2,
        sessionId: 'sess-live-C',
        timeoutMs: 3000,
        fallbackMs: 100,
      });
      await new Promise((r) => setTimeout(r, 80));
      await acquireLease(doc2, { sessionId: 'sess-live-D', runtime: 'local', waiter: false });
      await addNote(doc2, { text: 'For D', scope: 'doc' });
      const sub2 = await submitNotes(doc2, { sessionId: null });
      const waitRes = await waitPromise;
      assert.equal(waitRes.event, 'superseded');
      assert.equal(waitRes.taken_by, 'sess-live-D');
      const liveTasks = (await listTasks(doc2, { includeAll: true })).tasks;
      assert.equal(liveTasks.find((t) => t.id === sub2.task.id)?.status, 'pending', 'superseded waiter must never claim newly arrived task');
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
