import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assertProperty, gen } from './lib/prop.mjs';
import * as blockScanner from '../scripts/lib/block-scanner.mjs';
import * as plannersNoteCli from '../scripts/planners-note.mjs';
import { buildSurface, renderSurfaceHtml, runCommand } from '../scripts/planners-note.mjs';
import * as routerModule from '../scripts/lib/router.mjs';
import * as surfaceModule from '../scripts/lib/surface.mjs';
import { stateDirFor } from '../scripts/lib/doc-io.mjs';
import { acquireLease, readLease } from '../scripts/lib/lease.mjs';
import { parseDocument } from '../scripts/lib/markdown.mjs';
import { openDocumentSnapshot, syncDocument } from '../scripts/lib/doc-sync.mjs';
import { listSuggestions, pushSuggestions } from '../scripts/lib/suggestions-store.mjs';
import { addNote, listNotes, listTasks, submitNotes } from '../scripts/lib/collab-queue.mjs';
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

// ── Slice A: Zero 4-Layer Mermaid Leakage + Lazy Command-Channel Mermaid ──

test('all 4 layers of DSH Mermaid leakage are removed from block-scanner, surface, CLI, and suggest', async () => {
  // Layer 1: Pure block scanner & CLI re-exports have no hasMermaidFence
  assert.equal('hasMermaidFence' in blockScanner, false, 'block-scanner.mjs must NOT export hasMermaidFence');
  assert.equal('hasMermaidFence' in plannersNoteCli, false, 'planners-note.mjs must NOT re-export hasMermaidFence');

  // Layer 3 helper removed from surface.mjs
  assert.equal('maybeUpgradeSurfaceForMermaid' in surfaceModule, false, 'surface.mjs must NOT export maybeUpgradeSurfaceForMermaid');

  // Layer 4: CLI --mermaid flag rejected & omitted from --help
  const { dir, docPath } = makeTempDoc('# Plain\n\nBody.\n');
  try {
    const flagRes = await runCli(['surface', docPath, '--mermaid', '--json']);
    assert.equal(flagRes.code, 2, `surface --mermaid must fail with exit 2, got ${flagRes.code}: ${flagRes.stderr}`);
    assert.match(flagRes.stderr, /--mermaid/);

    const helpAll = await runCli(['--help']);
    assert.equal(helpAll.code, 0);
    assert.equal(helpAll.stdout.includes('--mermaid'), false, '--help must not advertise --mermaid');
    assert.equal(helpAll.stdout.includes('mermaid_upgraded'), false, '--help must not mention mermaid_upgraded');

    const helpSurf = await runCli(['surface', '--help']);
    assert.equal(helpSurf.code, 0);
    assert.equal(helpSurf.stdout.includes('--mermaid'), false, 'surface --help must not advertise --mermaid');

    const helpSug = await runCli(['suggest', '--help']);
    assert.equal(helpSug.code, 0);
    assert.equal(helpSug.stdout.includes('mermaid_upgraded'), false, 'suggest --help must not mention mermaid_upgraded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('DSH buildSurface always produces lightweight HTML with clean { contract, doc } binding even on Mermaid docs', async () => {
  const { dir: dirPlain, docPath: plainDoc } = makeTempDoc('# Regular Doc\n\nJust prose.\n');
  const { dir: dirMmd, docPath: mmdDoc } = makeTempDoc('# Diagram Doc\n\n```mermaid\nflowchart LR\n  A-->B\n```\n');
  try {
    const plainOut = await buildSurface({ docPath: plainDoc });
    const plainHtml = readFileSync(plainOut.entry_path, 'utf8');
    const plainBinding = JSON.parse(readFileSync(plainOut.binding_path, 'utf8'));
    const plainBytes = Buffer.byteLength(plainHtml, 'utf8');

    assert.equal('mermaid_inlined' in plainOut, false, 'buildSurface result must not carry mermaid_inlined');
    assert.deepEqual(Object.keys(plainBinding).sort(), ['contract', 'doc'], 'binding.json must hold only { contract, doc }');
    assert.equal(plainHtml.includes('planners-note-mermaid'), false, 'DSH index.html must not emit <meta name="planners-note-mermaid">');
    assert.equal(plainHtml.includes('var PlannersMermaid='), false, 'DSH surface must NOT inline mermaid.bundle.js');
    assert.ok(plainBytes < 1_200_000, `Expected lightweight DSH surface < 1.2MB, got ${(plainBytes / 1024).toFixed(1)} KiB`);

    const mmdOut = await buildSurface({ docPath: mmdDoc });
    const mmdHtml = readFileSync(mmdOut.entry_path, 'utf8');
    const mmdBinding = JSON.parse(readFileSync(mmdOut.binding_path, 'utf8'));

    assert.equal('mermaid_inlined' in mmdOut, false, 'buildSurface result on Mermaid doc must not carry mermaid_inlined');
    assert.deepEqual(Object.keys(mmdBinding).sort(), ['contract', 'doc'], 'Mermaid doc binding.json must hold only { contract, doc }');
    assert.equal(mmdHtml.includes('planners-note-mermaid'), false, 'Mermaid doc DSH HTML must not emit <meta name="planners-note-mermaid">');
    assert.equal(mmdHtml.includes('var PlannersMermaid='), false, 'Mermaid doc DSH HTML must remain lightweight without inlining Mermaid');
    assert.equal(mmdHtml, plainHtml, 'DSH index.html must have one deterministic lightweight build shape');
    assert.equal(renderSurfaceHtml(), plainHtml);
  } finally {
    rmSync(dirPlain, { recursive: true, force: true });
    rmSync(dirMmd, { recursive: true, force: true });
  }
});

test('suggest and runCommand pushing Mermaid replace never rebuild DSH index.html or emit mermaid_upgraded', async () => {
  const { dir, docPath } = makeTempDoc('# Plan\n\nInsert architecture diagram here.\n\nSecond slot.\n');
  try {
    const surf = await buildSurface({ docPath });
    const htmlBefore = readFileSync(surf.entry_path, 'utf8');
    const mtimeBefore = statSync(surf.entry_path).mtimeMs;
    assert.equal(htmlBefore.includes('var PlannersMermaid='), false);

    const activeLease = await acquireLease(docPath, {
      sessionId: 'sess-keep-alive',
      runtime: 'local',
      ownerPid: process.pid,
      requireToken: true,
    });
    assert.equal(activeLease.lease.session_id, 'sess-keep-alive');

    await new Promise((r) => setTimeout(r, 20));

    // CLI suggest with Mermaid fence -> no HTML rebuild, no mermaid_upgraded
    const mmdSugRes = await runCli(['suggest', docPath, '--json-stdin'], {
      stdin: JSON.stringify({
        suggestions: [{
          kind: 'replace',
          exact: 'Insert architecture diagram here.',
          replacement: '```mermaid\nflowchart LR\n  User-->Kernel\n```',
          reason: 'visualize architecture',
        }],
      }),
    });
    assert.equal(mmdSugRes.code, 0, mmdSugRes.stderr);
    const mmdSugJson = JSON.parse(mmdSugRes.stdout);
    assert.equal(mmdSugJson.ok, true);
    assert.equal('mermaid_upgraded' in mmdSugJson, false, 'CLI suggest receipt must not include mermaid_upgraded');
    assert.equal(statSync(surf.entry_path).mtimeMs, mtimeBefore, 'CLI suggest must NOT rewrite DSH index.html');
    assert.equal(readFileSync(surf.entry_path, 'utf8'), htmlBefore);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(surf.binding_path, 'utf8'))).sort(), ['contract', 'doc']);

    const leaseAfter = await readLease(docPath);
    assert.equal(leaseAfter.session_id, 'sess-keep-alive');
    assert.equal(leaseAfter.status, 'active');

    // runCommand model-only suggest with Mermaid fence -> also no HTML rebuild, no mermaid_upgraded
    const receipt = await runCommand(
      { file: surf.surface_path, base: join(dir, '.planners-note', surf.surface.id.split('/')[1]), projectRoot: dir, host: 'dsh' },
      {
        route: 'suggest',
        body: {
          suggestions: [{
            kind: 'replace',
            exact: 'Second slot.',
            replacement: '~~~mermaid\ngraph TD\n  A-->B\n~~~',
            reason: 'diagram via command',
          }],
        },
      },
      { browser: false },
    );
    assert.equal(receipt.ok, true);
    assert.equal('mermaid_upgraded' in receipt, false, 'runCommand suggest receipt must not include mermaid_upgraded');
    assert.equal(statSync(surf.entry_path).mtimeMs, mtimeBefore, 'runCommand suggest must NOT rewrite DSH index.html');
    assert.equal(readFileSync(surf.entry_path, 'utf8'), htmlBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mermaid_bundle read-only lease-free command route serves cached gzip-base64 (< 2 MiB) & bounded utf8-chunk fallback over worker_stdio', async () => {
  const { dir, docPath } = makeTempDoc('# Mermaid Lazy Route\n\nPlain text.\n');
  const mermaidAssetPath = join(ROOT, 'assets', 'mermaid.bundle.js');
  const expectedRaw = readFileSync(mermaidAssetPath);
  const expectedText = expectedRaw.toString('utf8');
  const expectedSha = createHash('sha256').update(expectedRaw).digest('hex');
  const backendManifest = JSON.parse(readFileSync(join(ROOT, 'review-backend.json'), 'utf8'));

  assert.ok(
    backendManifest.read_only_commands?.values?.includes('mermaid_bundle'),
    'review-backend.json read_only_commands.values must include mermaid_bundle',
  );
  assert.equal(routerModule.ROUTES.mermaid_bundle?.mutating, false);
  assert.equal(routerModule.ROUTES.mermaid_bundle?.requireLease, false);
  assert.equal(routerModule.MODEL_ONLY_ROUTES.has('mermaid_bundle'), false);

  try {
    const surf = await buildSurface({ docPath });
    // Acquire a strict bound lease owned by another session to prove mermaid_bundle is lease-free
    await acquireLease(docPath, {
      sessionId: 'sess-other-owner',
      runtime: 'local',
      ownerPid: process.pid,
      requireToken: true,
    });
    const surfaceObj = {
      file: surf.surface_path,
      base: join(dir, '.planners-note', surf.surface.id.split('/')[1]),
      projectRoot: dir,
      host: 'dsh',
    };

    // 1. Default gzip-base64 via runCommand (browser: true, no lease token)
    const gzReceipt = await runCommand(surfaceObj, { route: 'mermaid_bundle', body: {} }, { browser: true });
    assert.equal(gzReceipt.ok, true, gzReceipt.error);
    assert.equal(gzReceipt.encoding, 'gzip-base64');
    assert.equal(gzReceipt.sha256, expectedSha);
    assert.equal(typeof gzReceipt.data, 'string');
    const serializedGzBytes = Buffer.byteLength(JSON.stringify(gzReceipt), 'utf8');
    assert.ok(serializedGzBytes < 2 * 1024 * 1024, `gzip-base64 receipt must stay < 2 MiB (well below 4 MiB OUTPUT_LIMIT), got ${serializedGzBytes}`);
    const inflated = gunzipSync(Buffer.from(gzReceipt.data, 'base64'));
    assert.equal(inflated.equals(expectedRaw), true, 'inflated gzip-base64 must byte-match assets/mermaid.bundle.js');

    // 2. Bounded UTF-8 chunked fallback + clamping oversized chunk_size below 2 MiB
    const chunks = [];
    let chunkIndex = 0;
    let totalChunks = 1;
    while (chunkIndex < totalChunks) {
      const ch = await runCommand(
        surfaceObj,
        { route: 'mermaid_bundle', body: { encoding: 'utf8-chunk', chunk_index: chunkIndex, chunk_size: 10_000_000 } },
        { browser: true },
      );
      assert.equal(ch.ok, true, ch.error);
      assert.equal(ch.encoding, 'utf8-chunk');
      assert.equal(ch.sha256, expectedSha);
      assert.equal(ch.chunk_index, chunkIndex);
      assert.ok(ch.chunk_size <= 1_500_000, `chunk_size must be clamped safely <= 1.5MB, got ${ch.chunk_size}`);
      const chBytes = Buffer.byteLength(JSON.stringify(ch), 'utf8');
      assert.ok(chBytes < 2 * 1024 * 1024, `utf8-chunk response must stay < 2 MiB, got ${chBytes}`);
      totalChunks = ch.total_chunks;
      assert.equal(ch.has_more, chunkIndex + 1 < totalChunks);
      chunks.push(ch.data);
      chunkIndex += 1;
    }
    assert.ok(totalChunks >= 2, `Expected multi-chunk response, got ${totalChunks}`);
    assert.equal(chunks.join(''), expectedText, 'reassembled utf8-chunk data must match assets/mermaid.bundle.js');

    // Custom smaller chunk_size also reassembles identically
    const small0 = await runCommand(
      surfaceObj,
      { route: 'mermaid_bundle', body: { encoding: 'utf8-chunk', chunk_index: 0, chunk_size: 700_000 } },
      { browser: true },
    );
    assert.equal(small0.ok, true);
    assert.equal(small0.chunk_size, 700_000);
    assert.equal(small0.total_chunks, Math.ceil(expectedText.length / 700_000));

    // Invalid requests fail cleanly with asset_request
    for (const badBody of [
      { encoding: 'brotli' },
      { encoding: 'utf8-chunk', chunk_index: -1 },
      { encoding: 'utf8-chunk', chunk_index: 9999 },
      { encoding: 'utf8-chunk', chunk_index: 0, chunk_size: 0 },
      { encoding: 'utf8-chunk', chunk_index: 0, chunk_size: -5 },
    ]) {
      const bad = await runCommand(surfaceObj, { route: 'mermaid_bundle', body: badBody }, { browser: true });
      assert.equal(bad.ok, false, `Expected failure for ${JSON.stringify(badBody)}`);
      assert.equal(bad.code, 'asset_request');
    }

    // 3. Real --worker-stdio --browser NDJSON wire check against 4 MiB OUTPUT_LIMIT
    const workerChild = spawn(process.execPath, [CLI, 'command', '--root', dir, '--worker-stdio', '--browser'], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      const sendReq = (req) => new Promise((resolveReq, rejectReq) => {
        let buf = '';
        const onData = (c) => {
          buf += c.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            workerChild.stdout.off('data', onData);
            const line = buf.slice(0, nl);
            resolveReq({ lineBytes: Buffer.byteLength(line, 'utf8'), parsed: JSON.parse(line) });
          }
        };
        workerChild.stdout.on('data', onData);
        workerChild.once('error', rejectReq);
        workerChild.stdin.write(`${JSON.stringify(req)}\n`);
      });

      const r1 = await sendReq({
        id: 'mmd-1',
        surface: { file: surf.surface_path, base: surfaceObj.base, projectRoot: dir, host: 'dsh' },
        payload: { route: 'mermaid_bundle', body: {} },
      });
      assert.equal(r1.parsed.id, 'mmd-1');
      assert.equal(r1.parsed.receipt.ok, true);
      assert.equal(r1.parsed.receipt.encoding, 'gzip-base64');
      assert.equal(r1.parsed.receipt.sha256, expectedSha);
      assert.ok(r1.lineBytes < 2 * 1024 * 1024, `worker_stdio line must be comfortably < 4 MiB OUTPUT_LIMIT, got ${r1.lineBytes}`);

      // Second call hits in-memory cache and returns identical digest/payload rapidly
      const tCache0 = performance.now();
      const r2 = await sendReq({
        id: 'mmd-2',
        surface: { file: surf.surface_path, base: surfaceObj.base, projectRoot: dir, host: 'dsh' },
        payload: { route: 'mermaid_bundle', body: {} },
      });
      const cacheMs = performance.now() - tCache0;
      assert.equal(r2.parsed.receipt.ok, true);
      assert.equal(r2.parsed.receipt.sha256, expectedSha);
      assert.equal(r2.parsed.receipt.data, r1.parsed.receipt.data);
      assert.ok(cacheMs < 500, `Cached worker_stdio mermaid_bundle should be fast, took ${cacheMs.toFixed(1)}ms`);
    } finally {
      workerChild.stdin.end();
      workerChild.kill('SIGTERM');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppTransport sidebar exposes mermaidBundle(body) while local stays on /mermaid.bundle.js', async () => {
  const transportSrc = readFileSync(join(ROOT, 'assets', 'app-transport.js'), 'utf8');
  const calls = [];
  const sidebarSandbox = {
    globalThis: null,
    URLSearchParams,
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); id.unref?.(); return id; },
    clearTimeout,
    parent: {},
    __REVIEW_BASE__: 'http://127.0.0.1:1',
    ReviewBridge: {
      connect: async () => ({
        capabilities: ['command'],
        command: async (req) => {
          calls.push(req);
          return { ok: true, encoding: 'gzip-base64', sha256: 'abc', data: 'H4sI' };
        },
        on: () => {},
        wake: async () => ({ ok: true }),
        asset: async (p) => p,
      }),
    },
  };
  sidebarSandbox.globalThis = sidebarSandbox;
  runInNewContext(transportSrc, sidebarSandbox);
  const sidebarT = await sidebarSandbox.AppTransport.connect();
  assert.equal(sidebarT.mode, 'sidebar');
  assert.equal(typeof sidebarT.mermaidBundle, 'function', 'sidebar transport must expose mermaidBundle()');
  const res = await sidebarT.mermaidBundle({ encoding: 'utf8-chunk', chunk_index: 1 });
  assert.equal(res.ok, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(calls)),
    [{ route: 'mermaid_bundle', body: { encoding: 'utf8-chunk', chunk_index: 1 } }],
  );

  const localSandbox = { globalThis: null, URLSearchParams };
  localSandbox.globalThis = localSandbox;
  runInNewContext(transportSrc, localSandbox);
  const localT = await localSandbox.AppTransport.connect();
  assert.equal(localT.mode, 'local');
  assert.equal(typeof localT.mermaidBundle, 'undefined', 'local transport stays on static /mermaid.bundle.js');
});

test('code-mermaid removes isOfflineMermaidOmitted/reload fallback and lazily loads gzip-base64 + utf8-chunk via blob: singleton with immediate URL.revokeObjectURL', async () => {
  assert.equal('isOfflineMermaidOmitted' in codeMermaid, false, 'isOfflineMermaidOmitted must be removed');
  assert.equal('createMermaidReloadFallback' in codeMermaid, false, 'createMermaidReloadFallback must be removed');
  assert.equal(typeof codeMermaid.setMermaidBundleFetcher, 'function', 'setMermaidBundleFetcher must be exported');
  assert.equal(typeof codeMermaid.createMermaidRetryFallback, 'function', 'createMermaidRetryFallback must be exported');

  // Install minimal DOM + URL harness around loadMermaidEngine
  const prevDocument = globalThis.document;
  const prevMermaid = globalThis.PlannersMermaid;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  const prevDecompressionStream = globalThis.DecompressionStream;

  const createdBlobs = new Map();
  const revokedUrls = [];
  let blobSeq = 0;
  let nextScriptBehavior = 'load';

  const makeMockDocument = () => {
    const scripts = [];
    return {
      head: {
        append(el) {
          scripts.push(el);
          queueMicrotask(async () => {
            if (nextScriptBehavior === 'error') {
              el.onerror?.();
              return;
            }
            const blob = createdBlobs.get(el.src);
            const code = blob ? await blob.text() : '';
            if (code.includes('TEST_MERMAID_PAYLOAD')) {
              globalThis.PlannersMermaid = { render: async () => ({ svg: '<svg/>' }), __source: code };
            }
            el.onload?.();
          });
        },
      },
      querySelector: () => null,
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          dataset: {},
          removed: false,
          remove() { this.removed = true; },
        };
      },
    };
  };

  try {
    globalThis.document = makeMockDocument();
    URL.createObjectURL = (blob) => {
      blobSeq += 1;
      const url = `blob:test-mermaid-${blobSeq}`;
      createdBlobs.set(url, blob);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      revokedUrls.push(url);
    };

    // 1. Gzip-base64 happy path + singleton deduplication + immediate revokeObjectURL
    delete globalThis.PlannersMermaid;
    const sampleJs = '/* TEST_MERMAID_PAYLOAD */ window.PlannersMermaid = { ok: 1 };';
    const sampleGzB64 = gzipSync(Buffer.from(sampleJs, 'utf8')).toString('base64');
    let gzCalls = 0;
    codeMermaid.setMermaidBundleFetcher(async (req) => {
      gzCalls += 1;
      assert.equal(req?.encoding, 'gzip-base64');
      return { ok: true, encoding: 'gzip-base64', sha256: 'deadbeef', data: sampleGzB64 };
    });

    const [m1, m2] = await Promise.all([
      codeMermaid.loadMermaidEngine(),
      codeMermaid.loadMermaidEngine(),
    ]);
    assert.ok(m1 && m1 === m2, 'Concurrent loadMermaidEngine calls must share one singleton promise');
    assert.equal(gzCalls, 1, 'Concurrent calls must invoke mermaidBundle exactly once');
    assert.equal(m1.__source, sampleJs, 'Inflated blob script text must match original JS');
    assert.equal(revokedUrls.length, 1, 'URL.revokeObjectURL must be called immediately on script load');
    assert.equal(revokedUrls[0], 'blob:test-mermaid-1');

    // 2. Script error revokes blob URL immediately AND resets singleton so retry succeeds
    delete globalThis.PlannersMermaid;
    nextScriptBehavior = 'error';
    const failed = await codeMermaid.loadMermaidEngine();
    assert.equal(failed, null);
    assert.equal(revokedUrls.length, 2, 'URL.revokeObjectURL must be called immediately on script error');
    assert.equal(revokedUrls[1], 'blob:test-mermaid-2');

    // Retry now succeeds
    nextScriptBehavior = 'load';
    const retried = await codeMermaid.loadMermaidEngine();
    assert.ok(retried && typeof retried.render === 'function');
    assert.equal(revokedUrls.length, 3);

    // 3. UTF-8 chunked fallback when DecompressionStream is absent
    delete globalThis.PlannersMermaid;
    globalThis.DecompressionStream = undefined;
    const chunkParts = ['/* TEST_MERMAID_PAYLOAD */ ', 'var a = 1; ', 'var b = 2;'];
    const chunkReqs = [];
    codeMermaid.setMermaidBundleFetcher(async (req) => {
      chunkReqs.push(req);
      const idx = req?.chunk_index ?? 0;
      return {
        ok: true,
        encoding: 'utf8-chunk',
        sha256: 'chunksha',
        chunk_index: idx,
        chunk_size: 32,
        total_chunks: chunkParts.length,
        has_more: idx + 1 < chunkParts.length,
        data: chunkParts[idx],
      };
    });
    const mChunked = await codeMermaid.loadMermaidEngine();
    assert.ok(mChunked && mChunked.__source === chunkParts.join(''), 'UTF-8 chunks must reassemble identically');
    assert.deepEqual(
      chunkReqs.map((r) => [r.encoding, r.chunk_index]),
      [['utf8-chunk', 0], ['utf8-chunk', 1], ['utf8-chunk', 2]],
    );
    assert.equal(revokedUrls.length, 4);
  } finally {
    codeMermaid.setMermaidBundleFetcher(null);
    globalThis.document = prevDocument;
    if (prevMermaid === undefined) delete globalThis.PlannersMermaid;
    else globalThis.PlannersMermaid = prevMermaid;
    URL.createObjectURL = prevCreateObjectURL;
    URL.revokeObjectURL = prevRevokeObjectURL;
    globalThis.DecompressionStream = prevDecompressionStream;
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
      suggestions: [{ kind: 'replace', exact: 'Alpha line', replacement: 'Beta line', reason: 'test' }],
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

test('frontend controller is decomposed into 4 cohesive browser modules with h() builder and state-signature render guards', () => {
  const appSrc = readFileSync(join(ROOT, 'assets', 'app.js'), 'utf8');
  const reviewSrc = readFileSync(join(ROOT, 'assets', 'app-review.js'), 'utf8');
  const notesSrc = readFileSync(join(ROOT, 'assets', 'app-notes.js'), 'utf8');
  const syncSrc = readFileSync(join(ROOT, 'assets', 'app-sync.js'), 'utf8');

  assert.ok(/\bfunction\s+h\s*\(/.test(appSrc), 'app.js must define declarative h() DOM builder helper');
  assert.ok(appSrc.includes('lastLeaseUiSig'), 'app.js must preserve lastLeaseUiSig guard');
  assert.ok(appSrc.includes('AppReview.createReviewController'), 'app.js must delegate review micro-bar & suggestions drawer to AppReview');
  assert.ok(appSrc.includes('AppNotes.createNotesController'), 'app.js must delegate notes drawer & task recovery to AppNotes');
  assert.ok(appSrc.includes('AppSync.createSyncController'), 'app.js must delegate sync, conflict banner & history to AppSync');
  assert.ok(appSrc.split('\n').length < 1100, `Decomposed app.js shell should stay concise (< 1100 lines), got ${appSrc.split('\n').length}`);
  for (const movedFn of ['function renderReviewMicroBar', 'function renderSuggestionsUi', 'function buildNoteRow', 'function resolveBaselineConflict', 'function openHistory']) {
    assert.equal(appSrc.includes(movedFn), false, `app.js must delegate "${movedFn}" to its cohesive controller module`);
  }

  assert.ok(reviewSrc.includes('lastReviewMicroBarSig'), 'app-review.js must guard #reviewMicroBar with lastReviewMicroBarSig');
  assert.ok(reviewSrc.includes('lastSuggestionsDrawerSig'), 'app-review.js must guard #suggestionsDrawer with state signature diffing');
  assert.ok(notesSrc.includes('lastNotesListSig'), 'app-notes.js must guard #notesList with state signature diffing');
  assert.ok(syncSrc.includes('resolveBaselineConflict') && syncSrc.includes('openHistory'), 'app-sync.js must own conflict banner resolution & version history');
});




