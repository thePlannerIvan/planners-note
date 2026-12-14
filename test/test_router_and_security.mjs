import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { spawn } from 'node:child_process';
import { pushSuggestions } from '../scripts/lib/suggestions-store.mjs';
import {
  addNote,
  completeTask,
  listNotes,
  listTasks,
  submitNotes,
  takeNextTask,
  queuePathFor,
  QUEUE_CONTRACT,
} from '../scripts/lib/collab-queue.mjs';
import * as collabQueueModule from '../scripts/lib/collab-queue.mjs';
import * as leaseModule from '../scripts/lib/lease.mjs';
import { acquireLease } from '../scripts/lib/lease.mjs';
import { saveUploadedAsset } from '../scripts/lib/assets.mjs';
import * as docIoModule from '../scripts/lib/doc-io.mjs';
import { withDocLock, writeJsonAtomic } from '../scripts/lib/doc-io.mjs';
import { dispatchRoute } from '../scripts/lib/router.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import { waitForTask } from '../scripts/lib/wait.mjs';
import { buildSurface, MODEL_ONLY_ROUTES, runCommand } from '../scripts/planners-note.mjs';
import { ALPHABETS, assertProperty, assertPropertyAsync, gen } from './lib/prop.mjs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const CLI_PATH = join(ROOT_DIR, 'scripts', 'planners-note.mjs');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeWorkspace(content = '# Security Test\n\nBody paragraph.\n') {
  const root = mkdtempSync(join(tmpdir(), 'planners-note-sec-'));
  const docDir = join(root, 'doc-space');
  const siblingPrefixDir = join(root, 'doc-space-evil');
  const outsideDir = join(root, 'outside-secret');
  mkdirSync(docDir, { recursive: true });
  mkdirSync(siblingPrefixDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const docPath = join(docDir, 'doc.md');
  writeFileSync(docPath, content, 'utf8');
  const secretPng = join(outsideDir, 'private.png');
  writeFileSync(secretPng, VALID_PNG);
  const prefixCollisionPng = join(siblingPrefixDir, 'trap.png');
  writeFileSync(prefixCollisionPng, VALID_PNG);
  const secretText = join(outsideDir, 'secret.txt');
  writeFileSync(secretText, 'TOP SECRET HOST FILE', 'utf8');
  return { root, docDir, outsideDir, docPath, secretPng, prefixCollisionPng, secretText };
}

async function postJson(baseUrl, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test('CE-11: saveUploadedAsset, HTTP /api/assets/upload, and command asset_upload strictly confine source_path inside <doc-dir>', async () => {
  const { root, docDir, outsideDir, docPath, secretPng, prefixCollisionPng } = makeWorkspace();
  mkdirSync(join(docDir, 'img'), { recursive: true });
  const insidePng = join(docDir, 'img', 'local.png');
  writeFileSync(insidePng, VALID_PNG);

  // Symlink inside <doc-dir> pointing to an image OUTSIDE <doc-dir>
  const escapeFileLink = join(docDir, 'img', 'escape-file.png');
  symlinkSync(secretPng, escapeFileLink);

  // Symlinked directory inside <doc-dir> pointing OUTSIDE <doc-dir>
  const escapeDirLink = join(docDir, 'img', 'escape-dir');
  symlinkSync(outsideDir, escapeDirLink, 'dir');

  // Dangling symlink inside <doc-dir> pointing OUTSIDE <doc-dir>
  const danglingLink = join(docDir, 'img', 'dangling.png');
  symlinkSync(join(outsideDir, 'never-existed.png'), danglingLink);

  // Symlink loop inside <doc-dir>
  const loopA = join(docDir, 'img', 'loop-a.png');
  const loopB = join(docDir, 'img', 'loop-b.png');
  symlinkSync(loopB, loopA);
  symlinkSync(loopA, loopB);

  // Legitimate symlink inside <doc-dir> pointing to another image INSIDE <doc-dir>
  const internalLink = join(docDir, 'img', 'alias.png');
  symlinkSync(insidePng, internalLink);

  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  const built = await buildSurface({ docPath });
  const surface = {
    file: built.surface_path,
    base: join(docDir, '.planners-note', built.surface.id.split('/')[1]),
    dir: docDir,
    projectRoot: docDir,
    host: 'dsh',
    data: built.surface,
  };

  try {
    const forbiddenCases = [
      // 1. Absolute path outside <doc-dir> (existing image — original CE-11 counterexample!)
      ['abs-existing-outside', secretPng],
      // 2. Absolute path outside <doc-dir> (nonexistent — must also be 403, no existence oracle!)
      ['abs-missing-outside', join(outsideDir, 'does-not-exist.png')],
      // 3. Relative .. traversal to existing outside file
      ['rel-traversal-existing', '../outside-secret/private.png'],
      // 4. Relative .. traversal to nonexistent outside file
      ['rel-traversal-missing', '../../nonexistent-escape.png'],
      // 5. Relative .. escape & re-entry back into <doc-dir>
      ['rel-escape-reenter', `../${basename(docDir)}/img/local.png`],
      // 6. Symlink file escaping <doc-dir> (both relative and absolute)
      ['symlink-file-rel', 'img/escape-file.png'],
      ['symlink-file-abs', escapeFileLink],
      // 7. Symlink dir escaping <doc-dir> (existing and nonexistent leaf)
      ['symlink-dir-existing', 'img/escape-dir/private.png'],
      ['symlink-dir-missing', 'img/escape-dir/nonexistent.png'],
      // 8. Dangling symlink
      ['dangling-symlink', 'img/dangling.png'],
      // 9. Symlink cycle (ELOOP)
      ['symlink-loop', 'img/loop-a.png'],
      // 10. Document directory itself
      ['doc-dir-dot', '.'],
      ['doc-dir-abs', docDir],
      // 11. Sibling directory sharing the same path prefix (doc-space vs doc-space-evil)
      ['sibling-prefix-collision', prefixCollisionPng],
      // 12. Null byte injection, UNC backslash & URL scheme
      ['null-byte', 'img/local.png\0.png'],
      ['unc-backslash', '\\\\server\\share\\private.png'],
      ['file-scheme', `file://${secretPng}`],
    ];

    const assetsDir = join(docDir, 'assets');
    const initialAssetFiles = existsSync(assetsDir) ? readdirSync(assetsDir) : [];

    for (const [label, badPath] of forbiddenCases) {
      // Direct kernel seam
      assert.throws(
        () => saveUploadedAsset(docPath, { sourcePath: badPath }),
        (err) => err?.code === 'asset_forbidden',
        `Direct saveUploadedAsset should reject "${label}" (${badPath}) with asset_forbidden`,
      );

      // HTTP seam -> explicit 403
      const httpRes = await postJson(srv.baseUrl, '/api/assets/upload', { source_path: badPath });
      assert.equal(httpRes.status, 403, `HTTP /api/assets/upload should return 403 for "${label}", got ${httpRes.status}: ${JSON.stringify(httpRes.data)}`);
      assert.equal(httpRes.data.ok, false);
      assert.equal(httpRes.data.code, 'asset_forbidden');

      // Command / DSH seam -> explicit asset_forbidden
      const cmdRes = await runCommand(surface, { route: 'asset_upload', body: { source_path: badPath } }, { browser: true });
      assert.equal(cmdRes.ok, false, `Command asset_upload should reject "${label}"`);
      assert.equal(cmdRes.code, 'asset_forbidden', `Command asset_upload should return asset_forbidden for "${label}", got ${cmdRes.code}`);
    }

    // Zero files leaked/copied into <doc-dir>/assets/
    const afterAttackFiles = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
    assert.deepEqual(afterAttackFiles, initialAssetFiles, 'No outside file may be copied into assets/');

    // Missing file STRICTLY INSIDE <doc-dir> returns 400 asset_missing (not 403)
    const missingInDir = await postJson(srv.baseUrl, '/api/assets/upload', { source_path: 'img/not-there.png' });
    assert.equal(missingInDir.status, 400);
    assert.equal(missingInDir.data.code, 'asset_missing');

    // Legitimate in-dir relative, absolute (even un-realpathed macOS /var/...), and in-dir symlink all reuse cleanly
    for (const goodPath of ['img/local.png', insidePng, realpathSync(insidePng), 'img/alias.png']) {
      const okHttp = await postJson(srv.baseUrl, '/api/assets/upload', { source_path: goodPath });
      assert.equal(okHttp.status, 200, `Expected 200 for valid in-dir path ${goodPath}: ${JSON.stringify(okHttp.data)}`);
      assert.equal(okHttp.data.ok, true);
      assert.equal(okHttp.data.reused, true);
      assert.equal(okHttp.data.path, 'img/local.png');
    }

    // Escaping source_path MUST still be rejected with 403 even if bytes_base64 is also present
    const comboRes = await postJson(srv.baseUrl, '/api/assets/upload', {
      source_path: secretPng,
      filename: 'cover.png',
      bytes_base64: VALID_PNG.toString('base64'),
    });
    assert.equal(comboRes.status, 403);
    assert.equal(comboRes.data.code, 'asset_forbidden');

    // Legitimate filename containing literal ".." substring inside <doc-dir> succeeds (segment check has no false positives)
    const dottedName = join(docDir, 'img', 'my..photo.png');
    writeFileSync(dottedName, VALID_PNG);
    const dottedRes = await postJson(srv.baseUrl, '/api/assets/upload', { source_path: 'img/my..photo.png' });
    assert.equal(dottedRes.status, 200);
    assert.equal(dottedRes.data.reused, true);
    assert.equal(dottedRes.data.path, 'img/my..photo.png');

    // External image drag via bytes_base64 succeeds with magic-byte validation
    const bytesRes = await postJson(srv.baseUrl, '/api/assets/upload', {
      filename: 'external-drag.png',
      bytes_base64: VALID_PNG.toString('base64'),
    });
    assert.equal(bytesRes.status, 200);
    assert.equal(bytesRes.data.ok, true);
    assert.equal(bytesRes.data.reused, false);
    assert.match(bytesRes.data.path, /^assets\/\d{8}-\d{6}-[0-9a-f]{4}\.png$/);
    assert.equal(readFileSync(join(docDir, bytesRes.data.path)).equals(VALID_PNG), true);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('property (P20 / CE-11): adversarial source_path inputs never read or copy files outside realpath(<doc-dir>)', () => {
  const { root, docDir, outsideDir, docPath, secretPng } = makeWorkspace();
  mkdirSync(join(docDir, 'sub'), { recursive: true });
  const escapeLink = join(docDir, 'sub', 'out');
  symlinkSync(outsideDir, escapeLink, 'dir');

  try {
    const adversarialPathGen = gen.oneOf(
      // Relative .. climbs of arbitrary depth
      gen.record({
        ups: gen.int(1, 6),
        tail: gen.word({ minLength: 1, maxLength: 10, alphabet: ALPHABETS.lower }),
      }).map(({ ups, tail }) => `${'../'.repeat(ups)}${tail}.png`),
      // Relative traversal targeting actual sibling outside secret
      gen.int(0, 3).map((prefixDepth) => {
        const down = 'sub/'.repeat(prefixDepth);
        const up = '../'.repeat(prefixDepth + 1);
        return `${down}${up}outside-secret/private.png`;
      }),
      // Absolute paths outside docDir
      gen.oneOf(
        gen.constant(secretPng),
        gen.word({ minLength: 1, maxLength: 10, alphabet: ALPHABETS.lower }).map((w) => join(outsideDir, `${w}.png`)),
        gen.word({ minLength: 1, maxLength: 10, alphabet: ALPHABETS.lower }).map((w) => `/etc/${w}`),
      ),
      // Symlinked escaping directory + random leaf
      gen.oneOf(
        gen.constant('sub/out/private.png'),
        gen.word({ minLength: 1, maxLength: 10, alphabet: ALPHABETS.lower }).map((w) => `sub/out/${w}.png`),
      ),
      // Adversarial path characters containing `..`
      gen.string({ minLength: 1, maxLength: 20, alphabet: ALPHABETS.pathAdversarial })
        .map((s) => `../${s}`),
    );

    assertProperty(
      adversarialPathGen,
      (badPath) => {
        let threw = null;
        try {
          saveUploadedAsset(docPath, { sourcePath: badPath });
        } catch (err) {
          threw = err;
        }
        assert.ok(threw, `Expected saveUploadedAsset to reject adversarial path: ${JSON.stringify(badPath)}`);
        assert.equal(threw.code, 'asset_forbidden', `Expected asset_forbidden for ${JSON.stringify(badPath)}, got ${threw.code}: ${threw.message}`);
        assert.equal(existsSync(join(docDir, 'assets')), false, 'No asset file should ever be created for rejected source_path');
      },
      { name: 'P20-CE11-upload-confinement', runs: 80 },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cmdk and heartbeat routes are fully retired across HTTP, command backend, lease.mjs, collab-queue, and AppTransport', async () => {
  // 1. collab-queue.mjs must NOT export dispatchCmdk; lease.mjs must NOT export renewLease
  assert.equal('dispatchCmdk' in collabQueueModule, false, 'dispatchCmdk must be removed from collab-queue.mjs');
  assert.equal('renewLease' in leaseModule, false, 'renewLease must be removed from lease.mjs');

  // 2. assets/app-transport.js must NOT expose cmdk or heartbeat routes/methods (both local and sidebar modes)
  const transportSrc = readFileSync(join(ROOT_DIR, 'assets', 'app-transport.js'), 'utf8');
  const localSandbox = { globalThis: null, URLSearchParams };
  localSandbox.globalThis = localSandbox;
  runInNewContext(transportSrc, localSandbox);
  const appTransport = localSandbox.AppTransport;
  assert.ok(appTransport && appTransport.ROUTES, 'AppTransport should initialize in browser sandbox');
  assert.equal('cmdk' in appTransport.ROUTES, false, 'AppTransport.ROUTES must not include cmdk');
  assert.equal('heartbeat' in appTransport.ROUTES, false, 'AppTransport.ROUTES must not include heartbeat');
  const localT = await appTransport.connect();
  assert.equal(localT.mode, 'local');
  assert.equal('cmdk' in localT, false, 'localTransport must not expose cmdk()');
  assert.equal('heartbeat' in localT, false, 'localTransport must not expose heartbeat()');

  const sidebarSandbox = {
    globalThis: null,
    URLSearchParams,
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    },
    __REVIEW_BASE__: '/mock',
    ReviewBridge: {
      connect: async () => ({
        capabilities: ['command'],
        command: async () => ({ ok: true }),
        asset: async (p) => p,
        on: () => {},
      }),
    },
  };
  sidebarSandbox.globalThis = sidebarSandbox;
  runInNewContext(transportSrc, sidebarSandbox);
  const sidebarT = await sidebarSandbox.AppTransport.connect();
  assert.equal(sidebarT.mode, 'sidebar');
  assert.equal('cmdk' in sidebarT, false, 'sidebarTransport must not expose cmdk()');
  assert.equal('heartbeat' in sidebarT, false, 'sidebarTransport must not expose heartbeat()');

  const { root, docDir, docPath } = makeWorkspace('# Legacy Cmdk Compat\n\nTarget paragraph.\n');
  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  const built = await buildSurface({ docPath });
  const surface = {
    file: built.surface_path,
    base: join(docDir, '.planners-note', built.surface.id.split('/')[1]),
    dir: docDir,
    projectRoot: docDir,
    host: 'dsh',
    data: built.surface,
  };

  try {
    // 3. HTTP POST /api/cmdk and /api/lease/heartbeat -> 404 not_found
    for (const retiredPath of ['/api/cmdk', '/api/lease/heartbeat']) {
      const httpRes = await postJson(srv.baseUrl, retiredPath, { prompt: 'legacy write' });
      assert.equal(httpRes.status, 404, `Expected 404 for retired ${retiredPath}, got ${httpRes.status}`);
      assert.equal(httpRes.data.ok, false);
      assert.equal(httpRes.data.code, 'not_found');
    }

    // 4. Command routes `cmdk` and `heartbeat` -> command_operation rejected (both browser and model)
    for (const retiredRoute of ['cmdk', 'heartbeat']) {
      for (const browser of [true, false]) {
        const cmdRes = await runCommand(surface, { route: retiredRoute, body: {} }, { browser });
        assert.equal(cmdRes.ok, false);
        assert.equal(cmdRes.code, 'command_operation');
      }
    }

    // 4b. Open source tags accept custom non-empty tags while rejecting empty, oversized, control-char, and reserved "external"
    const openSrcRes = await pushSuggestions(docPath, [
      { kind: 'replace', source: 'external', exact: 'Target paragraph.', replacement: 'Updated.', reason: 'reserved' },
      { kind: 'replace', source: '   ', exact: 'Target paragraph.', replacement: 'Updated.', reason: 'blank' },
      { kind: 'replace', source: 'x'.repeat(65), exact: 'Target paragraph.', replacement: 'Updated.', reason: 'oversized' },
    ]);
    assert.equal(openSrcRes.ok, false);
    assert.equal(openSrcRes.status, 'rejected');
    assert.deepEqual(openSrcRes.rejected.map((r) => r.code), ['suggest_source', 'suggest_source', 'suggest_source']);

    // 5. Historical `kind: "cmdk"` entry already present in queue.json remains safely readable, claimable, and completable
    const noteRes = await addNote(docPath, { text: 'Keep this note submitted', scope: 'doc' });
    const subRes = await submitNotes(docPath, { sessionId: 'sess-legacy' });
    assert.equal(subRes.task.kind, 'notes');

    // Inject a historical kind:"cmdk" record into queue.json (simulating pre-ADR-0018 queue)
    const queueFile = queuePathFor(docPath);
    const existingQueue = JSON.parse(readFileSync(queueFile, 'utf8'));
    const legacyTask = {
      id: 't_legacy_cmdk_001',
      kind: 'cmdk',
      priority: 'high',
      status: 'pending',
      session_id: 'sess-legacy',
      text: 'Historical Cmd+K rewrite request',
      items: [{ anchor: { exact: 'Target paragraph.' }, prompt: 'Historical Cmd+K rewrite request' }],
      anchor: { exact: 'Target paragraph.' },
      doc: { path: docPath, sha256: 'abc123' },
      created_at: '2026-01-01T00:00:00.000Z',
      claimed_at: null,
      completed_at: null,
    };
    existingQueue.tasks.push(legacyTask);
    writeJsonAtomic(queueFile, { ...existingQueue, contract: QUEUE_CONTRACT });

    // Readable via kernel, HTTP /api/tasks, HTTP /api/doc, and command `tasks`
    const listed = await listTasks(docPath);
    assert.equal(listed.tasks.some((t) => t.id === 't_legacy_cmdk_001' && t.kind === 'cmdk'), true);

    const httpTasks = await (await fetch(`${srv.baseUrl}/api/tasks`)).json();
    assert.equal(httpTasks.ok, true);
    assert.equal(httpTasks.tasks.some((t) => t.id === 't_legacy_cmdk_001' && t.kind === 'cmdk'), true);

    const httpDoc = await (await fetch(`${srv.baseUrl}/api/doc`)).json();
    assert.equal(httpDoc.tasks.some((t) => t.id === 't_legacy_cmdk_001' && t.kind === 'cmdk'), true);

    const cmdTasks = await runCommand(surface, { route: 'tasks' }, { browser: true });
    assert.equal(cmdTasks.ok, true);
    assert.equal(cmdTasks.tasks.some((t) => t.id === 't_legacy_cmdk_001' && t.kind === 'cmdk'), true);

    // High-priority historical cmdk task is taken first and completed cleanly without mutating notes
    const taken = await takeNextTask(docPath, { sessionId: 'sess-legacy' });
    assert.equal(taken.ok, true);
    assert.equal(taken.task.id, 't_legacy_cmdk_001');
    assert.equal(taken.task.kind, 'cmdk');
    assert.equal(taken.task.status, 'claimed');

    const completed = await completeTask(docPath, { task_id: 't_legacy_cmdk_001', summary: 'legacy done' });
    assert.equal(completed.ok, true);
    assert.equal(completed.task.status, 'completed');

    // Active-only default vs all/status filtering parity across HTTP /api/tasks and command `tasks`
    const httpActive = await (await fetch(`${srv.baseUrl}/api/tasks`)).json();
    assert.equal(httpActive.tasks.some((t) => t.id === 't_legacy_cmdk_001'), false, 'Default HTTP /api/tasks must omit completed tasks');
    const httpAll = await (await fetch(`${srv.baseUrl}/api/tasks?all=true`)).json();
    assert.equal(httpAll.tasks.some((t) => t.id === 't_legacy_cmdk_001' && t.status === 'completed'), true);
    const httpCompleted = await (await fetch(`${srv.baseUrl}/api/tasks?status=completed`)).json();
    assert.equal(httpCompleted.tasks.length, 1);
    assert.equal(httpCompleted.tasks[0].id, 't_legacy_cmdk_001');
    const cmdActive = await runCommand(surface, { route: 'tasks' }, { browser: true });
    assert.equal(cmdActive.tasks.some((t) => t.id === 't_legacy_cmdk_001'), false);
    const cmdAll = await runCommand(surface, { route: 'tasks', body: { includeAll: true } }, { browser: true });
    assert.equal(cmdAll.tasks.some((t) => t.id === 't_legacy_cmdk_001'), true);

    // Unrelated submitted note was NOT touched by completing the legacy cmdk task
    const notesAfter = (await listNotes(docPath)).notes;
    assert.equal(notesAfter.find((n) => n.id === noteRes.note.id).status, 'submitted');
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('unified router module is single source of truth shared by HTTP server, runCommand, and worker-stdio with full parity', async () => {
  const router = await import('../scripts/lib/router.mjs');
  assert.equal(typeof router.dispatchRoute, 'function');
  assert.equal(typeof router.resolveHttpRoute, 'function');
  assert.equal(typeof router.resolveRouteName, 'function');
  assert.equal(typeof router.httpStatusForError, 'function');
  assert.deepEqual([...router.MODEL_ONLY_ROUTES].sort(), [...MODEL_ONLY_ROUTES].sort());

  // Alias resolution & model-only isolation
  assert.equal(router.resolveRouteName('doc'), 'open');
  assert.equal(router.resolveRouteName('decide'), 'suggest_decide');
  assert.equal(router.resolveRouteName('accept_all'), 'suggest_accept_all');
  assert.equal(router.resolveRouteName('cmdk'), null);
  assert.equal(router.resolveHttpRoute('/api/cmdk'), null);
  assert.equal(router.resolveRouteName('heartbeat'), null);
  assert.equal(router.resolveHttpRoute('/api/lease/heartbeat'), null);
  assert.equal(router.resolveHttpRoute('/api/claim'), null);
  assert.equal(router.resolveHttpRoute('/api/complete'), null);
  assert.equal(router.resolveHttpRoute('/api/suggest'), null);
  assert.equal(router.resolveHttpRoute('/api/task/release')?.route, 'task_release');
  assert.equal(router.resolveHttpRoute('/api/task/cancel')?.route, 'task_cancel');
  assert.equal(router.MODEL_ONLY_ROUTES.has('task_release'), false);
  assert.equal(router.MODEL_ONLY_ROUTES.has('task_cancel'), false);

  // HTTP status mapping
  assert.equal(router.httpStatusForError({ code: 'asset_forbidden' }), 403);
  assert.equal(router.httpStatusForError({ code: 'forbidden_origin' }), 403);
  assert.equal(router.httpStatusForError({ code: 'note_text' }), 400);
  assert.equal(router.httpStatusForError(new SyntaxError('bad json')), 400);
  assert.equal(router.httpStatusForError({ code: 'session_superseded' }), 409);

  // Parity test across HTTP, runCommand, and --worker-stdio on parallel identical documents
  const wsHttp = makeWorkspace('# Parity Doc\n\nAlpha sentence.\n\nBeta claim 99%.\n');
  const wsCmd = makeWorkspace('# Parity Doc\n\nAlpha sentence.\n\nBeta claim 99%.\n');
  const wsWorker = makeWorkspace('# Parity Doc\n\nAlpha sentence.\n\nBeta claim 99%.\n');

  const srv = await startServer({ docPath: wsHttp.docPath, port: 0, idleExitGraceMs: 0 });
  const builtCmd = await buildSurface({ docPath: wsCmd.docPath });
  const surfaceCmd = {
    file: builtCmd.surface_path,
    base: join(wsCmd.docDir, '.planners-note', builtCmd.surface.id.split('/')[1]),
    dir: wsCmd.docDir,
    projectRoot: wsCmd.docDir,
    host: 'dsh',
    data: builtCmd.surface,
  };
  const builtWorker = await buildSurface({ docPath: wsWorker.docPath });

  const worker = spawn(process.execPath, [CLI_PATH, 'command', '--worker-stdio', '--browser', '--root', wsWorker.docDir], {
    cwd: ROOT_DIR,
    env: { ...process.env, PLANNERS_SURFACE_FILE: builtWorker.surface_path },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let workerBuf = '';
  const workerWaiters = [];
  worker.stdout.on('data', (chunk) => {
    workerBuf += chunk.toString('utf8');
    let nl;
    while ((nl = workerBuf.indexOf('\n')) !== -1) {
      const line = workerBuf.slice(0, nl).trim();
      workerBuf = workerBuf.slice(nl + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      const w = workerWaiters.shift();
      if (w) w(parsed);
    }
  });
  const sendWorker = (id, route, body = {}) => new Promise((resolve) => {
    workerWaiters.push(resolve);
    worker.stdin.write(`${JSON.stringify({ id, payload: { route, body } })}\n`);
  });

  try {
    // Seed identical suggestions on all 3 docs
    const seedSugs = [
      { id: 's_rep_1', kind: 'replace', source: 'agent', exact: 'Alpha sentence.', replacement: 'Alpha refined.', reason: 'clarity' },
      { id: 's_flg_1', kind: 'flag', source: 'editor', exact: 'Beta claim 99%.', reason: 'verify', detail: 'check report' },
    ];
    await pushSuggestions(wsHttp.docPath, seedSugs);
    await pushSuggestions(wsCmd.docPath, seedSugs);
    await pushSuggestions(wsWorker.docPath, seedSugs);

    // 1. open
    const hOpen = await (await fetch(`${srv.baseUrl}/api/doc`)).json();
    const cOpen = await runCommand(surfaceCmd, { route: 'open' }, { browser: true });
    const wOpen = (await sendWorker('1', 'open')).receipt;
    assert.equal(hOpen.sha256, cOpen.sha256);
    assert.equal(cOpen.sha256, wOpen.sha256);
    assert.equal(hOpen.suggestions.length, 2);
    assert.equal(cOpen.suggestions.length, 2);
    assert.equal(wOpen.suggestions.length, 2);

    // 2. sync edit
    const nextMd = '# Parity Doc\n\nAlpha sentence.\n\nBeta claim 99%.\n\nGamma line.\n';
    const hSync = await postJson(srv.baseUrl, '/api/sync', { content: nextMd, base_sha256: hOpen.sha256 });
    const cSync = await runCommand(surfaceCmd, { route: 'sync', body: { content: nextMd, base_sha256: cOpen.sha256 } }, { browser: true });
    const wSync = (await sendWorker('2', 'sync', { content: nextMd, base_sha256: wOpen.sha256 })).receipt;
    assert.equal(hSync.status, 200);
    assert.equal(hSync.data.sha256, cSync.sha256);
    assert.equal(cSync.sha256, wSync.sha256);

    // 3. note_add -> note_submit -> tasks
    const hNote = await postJson(srv.baseUrl, '/api/note', { text: 'Tighten gamma', scope: 'doc' });
    const cNote = await runCommand(surfaceCmd, { route: 'note_add', body: { text: 'Tighten gamma', scope: 'doc' } }, { browser: true });
    const wNote = (await sendWorker('3', 'note_add', { text: 'Tighten gamma', scope: 'doc' })).receipt;
    assert.equal(hNote.data.ok, true);
    assert.equal(cNote.ok, true);
    assert.equal(wNote.ok, true);

    const hSub = await postJson(srv.baseUrl, '/api/note/submit', {});
    const cSub = await runCommand(surfaceCmd, { route: 'note_submit', body: {} }, { browser: true });
    const wSub = (await sendWorker('4', 'note_submit', {})).receipt;
    assert.equal(hSub.data.task.kind, 'notes');
    assert.equal(cSub.task.kind, 'notes');
    assert.equal(wSub.task.kind, 'notes');
    assert.equal(hSub.data.dispatch.channel, 'tasks');
    assert.equal(cSub.dispatch.channel, 'wake');
    assert.equal(wSub.dispatch.channel, 'wake');

    // 4. suggest_decide (check flag) + flags_verify + suggest_accept_all
    const hChk = await postJson(srv.baseUrl, '/api/suggest/decide', { id: 's_flg_1', decision: 'check' });
    const cChk = await runCommand(surfaceCmd, { route: 'decide', body: { id: 's_flg_1', decision: 'check' } }, { browser: true });
    const wChk = (await sendWorker('5', 'suggest_decide', { id: 's_flg_1', decision: 'check' })).receipt;
    assert.equal(hChk.data.suggestion.status, 'checked');
    assert.equal(cChk.suggestion.status, 'checked');
    assert.equal(wChk.suggestion.status, 'checked');

    const hFlg = await postJson(srv.baseUrl, '/api/flags/verify', {});
    const cFlg = await runCommand(surfaceCmd, { route: 'flags_verify', body: {} }, { browser: true });
    const wFlg = (await sendWorker('6', 'flags_verify', {})).receipt;
    assert.equal(hFlg.data.task.kind, 'flag_verify');
    assert.equal(cFlg.task.kind, 'flag_verify');
    assert.equal(wFlg.task.kind, 'flag_verify');

    const hAcc = await postJson(srv.baseUrl, '/api/suggest/accept-all', {});
    const cAcc = await runCommand(surfaceCmd, { route: 'accept_all', body: {} }, { browser: true });
    const wAcc = (await sendWorker('7', 'suggest_accept_all', {})).receipt;
    assert.equal(hAcc.data.applied, 1);
    assert.equal(cAcc.applied, 1);
    assert.equal(wAcc.applied, 1);
    assert.equal(readFileSync(wsHttp.docPath, 'utf8'), readFileSync(wsCmd.docPath, 'utf8'));
    assert.equal(readFileSync(wsCmd.docPath, 'utf8'), readFileSync(wsWorker.docPath, 'utf8'));

    // 5. history + restore parity
    const hHist = await (await fetch(`${srv.baseUrl}/api/history`)).json();
    const cHist = await runCommand(surfaceCmd, { route: 'history' }, { browser: true });
    const wHist = (await sendWorker('8', 'history')).receipt;
    assert.equal(hHist.versions.length, cHist.versions.length);
    assert.equal(cHist.versions.length, wHist.versions.length);
    assert.ok(hHist.versions.length >= 2);

    const hRest = await postJson(srv.baseUrl, '/api/history/restore', { id: hHist.versions[0].id });
    const cRest = await runCommand(surfaceCmd, { route: 'restore', body: { id: cHist.versions[0].id } }, { browser: true });
    const wRest = (await sendWorker('9', 'restore', { id: wHist.versions[0].id })).receipt;
    assert.equal(hRest.data.sha256, cRest.sha256);
    assert.equal(cRest.sha256, wRest.sha256);

    // 6. Error parity on invalid note text + HTTP method guard (405) + worker-stdio CE-11 403 parity
    const hErr = await postJson(srv.baseUrl, '/api/note', { text: '   ', scope: 'doc' });
    const cErr = await runCommand(surfaceCmd, { route: 'note_add', body: { text: '   ', scope: 'doc' } }, { browser: true });
    const wErr = (await sendWorker('10', 'note_add', { text: '   ', scope: 'doc' })).receipt;
    assert.equal(hErr.status, 400);
    assert.equal(hErr.data.code, 'note_text');
    assert.equal(cErr.code, 'note_text');
    assert.equal(wErr.code, 'note_text');

    const methodErr = await fetch(`${srv.baseUrl}/api/sync`, { method: 'GET' });
    assert.equal(methodErr.status, 405);

    // HTTP transport gates: cross-origin 403, non-JSON 415, bad JSON / non-object JSON 400
    const badOrigin = await fetch(`${srv.baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ content: '# x\n' }),
    });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).code, 'forbidden_origin');

    const badMime = await fetch(`${srv.baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', origin: srv.baseUrl },
      body: 'plain',
    });
    assert.equal(badMime.status, 415);
    assert.equal((await badMime.json()).code, 'unsupported_content_type');

    const badJson = await fetch(`${srv.baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: srv.baseUrl },
      body: '{not-json',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).code, 'bad_json');

    const arrayBody = await fetch(`${srv.baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: srv.baseUrl },
      body: '[]',
    });
    assert.equal(arrayBody.status, 400);

    const wEscape = (await sendWorker('11', 'asset_upload', { source_path: wsWorker.secretPng })).receipt;
    assert.equal(wEscape.ok, false);
    assert.equal(wEscape.code, 'asset_forbidden');

    // 7. Model-only routes work when browser:false, blocked when browser:true;
    //    task_release & task_cancel work when browser:true across HTTP, runCommand, and worker-stdio
    await takeNextTask(wsHttp.docPath);
    await takeNextTask(wsCmd.docPath);
    await takeNextTask(wsWorker.docPath);
    const hRel = await postJson(srv.baseUrl, '/api/task/release', { task_id: hSub.data.task.id });
    const cRel = await runCommand(surfaceCmd, { route: 'task_release', body: { task_id: cSub.task.id } }, { browser: true });
    const wRel = (await sendWorker('12', 'task_release', { task_id: wSub.task.id })).receipt;
    assert.equal(hRel.status, 200);
    assert.equal(hRel.data.task.status, 'pending');
    assert.equal(cRel.task.status, 'pending');
    assert.equal(wRel.task.status, 'pending');

    const hCan = await postJson(srv.baseUrl, '/api/task/cancel', { task_id: hSub.data.task.id });
    const cCan = await runCommand(surfaceCmd, { route: 'task_cancel', body: { task_id: cSub.task.id } }, { browser: true });
    const wCan = (await sendWorker('13', 'task_cancel', { task_id: wSub.task.id })).receipt;
    assert.equal(hCan.status, 200);
    assert.equal(hCan.data.task.status, 'cancelled');
    assert.equal(cCan.task.status, 'cancelled');
    assert.equal(wCan.task.status, 'cancelled');

    const modelPush = await runCommand(surfaceCmd, {
      route: 'suggest',
      body: { suggestions: [{ kind: 'replace', exact: 'Gamma line.', replacement: 'Gamma done.', reason: 'model' }] },
    }, { browser: false });
    assert.equal(modelPush.ok, true);
    assert.equal(modelPush.added.length, 1);

    worker.stdin.end();
    const exitCode = await new Promise((resolve) => worker.on('close', resolve));
    assert.equal(exitCode, 0);
  } finally {
    worker.kill();
    await srv.close();
    rmSync(wsHttp.root, { recursive: true, force: true });
    rmSync(wsCmd.root, { recursive: true, force: true });
    rmSync(wsWorker.root, { recursive: true, force: true });
  }
});

test('property (P19): monotonic lease takeover across unified HTTP & command routes rejects all superseded mutations and never leaks bind_token', async () => {
  const stepGen = gen.array(
    gen.record({
      kind: gen.constantFrom('takeover', 'http_write', 'cmd_write', 'http_read', 'cmd_read'),
      sessionIdx: gen.int(0, 2),
      mutRoute: gen.constantFrom('sync', 'note_add', 'suggest_accept_all'),
    }),
    { minLength: 4, maxLength: 10 },
  );

  await assertPropertyAsync(
    stepGen,
    async (steps) => {
      const { root, docDir, docPath } = makeWorkspace('# Lease Prop\n\nBody.\n');
      const srv = await startServer({ docPath, port: 0, sessionId: 'sess-0', idleExitGraceMs: 0 });
      const built = await buildSurface({ docPath });
      const surface = {
        file: built.surface_path,
        base: join(docDir, '.planners-note', built.surface.id.split('/')[1]),
        dir: docDir,
        projectRoot: docDir,
        host: 'dsh',
        data: built.surface,
      };
      try {
        // Re-acquire sess-0 with token because buildSurface acquires an unbound dsh lease
        const s0 = await acquireLease(docPath, { sessionId: 'sess-0', runtime: 'local', requireToken: true });
        const sessions = new Map([
          [0, { session_id: s0.lease.session_id, bind_token: s0.lease.bind_token }],
        ]);
        let activeIdx = 0;

        for (const step of steps) {
          if (step.kind === 'takeover') {
            const acq = await acquireLease(docPath, {
              sessionId: `sess-${step.sessionIdx}`,
              runtime: 'local',
              requireToken: true,
            });
            sessions.set(step.sessionIdx, { session_id: acq.lease.session_id, bind_token: acq.lease.bind_token });
            activeIdx = step.sessionIdx;
            continue;
          }

          const creds = sessions.get(step.sessionIdx);
          if (!creds) continue;
          const isActive = step.sessionIdx === activeIdx;

          if (step.kind === 'http_read') {
            const q = new URLSearchParams(creds).toString();
            const docRes = await (await fetch(`${srv.baseUrl}/api/doc?${q}`)).json();
            assert.equal('bind_token' in (docRes.lease ?? {}), false, 'HTTP /api/doc must never leak bind_token');
            if (!isActive) assert.equal(docRes.lease.status, 'superseded');
          } else if (step.kind === 'cmd_read') {
            const res = await runCommand(surface, { route: 'lease', body: creds }, { browser: true });
            assert.equal('bind_token' in (res.lease ?? {}), false, 'command lease must never leak bind_token');
            if (!isActive) assert.equal(res.lease.status, 'superseded');
          } else if (step.kind === 'http_write') {
            const routeMap = {
              sync: ['/api/sync', { ...creds, content: '# Lease Prop\n\nUpdated.\n' }],
              note_add: ['/api/note', { ...creds, text: 'hello', scope: 'doc' }],
              suggest_accept_all: ['/api/suggest/accept-all', { ...creds }],
            };
            const [path, body] = routeMap[step.mutRoute];
            const res = await postJson(srv.baseUrl, path, body);
            if (isActive) {
              assert.equal(res.status, 200);
              assert.equal('bind_token' in (res.data.lease ?? {}), false);
            } else {
              assert.equal(res.status, 409);
              assert.equal(res.data.code, 'session_superseded');
            }
          } else if (step.kind === 'cmd_write') {
            const bodyMap = {
              sync: { ...creds, content: '# Lease Prop\n\nUpdated.\n' },
              note_add: { ...creds, text: 'hello', scope: 'doc' },
              suggest_accept_all: { ...creds },
            };
            const res = await runCommand(surface, { route: step.mutRoute, body: bodyMap[step.mutRoute] }, { browser: true });
            if (isActive) {
              assert.equal(res.ok, true);
              assert.equal('bind_token' in (res.lease ?? {}), false);
            } else {
              assert.equal(res.ok, false);
              assert.equal(res.code, 'session_superseded');
            }
          }
        }
      } finally {
        await srv.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    { name: 'P19-unified-dispatcher-monotonic-lease', runs: 15 },
  );
});

test('regression (Fix #4): unbound local & offline DSH tasks are tagged session_id: null and adopted by explicit agent sessions while isolating distinct bound sessions', async () => {
  const { root, docDir, docPath } = makeWorkspace('# Doc\n\nSuspect claim here.\n');
  try {
    // 1. Local `open` without --session AFTER a prior bound session (triggers unbound local-<pid> lease)
    await acquireLease(docPath, { sessionId: 'prior-sess', runtime: 'local', requireToken: true });
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    try {
      const openRes = await (await fetch(`${srv.baseUrl}/api/doc`)).json();
      assert.equal(openRes.lease.bound, false);
      const placeholderSid = openRes.lease.session_id;

      // Browser adds & submits a note (even if browser sends placeholder session_id)
      await postJson(srv.baseUrl, '/api/note', {
        text: 'Offline local note',
        scope: 'doc',
        ...(placeholderSid ? { session_id: placeholderSid } : {}),
      });
      const subRes = await postJson(srv.baseUrl, '/api/note/submit', {
        ...(placeholderSid ? { session_id: placeholderSid } : {}),
      });
      assert.equal(subRes.status, 200);
      assert.equal(subRes.data.task.session_id, null, 'Unbound local note_submit must tag task session_id: null');

      // Explicit agent session wakes immediately via waitForTask, adopts AND atomically claims the task
      const wake = await waitForTask({ docPath, sessionId: 'agent-1', timeoutMs: 2000, fallbackMs: 100 });
      assert.equal(wake.event, 'task');
      assert.equal(wake.resumed, false);
      assert.equal(wake.task.id, subRes.data.task.id);
      assert.equal(wake.task.status, 'claimed');
      assert.equal(wake.task.session_id, 'agent-1');

      // Already claimed atomically by wait -> takeNextTask returns null (no redundant round-trip)
      const taken = await takeNextTask(docPath, { sessionId: 'agent-1' });
      assert.equal(taken.task, null);
    } finally {
      await srv.close();
    }

    // 2. DSH offline surface (`planners-note/<bucket>`, requireToken: false)
    const built = await buildSurface({ docPath });
    const surface = {
      file: built.surface_path,
      base: join(docDir, '.planners-note', built.surface.id.split('/')[1]),
      projectRoot: docDir,
      host: 'dsh',
      data: built.surface,
    };
    await runCommand(surface, {
      route: 'note_add',
      body: { text: 'Offline DSH note', scope: 'doc', session_id: built.surface.id },
    }, { browser: true });
    const dshSub = await runCommand(surface, {
      route: 'note_submit',
      body: { session_id: built.surface.id },
    }, { browser: true });
    assert.equal(dshSub.ok, true);
    assert.equal(dshSub.task.session_id, null, 'Offline DSH note_submit must tag task session_id: null');

    // Also test flags_verify under offline DSH
    await pushSuggestions(docPath, [{
      kind: 'flag',
      source: 'agent',
      headingPath: ['Doc'],
      exact: 'Suspect claim here.',
      reason: 'Check claim',
      detail: 'Verify source',
    }]);
    const listSug = await runCommand(surface, { route: 'suggestions', body: {} }, { browser: true });
    const flagId = listSug.suggestions[0].id;
    await runCommand(surface, {
      route: 'suggest_decide',
      body: { id: flagId, decision: 'check', session_id: built.surface.id },
    }, { browser: true });
    const flagRes = await runCommand(surface, {
      route: 'flags_verify',
      body: { ids: [flagId], session_id: built.surface.id },
    }, { browser: true });
    assert.equal(flagRes.ok, true);
    assert.equal(flagRes.task.session_id, null, 'Offline DSH flags_verify must tag task session_id: null');

    // Agent 2 adopts BOTH offline DSH tasks via tasks --take --session agent-2
    const takenDsh1 = await takeNextTask(docPath, { sessionId: 'agent-2' });
    assert.equal(takenDsh1.task?.id, dshSub.task.id);
    assert.equal(takenDsh1.task?.session_id, 'agent-2');
    const takenDsh2 = await takeNextTask(docPath, { sessionId: 'agent-2' });
    assert.equal(takenDsh2.task?.id, flagRes.task.id);
    assert.equal(takenDsh2.task?.session_id, 'agent-2');

    // 3. Strict real-agent session isolation: sess-A vs sess-B
    const acqA = await acquireLease(docPath, { sessionId: 'sess-A', runtime: 'local', requireToken: true });
    const authA = { sessionId: 'sess-A', bindToken: acqA.lease.bind_token };
    await dispatchRoute('note_add', { text: 'Private to sess-A', scope: 'doc' }, { docPath, auth: authA });
    const subA = await dispatchRoute('note_submit', {}, { docPath, auth: authA });
    assert.equal(subA.task.session_id, 'sess-A');

    // sess-B MUST NOT steal sess-A's task
    const stolenByB = await takeNextTask(docPath, { sessionId: 'sess-B' });
    assert.equal(stolenByB.task, null, 'sess-B must NOT steal task explicitly bound to sess-A');

    // sess-A claims its own task cleanly
    const claimedByA = await takeNextTask(docPath, { sessionId: 'sess-A' });
    assert.equal(claimedByA.task?.id, subA.task.id);
    assert.equal(claimedByA.task?.session_id, 'sess-A');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('regression (Fix #5a): read-only open, lease, and history routes are lock-free and stat-cached while preserving auth verification', async () => {
  const { root, docPath } = makeWorkspace('# Lock-Free\n\nBody.\n');
  const failIfBlocked = (promise, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} blocked waiting for write.lock`)), 600)),
  ]);
  try {
    const s1 = await acquireLease(docPath, { sessionId: 'sess-1', runtime: 'local', requireToken: true });
    const s2 = await acquireLease(docPath, { sessionId: 'sess-2', runtime: 'local', requireToken: true });
    const auth2 = { sessionId: 'sess-2', bindToken: s2.lease.bind_token };
    const auth1 = { sessionId: 'sess-1', bindToken: s1.lease.bind_token };

    // Initialize baseline once before holding write.lock
    await dispatchRoute('open', {}, { docPath, auth: auth2 });

    // Hold write.lock explicitly; read-only routes MUST complete immediately without deadlock
    await withDocLock(docPath, async () => {
      const leaseActive = await failIfBlocked(dispatchRoute('lease', {}, { docPath, auth: auth2 }), 'lease(active)');
      assert.equal(leaseActive.ok, true);
      assert.equal(leaseActive.lease.status, 'active');
      assert.equal(leaseActive.lease.session_id, 'sess-2');
      assert.equal('bind_token' in leaseActive.lease, false);

      const leaseSuperseded = await failIfBlocked(dispatchRoute('lease', {}, { docPath, auth: auth1 }), 'lease(superseded)');
      assert.equal(leaseSuperseded.ok, true);
      assert.equal(leaseSuperseded.lease.status, 'superseded');
      assert.equal(leaseSuperseded.lease.taken_by, 'sess-2');

      const openRes = await failIfBlocked(dispatchRoute('open', {}, { docPath, auth: auth2 }), 'open');
      assert.equal(openRes.ok, true);
      assert.equal(openRes.lease.status, 'active');
      assert.equal('bind_token' in openRes.lease, false);

      const histRes = await failIfBlocked(dispatchRoute('history', {}, { docPath }), 'history');
      assert.equal(histRes.ok, true);
      assert.ok(Array.isArray(histRes.versions));

      // Warm repeat lease read hits stat cache without re-parsing JSON
      let parseCalls = 0;
      const origParse = JSON.parse;
      JSON.parse = (...args) => {
        parseCalls += 1;
        return origParse(...args);
      };
      try {
        const warmLease = await failIfBlocked(dispatchRoute('lease', {}, { docPath, auth: auth2 }), 'lease(warm)');
        assert.equal(warmLease.lease.status, 'active');
      } finally {
        JSON.parse = origParse;
      }
      assert.equal(parseCalls, 0, 'Warm read-only lease route must hit stat cache with 0 JSON.parse calls');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('regression (Fix #10c/#10e): note_submit emits notes_updated symmetrically and isPidAlive is single-sourced from doc-io.mjs', async () => {
  assert.equal(typeof docIoModule.isPidAlive, 'function', 'doc-io.mjs must export isPidAlive');
  assert.equal(leaseModule.isPidAlive, docIoModule.isPidAlive, 'lease.mjs must re-export isPidAlive from doc-io.mjs');

  const { root, docPath } = makeWorkspace('# Emit\n\nBody.\n');
  try {
    await addNote(docPath, { text: 'Check emit', scope: 'doc' });
    const emitted = [];
    const out = await dispatchRoute('note_submit', {}, {
      docPath,
      emit: (event, data) => emitted.push({ event, data }),
    });
    assert.equal(out.ok, true);
    assert.ok(emitted.some((e) => e.event === 'notes_updated'), 'note_submit must emit notes_updated');
    assert.ok(emitted.some((e) => e.event === 'tasks_updated'), 'note_submit must emit tasks_updated');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
