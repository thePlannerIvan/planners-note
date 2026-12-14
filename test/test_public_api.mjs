import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as api from '../scripts/api.mjs';
import { addNote, dispatchFlags, listNotes, submitNotes } from '../scripts/lib/collab-queue.mjs';
import { stateDirFor } from '../scripts/lib/doc-io.mjs';
import { decideSuggestion, suggestionsPathFor } from '../scripts/lib/suggestions-store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPTS_DIR = join(ROOT, 'scripts');
const API_PATH = join(SCRIPTS_DIR, 'api.mjs');
const CLI_PATH = join(SCRIPTS_DIR, 'planners-note.mjs');

const EXPECTED_PUBLIC_API_EXPORTS = [
  'buildSurface',
  'cancelTask',
  'captureAnchor',
  'claimTask',
  'completeTask',
  'dismissFlags',
  'listSuggestions',
  'listTasks',
  'maskInlineCodeSpans',
  'parseDocument',
  'pushSuggestions',
  'releaseTask',
  'resolveAmbientSession',
  'resolveAnchor',
  'startServer',
  'takeNextTask',
  'waitForTask',
];

function makeTempDoc(content = '# Title\n\nFirst sentence with typo teh.\n\nSecond claim 42% growth.\n', name = 'doc.md') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-api-'));
  const docPath = join(dir, name);
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

function runCli(args, { stdin = null, env = {}, cliPath = CLI_PATH } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => done({ code, stdout, stderr }));
    if (stdin !== null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

function collectMjsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out.sort();
}

function parseRelativeImports(filePath) {
  const src = readFileSync(filePath, 'utf8');
  const specifiers = [];
  for (const match of src.matchAll(/\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
    specifiers.push(resolve(dirname(filePath), match[1]));
  }
  return specifiers;
}

function normalizeSuggestionForParity(s) {
  return {
    id: s.id,
    kind: s.kind,
    source: s.source,
    anchor: s.anchor,
    replacement: s.replacement,
    reason: s.reason,
    detail: s.detail,
    severity: s.severity,
    status: s.status,
    resolved: s.resolved,
  };
}

test('public ESM API seam exports ONLY the documented high-level domain operations with zero CLI side effects', async () => {
  assert.equal(existsSync(API_PATH), true, 'scripts/api.mjs must exist');
  const actualExports = Object.keys(api).sort();

  assert.deepEqual(
    actualExports,
    EXPECTED_PUBLIC_API_EXPORTS,
    'scripts/api.mjs must export ONLY the exact documented high-level domain operations',
  );
  for (const name of EXPECTED_PUBLIC_API_EXPORTS) {
    assert.equal(typeof api[name], 'function', `scripts/api.mjs export "${name}" must be a function`);
  }

  // Verify importing scripts/api.mjs via symlink from a script invoked with --help triggers zero CLI side effects
  const tempDir = mkdtempSync(join(tmpdir(), 'planners-note-api-import-'));
  try {
    const symlinkRoot = join(tempDir, 'planners-note');
    symlinkSync(ROOT, symlinkRoot, 'dir');
    const symlinkApiUrl = pathToFileURL(join(symlinkRoot, 'scripts', 'api.mjs')).href;
    const importer = join(tempDir, 'importer.mjs');
    writeFileSync(
      importer,
      `const mod = await import(${JSON.stringify(symlinkApiUrl)});\nprocess.stdout.write(JSON.stringify(Object.keys(mod).sort()));\n`,
      'utf8',
    );
    const res = await runCli(['--help'], { cliPath: importer });
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), EXPECTED_PUBLIC_API_EXPORTS);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('decomposed backend modules form a strict acyclic DAG with zero circular dependencies and direct domain imports', () => {
  const requiredModules = [
    'scripts/api.mjs',
    'scripts/planners-note.mjs',
    'scripts/lib/sidecar-store.mjs',
    'scripts/lib/doc-sync.mjs',
    'scripts/lib/suggestions-store.mjs',
    'scripts/lib/collab-queue.mjs',
    'scripts/lib/surface.mjs',
    'scripts/lib/command-worker.mjs',
  ];
  for (const rel of requiredModules) {
    assert.equal(existsSync(join(ROOT, rel)), true, `Expected decomposed module ${rel} to exist`);
  }

  const allFiles = collectMjsFiles(SCRIPTS_DIR);
  const graph = new Map();
  for (const file of allFiles) {
    graph.set(file, parseRelativeImports(file));
  }

  // Verify zero circular dependencies via 3-color DFS
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map(allFiles.map((f) => [f, WHITE]));
  const stack = [];
  const cycles = [];

  const dfs = (node) => {
    color.set(node, GRAY);
    stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      assert.equal(existsSync(dep), true, `Broken relative import ${dep} from ${node}`);
      const st = color.get(dep);
      if (st === GRAY) {
        cycles.push([...stack.slice(stack.indexOf(dep)), dep]);
      } else if (st === WHITE) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  };

  for (const file of allFiles) {
    if (color.get(file) === WHITE) dfs(file);
  }
  assert.deepEqual(cycles, [], `Circular dependencies detected in scripts/: ${JSON.stringify(cycles)}`);

  // Verify dead review-queue.mjs compatibility barrel has been retired and deleted
  const barrelPath = join(SCRIPTS_DIR, 'lib', 'review-queue.mjs');
  assert.equal(existsSync(barrelPath), false, 'Dead review-queue.mjs barrel must be deleted');
});

test('public ESM API markdown & anchoring helpers parse, mask inline code, capture, and re-resolve anchors', () => {
  const md = [
    '---',
    'title: Parity Check',
    '---',
    '',
    '# Chapter One',
    '',
    'Use `const x = "teh"` literally, but fix teh prose word here.',
    '',
    '```js',
    '# Not a heading',
    '```',
    '',
  ].join('\n');

  const parsed = api.parseDocument(md);
  assert.equal(parsed.frontmatter.title, 'Parity Check');
  assert.equal(parsed.outline.length, 1);
  assert.equal(parsed.outline[0].text, 'Chapter One');

  const line = 'Use `const x = "teh"` literally, but fix teh prose word here.';
  const masked = api.maskInlineCodeSpans(line, '\0');
  assert.equal(masked.length, line.length);
  assert.equal(masked.indexOf('teh'), line.lastIndexOf('teh'));

  const target = 'fix teh prose word';
  const from = md.indexOf(target);
  const anchor = api.captureAnchor(md, from, from + target.length, parsed);
  assert.deepEqual(anchor.headingPath, ['Chapter One']);
  assert.equal(anchor.exact, target);

  const shifted = `${'\n'.repeat(30)}${md}`;
  const res = api.resolveAnchor(shifted, anchor);
  assert.equal(res.status, 'resolved');
  assert.equal(shifted.slice(res.from, res.to), target);
});

test('pushSuggestions, listSuggestions, and dismissFlags match CLI suggest 100% and enforce artifact & pure .md invariance internally', async () => {
  const initial = '# Parity Doc\n\nAlpha typo teh here.\n\nClaim 99% growth.\n\nDiagram slot.\n';
  const esmDoc = makeTempDoc(initial);
  const cliDoc = makeTempDoc(initial);
  try {
    // Build lightweight DSH surfaces on both twin docs to verify Mermaid suggest leaves HTML untouched identically
    const esmSurf = await api.buildSurface({ docPath: esmDoc.docPath });
    const cliSurf = await runCli(['surface', cliDoc.docPath, '--json']);
    assert.equal(cliSurf.code, 0, cliSurf.stderr);
    const esmHtmlBefore = readFileSync(esmSurf.entry_path, 'utf8');

    const payload = {
      suggestions: [
        {
          id: 'rep-1',
          kind: 'replace',
          source: 'editor',
          exact: 'teh',
          replacement: 'the',
          reason: 'spelling',
          severity: 'high',
        },
        {
          id: 'flg-1',
          kind: 'flag',
          source: 'custom-review',
          exact: '99% growth',
          reason: 'verify figure',
          detail: 'check annual report',
          severity: 'medium',
        },
      ],
    };

    const esmPush = await api.pushSuggestions(esmDoc.docPath, payload);
    const cliPushRes = await runCli(['suggest', cliDoc.docPath, '--json-stdin'], {
      stdin: JSON.stringify(payload),
    });
    assert.equal(cliPushRes.code, 0, cliPushRes.stderr);
    const cliPush = JSON.parse(cliPushRes.stdout);

    assert.equal(esmPush.ok, true);
    assert.equal(cliPush.ok, true);
    assert.equal(esmPush.status, 'ok');
    assert.equal(cliPush.status, 'ok');
    assert.equal(esmPush.partial, false);
    assert.equal(cliPush.partial, false);
    assert.equal('suggestions' in esmPush, false, 'pushSuggestions receipt must omit historical suggestions[]');
    assert.equal('suggestions' in cliPush, false, 'CLI suggest receipt must omit historical suggestions[]');
    assert.deepEqual(
      esmPush.added.map(normalizeSuggestionForParity),
      cliPush.added.map(normalizeSuggestionForParity),
    );
    assert.equal(esmPush.added[0].resolved?.status, 'resolved');
    assert.equal(esmPush.added[0].resolved?.tier, 1);
    assert.equal(esmPush.added[1].detail, 'check annual report');
    assert.equal('verifyHint' in esmPush.added[1], false);
    assert.equal('mermaid_upgraded' in esmPush, false);
    assert.equal('mermaid_upgraded' in cliPush, false);

    // Pure disk `.md` invariance & valid JSON artifact written on disk
    assert.equal(readFileSync(esmDoc.docPath, 'utf8'), initial);
    assert.equal(readFileSync(cliDoc.docPath, 'utf8'), initial);
    const onDiskStore = JSON.parse(readFileSync(suggestionsPathFor(esmDoc.docPath), 'utf8'));
    assert.equal(onDiskStore.suggestions.length, 2);

    // Mermaid replace parity: neither api.pushSuggestions nor CLI suggest rebuilds HTML or emits mermaid_upgraded
    const mmdPayload = {
      suggestions: [
        {
          id: 'rep-mmd',
          kind: 'replace',
          source: 'agent',
          exact: 'Diagram slot.',
          replacement: '```mermaid\nflowchart LR\n  A-->B\n```',
          reason: 'diagram',
        },
      ],
    };
    const esmMmd = await api.pushSuggestions(esmDoc.docPath, mmdPayload);
    const cliMmdRes = await runCli(['suggest', cliDoc.docPath, '--json-stdin'], {
      stdin: JSON.stringify(mmdPayload),
    });
    assert.equal(cliMmdRes.code, 0, cliMmdRes.stderr);
    const cliMmd = JSON.parse(cliMmdRes.stdout);
    assert.equal('mermaid_upgraded' in esmMmd, false);
    assert.equal('mermaid_upgraded' in cliMmd, false);
    assert.equal(readFileSync(esmSurf.entry_path, 'utf8'), esmHtmlBefore);

    // dismissFlags parity with CLI `suggest --dismiss <flag-id>`
    const esmDismiss = await api.dismissFlags(esmDoc.docPath, ['flg-1']);
    const cliDismissRes = await runCli(['suggest', cliDoc.docPath, '--dismiss', 'flg-1']);
    assert.equal(cliDismissRes.code, 0, cliDismissRes.stderr);
    const cliDismiss = JSON.parse(cliDismissRes.stdout);
    assert.equal(esmDismiss.ok, true);
    assert.equal(esmDismiss.status, 'ok');
    assert.deepEqual(esmDismiss.dismissed, ['flg-1']);
    assert.deepEqual(cliDismiss.dismissed, ['flg-1']);
    assert.equal('suggestions' in esmDismiss, false);
    assert.equal('suggestions' in cliDismiss, false);

    const esmList = await api.listSuggestions(esmDoc.docPath);
    const cliList = await api.listSuggestions(cliDoc.docPath);
    assert.equal(esmList.ok, true);
    assert.deepEqual(
      esmList.suggestions.map(normalizeSuggestionForParity),
      cliList.suggestions.map(normalizeSuggestionForParity),
    );
    assert.equal(esmList.suggestions.find((s) => s.id === 'flg-1')?.status, 'dismissed');
    assert.equal(readFileSync(esmDoc.docPath, 'utf8'), initial);

    // dismissFlags error guards: empty ids throws suggest_request; invalid/missing ids return rejected receipt matching CLI exit 1
    await assert.rejects(() => api.dismissFlags(esmDoc.docPath, []), { code: 'suggest_request' });
    const nonFlagDismiss = await api.dismissFlags(esmDoc.docPath, ['rep-1']);
    const cliNonFlagDismiss = await runCli(['suggest', cliDoc.docPath, '--dismiss', 'rep-1']);
    assert.equal(cliNonFlagDismiss.code, 1);
    assert.equal(nonFlagDismiss.ok, false);
    assert.equal(nonFlagDismiss.status, 'rejected');
    assert.equal(nonFlagDismiss.rejected[0]?.code, 'suggest_kind');
    assert.equal(JSON.parse(cliNonFlagDismiss.stdout).rejected[0]?.code, 'suggest_kind');

    const missingDismiss = await api.dismissFlags(esmDoc.docPath, ['nonexistent']);
    assert.equal(missingDismiss.ok, false);
    assert.equal(missingDismiss.status, 'rejected');
    assert.equal(missingDismiss.rejected[0]?.code, 'suggest_missing');

    // Programmatic ESM { from, to } offset positioning parity
    const slotFrom = initial.indexOf('Diagram slot.');
    const slotTo = slotFrom + 'Diagram slot.'.length;
    const offRes = await api.pushSuggestions(esmDoc.docPath, [{
      id: 'rep-off',
      from: slotFrom,
      to: slotTo,
      exact: 'Diagram slot.',
      replacement: 'Positioned via offsets.',
      reason: 'programmatic offset test',
    }]);
    assert.equal(offRes.ok, true);
    assert.equal(offRes.added[0].resolved.from, slotFrom);
    assert.equal(offRes.added[0].resolved.to, slotTo);
  } finally {
    rmSync(esmDoc.dir, { recursive: true, force: true });
    rmSync(cliDoc.dir, { recursive: true, force: true });
  }
});

test('buildSurface matches CLI surface --json 100% and enforces artifact integrity & pure .md invariance internally', async () => {
  const initial = '---\ntitle: Surface Parity\n---\n\n# Heading\n\nPlain body paragraph.\n';
  const esmDoc = makeTempDoc(initial);
  const cliDoc = makeTempDoc(initial);
  try {
    const esmOut1 = await api.buildSurface({ docPath: esmDoc.docPath });
    const cliRes1 = await runCli(['surface', cliDoc.docPath, '--json']);
    assert.equal(cliRes1.code, 0, cliRes1.stderr);
    const cliOut1 = JSON.parse(cliRes1.stdout);

    assert.equal(esmOut1.ok, true);
    assert.equal(esmOut1.hash_skipped, false);
    assert.equal(cliOut1.hash_skipped, false);
    assert.equal('mermaid_inlined' in esmOut1, false);
    assert.equal('mermaid_inlined' in cliOut1, false);
    assert.deepEqual(
      Object.keys(JSON.parse(readFileSync(esmOut1.binding_path, 'utf8'))).sort(),
      ['contract', 'doc'],
    );
    assert.equal(esmOut1.surface.contract_version, cliOut1.surface.contract_version);
    assert.equal(esmOut1.surface.title, cliOut1.surface.title);
    assert.deepEqual(esmOut1.surface.watch, cliOut1.surface.watch);
    assert.equal(esmOut1.surface.command_backend, cliOut1.surface.command_backend);
    assert.deepEqual(esmOut1.surface.capabilities, cliOut1.surface.capabilities);

    // Second build skips unchanged HTML identically on both paths
    const esmOut2 = await api.buildSurface(esmDoc.docPath);
    const cliRes2 = await runCli(['surface', cliDoc.docPath, '--json']);
    assert.equal(cliRes2.code, 0, cliRes2.stderr);
    const cliOut2 = JSON.parse(cliRes2.stdout);
    assert.equal(esmOut2.hash_skipped, true);
    assert.equal(cliOut2.hash_skipped, true);

    // Self-heals truncated index.html and enforces valid HTML/JSON + pure .md
    writeFileSync(esmOut2.entry_path, '<html>broken', 'utf8');
    const esmHealed = await api.buildSurface({ docPath: esmDoc.docPath });
    assert.equal(esmHealed.hash_skipped, false);
    assert.ok(readFileSync(esmHealed.entry_path, 'utf8').includes('</html>'));
    assert.equal(JSON.parse(readFileSync(esmHealed.binding_path, 'utf8')).contract, 'planners-note-surface/1');
    assert.equal(JSON.parse(readFileSync(esmHealed.surface_path, 'utf8')).command_backend, 'planners-note/1');
    assert.equal(readFileSync(esmDoc.docPath, 'utf8'), initial);
  } finally {
    rmSync(esmDoc.dir, { recursive: true, force: true });
    rmSync(cliDoc.dir, { recursive: true, force: true });
  }
});

test('listTasks, takeNextTask, claimTask, and completeTask match CLI tasks on both <doc.md> and <review-surface.json>', async () => {
  const initial = '# Tasks Parity\n\nTarget paragraph for annotation.\n\nSuspect claim 77%.\n';
  const esmDoc = makeTempDoc(initial);
  const cliDoc = makeTempDoc(initial);
  try {
    const esmSurf = await api.buildSurface({ docPath: esmDoc.docPath });
    const cliSurf = await api.buildSurface({ docPath: cliDoc.docPath });

    // Seed identical notes task + flag_verify task on both twin docs
    for (const docPath of [esmDoc.docPath, cliDoc.docPath]) {
      await addNote(docPath, { text: 'Tighten wording', scope: 'doc' });
      await submitNotes(docPath, { sessionId: null });
      await api.pushSuggestions(docPath, [{
        id: 'flag-77',
        kind: 'flag',
        source: 'editor',
        exact: 'Suspect claim 77%.',
        reason: 'check stat',
        detail: 'look up Q4 filing',
      }]);
      await decideSuggestion(docPath, { id: 'flag-77', decision: 'check' });
      await dispatchFlags(docPath, { sessionId: null });
    }

    // 1. listTasks via review-surface.json matches CLI `tasks <review-surface.json>`
    const esmListed = await api.listTasks(esmSurf.surface_path, { status: 'pending' });
    const cliListRes = await runCli(['tasks', cliSurf.surface_path, '--status', 'pending']);
    assert.equal(cliListRes.code, 0, cliListRes.stderr);
    const cliListed = JSON.parse(cliListRes.stdout);
    assert.equal(esmListed.ok, true);
    assert.equal(esmListed.tasks.length, 2);
    assert.equal(cliListed.tasks.length, 2);
    assert.deepEqual(
      esmListed.tasks.map((t) => ({ kind: t.kind, status: t.status, text: t.text })),
      cliListed.tasks.map((t) => ({ kind: t.kind, status: t.status, text: t.text })),
    );

    // 2. takeNextTask adopts offline unbound task identically
    const esmTaken = await api.takeNextTask(esmSurf.surface_path, { sessionId: 'sess-parity' });
    const cliTakeRes = await runCli(['tasks', cliSurf.surface_path, '--take', '--session', 'sess-parity']);
    assert.equal(cliTakeRes.code, 0, cliTakeRes.stderr);
    const cliTaken = JSON.parse(cliTakeRes.stdout);
    assert.equal(esmTaken.task.status, 'claimed');
    assert.equal(cliTaken.task.status, 'claimed');
    assert.equal(esmTaken.task.session_id, 'sess-parity');
    assert.equal(cliTaken.task.session_id, 'sess-parity');
    assert.equal(esmTaken.task.kind, cliTaken.task.kind);

    // 3. completeTask on notes task marks linked notes handled identically
    const esmComp1 = await api.completeTask(esmDoc.docPath, { task_id: esmTaken.task.id, summary: 'Done notes' });
    const cliComp1Res = await runCli(['tasks', cliDoc.docPath, '--complete', cliTaken.task.id, '--summary', 'Done notes']);
    assert.equal(cliComp1Res.code, 0, cliComp1Res.stderr);
    const cliComp1 = JSON.parse(cliComp1Res.stdout);
    assert.equal(esmComp1.task.status, 'completed');
    assert.equal(cliComp1.task.status, 'completed');
    assert.equal(esmComp1.task.summary, 'Done notes');
    assert.equal(cliComp1.task.summary, 'Done notes');
    assert.equal((await listNotes(esmDoc.docPath)).notes[0].status, 'handled');
    assert.equal((await listNotes(cliDoc.docPath)).notes[0].status, 'handled');

    // 4. releaseTask & cancelTask parity between public ESM API and CLI tasks --release / --cancel
    const esmFlagTaskId = esmListed.tasks.find((t) => t.kind === 'flag_verify').id;
    const cliFlagTaskId = cliListed.tasks.find((t) => t.kind === 'flag_verify').id;
    const esmClaimed = await api.claimTask(esmSurf.surface_path, { task_id: esmFlagTaskId });
    const cliClaimRes = await runCli(['tasks', cliSurf.surface_path, '--claim', cliFlagTaskId]);
    assert.equal(cliClaimRes.code, 0, cliClaimRes.stderr);
    assert.equal(esmClaimed.task.status, 'claimed');
    assert.equal(JSON.parse(cliClaimRes.stdout).task.status, 'claimed');

    // Release claimed flag task back to pending identically on both ESM & CLI
    const esmReleased = await api.releaseTask(esmSurf.surface_path, { task_id: esmFlagTaskId });
    const cliReleaseRes = await runCli(['tasks', cliSurf.surface_path, '--release', cliFlagTaskId]);
    assert.equal(cliReleaseRes.code, 0, cliReleaseRes.stderr);
    const cliReleased = JSON.parse(cliReleaseRes.stdout);
    assert.equal(esmReleased.task.status, 'pending');
    assert.equal(cliReleased.task.status, 'pending');
    assert.equal(esmReleased.task.claimed_at, null);
    assert.equal(cliReleased.task.claimed_at, null);

    // Re-claim, verify retired dismiss_flags / --dismiss-flags fail cleanly, dismiss via canonical path, then complete
    await api.claimTask(esmSurf.surface_path, { task_id: esmFlagTaskId });
    assert.equal((await runCli(['tasks', cliSurf.surface_path, '--claim', cliFlagTaskId])).code, 0);

    await assert.rejects(
      () => api.completeTask(esmSurf.surface_path, { task_id: esmFlagTaskId, dismiss_flags: true }),
      { code: 'task_request' },
    );
    const retiredCliFlagComp = await runCli([
      'tasks', cliSurf.surface_path, '--complete', cliFlagTaskId, '--dismiss-flags', '--summary', 'Verified',
    ]);
    assert.equal(retiredCliFlagComp.code, 2);

    const esmDismissFlag = await api.dismissFlags(esmDoc.docPath, ['flag-77']);
    const cliDismissFlagRes = await runCli(['suggest', cliDoc.docPath, '--dismiss', 'flag-77']);
    assert.equal(cliDismissFlagRes.code, 0, cliDismissFlagRes.stderr);
    assert.deepEqual(esmDismissFlag.dismissed, ['flag-77']);
    assert.deepEqual(JSON.parse(cliDismissFlagRes.stdout).dismissed, ['flag-77']);

    const esmComp2 = await api.completeTask(esmSurf.surface_path, {
      task_id: esmFlagTaskId,
      summary: 'Verified',
    });
    const cliComp2Res = await runCli([
      'tasks', cliSurf.surface_path, '--complete', cliFlagTaskId, '--summary', 'Verified',
    ]);
    assert.equal(cliComp2Res.code, 0, cliComp2Res.stderr);
    const cliComp2 = JSON.parse(cliComp2Res.stdout);
    assert.equal(esmComp2.task.status, 'completed');
    assert.equal(cliComp2.task.status, 'completed');
    assert.equal((await api.listSuggestions(esmDoc.docPath)).suggestions[0].status, 'dismissed');
    assert.equal((await api.listSuggestions(cliDoc.docPath)).suggestions[0].status, 'dismissed');

    // 5. cancelTask parity: cancel a claimed notes task and confirm linked notes revert to draft on both ESM & CLI
    await addNote(esmDoc.docPath, { text: 'Cancel me', scope: 'doc' });
    const esmSubCancel = await submitNotes(esmDoc.docPath, { sessionId: 'sess-cancel' });
    await api.claimTask(esmSurf.surface_path, { task_id: esmSubCancel.task.id });
    const esmCancelled = await api.cancelTask(esmSurf.surface_path, { task_id: esmSubCancel.task.id });

    await addNote(cliDoc.docPath, { text: 'Cancel me', scope: 'doc' });
    const cliSubCancel = await submitNotes(cliDoc.docPath, { sessionId: 'sess-cancel' });
    await runCli(['tasks', cliSurf.surface_path, '--claim', cliSubCancel.task.id]);
    const cliCancelRes = await runCli(['tasks', cliSurf.surface_path, '--cancel', cliSubCancel.task.id]);
    assert.equal(cliCancelRes.code, 0, cliCancelRes.stderr);
    const cliCancelled = JSON.parse(cliCancelRes.stdout);

    assert.equal(esmCancelled.task.status, 'cancelled');
    assert.equal(cliCancelled.task.status, 'cancelled');
    assert.ok(esmCancelled.task.cancelled_at);
    assert.ok(cliCancelled.task.cancelled_at);
    assert.equal((await listNotes(esmDoc.docPath)).notes.find((n) => n.text === 'Cancel me').status, 'draft');
    assert.equal((await listNotes(cliDoc.docPath)).notes.find((n) => n.text === 'Cancel me').status, 'draft');
    assert.deepEqual((await api.listTasks(esmSurf.surface_path)).tasks, []);
    assert.deepEqual(JSON.parse((await runCli(['tasks', cliSurf.surface_path])).stdout).tasks, []);
    assert.equal((await api.listTasks(esmSurf.surface_path, { includeAll: true })).tasks.length, 3);
    assert.equal(JSON.parse((await runCli(['tasks', cliSurf.surface_path, '--all'])).stdout).tasks.length, 3);
  } finally {
    rmSync(esmDoc.dir, { recursive: true, force: true });
    rmSync(cliDoc.dir, { recursive: true, force: true });
  }
});

test('resolveAmbientSession, startServer, and waitForTask collaborate cleanly through the public ESM seam', async () => {
  const ambient = api.resolveAmbientSession({ sessionId: 'sess-public-esm', runtime: 'local' });
  assert.equal(ambient.sessionId, 'sess-public-esm');
  assert.equal(ambient.runtime, 'local');

  const { dir, docPath } = makeTempDoc('# Live Seam\n\nBody paragraph.\n');
  let srv = null;
  try {
    srv = await api.startServer({
      docPath,
      sessionId: ambient.sessionId,
      runtime: ambient.runtime,
      idleExitGraceMs: 0,
    });
    assert.equal(srv.sessionId, 'sess-public-esm');
    assert.ok(srv.bindToken);

    const waitPromise = api.waitForTask({
      docPath,
      sessionId: srv.sessionId,
      bindToken: srv.bindToken,
      timeoutMs: 4000,
      fallbackMs: 200,
    });

    const headers = {
      'content-type': 'application/json',
      origin: srv.baseUrl,
      'x-doc-session-id': srv.sessionId,
      'x-doc-bind-token': srv.bindToken,
    };
    const addRes = await fetch(`${srv.baseUrl}/api/note`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: 'doc', text: 'Polish conclusion' }),
    });
    assert.equal(addRes.status, 200);
    const addJson = await addRes.json();
    const submitRes = await fetch(`${srv.baseUrl}/api/note/submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(submitRes.status, 200);

    const woken = await waitPromise;
    assert.equal(woken.ok, true);
    assert.equal(woken.event, 'task');
    assert.equal(woken.resumed, false);
    assert.equal(woken.session_id, 'sess-public-esm');
    assert.equal(woken.task.kind, 'notes');
    assert.equal(woken.task.status, 'claimed');
    assert.ok(woken.task.claimed_at);
    assert.equal('acked_by_waiter' in woken.task, false);

    // Linked submitted note immediately returns HTTP 409 note_locked upon wait wake (zero edit race)
    const lockRes = await fetch(`${srv.baseUrl}/api/note/update`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: addJson.note.id, text: 'Attempt post-wake edit' }),
    });
    assert.equal(lockRes.status, 409);
    assert.equal((await lockRes.json()).code, 'note_locked');

    // Same-session restart immediately surfaces unfinished claimed task with resumed: true
    const resumed = await api.waitForTask({
      docPath,
      sessionId: srv.sessionId,
      bindToken: srv.bindToken,
      timeoutMs: 1500,
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.event, 'task');
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.task.id, woken.task.id);
    assert.ok(existsSync(stateDirFor(docPath)));
  } finally {
    if (srv) await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
