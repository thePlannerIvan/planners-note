import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  acquireLease,
  publicLeaseView,
  readLease,
  releaseWaiter,
  renewLease,
  verifyLease,
} from '../scripts/lib/lease.mjs';

function makeTempDoc() {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-lease-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, '# Lease Test\n', 'utf8');
  return { dir, docPath };
}

test('lease lifecycle: acquire, verify, renew, public view strips bind_token, DSH takeover supersedes', async () => {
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

    await assert.rejects(
      () => verifyLease(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token, allowUnbound: true }),
      { code: 'session_superseded' },
    );
    const oldView = await readLease(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token });
    assert.equal(oldView.status, 'superseded');
    assert.equal(oldView.taken_by, 'planners-note/dsh-1');

    // Old waiter release does not clobber new session
    const rel = await releaseWaiter(docPath, { sessionId: 'sess-alpha', bindToken: a1.lease.bind_token });
    assert.equal(rel.released, false);
    const curView = await readLease(docPath, { sessionId: 'planners-note/dsh-1' });
    assert.equal(curView.session_id, 'planners-note/dsh-1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('heartbeat vs takeover race inside write lock never lets old heartbeat overwrite new takeover', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    const s1 = await acquireLease(docPath, { sessionId: 'sess-old', runtime: 'antigravity', waiter: true });
    const oldToken = s1.lease.bind_token;

    // Fire concurrent renewals from old session alongside takeover from new session
    const results = await Promise.allSettled([
      renewLease(docPath, { sessionId: 'sess-old', bindToken: oldToken, waiter: true }),
      acquireLease(docPath, { sessionId: 'sess-new', runtime: 'local', waiter: false }),
      renewLease(docPath, { sessionId: 'sess-old', bindToken: oldToken, waiter: true }),
      renewLease(docPath, { sessionId: 'sess-old', bindToken: oldToken, role: 'client' }),
    ]);

    // Takeover must succeed
    assert.equal(results[1].status, 'fulfilled');
    const newToken = results[1].value.lease.bind_token;

    // Final owner on disk MUST be sess-new
    const current = await readLease(docPath);
    assert.equal(current.session_id, 'sess-new');
    assert.equal(current.status, 'active');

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
