import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  atomicWrite,
  blobPathFor,
  blobsDirFor,
  getBlob,
  hasBlob,
  putBlob,
  readJsonSafe,
  sha256,
  stateDirFor,
  withDocLock,
} from '../scripts/lib/doc-io.mjs';
import {
  HISTORY_CONTRACT,
  archiveVersion,
  historyDirFor,
  listVersions,
  readVersion,
} from '../scripts/lib/history.mjs';
import {
  BASELINE_CONTRACT,
  baselinePathFor,
  openDocumentSnapshot,
  syncDocument,
} from '../scripts/lib/review-queue.mjs';
import { mergeDocuments } from '../scripts/lib/doc-merge.mjs';
import { parseDocument } from '../scripts/lib/markdown.mjs';
import { resolveAnchor } from '../scripts/lib/sidecar-anchor.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import { buildSurface, runCommand } from '../scripts/planners-note.mjs';
import { assertProperty, assertPropertyAsync, gen } from './lib/prop.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DOC_IO_URL = new URL('../scripts/lib/doc-io.mjs', import.meta.url).href;

function makeTempDoc(name = 'doc.md', content = '# Title\n\nAlpha.\n') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-t02-'));
  const docPath = join(dir, name);
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

// --- Slice 1: Pure-Node Atomic Cross-Process Write Lock (CE-13 / P18) ---

test('CE-13: withDocLock creates populated owner.json atomically with { pid, nonce, created_at }', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    let observedOwner = null;
    await withDocLock(docPath, () => {
      const ownerPath = join(stateDirFor(docPath), 'write.lock', 'owner.json');
      assert.equal(existsSync(ownerPath), true, 'owner.json must exist immediately inside critical section');
      observedOwner = JSON.parse(readFileSync(ownerPath, 'utf8'));
    });

    assert.equal(observedOwner.pid, process.pid);
    assert.equal(typeof observedOwner.nonce, 'string');
    assert.ok(observedOwner.nonce.length >= 8);
    assert.equal(typeof observedOwner.created_at, 'number');
    assert.ok(Number.isFinite(observedOwner.created_at) && observedOwner.created_at > 0);
    // Lock dir and staging dirs must be cleanly removed after release
    const sdir = stateDirFor(docPath);
    assert.equal(existsSync(join(sdir, 'write.lock')), false);
    const leftovers = readdirSync(sdir).filter((name) => name.includes('write.lock'));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-13: release NEVER deletes write.lock when owner.json is missing, corrupt, or owned by another nonce', async () => {
  for (const mode of ['missing', 'corrupt', 'foreign']) {
    const { dir, docPath } = makeTempDoc(`ce13-${mode}.md`);
    try {
      const lockDir = join(stateDirFor(docPath), 'write.lock');
      const ownerFile = join(lockDir, 'owner.json');

      await withDocLock(docPath, () => {
        if (mode === 'missing') {
          unlinkSync(ownerFile);
        } else if (mode === 'corrupt') {
          writeFileSync(ownerFile, '{not-valid-json', 'utf8');
        } else {
          writeFileSync(
            ownerFile,
            JSON.stringify({ pid: process.pid, nonce: 'foreign-owner-nonce', created_at: Date.now() }),
            'utf8',
          );
        }
      });

      assert.equal(
        existsSync(lockDir),
        true,
        `withDocLock release must NOT delete write.lock when owner.json is ${mode}`,
      );
      if (mode === 'foreign') {
        assert.equal(readJsonSafe(ownerFile)?.nonce, 'foreign-owner-nonce');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('CE-13: stale recovery NEVER steals lock held by live PID or unreadable owner, and respects dead-PID grace period', async () => {
  const { dir, docPath } = makeTempDoc('stale-rules.md');
  try {
    const lockDir = join(stateDirFor(docPath), 'write.lock');
    const ownerFile = join(lockDir, 'owner.json');
    mkdirSync(lockDir, { recursive: true });

    // 1. Alive PID older than staleMs MUST NOT be stolen
    writeFileSync(
      ownerFile,
      JSON.stringify({ pid: process.pid, nonce: 'live-old', created_at: Date.now() - 120_000 }),
      'utf8',
    );
    await assert.rejects(
      () => withDocLock(docPath, () => 'stolen', { timeoutMs: 80, staleMs: 20, graceMs: 20 }),
      { code: 'doc_lock_timeout' },
    );
    assert.equal(readJsonSafe(ownerFile)?.nonce, 'live-old', 'Live PID lock must remain untouched');

    // 2. Corrupt/unreadable owner.json MUST NOT be stolen
    writeFileSync(ownerFile, '{broken', 'utf8');
    await assert.rejects(
      () => withDocLock(docPath, () => 'stolen', { timeoutMs: 80, staleMs: 20, graceMs: 20 }),
      { code: 'doc_lock_timeout' },
    );
    assert.equal(existsSync(lockDir), true, 'Unreadable lock dir must remain untouched');

    // 3. Dead PID within grace period MUST NOT be stolen yet
    writeFileSync(
      ownerFile,
      JSON.stringify({ pid: 999999, nonce: 'dead-fresh', created_at: Date.now() }),
      'utf8',
    );
    await assert.rejects(
      () => withDocLock(docPath, () => 'too-early', { timeoutMs: 70, staleMs: 5000, graceMs: 500 }),
      { code: 'doc_lock_timeout' },
    );
    assert.equal(readJsonSafe(ownerFile)?.nonce, 'dead-fresh');

    // 4. Dead PID past grace period IS recovered via atomic rename-aside
    writeFileSync(
      ownerFile,
      JSON.stringify({ pid: 999999, nonce: 'dead-old', created_at: Date.now() - 2000 }),
      'utf8',
    );
    const val = await withDocLock(docPath, () => 'recovered', { timeoutMs: 1000, staleMs: 5000, graceMs: 100 });
    assert.equal(val, 'recovered');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P18 / CE-13: multi-process high-concurrency stress preserves linearizability and zero empty-lock windows', async () => {
  const { dir, docPath } = makeTempDoc('stress.md', '0');
  const countFile = join(dir, 'counter.txt');
  const traceFile = join(dir, 'trace.ndjson');
  writeFileSync(countFile, '0', 'utf8');
  writeFileSync(traceFile, '', 'utf8');

  const workerScript = join(dir, 'lock-worker.mjs');
  writeFileSync(
    workerScript,
    `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, stateDirFor, withDocLock } from ${JSON.stringify(DOC_IO_URL)};

const [docPath, countFile, traceFile, iterations] = process.argv.slice(2);
const ownerPath = join(stateDirFor(docPath), 'write.lock', 'owner.json');
for (let i = 0; i < Number(iterations); i += 1) {
  await withDocLock(docPath, () => {
    const enter = Number(process.hrtime.bigint());
    if (!existsSync(ownerPath)) {
      throw new Error('owner.json missing inside critical section');
    }
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
    if (owner.pid !== process.pid) {
      throw new Error('Foreign owner inside critical section: ' + JSON.stringify(owner));
    }
    const n = Number(readFileSync(countFile, 'utf8').trim());
    const next = n + 1;
    atomicWrite(countFile, String(next));
    const exit = Number(process.hrtime.bigint());
    appendFileSync(traceFile, JSON.stringify({ seq: next, pid: process.pid, nonce: owner.nonce, enter, exit }) + '\\n');
  }, { timeoutMs: 15000 });
}
`,
    'utf8',
  );

  // Concurrent observer polling write.lock to detect any empty-dir window
  let stopObserving = false;
  let emptyLockObserved = 0;
  const lockDir = join(stateDirFor(docPath), 'write.lock');
  const ownerPath = join(lockDir, 'owner.json');
  const observer = (async () => {
    while (!stopObserving) {
      if (existsSync(lockDir)) {
        try {
          const entries = readdirSync(lockDir);
          if (entries.length === 0 || !existsSync(ownerPath)) {
            // Re-check lockDir still exists (it might have just been renamed away atomically)
            if (existsSync(lockDir) && !existsSync(ownerPath)) {
              emptyLockObserved += 1;
            }
          }
        } catch {
          /* lockDir renamed away atomically between existsSync and readdirSync */
        }
      }
      await new Promise((r) => setImmediate(r));
    }
  })();

  try {
    const procs = 8;
    const iters = 20;
    await Promise.all(
      Array.from({ length: procs }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerScript, docPath, countFile, traceFile, String(iters)], {
          cwd: ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`lock worker exited ${code}: ${stderr}`));
        });
      })),
    );
    stopObserving = true;
    await observer;

    const total = procs * iters;
    assert.equal(Number(readFileSync(countFile, 'utf8').trim()), total);
    assert.equal(emptyLockObserved, 0, `Observed ${emptyLockObserved} empty write.lock window(s)`);

    const events = readFileSync(traceFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(events.length, total);
    // Strict sequential counter & non-overlapping critical sections
    for (let i = 0; i < events.length; i += 1) {
      assert.equal(events[i].seq, i + 1);
      assert.ok(events[i].exit >= events[i].enter);
      if (i > 0) {
        assert.ok(
          events[i].enter >= events[i - 1].exit,
          `Overlapping critical sections at seq ${i + 1}: enter=${events[i].enter} < prev.exit=${events[i - 1].exit}`,
        );
      }
    }
    // Zero lock leftovers
    const leftovers = readdirSync(stateDirFor(docPath)).filter((name) => name.includes('write.lock'));
    assert.deepEqual(leftovers, []);
  } finally {
    stopObserving = true;
    await observer.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Slice 2: CAS Blob Store (write-once deduplication, idempotency, integrity) ---

test('property: CAS putBlob/getBlob/hasBlob round-trips arbitrary UTF-8 content and is write-once idempotent', () => {
  const { dir, docPath } = makeTempDoc('cas-prop.md');
  try {
    const contentGen = gen.oneOf(
      gen.constant(''),
      gen.mdDoc({ minBlocks: 1, maxBlocks: 6, frontmatter: true, richInline: true }),
      gen.string({ minLength: 0, maxLength: 120 }),
    );
    const seen = new Set();

    assertProperty(
      contentGen,
      (raw) => {
        const expectedSha = sha256(raw);
        const alreadyStored = seen.has(expectedSha);

        const first = putBlob(docPath, raw);
        assert.equal(first.sha256, expectedSha);
        assert.equal(first.bytes, Buffer.byteLength(raw));
        assert.equal(first.path, join(blobsDirFor(docPath), `${expectedSha}.md`));
        assert.equal(first.existed, alreadyStored);
        assert.equal(hasBlob(docPath, expectedSha), true);
        assert.equal(getBlob(docPath, expectedSha), raw);
        seen.add(expectedSha);

        const inoBefore = statSync(first.path).ino;
        const second = putBlob(docPath, raw);
        assert.equal(second.sha256, expectedSha);
        assert.equal(second.existed, true, 'Second putBlob for identical content must deduplicate');
        assert.equal(statSync(second.path).ino, inoBefore, 'Write-once blob inode must never be replaced');
        assert.equal(getBlob(docPath, expectedSha), raw);
      },
      { name: 'cas-put-get-idempotent', runs: 50 },
    );

    // Total files in blobs/ equals exact number of unique content hashes (no .tmp leftovers)
    const files = readdirSync(blobsDirFor(docPath));
    assert.equal(files.length, seen.size);
    assert.ok(files.every((f) => /^[0-9a-f]{64}\.md$/.test(f)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CAS detects corrupted blobs and rejects invalid/traversal digest inputs', () => {
  const { dir, docPath } = makeTempDoc('cas-corrupt.md');
  try {
    const put = putBlob(docPath, '# Pure\n\nImmutable content.\n');
    assert.equal(getBlob(docPath, put.sha256), '# Pure\n\nImmutable content.\n');

    // Corrupt blob contents on disk -> detected via SHA-256 verification
    writeFileSync(put.path, '# Tampered\n', 'utf8');
    assert.throws(() => getBlob(docPath, put.sha256), { code: 'cas_corrupt' });

    // Missing valid digest returns null
    const absentSha = sha256('never-stored-anywhere');
    assert.equal(hasBlob(docPath, absentSha), false);
    assert.equal(getBlob(docPath, absentSha), null);

    // Invalid / traversal digests rejected cleanly
    for (const bad of ['../secret', 'deadbeef', '', null, undefined, 'A'.repeat(64)]) {
      assert.throws(() => blobPathFor(docPath, bad), { code: 'cas_digest' });
      assert.equal(hasBlob(docPath, bad), false);
      assert.equal(getBlob(docPath, bad), null);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Slice 3: CAS-Backed History (50 entries, <2KB metadata JSON, legacy compat) ---

test('history stores SHA refs in slim <2KB metadata files backed by shared CAS blobs and deduplicates', () => {
  const { dir, docPath } = makeTempDoc('large-history.md');
  try {
    const bigBody = `# Large Doc\n\n${'A paragraph of business strategy prose. '.repeat(2200)}\n`;
    assert.ok(Buffer.byteLength(bigBody) > 80_000);

    const m1 = archiveVersion(docPath, { raw: bigBody, operation: 'sync' });
    const m2 = archiveVersion(docPath, { raw: bigBody, operation: 'sync' });
    assert.notEqual(m1.id, m2.id);
    assert.equal(m1.sha256, m2.sha256);

    // Blob exists once in blobs/ (deduplicated across both history entries)
    assert.equal(hasBlob(docPath, m1.sha256), true);
    assert.equal(readdirSync(blobsDirFor(docPath)).length, 1);

    // Each history entry JSON stores ONLY SHA ref + metadata (no inline raw) and stays << 2 KB
    const entryPath = join(historyDirFor(docPath), `${m1.id}.json`);
    const entryBytes = statSync(entryPath).size;
    assert.ok(entryBytes < 2048, `Expected slim history JSON < 2 KB, got ${entryBytes} bytes`);
    const entryObj = JSON.parse(readFileSync(entryPath, 'utf8'));
    assert.equal('raw' in entryObj, false, 'CAS history metadata must not inline raw text');
    assert.equal(entryObj.sha256, m1.sha256);

    // listVersions & readVersion return full metadata and exact raw content
    const listed = listVersions(docPath);
    assert.equal(listed.errors.length, 0);
    assert.equal(listed.versions.length, 2);
    assert.equal(listed.versions[0].preview, m2.preview);
    assert.equal(readVersion(docPath, m1.id).raw, bigBody);
    assert.equal(readVersion(docPath, m1.sha256.slice(0, 8)).raw, bigBody);

    // Corrupting the underlying CAS blob is detected by readVersion
    writeFileSync(blobPathFor(docPath, m1.sha256), 'corrupted content', 'utf8');
    assert.throws(() => readVersion(docPath, m1.id), { code: 'history_corrupt' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history seamlessly reads legacy inline JSON, legacy history/*.md, and legacy index.json formats', () => {
  const { dir, docPath } = makeTempDoc('legacy-hist.md');
  try {
    const hdir = historyDirFor(docPath);
    mkdirSync(hdir, { recursive: true });

    // 1. Legacy inline JSON format (with raw embedded, no preview, no CAS blob)
    const legacyInlineRaw = '# Legacy Inline\n\nStored directly inside JSON.\n';
    const legacyInlineSha = sha256(legacyInlineRaw);
    const legacyInlineId = `2026-01-01T00-00-00-000Z-0000-${legacyInlineSha.slice(0, 8)}-aa11bb`;
    writeFileSync(
      join(hdir, `${legacyInlineId}.json`),
      JSON.stringify({
        contract: HISTORY_CONTRACT,
        doc: 'legacy-hist.md',
        sha256: legacyInlineSha,
        bytes: Buffer.byteLength(legacyInlineRaw),
        operation: 'sync',
        archived_at: '2026-01-01T00:00:00.000Z',
        raw: legacyInlineRaw,
      }, null, 2),
      'utf8',
    );

    // 2. Legacy standalone history/<id>.md format (no JSON sidecar, no CAS blob)
    const legacyMdRaw = '# Legacy Markdown\n\nPlain markdown snapshot file.\n';
    const legacyMdSha = sha256(legacyMdRaw);
    const legacyMdId = `2026-01-02T00-00-00-000Z-0000-${legacyMdSha.slice(0, 8)}-cc22dd`;
    writeFileSync(join(hdir, `${legacyMdId}.md`), legacyMdRaw, 'utf8');

    // 3. Legacy history/index.json pointing to another .md file
    const legacyIdxRaw = '# Legacy Indexed\n\nReferenced by legacy index.json.\n';
    const legacyIdxSha = sha256(legacyIdxRaw);
    const legacyIdxId = `2026-01-03T00-00-00-000Z-0000-${legacyIdxSha.slice(0, 8)}-ee33ff`;
    writeFileSync(join(hdir, `${legacyIdxId}.md`), legacyIdxRaw, 'utf8');
    writeFileSync(
      join(hdir, 'index.json'),
      JSON.stringify({
        contract: HISTORY_CONTRACT,
        versions: [
          {
            id: legacyIdxId,
            sha256: legacyIdxSha,
            bytes: Buffer.byteLength(legacyIdxRaw),
            operation: 'legacy_index',
            archived_at: '2026-01-03T00:00:00.000Z',
            file: `${legacyIdxId}.md`,
          },
        ],
      }),
      'utf8',
    );

    // Also archive a new CAS-backed snapshot alongside legacy entries
    const casMeta = archiveVersion(docPath, { raw: '# New CAS\n\nModern entry.\n', operation: 'sync' });

    const listed = listVersions(docPath);
    assert.equal(listed.errors.length, 0, `Unexpected history errors: ${JSON.stringify(listed.errors)}`);
    const ids = listed.versions.map((v) => v.id);
    assert.ok(ids.includes(casMeta.id));
    assert.ok(ids.includes(legacyInlineId));
    assert.ok(ids.includes(legacyMdId));
    assert.ok(ids.includes(legacyIdxId));

    assert.equal(readVersion(docPath, legacyInlineId).raw, legacyInlineRaw);
    assert.equal(readVersion(docPath, legacyInlineSha.slice(0, 8)).raw, legacyInlineRaw);
    assert.equal(readVersion(docPath, legacyMdId).raw, legacyMdRaw);
    assert.equal(readVersion(docPath, legacyMdSha.slice(0, 8)).raw, legacyMdRaw);
    assert.equal(readVersion(docPath, legacyIdxId).raw, legacyIdxRaw);
    assert.equal(readVersion(docPath, casMeta.id).raw, '# New CAS\n\nModern entry.\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Slice 4: 128-Slot CAS Baseline, Legacy Baseline Compat, and CE-5 Fail-Closed ---

test('baseline.json uses shared CAS SHA refs (<2KB at 16 slots of 80KB doc), expands to 128 slots, and reads legacy inline baseline', async () => {
  // 1. Compactness (<2 KB at 16 slots even for an 80 KB document) + shared CAS blobs
  {
    const bigPad = 'Strategy analysis body paragraph with concrete evidence. '.repeat(1450);
    const makeBig = (k) => `# Report v${k}\n\n${bigPad}\n\nFooter v${k}.\n`;
    const { dir, docPath } = makeTempDoc('big-baseline.md', makeBig(0));
    try {
      let snap = await openDocumentSnapshot(docPath);
      let prevSha = snap.sha256;
      for (let i = 1; i <= 15; i += 1) {
        const synced = await syncDocument(docPath, { content: makeBig(i), base_sha256: prevSha });
        assert.equal(synced.ok, true);
        prevSha = synced.sha256;
      }
      const bPath = baselinePathFor(docPath);
      const bBytes = statSync(bPath).size;
      assert.ok(bBytes < 2048, `Expected 16-slot CAS baseline.json < 2 KB, got ${bBytes} bytes`);
      const parsed = JSON.parse(readFileSync(bPath, 'utf8'));
      assert.equal(parsed.snapshots.length, 16);
      assert.ok(parsed.snapshots.every((s) => !('raw' in s)), 'CAS baseline.json must not inline raw text');
      assert.equal(hasBlob(docPath, prevSha), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. 128-slot capacity: baseline #0 survives 120 subsequent syncs and still 3-way merges cleanly
  {
    const baseDoc = '# Spec\n\nBlock A v0.\n\nBlock B untouched.\n';
    const { dir, docPath } = makeTempDoc('ring-128.md', baseDoc);
    try {
      const snap0 = await openDocumentSnapshot(docPath);
      let prevSha = snap0.sha256;
      for (let i = 1; i <= 120; i += 1) {
        const nextDoc = `# Spec\n\nBlock A v${i}.\n\nBlock B untouched.\n`;
        const r = await syncDocument(docPath, { content: nextDoc, base_sha256: prevSha });
        assert.equal(r.ok, true);
        prevSha = r.sha256;
      }
      // Editor based on v0 edits Block B while disk moved Block A through v1..v120
      const editorFromV0 = '# Spec\n\nBlock A v0.\n\nBlock B edited in tab.\n';
      const merged = await syncDocument(docPath, { content: editorFromV0, base_sha256: snap0.sha256 });
      assert.equal(merged.ok, true);
      assert.equal(merged.merged, true);
      assert.equal(merged.conflicts.length, 0);
      assert.equal(merged.content, '# Spec\n\nBlock A v120.\n\nBlock B edited in tab.\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. Seamless legacy inline baseline.json compatibility + auto-migration to CAS
  {
    const baseRaw = '# Legacy\n\nPara A base.\n\nPara B base.\n';
    const diskRaw = '# Legacy\n\nPara A disk.\n\nPara B base.\n';
    const editorRaw = '# Legacy\n\nPara A base.\n\nPara B editor.\n';
    const { dir, docPath } = makeTempDoc('legacy-base.md', diskRaw);
    try {
      const baseSha = sha256(baseRaw);
      const bPath = baselinePathFor(docPath);
      mkdirSync(stateDirFor(docPath), { recursive: true });
      // Write old pre-ADR-0018 inline baseline.json with ZERO blobs/ directory
      writeFileSync(
        bPath,
        JSON.stringify({
          contract: BASELINE_CONTRACT,
          current_sha256: baseSha,
          snapshots: [{ sha256: baseSha, raw: baseRaw, saved_at: '2026-01-01T00:00:00.000Z' }],
        }, null, 2),
        'utf8',
      );
      assert.equal(existsSync(blobsDirFor(docPath)), false);

      const merged = await syncDocument(docPath, { content: editorRaw, base_sha256: baseSha });
      assert.equal(merged.ok, true);
      assert.equal(merged.merged, true);
      assert.equal(merged.conflicts.length, 0);
      assert.equal(merged.content, '# Legacy\n\nPara A disk.\n\nPara B editor.\n');

      // After write, baseline.json has migrated to SHA-only CAS refs
      const migrated = JSON.parse(readFileSync(bPath, 'utf8'));
      assert.ok(migrated.snapshots.every((s) => !('raw' in s)));
      assert.equal(hasBlob(docPath, baseSha), true);
      assert.equal(hasBlob(docPath, merged.sha256), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('CE-5: evicted or unknown base_sha fails closed (409 baseline_missing) without overwriting disk unless force: true', async () => {
  const { dir, docPath } = makeTempDoc('ce5.md', '# CE5\n\nVersion 0.\n');
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-ce5', idleExitGraceMs: 0 });
  try {
    const snap0 = await openDocumentSnapshot(docPath);
    let prevSha = snap0.sha256;
    // Push 130 distinct versions so v0 is strictly evicted from the 128-slot baseline ring
    for (let i = 1; i <= 130; i += 1) {
      const next = `# CE5\n\nVersion ${i}.\n`;
      const r = await syncDocument(docPath, { content: next, base_sha256: prevSha });
      assert.equal(r.ok, true);
      prevSha = r.sha256;
    }
    const diskV130 = '# CE5\n\nVersion 130.\n';
    assert.equal(readFileSync(docPath, 'utf8'), diskV130);

    // 1. Direct kernel syncDocument with evicted v0 base_sha256 -> fail-closed with version summaries
    const staleEdit = '# CE5\n\nStale editor edit from v0.\n';
    const kernelRes = await syncDocument(docPath, { content: staleEdit, base_sha256: snap0.sha256 });
    assert.equal(kernelRes.ok, false);
    assert.equal(kernelRes.status, 'baseline_missing');
    assert.equal(kernelRes.code, 'baseline_missing');
    assert.equal(kernelRes.base_sha, snap0.sha256);
    assert.equal(kernelRes.disk_sha, prevSha);
    assert.equal(kernelRes.disk_content, diskV130);
    assert.equal(typeof kernelRes.disk_summary?.word_count, 'number');
    assert.equal(kernelRes.disk_summary?.chars, diskV130.length);
    assert.ok(kernelRes.disk_summary?.preview?.includes('Version 130'));
    assert.equal(typeof kernelRes.editor_summary?.word_count, 'number');
    assert.equal(kernelRes.editor_summary?.chars, staleEdit.length);
    assert.ok(kernelRes.editor_summary?.preview?.includes('Stale editor edit'));
    assert.equal(readFileSync(docPath, 'utf8'), diskV130, 'Disk must NEVER be silently overwritten');

    // 2. HTTP POST /api/sync -> HTTP 409 baseline_missing & disk untouched
    const httpRes = await fetch(`${srv.baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: srv.baseUrl },
      body: JSON.stringify({
        session_id: srv.sessionId,
        bind_token: srv.bindToken,
        base_sha256: snap0.sha256,
        content: staleEdit,
      }),
    });
    assert.equal(httpRes.status, 409);
    const httpJson = await httpRes.json();
    assert.equal(httpJson.ok, false);
    assert.equal(httpJson.status, 'baseline_missing');
    assert.equal(httpJson.code, 'baseline_missing');
    assert.equal(httpJson.disk_sha, prevSha);
    assert.equal(httpJson.base_sha, snap0.sha256);
    assert.equal(httpJson.disk_content, diskV130);
    assert.equal(readFileSync(docPath, 'utf8'), diskV130);

    // 3. Command router `runCommand` (`route: 'sync'`) -> baseline_missing & disk untouched
    const built = await buildSurface({ docPath });
    const surface = {
      file: built.surface_path,
      base: join(dir, '.planners-note', built.surface.id.split('/')[1]),
      dir,
      projectRoot: dir,
      host: 'dsh',
      data: built.surface,
    };
    const cmdRes = await runCommand(
      surface,
      { route: 'sync', body: { content: staleEdit, base_sha256: snap0.sha256 } },
      { browser: true },
    );
    assert.equal(cmdRes.ok, false);
    assert.equal(cmdRes.status, 'baseline_missing');
    assert.equal(cmdRes.code, 'baseline_missing');
    assert.equal(cmdRes.disk_sha, prevSha);
    assert.equal(readFileSync(docPath, 'utf8'), diskV130);

    // 4. Explicit `force: true` archives v130 to history and overwrites disk cleanly
    const forced = await syncDocument(docPath, {
      content: staleEdit,
      base_sha256: snap0.sha256,
      force: true,
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.content, staleEdit);
    assert.equal(readFileSync(docPath, 'utf8'), staleEdit);
    // Previous disk v130 was archived in history before forced overwrite
    assert.equal(readVersion(docPath, prevSha.slice(0, 8)).raw, diskV130);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regression (Fix #7): syncDocument compare: true keeps disk intact and creates resolvable external diff suggestions when baseline is missing', async () => {
  const diskDoc = [
    '# Quarterly Review',
    '',
    'Shared opening paragraph.',
    '',
    'Disk version of middle paragraph.',
    '',
    'Disk paragraph deleted in editor.',
    '',
    'Shared closing paragraph.',
    '',
  ].join('\n');
  const editorDoc = [
    '# Quarterly Review',
    '',
    'Shared opening paragraph.',
    '',
    'Editor rewritten middle paragraph.',
    '',
    'Shared closing paragraph.',
    '',
    'New paragraph appended only in editor.',
    '',
  ].join('\n');

  const { dir, docPath } = makeTempDoc('compare-choice.md', diskDoc);
  try {
    const missingBaseSha = 'f'.repeat(64);
    const blocked = await syncDocument(docPath, { content: editorDoc, base_sha256: missingBaseSha });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'baseline_missing');
    assert.equal(typeof blocked.disk_summary?.word_count, 'number');
    assert.equal(blocked.disk_summary?.chars, diskDoc.length);
    assert.ok(blocked.disk_summary?.preview?.includes('Shared opening'));
    assert.equal(typeof blocked.editor_summary?.word_count, 'number');
    assert.equal(blocked.editor_summary?.chars, editorDoc.length);

    // Explicit 3rd choice: compare: true keeps disk intact and emits reviewable external diff suggestions
    const compared = await syncDocument(docPath, {
      content: editorDoc,
      base_sha256: missingBaseSha,
      compare: true,
    });
    assert.equal(compared.ok, true);
    assert.equal(compared.compared, true);
    assert.equal(compared.content_changed, false);
    assert.equal(compared.content, diskDoc, 'compare: true must return intact disk content');
    assert.equal(readFileSync(docPath, 'utf8'), diskDoc, 'compare: true must NEVER silently overwrite disk');
    assert.ok(compared.conflicts.length >= 2, `Expected external diff suggestions, got ${JSON.stringify(compared.conflicts)}`);

    for (const sug of compared.conflicts) {
      assert.equal(sug.kind, 'replace');
      assert.equal(sug.source, 'external');
      const resolvedEntry = compared.suggestions.find((s) => s.id === sug.id);
      assert.equal(resolvedEntry?.resolved?.status, 'resolved', `Compare suggestion ${sug.id} must resolve against disk`);
    }

    // Verify all three diff kinds (modify, delete, insert) are represented
    assert.ok(
      compared.conflicts.some((c) => c.anchor.exact.includes('Disk version') && c.replacement.includes('Editor rewritten')),
      'Modified block must produce external replace suggestion',
    );
    assert.ok(
      compared.conflicts.some((c) => c.anchor.exact.includes('Disk paragraph deleted') && c.replacement === ''),
      'Deleted block must produce external pure-deletion suggestion',
    );
    assert.ok(
      compared.conflicts.some((c) => c.replacement.includes('New paragraph appended only in editor.')),
      'Inserted block must produce external suggestion preserving editor draft',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('property (CE-5): syncDocument never silently overwrites disk when base_sha !== disk_sha and missing from baseline store', async () => {
  const pairGen = gen.record({
    diskDoc: gen.mdDoc({ minBlocks: 1, maxBlocks: 4 }),
    editorDoc: gen.mdDoc({ minBlocks: 1, maxBlocks: 4 }),
    unknownSeed: gen.sentence({ minWords: 2, maxWords: 5 }),
  }).filter(({ diskDoc, editorDoc }) => diskDoc !== editorDoc);

  await assertPropertyAsync(
    pairGen,
    async ({ diskDoc, editorDoc, unknownSeed }) => {
      const { dir, docPath } = makeTempDoc('ce5-prop.md', diskDoc);
      try {
        const unknownBaseSha = sha256(`unknown-base:${unknownSeed}`);
        const diskSha = sha256(diskDoc);
        if (unknownBaseSha === diskSha) return;

        const res = await syncDocument(docPath, { content: editorDoc, base_sha256: unknownBaseSha });
        assert.equal(res.ok, false);
        assert.equal(res.status, 'baseline_missing');
        assert.equal(res.code, 'baseline_missing');
        assert.equal(res.disk_sha, diskSha);
        assert.equal(res.base_sha, unknownBaseSha);
        assert.equal(res.disk_content, diskDoc);
        assert.equal(readFileSync(docPath, 'utf8'), diskDoc);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { name: 'CE-5-fail-closed-missing-baseline', runs: 20 },
  );
});

// --- Slice 5: Safe 3-Way Merge (CE-4 Delete-vs-Modify, Prefix/Suffix Strip, Full P17 Laws) ---

test('CE-4: delete-vs-modify conflicts preserve block boundaries & blank-line separators across all positions', () => {
  const cases = [
    {
      name: 'start block deleted by editor, modified on disk (exact CE-4)',
      base: ['Block A original.', 'Block B untouched.'],
      disk: ['Block A modified externally.', 'Block B untouched.'],
      editor: ['Block B untouched.'],
      expectedAfterAccept: ['Block B untouched.'],
      unrelatedRaw: 'Block B untouched.',
    },
    {
      name: 'middle block deleted by editor, modified on disk',
      base: ['Block X untouched.', 'Block A original.', 'Block B untouched.'],
      disk: ['Block X untouched.', 'Block A modified externally.', 'Block B untouched.'],
      editor: ['Block X untouched.', 'Block B untouched.'],
      expectedAfterAccept: ['Block X untouched.', 'Block B untouched.'],
      unrelatedRaw: 'Block B untouched.',
    },
    {
      name: 'last block deleted by editor, modified on disk (even with 1-char neighbor)',
      base: ['X', 'Block A original.'],
      disk: ['X', 'Block A modified externally.'],
      editor: ['X'],
      expectedAfterAccept: ['X'],
      unrelatedRaw: 'X',
    },
    {
      name: 'single-block document deleted by editor, modified on disk',
      base: ['Solo block original.'],
      disk: ['Solo block modified externally.'],
      editor: [],
      expectedAfterAccept: [],
      unrelatedRaw: null,
    },
    {
      name: 'symmetric: block deleted on disk, modified by editor',
      base: ['Block A original.', 'Block B untouched.'],
      disk: ['Block B untouched.'],
      editor: ['Block A modified in editor.', 'Block B untouched.'],
      expectedAfterAccept: ['Block B untouched.'],
      unrelatedRaw: 'Block B untouched.',
    },
  ];

  for (const tc of cases) {
    const baseRaw = tc.base.length ? `${tc.base.join('\n\n')}\n` : '';
    const diskRaw = tc.disk.length ? `${tc.disk.join('\n\n')}\n` : '';
    const editorRaw = tc.editor.length ? `${tc.editor.join('\n\n')}\n` : '';

    const res = mergeDocuments({ baseRaw, diskRaw, editorRaw });
    assert.equal(res.merged, true, tc.name);
    assert.equal(res.conflicts.length, 1, `${tc.name}: expected 1 conflict`);

    const conflict = res.conflicts[0];
    assert.equal(conflict.source, 'external', tc.name);
    assert.equal(conflict.kind, 'replace', tc.name);

    // Must never anchor on an unrelated untouched neighbor block
    if (tc.unrelatedRaw) {
      assert.notEqual(
        conflict.anchor.blockHash,
        sha256(tc.unrelatedRaw),
        `${tc.name}: conflict must not hijack unrelated block`,
      );
    }

    // Conflict anchor must resolve cleanly in merged output
    const resolved = resolveAnchor(res.content, conflict.anchor);
    assert.equal(resolved.status, 'resolved', `${tc.name}: conflict anchor must resolve`);
    assert.equal(res.content.slice(resolved.from, resolved.to), conflict.anchor.exact, tc.name);

    // Applying the conflict must preserve exact block boundaries with zero concatenation
    const afterAccept = res.content.slice(0, resolved.from) + conflict.replacement + res.content.slice(resolved.to);
    const parsedAfter = parseDocument(afterAccept);
    assert.deepEqual(
      parsedAfter.blocks.map((b) => b.raw),
      tc.expectedAfterAccept,
      `${tc.name}: accepting conflict corrupted block boundaries -> ${JSON.stringify(afterAccept)}`,
    );
  }
});

test('property (P17 / CE-4): 3-way merge with edits & deletes satisfies symmetry, disjoint preservation, and conflict boundary self-consistency', () => {
  // ops: 0 = keep, 1 = modify, 2 = delete
  const scenarioGen = gen.int(1, 6).flatMap((count) => gen.record({
    sentences: gen.array(gen.sentence({ minWords: 2, maxWords: 4 }), { minLength: count, maxLength: count }),
    diskOps: gen.array(gen.int(0, 2), { minLength: count, maxLength: count }),
    editorOps: gen.array(gen.int(0, 2), { minLength: count, maxLength: count }),
  }));

  assertProperty(
    scenarioGen,
    ({ sentences, diskOps, editorOps }) => {
      const baseBlocks = sentences.map((s, i) => `BASE_${i} ${s}`);
      const diskBlocks = [];
      const editorBlocks = [];
      const untouchedSet = new Set();
      let expectedConflicts = 0;

      for (let i = 0; i < baseBlocks.length; i += 1) {
        const dOp = diskOps[i];
        const eOp = editorOps[i];
        if (dOp === 0) diskBlocks.push(baseBlocks[i]);
        else if (dOp === 1) diskBlocks.push(`DISK_${i} ${sentences[i]}`);

        if (eOp === 0) editorBlocks.push(baseBlocks[i]);
        else if (eOp === 1) editorBlocks.push(`EDIT_${i} ${sentences[i]}`);

        if (dOp === 0 && eOp === 0) untouchedSet.add(baseBlocks[i]);
        if (dOp !== 0 && eOp !== 0 && !(dOp === 2 && eOp === 2)) {
          expectedConflicts += 1;
        }
      }

      const baseRaw = `${baseBlocks.join('\n\n')}\n`;
      const diskRaw = diskBlocks.length ? `${diskBlocks.join('\n\n')}\n` : '';
      const editorRaw = editorBlocks.length ? `${editorBlocks.join('\n\n')}\n` : '';

      const res = mergeDocuments({ baseRaw, diskRaw, editorRaw });
      const swapped = mergeDocuments({ baseRaw, diskRaw: editorRaw, editorRaw: diskRaw });

      // 1. Exact conflict count & symmetry under swapping disk/editor
      assert.equal(res.conflicts.length, expectedConflicts);
      assert.equal(swapped.conflicts.length, expectedConflicts);

      // 2. Every untouched block survives as its own distinct top-level block in merged output
      const mergedBlockRaws = parseDocument(res.content).blocks.map((b) => b.raw);
      for (const untouched of untouchedSet) {
        assert.ok(mergedBlockRaws.includes(untouched), `Untouched block lost or concatenated: ${untouched}`);
      }

      // 3. Conflict self-consistency: every conflict resolves to a distinct non-overlapping range
      //    and does NOT hijack any untouched block; applying all conflicts keeps all untouched blocks intact!
      const untouchedHashes = new Set([...untouchedSet].map((raw) => sha256(raw)));
      const resolvedSpans = res.conflicts.map((conflict) => {
        assert.equal(
          untouchedHashes.has(conflict.anchor.blockHash),
          false,
          `Conflict hijacked untouched blockHash ${conflict.anchor.blockHash}`,
        );
        const r = resolveAnchor(res.content, conflict.anchor);
        assert.equal(r.status, 'resolved', `Unresolvable conflict anchor: ${JSON.stringify(conflict.anchor)}`);
        assert.equal(res.content.slice(r.from, r.to), conflict.anchor.exact);
        return { from: r.from, to: r.to, replacement: conflict.replacement };
      });

      // Verify non-overlapping spans and apply back-to-front
      resolvedSpans.sort((a, b) => a.from - b.from || a.to - b.to);
      for (let i = 1; i < resolvedSpans.length; i += 1) {
        assert.ok(resolvedSpans[i].from >= resolvedSpans[i - 1].to, 'Conflict spans must not overlap');
      }
      let afterAll = res.content;
      for (let i = resolvedSpans.length - 1; i >= 0; i -= 1) {
        const sp = resolvedSpans[i];
        afterAll = afterAll.slice(0, sp.from) + sp.replacement + afterAll.slice(sp.to);
      }
      const afterBlockRaws = parseDocument(afterAll).blocks.map((b) => b.raw);
      for (const untouched of untouchedSet) {
        assert.ok(
          afterBlockRaws.includes(untouched),
          `Untouched block corrupted after applying conflicts: ${untouched}\nOutput:\n${afterAll}`,
        );
      }
    },
    { name: 'P17-CE4-full-merge-algebra-and-delete-boundaries', runs: 60 },
  );
});

test('mergeDocuments strips unchanged common prefix/suffix blocks for fast 1000-block merges', () => {
  const count = 1000;
  const baseBlocks = Array.from({ length: count }, (_, i) => `Paragraph #${i}: deterministic body content for block ${i}.`);
  const diskBlocks = baseBlocks.slice();
  const editorBlocks = baseBlocks.slice();
  diskBlocks[250] = 'Paragraph #250: modified externally on disk.';
  editorBlocks[750] = 'Paragraph #750: modified inside the editor.';

  const baseRaw = `${baseBlocks.join('\n\n')}\n`;
  const diskRaw = `${diskBlocks.join('\n\n')}\n`;
  const editorRaw = `${editorBlocks.join('\n\n')}\n`;

  const t0 = performance.now();
  const res = mergeDocuments({ baseRaw, diskRaw, editorRaw });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.merged, true);
  assert.equal(res.conflicts.length, 0);
  const expected = baseBlocks.slice();
  expected[250] = diskBlocks[250];
  expected[750] = editorBlocks[750];
  assert.equal(res.content, `${expected.join('\n\n')}\n`);
  // Prefix/suffix stripping avoids 1000x1000 DP matrix allocation
  assert.ok(elapsedMs < 80, `Expected 1000-block merge < 80ms with prefix/suffix stripping, took ${elapsedMs.toFixed(2)}ms`);
});
