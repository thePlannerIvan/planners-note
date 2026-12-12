import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { presencePathFor } from '../scripts/lib/lease.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'scripts', 'planners-note.mjs');

function makeTempDoc(content = '# CLI Doc\n\nTarget sentence for testing.\n') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-cli-'));
  const docPath = join(dir, 'sample.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

function runCli(args, { stdin = null, env = {}, cliPath = CLI } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (stdin !== null) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

test('CLI --help prints all subcommands and flags', async () => {
  const res = await runCli(['--help']);
  assert.equal(res.code, 0);
  for (const sub of ['open', 'surface', 'wait', 'suggest', 'tasks', 'command', 'validate-assets', '--worker-stdio', '--command-json']) {
    assert.ok(res.stdout.includes(sub), `Missing ${sub} in --help output`);
  }
});

test('validate-assets validates doc-assets/1 manifests across valid, mismatch, missing, and --text modes', async () => {
  const { dir, docPath } = makeTempDoc('# Assets Doc\n\n![Diagram](assets/chart.svg)\n');
  try {
    const help = await runCli(['validate-assets', '--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /validate-assets/);
    assert.match(help.stdout, /--manifest/);

    const assetsDir = join(dir, 'assets');
    const { mkdirSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    mkdirSync(assetsDir, { recursive: true });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>';
    const svgPath = join(assetsDir, 'chart.svg');
    writeFileSync(svgPath, svg, 'utf8');
    const sha = createHash('sha256').update(svg).digest('hex');

    const manifestPath = join(dir, 'sample.assets.json');
    writeFileSync(manifestPath, JSON.stringify({
      contract: 'doc-assets/1',
      doc: 'sample.md',
      assets: [{
        path: 'assets/chart.svg',
        kind: 'svg',
        sha256: sha,
        bytes: Buffer.byteLength(svg, 'utf8'),
        anchors: [],
        alt: 'Diagram',
      }],
    }, null, 2));

    const okRes = await runCli(['validate-assets', docPath]);
    assert.equal(okRes.code, 0, okRes.stderr + okRes.stdout);
    const okJson = JSON.parse(okRes.stdout);
    assert.equal(okJson.contract, 'doc-assets/1');
    assert.equal(okJson.valid, true);
    assert.equal(okJson.errors.length, 0);
    assert.equal(okJson.checked.assets, 1);

    const textRes = await runCli(['validate-assets', docPath, '--manifest', manifestPath, '--text']);
    assert.equal(textRes.code, 0, textRes.stderr);
    assert.match(textRes.stdout, /合规/);

    // Hash mismatch -> exit 1 with asset_hash_mismatch
    writeFileSync(manifestPath, JSON.stringify({
      contract: 'doc-assets/1',
      doc: 'sample.md',
      assets: [{
        path: 'assets/chart.svg',
        kind: 'svg',
        sha256: '0'.repeat(64),
        bytes: Buffer.byteLength(svg, 'utf8'),
        anchors: [],
        alt: 'Diagram',
      }],
    }));
    const badHash = await runCli(['validate-assets', docPath, '--manifest', manifestPath]);
    assert.equal(badHash.code, 1);
    const badHashJson = JSON.parse(badHash.stdout);
    assert.equal(badHashJson.valid, false);
    assert.ok(badHashJson.errors.some((e) => e.code === 'asset_hash_mismatch'));

    // Unregistered + unreferenced + missing doc -> exit 2
    const missingDoc = await runCli(['validate-assets', join(dir, 'nope.md')]);
    assert.equal(missingDoc.code, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface generates contract files and skips rewriting unchanged index.html by hash', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    const r1 = await runCli(['surface', docPath, '--json']);
    assert.equal(r1.code, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.ok, true);
    assert.equal(out1.hash_skipped, false);
    assert.equal(out1.surface.command_backend, 'planners-note/1');
    assert.equal(out1.surface.contract_version, 'review-surface/2.0.0');
    assert.equal(existsSync(out1.surface_path), true);
    assert.equal(existsSync(out1.binding_path), true);
    assert.equal(existsSync(out1.entry_path), true);
    assert.ok(readFileSync(out1.entry_path, 'utf8').includes('{{REVIEW_BRIDGE}}'));

    const mtime1 = statSync(out1.entry_path).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));

    const r2 = await runCli(['surface', docPath, '--json']);
    assert.equal(r2.code, 0);
    const out2 = JSON.parse(r2.stdout);
    assert.equal(out2.hash_skipped, true);
    assert.equal(statSync(out2.entry_path).mtimeMs, mtime1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface declares sidecar watch list and advances host watchToken across suggest, claim, complete, save, and external doc sync', async () => {
  const { createHash } = await import('node:crypto');
  const { dirname, resolve } = await import('node:path');
  const { dir, docPath } = makeTempDoc('# Live Sidebar\n\nParagraph one.\n');

  const computeHostWatchToken = (surfacePath) => {
    const surfaceDir = dirname(surfacePath);
    const doc = JSON.parse(readFileSync(surfacePath, 'utf8'));
    const watchList = Array.isArray(doc.watch) ? doc.watch : [];
    if (watchList.length === 0) return '';
    const parts = [];
    for (const rel of watchList) {
      const target = resolve(surfaceDir, rel);
      try {
        const st = statSync(target);
        parts.push(`${rel}\u0000${st.mtimeMs}\u0000${st.size}`);
      } catch {
        parts.push(`${rel}\u0000absent`);
      }
    }
    return createHash('sha256').update(parts.join('\u0001')).digest('hex').slice(0, 16);
  };

  let worker = null;
  try {
    const r1 = await runCli(['surface', docPath, '--json']);
    assert.equal(r1.code, 0, r1.stderr);
    const out1 = JSON.parse(r1.stdout);
    const surfacePath = out1.surface_path;
    const surfaceDir = dirname(surfacePath);

    assert.ok(Array.isArray(out1.surface.watch), 'review-surface.json must declare a watch array');
    for (const required of ['suggestions.json', 'tasks.json', 'notes.json', 'lease.json', 'head.json']) {
      assert.ok(out1.surface.watch.includes(required), `surface.watch must include ${required}`);
    }
    assert.ok(
      out1.surface.watch.every((rel) => !rel.startsWith('..') && resolve(surfaceDir, rel).startsWith(surfaceDir)),
      `surface.watch entries must stay inside sidecar bucket: ${JSON.stringify(out1.surface.watch)}`,
    );
    assert.equal(existsSync(join(surfaceDir, 'head.json')), true, 'buildSurface must initialize sidecar head.json');

    const seenTokens = [];
    let changedSeq = 0;
    const stepWatch = (label) => {
      const tok = computeHostWatchToken(surfacePath);
      assert.notEqual(tok, '', `watchToken must be non-empty (${label})`);
      if (seenTokens.length > 0) {
        assert.notEqual(tok, seenTokens[seenTokens.length - 1], `watchToken must advance on ${label}`);
        changedSeq += 1;
      }
      seenTokens.push(tok);
    };

    stepWatch('initial surface');

    // 1. Model pushes replace suggestion -> watchToken advances
    const sugRes = await runCli(['suggest', docPath, '--json-stdin'], {
      stdin: JSON.stringify({
        suggestions: [{ kind: 'replace', anchor: { exact: 'Paragraph one.' }, replacement: 'Paragraph one revised.', reason: 'polish' }],
      }),
    });
    assert.equal(sugRes.code, 0, sugRes.stderr);
    stepWatch('suggest push');

    // 2. Submit a note from sidebar, then model claims task -> watchToken advances on each
    await runCli(['command', '--command-json', '--browser', '--root', dir], {
      stdin: JSON.stringify({ route: 'note_add', body: { text: 'Add summary', scope: 'doc' } }),
      env: { PLANNERS_SURFACE_FILE: surfacePath },
    });
    const subRes = await runCli(['command', '--command-json', '--browser', '--root', dir], {
      stdin: JSON.stringify({ route: 'note_submit', body: {} }),
      env: { PLANNERS_SURFACE_FILE: surfacePath },
    });
    const taskId = JSON.parse(subRes.stdout).task.id;
    stepWatch('note submit');

    const claimRes = await runCli(['tasks', surfacePath, '--take']);
    assert.equal(claimRes.code, 0, claimRes.stderr);
    stepWatch('task claim');

    // 3. Model completes task -> watchToken advances
    const doneRes = await runCli(['tasks', surfacePath, '--complete', taskId]);
    assert.equal(doneRes.code, 0, doneRes.stderr);
    stepWatch('task complete');

    // 4. Sidebar saves document -> head.json refreshes and watchToken advances
    const syncRes = await runCli(['command', '--command-json', '--browser', '--root', dir], {
      stdin: JSON.stringify({ route: 'sync', body: { content: '# Live Sidebar\n\nParagraph one saved.\n' } }),
      env: { PLANNERS_SURFACE_FILE: surfacePath },
    });
    assert.equal(syncRes.code, 0, syncRes.stderr);
    stepWatch('document save');

    // 5. Persistent --worker-stdio active in sidebar + external edit to doc.md -> head.json refreshes automatically
    worker = spawn(process.execPath, [CLI, 'command', '--worker-stdio', '--browser', '--root', dir], {
      cwd: ROOT,
      env: { ...process.env, PLANNERS_SURFACE_FILE: surfacePath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const waitFirstLine = new Promise((resLine, rejLine) => {
      let buf = '';
      const onData = (c) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          worker.stdout.off('data', onData);
          resLine(JSON.parse(buf.slice(0, nl)));
        }
      };
      worker.stdout.on('data', onData);
      worker.once('error', rejLine);
    });
    worker.stdin.write(`${JSON.stringify({ id: 'open-1', payload: { route: 'open' } })}\n`);
    const opened = await waitFirstLine;
    assert.equal(opened.receipt.ok, true);

    const tokenBeforeExternal = computeHostWatchToken(surfacePath);
    writeFileSync(docPath, '# Live Sidebar\n\nExternally edited on disk.\n', 'utf8');

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && computeHostWatchToken(surfacePath) === tokenBeforeExternal) {
      await new Promise((r) => setTimeout(r, 25));
    }
    stepWatch('external disk edit while worker_stdio active');
    assert.equal(changedSeq, 6);

    const head = JSON.parse(readFileSync(join(surfaceDir, 'head.json'), 'utf8'));
    assert.equal(head.contract, 'planners-note-head/1');
    worker.stdin.end();
    await new Promise((r) => worker.once('close', r));
    worker = null;
  } finally {
    if (worker && worker.exitCode === null) worker.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('suggest and tasks CLI manage suggestions and unified tasks without mutating .md', async () => {
  const initial = '# CLI Doc\n\nTarget sentence for testing.\n';
  const { dir, docPath } = makeTempDoc(initial);
  try {
    const s1 = await runCli(['surface', docPath, '--json']);
    const { surface_path: surfacePath } = JSON.parse(s1.stdout);

    const payload = JSON.stringify({
      suggestions: [
        { kind: 'replace', source: 'editor', anchor: { exact: 'Target sentence' }, replacement: 'Updated sentence', reason: 'clarity' },
        { kind: 'flag', source: 'editor', anchor: { exact: 'testing' }, reason: 'verify scope', verifyHint: 'check unit tests' },
      ],
    });
    const sugRes = await runCli(['suggest', docPath, '--json-stdin'], { stdin: payload });
    assert.equal(sugRes.code, 0, sugRes.stderr);
    const sugData = JSON.parse(sugRes.stdout);
    assert.equal(sugData.added.length, 2);
    // Pure .md untouched
    assert.equal(readFileSync(docPath, 'utf8'), initial);

    // Create a task via command --command-json (note_add + note_submit)
    const addNoteRes = await runCli(
      ['command', '--command-json', '--browser', '--root', dir],
      {
        stdin: JSON.stringify({ route: 'note_add', body: { text: 'Tighten paragraph', anchor: { exact: 'Target sentence' } } }),
        env: { PLANNERS_SURFACE_FILE: surfacePath },
      },
    );
    assert.equal(addNoteRes.code, 0, addNoteRes.stderr);
    const cmdRes = await runCli(
      ['command', '--command-json', '--browser', '--root', dir],
      {
        stdin: JSON.stringify({ route: 'note_submit', body: {} }),
        env: { PLANNERS_SURFACE_FILE: surfacePath },
      },
    );
    assert.equal(cmdRes.code, 0, cmdRes.stderr);
    const cmdOut = JSON.parse(cmdRes.stdout);
    assert.equal(cmdOut.ok, true);
    const taskId = cmdOut.task.id;

    // tasks CLI works with either docPath or surfacePath
    const list1 = JSON.parse((await runCli(['tasks', surfacePath])).stdout);
    assert.equal(list1.tasks.length, 1);
    const taken = JSON.parse((await runCli(['tasks', docPath, '--take'])).stdout);
    assert.equal(taken.task.id, taskId);
    assert.equal(taken.task.status, 'claimed');
    const done = JSON.parse((await runCli(['tasks', surfacePath, '--complete', taskId])).stdout);
    assert.equal(done.task.status, 'completed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('open followed by wait shares ambient ANTIGRAVITY_CONVERSATION_ID lease without 409, and unbound open + wait never flips to 409', async () => {
  // Part A: Ambient ANTIGRAVITY_CONVERSATION_ID (no --session, no --runtime)
  const { dir: dirA, docPath: docA } = makeTempDoc('# Agy Lease\n\nBody A.\n');
  let openChildA = null;
  let waitChildA = null;
  try {
    const agyEnv = { ...process.env, ANTIGRAVITY_CONVERSATION_ID: 'conv-agy-sync-01' };
    openChildA = spawn(process.execPath, [CLI, 'open', docA, '--port', '0', '--grace', '0'], {
      cwd: ROOT,
      env: agyEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const openInfoA = await new Promise((resInfo, rejInfo) => {
      let buf = '';
      openChildA.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) resInfo(JSON.parse(buf.slice(0, nl)));
      });
      openChildA.once('error', rejInfo);
    });
    assert.equal(openInfoA.ok, true);
    assert.equal(openInfoA.session_id, 'conv-agy-sync-01', 'open CLI must auto-bind ambient ANTIGRAVITY_CONVERSATION_ID');
    const hashIdx = openInfoA.url.indexOf('#session=');
    assert.ok(hashIdx !== -1, `open URL must carry #session= bind token when ambient session exists, got ${openInfoA.url}`);
    const bindToken = decodeURIComponent(openInfoA.url.slice(hashIdx + '#session='.length));

    // Immediately attach `wait` in the same ambient env (no --session)
    waitChildA = spawn(process.execPath, [CLI, 'wait', docA, '--timeout', '5000'], {
      cwd: ROOT,
      env: agyEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let waitStdoutA = '';
    waitChildA.stdout.on('data', (c) => { waitStdoutA += c.toString('utf8'); });
    const waitDoneA = new Promise((r) => waitChildA.once('close', (code) => r({ code, stdout: waitStdoutA })));
    // Browser with #session=<bindToken> sees active + waiter_online (NEVER superseded!) and writes with 200
    let leaseResA = null;
    const deadlineA = Date.now() + 3500;
    while (Date.now() < deadlineA) {
      leaseResA = await (await fetch(`${openInfoA.base_url}/api/lease?bind_token=${encodeURIComponent(bindToken)}`)).json();
      if (leaseResA?.lease?.waiter_online === true) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(leaseResA.lease.status, 'active');
    assert.equal(leaseResA.lease.waiter_online, true);

    const syncResA = await fetch(`${openInfoA.base_url}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: openInfoA.base_url },
      body: JSON.stringify({ content: '# Agy Lease\n\nBody A edited.\n', bind_token: bindToken }),
    });
    assert.equal(syncResA.status, 200, 'Browser must not receive 409 after ambient wait attaches');

    const addResA = await fetch(`${openInfoA.base_url}/api/note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: openInfoA.base_url },
      body: JSON.stringify({ text: 'Please expand', scope: 'doc', bind_token: bindToken }),
    });
    assert.equal(addResA.status, 200);
    const subResA = await fetch(`${openInfoA.base_url}/api/note/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: openInfoA.base_url },
      body: JSON.stringify({ bind_token: bindToken }),
    });
    assert.equal(subResA.status, 200);

    const wokeA = await waitDoneA;
    waitChildA = null;
    assert.equal(wokeA.code, 0);
    const wokeJsonA = JSON.parse(wokeA.stdout);
    assert.equal(wokeJsonA.event, 'task');
    assert.equal(wokeJsonA.session_id, 'conv-agy-sync-01');
  } finally {
    if (waitChildA && waitChildA.exitCode === null) waitChildA.kill('SIGTERM');
    if (openChildA && openChildA.exitCode === null) openChildA.kill('SIGTERM');
    rmSync(dirA, { recursive: true, force: true });
  }

  // Part B: Unbound free mode (no ANTIGRAVITY_CONVERSATION_ID, no --session) -> wait does NOT flip server to 409
  const { dir: dirB, docPath: docB } = makeTempDoc('# Unbound Free\n\nBody B.\n');
  let openChildB = null;
  let waitChildB = null;
  try {
    const cleanEnv = { ...process.env };
    delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID;
    openChildB = spawn(process.execPath, [CLI, 'open', docB, '--port', '0', '--grace', '0'], {
      cwd: ROOT,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const openInfoB = await new Promise((resInfo, rejInfo) => {
      let buf = '';
      openChildB.stdout.on('data', (c) => {
        buf += c.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) resInfo(JSON.parse(buf.slice(0, nl)));
      });
      openChildB.once('error', rejInfo);
    });
    assert.equal(openInfoB.ok, true);
    assert.equal(openInfoB.url, openInfoB.base_url, 'Unbound open URL has no #session= fragment');

    // Start unbound `wait` with no --session
    waitChildB = spawn(process.execPath, [CLI, 'wait', docB, '--timeout', '5000'], {
      cwd: ROOT,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let waitStdoutB = '';
    waitChildB.stdout.on('data', (c) => { waitStdoutB += c.toString('utf8'); });
    const waitDoneB = new Promise((r) => waitChildB.once('close', (code) => r({ code, stdout: waitStdoutB })));
    const presenceFileB = presencePathFor(docB);
    const deadlineB = Date.now() + 3500;
    while (Date.now() < deadlineB && !existsSync(presenceFileB)) {
      await new Promise((r) => setTimeout(r, 40));
    }

    const leaseResB = await (await fetch(`${openInfoB.base_url}/api/lease`)).json();
    assert.equal(leaseResB.lease.bound, false, 'Unbound wait must not flip lease.bound to true');
    assert.equal(leaseResB.lease.requires_token, false, 'Unbound wait must not flip requires_token to true');

    // Unbound browser (no bind_token) MUST succeed with 200 on sync & note submit, NEVER 409!
    const syncResB = await fetch(`${openInfoB.base_url}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: openInfoB.base_url },
      body: JSON.stringify({ content: '# Unbound Free\n\nBody B edited.\n' }),
    });
    assert.equal(syncResB.status, 200, 'Unbound sync must not be rejected with 409 while unbound wait is active');

    const addResB = await fetch(`${openInfoB.base_url}/api/note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: openInfoB.base_url },
      body: JSON.stringify({ text: 'Unbound note', scope: 'doc' }),
    });
    assert.equal(addResB.status, 200);
    const subResB = await fetch(`${openInfoB.base_url}/api/note/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: openInfoB.base_url },
      body: JSON.stringify({}),
    });
    assert.equal(subResB.status, 200);

    const wokeB = await waitDoneB;
    waitChildB = null;
    assert.equal(wokeB.code, 0);
    const wokeJsonB = JSON.parse(wokeB.stdout);
    assert.equal(wokeJsonB.event, 'task');
  } finally {
    if (waitChildB && waitChildB.exitCode === null) waitChildB.kill('SIGTERM');
    if (openChildB && openChildB.exitCode === null) openChildB.kill('SIGTERM');
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('wait wakes via fs.watch in milliseconds on task dispatch and exits superseded on takeover', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    // Case 1: exit superseded on takeover (attach close listener BEFORE triggering takeover)
    const waitChild = spawn(process.execPath, [CLI, 'wait', docPath, '--session', 'wait-sess-1', '--timeout', '4000'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let waitStdout = '';
    waitChild.stdout.on('data', (c) => { waitStdout += c; });
    const supOutPromise = new Promise((resolve) => {
      waitChild.on('close', (code) => resolve({ code, stdout: waitStdout }));
    });

    // Wait briefly for waiter to acquire lease & start watcher
    await new Promise((r) => setTimeout(r, 150));

    const t0 = Date.now();
    // Surface acquires dsh lease and supersedes wait-sess-1
    await runCli(['surface', docPath, '--json']);
    const supOut = await supOutPromise;
    assert.equal(supOut.code, 0);
    const supJson = JSON.parse(supOut.stdout);
    assert.equal(supJson.event, 'superseded');
    assert.ok(Date.now() - t0 < 2000);

    // Case 2: wake in < 1000ms on task arrival (well under 5000ms fallback)
    const waitChild2 = spawn(process.execPath, [CLI, 'wait', docPath, '--session', 'wait-sess-2', '--timeout', '6000'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let waitStdout2 = '';
    waitChild2.stdout.on('data', (c) => { waitStdout2 += c; });
    const wakeOutPromise = new Promise((resolve) => {
      waitChild2.on('close', (code) => resolve({ code, stdout: waitStdout2 }));
    });
    await new Promise((r) => setTimeout(r, 150));

    const { addNote, submitNotes } = await import('../scripts/lib/review-queue.mjs');
    const tWakeStart = Date.now();
    await addNote(docPath, { text: 'Urgent edit', scope: 'doc' });
    await submitNotes(docPath, { sessionId: 'wait-sess-2' });

    const wakeOut = await wakeOutPromise;
    const elapsed = Date.now() - tWakeStart;
    assert.equal(wakeOut.code, 0);
    const wakeJson = JSON.parse(wakeOut.stdout);
    assert.equal(wakeJson.event, 'task');
    assert.equal(wakeJson.task.kind, 'notes');
    assert.ok(elapsed < 1000, `Expected fast fs.watch wake (<1000ms), got ${elapsed}ms`);

    // Case 3 (CE-12 CLI): offline unbound task created BEFORE wait is adopted on wait + tasks --take,
    // while a foreign-session task stays isolated
    await addNote(docPath, { text: 'Foreign task', scope: 'doc' });
    const foreignSub = await submitNotes(docPath, { sessionId: 'sess-foreign-cli' });
    await addNote(docPath, { text: 'Offline unbound task', scope: 'doc' });
    const offlineSub = await submitNotes(docPath, { sessionId: null });
    await new Promise((r) => setTimeout(r, 30));

    const waitOffline = await runCli(['wait', docPath, '--session', 'wait-sess-3', '--timeout', '3000']);
    assert.equal(waitOffline.code, 0, waitOffline.stderr);
    const offlineWake = JSON.parse(waitOffline.stdout);
    assert.equal(offlineWake.event, 'task');
    assert.equal(offlineWake.task.id, offlineSub.task.id);
    assert.equal(offlineWake.task.session_id, 'wait-sess-3');

    // `tasks --take` (without --session) respects active bound lease wait-sess-3,
    // claims adopted task, and does NOT steal foreignSub
    const taken1 = JSON.parse((await runCli(['tasks', docPath, '--take'])).stdout);
    assert.equal(taken1.task?.id, offlineSub.task.id);
    assert.equal(taken1.task?.session_id, 'wait-sess-3');
    const taken2 = JSON.parse((await runCli(['tasks', docPath, '--take'])).stdout);
    assert.equal(taken2.task, null, 'tasks --take must not steal foreign-session task');
    const takenForeign = JSON.parse((await runCli(['tasks', docPath, '--take', '--session', 'sess-foreign-cli'])).stdout);
    assert.equal(takenForeign.task?.id, foreignSub.task.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('command --worker-stdio processes multiple NDJSON commands persistently and enforces browser identity', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    const sRes = await runCli(['surface', docPath, '--json']);
    const { surface_path: surfacePath } = JSON.parse(sRes.stdout);

    const worker = spawn(process.execPath, [CLI, 'command', '--worker-stdio', '--browser', '--root', dir], {
      cwd: ROOT,
      env: { ...process.env, PLANNERS_SURFACE_FILE: surfacePath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = [];
    let buf = '';
    const waiters = [];
    worker.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        lines.push(parsed);
        const w = waiters.shift();
        if (w) w(parsed);
      }
    });

    const send = (obj) => new Promise((resolve) => {
      waiters.push(resolve);
      worker.stdin.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`);
    });

    // 1. open
    const rOpen = await send({ id: '1', payload: { route: 'open' } });
    assert.equal(rOpen.id, '1');
    assert.equal(rOpen.receipt.ok, true);
    assert.ok(rOpen.receipt.sha256);

    // 2. model-only route blocked from browser worker
    const rClaim = await send({ id: '2', payload: { route: 'claim', body: { task_id: 't_1' } } });
    assert.equal(rClaim.id, '2');
    assert.equal(rClaim.receipt.ok, false);
    assert.equal(rClaim.receipt.code, 'command_operation');

    // 3. invalid JSON line doesn't crash worker
    const rBad = await send('{bad-json');
    assert.equal(rBad.receipt.ok, false);
    assert.equal(rBad.receipt.code, 'command_shape');

    // 4. sync edits pure .md cleanly
    const rSync = await send({
      id: '3',
      payload: {
        route: 'sync',
        body: { content: '# CLI Doc\n\nUpdated via worker.\n', base_sha256: rOpen.receipt.sha256 },
      },
    });
    assert.equal(rSync.id, '3');
    assert.equal(rSync.receipt.ok, true);
    assert.equal(readFileSync(docPath, 'utf8'), '# CLI Doc\n\nUpdated via worker.\n');

    // 5. escaping / invalid msg.surface overrides are rejected
    const outsideDir = mkdtempSync(join(tmpdir(), 'planners-note-outside-'));
    try {
      const rOutsideBase = await send({
        id: '4',
        surface: { base: outsideDir, projectRoot: dir },
        payload: { route: 'open' },
      });
      assert.equal(rOutsideBase.id, '4');
      assert.equal(rOutsideBase.receipt.ok, false);
      assert.equal(rOutsideBase.receipt.code, 'command_project_root');

      const rTraversal = await send({
        id: '5',
        surface: { base: join(dir, '..', outsideDir.split('/').pop()), projectRoot: dir },
        payload: { route: 'open' },
      });
      assert.equal(rTraversal.id, '5');
      assert.equal(rTraversal.receipt.ok, false);
      assert.equal(rTraversal.receipt.code, 'command_project_root');

      const rMissingBase = await send({
        id: '6',
        surface: { base: join(dir, 'nonexistent-surface-dir'), projectRoot: dir },
        payload: { route: 'open' },
      });
      assert.equal(rMissingBase.id, '6');
      assert.equal(rMissingBase.receipt.ok, false);
      assert.equal(rMissingBase.receipt.code, 'doc_binding_missing');

      const rRootEscape = await send({
        id: '7',
        surface: { base: outsideDir, projectRoot: outsideDir },
        payload: { route: 'open' },
      });
      assert.equal(rRootEscape.id, '7');
      assert.equal(rRootEscape.receipt.ok, false);
      assert.equal(rRootEscape.receipt.code, 'command_project_root');

      const { dirname } = await import('node:path');
      const rValidOverride = await send({
        id: '8',
        surface: { base: dirname(surfacePath), projectRoot: dir },
        payload: { route: 'open' },
      });
      assert.equal(rValidOverride.id, '8');
      assert.equal(rValidOverride.receipt.ok, true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 6. close stdin -> worker exits cleanly with 0
    worker.stdin.end();
    const exitCode = await new Promise((resolve) => worker.on('close', resolve));
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planners-note --help and subcommand --help print tailored usage and exit 0', async () => {
  const top = await runCli(['--help']);
  assert.equal(top.code, 0);
  assert.ok(top.stdout.includes('Planners-note CLI'));

  const sugHelp = await runCli(['suggest', '--help']);
  assert.equal(sugHelp.code, 0);
  assert.ok(sugHelp.stdout.includes('--json-stdin'));
  assert.ok(sugHelp.stdout.includes('"verifyHint"'));

  const tasksHelp = await runCli(['tasks', '--help']);
  assert.equal(tasksHelp.code, 0);
  assert.ok(tasksHelp.stdout.includes('--complete <id>'));
  assert.ok(tasksHelp.stdout.includes('flag_verify'));
});

test('CLI executes --help, suggest, and tasks when invoked through a symlinked package path', async () => {
  const linkDir = mkdtempSync(join(tmpdir(), 'planners-note-symlink-'));
  const initial = '# Symlink Doc\n\nOriginal sentence for symlink check.\n';
  const { dir: docDir, docPath } = makeTempDoc(initial);
  try {
    const symlinkRoot = join(linkDir, 'planners-note');
    symlinkSync(ROOT, symlinkRoot, 'dir');
    const symlinkCli = join(symlinkRoot, 'scripts', 'planners-note.mjs');

    // 1. --help through symlink path
    const helpRes = await runCli(['--help'], { cliPath: symlinkCli });
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.ok(helpRes.stdout.includes('Planners-note CLI'), `Expected usage stdout, got: ${JSON.stringify(helpRes.stdout)}`);
    for (const sub of ['open', 'surface', 'wait', 'suggest', 'tasks', 'validate-assets', 'command']) {
      assert.ok(helpRes.stdout.includes(sub), `Missing subcommand ${sub} via symlink --help`);
    }

    // 2. suggest through symlink path
    const payload = JSON.stringify({
      suggestions: [
        {
          kind: 'replace',
          source: 'editor',
          anchor: { exact: 'Original sentence' },
          replacement: 'Revised sentence',
          reason: 'symlink regression test',
        },
      ],
    });
    const sugRes = await runCli(['suggest', docPath, '--json-stdin'], {
      cliPath: symlinkCli,
      stdin: payload,
    });
    assert.equal(sugRes.code, 0, sugRes.stderr);
    assert.ok(sugRes.stdout.trim().length > 0, 'Expected non-empty JSON output from suggest via symlink');
    const sugJson = JSON.parse(sugRes.stdout);
    assert.equal(sugJson.ok, true);
    assert.equal(sugJson.added.length, 1);
    assert.equal(readFileSync(docPath, 'utf8'), initial);

    // 3. tasks through symlink path
    const tasksRes = await runCli(['tasks', docPath], { cliPath: symlinkCli });
    assert.equal(tasksRes.code, 0, tasksRes.stderr);
    assert.ok(tasksRes.stdout.trim().length > 0, 'Expected non-empty JSON output from tasks via symlink');
    const tasksJson = JSON.parse(tasksRes.stdout);
    assert.equal(tasksJson.ok, true);
    assert.ok(Array.isArray(tasksJson.tasks));

    // 4. Unknown subcommand exits 2 instead of silently exiting 0
    const badRes = await runCli(['no-such-subcommand'], { cliPath: symlinkCli });
    assert.equal(badRes.code, 2);
    assert.ok(badRes.stderr.includes('Unknown subcommand'));
  } finally {
    rmSync(linkDir, { recursive: true, force: true });
    rmSync(docDir, { recursive: true, force: true });
  }
});

test('importing planners-note.mjs as an ES module does not trigger CLI execution', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'planners-note-esm-import-'));
  try {
    const symlinkRoot = join(tempDir, 'planners-note');
    symlinkSync(ROOT, symlinkRoot, 'dir');
    const symlinkCliUrl = pathToFileURL(join(symlinkRoot, 'scripts', 'planners-note.mjs')).href;
    const realCliUrl = pathToFileURL(CLI).href;

    // Case 1: imported by another script invoked with CLI-like args (`--help`)
    const importerScript = join(tempDir, 'importer.mjs');
    writeFileSync(
      importerScript,
      `import { COMMAND_BACKEND } from ${JSON.stringify(symlinkCliUrl)};\nprocess.stdout.write('IMPORTED:' + COMMAND_BACKEND + '\\n');\n`,
      'utf8',
    );
    const scriptRes = await runCli(['--help'], { cliPath: importerScript });
    assert.equal(scriptRes.code, 0, scriptRes.stderr);
    assert.equal(scriptRes.stdout.trim(), 'IMPORTED:planners-note/1');

    // Case 2: imported from node -e (where process.argv[1] is undefined)
    const evalRes = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', `import { COMMAND_BACKEND } from ${JSON.stringify(realCliUrl)}; process.stdout.write('EVAL:' + COMMAND_BACKEND + '\\n');`],
        { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(evalRes.code, 0, evalRes.stderr);
    assert.equal(evalRes.stdout.trim(), 'EVAL:planners-note/1');

    // Case 3: nonexistent process.argv[1] does not throw during module load
    const missingArgvRes = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `process.argv[1] = ${JSON.stringify(join(tempDir, 'does-not-exist.mjs'))}; const mod = await import(${JSON.stringify(realCliUrl)}); process.stdout.write('MISSING:' + mod.COMMAND_BACKEND + '\\n');`,
        ],
        { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(missingArgvRes.code, 0, missingArgvRes.stderr);
    assert.equal(missingArgvRes.stdout.trim(), 'MISSING:planners-note/1');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
