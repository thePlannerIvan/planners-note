import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSurface } from '../scripts/planners-md.mjs';
import { acquireLease } from '../scripts/lib/lease.mjs';
import { completeTask, listSuggestions, listTasks, pushSuggestions } from '../scripts/lib/review-queue.mjs';
import { startServer } from '../scripts/lib/server.mjs';

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  try {
    return req('playwright');
  } catch {
    const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
    return req(join(globalRoot, 'playwright'));
  }
}

const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const VALID_PNG = Buffer.from(VALID_PNG_BASE64, 'base64');

function makeTempDoc(content) {
  const dir = mkdtempSync(join(tmpdir(), 'planners-md-e2e-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

test('Planners-md Browser E2E (single Chromium instance)', async (t) => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless: true });

  t.after(async () => {
    await browser.close();
  });

  await t.test('Bear Float Paper UI, dark theme, Aa font stepper, live word count & zero-image no-empty-assets', async () => {
    const { dir, docPath } = makeTempDoc('# 标题一\n\n第一段中文测试内容 Hello world。\n\n## 标题二\n\n第二段正文。\n');
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.cm-editor');

      // Bear Float Paper dimensions & colors
      const layoutMetrics = await page.evaluate(() => {
        const paper = document.querySelector('#blocks');
        const topbar = document.querySelector('.topbar');
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const paperBg = getComputedStyle(paper).backgroundColor;
        return {
          paperWidth: Math.round(paper.getBoundingClientRect().width),
          topbarHeight: Math.round(topbar.getBoundingClientRect().height),
          bodyBg,
          paperBg,
          wordCount: document.querySelector('#wordCount')?.textContent,
        };
      });
      assert.equal(layoutMetrics.paperWidth, 760);
      assert.equal(layoutMetrics.topbarHeight, 48);
      assert.equal(layoutMetrics.bodyBg, 'rgb(246, 247, 248)');
      assert.equal(layoutMetrics.paperBg, 'rgb(255, 255, 255)');
      assert.ok(layoutMetrics.wordCount.includes('字'));

      // Dark theme via data-ds-dark-theme
      await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''));
      const darkColors = await page.evaluate(() => ({
        bodyBg: getComputedStyle(document.body).backgroundColor,
        paperBg: getComputedStyle(document.querySelector('#blocks')).backgroundColor,
      }));
      assert.equal(darkColors.bodyBg, 'rgb(24, 24, 26)');
      assert.equal(darkColors.paperBg, 'rgb(34, 34, 37)');

      // Aa font size stepper
      await page.click('#typeToggle');
      await page.click('#fontLarger');
      const fsText = await page.textContent('#fontSizeValue');
      assert.equal(fsText, '17px');

      // Word count updates when typing
      const prevWc = await page.textContent('#wordCount');
      await page.click('.cm-content');
      await page.keyboard.type('新增二十个汉字测试字数统计更新');
      await page.waitForFunction(
        (before) => document.querySelector('#wordCount')?.textContent !== before,
        prevWc,
      );

      // Zero-picture doc must NOT create an empty assets/ directory
      assert.equal(existsSync(join(dir, 'assets')), false);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Zero-prompt paste & drop image uploads to assets/ and reuses in-dir images', async () => {
    const { dir, docPath } = makeTempDoc('# Images\n\nBody line.\n');
    mkdirSync(join(dir, 'media'), { recursive: true });
    const existingImg = join(dir, 'media', 'keep.png');
    writeFileSync(existingImg, VALID_PNG);

    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-owner', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.cm-editor');
      await page.click('.cm-content');
      await page.keyboard.press('Meta+ArrowDown');

      // 1. Paste clipboard PNG
      await page.evaluate((b64) => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], 'screenshot.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('.cm-content').dispatchEvent(ev);
      }, VALID_PNG_BASE64);

      await page.waitForFunction(() => /!\[\]\(assets\/\d{8}-\d{6}-[0-9a-f]{4}\.png\)/.test(
        window.__plannersMdApp.editor.getContent(),
      ));
      await page.waitForSelector('.cm-doc-image-widget img');
      await page.waitForFunction(() => {
        const img = document.querySelector('.cm-doc-image-widget img');
        return img && img.complete && img.naturalWidth > 0;
      });
      const uploadedFiles = readdirSync(join(dir, 'assets'));
      assert.equal(uploadedFiles.length, 1);

      // 2. Drop existing in-dir image via file:// URI -> reuses media/keep.png without copying
      await page.evaluate((filePath) => {
        const dt = new DataTransfer();
        dt.setData('text/uri-list', `file://${filePath}`);
        const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 400, clientY: 300 });
        document.querySelector('.cm-content').dispatchEvent(ev);
      }, existingImg);

      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('![](media/keep.png)'));
      assert.equal(readdirSync(join(dir, 'assets')).length, 1);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Table cell UX: preview with @lezer/markdown, cell click, Tab/Enter nav, +Row button, and TSV paste', async () => {
    const { dir, docPath } = makeTempDoc('# Tables\n\n| Col1 | Col2 |\n| --- | --- |\n| **Bold** | `code` |\n\nAfter.\n');
    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-owner', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.cm-doc-table-widget table');

      // Check inline GFM rendering in unfocused preview
      const previewHtml = await page.innerHTML('.cm-doc-table-widget tbody');
      assert.ok(previewHtml.includes('<strong>Bold</strong>'));
      assert.ok(previewHtml.includes('<code>code</code>'));

      // Click cell -> enters table edit mode with toolbar
      await page.click('.cm-doc-table-widget tbody td[data-row="2"][data-col="0"]');
      await page.waitForSelector('.cm-doc-table-toolbar');

      // Tab moves to Col2 cell & typing replaces selection
      await page.keyboard.press('Tab');
      await page.keyboard.type('updated-cell');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('updated-cell'));

      // Click "+ 行" adds a row
      await page.click('.cm-doc-table-btn[data-table-op="add-row"]');
      await page.keyboard.type('row2-c1');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('row2-c1'));

      // Shift+Tab navigates backwards and Enter navigates down / adds row at end
      await page.keyboard.press('Tab');
      await page.keyboard.type('row2-c2');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.type('row2-c1-edited');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('row2-c1-edited'));
      await page.keyboard.press('Enter');
      await page.keyboard.type('row3-c1');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('row3-c1'));

      // +Col & -Col buttons mutate columns cleanly
      await page.click('.cm-doc-table-btn[data-table-op="add-col"]');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('列3'));
      await page.click('.cm-doc-table-btn[data-table-op="del-col"]');
      await page.waitForFunction(() => !window.__plannersMdApp.editor.getContent().includes('列3'));

      // Move to end of doc and paste TSV, then HTML <table>
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const len = ed.getContent().length;
        ed.view.dispatch({ selection: { anchor: len } });
      });
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData('text/plain', 'Name\tScore\nAlice\t98\nBob\t95');
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('.cm-content').dispatchEvent(ev);
      });
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('| Name | Score |'));

      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const len = ed.getContent().length;
        ed.view.dispatch({ changes: { from: len, to: len, insert: '\n\n' }, selection: { anchor: len + 2 } });
        const dt = new DataTransfer();
        dt.setData('text/html', '<table><tr><th>H1</th><th>H2</th></tr><tr><td>V1</td><td>V2</td></tr></table>');
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('.cm-content').dispatchEvent(ev);
      });
      await page.waitForFunction(() => {
        const txt = window.__plannersMdApp.editor.getContent();
        return txt.includes('| H1 | H2 |') && txt.includes('| V1 | V2 |') && !window.__plannersMdApp.editor.isDirty();
      });
      // Move cursor outside the pasted table so it renders as unfocused preview widget
      await page.evaluate(() => {
        window.__plannersMdApp.editor.view.dispatch({ selection: { anchor: 0 } });
      });
      const diskTables = readFileSync(docPath, 'utf8');
      assert.ok(diskTables.includes('| H1 | H2 |') && diskTables.includes('| V1 | V2 |'));
      await page.waitForFunction(() => [...document.querySelectorAll('.cm-doc-table-widget')].some((el) => el.textContent.includes('H1') && el.textContent.includes('V1')));
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Code highlight + copy, Cmd+F/H search-replace, slash menu, checkbox, collapsible quote', async () => {
    const md = [
      '# Code & Tools',
      '',
      '```js',
      'const answer = 42;',
      'console.log(answer);',
      '```',
      '',
      '- [ ] Todo one',
      '',
      '> Quote block one',
      '',
      '> Quote block two',
      '',
      'FindTarget word here and FindTarget again.',
      '',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(md);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.cm-doc-code-copy');

      // Verify syntax highlighting produces colored span tokens inside FencedCode
      const hasHighlightedSpan = await page.evaluate(() => {
        const codeLines = [...document.querySelectorAll('.cm-line.cm-doc-codeblock span')];
        return codeLines.some((s) => s.className && s.className !== 'cm-doc-code-actions' && s.className !== 'cm-doc-code-lang' && s.className !== 'cm-doc-code-copy');
      });
      assert.equal(hasHighlightedSpan, true);

      // Copy code button copies inner code without fences
      await page.click('.cm-doc-code-copy', { force: true });
      await page.waitForFunction(() => document.querySelector('.cm-doc-code-copy')?.textContent === '已复制');
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(copied, 'const answer = 42;\nconsole.log(answer);');

      // Checkbox click toggles [ ] -> [x]
      await page.click('.cm-doc-checkbox');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('- [x] Todo one'));

      // Collapsible quote group (>= 2 quotes) expands on click
      await page.waitForSelector('.cm-doc-quote-collapsed');
      await page.click('.cm-doc-quote-collapsed');
      await page.waitForSelector('.cm-doc-quote-head');

      // Cmd+F find highlights matches
      await page.click('.cm-content');
      await page.keyboard.press('ControlOrMeta+f');
      await page.waitForSelector('.cm-panel.cm-search input[name="search"]');
      await page.fill('.cm-panel.cm-search input[name="search"]', 'FindTarget');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.cm-searchMatch');
      await page.click('.cm-panel.cm-search button[name="close"]');

      // Cmd+H find & replace all
      await page.click('.cm-content');
      await page.keyboard.press('ControlOrMeta+h');
      await page.waitForSelector('.cm-panel.cm-search input[name="search"]');
      await page.fill('.cm-panel.cm-search input[name="search"]', 'FindTarget');
      await page.fill('.cm-panel.cm-search input[name="replace"]', 'ReplacedWord');
      await page.click('.cm-panel.cm-search button[name="replaceAll"]');
      await page.waitForFunction(() => {
        const txt = window.__plannersMdApp.editor.getContent();
        return !txt.includes('FindTarget') && txt.includes('ReplacedWord');
      });
      await page.click('.cm-panel.cm-search button[name="close"]');

      // Slash menu on blank line at end
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const doc = ed.getContent();
        ed.view.dispatch({ selection: { anchor: doc.length } });
      });
      await page.keyboard.type('/');
      await page.waitForSelector('.cm-doc-slash-menu:not([hidden])');
      await page.click('.cm-doc-slash-item[data-cmd="hr"]');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('---'));

      // Fence open/close edit propagates cleanly across downstream heading & TOC and syncs to disk
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const len = ed.getContent().length;
        ed.view.dispatch({
          changes: { from: len, to: len, insert: '\n\n```py\nx = 1\n\n# FenceBoundaryHeading\n' },
        });
      });
      await page.waitForFunction(() => (
        ![...document.querySelectorAll('#toc .toc-heading')].some((el) => el.textContent.includes('FenceBoundaryHeading'))
        && [...document.querySelectorAll('.cm-line.cm-doc-codeblock')].some((el) => el.textContent.includes('# FenceBoundaryHeading'))
      ));

      // Insert closing fence -> # FenceBoundaryHeading flips to real heading in editor & TOC
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const txt = ed.getContent();
        const at = txt.indexOf('x = 1') + 'x = 1'.length;
        ed.view.dispatch({ changes: { from: at, to: at, insert: '\n```' } });
      });
      await page.waitForFunction(() => (
        [...document.querySelectorAll('#toc .toc-heading')].some((el) => el.textContent.includes('FenceBoundaryHeading'))
        && [...document.querySelectorAll('.cm-line.cm-doc-h1')].some((el) => el.textContent.includes('FenceBoundaryHeading'))
        && !window.__plannersMdApp.editor.isDirty()
      ));
      assert.ok(readFileSync(docPath, 'utf8').includes('```py\nx = 1\n```\n\n# FenceBoundaryHeading'));

      // Re-open fence by removing closing ``` -> reverts to codeblock
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const txt = ed.getContent();
        const at = txt.indexOf('x = 1') + 'x = 1'.length;
        ed.view.dispatch({ changes: { from: at, to: at + 4, insert: '' } });
      });
      await page.waitForFunction(() => (
        ![...document.querySelectorAll('#toc .toc-heading')].some((el) => el.textContent.includes('FenceBoundaryHeading'))
        && [...document.querySelectorAll('.cm-line.cm-doc-codeblock')].some((el) => el.textContent.includes('# FenceBoundaryHeading'))
      ));
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('SSE live update, adoptDisk TOCTOU safety, and TOC drag flush-failure protection', async () => {
    const initial = '# First\n\nBody one.\n\n# Second\n\nBody two.\n';
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-owner', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.toc-heading');

      // 1. SSE file_changed when clean adopts disk change automatically
      writeFileSync(docPath, `${initial}\nExternal SSE line.\n`, 'utf8');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('External SSE line.'));

      // 2. Real async TOCTOU race: start adoptDisk while clean, then user types while /api/doc is in-flight!
      let releaseDocFetch;
      const docFetchGate = new Promise((r) => { releaseDocFetch = r; });
      let interceptOnce = true;
      await page.route('**/api/doc*', async (route) => {
        if (interceptOnce) {
          interceptOnce = false;
          await docFetchGate;
        }
        await route.continue();
      });

      writeFileSync(docPath, `${initial}\nExternal SSE line.\nDisk change during flight.\n`, 'utf8');
      const adoptPromise = page.evaluate(() => window.__plannersMdApp.adoptDisk());
      // Give browser a tick to enter fetch('/api/doc')
      await new Promise((r) => setTimeout(r, 40));
      // User types while /api/doc is still in flight
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const pos = ed.getContent().indexOf('Body one.');
        ed.view.dispatch({ changes: { from: pos, to: pos, insert: 'MID_FLIGHT_EDIT ' } });
      });
      releaseDocFetch();
      const adoptedDuringFlight = await adoptPromise;
      assert.equal(adoptedDuringFlight, false);
      const afterMidFlight = await page.evaluate(() => window.__plannersMdApp.editor.getContent());
      assert.ok(afterMidFlight.includes('MID_FLIGHT_EDIT Body one.'));

      // Wait for autosave/sync to settle cleanly
      await page.waitForFunction(() => !window.__plannersMdApp.editor.isDirty());

      // 2b. SSE external edit while editor has unsaved draft: adoptDisk skips & /api/sync 3-way merges both
      const beforeExternalMerge = await page.evaluate(() => window.__plannersMdApp.editor.getContent());
      let releaseMergeSync;
      const mergeSyncGate = new Promise((r) => { releaseMergeSync = r; });
      await page.route('**/api/sync', async (route) => {
        await mergeSyncGate;
        await route.continue();
      });
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const pos = ed.getContent().indexOf('Body two.');
        ed.view.dispatch({ changes: { from: pos, to: pos, insert: 'DRAFT_TWO ' } });
      });
      writeFileSync(docPath, beforeExternalMerge.replace('Body one.', 'EXTERNAL_ONE Body one.'), 'utf8');
      await new Promise((r) => setTimeout(r, 80));
      const duringDirtySse = await page.evaluate(() => window.__plannersMdApp.editor.getContent());
      assert.ok(duringDirtySse.includes('DRAFT_TWO Body two.'));
      assert.equal(duringDirtySse.includes('EXTERNAL_ONE'), false);
      releaseMergeSync();
      await page.unroute('**/api/sync');
      await page.waitForFunction(() => {
        const txt = window.__plannersMdApp.editor.getContent();
        return txt.includes('EXTERNAL_ONE Body one.') && txt.includes('DRAFT_TWO Body two.') && !window.__plannersMdApp.editor.isDirty();
      });
      const diskMerged = readFileSync(docPath, 'utf8');
      assert.ok(diskMerged.includes('EXTERNAL_ONE Body one.') && diskMerged.includes('DRAFT_TWO Body two.'));

      // 3. TOC drag with failed flush aborts reorder cleanly without wiping unsaved edits
      await page.route('**/api/sync', (route) => route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'Simulated sync failure' }),
      }));
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const pos = ed.getContent().indexOf('Body two.');
        ed.view.dispatch({ changes: { from: pos, to: pos, insert: 'KEEP_ME ' } });
      });
      const beforeReorder = await page.evaluate(() => window.__plannersMdApp.editor.getContent());
      await page.evaluate(() => {
        const headings = document.querySelectorAll('.toc-heading');
        const dt = new DataTransfer();
        headings[0].dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
        document.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, clientY: 600 }));
        document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, clientY: 600 }));
      });
      await page.waitForSelector('.toast-banner.is-error.is-visible');
      const afterFailedDrop = await page.evaluate(() => window.__plannersMdApp.editor.getContent());
      assert.equal(afterFailedDrop, beforeReorder);

      // 4. Unblock /api/sync -> TOC drag succeeds and moves # First after # Second!
      await page.unroute('**/api/sync');
      await page.evaluate(() => {
        const headings = document.querySelectorAll('.toc-heading');
        const dt = new DataTransfer();
        headings[0].dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
        document.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, clientY: 600 }));
        document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, clientY: 600 }));
      });
      await page.waitForFunction(() => {
        const txt = window.__plannersMdApp.editor.getContent();
        return txt.indexOf('# Second') < txt.indexOf('# First');
      });

      // 5. Session lease takeover via SSE puts old browser tab into read-only superseded state
      const beforeTakeoverDisk = readFileSync(docPath, 'utf8');
      await acquireLease(docPath, { sessionId: 'sess-takeover-e2e', runtime: 'dsh', requireToken: false });
      await page.waitForSelector('#sessionState.is-superseded');
      await page.waitForSelector('#leaseBanner:not([hidden])');
      const bannerText = await page.textContent('#leaseBanner');
      assert.ok(bannerText.includes('sess-takeover-e2e'));
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        ed.view.dispatch({ changes: { from: 0, to: 0, insert: 'STALE_EDIT ' } });
        return window.__plannersMdApp.flushSaves();
      });
      assert.equal(readFileSync(docPath, 'utf8'), beforeTakeoverDisk);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('300-block typing smoothness, zero getSpanRects/DOM scans, multi-block paste & TOC cursor sync', async () => {
    const blocks = [];
    for (let i = 0; i < 300; i += 1) {
      if (i % 15 === 0) blocks.push(`## Heading ${i}`);
      else blocks.push(`Paragraph block ${i} with **markdown** text and [link](https://example.com/${i}) for smooth editing.`);
    }
    const { dir, docPath } = makeTempDoc(blocks.join('\n\n'));
    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-owner', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.cm-editor');
      await page.click('.cm-content');

      assert.equal(await page.evaluate(() => typeof window.getSpanRects), 'undefined');

      // Instrument document.querySelectorAll during rapid typing, cursor move, and multi-block paste
      await page.evaluate(() => {
        window.__qsaCalls = [];
        const orig = document.querySelectorAll.bind(document);
        document.querySelectorAll = (sel) => {
          window.__qsaCalls.push(sel);
          return orig(sel);
        };
      });

      const t0 = performance.now();
      await page.keyboard.type('Rapid typing smoothness check 1234567890');
      const elapsed = performance.now() - t0;

      // Move cursor to ## Heading 150 -> TOC active highlight updates without full DOM scan
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const pos = ed.getContent().indexOf('Paragraph block 151');
        ed.view.dispatch({ selection: { anchor: pos } });
      });
      await page.waitForFunction(() => document.querySelector('.toc-heading.is-current')?.textContent?.includes('Heading 150'));

      // Multi-block select across 3 blocks and paste 3 new blocks -> zero block doubling
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const txt = ed.getContent();
        const from = txt.indexOf('Paragraph block 1 ');
        const to = txt.indexOf('Paragraph block 3 ') + 'Paragraph block 3 with **markdown** text and [link](https://example.com/3) for smooth editing.'.length;
        ed.view.focus();
        ed.view.dispatch({ selection: { anchor: from, head: to } });
        const dt = new DataTransfer();
        dt.setData('text/plain', 'Pasted block alpha.\n\n### Pasted Subheading\n\nPasted block beta.');
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('.cm-content').dispatchEvent(ev);
      });
      await page.waitForFunction(() => (
        window.__plannersMdApp.editor.getContent().includes('Pasted block beta.')
        && !window.__plannersMdApp.editor.isDirty()
      ));

      const afterContent = await page.evaluate(() => window.__plannersMdApp.editor.getContent());
      assert.ok(afterContent.includes('Rapid typing smoothness check 1234567890'));
      assert.equal(afterContent.split('Pasted block alpha.').length - 1, 1, 'multi-block paste must not double');
      assert.equal(afterContent.split('Pasted block beta.').length - 1, 1, 'multi-block paste must not double');
      assert.equal(afterContent.includes('Paragraph block 2 '), false);

      const qsaCalls = await page.evaluate(() => window.__qsaCalls);
      // Zero scans of .cm-line or .doc-block or [data-anchor] on keystrokes!
      const badScans = qsaCalls.filter((s) => /cm-line|doc-block|data-anchor|block-feedback/.test(s));
      assert.equal(badScans.length, 0, `Unexpected DOM scans on typing: ${JSON.stringify(badScans)}`);
      assert.ok(elapsed < 4000, `300-block typing took too long: ${elapsed}ms`);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('DSH sidebar self-contained surface HTML boots and syncs via ReviewBridge mock', async () => {
    const { dir, docPath } = makeTempDoc('# Surface Doc\n\nInitial content.\n');
    const out = await buildSurface({ docPath });
    const rawHtml = readFileSync(out.entry_path, 'utf8');
    const bridgeStub = `<script>
      window.__REVIEW_BASE__ = 'http://localhost';
      window.__commands = [];
      window.ReviewBridge = {
        connect: async () => ({
          capabilities: ['command'],
          command: async (req) => {
            window.__commands.push(req);
            if (req.route === 'open') {
              return { ok: true, path: 'doc.md', content: '# Surface Doc\\n\\nInitial content.\\n', sha256: 'abc123', lease: { status: 'unbound' }, notes: [], suggestions: [], tasks: [] };
            }
            if (req.route === 'sync') {
              return { ok: true, content: req.body.content, sha256: 'def456', merged: false, conflicts: [], suggestions: [] };
            }
            return { ok: true };
          },
          on: () => {},
          wake: async () => ({ ok: true }),
          asset: async (p) => p,
        }),
      };
    </script>`;
    const injectedHtml = rawHtml.replace('{{REVIEW_BRIDGE}}', bridgeStub);
    const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await page.setContent(injectedHtml, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.click('.cm-content');
      await page.keyboard.type('DSH_TYPED ');
      await page.waitForFunction(() => window.__commands.some((c) => c.route === 'sync'));
      const synced = await page.evaluate(() => window.__commands.find((c) => c.route === 'sync').body.content);
      assert.ok(synced.includes('DSH_TYPED'));
    } finally {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Inline replace/flag opt-in loop, borrow-adjacent-char, Cmd+Z undo, Accept All, and flag verify dispatch', async () => {
    const initial = [
      '# Review Article',
      '',
      'Fix teh typo here, Hello redundant world, keep old phrase intact, and verify 99% growth.',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    await pushSuggestions(docPath, [
      {
        id: 's-typo',
        kind: 'replace',
        source: 'editor',
        anchor: { exact: 'teh' },
        replacement: 'the',
        reason: '拼写错误',
        severity: 'high',
      },
      {
        id: 's-del',
        kind: 'replace',
        source: 'editor',
        anchor: { exact: 'redundant' },
        replacement: '',
        reason: '删去多余修饰',
        severity: 'medium',
      },
      {
        id: 's-keep',
        kind: 'replace',
        source: 'editor',
        anchor: { exact: 'old phrase' },
        replacement: 'new phrase',
        reason: '表达更清晰',
        severity: 'low',
      },
      {
        id: 's-flag',
        kind: 'flag',
        source: 'editor',
        anchor: { exact: '99% growth' },
        reason: '缺少一手财报依据',
        verifyHint: '核查 Q3 官方财报',
      },
    ]);

    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s-typo"]');

      // Opt-in default: disk .md untouched & zero anchors
      assert.equal(readFileSync(docPath, 'utf8'), initial);

      // Pure deletion borrows adjacent char so both red & green are visible & non-empty
      const delPair = await page.evaluate(() => {
        const el = document.querySelector('.cm-pmd-replace[data-suggestion-id="s-del"]');
        return {
          delText: el?.querySelector('.cm-pmd-del')?.textContent ?? '',
          insText: el?.querySelector('.cm-pmd-ins')?.textContent ?? '',
        };
      });
      assert.ok(delPair.delText.includes('redundant') && delPair.delText.length > 'redundant'.length);
      assert.ok(delPair.insText.length >= 1);

      // Hover replace shows plain-text rationale popover with 0 buttons
      await page.hover('.cm-pmd-replace[data-suggestion-id="s-typo"] .cm-pmd-ins');
      const replacePop = await page.evaluate(() => {
        const p = document.querySelector('#suggestionPopover');
        return { hidden: p?.hidden, text: p?.innerText ?? '', buttons: p?.querySelectorAll('button').length ?? 0 };
      });
      assert.equal(replacePop.hidden, false);
      assert.ok(replacePop.text.includes('拼写错误') && replacePop.text.includes('重要'));
      assert.equal(replacePop.buttons, 0);

      // Hover flag shows reason + verifyHint
      await page.hover('.cm-pmd-flag[data-suggestion-id="s-flag"]');
      const flagPop = await page.evaluate(() => {
        const p = document.querySelector('#suggestionPopover');
        return { hidden: p?.hidden, text: p?.innerText ?? '' };
      });
      assert.equal(flagPop.hidden, false);
      assert.ok(flagPop.text.includes('缺少一手财报依据') && flagPop.text.includes('核查 Q3 官方财报'));

      // Click green on s-typo -> local CM6 transaction + autosave + backend accepted
      await page.click('.cm-pmd-replace[data-suggestion-id="s-typo"] .cm-pmd-ins');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('Fix the typo'));
      await page.waitForFunction(() => !window.__plannersMdApp.editor.isDirty());
      assert.ok(readFileSync(docPath, 'utf8').includes('Fix the typo'));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-typo').status, 'accepted');

      // Cmd+Z undo restores original text AND pending suggestion!
      await page.click('.cm-content');
      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('Fix teh typo'));
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s-typo"]');

      // Re-accept s-typo, reject s-keep
      await page.click('.cm-pmd-replace[data-suggestion-id="s-typo"] .cm-pmd-ins');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('Fix the typo'));
      await page.click('.cm-pmd-replace[data-suggestion-id="s-keep"] .cm-pmd-del');
      await page.waitForFunction(() => !document.querySelector('.cm-pmd-replace[data-suggestion-id="s-keep"]'));
      assert.ok((await page.evaluate(() => window.__plannersMdApp.editor.getContent())).includes('keep old phrase intact'));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-keep').status, 'rejected');

      // Topbar #topbarExtSlot Accept All applies s-del cleanly (collapsing extra space -> "Hello world")
      await page.waitForSelector('#topbarExtSlot #acceptAllBtn');
      await page.click('#topbarExtSlot #acceptAllBtn');
      await page.waitForFunction(() => window.__plannersMdApp.editor.getContent().includes('Hello world,'));
      await page.waitForFunction(() => !window.__plannersMdApp.editor.isDirty());
      assert.ok(readFileSync(docPath, 'utf8').includes('Hello world,'));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-del').status, 'accepted');

      // Check flag inline badge -> syncs with drawer checkbox -> click "查证选中存疑" -> dispatches flag_verify task
      await page.click('.cm-pmd-flag-badge[data-suggestion-id="s-flag"]');
      await page.waitForSelector('#topbarExtSlot #verifyFlagsBtn');
      await page.waitForFunction(() => document.querySelector('#flagChecklist input[type="checkbox"]')?.checked === true);
      await page.click('#flagChecklist input[type="checkbox"]');
      await page.waitForFunction(() => !document.querySelector('#topbarExtSlot #verifyFlagsBtn'));
      await page.click('#flagChecklist input[type="checkbox"]');
      await page.waitForSelector('#topbarExtSlot #verifyFlagsBtn');
      await page.click('#topbarExtSlot #verifyFlagsBtn');
      await page.waitForFunction(async () => {
        const res = await fetch('/api/tasks').then((r) => r.json());
        return res.tasks.some((t) => t.kind === 'flag_verify');
      });
      const tasks = (await listTasks(docPath)).tasks;
      assert.equal(tasks.filter((t) => t.kind === 'flag_verify').length, 1);
      assert.equal(readFileSync(docPath, 'utf8').includes('<!-- b:'), false);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Cmd+K immediate inline ask + SSE suggestion arrival & multi-note batch drawer with history', async () => {
    const initial = [
      '# Main Doc',
      '',
      'First paragraph stays steady.',
      '',
      'Second paragraph for rewrite.',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));

      // Select "Second paragraph for rewrite." and press Mod+k
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const txt = ed.getContent();
        const from = txt.indexOf('Second paragraph for rewrite.');
        const to = from + 'Second paragraph for rewrite.'.length;
        ed.view.focus();
        ed.view.dispatch({ selection: { anchor: from, head: to } });
      });
      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#cmdkSlot:not([hidden]) input');
      await page.fill('#cmdkSlot input', '改得更有说服力');
      await page.keyboard.press('Enter');

      // Cmd+K closes, does NOT add draft note, sets status pill busy, writes cmdk task
      await page.waitForFunction(() => document.querySelector('#cmdkSlot')?.hidden === true);
      await page.waitForSelector('#sessionState.is-busy');
      const tasksAfterCmdk = (await listTasks(docPath)).tasks;
      assert.equal(tasksAfterCmdk.length, 1);
      assert.equal(tasksAfterCmdk[0].kind, 'cmdk');
      assert.equal(tasksAfterCmdk[0].priority, 'high');
      assert.equal(tasksAfterCmdk[0].anchor.exact, 'Second paragraph for rewrite.');
      assert.equal((await page.evaluate(() => window.__plannersMdApp.getNotes().length)), 0);

      // Simulate agent completing cmdk task and pushing replace suggestion -> SSE delivers it live
      await pushSuggestions(docPath, [{
        id: 's-cmdk-1',
        kind: 'replace',
        source: 'cmdk',
        task_id: tasksAfterCmdk[0].id,
        anchor: tasksAfterCmdk[0].anchor,
        replacement: 'Second paragraph rewritten with impact.',
        reason: '按即时指令提升说服力',
      }]);
      await completeTask(docPath, { task_id: tasksAfterCmdk[0].id, summary: 'done' });
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s-cmdk-1"]');
      await page.waitForFunction(() => !document.querySelector('#sessionState')?.classList.contains('is-busy'));

      // Right-hand comment drawer: multi-note drafts + whole-doc + batch submit + task/history snapshots
      await page.click('#notesCollapse');
      await page.evaluate(() => {
        const ed = window.__plannersMdApp.editor;
        const txt = ed.getContent();
        const from = txt.indexOf('First paragraph');
        ed.view.dispatch({ selection: { anchor: from, head: from + 'First paragraph'.length } });
      });
      await page.click('.inline-toolbar [data-note-selection]');
      await page.waitForSelector('#notesList .note-draft-text');
      await page.fill('#notesList .note-draft-text', '第一段补个例子');
      // Click "整篇批注" while draft still focused -> must auto-save previous draft, not lose it!
      await page.click('#notesOverallDoc');
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 1);
      await page.fill('#notesList .note-draft-text', '整体语气再克制一些');
      await page.click('#notesSubmit');
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('#notesList .note-row:not(.note-draft)')];
        return rows.length === 2 && rows.every((r) => r.textContent.includes('已派发'));
      });
      const allTasks = (await listTasks(docPath)).tasks;
      const notesTask = allTasks.find((t) => t.kind === 'notes');
      assert.ok(notesTask && notesTask.items.length === 2);

      // Task snapshots section visible in drawer & reopen note works
      await page.waitForSelector('#tasksHistorySection:not([hidden]) .task-history-row');
      await page.click('.note-reopen');
      await page.waitForFunction(() => [...document.querySelectorAll('#notesList .note-row')].some((r) => r.textContent.includes('草稿')));

      // Document version history snapshots modal opens and lists archived versions after sync/accept
      await page.click('#historyOpen');
      await page.waitForSelector('#historyPanel:not([hidden])');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Unbound browser tab transitions to superseded on SSE lease_updated, and failed flushSaves blocks accept/accept-all', async () => {
    const initial = [
      '# Guard & Unbound E2E',
      '',
      'First teh typo and second old phrase here.',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    await pushSuggestions(docPath, [
      {
        id: 's-guard-1',
        kind: 'replace',
        source: 'editor',
        anchor: { exact: 'teh' },
        replacement: 'the',
        reason: 'typo',
      },
      {
        id: 's-guard-2',
        kind: 'replace',
        source: 'editor',
        anchor: { exact: 'old phrase' },
        replacement: 'new phrase',
        reason: 'clarity',
      },
    ]);

    // Unbound server (no --session / no bindToken)
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersMdApp?.editor));
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s-guard-1"]');

      // 1. Simulate /api/sync 500 failure -> single accept must show error and keep suggestion pending!
      let decideCalled = false;
      await page.route('**/api/sync', (route) => route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'Simulated sync failure' }),
      }));
      await page.route('**/api/suggest/decide', async (route) => {
        decideCalled = true;
        await route.continue();
      });
      await page.route('**/api/suggest/accept-all', async (route) => {
        decideCalled = true;
        await route.continue();
      });

      await page.click('.cm-pmd-replace[data-suggestion-id="s-guard-1"] .cm-pmd-ins');
      await page.waitForSelector('.toast-banner.is-error.is-visible');
      await page.waitForSelector('#saveState.failed');
      assert.equal(decideCalled, false, 'decideSuggestion must NOT be called when flushSaves fails');
      const localAfterSingle = await page.evaluate(() => window.__plannersMdApp.getSuggestions());
      assert.equal(localAfterSingle.find((s) => s.id === 's-guard-1').status, 'pending');
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-guard-1').status, 'pending');

      // 2. Accept All while /api/sync still failing -> must show error and NOT mark s-guard-2 accepted!
      await page.click('#topbarExtSlot #acceptAllBtn');
      await page.waitForSelector('.toast-banner.is-error.is-visible');
      assert.equal(decideCalled, false, 'acceptAllSuggestions must NOT be called when flushSaves fails');
      const localAfterAll = await page.evaluate(() => window.__plannersMdApp.getSuggestions());
      assert.equal(localAfterAll.find((s) => s.id === 's-guard-2').status, 'pending');
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-guard-2').status, 'pending');

      await page.unroute('**/api/sync');
      await page.unroute('**/api/suggest/decide');
      await page.unroute('**/api/suggest/accept-all');

      // 3. Unbound tab receives SSE lease_updated when another session acquires a lease -> read-only #leaseBanner
      await acquireLease(docPath, { sessionId: 'sess-takeover-unbound', runtime: 'local', requireToken: true });
      await page.waitForSelector('#sessionState.is-superseded');
      await page.waitForSelector('#leaseBanner:not([hidden])');
      const bannerText = await page.textContent('#leaseBanner');
      assert.ok(bannerText.includes('sess-takeover-unbound'), `Expected takeover session in banner, got: ${bannerText}`);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
