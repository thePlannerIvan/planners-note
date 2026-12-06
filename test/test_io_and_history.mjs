import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { atomicWrite, docBucketFor, sha256, stateDirFor, withDocLock } from '../scripts/lib/doc-io.mjs';
import { archiveVersion, historyDirFor, listVersions, readVersion } from '../scripts/lib/history.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeTempDoc(name = 'notes.md', content = '# Hello\n\nWorld\n') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-io-'));
  const docPath = join(dir, name);
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

test('docBucketFor and stateDirFor isolate buckets under .planners-note/<bucket>/', () => {
  const { dir, docPath } = makeTempDoc('alpha.md');
  try {
    const bucket = docBucketFor(docPath);
    assert.match(bucket, /^alpha-[0-9a-f]{6}$/);
    const sdir = stateDirFor(docPath);
    assert.equal(sdir, join(realpathSync(dir), '.planners-note', bucket));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withDocLock prevents concurrent cross-process races without 0-byte TOCTOU', async () => {
  const { dir, docPath } = makeTempDoc('race.md', '0');
  const countFile = join(dir, 'counter.txt');
  writeFileSync(countFile, '0', 'utf8');
  const workerScript = join(dir, 'worker.mjs');
  const ioModuleUrl = new URL('../scripts/lib/doc-io.mjs', import.meta.url).href;

  writeFileSync(
    workerScript,
    `import { readFileSync, writeFileSync } from 'node:fs';
import { withDocLock, atomicWrite } from ${JSON.stringify(ioModuleUrl)};
const [docPath, countFile, iterations] = process.argv.slice(2);
for (let i = 0; i < Number(iterations); i += 1) {
  await withDocLock(docPath, () => {
    const n = Number(readFileSync(countFile, 'utf8').trim());
    atomicWrite(countFile, String(n + 1));
  });
}
`,
    'utf8',
  );

  try {
    const procs = 6;
    const iters = 15;
    await Promise.all(
      Array.from({ length: procs }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [workerScript, docPath, countFile, String(iters)], {
          cwd: ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (c) => { stderr += c; });
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker exited ${code}: ${stderr}`));
        });
      })),
    );
    assert.equal(Number(readFileSync(countFile, 'utf8').trim()), procs * iters);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withDocLock recovers stale lock left by dead PID', async () => {
  const { dir, docPath } = makeTempDoc('stale.md');
  try {
    const lockDir = join(stateDirFor(docPath), 'write.lock');
    mkdirSync(lockDir, { recursive: true });
    // Definitely dead PID (999999 on macOS/Linux) with old timestamp
    writeFileSync(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 999999, acquired_at: Date.now() - 60_000, nonce: 'dead' }),
      'utf8',
    );
    const result = await withDocLock(docPath, () => 'acquired', { timeoutMs: 2000, staleMs: 1000 });
    assert.equal(result, 'acquired');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history caps snapshots at 50 and supports O(1) lookup by id or hash prefix', () => {
  const { dir, docPath } = makeTempDoc('hist.md');
  try {
    const hashes = [];
    for (let i = 0; i < 60; i += 1) {
      const raw = `# Version ${i}\n\nBody ${i}\n`;
      const meta = archiveVersion(docPath, { raw, operation: 'sync' });
      hashes.push({ id: meta.id, prefix: meta.sha256.slice(0, 8), raw });
    }
    const files = readdirSync(historyDirFor(docPath)).filter((n) => n.endsWith('.json'));
    assert.equal(files.length, 50);

    const { versions, errors } = listVersions(docPath);
    assert.equal(errors.length, 0);
    assert.equal(versions.length, 50);

    const latest = hashes[hashes.length - 1];
    const byId = readVersion(docPath, latest.id);
    assert.equal(byId.raw, latest.raw);
    const byPrefix = readVersion(docPath, latest.prefix);
    assert.equal(byPrefix.raw, latest.raw);

    // Oldest 10 should have been pruned
    assert.throws(() => readVersion(docPath, hashes[0].id), { code: 'history_missing' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
