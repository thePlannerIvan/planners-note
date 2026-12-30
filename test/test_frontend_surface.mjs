import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildSurface } from '../scripts/planners-note.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import { activeFlagTasks } from '../scripts/lib/review-scope.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = resolve(HERE, '../assets');
const CANONICAL_TOKENS_PATH = resolve(HERE, '../../../docs/workbench-design/workbench-tokens.css');

test('HTTP server serves bundled ProseMirror + Mermaid static assets and blocks traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-fe-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, '# Hello\n\nBody.\n', 'utf8');
  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  try {
    const htmlRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('editor.bundle.js'));
    assert.equal(html.includes('<script src="/mermaid.bundle.js"></script>'), false, 'local shell omits eager /mermaid.bundle.js');
    assert.ok(html.includes('id="wordCount"'));
    assert.ok(html.includes('id="reviewMicroBar"'));
    assert.equal(html.includes('reviewDock') || html.includes('review-dock'), false, 'index.html must not contain retired reviewDock/review-dock selectors');
    assert.ok(html.includes('id="docMenuToggle"'));
    assert.ok(html.includes('id="sourceModeToggle"'));

    for (const [assetPath, expectedMime] of [
      ['/workbench-tokens.css', 'text/css'],
      ['/app.css', 'text/css'],
      ['/editor.css', 'text/css'],
      ['/editor.bundle.js', 'text/javascript'],
      ['/mermaid.bundle.js', 'text/javascript'],
      ['/app.js', 'text/javascript'],
      ['/app-review.js', 'text/javascript'],
      ['/app-notes.js', 'text/javascript'],
      ['/app-sync.js', 'text/javascript'],
      ['/app-transport.js', 'text/javascript'],
    ]) {
      const res = await fetch(`${srv.baseUrl}${assetPath}`);
      assert.equal(res.status, 200, `Expected 200 for ${assetPath}, got ${res.status}`);
      assert.ok(res.headers.get('content-type').includes(expectedMime));
    }

    const trav = await fetch(`${srv.baseUrl}/../package.json`);
    assert.ok(trav.status === 403 || trav.status === 404);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSurface produces self-contained Bear UI HTML without legacy CM6, cmdkSlot, block-feedback, marked, or 3s polling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-surf-'));
  const docPath = join(dir, 'note.md');
  writeFileSync(docPath, '# Surface Test\n\nParagraph.\n', 'utf8');
  try {
    const out = await buildSurface({ docPath });
    const html = readFileSync(out.entry_path, 'utf8');
    assert.ok(html.includes('{{REVIEW_BRIDGE}}'));
    assert.ok(html.includes('--wb-bottom'));
    assert.ok(html.includes('--wb-brand-seal'));
    assert.ok(html.includes('DocMdEditor'));
    assert.ok(html.includes('AppReview') && html.includes('AppNotes') && html.includes('AppSync'), 'DSH surface HTML must inline all decomposed frontend controller modules');
    assert.equal(/<script\s+src="\//.test(html), false, 'DSH surface HTML must inline all local script assets with zero external /script tags');
    assert.equal(/<link\s+rel="stylesheet"\s+href="\//.test(html), false, 'DSH surface HTML must inline all local stylesheets');
    assert.equal('mermaid_inlined' in out, false, 'buildSurface result must not emit mermaid_inlined');
    assert.equal(html.includes('planners-note-mermaid'), false, 'DSH surface must not emit planners-note-mermaid meta');
    assert.equal(html.includes('var PlannersMermaid='), false, 'DSH surface omits Mermaid engine');
    assert.ok(html.includes('id="wordCount"'));
    assert.ok(html.includes('id="toc"'));
    assert.ok(html.includes('id="reviewMicroBar"'));
    assert.equal(html.includes('reviewDock') || html.includes('review-dock'), false, 'DSH surface HTML must not contain retired reviewDock/review-dock selectors');
    assert.ok(!html.includes('cm6-editor'));
    assert.ok(!html.includes('cmdkSlot'));
    assert.ok(!html.includes('block-feedback'));
    assert.ok(!html.includes('marked.umd'));
    assert.ok(!html.includes('setInterval(syncTasks'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function extractWbTokens(blockText) {
  return [...blockText.matchAll(/(--wb-[a-z0-9-]+)\s*:/g)].map((m) => m[1]).sort();
}

function extractBraceSection(css, startPattern) {
  const idx = css.search(startPattern);
  assert.ok(idx !== -1, `Missing CSS section matching ${startPattern}`);
  const open = css.indexOf('{', idx);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw Error(`Unclosed CSS block for ${startPattern}`);
}

test('workbench design gates: canonical token hash, light/dark parity, no native modals/manual save, no colored border-left strips, and terminology/shortcut alignment', () => {
  const localTokensPath = join(ASSETS_DIR, 'workbench-tokens.css');
  assert.ok(existsSync(localTokensPath), 'Missing assets/workbench-tokens.css');
  const localTokens = readFileSync(localTokensPath, 'utf8');

  // 1. Canonical token byte-hash parity (when inside monorepo)
  if (existsSync(CANONICAL_TOKENS_PATH)) {
    const canonicalHash = createHash('sha256').update(readFileSync(CANONICAL_TOKENS_PATH)).digest('hex');
    const localHash = createHash('sha256').update(readFileSync(localTokensPath)).digest('hex');
    assert.equal(localHash, canonicalHash, 'assets/workbench-tokens.css drifted from docs/workbench-design/workbench-tokens.css');
  }

  // 2. Light / dual-host dark token parity
  const lightBlock = extractBraceSection(localTokens, /:root,\s*\nbody\s*\{/);
  const dshDarkBlock = extractBraceSection(localTokens, /body\[data-ds-dark-theme\]\s*\{/);
  const mediaDarkWrapper = extractBraceSection(localTokens, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/);
  const mediaDarkBlock = extractBraceSection(mediaDarkWrapper, /body:not\(\[data-ds-light-theme\]\)\s*\{/);

  const lightKeys = new Set(extractWbTokens(lightBlock));
  const dshDarkKeys = extractWbTokens(dshDarkBlock);
  const mediaDarkKeys = extractWbTokens(mediaDarkBlock);
  assert.deepEqual(dshDarkKeys, mediaDarkKeys, 'DSH dark and system dark blocks must override identical --wb-* tokens');
  for (const required of ['--wb-canvas', '--wb-rail', '--wb-bottom', '--wb-paper', '--wb-trough', '--wb-ink', '--wb-prose-ink', '--wb-accent', '--wb-focus-ring']) {
    assert.ok(lightKeys.has(required), `Light tokens missing ${required}`);
    assert.ok(dshDarkKeys.includes(required), `Dark tokens missing ${required}`);
  }

  // 3. No native window.confirm/prompt/alert or manual save / explicit edit button regressions (DESIGN.md §3.1)
  const html = readFileSync(join(ASSETS_DIR, 'index.html'), 'utf8');
  assert.equal(/保存主稿|保存文档/.test(html), false, 'index.html must never reintroduce manual save buttons');
  for (const jsName of ['app.js', 'app-review.js', 'app-notes.js', 'app-sync.js', 'app-layout.js', 'app-toc.js', 'app-images.js', 'app-transport.js']) {
    const js = readFileSync(join(ASSETS_DIR, jsName), 'utf8');
    assert.equal(/\bwindow\.(?:prompt|confirm|alert)\s*\(/.test(js), false, `${jsName} must not call window.prompt/confirm/alert`);
    assert.equal(/保存主稿|保存文档/.test(js), false, `${jsName} must not reintroduce manual save labels`);
    assert.equal(js.includes('note-edit-btn'), false, `${jsName} must not reintroduce explicit note-edit-btn (DESIGN.md §3.1)`);
    assert.equal(/reviewDock|review-dock|verifyHint|核查方向/.test(js), false, `${jsName} must not contain retired reviewDock/verifyHint/核查方向 symbols`);
    assert.equal(/(?<!DSH )Review Dock/.test(js), false, `${jsName} must use Review Micro-bar instead of Review Dock`);
  }

  // 3b. Search bar keydown handlers enforce IME composition guard (DESIGN.md §4.3)
  const searchSrc = readFileSync(resolve(HERE, '../editor-src/search-replace.js'), 'utf8');
  const imeGuards = searchSrc.match(/e\.isComposing\s*\|\|\s*e\.keyCode\s*===\s*229/g) ?? [];
  assert.ok(imeGuards.length >= 2, `search-replace.js must guard both find & replace inputs against IME Enter/Escape, found ${imeGuards.length}`);

  // 3c. Unused onViewStateChange & orphaned getAssetVersion hooks removed from extensions
  for (const extName of ['doc-image.js', 'callout.js', 'heading-fold.js']) {
    const extSrc = readFileSync(resolve(HERE, '../editor-src/extensions', extName), 'utf8');
    assert.equal(extSrc.includes('onViewStateChange'), false, `${extName} must not retain unused onViewStateChange hook`);
    assert.equal(extSrc.includes('getAssetVersion'), false, `${extName} must not retain orphaned getAssetVersion hook`);
  }

  // 4. No decorative colored border-left strips in authored CSS
  for (const cssName of ['app.css', 'editor.css']) {
    const css = readFileSync(join(ASSETS_DIR, cssName), 'utf8');
    const decorativeStrip = /border-left\s*:\s*[2-9]\d*(?:\.\d+)?px\s+solid\s+(?!var\(--line)/i;
    assert.equal(decorativeStrip.test(css), false, `${cssName} must not contain decorative colored border-left strips`);
  }

  // 5. Shared --diff-* tokens hoisted to body (light + dual-host dark parity), consumed by app.css, and --wb-dur-fast/--wb-ease-out motion grammar
  const editorCss = readFileSync(join(ASSETS_DIR, 'editor.css'), 'utf8');
  const appCss = readFileSync(join(ASSETS_DIR, 'app.css'), 'utf8');
  const extractDiffTokens = (blockText) => [...blockText.matchAll(/(--diff-[a-z0-9-]+)\s*:/g)].map((m) => m[1]).sort();

  const diffLightBlock = extractBraceSection(editorCss, /(?:^|\n)body\s*\{/);
  const diffDshDarkBlock = extractBraceSection(editorCss, /(?:^|\n)body\[data-ds-dark-theme\]\s*\{/);
  const diffMediaDarkWrapper = extractBraceSection(editorCss, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{/);
  const diffMediaDarkBlock = extractBraceSection(diffMediaDarkWrapper, /body:not\(\[data-ds-light-theme\]\)\s*\{/);

  const diffLightKeys = extractDiffTokens(diffLightBlock);
  const diffDshDarkKeys = extractDiffTokens(diffDshDarkBlock);
  const diffMediaDarkKeys = extractDiffTokens(diffMediaDarkBlock);
  assert.ok(diffLightKeys.length >= 10, `Expected shared --diff-* tokens on body, got ${diffLightKeys.length}`);
  assert.deepEqual(diffLightKeys, diffDshDarkKeys, 'body and body[data-ds-dark-theme] must define identical --diff-* tokens');
  assert.deepEqual(diffDshDarkKeys, diffMediaDarkKeys, 'DSH dark and system dark must define identical --diff-* tokens');

  assert.ok(appCss.includes('var(--diff-del-ink)'), 'app.css unmapped rows must consume shared --diff-del-ink');
  assert.ok(appCss.includes('var(--diff-del-bg-hover)'), 'app.css danger hover must consume shared --diff-del-bg-hover');
  assert.ok(appCss.includes('var(--diff-ins-ink)'), 'app.css unmapped rows must consume shared --diff-ins-ink');
  assert.equal(/\.unmapped-row-actions[\s\S]*?rgb\(180 35 24/.test(appCss), false, 'app.css must not hardcode light-mode rgb(180 35 24 ...) on unmapped danger hover');
  assert.ok(appCss.includes('.review-micro-bar'), 'app.css must define .review-micro-bar styles');
  assert.equal(appCss.includes('.review-dock'), false, 'app.css must remove all retired .review-dock* selectors');
  assert.equal(appCss.includes('.review-micro-bar .pm-icon-btn.is-danger:hover'), false, 'dead .review-micro-bar .pm-icon-btn.is-danger:hover rule must be absent');
  assert.equal(/\.(?:cm-pmd-del|pm-pmd-stack-del|pm-pmd-stack-ins)[^{]*\{[^}]*\.12s\s+ease/.test(editorCss), false, 'diff transitions in editor.css must use --wb-dur-fast and --wb-ease-out');

  // 6. Terminology & shortcut alignment (Review Micro-bar, ⌥↑ / ⌥↓, no 红字删除线, no stale 3.37 MB, showcase preserved)
  assert.ok(html.includes('<kbd>⌥↑ / ⌥↓</kbd>'), 'index.html shortcut sheet must display ⌥↑ / ⌥↓');
  assert.equal(html.includes('<kbd>↑ / ↓</kbd>'), false, 'index.html shortcut sheet must not display bare ↑ / ↓');
  const appReviewJs = readFileSync(join(ASSETS_DIR, 'app-review.js'), 'utf8');
  assert.ok(appReviewJs.includes('上一条 (⌥↑)') && appReviewJs.includes('下一条 (⌥↓)'), 'app-review.js Review Micro-bar buttons must display ⌥↑ / ⌥↓');
  assert.ok(appReviewJs.includes('待跟进'), 'app-review.js must use protocol-agnostic flag fallback copy');

  const rootDir = resolve(HERE, '..');
  const readme = readFileSync(join(rootDir, 'README.md'), 'utf8');
  assert.ok(
    readme.includes('](https://demyth.info/skills/media/desk/planners-note.webp)](https://demyth.info/skills/#planners-note)')
      && !readme.includes('planners-note-preview-v4.webp')
      && readFileSync(join(rootDir, 'TECHNICAL.md'), 'utf8').includes('assets/showcase/note-workbench.png'),
    'README.md must preserve showcase images',
  );
  for (const rel of ['README.md', 'TECHNICAL.md', 'SKILL.md', 'contracts/planners-note.md', 'scripts/planners-note.mjs']) {
    const txt = readFileSync(join(rootDir, rel), 'utf8');
    assert.equal(
      /(?:红字删除线|红色删除线|Storyline 工作台|核查工作台|3\.37 MB|闸门|护栏|防线|工作稿|(?<!DSH )Review Dock)/.test(txt),
      false,
      `${rel} contains forbidden or stale terminology`,
    );
  }
});

test('Review Fix #10: handleToggleFlagSuggestion rolls back on error/non-ok/superseded and applies applyInFlightStatuses on success', async () => {
  const vm = await import('node:vm');
  const mod = { exports: {} };
  vm.runInNewContext(readFileSync(join(ASSETS_DIR, 'app-review.js'), 'utf8'), {
    module: mod,
    DocMdEditor: { activeFlagTasks },
    exports: mod.exports,
  });
  const { createReviewController } = mod.exports;

  const makeHarness = ({ decideImpl, pendingOps = new Map() }) => {
    const editorSnapshots = [];
    const leaseCalls = [];
    const statusCalls = [];
    const ctrl = createReviewController({
      ui: {
        $: () => null,
        h: () => ({}),
        setChildren: () => {},
        positionPopover: () => {},
        ICON: {},
        showToast: () => {},
        status: (msg, isErr) => statusCalls.push({ msg, isErr }),
        formatNoteQuote: (v) => String(v ?? ''),
      },
      getEditor: () => ({
        setSuggestions: (list) => editorSnapshots.push(list.map((s) => ({ id: s.id, status: s.status }))),
        getPendingSuggestionOps: () => pendingOps,
        getSuggestionResolutionSummary: () => ({ resolvedReplaceIds: [], unmappedReplaceIds: [] }),
      }),
      getTransport: () => ({ decideSuggestion: decideImpl }),
      isSuperseded: () => false,
      withAuth: (p) => p,
      flushSaves: async () => ({ ok: true }),
      flushSavesSafe: async () => ({ ok: true }),
      applyLeaseState: (st) => leaseCalls.push(st),
      getTasks: () => [],
      setTasks: () => {},
      setDocSha: () => {},
      onDrawerStateChange: () => {},
    });
    ctrl.setInitialSuggestions([
      { id: 'f1', kind: 'flag', status: 'pending', reason: 'check' },
      { id: 'r1', kind: 'replace', status: 'accepted', replacement: 'X' },
    ]);
    return { ctrl, editorSnapshots, leaseCalls, statusCalls };
  };

  // 1. Success applies applyInFlightStatuses so concurrent in-flight replace ('accepted') is NOT clobbered back to 'pending'
  {
    const pendingOps = new Map([['r1', 'accepted']]);
    const h = makeHarness({
      pendingOps,
      decideImpl: async () => ({
        ok: true,
        suggestions: [
          { id: 'f1', kind: 'flag', status: 'checked', reason: 'check' },
          { id: 'r1', kind: 'replace', status: 'pending', replacement: 'X' },
        ],
      }),
    });
    await h.ctrl.handleToggleFlagSuggestion('f1');
    const finalSugs = h.ctrl.getSuggestions();
    assert.equal(finalSugs.find((s) => s.id === 'f1')?.status, 'checked');
    assert.equal(
      finalSugs.find((s) => s.id === 'r1')?.status,
      'accepted',
      'in-flight optimistic replace status must be preserved via applyInFlightStatuses',
    );
  }

  // 2. Non-ok response rolls back optimistic flag status
  {
    const h = makeHarness({
      decideImpl: async () => ({ ok: false, error: 'disk_busy' }),
    });
    await h.ctrl.handleToggleFlagSuggestion('f1');
    assert.equal(h.ctrl.getSuggestions().find((s) => s.id === 'f1')?.status, 'pending', 'non-ok must rollback flag status');
    assert.equal(h.editorSnapshots.at(-1)?.find((s) => s.id === 'f1')?.status, 'pending');
  }

  // 3. Superseded response rolls back optimistic flag status AND invokes applyLeaseState
  {
    const h = makeHarness({
      decideImpl: async () => ({ ok: false, code: 'session_superseded', details: { taken_by: 'sess-new' } }),
    });
    await h.ctrl.handleToggleFlagSuggestion('f1');
    assert.equal(h.ctrl.getSuggestions().find((s) => s.id === 'f1')?.status, 'pending', 'superseded must rollback flag status');
    assert.equal(h.leaseCalls.length, 1);
    assert.equal(h.leaseCalls[0]?.status, 'superseded');
    assert.equal(h.leaseCalls[0]?.taken_by, 'sess-new');
  }

  // 4. Thrown transport error rolls back optimistic flag status cleanly
  {
    const h = makeHarness({
      decideImpl: async () => { throw new Error('network_down'); },
    });
    await h.ctrl.handleToggleFlagSuggestion('f1');
    assert.equal(h.ctrl.getSuggestions().find((s) => s.id === 'f1')?.status, 'pending', 'thrown error must rollback flag status');
    assert.equal(h.editorSnapshots.at(-1)?.find((s) => s.id === 'f1')?.status, 'pending');
  }
});
