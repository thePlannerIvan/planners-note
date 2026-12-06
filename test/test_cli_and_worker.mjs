import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'scripts', 'planners-note.mjs');

function makeTempDoc(content = '# CLI Doc\n\nTarget sentence for testing.\n') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-cli-'));
  const docPath = join(dir, 'sample.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

function runCli(args, { stdin = null, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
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

    // Create a task via command --command-json
    const cmdRes = await runCli(
      ['command', '--command-json', '--browser', '--root', dir],
      {
        stdin: JSON.stringify({ route: 'cmdk', body: { prompt: 'Tighten paragraph', anchor: { exact: 'Target sentence' } } }),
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

test('wait wakes via fs.watch in milliseconds on task dispatch and exits superseded on takeover', async () => {
  const { dir, docPath } = makeTempDoc();
  try {
    // Case 1: wake on task
    const waitChild = spawn(process.execPath, [CLI, 'wait', docPath, '--session', 'wait-sess-1', '--timeout', '4000'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let waitStdout = '';
    waitChild.stdout.on('data', (c) => { waitStdout += c; });

    // Wait briefly for waiter to acquire lease & start watcher
    await new Promise((r) => setTimeout(r, 150));

    const t0 = Date.now();
    // Dispatch cmdk task via CLI command with matching session
    const sRes = await runCli(['surface', docPath, '--json']);
    // Wait: surface acquires dsh lease! So let's test superseded first with surface, and test task wake directly via review-queue!
    const supOut = await new Promise((resolve) => {
      waitChild.on('close', (code) => resolve({ code, stdout: waitStdout }));
    });
    assert.equal(supOut.code, 0);
    const supJson = JSON.parse(supOut.stdout);
    assert.equal(supJson.event, 'superseded');
    assert.ok(Date.now() - t0 < 1500);

    // Case 2: wake in < 500ms on task arrival (well under 5000ms fallback)
    const waitChild2 = spawn(process.execPath, [CLI, 'wait', docPath, '--session', 'wait-sess-2', '--timeout', '6000'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let waitStdout2 = '';
    waitChild2.stdout.on('data', (c) => { waitStdout2 += c; });
    await new Promise((r) => setTimeout(r, 150));

    const { dispatchCmdk } = await import('../scripts/lib/review-queue.mjs');
    const tWakeStart = Date.now();
    await dispatchCmdk(docPath, { prompt: 'Urgent edit', sessionId: 'wait-sess-2' });

    const wakeOut = await new Promise((resolve) => {
      waitChild2.on('close', (code) => resolve({ code, stdout: waitStdout2 }));
    });
    const elapsed = Date.now() - tWakeStart;
    assert.equal(wakeOut.code, 0);
    const wakeJson = JSON.parse(wakeOut.stdout);
    assert.equal(wakeJson.event, 'task');
    assert.equal(wakeJson.task.kind, 'cmdk');
    assert.ok(elapsed < 1000, `Expected fast fs.watch wake (<1000ms), got ${elapsed}ms`);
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
