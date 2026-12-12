import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assertProperty, gen } from './lib/prop.mjs';
import * as blockScanner from '../scripts/lib/block-scanner.mjs';
import { buildSurface, renderSurfaceHtml, runCommand } from '../scripts/planners-note.mjs';
import { stateDirFor } from '../scripts/lib/doc-io.mjs';
import { acquireLease, readLease } from '../scripts/lib/lease.mjs';
import { parseDocument } from '../scripts/lib/markdown.mjs';
import {
  addNote,
  listNotes,
  listSuggestions,
  listTasks,
  openDocumentSnapshot,
  pushSuggestions,
  submitNotes,
  syncDocument,
} from '../scripts/lib/review-queue.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import * as sidecarAnchor from '../scripts/lib/sidecar-anchor.mjs';
import {
  nodeFingerprint,
  parseMarkdownToPmDoc,
  serializePmDocDirty,
} from '../editor-src/dirty-markdown.js';
import { buildDocPosMap, resolveAnchorInPm } from '../editor-src/pm-anchor.js';
import { classifyReplaceSuggestion, computeRichInlineDiff } from '../editor-src/suggestions.js';
import { createAiSuggestionsPlugin, suggestionsPluginKey } from '../editor-src/extensions/ai-suggestions.js';
import { createCollapsibleQuotePlugin } from '../editor-src/extensions/callout.js';
import * as codeMermaid from '../editor-src/extensions/code-mermaid.js';
import { createHeadingFoldPlugin } from '../editor-src/extensions/heading-fold.js';
import { createSearchExtension, searchPluginKey } from '../editor-src/search-replace.js';
import * as editorIndex from '../editor-src/index.js';

const editorReq = createRequire(new URL('../editor-src/package.json', import.meta.url));
const importEditorEsm = (pkg) => import(pathToFileURL(editorReq.resolve(pkg).replace(/\.cjs$/, '.js')).href);
const { Schema } = await importEditorEsm('@tiptap/pm/model');
const { EditorState, TextSelection } = await importEditorEsm('@tiptap/pm/state');

const TEST_PM_SCHEMA = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', attrs: { blockUid: { default: null } } },
    heading: { group: 'block', content: 'inline*', attrs: { level: { default: 1 }, blockUid: { default: null } } },
    blockquote: { group: 'block', content: 'block+', attrs: { blockUid: { default: null } } },
    callout: {
      group: 'block',
      content: 'block+',
      attrs: { calloutType: { default: 'note' }, title: { default: '' }, collapsible: { default: false }, collapsed: { default: false }, blockUid: { default: null } },
    },
    bulletList: { group: 'block', content: 'listItem+', attrs: { blockUid: { default: null } } },
    orderedList: { group: 'block', content: 'listItem+', attrs: { start: { default: 1 }, blockUid: { default: null } } },
    listItem: { content: 'paragraph block*' },
    taskList: { group: 'block', content: 'taskItem+', attrs: { blockUid: { default: null } } },
    taskItem: { content: 'paragraph block*', attrs: { checked: { default: false } } },
    codeBlock: { group: 'block', content: 'text*', marks: '', code: true, attrs: { language: { default: null }, blockUid: { default: null } } },
    table: { group: 'block', content: 'tableRow+', attrs: { blockUid: { default: null } } },
    tableRow: { content: '(tableCell | tableHeader)+' },
    tableHeader: { content: 'block+', attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null }, textAlign: { default: null } } },
    tableCell: { content: 'block+', attrs: { colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null }, textAlign: { default: null } } },
    horizontalRule: { group: 'block', attrs: { blockUid: { default: null } } },
    docImage: { group: 'block', atom: true, attrs: { src: { default: '' }, alt: { default: '' }, title: { default: '' }, blockUid: { default: null } } },
    frontmatter: { group: 'block', atom: true, attrs: { raw: { default: '' }, blockUid: { default: null } } },
    linkRefDef: { group: 'block', atom: true, attrs: { raw: { default: '' }, blockUid: { default: null } } },
    hardBreak: { inline: true, group: 'inline', selectable: false },
    text: { group: 'inline' },
  },
  marks: {
    bold: {},
    italic: {},
    strike: {},
    code: {},
    link: {
      attrs: {
        href: { default: '' },
        target: { default: '_blank' },
        rel: { default: 'noopener noreferrer nofollow' },
        title: { default: null },
      },
    },
  },
});

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'scripts', 'planners-note.mjs');

function makeTempDoc(content = '# Title\n\nPlain body paragraph.\n') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-t08-'));
  const docPath = join(dir, 'doc.md');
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

// ── Slice A: On-Demand Mermaid (Local HTTP + DSH Surface + suggest Auto-Upgrade) ──

test('hasMermaidFence accurately detects backtick/tilde mermaid fences and ignores nested or prose mentions', () => {
  assert.equal(typeof blockScanner.hasMermaidFence, 'function', 'block-scanner.mjs must export hasMermaidFence');
  const { hasMermaidFence } = blockScanner;

  assert.equal(hasMermaidFence('# Plain\n\nMentioning mermaid in prose only.\n'), false);
  assert.equal(hasMermaidFence('```js\nconst m = "mermaid";\n```\n'), false);
  assert.equal(hasMermaidFence('````markdown\n```mermaid\nflowchart LR\n  A-->B\n```\n````\n'), false);

  assert.equal(hasMermaidFence('```mermaid\nflowchart LR\n  A-->B\n```\n'), true);
  assert.equal(hasMermaidFence('~~~MERMAID\nsequenceDiagram\n  A->>B: hi\n~~~\n'), true);
  assert.equal(hasMermaidFence('   ```mermaid title="flow"\nflowchart TD\n  A-->B\n```\n'), true);
  assert.equal(hasMermaidFence('  - item\n    ```mermaid\n    graph LR\n      A-->B\n    ```'), true);

  assertProperty(
    gen.record({
      lang: gen.constantFrom('js', 'ts', 'python', 'bash', 'json', 'yaml', 'go', ''),
      body: gen.sentence({ minWords: 1, maxWords: 6 }),
    }),
    ({ lang, body }) => {
      const md = `\`\`\`${lang}\n${body}\n\`\`\`\n`;
      assert.equal(hasMermaidFence(md), false);
    },
    { name: 'non-mermaid code fences never trigger hasMermaidFence', numRuns: 40 },
  );
});

test('local HTTP index.html omits synchronous /mermaid.bundle.js tag while /mermaid.bundle.js remains served on demand', async () => {
  const { dir, docPath } = makeTempDoc('# Regular Doc\n\nNo diagrams here.\n');
  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  try {
    const html = await (await fetch(`${srv.baseUrl}/`)).text();
    assert.equal(html.includes('<script src="/mermaid.bundle.js"></script>'), false, 'index.html must not synchronously load /mermaid.bundle.js');
    assert.ok(html.includes('<script src="/editor.bundle.js"></script>'));

    const mmdRes = await fetch(`${srv.baseUrl}/mermaid.bundle.js`);
    assert.equal(mmdRes.status, 200);
    assert.ok(mmdRes.headers.get('content-type').includes('text/javascript'));
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH buildSurface omits 3.37MB Mermaid engine on regular docs and inlines it when doc has Mermaid or includeMermaid: true', async () => {
  const { dir: dirPlain, docPath: plainDoc } = makeTempDoc('# Regular Doc\n\nJust prose.\n');
  const { dir: dirMmd, docPath: mmdDoc } = makeTempDoc('# Diagram Doc\n\n```mermaid\nflowchart LR\n  A-->B\n```\n');
  try {
    const plainOut = await buildSurface({ docPath: plainDoc });
    const plainHtml = readFileSync(plainOut.entry_path, 'utf8');
    const plainBinding = JSON.parse(readFileSync(plainOut.binding_path, 'utf8'));
    const plainBytes = Buffer.byteLength(plainHtml, 'utf8');

    assert.equal(plainOut.mermaid_inlined, false);
    assert.equal(plainBinding.mermaid_inlined, false);
    assert.ok(plainHtml.includes('<meta name="planners-note-mermaid" content="omitted">'));
    assert.equal(plainHtml.includes('var PlannersMermaid='), false, 'regular DSH surface must NOT inline mermaid.bundle.js');
    assert.ok(plainBytes < 1_200_000, `Expected regular DSH surface < 1.2MB, got ${(plainBytes / 1024).toFixed(1)} KiB`);

    const mmdOut = await buildSurface({ docPath: mmdDoc });
    const mmdHtml = readFileSync(mmdOut.entry_path, 'utf8');
    const mmdBinding = JSON.parse(readFileSync(mmdOut.binding_path, 'utf8'));
    const mmdBytes = Buffer.byteLength(mmdHtml, 'utf8');

    assert.equal(mmdOut.mermaid_inlined, true);
    assert.equal(mmdBinding.mermaid_inlined, true);
    assert.ok(mmdHtml.includes('<meta name="planners-note-mermaid" content="inlined">'));
    assert.ok(mmdHtml.includes('var PlannersMermaid='), 'mermaid DSH surface must inline mermaid.bundle.js');
    assert.ok(mmdBytes - plainBytes > 3_000_000, 'Mermaid engine difference should exceed 3MB');

    // Explicit includeMermaid: true on plain doc + CLI --mermaid flag
    const forcedHtml = renderSurfaceHtml({ includeMermaid: true });
    assert.ok(forcedHtml.includes('var PlannersMermaid='));
    const cliForced = await runCli(['surface', plainDoc, '--mermaid', '--json']);
    assert.equal(cliForced.code, 0, cliForced.stderr);
    const cliForcedOut = JSON.parse(cliForced.stdout);
    assert.equal(cliForcedOut.mermaid_inlined, true);
    assert.ok(readFileSync(cliForcedOut.entry_path, 'utf8').includes('var PlannersMermaid='));
  } finally {
    rmSync(dirPlain, { recursive: true, force: true });
    rmSync(dirMmd, { recursive: true, force: true });
  }
});

test('suggest auto-upgrades non-Mermaid DSH surface and emits mermaid_upgraded: true without disturbing active lease', async () => {
  const { dir, docPath } = makeTempDoc('# Plan\n\nInsert architecture diagram here.\n');
  try {
    // 1. Build regular (non-Mermaid) surface
    const surf = await buildSurface({ docPath });
    assert.equal(surf.mermaid_inlined, false);
    assert.equal(readFileSync(surf.entry_path, 'utf8').includes('var PlannersMermaid='), false);

    // Acquire an active local session lease to verify suggest upgrade does NOT supersede it
    const activeLease = await acquireLease(docPath, {
      sessionId: 'sess-keep-alive',
      runtime: 'local',
      ownerPid: process.pid,
      requireToken: true,
    });
    assert.equal(activeLease.lease.session_id, 'sess-keep-alive');

    // 2. Push non-Mermaid suggestion -> should NOT upgrade
    const plainSugRes = await runCli(['suggest', docPath, '--json-stdin'], {
      stdin: JSON.stringify({
        suggestions: [{
          kind: 'replace',
          anchor: { exact: 'Insert architecture diagram here.' },
          replacement: 'Updated intro sentence.',
          reason: 'clarity',
        }],
      }),
    });
    assert.equal(plainSugRes.code, 0, plainSugRes.stderr);
    const plainSugJson = JSON.parse(plainSugRes.stdout);
    assert.ok(!plainSugJson.mermaid_upgraded);
    assert.equal(JSON.parse(readFileSync(surf.binding_path, 'utf8')).mermaid_inlined, false);

    // 3. Push Mermaid suggestion -> MUST auto-rebuild surface with Mermaid & return mermaid_upgraded: true
    const mmdSugRes = await runCli(['suggest', docPath, '--json-stdin'], {
      stdin: JSON.stringify({
        suggestions: [{
          kind: 'replace',
          anchor: { exact: 'Insert architecture diagram here.' },
          replacement: '```mermaid\nflowchart LR\n  User-->Kernel\n```',
          reason: 'visualize architecture',
        }],
      }),
    });
    assert.equal(mmdSugRes.code, 0, mmdSugRes.stderr);
    const mmdSugJson = JSON.parse(mmdSugRes.stdout);
    assert.equal(mmdSugJson.mermaid_upgraded, true);
    assert.equal(JSON.parse(readFileSync(surf.binding_path, 'utf8')).mermaid_inlined, true);
    assert.ok(readFileSync(surf.entry_path, 'utf8').includes('var PlannersMermaid='));

    // Active lease must NOT have been superseded by suggest surface rebuild!
    const leaseAfter = await readLease(docPath);
    assert.equal(leaseAfter.session_id, 'sess-keep-alive');
    assert.equal(leaseAfter.status, 'active');

    // 4. Subsequent Mermaid suggestion when surface is ALREADY upgraded -> does NOT re-upgrade
    const secondMmdRes = await runCli(['suggest', docPath, '--json-stdin'], {
      stdin: JSON.stringify({
        suggestions: [{
          kind: 'replace',
          anchor: { exact: 'Plan' },
          replacement: 'Plan\n\n~~~mermaid\ngraph TD\n  X-->Y\n~~~',
          reason: 'add second chart',
        }],
      }),
    });
    assert.equal(secondMmdRes.code, 0, secondMmdRes.stderr);
    const secondMmdJson = JSON.parse(secondMmdRes.stdout);
    assert.ok(!secondMmdJson.mermaid_upgraded);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCommand model-only suggest route also auto-upgrades non-Mermaid DSH surface', async () => {
  const { dir, docPath } = makeTempDoc('# Flow\n\nReplace me.\n');
  try {
    const surf = await buildSurface({ docPath });
    assert.equal(surf.mermaid_inlined, false);
    const receipt = await runCommand(
      { file: surf.surface_path, base: join(dir, '.planners-note', surf.surface.id.split('/')[1]), projectRoot: dir, host: 'dsh' },
      {
        route: 'suggest',
        body: {
          suggestions: [{
            kind: 'replace',
            anchor: { exact: 'Replace me.' },
            replacement: '```mermaid\nflowchart LR\n  A-->B\n```',
            reason: 'diagram',
          }],
        },
      },
      { browser: false },
    );
    assert.equal(receipt.ok, true);
    assert.equal(receipt.mermaid_upgraded, true);
    assert.equal(existsSync(surf.entry_path), true);
    assert.ok(readFileSync(surf.entry_path, 'utf8').includes('var PlannersMermaid='));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Slice B: Read-Only Stat Cache (Lock-Free) & Tier 3 Anchor Cache + Banded Edit Distance ──

test('read-only snapshot/list APIs serve from (mtimeMs, size, ino) cache WITHOUT acquiring write.lock and stay fresh after mutations', async () => {
  const { dir, docPath } = makeTempDoc('# Cache Test\n\nAlpha line for reading.\n');
  try {
    // Prime baseline + sidecars
    const snap0 = await openDocumentSnapshot(docPath);
    assert.equal(snap0.ok, true);
    await pushSuggestions(docPath, {
      suggestions: [{ kind: 'replace', anchor: { exact: 'Alpha line' }, replacement: 'Beta line', reason: 'test' }],
    });
    await addNote(docPath, { text: 'Initial note', scope: 'doc' });
    await submitNotes(docPath);

    // Place a live cross-process write.lock owned by current PID (any withDocLock call would block until timeout!)
    const lockDir = join(stateDirFor(docPath), 'write.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid,
      nonce: 'foreign-lock-holder',
      created_at: Date.now(),
    }));

    const t0 = performance.now();
    const [sugRes, noteRes, taskRes, openRes] = await Promise.all([
      listSuggestions(docPath),
      listNotes(docPath),
      listTasks(docPath),
      openDocumentSnapshot(docPath),
    ]);
    const elapsed = performance.now() - t0;

    assert.ok(elapsed < 500, `Lock-free reads should finish fast without waiting for write.lock, took ${elapsed.toFixed(1)}ms`);
    assert.equal(existsSync(lockDir), true, 'read-only calls must never disturb write.lock');
    assert.equal(sugRes.suggestions.length, 1);
    assert.equal(noteRes.notes.length, 1);
    assert.equal(taskRes.tasks.length, 1);
    assert.equal(openRes.content, '# Cache Test\n\nAlpha line for reading.\n');

    // Mutating returned objects must NOT poison cached entries
    sugRes.suggestions.push({ id: 'poisoned' });
    noteRes.notes[0].text = 'POISONED';
    taskRes.tasks.length = 0;
    const [sug2, note2, task2] = await Promise.all([
      listSuggestions(docPath),
      listNotes(docPath),
      listTasks(docPath),
    ]);
    assert.equal(sug2.suggestions.length, 1);
    assert.equal(note2.notes[0].text, 'Initial note');
    assert.equal(task2.tasks.length, 1);

    // Release foreign lock and verify mutations immediately invalidate/refresh reads
    rmSync(lockDir, { recursive: true, force: true });
    await addNote(docPath, { text: 'Second note', scope: 'doc' });
    const note3 = await listNotes(docPath);
    assert.equal(note3.notes.length, 2);
    assert.equal(note3.notes[1].text, 'Second note');

    await syncDocument(docPath, { content: '# Cache Test\n\nGamma line updated.\n', base_sha256: openRes.sha256 });
    const open2 = await openDocumentSnapshot(docPath);
    assert.equal(open2.content, '# Cache Test\n\nGamma line updated.\n');

    // External direct write (same length!) must also be picked up via (ino, size, mtimeNs)
    writeFileSync(docPath, '# Cache Test\n\nDelta line updated.\n', 'utf8');
    const open3 = await openDocumentSnapshot(docPath);
    assert.equal(open3.content, '# Cache Test\n\nDelta line updated.\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Tier 3 anchor cache (docSha, anchorHash) LRU + banded semi-global edit distance matches naive reference and accelerates stale lookups', () => {
  assert.equal(typeof sidecarAnchor.clearAnchorCache, 'function', 'sidecar-anchor.mjs must export clearAnchorCache');
  assert.equal(typeof sidecarAnchor.getAnchorCacheStats, 'function', 'sidecar-anchor.mjs must export getAnchorCacheStats');
  assert.equal(typeof sidecarAnchor.bestFuzzySubstring, 'function', 'sidecar-anchor.mjs must export bestFuzzySubstring');

  // Naive reference semi-global Levenshtein for property verification
  function naiveBestFuzzy(text, query, maxDist) {
    const m = query.length;
    const n = text.length;
    if (m === 0 || n === 0) return null;
    let prevCost = new Int32Array(n + 1);
    let currCost = new Int32Array(n + 1);
    let prevStart = new Int32Array(n + 1);
    let currStart = new Int32Array(n + 1);
    for (let j = 0; j <= n; j += 1) { prevCost[j] = 0; prevStart[j] = j; }
    for (let i = 1; i <= m; i += 1) {
      currCost[0] = i;
      currStart[0] = 0;
      for (let j = 1; j <= n; j += 1) {
        const sub = prevCost[j - 1] + (query.charCodeAt(i - 1) === text.charCodeAt(j - 1) ? 0 : 1);
        const ins = currCost[j - 1] + 1;
        const del = prevCost[j] + 1;
        if (sub <= ins && sub <= del) { currCost[j] = sub; currStart[j] = prevStart[j - 1]; }
        else if (del <= ins) { currCost[j] = del; currStart[j] = prevStart[j]; }
        else { currCost[j] = ins; currStart[j] = currStart[j - 1]; }
      }
      [prevCost, currCost] = [currCost, prevCost];
      [prevStart, currStart] = [currStart, prevStart];
    }
    let best = null;
    for (let j = 1; j <= n; j += 1) {
      const dist = prevCost[j];
      if (dist > maxDist) continue;
      const start = prevStart[j];
      const sim = 1 - dist / Math.max(m, Math.max(1, j - start));
      if (!best || sim > best.similarity || (sim === best.similarity && dist < best.dist)) {
        best = { start, end: j, dist, similarity: sim };
      }
    }
    return best;
  }

  // Property: banded bestFuzzySubstring agrees exactly with naive semi-global DP on dist & similarity
  assertProperty(
    gen.record({
      prefix: gen.string({ minLength: 0, maxLength: 30, alphabet: 'abcd efgh ' }),
      target: gen.string({ minLength: 4, maxLength: 18, alphabet: 'abcdefgh ' }),
      suffix: gen.string({ minLength: 0, maxLength: 30, alphabet: 'abcd efgh ' }),
      editPos: gen.nat(17),
      editMode: gen.constantFrom('none', 'sub', 'del', 'ins'),
    }),
    ({ prefix, target, suffix, editPos, editMode }) => {
      const idx = editPos % target.length;
      let mutated = target;
      if (editMode === 'sub') mutated = target.slice(0, idx) + 'z' + target.slice(idx + 1);
      else if (editMode === 'del' && target.length > 1) mutated = target.slice(0, idx) + target.slice(idx + 1);
      else if (editMode === 'ins') mutated = target.slice(0, idx) + 'z' + target.slice(idx);
      const haystack = prefix + mutated + suffix;
      const maxDist = Math.max(1, Math.ceil(target.length * 0.35));
      const expected = naiveBestFuzzy(haystack, target, maxDist);
      const actual = sidecarAnchor.bestFuzzySubstring(haystack, target, maxDist);
      if (!expected) {
        assert.equal(actual, null);
      } else {
        assert.ok(actual, 'banded fuzzy must not miss a valid match within maxDist');
        assert.equal(actual.dist, expected.dist);
        assert.ok(Math.abs(actual.similarity - expected.similarity) < 1e-9);
      }
    },
    { name: 'banded bestFuzzySubstring matches naive semi-global Levenshtein', numRuns: 80 },
  );

  // Cache speedup test across 300 blocks & 20 stale suggestions
  const blocks = [];
  for (let i = 0; i < 60; i += 1) {
    blocks.push(`## Section ${i}\n\nParagraph ${i} with unique marker alpha-${i} and detailed commentary.\n\n- item ${i}a\n- item ${i}b\n\n> note ${i}\n\n\`\`\`js\nconst x${i} = ${i};\n\`\`\``);
  }
  const md = `${blocks.join('\n\n')}\n`;
  const parsedDoc = parseDocument(md);
  const staleAnchors = Array.from({ length: 20 }, (_, i) => ({
    headingPath: [`Section ${i * 2}`],
    exact: `Completely rewritten text never matching block ${i} verbatim`,
    prefix: 'before',
    suffix: 'after',
    blockHash: 'deadbeef',
  }));

  sidecarAnchor.clearAnchorCache();
  const coldStart = performance.now();
  for (const a of staleAnchors) {
    const r = sidecarAnchor.resolveAnchor(md, a, parsedDoc);
    assert.equal(r.status, 'stale');
  }
  const coldMs = performance.now() - coldStart;

  const warmStart = performance.now();
  for (const a of staleAnchors) {
    const r = sidecarAnchor.resolveAnchor(md, a, parsedDoc);
    assert.equal(r.status, 'stale');
  }
  const warmMs = performance.now() - warmStart;

  const stats = sidecarAnchor.getAnchorCacheStats();
  assert.ok(stats.size >= 20 && stats.size <= 512, `Expected 20..512 cached entries, got ${stats.size}`);
  assert.ok(stats.hits >= 20, `Expected >= 20 cache hits, got ${stats.hits}`);
  assert.ok(warmMs < Math.max(5, coldMs / 3), `Expected warm Tier 3 cache (${warmMs.toFixed(2)}ms) << cold (${coldMs.toFixed(2)}ms)`);
});

// ── Slice C: WeakMap O(1) Dirty-Block Fingerprinting & Memoized Anchor/Suggestion Diffing ──

test('property: WeakMap nodeFingerprint(pmNode) equals nodeFingerprint(pmNode.toJSON()), serializePmDocDirty accepts PMNode, and O(1) WeakMap lookup avoids JSON.parse recursion', () => {
  const dirtySrc = readFileSync(join(ROOT, 'editor-src', 'dirty-markdown.js'), 'utf8');
  assert.equal(dirtySrc.includes('JSON.parse(nodeFingerprint'), false, 'dirty-markdown.js must eliminate recursive JSON.parse(nodeFingerprint(...))');
  assert.ok(dirtySrc.includes('WeakMap'), 'dirty-markdown.js must cache immutable PMNode fingerprints in a WeakMap');

  assertProperty(
    gen.mdDoc({ minBlocks: 2, maxBlocks: 8 }),
    (md) => {
      const { doc: docJson, snapshotStore } = parseMarkdownToPmDoc(md);
      const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(docJson);
      for (let i = 0; i < pmDoc.childCount; i += 1) {
        const pmChild = pmDoc.child(i);
        const fpPm = nodeFingerprint(pmChild);
        const fpJson = nodeFingerprint(pmChild.toJSON());
        assert.equal(fpPm, fpJson, `PMNode fingerprint must match JSON fingerprint for ${pmChild.type.name}`);
        // Second call hits WeakMap in O(1) and returns identical value
        assert.equal(nodeFingerprint(pmChild), fpPm);
      }
      assert.equal(
        serializePmDocDirty(pmDoc, snapshotStore),
        serializePmDocDirty(pmDoc.toJSON(), snapshotStore),
      );
    },
    { name: 'PMNode WeakMap fingerprint & dirty serialization parity', numRuns: 40 },
  );

  // Plain mutable JSON node must NOT return stale cached fingerprint when mutated in place
  const mutableJson = { type: 'paragraph', content: [{ type: 'text', text: 'original' }] };
  const fpBefore = nodeFingerprint(mutableJson);
  mutableJson.content[0].text = 'mutated';
  const fpAfter = nodeFingerprint(mutableJson);
  assert.notEqual(fpBefore, fpAfter);

  // 300-block benchmark: WeakMap PMNode hits should be blazing fast (< 5ms for 20 rounds = 6,000 checks)
  const blocks = [];
  for (let i = 0; i < 60; i += 1) {
    blocks.push(`## Section ${i}\n\nParagraph ${i} with **bold** and \`code\`.\n\n| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n\n- bullet ${i}a\n- bullet ${i}b`);
  }
  const bigMd = `${blocks.join('\n\n')}\n`;
  const { doc: bigJson, snapshotStore: bigStore } = parseMarkdownToPmDoc(bigMd);
  const bigPmDoc = TEST_PM_SCHEMA.nodeFromJSON(bigJson);

  // Prime WeakMap once
  for (let i = 0; i < bigPmDoc.childCount; i += 1) nodeFingerprint(bigPmDoc.child(i));

  const t0 = performance.now();
  for (let r = 0; r < 20; r += 1) {
    for (let i = 0; i < bigPmDoc.childCount; i += 1) nodeFingerprint(bigPmDoc.child(i));
  }
  const pm20RoundsMs = performance.now() - t0;
  assert.ok(pm20RoundsMs < 10, `Expected 20 rounds of WeakMap O(1) PMNode fingerprints < 10ms, got ${pm20RoundsMs.toFixed(2)}ms`);

  // Mutate 1 block in a PM transaction: 299 untouched blocks keep PMNode identity -> fast dirty serialization
  const st0 = EditorState.create({ doc: bigPmDoc });
  const tr = st0.tr.insertText(' edited', 5);
  const st1 = st0.apply(tr);
  // Warm once then take best of 3 so parallel test-suite CPU jitter does not flake a valid O(1) fast path
  const outPm = serializePmDocDirty(st1.doc, bigStore);
  assert.equal(outPm, serializePmDocDirty(st1.doc.toJSON(), bigStore));
  let bestSerPmMs = Infinity;
  for (let r = 0; r < 3; r += 1) {
    const s0 = performance.now();
    serializePmDocDirty(st1.doc, bigStore);
    bestSerPmMs = Math.min(bestSerPmMs, performance.now() - s0);
  }
  assert.ok(bestSerPmMs < 20, `Expected 300-block PMNode dirty serialization < 20ms, got ${bestSerPmMs.toFixed(2)}ms`);
});

test('pm-anchor buildDocPosMap caches by immutable pmDoc WeakMap and suggestion classification/diff memoizes cleanly', () => {
  const md = '# Title\n\nParagraph with **bold** metric 12% and `code` value.\n';
  const { doc } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(doc);

  const map1 = buildDocPosMap(pmDoc);
  const map2 = buildDocPosMap(pmDoc);
  assert.equal(map1, map2, 'buildDocPosMap must memoize per immutable PMNode in a WeakMap');

  const hit = resolveAnchorInPm(pmDoc, { anchor: { exact: 'metric **bold**' } })
    ?? resolveAnchorInPm(pmDoc, { anchor: { exact: '**bold** metric 12%' } });
  assert.ok(hit);
  const cls1 = classifyReplaceSuggestion(pmDoc, hit, '**bold** metric 18%');
  const cls2 = classifyReplaceSuggestion(pmDoc, hit, '**bold** metric 18%');
  assert.deepEqual(cls1, cls2);
  const diff1 = computeRichInlineDiff(pmDoc, hit, cls1, []);
  const diff2 = computeRichInlineDiff(pmDoc, hit, cls2, []);
  assert.deepEqual(diff1, diff2);
});

// ── Slice D: 5-Plugin DecorationSet Caching, 12-Language Lowlight, Desktop Drag Fallback & UI Utils ──

test('all 5 ProseMirror plugins cache DecorationSet and return identical (===) instances on cursor-only transactions', () => {
  assert.equal(typeof editorIndex.createFocusActiveBlockPlugin, 'function', 'index.js must export createFocusActiveBlockPlugin');

  const md = [
    '# Heading One',
    '',
    'First paragraph with alpha target and searchable keyword.',
    '',
    '> Quote A',
    '',
    '> Quote B',
    '',
    '## Heading Two',
    '',
    'Second paragraph with searchable keyword.',
    '',
  ].join('\n');
  const { doc } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(doc);

  // Mock minimal global document for focus-active plugin
  const prevDoc = globalThis.document;
  const focusClasses = new Set(['is-focus-mode']);
  globalThis.document = {
    body: { classList: { contains: (c) => focusClasses.has(c) } },
  };

  try {
    const aiPlugin = createAiSuggestionsPlugin();
    const foldPlugin = createHeadingFoldPlugin();
    const quotePlugin = createCollapsibleQuotePlugin();
    const searchPlugin = createSearchExtension();
    const focusPlugin = editorIndex.createFocusActiveBlockPlugin();

    let state = EditorState.create({
      doc: pmDoc,
      plugins: [aiPlugin, foldPlugin, quotePlugin, searchPlugin, focusPlugin],
    });

    // Populate active suggestion + active search query + place cursor in First paragraph
    const para1Start = 1 + pmDoc.child(0).nodeSize + 1;
    state = state.apply(
      state.tr
        .setMeta(suggestionsPluginKey, {
          suggestions: [{
            id: 's1',
            kind: 'replace',
            status: 'pending',
            anchor: { exact: 'alpha target' },
            replacement: 'beta target',
            reason: 'test',
          }],
        })
        .setMeta(searchPluginKey, { query: 'searchable', caseSensitive: false, activeIndex: 0 })
        .setSelection(TextSelection.create(state.doc, para1Start + 2)),
    );

    const before = {
      ai: aiPlugin.props.decorations(state),
      fold: foldPlugin.props.decorations(state),
      quote: quotePlugin.props.decorations(state),
      search: searchPlugin.props.decorations(state),
      focus: focusPlugin.props.decorations(state),
    };
    assert.ok(before.ai.find().length > 0, 'ai-suggestions should have decorations');
    assert.ok(before.fold.find().length > 0, 'heading-fold should have decorations');
    assert.ok(before.quote.find().length > 0, 'callout quote-group should have decorations');
    assert.ok(before.search.find().length > 0, 'search-replace should have decorations');
    assert.ok(before.focus.find().length > 0, 'focus-active should have decorations');

    // Cursor-only move inside the SAME paragraph (outside quote group)
    const stateAfterCursor = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, para1Start + 10)),
    );

    assert.equal(aiPlugin.props.decorations(stateAfterCursor), before.ai, 'ai-suggestions must return cached === DecorationSet on cursor move');
    assert.equal(foldPlugin.props.decorations(stateAfterCursor), before.fold, 'heading-fold must return cached === DecorationSet on cursor move');
    assert.equal(quotePlugin.props.decorations(stateAfterCursor), before.quote, 'callout quote-group must return cached === DecorationSet when cursor does not cross quote boundary');
    assert.equal(searchPlugin.props.decorations(stateAfterCursor), before.search, 'search-replace must return cached === DecorationSet on cursor move');
    assert.equal(focusPlugin.props.decorations(stateAfterCursor), before.focus, 'focus-active must return cached === DecorationSet when cursor stays in same block');

    // Moving cursor into a different top-level block updates focus-active ONLY, leaving ai/fold/search/quote cached ===
    const lastBlockPos = state.doc.content.size - pmDoc.lastChild.nodeSize + 2;
    const stateOtherBlock = stateAfterCursor.apply(
      stateAfterCursor.tr.setSelection(TextSelection.create(stateAfterCursor.doc, lastBlockPos)),
    );
    assert.equal(aiPlugin.props.decorations(stateOtherBlock), before.ai);
    assert.equal(foldPlugin.props.decorations(stateOtherBlock), before.fold);
    assert.equal(quotePlugin.props.decorations(stateOtherBlock), before.quote);
    assert.equal(searchPlugin.props.decorations(stateOtherBlock), before.search);
    assert.notEqual(focusPlugin.props.decorations(stateOtherBlock), before.focus, 'focus-active must update when entering a new block');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('300-block doc with 30 suggestions: typing in an untouched paragraph uses fast incremental mapping (< 5ms/keystroke)', () => {
  const blocks = [];
  for (let i = 0; i < 60; i += 1) {
    blocks.push(`## Section ${i}\n\nParagraph ${i} with target phrase num-${i} for testing speed.\n\n- bullet ${i}a\n- bullet ${i}b\n\n> quote ${i}\n\n\`\`\`js\nconst v${i} = ${i};\n\`\`\``);
  }
  const md = `${blocks.join('\n\n')}\n`;
  const { doc } = parseMarkdownToPmDoc(md);
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(doc);

  const aiPlugin = createAiSuggestionsPlugin();
  const foldPlugin = createHeadingFoldPlugin();
  const quotePlugin = createCollapsibleQuotePlugin();
  const searchPlugin = createSearchExtension();

  let state = EditorState.create({
    doc: pmDoc,
    plugins: [aiPlugin, foldPlugin, quotePlugin, searchPlugin],
  });

  const suggestions = Array.from({ length: 30 }, (_, i) => ({
    id: `sug_${i}`,
    kind: 'replace',
    status: 'pending',
    anchor: { exact: `target phrase num-${i + 10}` },
    replacement: `improved phrase num-${i + 10}`,
    reason: 'clarity',
  }));

  state = state.apply(state.tr.setMeta(suggestionsPluginKey, { suggestions }));
  assert.equal(suggestionsPluginKey.getState(state).suggestions.filter((s) => s.pmResolved).length, 30);

  // Type 20 characters into Paragraph 0 (unrelated to suggestions in Sections 10..39)
  const para0Pos = 1 + pmDoc.child(0).nodeSize + 5;
  const t0 = performance.now();
  for (let k = 0; k < 20; k += 1) {
    state = state.apply(state.tr.insertText('x', para0Pos + k));
    void aiPlugin.props.decorations(state);
    void foldPlugin.props.decorations(state);
    void quotePlugin.props.decorations(state);
    void searchPlugin.props.decorations(state);
  }
  const avgMs = (performance.now() - t0) / 20;
  assert.equal(suggestionsPluginKey.getState(state).suggestions.filter((s) => s.pmResolved).length, 30);
  assert.ok(avgMs < 5, `Expected < 5ms/keystroke on 300-block doc with 30 suggestions, got ${avgMs.toFixed(2)}ms`);
});

test('12-language lowlight registry includes exact 12 languages + aliases and gracefully renders unregistered languages as plain text', () => {
  assert.ok(codeMermaid.codeHighlightLowlight, 'code-mermaid.js must export codeHighlightLowlight');
  assert.equal(typeof codeMermaid.buildCodeHighlightDecorations, 'function', 'code-mermaid.js must export buildCodeHighlightDecorations');
  const ll = codeMermaid.codeHighlightLowlight;

  const expected12 = [
    'bash', 'css', 'diff', 'go', 'javascript', 'json',
    'markdown', 'python', 'sql', 'typescript', 'xml', 'yaml',
  ];
  assert.deepEqual(ll.listLanguages().slice().sort(), expected12);

  for (const alias of ['js', 'jsx', 'ts', 'tsx', 'py', 'sh', 'shell', 'zsh', 'yml', 'html', 'svg', 'md', 'golang']) {
    assert.equal(ll.registered(alias), true, `Expected alias "${alias}" to be registered`);
  }
  for (const excluded of ['php', 'perl', 'arduino', 'rust', 'ruby', 'java']) {
    assert.equal(ll.registered(excluded), false, `Expected "${excluded}" to be excluded from 12-lang registry`);
  }

  // Registered language produces .hljs-* decorations; unregistered language produces ZERO decorations and never throws
  const md = '```js\nconst answer = 42;\n```\n\n```rust\nfn main() { println!("hi"); }\n```\n\n```unknownlang\nhello world\n```\n';
  const pmDoc = TEST_PM_SCHEMA.nodeFromJSON(parseMarkdownToPmDoc(md).doc);
  const decos = codeMermaid.buildCodeHighlightDecorations(pmDoc, 'codeBlock');
  const all = decos.find();
  assert.ok(all.length > 0, 'Registered js block must receive highlight decorations');

  const jsEnd = pmDoc.child(0).nodeSize;
  const outsideJs = all.filter((d) => d.from >= jsEnd);
  assert.equal(outsideJs.length, 0, 'Unregistered languages (rust, unknownlang) must render as clean plain text with 0 highlight decorations');
});

test('desktop drag uploadImageWithFallback automatically falls back to bytes_base64 when source_path returns asset_forbidden', async () => {
  assert.equal(typeof editorIndex.uploadImageWithFallback, 'function', 'index.js must export uploadImageWithFallback');
  const indexSrc = readFileSync(join(ROOT, 'editor-src', 'index.js'), 'utf8');
  assert.equal(indexSrc.includes('assetVersions'), false, 'dead assetVersions map must be deleted from editor-src/index.js');

  const sampleBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const calls = [];
  const fakeOutsideFile = {
    name: 'desktop-shot.png',
    path: '/Users/someone/Desktop/desktop-shot.png',
    arrayBuffer: async () => sampleBytes.buffer,
  };

  const receipt = await editorIndex.uploadImageWithFallback(fakeOutsideFile, async (payload) => {
    calls.push(payload);
    if (payload.source_path) {
      return { ok: false, code: 'asset_forbidden', error: 'outside doc dir' };
    }
    return { ok: true, path: 'assets/desktop-shot.png', reused: false };
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.path, 'assets/desktop-shot.png');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].source_path, '/Users/someone/Desktop/desktop-shot.png');
  assert.equal(calls[1].filename, 'desktop-shot.png');
  assert.equal(calls[1].bytes_base64, Buffer.from(sampleBytes).toString('base64'));

  // Inside <doc-dir> succeeds on first call without reading arrayBuffer
  let readBufCalled = false;
  const fakeInsideFile = {
    name: 'local.png',
    path: '/doc/assets/local.png',
    arrayBuffer: async () => { readBufCalled = true; return sampleBytes.buffer; },
  };
  const insideReceipt = await editorIndex.uploadImageWithFallback(fakeInsideFile, async (payload) => ({
    ok: true,
    path: 'assets/local.png',
    reused: true,
    seen: payload.source_path,
  }));
  assert.equal(insideReceipt.ok, true);
  assert.equal(insideReceipt.reused, true);
  assert.equal(readBufCalled, false);
});

test('shared clampPopoverPosition helper clamps coordinates inside viewport and flips above/below cleanly', () => {
  assert.equal(typeof editorIndex.clampPopoverPosition, 'function', 'index.js must export clampPopoverPosition');
  const posBelow = editorIndex.clampPopoverPosition(
    { left: 900, top: 100, bottom: 120, width: 40 },
    260,
    80,
    { viewportWidth: 1000, viewportHeight: 600, prefer: 'below', margin: 12, gap: 8, minTop: 54 },
  );
  assert.equal(posBelow.left, 728); // 1000 - 260 - 12
  assert.equal(posBelow.top, 128); // 120 + 8

  const posFlippedAbove = editorIndex.clampPopoverPosition(
    { left: 4, top: 560, bottom: 580, width: 20 },
    200,
    80,
    { viewportWidth: 1000, viewportHeight: 600, prefer: 'below', margin: 12, gap: 8, minTop: 54 },
  );
  assert.equal(posFlippedAbove.left, 12);
  assert.equal(posFlippedAbove.top, 472); // 560 - 80 - 8
});

// ── Slice E: Structural Frontend Slimming (app-images <dialog>, Static @container CSS, h() & Right-Drawer Diffing) ──

test('app-images.js removes dead render()/assetUrl() code and uses native <dialog> lightbox', async () => {
  const src = readFileSync(join(ROOT, 'assets', 'app-images.js'), 'utf8');
  assert.equal(/\bfunction\s+render\b/.test(src), false, 'dead render() must be deleted from assets/app-images.js');
  assert.equal(/\bfunction\s+assetUrl\b/.test(src), false, 'dead assetUrl() must be deleted from assets/app-images.js');
  assert.ok(src.includes("createElement('dialog')"), 'app-images.js lightbox must use native <dialog>');
  assert.ok(src.includes('showModal'), 'native <dialog> lightbox must open via showModal()');

  const { runInNewContext } = await import('node:vm');
  const sandbox = { globalThis: null };
  sandbox.globalThis = sandbox;
  runInNewContext(src, sandbox);
  assert.equal(typeof sandbox.DocImages?.openViewer, 'function');
  assert.equal(typeof sandbox.DocImages?.closeViewer, 'function');
  assert.equal(sandbox.DocImages?.render, undefined);
  assert.equal(sandbox.DocImages?.assetUrl, undefined);
});

test('app-layout.js removes runtime-injected @container CSS and app.css defines static @container workbench rules', () => {
  const layoutSrc = readFileSync(join(ROOT, 'assets', 'app-layout.js'), 'utf8');
  const appCss = readFileSync(join(ROOT, 'assets', 'app.css'), 'utf8');

  assert.equal(layoutSrc.includes('installContainerCSS'), false, 'app-layout.js must not dynamically inject @container CSS at runtime');
  assert.equal(layoutSrc.includes('@container workbench'), false, 'app-layout.js must not embed @container CSS strings');
  assert.ok(appCss.includes('@container workbench (min-width: 1316px)'), 'app.css must contain static wide @container rule');
  assert.ok(appCss.includes('@container workbench (max-width: 1315.98px)'), 'app.css must contain static medium @container rule');
  assert.ok(appCss.includes('@container workbench (max-width: 951.98px)'), 'app.css must contain static narrow @container rule');
  assert.ok(appCss.includes('@container workbench (max-width: 639.98px)'), 'app.css must contain static compact @container rule');
});

test('app.js defines compact h() builder and guards right-drawer suggestions, notes, and Review Micro-bar with state signatures', () => {
  const appSrc = readFileSync(join(ROOT, 'assets', 'app.js'), 'utf8');
  assert.ok(/\bfunction\s+h\s*\(/.test(appSrc), 'app.js must define declarative h() DOM builder helper');
  assert.ok(appSrc.includes('lastReviewDockSig'), 'app.js must preserve lastReviewDockSig guard');
  assert.ok(appSrc.includes('lastLeaseUiSig'), 'app.js must preserve lastLeaseUiSig guard');
  assert.ok(appSrc.includes('lastSuggestionsDrawerSig'), 'app.js must guard #suggestionsDrawer with state signature diffing');
  assert.ok(appSrc.includes('lastNotesListSig'), 'app.js must guard #notesList with state signature diffing');
});




