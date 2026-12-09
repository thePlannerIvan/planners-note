import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runBrowserCommand, resolveBackendManifest, shutdownWorkers } from '../../planners-review-core/scripts/lib/review-command.mjs';
import { acquireLease } from '../scripts/lib/lease.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import { buildSurface, runCommand } from '../scripts/planners-note.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'scripts', 'planners-note.mjs');

function makeTempDoc(name = 'storyline.md', content = '') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-inv-'));
  const docPath = join(dir, name);
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

test('planners-review-core discovers planners-note/1 and executes runBrowserCommand on surface', async () => {
  const manifest = resolveBackendManifest('planners-note/1');
  assert.ok(manifest, 'planners-note/1 should be discovered by planners-review-core');
  assert.equal(manifest.backend_id, 'planners-note/1');

  const { dir, docPath } = makeTempDoc('article.md', '# Article\n\nFirst paragraph.\n');
  try {
    const built = await buildSurface({ docPath });
    const surface = {
      file: built.surface_path,
      base: join(dir, '.planners-note', built.surface.id.split('/')[1]),
      dir,
      projectRoot: dir,
      host: 'dsh',
      data: built.surface,
    };

    const opened = await runBrowserCommand(surface, { route: 'open' });
    assert.equal(opened.ok, true);
    assert.equal(opened.content, '# Article\n\nFirst paragraph.\n');
    // Protocol-agnostic: no deck/chapters/pages/sources fields
    assert.equal('chapters' in opened, false);
    assert.equal('pages' in opened, false);
    assert.equal('sources' in opened, false);
    assert.equal('journal' in opened, false);

    // Model-only routes blocked through browser command seam
    const blockedClaim = await runBrowserCommand(surface, { route: 'claim', body: { task_id: 't_1' } });
    assert.equal(blockedClaim.ok, false);
    assert.equal(blockedClaim.code, 'command_operation');
    const blockedSuggest = await runBrowserCommand(surface, { route: 'suggest', body: {} });
    assert.equal(blockedSuggest.ok, false);
    assert.equal(blockedSuggest.code, 'command_operation');

    // Verify persistent worker reuse across multiple calls (sync + note_add)
    const synced = await runBrowserCommand(surface, {
      route: 'sync',
      body: { content: '# Article\n\nEdited via lazy worker.\n', base_sha256: opened.sha256 },
    });
    assert.equal(synced.ok, true);
    assert.equal(readFileSync(docPath, 'utf8'), '# Article\n\nEdited via lazy worker.\n');
  } finally {
    await shutdownWorkers();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3-way merge over /api/sync absorbs non-conflicting external edit and surfaces conflict suggestion', async () => {
  const base = [
    '---',
    'title: "Proposal Demo"',
    '---',
    '',
    '# ',
    '',
    'Paragraph A base.',
    '',
    'Paragraph B base.',
    '',
    'Paragraph C base.',
    '',
  ].join('\n');

  const { dir, docPath } = makeTempDoc('storyline.md', base);
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-merge', idleExitGraceMs: 0 });
  try {
    const docSnap = await (await fetch(`${srv.baseUrl}/api/doc`)).json();

    // External tool modifies Paragraph A and Paragraph B on disk
    const externalDisk = [
      '---',
      'title: "Proposal Demo"',
      '---',
      '',
      '# ',
      '',
      'Paragraph A external.',
      '',
      'Paragraph B external.',
      '',
      'Paragraph C base.',
      '',
    ].join('\n');
    writeFileSync(docPath, externalDisk, 'utf8');

    // Editor modifies Paragraph B and Paragraph C and syncs with base_sha256
    const editorContent = [
      '---',
      'title: "Proposal Demo"',
      '---',
      '',
      '# ',
      '',
      'Paragraph A base.',
      '',
      'Paragraph B editor with ``a `backtick` inside`` and ~~strike~~.',
      '',
      'Paragraph C editor.',
      '',
    ].join('\n');

    const syncRes = await fetch(`${srv.baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: srv.baseUrl },
      body: JSON.stringify({
        session_id: srv.sessionId,
        bind_token: srv.bindToken,
        base_sha256: docSnap.sha256,
        content: editorContent,
      }),
    });
    assert.equal(syncRes.status, 200);
    const synced = await syncRes.json();
    assert.equal(synced.merged, true);
    assert.ok(synced.content.includes('Paragraph A external.'));
    assert.ok(synced.content.includes('Paragraph B editor with ``a `backtick` inside`` and ~~strike~~.'));
    assert.ok(synced.content.includes('Paragraph C editor.'));
    // Empty heading `# ` preserved verbatim without escaping
    assert.ok(synced.content.includes('\n# \n'));
    assert.equal(synced.content.includes('\\# '), false);
    // Zero disk anchors
    const diskAfter = readFileSync(docPath, 'utf8');
    assert.equal(diskAfter.includes('<!-- b:'), false);
    assert.ok(diskAfter.includes('``a `backtick` inside`` and ~~strike~~'));

    assert.equal(synced.conflicts.length, 1);
    assert.equal(synced.conflicts[0].source, 'external');
    assert.equal(synced.conflicts[0].replacement, 'Paragraph B external.');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('suggest --file works and open CLI auto-exits after last SSE client disconnects', async () => {
  const { dir, docPath } = makeTempDoc('open-cli.md', '# Open CLI\n\nBody text.\n');
  const sugFile = join(dir, 'sugs.json');
  writeFileSync(
    sugFile,
    JSON.stringify({
      suggestion: {
        kind: 'replace',
        source: 'cmdk',
        anchor: { exact: 'Body text.' },
        replacement: 'Refined body text.',
        reason: 'Tighter phrasing',
      },
    }),
    'utf8',
  );

  try {
    const sRes = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [CLI, 'suggest', docPath, '--file', sugFile], { cwd: ROOT });
      let out = '';
      p.stdout.on('data', (c) => { out += c; });
      p.on('error', reject);
      p.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(sRes.code, 0);
    assert.equal(JSON.parse(sRes.out).added.length, 1);

    // Start `open` CLI with short grace timer
    const openChild = spawn(process.execPath, [CLI, 'open', docPath, '--port', '0', '--grace', '80'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      openChild.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
      });
      openChild.on('error', reject);
    });
    assert.equal(info.ok, true);

    const controller = new AbortController();
    const sseRes = await fetch(`${info.base_url}/api/events`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();

    const exitCode = await new Promise((resolve) => openChild.on('close', resolve));
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommand rejects superseded session across all mutating routes', async () => {
  const { dir, docPath } = makeTempDoc('cmd-sup.md', '# Cmd\n\nLine one.\n');
  try {
    const built = await buildSurface({ docPath });
    const surface = {
      file: built.surface_path,
      base: join(dir, '.planners-note', built.surface.id.split('/')[1]),
      dir,
      projectRoot: dir,
      host: 'dsh',
      data: built.surface,
    };
    const sA = await acquireLease(docPath, { sessionId: 'sess-A', runtime: 'local' });
    const authA = { session_id: 'sess-A', bind_token: sA.lease.bind_token };
    await acquireLease(docPath, { sessionId: 'sess-B', runtime: 'local' });

    for (const [route, body] of [
      ['sync', { ...authA, content: '# x\n' }],
      ['note_add', { ...authA, text: 'hi', scope: 'doc' }],
      ['note_update', { ...authA, id: 'n_1', text: 'hi2' }],
      ['note_delete', { ...authA, id: 'n_1' }],
      ['note_reopen', { ...authA, id: 'n_1' }],
      ['note_submit', { ...authA }],
      ['flags_verify', { ...authA, ids: [] }],
      ['suggest_decide', { ...authA, id: 's_1', decision: 'reject' }],
      ['suggest_accept_all', { ...authA }],
      ['restore', { ...authA, id: 'bad' }],
      ['asset_upload', { ...authA, filename: 'x.png', bytes_base64: '' }],
      ['heartbeat', { ...authA, role: 'client' }],
    ]) {
      const r = await runCommand(surface, { route, body }, { browser: true });
      assert.equal(r.ok, false, `Expected failure on ${route}`);
      assert.equal(r.code, 'session_superseded', `Expected session_superseded on ${route}, got ${r.code}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
