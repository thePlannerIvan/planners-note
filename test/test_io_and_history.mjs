import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertWrittenArtifact,
  atomicWrite,
  docBucketFor,
  hasBlob,
  sha256,
  stateDirFor,
  withDocLock,
} from '../scripts/lib/doc-io.mjs';
import {
  archiveVersion,
  HISTORY_CONTRACT,
  historyDirFor,
  listVersions,
  readVersion,
} from '../scripts/lib/history.mjs';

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

test('regression (Fix #3): readVersion supports 6-char, 7-char, 8-char, and full 64-char hash prefixes (case-insensitive)', () => {
  const { dir, docPath } = makeTempDoc('prefix.md');
  try {
    const raw1 = '# Alpha Snapshot\n\nBody one.\n';
    const raw2 = '# Beta Snapshot\n\nBody two.\n';
    const m1 = archiveVersion(docPath, { raw: raw1, operation: 'sync' });
    const m2 = archiveVersion(docPath, { raw: raw2, operation: 'sync' });

    for (const [meta, expectedRaw] of [[m1, raw1], [m2, raw2]]) {
      for (const len of [6, 7, 8, 12, 64]) {
        const needle = meta.sha256.slice(0, len);
        assert.equal(readVersion(docPath, needle).raw, expectedRaw, `Lookup failed for ${len}-char prefix ${needle}`);
        assert.equal(readVersion(docPath, needle.toUpperCase()).raw, expectedRaw, `Uppercase lookup failed for ${len}-char prefix`);
      }
    }

    // 5-char prefix remains invalid
    assert.throws(() => readVersion(docPath, m1.sha256.slice(0, 5)), { code: 'history_id' });
    // Non-existent 6-char prefix throws history_missing
    assert.throws(() => readVersion(docPath, 'deadbe'), { code: 'history_missing' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regression (Fix #5b): listVersions is lock-free, returns defensive clones from stat cache, and invalidates on write or external mutation', async () => {
  const { dir, docPath } = makeTempDoc('hist-cache.md');
  try {
    const m1 = archiveVersion(docPath, { raw: '# V1\n\nFirst.\n', operation: 'sync' });
    const first = listVersions(docPath);
    assert.equal(first.versions.length, 1);
    assert.equal(first.versions[0].id, m1.id);

    // Repeat read hits stat-validated memory cache without re-parsing history JSON files
    let parseCalls = 0;
    const origParse = JSON.parse;
    JSON.parse = (...args) => {
      parseCalls += 1;
      return origParse(...args);
    };
    try {
      const warm = listVersions(docPath);
      assert.equal(warm.versions.length, 1);
      assert.equal(warm.versions[0].id, m1.id);
    } finally {
      JSON.parse = origParse;
    }
    assert.equal(parseCalls, 0, 'Warm listVersions() must hit stat-validated cache without re-parsing JSON files');

    // Mutating returned object must NOT poison subsequent cached reads
    first.versions[0].preview = 'MUTATED';
    first.versions.push({ id: 'fake' });
    const second = listVersions(docPath);
    assert.equal(second.versions.length, 1);
    assert.notEqual(second.versions[0].preview, 'MUTATED');

    // Lock-free: listVersions works immediately while write.lock is held
    await withDocLock(docPath, () => {
      const duringLock = listVersions(docPath);
      assert.equal(duringLock.versions.length, 1);
    });

    // archiveVersion immediately invalidates cache
    const m2 = archiveVersion(docPath, { raw: '# V2\n\nSecond.\n', operation: 'sync' });
    const third = listVersions(docPath);
    assert.equal(third.versions.length, 2);
    assert.equal(third.versions[0].id, m2.id);

    // External deletion of a history metadata file invalidates cache immediately
    rmSync(join(historyDirFor(docPath), `${m1.id}.json`));
    const fourth = listVersions(docPath);
    assert.equal(fourth.versions.length, 1);
    assert.equal(fourth.versions[0].id, m2.id);

    // External corrupt modification of a history metadata file invalidates cache immediately
    writeFileSync(join(historyDirFor(docPath), `${m2.id}.json`), '{broken-json', 'utf8');
    const fifth = listVersions(docPath);
    assert.equal(fifth.versions.length, 0);
    assert.equal(fifth.errors.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regression (Fix #6): archiveVersion auto-migrates legacy inline JSON, standalone .md, and index.json snapshots into CAS blobs + slim metadata', () => {
  const { dir, docPath } = makeTempDoc('legacy-migrate.md');
  try {
    const hdir = historyDirFor(docPath);
    mkdirSync(hdir, { recursive: true });

    // 1. Legacy inline <id>.json (large raw payload embedded inline, no CAS blob)
    const inlineRaw = `# Legacy Inline\n\n${'Inline legacy text. '.repeat(200)}\n`;
    const inlineSha = sha256(inlineRaw);
    const inlineId = `2026-01-01T00-00-00-000Z-0000-${inlineSha.slice(0, 8)}-aa11bb`;
    writeFileSync(
      join(hdir, `${inlineId}.json`),
      JSON.stringify({
        contract: HISTORY_CONTRACT,
        doc: 'legacy-migrate.md',
        sha256: inlineSha,
        bytes: Buffer.byteLength(inlineRaw),
        operation: 'legacy_sync',
        archived_at: '2026-01-01T00:00:00.000Z',
        raw: inlineRaw,
      }),
      'utf8',
    );

    // 2. Legacy standalone <id>.md (no JSON, no CAS blob)
    const mdRaw = '# Legacy Standalone\n\nPlain markdown history file.\n';
    const mdSha = sha256(mdRaw);
    const mdId = `2026-01-02T00-00-00-000Z-0000-${mdSha.slice(0, 8)}-cc22dd`;
    writeFileSync(join(hdir, `${mdId}.md`), mdRaw, 'utf8');

    // 3. Legacy history/index.json pointing to standard & non-standard legacy IDs
    const idxRaw = '# Legacy Indexed\n\nReferenced by index.json.\n';
    const idxSha = sha256(idxRaw);
    const idxId = `2026-01-03T00-00-00-000Z-0000-${idxSha.slice(0, 8)}-ee33ff`;
    writeFileSync(join(hdir, `${idxId}.md`), idxRaw, 'utf8');

    const customRaw = '# Legacy Custom ID\n\nCustom ID snapshot.\n';
    const customSha = sha256(customRaw);
    const customId = 'legacy-snap-001';
    writeFileSync(join(hdir, `${customId}.md`), customRaw, 'utf8');

    writeFileSync(
      join(hdir, 'index.json'),
      JSON.stringify({
        contract: HISTORY_CONTRACT,
        versions: [
          {
            id: idxId,
            sha256: idxSha,
            bytes: Buffer.byteLength(idxRaw),
            operation: 'legacy_index',
            archived_at: '2026-01-03T00:00:00.000Z',
            file: `${idxId}.md`,
          },
          {
            id: customId,
            sha256: customSha,
            bytes: Buffer.byteLength(customRaw),
            operation: 'legacy_custom',
            archived_at: '2026-01-04T00:00:00.000Z',
            file: `${customId}.md`,
          },
        ],
      }),
      'utf8',
    );

    // Before next write: no CAS blobs exist yet
    assert.equal(hasBlob(docPath, inlineSha), false);
    assert.equal(hasBlob(docPath, mdSha), false);
    assert.equal(hasBlob(docPath, idxSha), false);
    assert.equal(hasBlob(docPath, customSha), false);

    // Trigger next archiveVersion -> auto-migrates all legacy snapshots into CAS + slim JSON!
    const nextMeta = archiveVersion(docPath, { raw: '# Fresh CAS\n\nNew write.\n', operation: 'sync' });

    // All legacy blobs now live in CAS
    assert.equal(hasBlob(docPath, inlineSha), true, 'inline JSON raw must be migrated to CAS blob');
    assert.equal(hasBlob(docPath, mdSha), true, 'standalone .md must be migrated to CAS blob');
    assert.equal(hasBlob(docPath, idxSha), true, 'index.json entry must be migrated to CAS blob');
    assert.equal(hasBlob(docPath, customSha), true, 'custom index.json entry must be migrated to CAS blob');
    assert.equal(hasBlob(docPath, nextMeta.sha256), true);

    // Redundant legacy inline payload & legacy .md / index.json files are cleaned up
    const migratedInline = JSON.parse(readFileSync(join(hdir, `${inlineId}.json`), 'utf8'));
    assert.equal('raw' in migratedInline, false, 'Migrated inline JSON must strip raw field');
    assert.equal(migratedInline.sha256, inlineSha);
    assert.equal(migratedInline.archived_at, '2026-01-01T00:00:00.000Z');
    assert.equal(migratedInline.operation, 'legacy_sync');

    const remainingFiles = readdirSync(hdir);
    assert.equal(remainingFiles.includes('index.json'), false, 'Fully migrated legacy index.json should be cleaned up');
    assert.equal(remainingFiles.some((f) => f.endsWith('.md')), false, 'Migrated legacy .md files should be cleaned up');

    // All 5 versions remain readable via listVersions & readVersion (by id and 6-char hash prefix)
    const listed = listVersions(docPath);
    assert.equal(listed.errors.length, 0, `Unexpected errors: ${JSON.stringify(listed.errors)}`);
    assert.equal(listed.versions.length, 5);
    assert.equal(readVersion(docPath, inlineId).raw, inlineRaw);
    assert.equal(readVersion(docPath, inlineSha.slice(0, 6)).raw, inlineRaw);
    assert.equal(readVersion(docPath, mdId).raw, mdRaw);
    assert.equal(readVersion(docPath, mdSha.slice(0, 6)).raw, mdRaw);
    assert.equal(readVersion(docPath, idxId).raw, idxRaw);
    assert.equal(readVersion(docPath, customId).raw, customRaw);
    assert.equal(readVersion(docPath, customSha.slice(0, 6)).raw, customRaw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regression (Fix #10d): atomicWrite cleans up temporary file when rename fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-atomic-err-'));
  try {
    const targetDir = join(dir, 'target-is-dir');
    mkdirSync(targetDir, { recursive: true });
    // Renaming a regular temp file over an existing directory fails (EISDIR / ENOTEMPTY)
    assert.throws(() => atomicWrite(targetDir, 'should-not-leak-tmp'));
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], `atomicWrite leaked temp files on error: ${JSON.stringify(leftovers)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('artifact write guard: assertWrittenArtifact & atomicWrite reject 0/1-byte or unparseable HTML/JSON without clobbering good files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-artifact-guard-'));
  try {
    const htmlFile = join(dir, 'index.html');
    const jsonFile = join(dir, 'surface.json');
    const goodHtml = '<!doctype html><html><head><meta charset="utf-8"></head><body><main>OK</main></body></html>\n';
    const goodJson = '{"ok":true,"version":2}\n';

    atomicWrite(htmlFile, goodHtml, 0o644, { format: 'html' });
    atomicWrite(jsonFile, goodJson, 0o600, { format: 'json' });
    assert.equal(assertWrittenArtifact(htmlFile, { format: 'html' }).bytes, Buffer.byteLength(goodHtml));
    assert.equal(assertWrittenArtifact(jsonFile, { format: 'json' }).bytes, Buffer.byteLength(goodJson));

    for (const badHtml of ['', '\n', '<html><body>truncated']) {
      assert.throws(
        () => atomicWrite(htmlFile, badHtml, 0o644, { format: 'html' }),
        /empty|unparseable|closing/i,
      );
      assert.equal(readFileSync(htmlFile, 'utf8'), goodHtml, 'failed HTML atomicWrite must preserve existing file');
    }

    for (const badJson of ['', '\n', '{broken']) {
      assert.throws(
        () => atomicWrite(jsonFile, badJson, 0o600, { format: 'json' }),
        /empty|unparseable|JSON/i,
      );
      assert.equal(readFileSync(jsonFile, 'utf8'), goodJson, 'failed JSON atomicWrite must preserve existing file');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
