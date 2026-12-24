import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSurface } from '../scripts/planners-note.mjs';
import { acquireLease, leasePathFor, presencePathFor } from '../scripts/lib/lease.mjs';
import { baselinePathFor } from '../scripts/lib/doc-sync.mjs';
import { listSuggestions, pushSuggestions, suggestionsPathFor } from '../scripts/lib/suggestions-store.mjs';
import { addNote, completeTask, listNotes, listTasks, takeNextTask } from '../scripts/lib/collab-queue.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import { waitForTask } from '../scripts/lib/wait.mjs';

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  if (process.env.PLAYWRIGHT_MODULE_PATH) {
    return req(process.env.PLAYWRIGHT_MODULE_PATH);
  }
  try {
    return req('playwright');
  } catch {
    try {
      const cleanEnv = { ...process.env };
      delete cleanEnv.npm_config_prefix;
      delete cleanEnv.NPM_CONFIG_PREFIX;
      const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', env: cleanEnv }).trim();
      return req(join(globalRoot, 'playwright'));
    } catch {
      return null;
    }
  }
}

const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const VALID_PNG = Buffer.from(VALID_PNG_BASE64, 'base64');

function makeTempDoc(content) {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-e2e-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

test('Planners-note Browser E2E (single Chromium instance)', async (t) => {
  const pw = loadPlaywright();
  if (!pw?.chromium) {
    t.skip('Playwright is not installed locally or globally');
    return;
  }
  const { chromium } = pw;
  const browser = await chromium.launch({ headless: true });

  t.after(async () => {
    await browser.close();
  });

  await t.test('Icon-First zero-decoration-bar UI gate, Bear Float Paper, dark theme, doc menu prefs & export', async () => {
    const initial = [
      '# 标题一',
      '',
      '第一段中文测试内容 Hello world。',
      '',
      '> [!note] 提示卡片',
      '> 这里是卡片正文',
      '',
      '## 标题二',
      '',
      '第二段正文。',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.ProseMirror');

      const markGeometry = await page.evaluate(async () => {
        const icon = document.querySelector('link[rel="icon"]');
        const svg = new DOMParser().parseFromString(await (await fetch(icon.href)).text(), 'image/svg+xml');
        return [document.querySelector('header .brand-mark'), svg.documentElement].map(mark =>
          [mark.getAttribute('viewBox'), mark.querySelector('rect[rx]')?.getAttribute('rx')]);
      });
      assert.deepEqual(markGeometry, [['0 0 24 24', '1.25'], ['0 0 24 24', '1.25']]);

      // Deterministic Icon-First & Zero-Decoration-Bar UI Audit
      const uiAudit = await page.evaluate(() => {
        const paper = document.querySelector('#blocks');
        const tocPanel = document.querySelector('#tocPanel');
        const topbar = document.querySelector('.topbar');
        const topLeftFirst = document.querySelector('.top-left')?.firstElementChild;
        const topRightChildren = [...document.querySelectorAll('.top-actions > *')];
        const tocCurrent = document.querySelector('.toc-heading.is-current') ?? document.querySelector('.toc-heading');
        const tocBefore = tocCurrent ? getComputedStyle(tocCurrent, '::before').content : 'none';
        const callout = document.querySelector('.pm-callout');
        const calloutStyle = callout ? getComputedStyle(callout) : null;
        const reviewMicroBar = document.querySelector('#reviewMicroBar');
        const iconBtns = [...document.querySelectorAll('.topbar-toggle, #sourceModeToggle')];
        return {
          paperWidth: Math.round(paper.getBoundingClientRect().width),
          topbarHeight: Math.round(topbar.getBoundingClientRect().height),
          logoFlushLeft: Boolean(topLeftFirst?.classList?.contains('brand')),
          bodyBg: getComputedStyle(document.body).backgroundColor,
          railBg: getComputedStyle(tocPanel).backgroundColor,
          symmetricalHeaders: Boolean(
            document.querySelector('.toc-head .rail-label') && document.querySelector('.notes-head .rail-label'),
          ),
          topRightCount: topRightChildren.length,
          topRightMirroredToggles: Boolean(
            document.querySelector('.top-actions #tocCollapse') && document.querySelector('.top-actions #notesCollapse'),
          ),
          hasAcceptAllInTopbar: Boolean(document.querySelector('.topbar #acceptAllBtn')),
          hasVerifyInTopbar: Boolean(document.querySelector('.topbar #verifyFlagsBtn')),
          hasGutterNotes: document.querySelectorAll('.cm-gutters, .block-feedback').length,
          hasCmdkSlot: Boolean(document.querySelector('#cmdkSlot')),
          hasTasksHistory: Boolean(document.querySelector('#tasksHistorySection')),
          reviewMicroBarHidden: Boolean(reviewMicroBar?.hidden),
          hasRetiredReviewDock: Boolean(document.querySelector('#reviewDock, .review-dock')),
          tocBeforeNone: tocBefore === 'none' || tocBefore === '' || tocBefore === 'normal',
          calloutUniformBorder: calloutStyle ? calloutStyle.borderLeftWidth === calloutStyle.borderTopWidth : true,
          allHaveTooltips: iconBtns.every((b) => Boolean(b.getAttribute('title')) && Boolean(b.getAttribute('aria-label'))),
          wordCount: document.querySelector('#wordCount')?.textContent,
        };
      });

      assert.equal(uiAudit.paperWidth, 760);
      assert.equal(uiAudit.topbarHeight, 48);
      assert.equal(uiAudit.logoFlushLeft, true);
      assert.equal(uiAudit.bodyBg, 'rgb(255, 255, 255)');
      assert.equal(uiAudit.railBg, 'rgb(250, 250, 251)');
      assert.equal(uiAudit.symmetricalHeaders, true);
      assert.equal(uiAudit.topRightCount, 4);
      assert.equal(uiAudit.topRightMirroredToggles, true);
      assert.equal(uiAudit.hasAcceptAllInTopbar, false);
      assert.equal(uiAudit.hasVerifyInTopbar, false);
      assert.equal(uiAudit.hasGutterNotes, 0);
      assert.equal(uiAudit.hasCmdkSlot, false);
      assert.equal(uiAudit.hasTasksHistory, false);
      assert.equal(uiAudit.reviewMicroBarHidden, true);
      assert.equal(uiAudit.hasRetiredReviewDock, false);
      assert.equal(uiAudit.tocBeforeNone, true);
      assert.equal(uiAudit.calloutUniformBorder, true);
      assert.equal(uiAudit.allHaveTooltips, true);
      assert.ok(uiAudit.wordCount.includes('字'));

      // Dark theme via data-ds-dark-theme
      await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''));
      const darkColors = await page.evaluate(() => ({
        bodyBg: getComputedStyle(document.body).backgroundColor,
        railBg: getComputedStyle(document.querySelector('#tocPanel')).backgroundColor,
      }));
      assert.equal(darkColors.bodyBg, 'rgb(21, 21, 23)');
      assert.equal(darkColors.railBg, 'rgb(24, 24, 27)');

      // Doc menu: font size stepper + wide paper + serif font + focus mode
      await page.click('#docMenuToggle');
      await page.click('#fontLarger');
      assert.equal(await page.textContent('#fontSizeValue'), '17px');
      await page.click('#prefWidthToggle');
      await page.waitForFunction(() => Math.round(document.querySelector('#blocks').getBoundingClientRect().width) === 920);
      await page.click('#prefFontToggle');
      assert.equal(await page.evaluate(() => document.body.classList.contains('is-serif-font')), true);
      await page.click('#prefFocusToggle');
      assert.equal(await page.evaluate(() => document.body.classList.contains('is-focus-mode')), true);
      await page.click('#prefWidthToggle');
      await page.click('#prefFocusToggle');
      await page.click('#docMenuToggle');

      // Word count updates when typing
      const prevWc = await page.textContent('#wordCount');
      await page.click('.ProseMirror p');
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

  await t.test('WYSIWYG writing core: single-Enter, Backspace unwrap, smart toggles, inline link popover, fuzzy slash, source mode & dirty-block fidelity', async () => {
    const initial = [
      '# Writing Core',
      '',
      'Editable paragraph here.',
      '',
      '* Keep asterisk bullet',
      '* Keep second bullet',
      '',
      '~~~bash',
      'echo "keep tilde fence"',
      '~~~',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-write-core', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // Edit ONLY "Editable paragraph here." -> verify dirty-block byte fidelity preserves * bullets and ~~~bash!
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor;
        ed.pmEditor.commands.focus();
      });
      await page.click('.ProseMirror p:has-text("Editable paragraph here.")');
      await page.keyboard.type(' Added.');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      const diskAfterEdit = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterEdit.includes('Editable paragraph here. Added.') || diskAfterEdit.includes('Added.'));
      assert.ok(diskAfterEdit.includes('* Keep asterisk bullet\n* Keep second bullet'));
      assert.ok(diskAfterEdit.includes('~~~bash\necho "keep tilde fence"\n~~~'));

      // Smart Cmd+B toggle (on -> off without ****)
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        ed.chain().focus().insertContent('\n\nToggleTarget').run();
        const docText = ed.state.doc.textBetween(0, ed.state.doc.content.size, '\n', ' ');
        void docText;
      });
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        let from = 0;
        ed.state.doc.descendants((node, pos) => {
          if (node.isText && node.text.includes('ToggleTarget')) {
            from = pos + node.text.indexOf('ToggleTarget');
          }
        });
        ed.chain().focus().setTextSelection({ from, to: from + 'ToggleTarget'.length }).run();
      });
      await page.keyboard.press('ControlOrMeta+b');
      assert.ok(await page.evaluate(() => window.__plannersNoteApp.editor.getContent().includes('**ToggleTarget**')));
      await page.keyboard.press('ControlOrMeta+b');
      const afterUnbold = await page.evaluate(() => window.__plannersNoteApp.editor.getContent());
      assert.ok(!afterUnbold.includes('**ToggleTarget**') && afterUnbold.includes('ToggleTarget'));

      // Inline link popover (Mod+Shift+K) + edit both URL and display text
      await page.keyboard.press('ControlOrMeta+Shift+k');
      await page.waitForSelector('.pm-link-popover:not([hidden]) .pm-link-url-input');
      await page.fill('.pm-link-text-input', 'UpdatedLink');
      await page.fill('.pm-link-url-input', 'https://demyth.info');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('[UpdatedLink](https://demyth.info)'));

      // > [!note] inputRule inside blockquote converts cleanly to .pm-callout & empty heading Enter unwraps to paragraph
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const end = ed.state.doc.content.size;
        ed.chain().insertContentAt(end, { type: 'paragraph' }).setTextSelection(end + 1).run();
        ed.view.focus();
      });
      await page.keyboard.type('> [!note] ');
      await page.waitForSelector('.pm-callout');
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const end = ed.state.doc.content.size;
        ed.chain().insertContentAt(end, { type: 'heading', attrs: { level: 2 } }).setTextSelection(end + 1).run();
        ed.view.focus();
      });
      await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => window.__plannersNoteApp.editor.pmEditor.state.doc.lastChild?.type.name), 'paragraph');

      // Fuzzy slash menu (/biaoge -> inserts visual table!)
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const end = ed.state.doc.content.size;
        ed.chain().insertContentAt(end, { type: 'paragraph' }).setTextSelection(end + 1).run();
        ed.view.focus();
      });
      await page.keyboard.type('/biaoge');
      await page.waitForSelector('.cm-doc-slash-menu:not([hidden]) .cm-doc-slash-item[data-cmd="table"]');
      await page.keyboard.press('Enter');
      await page.waitForSelector('.ProseMirror table');

      // Source mode (Cmd+/) toggles raw textarea and back cleanly
      await page.keyboard.press('ControlOrMeta+/');
      await page.waitForSelector('.pm-source-textarea:not([hidden])');
      const rawInSource = await page.inputValue('.pm-source-textarea');
      assert.ok(rawInSource.includes('# Writing Core'));
      await page.keyboard.press('ControlOrMeta+/');
      await page.waitForSelector('.ProseMirror');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Permanent visual tables, zero-source-line images, and rich HTML/TSV clipboard', async () => {
    const { dir, docPath } = makeTempDoc('# Tables & Images\n\n| Col1 | Col2 |\n| --- | --- |\n| **Bold** | `code` |\n\nAfter.\n');
    mkdirSync(join(dir, 'media'), { recursive: true });
    const existingImg = join(dir, 'media', 'keep.png');
    writeFileSync(existingImg, VALID_PNG);

    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-table-img', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.ProseMirror table');

      // Clicking inside table NEVER exposes pipe syntax | --- |, and reveals hover icon bar!
      await page.click('.ProseMirror tbody td:first-child');
      await page.waitForSelector('.pm-table-toolbar:not([hidden])');
      const tableText = await page.textContent('.ProseMirror table');
      assert.equal(tableText.includes('| --- |'), false);

      // Tab moves to Col2 cell & typing updates cell directly in visual table
      await page.keyboard.press('Tab');
      await page.keyboard.type('updated-cell');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('updated-cell'));

      // Tab at last cell auto-adds a new row!
      await page.keyboard.press('Tab');
      await page.keyboard.type('row2-c1');
      await page.waitForFunction(() => document.querySelectorAll('.ProseMirror table tr').length === 3);

      // Add column via icon button
      await page.click('.pm-table-toolbar [data-table-op="addColumnAfter"]');
      await page.waitForFunction(() => document.querySelectorAll('.ProseMirror table th').length === 3);

      // Paste clipboard PNG -> clean image figure with ZERO ![](...) syntax text in DOM!
      await page.evaluate(() => window.__plannersNoteApp.editor.pmEditor.commands.focus('end'));
      await page.evaluate((b64) => {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], 'screenshot.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('.ProseMirror').dispatchEvent(ev);
      }, VALID_PNG_BASE64);

      await page.waitForFunction(() => /!\[\]\(assets\/\d{8}-\d{6}-[0-9a-f]{4}\.png\)/.test(
        window.__plannersNoteApp.editor.getContent(),
      ));
      await page.waitForSelector('.pm-image-figure img.pm-image-el');
      const domTextAfterImg = await page.textContent('.ProseMirror');
      assert.equal(/!\[\]\(assets\//.test(domTextAfterImg), false, 'Image syntax line must NEVER appear in WYSIWYG view');
      assert.equal(readdirSync(join(dir, 'assets')).length, 1);

      // Drop existing in-dir image via file:// URI -> reuses media/keep.png
      await page.evaluate((filePath) => {
        const pm = document.querySelector('.ProseMirror');
        const rect = pm.getBoundingClientRect();
        const dt = new DataTransfer();
        dt.setData('text/uri-list', `file://${filePath}`);
        const ev = new DragEvent('drop', {
          dataTransfer: dt,
          bubbles: true,
          cancelable: true,
          clientX: rect.left + 40,
          clientY: rect.top + Math.max(20, rect.height - 20),
        });
        pm.dispatchEvent(ev);
      }, existingImg);
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('![](media/keep.png)'));
      assert.equal(readdirSync(join(dir, 'assets')).length, 1);

      // Rich HTML paste (WeChat/Feishu styled span -> clean strong) & TSV paste -> table
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const end = ed.state.doc.content.size;
        ed.chain().insertContentAt(end, { type: 'paragraph' }).setTextSelection(end + 1).run();
        ed.view.focus();
        const dt = new DataTransfer();
        dt.setData('text/html', '<p><span style="font-weight:700">RichBold</span></p>');
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('.ProseMirror').dispatchEvent(ev);
      });
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('**RichBold**'));

      // TSV paste -> Markdown table
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const end = ed.state.doc.content.size;
        ed.chain().insertContentAt(end, { type: 'paragraph' }).setTextSelection(end + 1).focus().run();
        const dt = new DataTransfer();
        dt.setData('text/plain', 'ColA\tColB\n1\t2');
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('.ProseMirror').dispatchEvent(ev);
      });
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('| ColA | ColB |'));
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Modern blocks (code highlight/copy, Mermaid SVG, Frontmatter preservation, heading fold persistence, quote collapse) & floating Cmd+F/H', async () => {
    const md = [
      '---',
      '# keep yaml comment',
      'title: Modern Blocks',
      'tag: spec',
      'tags:',
      '  - alpha',
      '---',
      '',
      '# Section Alpha',
      '',
      '```js',
      'const answer = 42;',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[Input] --> B[Output]',
      '```',
      '',
      '> Quote one',
      '',
      '> Quote two',
      '',
      'FindTarget word here and FindTarget again.',
      '',
      '# Section Beta',
      '',
      'Beta body.',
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
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // Frontmatter collapsed by default -> click expands -> scalar edit preserves comments & list fields!
      await page.waitForSelector('.pm-frontmatter-card');
      assert.equal(await page.evaluate(() => document.querySelector('.pm-frontmatter-body')?.hidden), true);
      await page.click('.pm-frontmatter-toggle');
      assert.equal(await page.evaluate(() => document.querySelector('.pm-frontmatter-body')?.hidden), false);
      const valInputs = page.locator('.pm-fm-val');
      await valInputs.nth(1).fill('spec2');
      await valInputs.nth(1).blur();
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('tag: spec2'));
      const fmAfterEdit = await page.evaluate(() => window.__plannersNoteApp.editor.getContent());
      assert.ok(fmAfterEdit.includes('# keep yaml comment'));
      assert.ok(fmAfterEdit.includes('tags:\n  - alpha'));

      // Code block syntax highlight + copy icon (no ``` fences rendered)
      await page.waitForSelector('.pm-code-pre .hljs-keyword, .pm-code-pre .hljs-number');
      await page.click('.pm-code-copy-btn', { force: true });
      await page.waitForSelector('.pm-code-copy-btn.is-copied');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'const answer = 42;');

      // Mermaid renders real SVG offline
      await page.waitForSelector('.pm-mermaid-stage svg');

      // Collapsible consecutive quotes
      await page.waitForSelector('.pm-quote-group-bar');
      await page.click('.pm-quote-group-bar');
      await page.waitForSelector('.pm-quote-group-bar.is-expanded');

      // Heading fold button folds Section Alpha children AND persists across reload!
      await page.click('.pm-heading-fold-btn', { force: true });
      await page.waitForSelector('.pm-folded-hidden', { state: 'attached' });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.pm-folded-hidden', { state: 'attached' });
      await page.click('.pm-heading-fold-btn.is-folded', { force: true });
      await page.waitForFunction(() => (
        document.querySelectorAll('.pm-heading-fold-btn.is-folded').length === 0
        && !document.querySelector('.pm-code-wrap')?.classList.contains('pm-folded-hidden')
      ));

      // Cmd+F / Cmd+H floating search bar
      await page.click('.ProseMirror');
      await page.keyboard.press('ControlOrMeta+h');
      await page.waitForSelector('#searchBar:not([hidden])');
      await page.fill('#searchFindInput', 'FindTarget');
      await page.fill('#searchReplaceInput', 'ReplacedWord');
      await page.click('#searchReplaceAllBtn');
      await page.waitForFunction(() => {
        const txt = window.__plannersNoteApp.editor.getContent();
        return !txt.includes('FindTarget') && txt.includes('ReplacedWord');
      });
      await page.click('#searchCloseBtn');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Unified Cmd+K comment queue, bidirectional highlight, keyboard Review Micro-bar, Cmd+Z undo & flag verify', async () => {
    const initial = [
      '# Review Article',
      '',
      'Fix teh typo here, Hello redundant world, keep old phrase intact, and verify 99% growth.',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // 1. Unified Cmd+K opens right drawer comment draft (NO #cmdkSlot!) + selection toolbar has only 1 comment button
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        let from = 0;
        ed.state.doc.descendants((node, pos) => {
          if (node.isText && node.text.includes('keep old phrase')) {
            from = pos + node.text.indexOf('keep old phrase');
          }
        });
        ed.chain().focus().setTextSelection({ from, to: from + 'keep old phrase'.length }).run();
      });
      await page.waitForSelector('.inline-toolbar:not([hidden])');
      assert.equal(await page.evaluate(() => document.querySelectorAll('.inline-toolbar .sel-annot-btn').length), 1);

      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#notesList .note-draft .note-discard-btn');
      await page.click('#notesList .note-draft .note-discard-btn');
      await page.waitForFunction(() => !document.querySelector('#notesList .note-draft'));

      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#notesList .note-draft-text');
      await page.fill('#notesList .note-draft-text', '这一句润色一下');
      await page.click('#notesOverallDoc');
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 1);
      await page.fill('#notesList .note-draft-text', '通篇再精简一点');
      await page.click('#notesSubmit');
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('#notesList .note-row:not(.note-draft)')];
        return rows.length === 2 && rows.every((r) => r.textContent.includes('已派发'));
      });
      const notesTask = (await listTasks(docPath)).tasks.find((t) => t.kind === 'notes');
      assert.ok(notesTask && notesTask.items.length === 2);

      // Bidirectional note <-> prose click
      await page.waitForSelector('.pm-note-target');
      await page.click('.pm-note-target');
      await page.waitForSelector('.note-row.is-highlighted');

      // 2. Push inline replace & flag suggestions -> Review Micro-bar appears live via SSE!
      await pushSuggestions(docPath, [
        { id: 's-typo', kind: 'replace', source: 'editor', exact: 'teh', replacement: 'the', reason: '拼写错误', severity: 'high' },
        { id: 's-del', kind: 'replace', source: 'editor', exact: 'redundant', replacement: '', reason: '删去多余修饰', severity: 'medium' },
        { id: 's-keep', kind: 'replace', source: 'editor', exact: 'old phrase', replacement: 'new phrase', reason: '表达更清晰', severity: 'low' },
        { id: 's-flag', kind: 'flag', source: 'editor', exact: '99% growth', reason: '缺少一手财报依据', detail: '核查 Q3 官方财报' },
      ]);
      await completeTask(docPath, { task_id: notesTask.id, summary: 'done' });
      await page.waitForSelector('#reviewMicroBar:not([hidden])');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s-typo"]');
      await page.waitForFunction(() => (
        document.querySelectorAll('#notesList .note-row:not(.note-draft):not(.is-handled)').length === 0
        && document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (2)')
        && document.querySelector('#notesHandledToggle')?.getAttribute('aria-expanded') === 'false'
      ));

      // Hover replace shows plain-text rationale popover with 0 buttons
      await page.hover('.cm-pmd-replace[data-suggestion-id="s-typo"] .cm-pmd-ins');
      const popCheck = await page.evaluate(() => {
        const p = document.querySelector('#suggestionPopover');
        return { hidden: p?.hidden, text: p?.innerText ?? '', buttons: p?.querySelectorAll('button').length ?? 0 };
      });
      assert.equal(popCheck.hidden, false);
      assert.ok(popCheck.text.includes('拼写错误'));
      assert.equal(popCheck.buttons, 0);

      // Keyboard review flow: Alt+Enter accepts focused s-typo, Cmd+Z undoes BOTH text and suggestion!
      await page.click('.ProseMirror');
      await page.keyboard.press('Alt+Enter');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('Fix the typo'));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-typo').status, 'accepted');

      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('Fix teh typo'));
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s-typo"]');
      await page.waitForFunction(() => window.__plannersNoteApp.getSuggestions().find((s) => s.id === 's-typo')?.status === 'pending');

      // Keyboard navigation (Alt+ArrowDown -> s-keep) & reject (Alt+Backspace)
      await page.keyboard.press('Alt+ArrowDown');
      await page.keyboard.press('Alt+ArrowDown');
      await page.keyboard.press('Alt+Backspace');
      await page.waitForFunction(() => !document.querySelector('.cm-pmd-replace[data-suggestion-id="s-keep"]'));

      // Re-accept s-typo via green button
      await page.click('.cm-pmd-replace[data-suggestion-id="s-typo"] .cm-pmd-ins');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('Fix the typo'));

      // Review Micro-bar Accept All applies s-del cleanly (collapsing extra space -> "Hello world,")
      await page.click('#reviewMicroBar #acceptAllBtn');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('Hello world,'));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      // Flag drawer body click flashes flag accurately in PM -> Check flag -> verify button -> dispatches flag_verify task
      await page.click('.flag-check-body');
      await page.waitForSelector('.pm-note-flash');
      await page.click('.cm-pmd-flag-badge[data-suggestion-id="s-flag"]');
      await page.waitForSelector('#reviewMicroBar #verifyFlagsBtn');
      await page.click('#reviewMicroBar #verifyFlagsBtn');
      await page.waitForFunction(async () => {
        const res = await fetch('/api/tasks').then((r) => r.json());
        return res.tasks.some((t) => t.kind === 'flag_verify');
      });
      assert.equal(readFileSync(docPath, 'utf8').includes('<!-- b:'), false);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('SSE live update, TOCTOU adoptDisk, 3-way merge, TOC drag reorder, lease takeover & 300-block smoothness', async () => {
    const blocks = [];
    for (let i = 0; i < 300; i += 1) {
      if (i % 25 === 0) blocks.push(`## Heading ${i}`);
      else blocks.push(`Paragraph block ${i} with **markdown** text and [link](https://example.com/${i}).`);
    }
    const initial = blocks.join('\n\n') + '\n';
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-owner', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.toc-heading');

      // 1. 300-block typing smoothness (zero legacy DOM scans)
      await page.evaluate(() => {
        window.__qsaCalls = [];
        const orig = document.querySelectorAll.bind(document);
        document.querySelectorAll = (sel) => {
          window.__qsaCalls.push(sel);
          return orig(sel);
        };
      });
      await page.click('.ProseMirror p');
      const t0 = performance.now();
      await page.keyboard.type('Rapid typing smoothness 12345');
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 4000, `300-block typing took too long: ${elapsed}ms`);
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      // 2. SSE file_changed when clean adopts disk change
      const curDisk = readFileSync(docPath, 'utf8');
      writeFileSync(docPath, `${curDisk}\nExternal SSE line.\n`, 'utf8');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('External SSE line.'));

      // 3. TOCTOU race: start adoptDisk while clean, type mid-flight -> must NOT clobber!
      let releaseDocFetch;
      const docFetchGate = new Promise((r) => { releaseDocFetch = r; });
      let gateOpen = true;
      await page.route('**/api/doc*', async (route) => {
        if (gateOpen) {
          await docFetchGate;
        }
        await route.continue();
      });
      writeFileSync(docPath, `${readFileSync(docPath, 'utf8')}\nDisk midflight.\n`, 'utf8');
      const adoptPromise = page.evaluate(() => window.__plannersNoteApp.adoptDisk());
      await new Promise((r) => setTimeout(r, 40));
      await page.evaluate(() => {
        window.__plannersNoteApp.editor.pmEditor.chain().focus().insertContent('MID_FLIGHT_EDIT ').run();
      });
      gateOpen = false;
      releaseDocFetch();
      assert.equal(await adoptPromise, false);
      assert.ok((await page.evaluate(() => window.__plannersNoteApp.editor.getContent())).includes('MID_FLIGHT_EDIT'));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      // 4. TOC drag moves Heading 0 after Heading 25
      await page.evaluate(() => {
        const headings = document.querySelectorAll('.toc-heading');
        const dt = new DataTransfer();
        headings[0].dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
        document.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, clientY: 600 }));
        document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, clientY: 600 }));
      });
      await page.waitForFunction(() => {
        const txt = window.__plannersNoteApp.editor.getContent();
        return txt.indexOf('## Heading 25') < txt.indexOf('## Heading 0');
      });

      // 5. Session lease takeover via SSE enforces read-only
      const beforeTakeoverDisk = readFileSync(docPath, 'utf8');
      await acquireLease(docPath, { sessionId: 'sess-takeover-e2e', runtime: 'dsh', requireToken: false });
      await page.waitForSelector('#sessionState.is-superseded');
      await page.waitForSelector('#leaseBanner:not([hidden])');
      await page.evaluate(() => window.__plannersNoteApp.flushSaves());
      assert.equal(readFileSync(docPath, 'utf8'), beforeTakeoverDisk);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('DSH sidebar self-contained surface HTML boots offline and syncs via ReviewBridge mock', async () => {
    const { dir, docPath } = makeTempDoc('# Surface Doc\n\nInitial content.\n');
    const out = await buildSurface({ docPath });
    const rawHtml = readFileSync(out.entry_path, 'utf8');
    const bridgeStub = `<script>
      window.__REVIEW_BASE__ = 'http://localhost';
      window.__commands = [];
      window.__bridgeListeners = {};
      window.__mockNotes = [
        { id: 'n_dsh_1', scope: 'fragment', text: 'DSH 批注测试', anchor: { exact: '- **DSH重点**' }, status: 'submitted', task_id: 't_dsh_1' }
      ];
      window.ReviewBridge = {
        connect: async () => ({
          capabilities: ['command'],
          command: async (req) => {
            window.__commands.push(req);
            if (req.route === 'open') {
              return { ok: true, path: 'doc.md', content: '# Surface Doc\\n\\nInitial content.\\n', sha256: 'abc123', lease: { status: 'unbound' }, notes: window.__mockNotes, suggestions: [], tasks: [] };
            }
            if (req.route === 'sync') {
              return { ok: true, content: req.body.content, sha256: 'def456', merged: false, conflicts: [], suggestions: [] };
            }
            if (req.route === 'notes') {
              return { ok: true, notes: window.__mockNotes };
            }
            return { ok: true };
          },
          on: (ev, fn) => { (window.__bridgeListeners[ev] ||= []).push(fn); },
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
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.click('.ProseMirror p');
      await page.keyboard.type('DSH_TYPED ');
      await page.waitForFunction(() => window.__commands.some((c) => c.route === 'sync'));
      const synced = await page.evaluate(() => window.__commands.find((c) => c.route === 'sync').body.content);
      assert.ok(synced.includes('DSH_TYPED'));

      // Emitting 'changed' from DSH ReviewBridge refreshes notes & moves handled notes into 已处理 (1)
      await page.evaluate(() => {
        window.__mockNotes = window.__mockNotes.map((n) => ({ ...n, status: 'handled' }));
        for (const fn of window.__bridgeListeners.changed || []) fn({});
      });
      await page.waitForFunction(
        () => window.__commands.some((c) => c.route === 'notes')
          && document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (1)'),
        undefined,
        { timeout: 4000 },
      );
      assert.equal(await page.evaluate(() => document.querySelector('#notesHandledList .note-quote')?.textContent), '“DSH重点”');
    } finally {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Tactile micro-interactions: fast tooltip + title restore, shortcuts (?/Esc/TOC toggle), and 5s optimistic note undo toast', async () => {
    const { dir, docPath } = makeTempDoc('# 标题一\n\n第一段测试。\n\n## 标题二\n\n第二段。\n');
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // 1. Fast warm-sweep tooltip appears on hover with shortcut badge and restores title on mouse leave
      await page.hover('#tocCollapse');
      await page.waitForSelector('#wbTooltip.is-visible');
      const tipText = await page.textContent('#wbTooltip');
      assert.ok(tipText.includes('目录'));
      assert.ok(tipText.includes('⌘\\'));
      await page.mouse.move(0, 0);
      await page.waitForFunction(() => document.querySelector('#wbTooltip')?.hidden === true);
      assert.ok(await page.getAttribute('#tocCollapse', 'title'));

      // 2. Global shortcut Meta+\ toggles TOC & ? opens shortcut sheet & Esc closes it
      const beforeCollapsed = await page.evaluate(() => document.body.classList.contains('is-toc-collapsed'));
      await page.keyboard.press('ControlOrMeta+Backslash');
      await page.waitForFunction((prev) => document.body.classList.contains('is-toc-collapsed') !== prev, beforeCollapsed);
      await page.keyboard.press('ControlOrMeta+Backslash');
      await page.waitForFunction((prev) => document.body.classList.contains('is-toc-collapsed') === prev, beforeCollapsed);

      await page.evaluate(() => document.activeElement?.blur?.());
      await page.keyboard.press('?');
      await page.waitForSelector('#shortcutSheet:not([hidden])');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.querySelector('#shortcutSheet')?.hidden === true);

      // 3. Optimistic note delete + 5s undo toast restores deleted note immediately
      await page.click('#notesCollapse');
      await page.click('#notesOverallDoc');
      await page.waitForSelector('#notesList .note-draft-text');
      await page.fill('#notesList .note-draft-text', '待撤销的批注');
      await page.evaluate(() => document.querySelector('#notesList .note-draft-text')?.blur());
      await page.waitForSelector('#notesList .note-row:not(.note-draft) .note-delete-btn');
      await page.hover('#notesList .note-row:not(.note-draft)');
      await page.click('#notesList .note-row:not(.note-draft) .note-delete-btn');
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 0);
      await page.waitForSelector('#toastBanner.is-visible .toast-action');
      assert.ok((await page.textContent('#toastBanner')).includes('已删除批注'));
      await page.click('#toastBanner .toast-action');
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 1);
      assert.ok((await page.textContent('#notesList')).includes('待撤销的批注'));
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Note lifecycle: clean plain-text quotes, SSE handled disclosure group, Dot Scarcity, jump/reopen/delete/clear undo', async () => {
    const initial = [
      '# 批注闭环测试',
      '',
      '- **首月留存率** 达到 `42%`（见 [官网报告](https://demyth.info)）',
      '1. *斜体口径* 与 ~~旧数字~~ 和 __重点词__',
      '- [ ] 待办检查项',
      '',
      '> ### 引用子标题',
      '',
      '保留普通正文用于跳转定位验证。',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const rawQuotes = [
      '- **首月留存率** 达到 `42%`（见 [官网报告](https://demyth.info)）',
      '1. *斜体口径* 与 ~~旧数字~~ 和 __重点词__',
      '- [ ] 待办检查项',
      '> ### 引用子标题',
    ];
    await addNote(docPath, { text: '核对留存率口径', anchor: { exact: rawQuotes[0] } });
    await addNote(docPath, { text: '统一术语表达', anchor: { exact: rawQuotes[1] } });
    await addNote(docPath, { text: '确认待办状态', anchor: { exact: rawQuotes[2] } });
    await addNote(docPath, { text: '简化引用标题', anchor: { exact: rawQuotes[3] } });
    await addNote(docPath, { text: '定位普通正文', anchor: { exact: '保留普通正文用于跳转定位验证。' } });

    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('#notesList .note-quote');

      // 1. Clean quotes displayed in sidebar while raw anchor.exact stays untouched
      const renderedQuotes = await page.evaluate(() => (
        [...document.querySelectorAll('#notesList .note-quote')].map((el) => el.textContent)
      ));
      assert.deepEqual(renderedQuotes, [
        '“首月留存率 达到 42%（见 官网报告）”',
        '“斜体口径 与 旧数字 和 重点词”',
        '“待办检查项”',
        '“引用子标题”',
        '“保留普通正文用于跳转定位验证。”',
      ]);
      const clientExact = await page.evaluate(() => window.__plannersNoteApp.getNotes().map((n) => n.anchor.exact));
      assert.deepEqual(clientExact, [...rawQuotes, '保留普通正文用于跳转定位验证。']);
      const diskExact = (await listNotes(docPath)).notes.map((n) => n.anchor.exact);
      assert.deepEqual(diskExact, [...rawQuotes, '保留普通正文用于跳转定位验证。']);

      // 2. Submit notes -> active list shows 已派发 + prose highlight present + notesDot active
      await page.click('#notesSubmit');
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('#notesList .note-row:not(.note-draft):not(.is-handled)')];
        return rows.length === 5 && rows.every((r) => r.textContent.includes('已派发'));
      });
      await page.waitForSelector('.pm-note-target');
      assert.equal(await page.evaluate(() => document.querySelector('#notesDot')?.hidden), false);

      // 3. completeTask -> SSE moves notes live into collapsed 已处理 (5) group, clears prose highlights & turns off notesDot
      const firstTask = (await listTasks(docPath)).tasks.find((t) => t.kind === 'notes');
      assert.ok(firstTask);
      await completeTask(docPath, { task_id: firstTask.id, summary: 'all handled' });

      await page.waitForSelector('#notesHandledGroup', { state: 'attached' });
      await page.waitForFunction(() => (
        document.querySelectorAll('#notesList .note-row:not(.note-draft):not(.is-handled)').length === 0
        && document.querySelectorAll('.pm-note-target').length === 0
        && document.querySelector('#notesDot')?.hidden === true
        && document.body.classList.contains('is-notes-collapsed') === true
      ));
      const handledSummary = await page.evaluate(() => ({
        expanded: document.querySelector('#notesHandledToggle')?.getAttribute('aria-expanded'),
        label: document.querySelector('#notesHandledToggle')?.textContent?.trim(),
        listHidden: document.querySelector('#notesHandledList')?.hidden,
      }));
      assert.equal(handledSummary.expanded, 'false');
      assert.ok(handledSummary.label.includes('已处理 (5)'));
      assert.equal(handledSummary.listHidden, true);

      // 4. Fresh reload with ONLY handled notes keeps right sidebar collapsed & notesDot hidden (Dot Scarcity)
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('#notesHandledGroup', { state: 'attached' });
      const afterReload = await page.evaluate(() => ({
        notesCollapsed: document.body.classList.contains('is-notes-collapsed'),
        dotHidden: document.querySelector('#notesDot')?.hidden,
        expanded: document.querySelector('#notesHandledToggle')?.getAttribute('aria-expanded'),
      }));
      assert.equal(afterReload.notesCollapsed, true);
      assert.equal(afterReload.dotHidden, true);
      assert.equal(afterReload.expanded, 'false');

      // 5. Open sidebar -> expand 已处理 (5) -> clean quotes shown + click jumps & flashes prose
      await page.click('#notesCollapse');
      await page.click('#notesHandledToggle');
      await page.waitForFunction(() => (
        document.querySelector('#notesHandledToggle')?.getAttribute('aria-expanded') === 'true'
        && document.querySelector('#notesHandledList')?.hidden === false
        && document.querySelectorAll('#notesHandledList .note-row.is-handled').length === 5
      ));
      const handledQuotes = await page.evaluate(() => (
        [...document.querySelectorAll('#notesHandledList .note-quote')].map((el) => el.textContent)
      ));
      assert.equal(handledQuotes[0], '“首月留存率 达到 42%（见 官网报告）”');
      await page.click('#notesHandledList .note-row.is-handled:has-text("定位普通正文") .note-jump');
      await page.waitForSelector('.pm-note-flash');

      // 6. Hover handled row -> reopen ("撤回编辑") pulls back to active draft list & preserves expanded group state
      const jumpRow = page.locator('#notesHandledList .note-row.is-handled:has-text("定位普通正文")');
      assert.equal(await jumpRow.locator('.note-reopen-btn').count(), 1);
      assert.equal(await jumpRow.locator('.note-delete-btn').count(), 1);
      await jumpRow.hover();
      await jumpRow.locator('.note-reopen-btn').click();
      await page.waitForFunction(() => (
        document.querySelectorAll('#notesList .note-row:not(.note-draft):not(.is-handled)').length === 1
        && document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (4)')
        && document.querySelector('#notesHandledToggle')?.getAttribute('aria-expanded') === 'true'
        && document.querySelector('#notesSubmit')?.textContent?.includes('提交模型 (1)')
      ));
      const reopenedDisk = (await listNotes(docPath)).notes.find((n) => n.text === '定位普通正文');
      assert.equal(reopenedDisk.status, 'draft');
      assert.equal(reopenedDisk.task_id, null);

      // Re-submit the reopened draft -> generates a brand-new notes task
      await page.click('#notesSubmit');
      await page.waitForFunction(() => (
        document.querySelector('#notesList .note-row:not(.note-draft):not(.is-handled)')?.textContent?.includes('已派发')
      ));
      const secondTask = (await listTasks(docPath)).tasks.find((t) => t.kind === 'notes' && t.id !== firstTask.id);
      assert.ok(secondTask && secondTask.items.length === 1);

      // 7. Hover handled row -> single delete with 5s undo toast + undo restores handled row
      const firstHandledRow = page.locator('#notesHandledList .note-row.is-handled').first();
      await firstHandledRow.hover();
      await firstHandledRow.locator('.note-delete-btn').click();
      await page.waitForFunction(() => (
        document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (3)')
        && document.querySelectorAll('#notesHandledList .note-row.is-handled').length === 3
      ));
      await page.waitForSelector('#toastBanner.is-visible .toast-action');
      assert.ok((await page.textContent('#toastBanner')).includes('已删除批注'));
      await page.click('#toastBanner .toast-action');
      await page.waitForFunction(() => (
        document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (4)')
        && document.querySelectorAll('#notesHandledList .note-row.is-handled').length === 4
      ));

      // 8. Group header hover -> clear-all ("清空已处理") with 5s undo toast -> undo restores -> second clear + flush persists via existing delete route
      assert.equal(await page.locator('#notesClearHandledBtn').count(), 1);
      assert.equal(await page.getAttribute('#notesClearHandledBtn', 'title'), '清空已处理');
      await page.hover('#notesHandledGroup .notes-handled-head');
      await page.click('#notesClearHandledBtn');
      await page.waitForFunction(() => !document.querySelector('#notesHandledGroup'));
      await page.waitForSelector('#toastBanner.is-visible .toast-action');
      assert.ok((await page.textContent('#toastBanner')).includes('已清空 4 条已处理批注'));
      // Active submitted note MUST remain untouched
      assert.equal(await page.locator('#notesList .note-row:not(.note-draft):not(.is-handled)').count(), 1);

      // Undo clear-all -> all 4 handled notes restored in expanded group
      await page.click('#toastBanner .toast-action');
      await page.waitForFunction(() => (
        document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (4)')
        && document.querySelectorAll('#notesHandledList .note-row.is-handled').length === 4
      ));

      // Clear-all again and flush -> persists deletion on disk without new backend route
      await page.hover('#notesHandledGroup .notes-handled-head');
      await page.click('#notesClearHandledBtn');
      await page.waitForFunction(() => !document.querySelector('#notesHandledGroup'));
      await page.evaluate(() => window.__plannersNoteApp.flushPendingNoteDeletes());
      const remainingNotes = (await listNotes(docPath)).notes;
      assert.equal(remainingNotes.filter((n) => n.status === 'handled').length, 0);
      assert.equal(remainingNotes.filter((n) => n.status === 'submitted').length, 1);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Bidirectional anchor bridge: multi-bullet/nested flag & note highlights, exact formatted sub-selection capture & Cmd+K leaf-item capture', async () => {
    const md = [
      '# 面试案例分享',
      '',
      '### 左侧主视觉 · 数据拐点图',
      '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容',
      '- **补充锚点**：骨传导市占 `59%`，运动人群仅 `35.86%`',
      '- **策略定调**：确立**运动赛道打认知、耳机赛道促决策**主线。',
      '',
      '### 三阶搜索漏斗与预算模型',
      '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`',
      '- **三阶搜索投放配比**（按旅程分配）：',
      '  - **品类搜索 `60%`**：卡位「洗碗机有必要吗」等大入口',
      '  - **品牌搜索 `30%`**：承接「方太与西门子对比」',
      '  - **型号搜索 `10%`**：深测 V6 / Y1 型号',
      '',
      '| 指标 | 数值 |',
      '| --- | --- |',
      '| **BoldCell** | `codeCell` |',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(md);

    // Pre-seed a multi-item nested-list note & a multi-item formatted bullet flag
    const multiNestedExact = [
      '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`',
      '- **三阶搜索投放配比**（按旅程分配）：',
      '  - **品类搜索 `60%`**：卡位「洗碗机有必要吗」等大入口',
      '  - **品牌搜索 `30%`**：承接「方太与西门子对比」',
    ].join('\n');
    const seededNote = await addNote(docPath, {
      text: '多级嵌套列表批注测试',
      scope: 'fragment',
      anchor: { exact: multiNestedExact },
    });

    const multiBulletFlagExact = [
      '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容',
      '- **补充锚点**：骨传导市占 `59%`，运动人群仅 `35.86%`',
    ].join('\n');
    await pushSuggestions(docPath, [
      {
        id: 'flag-multi-bullet',
        kind: 'flag',
        source: 'agent',
        exact: multiBulletFlagExact,
        reason: '两组口径分母需核实',
        detail: '回查 2024 规划原稿',
      },
    ]);

    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // 1. Multi-item nested-list note highlight renders across ALL matched items (including nested sub-items)
      await page.waitForSelector(`.pm-note-target[data-note-id="${seededNote.note.id}"]`);
      const noteHighlightInfo = await page.evaluate((nid) => {
        const spans = [...document.querySelectorAll(`.pm-note-target[data-note-id="${nid}"]`)];
        const paragraphs = new Set(spans.map((el) => el.closest('p')).filter(Boolean));
        const perPara = [...paragraphs].map((p) => (
          [...p.querySelectorAll(`.pm-note-target[data-note-id="${nid}"]`)].map((s) => s.textContent).join('')
        ));
        return { spanCount: spans.length, paraCount: paragraphs.size, perPara };
      }, seededNote.note.id);
      assert.equal(noteHighlightInfo.paraCount, 4, `Expected 4 highlighted list item paragraphs, got ${noteHighlightInfo.paraCount}: ${JSON.stringify(noteHighlightInfo.perPara)}`);
      assert.ok(noteHighlightInfo.perPara[0].includes('业务病灶'));
      assert.ok(noteHighlightInfo.perPara[1].includes('三阶搜索投放配比'));
      assert.ok(noteHighlightInfo.perPara[2].includes('品类搜索 60%'));
      assert.ok(noteHighlightInfo.perPara[3].includes('品牌搜索 30%'));

      // Bidirectional click: prose note highlight -> focuses right-rail note; right-rail note -> flashes prose
      await page.click(`.pm-note-target[data-note-id="${seededNote.note.id}"]`);
      await page.waitForSelector(`.note-row[data-note-id="${seededNote.note.id}"].is-highlighted`);
      await page.click(`.note-row[data-note-id="${seededNote.note.id}"] .note-jump`);
      await page.waitForSelector('.pm-note-flash');

      // 2. Multi-item formatted bullet flag renders pale-yellow highlight across items + ? -> ✓ badge toggle
      await page.waitForSelector('.cm-pmd-flag[data-suggestion-id="flag-multi-bullet"]');
      await page.waitForSelector('.cm-pmd-flag-badge[data-suggestion-id="flag-multi-bullet"]');
      const flagAudit = await page.evaluate(() => {
        const spans = [...document.querySelectorAll('.cm-pmd-flag[data-suggestion-id="flag-multi-bullet"]')];
        const paragraphs = new Set(spans.map((el) => el.closest('p')).filter(Boolean));
        const perPara = [...paragraphs].map((p) => (
          [...p.querySelectorAll('.cm-pmd-flag[data-suggestion-id="flag-multi-bullet"]')].map((s) => s.textContent).join('')
        ));
        const badge = document.querySelector('.cm-pmd-flag-badge[data-suggestion-id="flag-multi-bullet"]');
        return {
          paraCount: paragraphs.size,
          perPara,
          badgeText: badge?.textContent,
        };
      });
      assert.equal(flagAudit.paraCount, 2, `Expected 2 highlighted bullet paragraphs for flag, got ${flagAudit.paraCount}`);
      assert.ok(flagAudit.perPara[0].includes('64.27%'));
      assert.ok(flagAudit.perPara[1].includes('35.86%'));
      assert.equal(flagAudit.badgeText, '?');

      await page.click('.cm-pmd-flag-badge[data-suggestion-id="flag-multi-bullet"]');
      await page.waitForFunction(
        () => document.querySelector('.cm-pmd-flag-badge[data-suggestion-id="flag-multi-bullet"]')?.textContent === '✓',
      );

      // 3. Exact sub-selection capture: selecting `64.27%` inside formatted bullet captures `` `64.27%` ``
      const selectPlainRange = async (needle) => {
        await page.evaluate((target) => {
          const ed = window.__plannersNoteApp.editor.pmEditor;
          const docMap = window.DocMdEditor.buildDocPosMap(ed.state.doc);
          const idx = docMap.text.indexOf(target);
          if (idx === -1) throw new Error(`Needle not found in PM doc: ${target}`);
          const { pmFrom, pmTo } = docMap.toPmRange(idx, idx + target.length);
          ed.chain().setTextSelection({ from: pmFrom, to: pmTo }).run();
          ed.view.focus();
        }, needle);
      };

      await selectPlainRange('64.27%');
      await page.waitForSelector('.inline-toolbar:not([hidden]) .sel-annot-btn');
      await page.click('.inline-toolbar .sel-annot-btn');
      await page.waitForSelector('#notesList .note-draft-text');
      await page.fill('#notesList .note-draft-text', '精准选数字测试');
      await page.evaluate(() => document.querySelector('#notesList .note-draft-text')?.blur());
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 2);

      // 4. Exact sub-selection capture: selecting `焦点对照数字：64.27%` via Cmd+K captures `**焦点对照数字**：`64.27%``
      await selectPlainRange('焦点对照数字：64.27%');
      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#notesList .note-draft-text');
      await page.fill('#notesList .note-draft-text', '精准选粗体加代码测试');
      await page.evaluate(() => document.querySelector('#notesList .note-draft-text')?.blur());
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 3);

      // 5. Empty-selection Cmd+K inside nested sub-item captures ONLY that leaf item (NEVER whole bulletList!)
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const docMap = window.DocMdEditor.buildDocPosMap(ed.state.doc);
        const idx = docMap.text.indexOf('洗碗机有必要吗');
        const { pmFrom } = docMap.toPmRange(idx, idx + 1);
        ed.chain().setTextSelection(pmFrom).run();
        ed.view.focus();
      });
      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#notesList .note-draft-text');
      await page.fill('#notesList .note-draft-text', '嵌套子项无选区批注');
      await page.evaluate(() => document.querySelector('#notesList .note-draft-text')?.blur());
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 4);

      // 6. Empty-selection Cmd+K inside table cell captures ONLY that single cell (NEVER whole table!)
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const docMap = window.DocMdEditor.buildDocPosMap(ed.state.doc);
        const idx = docMap.text.indexOf('codeCell');
        const { pmFrom } = docMap.toPmRange(idx, idx + 1);
        ed.chain().setTextSelection(pmFrom).run();
        ed.view.focus();
      });
      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#notesList .note-draft-text');
      await page.fill('#notesList .note-draft-text', '表格单元格无选区批注');
      await page.evaluate(() => document.querySelector('#notesList .note-draft-text')?.blur());
      await page.waitForFunction(() => document.querySelectorAll('#notesList .note-row:not(.note-draft)').length === 5);

      const savedNotes = (await listNotes(docPath)).notes;
      const byText = (t) => savedNotes.find((n) => n.text === t);
      assert.equal(byText('精准选数字测试')?.anchor?.exact, '`64.27%`');
      assert.equal(byText('精准选粗体加代码测试')?.anchor?.exact, '**焦点对照数字**：`64.27%`');
      assert.equal(byText('嵌套子项无选区批注')?.anchor?.exact, '**品类搜索 `60%`**：卡位「洗碗机有必要吗」等大入口');
      assert.equal(byText('表格单元格无选区批注')?.anchor?.exact, '`codeCell`');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('WYSIWYG replace diff: inline rich & stacked multi-bullet/nested SSE live rendering, zero strikethrough/buttons/left-bar, drag-copy guard, structured accept, 1-step undo/redo & mixed Accept All', async () => {
    const initial = [
      '# 面试案例分享｜韶音 × 方太',
      '',
      '### 左侧主视觉 · 数据拐点图',
      '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容',
      '- **补充锚点**：骨传导市占 `59%`，耳机渗透率 `70.84%` 触顶',
      '- **图表结论**：确立**运动赛道打认知**主线。',
      '',
      '### 单行富文本测试',
      '- **单条改写**：原词 `10%` 待升级',
      '',
      '单句格式测试：市占率 `59%` 持续领跑。',
      '',
      '---',
      '',
      '### 三阶搜索漏斗与预算模型',
      '',
      '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`',
      '- **三阶漏斗拆预算**（聚光后台数据反推）：',
      '  - **品类搜索**（占 `58%` ➔ 投 `60%` 预算）：洗碗机有必要吗',
      '  - **品牌搜索**（占 `32%` ➔ 投 `30%` 预算）：方太与西门子对比',
      '  - **型号搜索**（占 `10%` ➔ 投 `10%` 预算）：V6 / Y1 型号深测',
      '- **图表结论**：保留这一条未被替换的尾部列表项。',
      '',
      '* Untouched asterisk bullet 1',
      '* Untouched asterisk bullet 2',
      '',
      '| Keep   | Spacing    |',
      '| :----- | ---------: |',
      '| alpha  | `untouched`|',
      '',
      '~~~bash',
      'echo "untouched tilde fence"',
      '~~~',
      '',
    ].join('\n');

    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // 1. Push multi-bullet, nested partial-list, inline bold/code, format-only & unmapped suggestions live via SSE!
      await pushSuggestions(docPath, [
        {
          id: 's_shokz_denom_fix',
          kind: 'replace',
          source: 'agent',
          exact: [
            '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容',
            '- **补充锚点**：骨传导市占 `59%`，耳机渗透率 `70.84%` 触顶',
            '- **图表结论**：确立**运动赛道打认知**主线。',
          ].join('\n'),
          replacement: [
            '- **用户平时看什么**：近 60 天 `64.27%` 持续关注运动内容，仅 `1.57%` 关注耳机内容',
            '- **增量空间在哪里**：运动活跃大盘重合度仅 `35.86%`（骨传导市占 `59%`）',
            '- **策略定调**：耳机池小且饱和，确立**运动赛道打认知、耳机赛道促决策**主线。',
          ].join('\n'),
          reason: '显式标明分母后三秒即懂，消除口径冲突。',
          severity: 'medium',
        },
        {
          id: 's_inline_bold_code',
          kind: 'replace',
          source: 'agent',
          exact: '- **单条改写**：原词 `10%` 待升级',
          replacement: '- **单条改写**：**新词** `20%` 待升级',
          reason: '替换为更精准的加粗指标表达',
          severity: 'low',
        },
        {
          id: 's_format_only',
          kind: 'replace',
          source: 'agent',
          exact: '`59%`',
          prefix: '单句格式测试：市占率 ',
          suffix: ' 持续领跑。',
          replacement: '**59%**',
          reason: '改用加粗强调核心数字',
          severity: 'low',
        },
        {
          id: 's_fotile_search_ratio_fix',
          kind: 'replace',
          source: 'agent',
          exact: [
            '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`',
            '- **三阶漏斗拆预算**（聚光后台数据反推）：',
            '  - **品类搜索**（占 `58%` ➔ 投 `60%` 预算）：洗碗机有必要吗',
            '  - **品牌搜索**（占 `32%` ➔ 投 `30%` 预算）：方太与西门子对比',
            '  - **型号搜索**（占 `10%` ➔ 投 `10%` 预算）：V6 / Y1 型号深测',
          ].join('\n'),
          replacement: [
            '- **业务病灶**：中国家庭洗碗机渗透率仅 `3%`，市场超七成买嵌入式（`73%–77%`）',
            '- **三阶搜索投放配比**（按消费者决策旅程分配预算）：',
            '  - **品类搜索 `60%`**：卡位「洗碗机有必要吗」等大入口',
            '  - **品牌搜索 `30%`**：承接「方太与西门子对比」',
            '  - **型号搜索 `10%`**：深测 V6 / Y1 型号',
            '- **产品线重心**：预算 `70%` 倾斜至嵌入式主战场。',
          ].join('\n'),
          reason: '直给 60%/30%/10% 投放配比与 70% 嵌入式结论，三秒可读。',
          severity: 'medium',
        },
        {
          id: 's_unmapped_hr',
          kind: 'replace',
          source: 'agent',
          exact: '---',
          prefix: '单句格式测试：市占率 `59%` 持续领跑。\n\n',
          suffix: '\n\n### 三阶搜索漏斗与预算模型',
          replacement: '***',
          reason: 'backend-resolved HR unmapped in PM text probe',
          severity: 'low',
        },
      ]);

      // All 4 mapped suggestions render live via SSE without reload
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_shokz_denom_fix"]');
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_fotile_search_ratio_fix"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_inline_bold_code"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_format_only"]');

      // 2. Verify Editor Facade Resolution Summary API for Ticket #05
      const resSummary = await page.evaluate(() => ({
        ids: window.__plannersNoteApp.editor.getResolvedSuggestionIds(),
        summary: window.__plannersNoteApp.editor.getSuggestionResolutionSummary(),
      }));
      assert.equal(resSummary.summary.total, 4);
      assert.equal(resSummary.ids.length, 4);
      assert.equal(resSummary.ids.includes('s_shokz_denom_fix'), true);
      assert.equal(resSummary.ids.includes('s_fotile_search_ratio_fix'), true);
      assert.equal(resSummary.ids.includes('s_inline_bold_code'), true);
      assert.equal(resSummary.ids.includes('s_format_only'), true);
      assert.equal(resSummary.ids.includes('s_unmapped_hr'), false);
      assert.deepEqual(resSummary.summary.unmappedReplaceIds, ['s_unmapped_hr']);

      // 3. Strict WYSIWYG, zero-strikethrough, zero-button, zero-left-bar & zero-raw-syntax audit
      const audit = await page.evaluate(() => {
        const allDel = [...document.querySelectorAll('.cm-pmd-del, .pm-pmd-stack-del')];
        const allIns = [...document.querySelectorAll('.cm-pmd-ins, .pm-pmd-stack-ins')];
        const allEls = [...allDel, ...allIns];

        const hasLineThrough = allEls.some((el) => {
          if (getComputedStyle(el).textDecorationLine.includes('line-through')) return true;
          return [...el.querySelectorAll('*')].some((ch) => (
            ch.tagName !== 'S' && getComputedStyle(ch).textDecorationLine.includes('line-through')
          ));
        });
        const buttonCount = allEls.reduce((acc, el) => acc + (el.tagName === 'BUTTON' ? 1 : 0) + el.querySelectorAll('button').length, 0);
        const stackedContainers = [...document.querySelectorAll('.pm-pmd-stack-del, .pm-pmd-stack-ins')];
        const uniformBorders = stackedContainers.every((el) => {
          const st = getComputedStyle(el);
          return st.borderLeftWidth === st.borderTopWidth;
        });

        const shokzIns = document.querySelector('.pm-pmd-stack-ins[data-suggestion-id="s_shokz_denom_fix"]');
        const fotileIns = document.querySelector('.pm-pmd-stack-ins[data-suggestion-id="s_fotile_search_ratio_fix"]');
        const inlineRich = document.querySelector('.cm-pmd-replace[data-suggestion-id="s_inline_bold_code"]');
        const fmtOnly = document.querySelector('.cm-pmd-replace[data-suggestion-id="s_format_only"]');

        // Untouched 3rd item of Fotile list must NOT carry red del decoration
        const untouchedFotileItem = [...document.querySelectorAll('.ProseMirror li')].find((li) => (
          li.textContent.includes('保留这一条未被替换的尾部列表项')
        ));

        return {
          hasLineThrough,
          buttonCount,
          uniformBorders,
          shokzListItems: shokzIns?.querySelectorAll('ul > li').length ?? 0,
          shokzHasStrong: Boolean(shokzIns?.querySelector('strong')),
          shokzHasCode: Boolean(shokzIns?.querySelector('code')),
          shokzRawLeak: /\*\*|`|- \*\*/.test(shokzIns?.textContent ?? ''),
          fotileHasNestedUl: Boolean(fotileIns?.querySelector('ul ul')),
          fotileRawLeak: /\*\*|`|- \*\*/.test(fotileIns?.textContent ?? ''),
          untouchedFotileNotRed: Boolean(untouchedFotileItem && !untouchedFotileItem.classList.contains('pm-pmd-stack-del')),
          inlineRichHasStrong: Boolean(inlineRich?.querySelector('.cm-pmd-ins strong')),
          inlineRichHasCode: Boolean(inlineRich?.querySelector('.cm-pmd-ins code')),
          inlineRichRawLeak: /\*\*|`|- /.test(inlineRich?.textContent ?? ''),
          fmtDelCode: fmtOnly?.querySelector('.cm-pmd-del code')?.textContent ?? null,
          fmtInsStrong: fmtOnly?.querySelector('.cm-pmd-ins strong')?.textContent ?? null,
        };
      });

      assert.equal(audit.hasLineThrough, false, 'Red original diff MUST have zero strikethrough');
      assert.equal(audit.buttonCount, 0, 'Suggestions MUST render zero buttons');
      assert.equal(audit.uniformBorders, true, 'Stacked diffs MUST have uniform hairline borders (zero left decorative bar)');
      assert.equal(audit.shokzListItems, 3);
      assert.equal(audit.shokzHasStrong, true);
      assert.equal(audit.shokzHasCode, true);
      assert.equal(audit.shokzRawLeak, false, 'Stacked Shokz preview must never leak raw Markdown syntax');
      assert.equal(audit.fotileHasNestedUl, true, 'Stacked Fotile preview must render real nested <ul>');
      assert.equal(audit.fotileRawLeak, false, 'Stacked Fotile preview must never leak raw Markdown syntax');
      assert.equal(audit.untouchedFotileNotRed, true, 'Untouched 3rd Fotile item must stay outside red diff');
      assert.equal(audit.inlineRichHasStrong, true);
      assert.equal(audit.inlineRichHasCode, true);
      assert.equal(audit.inlineRichRawLeak, false, 'Inline rich diff must unwrap shared - and never leak ** or `');
      assert.equal(audit.fmtDelCode, '59%', 'Format-only diff red side must render real <code>59%</code>');
      assert.equal(audit.fmtInsStrong, '59%', 'Format-only diff green side must render real <strong>59%</strong>');

      // 3b. Dark-theme diff ink parity (body[data-ds-dark-theme] switches calm red/green tokens cleanly)
      const lightAndDarkDiff = await page.evaluate(() => {
        const del = document.querySelector('.pm-pmd-stack-del[data-suggestion-id="s_shokz_denom_fix"]');
        const ins = document.querySelector('.pm-pmd-stack-ins[data-suggestion-id="s_shokz_denom_fix"]');
        const light = { del: getComputedStyle(del).color, ins: getComputedStyle(ins).color };
        document.body.setAttribute('data-ds-dark-theme', '');
        const dark = { del: getComputedStyle(del).color, ins: getComputedStyle(ins).color };
        document.body.removeAttribute('data-ds-dark-theme');
        return { light, dark };
      });
      assert.notEqual(lightAndDarkDiff.light.del, lightAndDarkDiff.dark.del, 'Dark mode must update stacked del ink token');
      assert.notEqual(lightAndDarkDiff.light.ins, lightAndDarkDiff.dark.ins, 'Dark mode must update stacked ins ink token');

      // 4. Hover rationale popover (0 buttons) works on BOTH red and green of stacked diffs
      await page.hover('.pm-pmd-stack-ins[data-suggestion-id="s_shokz_denom_fix"]');
      const popGreen = await page.evaluate(() => ({
        hidden: document.querySelector('#suggestionPopover')?.hidden,
        text: document.querySelector('#suggestionPopover')?.innerText ?? '',
        buttons: document.querySelector('#suggestionPopover')?.querySelectorAll('button').length ?? 0,
      }));
      assert.equal(popGreen.hidden, false);
      assert.ok(popGreen.text.includes('显式标明分母'));
      assert.equal(popGreen.buttons, 0);

      await page.hover('.pm-pmd-stack-del[data-suggestion-id="s_shokz_denom_fix"]');
      const popRed = await page.evaluate(() => ({
        hidden: document.querySelector('#suggestionPopover')?.hidden,
        text: document.querySelector('#suggestionPopover')?.innerText ?? '',
        buttons: document.querySelector('#suggestionPopover')?.querySelectorAll('button').length ?? 0,
      }));
      assert.equal(popRed.hidden, false);
      assert.ok(popRed.text.includes('显式标明分母'));
      assert.equal(popRed.buttons, 0);

      // 5. Drag-to-copy guard: mouse drag across stacked green, stacked red & inline green selects text WITHOUT triggering accept/reject!
      const dragSelectOn = async (selector) => {
        const box = await page.locator(selector).first().boundingBox();
        assert.ok(box && box.width > 20, `Element ${selector} must have measurable box`);
        const y = box.y + Math.min(box.height / 2, 18);
        await page.mouse.move(box.x + 8, y);
        await page.mouse.down();
        await page.mouse.move(box.x + Math.min(box.width - 8, 120), y, { steps: 6 });
        await page.mouse.up();
        return page.evaluate(() => window.getSelection()?.toString()?.trim() ?? '');
      };

      const selStackedGreen = await dragSelectOn('.pm-pmd-stack-ins[data-suggestion-id="s_shokz_denom_fix"] li');
      assert.ok(selStackedGreen.length > 0, `Expected non-empty drag selection on stacked green, got "${selStackedGreen}"`);
      assert.ok(await page.locator('.pm-pmd-stack-ins[data-suggestion-id="s_shokz_denom_fix"]').count() === 1, 'Drag on stacked green must NOT accept');

      const selStackedRed = await dragSelectOn('.pm-pmd-stack-del[data-suggestion-id="s_shokz_denom_fix"] li');
      assert.ok(selStackedRed.length > 0, `Expected non-empty drag selection on stacked red, got "${selStackedRed}"`);
      assert.ok(await page.locator('.pm-pmd-stack-del[data-suggestion-id="s_shokz_denom_fix"]').count() === 1, 'Drag on stacked red must NOT reject');

      const selInlineGreen = await dragSelectOn('.cm-pmd-replace[data-suggestion-id="s_inline_bold_code"] .cm-pmd-ins');
      assert.ok(selInlineGreen.length > 0, `Expected non-empty drag selection on inline green, got "${selInlineGreen}"`);
      assert.ok(await page.locator('.cm-pmd-replace[data-suggestion-id="s_inline_bold_code"]').count() === 1, 'Drag on inline green must NOT accept');

      // Clear selection before click tests
      await page.evaluate(() => window.getSelection()?.removeAllRanges());

      // 6. Click green on stacked partial nested list (`s_fotile_search_ratio_fix`) -> structured accept + disk byte fidelity!
      await page.click('.pm-pmd-stack-ins[data-suggestion-id="s_fotile_search_ratio_fix"]');
      await page.waitForFunction(() => !document.querySelector('[data-suggestion-id="s_fotile_search_ratio_fix"]'));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      const diskAfterFotile = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterFotile.includes('  - **品类搜索 `60%`**：卡位「洗碗机有必要吗」等大入口'));
      assert.ok(diskAfterFotile.includes('- **产品线重心**：预算 `70%` 倾斜至嵌入式主战场。'));
      assert.ok(diskAfterFotile.includes('- **图表结论**：保留这一条未被替换的尾部列表项。'), 'Untouched trailing Fotile item must remain intact');
      // Untouched blocks remain 100% byte-for-byte identical!
      assert.ok(diskAfterFotile.includes('* Untouched asterisk bullet 1\n* Untouched asterisk bullet 2'));
      assert.ok(diskAfterFotile.includes('| Keep   | Spacing    |\n| :----- | ---------: |\n| alpha  | `untouched`|'));
      assert.ok(diskAfterFotile.includes('~~~bash\necho "untouched tilde fence"\n~~~'));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_fotile_search_ratio_fix').status, 'accepted');

      // 7. Single-step Cmd+Z undoes BOTH Fotile list structure AND suggestion status, then Cmd+Shift+Z redoes both!
      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_fotile_search_ratio_fix"]');
      await page.waitForFunction(() => (
        window.__plannersNoteApp.editor.getContent().includes('聚光后台数据反推')
        && window.__plannersNoteApp.getSuggestions().find((s) => s.id === 's_fotile_search_ratio_fix')?.status === 'pending'
      ));
      await page.keyboard.press('ControlOrMeta+Shift+z');
      await page.waitForFunction(() => (
        !document.querySelector('[data-suggestion-id="s_fotile_search_ratio_fix"]')
        && window.__plannersNoteApp.editor.getContent().includes('产品线重心')
        && window.__plannersNoteApp.getSuggestions().find((s) => s.id === 's_fotile_search_ratio_fix')?.status === 'accepted'
      ));

      // 8. Click red on stacked Shokz diff -> rejects & keeps original text untouched
      await page.click('.pm-pmd-stack-del[data-suggestion-id="s_shokz_denom_fix"] li');
      await page.waitForFunction(() => !document.querySelector('[data-suggestion-id="s_shokz_denom_fix"]'));
      await page.waitForFunction(() => window.__plannersNoteApp.getSuggestions().find((s) => s.id === 's_shokz_denom_fix')?.status === 'rejected');
      assert.ok((await page.evaluate(() => window.__plannersNoteApp.editor.getContent())).includes('焦点对照数字'));

      // 9. Click green on format-only inline diff (`59%` -> **59%**) -> real <strong>59%</strong> in PM DOM!
      await page.click('.cm-pmd-replace[data-suggestion-id="s_format_only"] .cm-pmd-ins');
      await page.waitForFunction(() => !document.querySelector('[data-suggestion-id="s_format_only"]'));
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('市占率 **59%** 持续领跑。'));
      const hasRawStarsInProse = await page.evaluate(() => document.querySelector('.ProseMirror').textContent.includes('**59%**'));
      assert.equal(hasRawStarsInProse, false);

      // 10. Push one more stacked suggestion alongside remaining inline `s_inline_bold_code`, then Accept All in ONE transaction!
      await pushSuggestions(docPath, [
        {
          id: 's_mixed_stacked',
          kind: 'replace',
          source: 'agent',
          exact: '- **图表结论**：保留这一条未被替换的尾部列表项。',
          replacement: '- **最终结论**：首条混合批量采纳\n- **补充说明**：次条混合批量采纳',
          reason: '混合批量测试',
          severity: 'medium',
        },
      ]);
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_mixed_stacked"]');
      await page.click('#reviewMicroBar #acceptAllBtn');
      await page.waitForFunction(() => (
        !document.querySelector('[data-suggestion-id="s_inline_bold_code"]')
        && !document.querySelector('[data-suggestion-id="s_mixed_stacked"]')
      ));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      const diskAfterAll = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterAll.includes('- **单条改写**：**新词** `20%` 待升级'));
      assert.ok(diskAfterAll.includes('- **最终结论**：首条混合批量采纳\n- **补充说明**：次条混合批量采纳'));
      assert.ok(diskAfterAll.includes('* Untouched asterisk bullet 1\n* Untouched asterisk bullet 2'));
      assert.ok(diskAfterAll.includes('~~~bash\necho "untouched tilde fence"\n~~~'));

      // Single-step Cmd+Z undoes BOTH mixed Accept-All suggestions (inline rich + stacked) simultaneously!
      await page.click('.ProseMirror');
      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_inline_bold_code"]');
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_mixed_stacked"]');
      await page.waitForFunction(() => {
        const md = window.__plannersNoteApp.editor.getContent();
        return md.includes('原词 `10%` 待升级') && md.includes('保留这一条未被替换的尾部列表项');
      });
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Streamlined Review Micro-bar, honest mapped counting & right-drawer unmapped fallback (ignore + apply:true)', async () => {
    const initial = [
      '# 审阅微条与兜底测试',
      '',
      '这里需要优化老旧方案，并精简冗余描述。',
      '',
      '更多说明见 [产品官网](https://old-site.example) 与 [备用邮箱](mailto:backup@docs.test)。',
      '',
      '本地待改段落。',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // Push 2 mapped + 2 genuine natural unmapped (link URLs) suggestions live via SSE
      await pushSuggestions(docPath, [
        {
          id: 's_mapped_1',
          kind: 'replace',
          source: 'agent',
          exact: '老旧方案',
          replacement: '新架构',
          reason: '术语升级',
          severity: 'medium',
        },
        {
          id: 's_mapped_2',
          kind: 'replace',
          source: 'agent',
          exact: '冗余描述',
          replacement: '精炼表达',
          reason: '收紧文案',
          severity: 'low',
        },
        {
          id: 's_unmapped_apply',
          kind: 'replace',
          source: 'agent',
          exact: 'https://old-site.example',
          replacement: 'https://new-site.example',
          reason: '切换至新版官网域名',
          severity: 'medium',
        },
        {
          id: 's_unmapped_reject',
          kind: 'replace',
          source: 'agent',
          exact: 'mailto:backup@docs.test',
          replacement: '',
          reason: '移除过期备用邮箱链接',
          severity: 'low',
        },
      ]);

      // Verify backend resolved ALL 4 suggestions (none stale)
      const backendList = (await listSuggestions(docPath)).suggestions;
      assert.equal(backendList.filter((s) => s.status === 'pending' && s.resolved?.status === 'resolved').length, 4);

      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_mapped_1"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_mapped_2"]');
      await page.waitForSelector('#reviewMicroBar:not([hidden])');

      // 1. Streamlined Review Micro-bar DOM gate & honest mapped count (`1 / 2`, NOT `1 / 4`!)
      const microBarAudit = await page.evaluate(() => {
        const bar = document.querySelector('#reviewMicroBar');
        return {
          hidden: bar?.hidden,
          countText: bar?.querySelector('.review-micro-bar-count')?.textContent?.trim(),
          prevCount: bar?.querySelectorAll('[data-review-action="prev"]').length ?? 0,
          nextCount: bar?.querySelectorAll('[data-review-action="next"]').length ?? 0,
          acceptAllCount: bar?.querySelectorAll('#acceptAllBtn').length ?? 0,
          acceptAllTitle: bar?.querySelector('#acceptAllBtn')?.getAttribute('title') ?? '',
          singleAcceptCount: bar?.querySelectorAll('[data-review-action="accept"]').length ?? 0,
          singleRejectCount: bar?.querySelectorAll('[data-review-action="reject"]').length ?? 0,
        };
      });
      assert.equal(microBarAudit.hidden, false);
      assert.equal(microBarAudit.countText, '1 / 2', `Expected honest mapped count "1 / 2", got "${microBarAudit.countText}"`);
      assert.equal(microBarAudit.prevCount, 1);
      assert.equal(microBarAudit.nextCount, 1);
      assert.equal(microBarAudit.acceptAllCount, 1);
      assert.equal(microBarAudit.acceptAllTitle, '全部采纳 (2)');
      assert.equal(microBarAudit.singleAcceptCount, 0, 'Review Micro-bar MUST NOT render single-item accept button');
      assert.equal(microBarAudit.singleRejectCount, 0, 'Review Micro-bar MUST NOT render single-item reject button');

      // Next / Prev step strictly across the 2 mapped replaces
      await page.click('#reviewMicroBar [data-review-action="next"]');
      await page.waitForFunction(() => document.querySelector('#reviewMicroBar .review-micro-bar-count')?.textContent?.trim() === '2 / 2');
      await page.click('#reviewMicroBar [data-review-action="prev"]');
      await page.waitForFunction(() => document.querySelector('#reviewMicroBar .review-micro-bar-count')?.textContent?.trim() === '1 / 2');

      // Accept All applies ONLY the 2 mapped replaces -> Review Micro-bar hides completely (ZERO zombie `1 / 2` for unmapped!)
      await page.click('#reviewMicroBar #acceptAllBtn');
      await page.waitForFunction(() => (
        document.querySelector('#reviewMicroBar')?.hidden === true
        && window.__plannersNoteApp.editor.getContent().includes('新架构')
        && window.__plannersNoteApp.editor.getContent().includes('精炼表达')
      ));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      // 2. Reload with ONLY the 2 unmapped suggestions pending -> zero zombie Review Micro-bar, right drawer auto-opens with explicit fallback
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('#suggestionsDrawer:not([hidden]) .unmapped-row[data-suggestion-id="s_unmapped_apply"]');
      await page.waitForSelector('#suggestionsDrawer:not([hidden]) .unmapped-row[data-suggestion-id="s_unmapped_reject"]');

      const drawerAudit = await page.evaluate(() => {
        const dock = document.querySelector('#reviewMicroBar');
        const drawer = document.querySelector('#suggestionsDrawer');
        const dot = document.querySelector('#notesDot');
        const headText = drawer?.querySelector('.suggestions-drawer-head')?.textContent?.trim() ?? '';
        const rows = [...(drawer?.querySelectorAll('.unmapped-row') ?? [])];
        const applyRow = drawer?.querySelector('.unmapped-row[data-suggestion-id="s_unmapped_apply"]');
        const rejectRow = drawer?.querySelector('.unmapped-row[data-suggestion-id="s_unmapped_reject"]');
        const uniformBorders = rows.every((el) => {
          const st = getComputedStyle(el);
          return st.borderLeftWidth === st.borderTopWidth;
        });
        const applyBtn = applyRow?.querySelector('[data-unmapped-action="apply"]');
        const rejectBtn = applyRow?.querySelector('[data-unmapped-action="reject"]');
        return {
          dockHidden: dock?.hidden,
          notesAutoOpened: !document.body.classList.contains('is-notes-collapsed'),
          dotHidden: dot?.hidden,
          headText,
          rowCount: rows.length,
          uniformBorders,
          applyRowText: applyRow?.textContent ?? '',
          rejectRowText: rejectRow?.textContent ?? '',
          applyBtnTitle: applyBtn?.getAttribute('title') ?? '',
          applyBtnAria: applyBtn?.getAttribute('aria-label') ?? '',
          rejectBtnTitle: rejectBtn?.getAttribute('title') ?? '',
          rejectBtnAria: rejectBtn?.getAttribute('aria-label') ?? '',
        };
      });
      assert.equal(drawerAudit.dockHidden, true, 'Review Micro-bar MUST stay hidden when only unmapped suggestions exist');
      assert.equal(drawerAudit.notesAutoOpened, true, 'Right drawer MUST auto-open when unmapped suggestions exist');
      assert.equal(drawerAudit.dotHidden, false, '#notesDot MUST be enabled when unmapped suggestions exist');
      assert.equal(drawerAudit.headText, '未能在正文定位 (2)');
      assert.equal(drawerAudit.rowCount, 2);
      assert.equal(drawerAudit.uniformBorders, true, 'Unmapped rows MUST have zero decorative left stripes');
      assert.ok(drawerAudit.applyRowText.includes('https://old-site.example'));
      assert.ok(drawerAudit.applyRowText.includes('https://new-site.example'));
      assert.ok(drawerAudit.applyRowText.includes('切换至新版官网域名'));
      assert.ok(drawerAudit.rejectRowText.includes('mailto:backup@docs.test'));
      assert.ok(drawerAudit.rejectRowText.includes('删除'));
      assert.ok(drawerAudit.rejectRowText.includes('移除过期备用邮箱链接'));
      assert.equal(drawerAudit.applyBtnTitle, '直接应用到原文');
      assert.equal(drawerAudit.applyBtnAria, '直接应用到原文');
      assert.equal(drawerAudit.rejectBtnTitle, '忽略');
      assert.equal(drawerAudit.rejectBtnAria, '忽略');

      // 3. Click "忽略" on s_unmapped_reject -> dismisses row, updates count to (1), persists rejected on disk
      await page.click('.unmapped-row[data-suggestion-id="s_unmapped_reject"] [data-unmapped-action="reject"]');
      await page.waitForFunction(() => (
        !document.querySelector('.unmapped-row[data-suggestion-id="s_unmapped_reject"]')
        && document.querySelector('#suggestionsDrawer .suggestions-drawer-head')?.textContent?.trim() === '未能在正文定位 (1)'
      ));
      await page.waitForFunction(() => (
        window.__plannersNoteApp.getSuggestions().find((s) => s.id === 's_unmapped_reject')?.status === 'rejected'
      ));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_unmapped_reject')?.status, 'rejected');

      // 3b. Dark theme parity on unmapped row semantic colors
      const unmappedThemeParity = await page.evaluate(() => {
        const orig = document.querySelector('.unmapped-row-orig');
        const repl = document.querySelector('.unmapped-row-repl-text');
        const light = { orig: getComputedStyle(orig).color, repl: getComputedStyle(repl).color };
        document.body.setAttribute('data-ds-dark-theme', '');
        const dark = { orig: getComputedStyle(orig).color, repl: getComputedStyle(repl).color };
        document.body.removeAttribute('data-ds-dark-theme');
        return { light, dark };
      });
      assert.notEqual(unmappedThemeParity.light.orig, unmappedThemeParity.dark.orig);
      assert.notEqual(unmappedThemeParity.light.repl, unmappedThemeParity.dark.repl);

      // 4. Make an UNSAVED local edit, then click "直接应用到原文" on s_unmapped_apply -> flushes edit first, applies on disk via apply:true, updates editor live!
      const dirtyBeforeApply = await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const end = ed.state.doc.content.size;
        ed.chain().insertContentAt(end - 1, '本地未保存追加').run();
        return window.__plannersNoteApp.editor.isDirty();
      });
      assert.equal(dirtyBeforeApply, true, 'Editor must have unsaved local edit right before direct apply');

      await page.click('.unmapped-row[data-suggestion-id="s_unmapped_apply"] [data-unmapped-action="apply"]');
      await page.waitForFunction(() => (
        !document.querySelector('.unmapped-row[data-suggestion-id="s_unmapped_apply"]')
        && document.querySelector('#suggestionsDrawer')?.hidden === true
        && document.querySelector('#notesDot')?.hidden === true
        && document.body.classList.contains('is-notes-collapsed') === true
        && document.querySelector('#reviewMicroBar')?.hidden === true
      ));
      await page.waitForFunction(() => (
        document.querySelector('#toastBanner')?.textContent?.includes('已直接应用到原文')
      ));
      await page.waitForFunction(() => (
        Boolean(document.querySelector('.ProseMirror a[href="https://new-site.example"]'))
        && window.__plannersNoteApp.editor.getContent().includes('[产品官网](https://new-site.example)')
        && window.__plannersNoteApp.editor.getContent().includes('本地未保存追加')
      ));

      const diskAfterDirectApply = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterDirectApply.includes('[产品官网](https://new-site.example)'), 'Disk .md must receive backend apply:true edit');
      assert.equal(diskAfterDirectApply.includes('https://old-site.example'), false);
      assert.ok(diskAfterDirectApply.includes('本地未保存追加'), 'Pending local edit must be flushed BEFORE backend apply:true');
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_unmapped_apply')?.status, 'accepted');

      // 5. Real `suggestion_stale` recovery when direct-applying an unmapped suggestion whose anchor changed right before apply
      await pushSuggestions(docPath, [
        {
          id: 's_unmapped_stale',
          kind: 'replace',
          source: 'agent',
          exact: 'https://new-site.example',
          replacement: 'https://final-site.example',
          reason: '二次域名迁移',
          severity: 'low',
        },
      ]);
      await page.waitForSelector('#suggestionsDrawer:not([hidden]) .unmapped-row[data-suggestion-id="s_unmapped_stale"]');
      // Locally remove the link (still unsaved!) so flushSavesSafe() removes the URL on disk before decideSuggestion(apply:true) runs
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        let linkFrom = -1;
        let linkTo = -1;
        ed.state.doc.descendants((node, pos) => {
          if (node.isText && node.marks.some((m) => m.type.name === 'link' && m.attrs.href === 'https://new-site.example')) {
            linkFrom = pos;
            linkTo = pos + node.text.length;
          }
        });
        if (linkFrom === -1) throw new Error('Expected link node with https://new-site.example');
        ed.chain().setTextSelection({ from: linkFrom, to: linkTo }).unsetLink().run();
      });
      await page.click('.unmapped-row[data-suggestion-id="s_unmapped_stale"] [data-unmapped-action="apply"]');
      await page.waitForFunction(() => (
        !document.querySelector('.unmapped-row[data-suggestion-id="s_unmapped_stale"]')
        && Boolean(document.querySelector('#suggestionsDrawer .stale-row'))
        && document.querySelector('#suggestionsDrawer .stale-row')?.textContent?.includes('https://new-site.example')
        && document.querySelector('#toastBanner')?.textContent?.includes('原文已变动')
      ));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_unmapped_stale')?.status, 'stale');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Review Micro-bar next/prev & Alt+Arrow smooth scroll with topbar clearance', async () => {
    const filler = Array.from({ length: 42 }, (_, i) => `第 ${i + 1} 段过渡正文，用于撑开足够滚动高度以验证审阅微条平滑跳转与顶栏避让。`);
    const initial = [
      '# 平滑滚动与顶栏避让测试',
      '',
      ...filler.slice(0, 12),
      '',
      '顶部待改词条：旧词甲需要更新。',
      '',
      ...filler.slice(12),
      '',
      '底部待改词条：旧词乙需要更新。',
      '',
      '结尾缓冲段落一。',
      '',
      '结尾缓冲段落二。',
      '',
      '结尾缓冲段落三。',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 640 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      await pushSuggestions(docPath, [
        { id: 's_scroll_top', kind: 'replace', source: 'agent', exact: '旧词甲', replacement: '新词甲', reason: '顶部词条', severity: 'low' },
        { id: 's_scroll_bot', kind: 'replace', source: 'agent', exact: '旧词乙', replacement: '新词乙', reason: '底部词条', severity: 'low' },
      ]);
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_scroll_top"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_scroll_bot"]');
      await page.waitForSelector('#reviewMicroBar:not([hidden])');

      // Record smooth scrollTo calls while letting scrolling take effect immediately so bounding rects settle deterministically
      await page.evaluate(() => {
        window.__scrollCalls = [];
        const origScrollTo = window.scrollTo.bind(window);
        window.scrollTo = (arg1, arg2) => {
          if (arg1 && typeof arg1 === 'object') {
            window.__scrollCalls.push({ top: arg1.top, behavior: arg1.behavior });
            return origScrollTo({ ...arg1, behavior: 'instant' });
          }
          window.__scrollCalls.push({ top: arg2, behavior: 'auto' });
          return origScrollTo(arg1, arg2);
        };
      });

      // 1. Click Review Micro-bar Next -> jumps down to s_scroll_bot with behavior:'smooth' and topbar clearance
      await page.click('#reviewMicroBar [data-review-action="next"]');
      await page.waitForFunction(() => document.querySelector('#reviewMicroBar .review-micro-bar-count')?.textContent?.trim() === '2 / 2');
      const afterNext = await page.evaluate(() => {
        const barH = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 48;
        const el = document.querySelector('.cm-pmd-replace[data-suggestion-id="s_scroll_bot"]');
        return {
          calls: window.__scrollCalls.slice(),
          barH,
          scrollY: window.scrollY,
          rectTop: el?.getBoundingClientRect().top ?? -1,
        };
      });
      assert.ok(afterNext.calls.some((c) => c.behavior === 'smooth'), `Review Micro-bar next must call window.scrollTo with behavior:"smooth", got ${JSON.stringify(afterNext.calls)}`);
      assert.ok(afterNext.scrollY > 300, `Expected page to scroll down to bottom suggestion, scrollY=${afterNext.scrollY}`);
      assert.ok(afterNext.rectTop >= afterNext.barH + 16, `Bottom suggestion must clear topbar (${afterNext.barH}px + margin), got rectTop=${afterNext.rectTop}`);

      // 2. Click Review Micro-bar Prev -> jumps UP to s_scroll_top with behavior:'smooth' and topbar clearance (NOT hidden under sticky 48px topbar!)
      await page.evaluate(() => { window.__scrollCalls = []; });
      await page.click('#reviewMicroBar [data-review-action="prev"]');
      await page.waitForFunction(() => document.querySelector('#reviewMicroBar .review-micro-bar-count')?.textContent?.trim() === '1 / 2');
      const afterPrev = await page.evaluate(() => {
        const barH = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 48;
        const el = document.querySelector('.cm-pmd-replace[data-suggestion-id="s_scroll_top"]');
        return {
          calls: window.__scrollCalls.slice(),
          barH,
          rectTop: el?.getBoundingClientRect().top ?? -1,
        };
      });
      assert.ok(afterPrev.calls.some((c) => c.behavior === 'smooth'), `Review Micro-bar prev must call window.scrollTo with behavior:"smooth", got ${JSON.stringify(afterPrev.calls)}`);
      assert.ok(afterPrev.rectTop >= afterPrev.barH + 16, `Top suggestion must clear topbar (${afterPrev.barH}px + margin), got rectTop=${afterPrev.rectTop}`);

      // 3. Alt+ArrowDown keyboard jump also scrolls smoothly with topbar clearance
      await page.evaluate(() => { window.__scrollCalls = []; });
      await page.click('.ProseMirror');
      await page.keyboard.press('Alt+ArrowDown');
      await page.waitForFunction(() => document.querySelector('#reviewMicroBar .review-micro-bar-count')?.textContent?.trim() === '2 / 2');
      const afterKey = await page.evaluate(() => {
        const barH = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 48;
        const el = document.querySelector('.cm-pmd-replace[data-suggestion-id="s_scroll_bot"]');
        return {
          calls: window.__scrollCalls.slice(),
          barH,
          rectTop: el?.getBoundingClientRect().top ?? -1,
        };
      });
      assert.ok(afterKey.calls.some((c) => c.behavior === 'smooth'), `Alt+ArrowDown must call window.scrollTo with behavior:"smooth", got ${JSON.stringify(afterKey.calls)}`);
      assert.ok(afterKey.rectTop >= afterKey.barH + 16, `Keyboard jumped suggestion must clear topbar, got rectTop=${afterKey.rectTop}`);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Reopened note inline editing (US-15) & right-rail auto-collapse after UI-created draft becomes handled (US-14)', async () => {
    const initial = [
      '# 批注重编与自动收起测试',
      '',
      '需要打磨的一段话。',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // Starts collapsed with 0 notes
      assert.equal(await page.evaluate(() => document.body.classList.contains('is-notes-collapsed')), true);

      // 1. UI-created draft via Cmd+K -> submit -> completeTask -> right rail MUST auto-collapse (US-14)
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const docMap = window.DocMdEditor.buildDocPosMap(ed.state.doc);
        const idx = docMap.text.indexOf('需要打磨的一段话');
        const { pmFrom } = docMap.toPmRange(idx, idx + 1);
        ed.chain().setTextSelection(pmFrom).run();
        ed.view.focus();
      });
      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#notesList .note-draft-text');
      assert.equal(await page.evaluate(() => document.body.classList.contains('is-notes-collapsed')), false);
      await page.fill('#notesList .note-draft-text', '初版意见：语气太生硬');
      await page.keyboard.press('ControlOrMeta+Enter');
      await page.waitForFunction(() => (
        document.querySelector('#notesList .note-row:not(.note-draft):not(.is-handled)')?.textContent?.includes('已派发')
      ));

      const task1 = (await listTasks(docPath)).tasks.find((t) => t.kind === 'notes');
      assert.ok(task1);
      await completeTask(docPath, { task_id: task1.id, summary: 'done 1' });
      await page.waitForFunction(() => (
        document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (1)')
        && document.querySelector('#notesDot')?.hidden === true
      ));
      assert.equal(
        await page.evaluate(() => document.body.classList.contains('is-notes-collapsed')),
        true,
        'Right rail must auto-collapse after UI-created draft becomes handled (US-14)',
      );

      // 2. Open right rail manually (#notesCollapse pins notesIntent = true), expand handled group, click "撤回编辑"
      await page.click('#notesCollapse');
      await page.click('#notesHandledToggle');
      const handledRow = page.locator('#notesHandledList .note-row.is-handled:has-text("初版意见：语气太生硬")');
      await handledRow.hover();
      await handledRow.locator('.note-reopen-btn').click();

      // Reopened note MUST open inline auto-growing textarea focused & prefilled immediately (US-15)
      await page.waitForSelector('#notesList .note-edit-text');
      const editState = await page.evaluate(() => {
        const ta = document.querySelector('#notesList .note-edit-text');
        return {
          value: ta?.value ?? '',
          focused: document.activeElement === ta,
          activeRows: document.querySelectorAll('#notesList .note-row:not(.note-draft):not(.is-handled)').length,
        };
      });
      assert.equal(editState.value, '初版意见：语气太生硬');
      assert.equal(editState.focused, true, 'Reopened note inline textarea must be auto-focused');
      assert.equal(editState.activeRows, 1);

      // Esc cancels inline edit back to original text without mutating disk
      await page.fill('#notesList .note-edit-text', '临时误改');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => (
        !document.querySelector('#notesList .note-edit-text')
        && document.querySelector('#notesList .note-row:not(.note-draft):not(.is-handled) .note-text')?.textContent === '初版意见：语气太生硬'
      ));

      // Clicking draft note re-enters inline editing; editing + Cmd+Enter saves in-place via note_update & submits new task
      const reopenedNoteId = await page.evaluate(() => (
        document.querySelector('#notesList .note-row:not(.note-draft):not(.is-handled)')?.dataset?.noteId ?? ''
      ));
      assert.ok(reopenedNoteId, 'Reopened draft row must have data-note-id');
      await page.click('#notesList .note-row:not(.note-draft):not(.is-handled) .note-jump');
      await page.waitForSelector('#notesList .note-edit-text');
      await page.fill('#notesList .note-edit-text', '追改后的精准意见：改用用户视角表达');
      await page.keyboard.press('ControlOrMeta+Enter');
      await page.waitForFunction(() => {
        const row = document.querySelector('#notesList .note-row:not(.note-draft):not(.is-handled)');
        return Boolean(
          row
          && row.textContent.includes('追改后的精准意见：改用用户视角表达')
          && row.textContent.includes('已派发'),
        );
      });

      const diskNotesAfterEdit = (await listNotes(docPath)).notes;
      assert.equal(diskNotesAfterEdit.some((n) => n.text === '初版意见：语气太生硬'), false, 'Old note text must be updated cleanly');
      const editedDisk = diskNotesAfterEdit.find((n) => n.text === '追改后的精准意见：改用用户视角表达');
      assert.ok(editedDisk, 'Edited note must be persisted on disk');
      assert.equal(editedDisk.id, reopenedNoteId, 'In-place note_update must preserve original note ID');
      assert.equal(editedDisk.status, 'submitted');
      assert.equal(editedDisk.anchor?.exact, '需要打磨的一段话。', 'Edited note must preserve original anchor');

      const task2 = (await listTasks(docPath)).tasks.find((t) => t.kind === 'notes' && t.id !== task1.id);
      assert.ok(task2, 'Submitting edited reopened note must create a new notes task');
      assert.equal(task2.items.length, 1);
      assert.equal(task2.items[0].text, '追改后的精准意见：改用用户视角表达');

      // 3. Complete task2 while user manually pinned right rail via #notesCollapse -> stays open
      await completeTask(docPath, { task_id: task2.id, summary: 'done 2' });
      await page.waitForFunction(() => document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (1)'));
      assert.equal(await page.evaluate(() => document.body.classList.contains('is-notes-collapsed')), false, 'Manual #notesCollapse pin must be respected');

      // 4. User manually closes right rail (#notesCollapse -> notesIntent = false), then triggers Cmd+K -> opens without pinning, and auto-collapses after completeTask!
      await page.click('#notesCollapse');
      assert.equal(await page.evaluate(() => document.body.classList.contains('is-notes-collapsed')), true);
      await page.click('.ProseMirror');
      await page.keyboard.press('ControlOrMeta+k');
      await page.waitForSelector('#notesList .note-draft-text');
      assert.equal(await page.evaluate(() => document.body.classList.contains('is-notes-collapsed')), false, 'Cmd+K must open right rail even after prior manual close');
      await page.fill('#notesList .note-draft-text', '再次验证自动收起');
      await page.keyboard.press('ControlOrMeta+Enter');
      await page.waitForFunction(() => (
        document.querySelector('#notesList .note-row:not(.note-draft):not(.is-handled)')?.textContent?.includes('已派发')
      ));
      const task3 = (await listTasks(docPath)).tasks.find((t) => t.kind === 'notes' && t.id !== task1.id && t.id !== task2.id);
      assert.ok(task3);
      await completeTask(docPath, { task_id: task3.id, summary: 'done 3' });
      await page.waitForFunction(() => (
        document.querySelector('#notesHandledToggle')?.textContent?.includes('已处理 (2)')
        && document.body.classList.contains('is-notes-collapsed') === true
      ));
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('View-state isolation (CE-6c: fold/callout/image resize = 0 dirty & 0 writes), link ref badge (CE-6a), mixed list writeback (CE-6b) & metachar escaping (CE-6d)', async () => {
    const initial = [
      '# View State & Lossless Fidelity',
      '',
      'Section intro paragraph.',
      '',
      '> [!note]- Initial Collapsed',
      '> Hidden body line',
      '',
      '> [!tip] Open Tip',
      '> Visible tip line',
      '',
      '![Diagram](media/keep.png)',
      '',
      '- bullet alpha',
      '- [x] task beta',
      '* bullet gamma',
      '',
      'See [docs][d] and [guide][g].',
      '',
      '[d]: https://example.com/docs "Docs"',
      '[g]: https://example.com/guide',
      '',
      'Tail paragraph before edit.',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    mkdirSync(join(dir, 'media'), { recursive: true });
    writeFileSync(join(dir, 'media', 'keep.png'), VALID_PNG);

    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-t06', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();
    let syncRequests = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/sync')) {
        syncRequests += 1;
      }
    });

    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.pm-link-ref-def');
      await page.waitForSelector('.pm-image-figure img.pm-image-el');

      // 1. CE-6a: Link reference definitions render as visible read-only badge (NOT invisible blank paragraph)
      const refBadge = await page.evaluate(() => {
        const el = document.querySelector('.pm-link-ref-def');
        const rect = el?.getBoundingClientRect();
        return {
          exists: Boolean(el),
          height: rect?.height ?? 0,
          text: el?.textContent ?? '',
          refCount: el?.dataset?.refCount ?? '',
        };
      });
      assert.equal(refBadge.exists, true);
      assert.ok(refBadge.height > 12, 'Link ref badge must have visible height');
      assert.equal(refBadge.refCount, '2');
      assert.ok(refBadge.text.includes('[d]') && refBadge.text.includes('[g]'));

      // 2. Verify initial callout states before any toggle
      const initialCallouts = await page.evaluate(() => [...document.querySelectorAll('.pm-callout')].map((c) => ({
        collapsed: c.classList.contains('is-collapsed'),
        bodyHidden: c.querySelector('.pm-callout-body')?.hidden ?? false,
      })));
      assert.deepEqual(initialCallouts, [
        { collapsed: true, bodyHidden: true },
        { collapsed: false, bodyHidden: false },
      ]);

      // 3. CE-6c: Toggle callout collapse/expand (both callouts) -> ZERO dirty, ZERO changeCounter, ZERO sync!
      const calloutFolds = page.locator('.pm-callout-fold');
      await calloutFolds.nth(0).click();
      await calloutFolds.nth(1).click();
      const toggledCallouts = await page.evaluate(() => [...document.querySelectorAll('.pm-callout')].map((c) => ({
        collapsed: c.classList.contains('is-collapsed'),
        bodyHidden: c.querySelector('.pm-callout-body')?.hidden ?? false,
      })));
      assert.deepEqual(toggledCallouts, [
        { collapsed: false, bodyHidden: false },
        { collapsed: true, bodyHidden: true },
      ]);

      // 4. CE-6c: Drag image resize handle -> width changes locally, ZERO dirty, ZERO changeCounter, ZERO sync!
      const handleBox = await page.locator('.pm-image-resize-handle').boundingBox();
      assert.ok(handleBox, 'Resize handle must have bounding box');
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(handleBox.x + handleBox.width / 2 + 180, handleBox.y + handleBox.height / 2, { steps: 5 });
      await page.mouse.up();
      const resizedWidth = await page.evaluate(() => document.querySelector('.pm-image-frame')?.style?.width || '');
      assert.match(resizedWidth, /^\d+px$/, 'Image frame must have resized px width');

      // 5. CE-6c: Toggle heading fold -> folds children locally, ZERO dirty, ZERO changeCounter, ZERO sync!
      await page.click('.pm-heading-fold-btn', { force: true });
      await page.waitForSelector('.pm-folded-hidden', { state: 'attached' });

      // Wait longer than autosaveMs (350ms) to confirm ZERO background syncs were triggered
      await page.waitForTimeout(550);
      const viewOnlyMetrics = await page.evaluate(() => ({
        isDirty: window.__plannersNoteApp.editor.isDirty(),
        changeCounter: window.__plannersNoteApp.editor.getChangeCounter(),
      }));
      assert.equal(viewOnlyMetrics.isDirty, false, 'Pure view-state actions must NEVER mark document dirty');
      assert.equal(viewOnlyMetrics.changeCounter, 0, 'Pure view-state actions must NEVER bump changeCounter');
      assert.equal(syncRequests, 0, 'Pure view-state actions must produce ZERO /api/sync calls');
      assert.equal(readFileSync(docPath, 'utf8'), initial, 'Disk .md bytes must be 100% unchanged after view-state actions');

      // 6. Reload page -> ALL THREE client-local view states persist via localStorage while disk stays untouched!
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.pm-folded-hidden', { state: 'attached' });
      // Unfold heading so we can inspect callouts & image
      await page.click('.pm-heading-fold-btn.is-folded', { force: true });
      await page.waitForFunction(() => document.querySelectorAll('.pm-heading-fold-btn.is-folded').length === 0);

      const persistedAfterReload = await page.evaluate(() => ({
        callouts: [...document.querySelectorAll('.pm-callout')].map((c) => ({
          collapsed: c.classList.contains('is-collapsed'),
          bodyHidden: c.querySelector('.pm-callout-body')?.hidden ?? false,
        })),
        imgWidth: document.querySelector('.pm-image-frame')?.style?.width || '',
        isDirty: window.__plannersNoteApp.editor.isDirty(),
      }));
      assert.deepEqual(persistedAfterReload.callouts, [
        { collapsed: false, bodyHidden: false },
        { collapsed: true, bodyHidden: true },
      ]);
      assert.equal(persistedAfterReload.imgWidth, resizedWidth);
      assert.equal(persistedAfterReload.isDirty, false);
      assert.equal(syncRequests, 0);
      assert.equal(readFileSync(docPath, 'utf8'), initial);

      // 7. CE-6d + CE-6b + CE-6a: Edit ONLY tail paragraph with literal Markdown metacharacters, save, reload!
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const { doc } = ed.state;
        const lastPos = doc.content.size - doc.lastChild.nodeSize;
        ed.chain()
          .setTextSelection({ from: lastPos + 1, to: lastPos + doc.lastChild.nodeSize - 1 })
          .insertContent('Use *foo* and [bar](baz) literally')
          .run();
      });
      await page.evaluate(() => window.__plannersNoteApp.editor.flushSync());

      const diskAfterEdit1 = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterEdit1.includes('> [!note]- Initial Collapsed\n> Hidden body line'), 'Callout fold syntax must stay untouched');
      assert.ok(diskAfterEdit1.includes('> [!tip] Open Tip\n> Visible tip line'), 'Open callout must stay untouched');
      assert.ok(diskAfterEdit1.includes('![Diagram](media/keep.png)'), 'Image markdown must stay untouched without width');
      assert.ok(diskAfterEdit1.includes('- bullet alpha\n- [x] task beta\n* bullet gamma'), 'Mixed list block group must stay byte-for-byte untouched');
      assert.ok(diskAfterEdit1.includes('[d]: https://example.com/docs "Docs"\n[g]: https://example.com/guide'), 'Link ref defs must stay byte-for-byte untouched');

      // Second consecutive edit (exercises refreshSnapshotStoreFromSynced on multi-node block groups!)
      await page.waitForTimeout(120);
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const { doc } = ed.state;
        const lastPos = doc.content.size - doc.lastChild.nodeSize;
        ed.chain()
          .setTextSelection({ from: lastPos + 1, to: lastPos + doc.lastChild.nodeSize - 1 })
          .insertContent('Use *foo* and [bar](baz) literally!')
          .run();
      });
      await page.evaluate(() => window.__plannersNoteApp.editor.flushSync());

      const diskAfterEdit2 = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterEdit2.includes('- bullet alpha\n- [x] task beta\n* bullet gamma'), 'Mixed list must survive 2nd consecutive save byte-for-byte');
      assert.ok(diskAfterEdit2.includes('[d]: https://example.com/docs "Docs"\n[g]: https://example.com/guide'), 'Link ref defs must survive 2nd consecutive save byte-for-byte');

      // Reload and confirm literal metacharacters rendered as plain text (ZERO <em>, ZERO <a>!)
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      const tailDom = await page.evaluate(() => {
        const paras = [...document.querySelectorAll('.ProseMirror > p')];
        const lastP = paras[paras.length - 1];
        return {
          text: lastP?.textContent ?? '',
          emCount: lastP?.querySelectorAll('em').length ?? 0,
          linkCount: lastP?.querySelectorAll('a').length ?? 0,
        };
      });
      assert.equal(tailDom.text, 'Use *foo* and [bar](baz) literally!');
      assert.equal(tailDom.emCount, 0, 'Literal *foo* must NOT become <em> on reload');
      assert.equal(tailDom.linkCount, 0, 'Literal [bar](baz) must NOT become <a> on reload');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('CE-5: baseline_missing shows non-native conflict banner with version summaries and all 3 choices (Compare / Reload / Overwrite)', async () => {
    const { dir, docPath } = makeTempDoc('# Baseline Guard\n\nOriginal line.\n');
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    let dialogTriggered = false;
    page.on('dialog', async (d) => {
      dialogTriggered = true;
      await d.dismiss();
    });
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // 1. Make editor dirty locally, then simulate missing baseline + external disk rewrite
      await page.evaluate(() => {
        window.__plannersNoteApp.editor.pmEditor.chain().focus().insertContent('Local draft A. ').run();
      });
      const externalDiskV1 = '# Baseline Guard\n\nExternal rewrite V1.\n';
      rmSync(baselinePathFor(docPath), { force: true });
      writeFileSync(docPath, externalDiskV1, 'utf8');

      // Flush save -> server returns 409 baseline_missing -> banner appears with summaries & 3 explicit buttons; disk untouched
      const res1 = await page.evaluate(() => window.__plannersNoteApp.flushSaves());
      assert.equal(res1.ok, false);
      assert.equal(res1.code, 'baseline_missing');
      assert.equal(readFileSync(docPath, 'utf8'), externalDiskV1, 'Disk must remain untouched on baseline_missing');
      await page.waitForSelector('#syncConflictBanner:not([hidden])');
      await page.waitForSelector('#conflictCompareBtn');
      await page.waitForSelector('#conflictReloadBtn');
      await page.waitForSelector('#conflictOverwriteBtn');
      const summaryText = await page.locator('#syncConflictBanner .sync-conflict-summary').innerText();
      assert.ok(summaryText.includes('当前编辑') && summaryText.includes('磁盘版本'), `Expected version summaries in banner, got: ${summaryText}`);
      assert.ok(summaryText.includes('External rewrite V1'), `Expected disk preview in summary, got: ${summaryText}`);

      // 2. Choice A ("保留对比"): keeps disk intact and turns editor diff into reviewable external suggestion!
      await page.click('#conflictCompareBtn');
      await page.waitForFunction(() => (
        document.querySelector('#syncConflictBanner')?.hidden === true
        && !window.__plannersNoteApp.editor.isDirty()
        && document.querySelectorAll('.cm-pmd-replace, .pm-pmd-stack-ins').length > 0
      ), undefined, { timeout: 6000 });
      assert.equal(readFileSync(docPath, 'utf8'), externalDiskV1, '保留对比 must keep disk intact without overwriting');

      // 3. Trigger baseline_missing again -> Choice B ("重新加载磁盘") adopts disk V2 and hides banner
      await page.evaluate(() => {
        window.__plannersNoteApp.editor.pmEditor.chain().focus().insertContent('Local draft B. ').run();
      });
      const externalDiskV2 = '# Baseline Guard\n\nExternal rewrite V2.\n';
      rmSync(baselinePathFor(docPath), { force: true });
      writeFileSync(docPath, externalDiskV2, 'utf8');

      const res2 = await page.evaluate(() => window.__plannersNoteApp.flushSaves());
      assert.equal(res2.ok, false);
      assert.equal(res2.code, 'baseline_missing');
      assert.equal(readFileSync(docPath, 'utf8'), externalDiskV2);
      await page.waitForSelector('#syncConflictBanner:not([hidden])');

      await page.click('#conflictReloadBtn');
      await page.waitForFunction(() => (
        document.querySelector('#syncConflictBanner')?.hidden === true
        && window.__plannersNoteApp.editor.getContent().includes('External rewrite V2.')
        && !window.__plannersNoteApp.editor.isDirty()
      ));
      assert.equal(readFileSync(docPath, 'utf8'), externalDiskV2);

      // 4. Trigger baseline_missing again -> Choice C ("覆盖磁盘") sends force: true and updates disk
      await page.evaluate(() => {
        window.__plannersNoteApp.editor.pmEditor.chain().focus().insertContent('Forced local text. ').run();
      });
      const externalDiskV3 = '# Baseline Guard\n\nExternal rewrite V3.\n';
      rmSync(baselinePathFor(docPath), { force: true });
      writeFileSync(docPath, externalDiskV3, 'utf8');

      const res3 = await page.evaluate(() => window.__plannersNoteApp.flushSaves());
      assert.equal(res3.ok, false);
      assert.equal(res3.code, 'baseline_missing');
      assert.equal(readFileSync(docPath, 'utf8'), externalDiskV3);
      await page.waitForSelector('#syncConflictBanner:not([hidden])');

      await page.click('#conflictOverwriteBtn');
      await page.waitForFunction(() => (
        document.querySelector('#syncConflictBanner')?.hidden === true
        && !window.__plannersNoteApp.editor.isDirty()
      ));
      assert.ok(readFileSync(docPath, 'utf8').includes('Forced local text.'));
      assert.equal(dialogTriggered, false, 'Zero native confirm/alert dialogs allowed');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('CE-15 + I-13 + P15: single-request atomic sync accept/accept-all/undo/redo, zero flash, and symmetric red/green Cmd+Z/Cmd+Shift+Z with reload persistence', async () => {
    const initial = [
      '# Atomic & Symmetric Undo',
      '',
      'Sentence with teh typo and weak wording.',
      '',
      '- Stacked old item 1',
      '- Stacked old item 2',
      '',
      'Batch alpha word and beta word.',
      '',
      'Guard target phrase here.',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();

    const apiLog = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/')) {
        const pathname = new URL(req.url()).pathname;
        let body = null;
        try { body = req.postDataJSON(); } catch { /* ignore */ }
        apiLog.push({ pathname, body });
      }
    });

    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      await pushSuggestions(docPath, [
        { id: 's_at_inline', kind: 'replace', source: 'agent', exact: 'teh', replacement: 'the', reason: 'typo' },
        { id: 's_at_rej_inline', kind: 'replace', source: 'agent', exact: 'weak', replacement: 'strong', reason: 'tone' },
        {
          id: 's_at_rej_stack',
          kind: 'replace',
          source: 'agent',
          exact: '- Stacked old item 1\n- Stacked old item 2',
          replacement: '- Stacked new item A\n- Stacked new item B',
          reason: 'restructure',
        },
      ]);
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_at_inline"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_at_rej_inline"]');
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_at_rej_stack"]');

      // 1. CE-15: Click green on inline suggestion -> SINGLE atomic POST /api/sync with suggestion_ops, ZERO /api/suggest/decide, ZERO red/green flash!
      apiLog.length = 0;
      await page.evaluate(() => {
        window.__reappearCount = 0;
        let gone = false;
        window.__flashObserver = new MutationObserver(() => {
          const present = Boolean(document.querySelector('[data-suggestion-id="s_at_inline"]'));
          if (!present) gone = true;
          else if (gone && present) window.__reappearCount += 1;
        });
        window.__flashObserver.observe(document.querySelector('.ProseMirror'), { childList: true, subtree: true });
      });

      await page.click('.cm-pmd-replace[data-suggestion-id="s_at_inline"] .cm-pmd-ins');
      await page.waitForFunction(() => (
        !document.querySelector('[data-suggestion-id="s_at_inline"]')
        && !window.__plannersNoteApp.editor.isDirty()
      ));
      await page.waitForTimeout(100);

      const flashCount = await page.evaluate(() => {
        window.__flashObserver?.disconnect();
        return window.__reappearCount;
      });
      assert.equal(flashCount, 0, 'Accepting green suggestion must produce ZERO red/green flash');
      const syncCalls1 = apiLog.filter((r) => r.pathname === '/api/sync');
      const decideCalls1 = apiLog.filter((r) => r.pathname === '/api/suggest/decide');
      assert.equal(decideCalls1.length, 0, 'Green accept must NOT send a second /api/suggest/decide call');
      assert.equal(syncCalls1.length, 1, `Expected exactly 1 atomic /api/sync call, got ${syncCalls1.length}`);
      assert.deepEqual(syncCalls1[0].body?.suggestion_ops, [{ id: 's_at_inline', status: 'accepted' }]);
      assert.ok(readFileSync(docPath, 'utf8').includes('Sentence with the typo'));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_at_inline')?.status, 'accepted');

      // 2. I-13: Click RED on inline suggestion -> 1-step Cmd+Z restores pending & syncs to disk -> reload preserves pending -> Red + Cmd+Z + Cmd+Shift+Z persists rejected!
      apiLog.length = 0;
      await page.click('.cm-pmd-replace[data-suggestion-id="s_at_rej_inline"] .cm-pmd-del');
      await page.waitForFunction(() => (
        !document.querySelector('[data-suggestion-id="s_at_rej_inline"]')
        && !window.__plannersNoteApp.editor.isDirty()
      ));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_at_rej_inline')?.status, 'rejected');
      assert.ok(readFileSync(docPath, 'utf8').includes('weak wording.'), 'Red reject keeps original text');

      // 1-step Cmd+Z undoes red reject -> reappears & syncs pending to disk
      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_at_rej_inline"]');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_at_rej_inline')?.status, 'pending');

      // 1-step Cmd+Shift+Z redoes red reject -> disappears & syncs rejected to disk
      await page.keyboard.press('ControlOrMeta+Shift+z');
      await page.waitForFunction(() => (
        !document.querySelector('[data-suggestion-id="s_at_rej_inline"]')
        && !window.__plannersNoteApp.editor.isDirty()
      ));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_at_rej_inline')?.status, 'rejected');

      // Reload confirms persisted rejected state
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_at_rej_stack"]');
      assert.equal(await page.locator('[data-suggestion-id="s_at_rej_inline"]').count(), 0);
      assert.equal(await page.locator('[data-suggestion-id="s_at_inline"]').count(), 0);

      // 3. I-13: Click RED on STACKED suggestion -> 1-step Cmd+Z restores pending -> reload preserves pending!
      await page.click('.pm-pmd-stack-del[data-suggestion-id="s_at_rej_stack"] li');
      await page.waitForFunction(() => (
        !document.querySelector('[data-suggestion-id="s_at_rej_stack"]')
        && !window.__plannersNoteApp.editor.isDirty()
      ));
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_at_rej_stack')?.status, 'rejected');

      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_at_rej_stack"]');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_at_rej_stack')?.status, 'pending');

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_at_rej_stack"]');

      // 4. CE-15: Accept All sends SINGLE atomic /api/sync with all accepted IDs & ZERO /api/suggest/accept-all calls!
      await pushSuggestions(docPath, [
        { id: 's_all_1', kind: 'replace', source: 'agent', exact: 'alpha word', replacement: 'ALPHA', reason: 'b1' },
        { id: 's_all_2', kind: 'replace', source: 'agent', exact: 'beta word', replacement: 'BETA', reason: 'b2' },
      ]);
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_all_1"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_all_2"]');
      apiLog.length = 0;

      await page.click('#reviewMicroBar #acceptAllBtn');
      await page.waitForFunction(() => (
        !document.querySelector('[data-suggestion-id="s_all_1"]')
        && !document.querySelector('[data-suggestion-id="s_all_2"]')
        && !document.querySelector('[data-suggestion-id="s_at_rej_stack"]')
        && !window.__plannersNoteApp.editor.isDirty()
      ));
      assert.equal(apiLog.filter((r) => r.pathname === '/api/suggest/accept-all').length, 0, 'Accept All must NOT send /api/suggest/accept-all');
      const allSyncs = apiLog.filter((r) => r.pathname === '/api/sync');
      assert.equal(allSyncs.length, 1, `Expected 1 atomic /api/sync for Accept All, got ${allSyncs.length}`);
      const sentIds = (allSyncs[0].body?.suggestion_ops ?? []).map((o) => o.id).sort();
      assert.deepEqual(sentIds, ['s_all_1', 's_all_2', 's_at_rej_stack']);
      const diskAfterAll = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterAll.includes('Batch ALPHA and BETA.'));
      assert.ok(diskAfterAll.includes('- Stacked new item A'));

      // 5. P15: When /api/sync fails closed (baseline_missing), clicking green MUST NOT call /api/suggest/decide or mutate disk/suggestions.json!
      await pushSuggestions(docPath, [
        { id: 's_p15_guard', kind: 'replace', source: 'agent', exact: 'Guard target phrase', replacement: 'Rewritten target', reason: 'p15' },
      ]);
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_p15_guard"]');

      // Make editor locally dirty first so fs.watch -> adoptDisk() cannot silently adopt the external disk write before click!
      await page.evaluate(() => {
        const ed = window.__plannersNoteApp.editor.pmEditor;
        const end = ed.state.doc.content.size;
        ed.chain().insertContentAt(end - 1, ' (unsaved)').run();
      });
      const externalOverwrite = `${readFileSync(docPath, 'utf8')}\nExternal line preventing merge.\n`;
      rmSync(baselinePathFor(docPath), { force: true });
      writeFileSync(docPath, externalOverwrite, 'utf8');
      const sugsRawBefore = readFileSync(suggestionsPathFor(docPath), 'utf8');
      apiLog.length = 0;

      await page.click('.cm-pmd-replace[data-suggestion-id="s_p15_guard"] .cm-pmd-ins');
      await page.waitForSelector('#syncConflictBanner:not([hidden])');
      await page.waitForTimeout(80);

      assert.equal(apiLog.filter((r) => r.pathname === '/api/suggest/decide').length, 0, 'Failed sync must NEVER call /api/suggest/decide');
      assert.equal(readFileSync(docPath, 'utf8'), externalOverwrite, 'Disk .md must stay untouched on failed sync');
      assert.equal(readFileSync(suggestionsPathFor(docPath), 'utf8'), sugsRawBefore, 'suggestions.json must stay untouched on failed sync');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Q4 / CE-9: in-place note_update preserves ID & order; pending submitted editable/reopenable/deletable; claimed live SSE locks UI (处理中, 0 actions) & 409 guards', async () => {
    const initial = [
      '# 批注分级锁定端到端测试',
      '',
      '第一段待批注正文。',
      '',
      '第二段待批注正文。',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const nA = await addNote(docPath, { text: '首条草稿原文', anchor: { exact: '第一段待批注正文。' } });
    const nB = await addNote(docPath, { text: '次条草稿原文', anchor: { exact: '第二段待批注正文。' } });

    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();

    const noteApiCalls = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/note')) {
        noteApiCalls.push(new URL(req.url()).pathname);
      }
    });

    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector(`#notesList .note-row[data-note-id="${nA.note.id}"]`);
      await page.waitForSelector(`#notesList .note-row[data-note-id="${nB.note.id}"]`);

      // 1. Edit first draft note IN-PLACE by clicking .note-text directly (DESIGN.md §3.1: zero explicit note-edit-btn) -> uses POST /api/note/update!
      noteApiCalls.length = 0;
      const rowA = page.locator(`#notesList .note-row[data-note-id="${nA.note.id}"]`);
      assert.equal(await rowA.locator('.note-edit-btn').count(), 0, 'Must NOT render explicit .note-edit-btn button');
      assert.equal(await rowA.locator('.note-text').getAttribute('title'), '点击文字编辑');
      await rowA.locator('.note-text').click();
      await page.waitForSelector(`#notesList .note-row[data-note-id="${nA.note.id}"] .note-edit-text`);
      await page.fill(`#notesList .note-row[data-note-id="${nA.note.id}"] .note-edit-text`, '首条草稿原地改写');
      await page.keyboard.press('Enter');
      await page.waitForFunction((id) => (
        !document.querySelector('#notesList .note-edit-text')
        && document.querySelector(`#notesList .note-row[data-note-id="${id}"] .note-text`)?.textContent === '首条草稿原地改写'
      ), nA.note.id);

      assert.deepEqual(noteApiCalls, ['/api/note/update'], `Expected ONLY /api/note/update, got ${JSON.stringify(noteApiCalls)}`);
      const diskAfterDraftEdit = (await listNotes(docPath)).notes;
      assert.deepEqual(diskAfterDraftEdit.map((n) => n.id), [nA.note.id, nB.note.id], 'Draft note_update must preserve ID and exact list order');
      assert.equal(diskAfterDraftEdit[0].text, '首条草稿原地改写');

      // 2. Submit both notes -> task1 is pending; both submitted rows expose reopen & delete (and click-text inline edit, NO .note-edit-btn)
      await page.click('#notesSubmit');
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('#notesList .note-row:not(.note-draft):not(.is-handled)')];
        return rows.length === 2 && rows.every((r) => r.textContent.includes('已派发'));
      });
      const task1 = (await listTasks(docPath, { status: 'pending' })).tasks[0];
      assert.ok(task1 && task1.items.length === 2);

      const pendingRowBtns = await page.evaluate((id) => {
        const row = document.querySelector(`#notesList .note-row[data-note-id="${id}"]`);
        return {
          edit: row?.querySelectorAll('.note-edit-btn').length ?? 0,
          reopen: row?.querySelectorAll('.note-reopen-btn').length ?? 0,
          del: row?.querySelectorAll('.note-delete-btn').length ?? 0,
          locked: row?.classList.contains('is-locked') ?? false,
        };
      }, nA.note.id);
      assert.deepEqual(pendingRowBtns, { edit: 0, reopen: 1, del: 1, locked: false });

      // 3. Edit submitted (pending) note A inline by clicking .note-text directly -> updates BOTH notes.json and tasks.json item!
      await rowA.locator('.note-text').click();
      await page.waitForSelector(`#notesList .note-row[data-note-id="${nA.note.id}"] .note-edit-text`);
      await page.fill(`#notesList .note-row[data-note-id="${nA.note.id}"] .note-edit-text`, '已派发待认领时原地追改');
      await page.keyboard.press('Enter');
      await page.waitForFunction((id) => (
        !document.querySelector('#notesList .note-edit-text')
        && document.querySelector(`#notesList .note-row[data-note-id="${id}"] .note-text`)?.textContent === '已派发待认领时原地追改'
      ), nA.note.id);
      const t1AfterEdit = (await listTasks(docPath)).tasks.find((t) => t.id === task1.id);
      assert.equal(t1AfterEdit.items.find((i) => i.note_id === nA.note.id)?.text, '已派发待认领时原地追改');

      // 4. Reopen submitted (pending) note B -> moves back to draft & removes B from task1; then delete A -> auto-cancels empty task1!
      const rowB = page.locator(`#notesList .note-row[data-note-id="${nB.note.id}"]`);
      await rowB.hover();
      await rowB.locator('.note-reopen-btn').click();
      await page.waitForSelector(`#notesList .note-row[data-note-id="${nB.note.id}"] .note-edit-text`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('#notesList .note-edit-text'));
      assert.deepEqual(
        (await listTasks(docPath)).tasks.find((t) => t.id === task1.id).items.map((i) => i.note_id),
        [nA.note.id],
      );

      await rowA.hover();
      await rowA.locator('.note-delete-btn').click();
      await page.waitForFunction((id) => !document.querySelector(`#notesList .note-row[data-note-id="${id}"]`), nA.note.id);
      assert.equal((await listTasks(docPath, { includeAll: true })).tasks.find((t) => t.id === task1.id).status, 'cancelled', 'Deleting last pending note must auto-cancel empty task');

      // 5. Re-submit note B -> agent claims task2 -> SSE transitions UI to locked 处理中 with 0 edit/reopen/delete buttons!
      await page.click('#notesSubmit');
      await page.waitForFunction((id) => (
        document.querySelector(`#notesList .note-row[data-note-id="${id}"]`)?.textContent?.includes('已派发')
      ), nB.note.id);
      const taken = await takeNextTask(docPath);
      assert.equal(taken.task?.status, 'claimed');

      await page.waitForFunction((id) => {
        const row = document.querySelector(`#notesList .note-row[data-note-id="${id}"]`);
        return Boolean(
          row
          && row.classList.contains('is-locked')
          && row.textContent.includes('处理中')
          && row.querySelectorAll('.note-edit-btn, .note-reopen-btn, .note-delete-btn').length === 0,
        );
      }, nB.note.id);

      // Clicking locked note text must NOT open inline editor
      await page.click(`#notesList .note-row[data-note-id="${nB.note.id}"] .note-jump`);
      await page.waitForTimeout(80);
      assert.equal(await page.locator('#notesList .note-edit-text').count(), 0, 'Locked claimed note must not open inline editor');

      // 6. Complete task2 -> SSE moves note B to 已处理 (1) and restores reopen + delete buttons!
      await completeTask(docPath, { task_id: taken.task.id, summary: 'completed' });
      await page.waitForSelector('#notesHandledGroup', { state: 'attached' });
      await page.click('#notesCollapse');
      await page.click('#notesHandledToggle');
      await page.waitForSelector(`#notesHandledList .note-row.is-handled[data-note-id="${nB.note.id}"]`);
      const handledBtns = await page.evaluate((id) => {
        const row = document.querySelector(`#notesHandledList .note-row.is-handled[data-note-id="${id}"]`);
        return {
          reopen: row?.querySelectorAll('.note-reopen-btn').length ?? 0,
          del: row?.querySelectorAll('.note-delete-btn').length ?? 0,
          locked: row?.classList.contains('is-locked') ?? false,
        };
      }, nB.note.id);
      assert.deepEqual(handledBtns, { reopen: 1, del: 1, locked: false });
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('CE-10: 6s idle browser + live wait produces zero lease/presence mtime drift, zero SSE/lease fetches, zero Review Micro-bar teardown, and preserves offline saving until superseded', async () => {
    const { dir, docPath } = makeTempDoc('# Idle Guard\n\nAlpha target text for suggestion.\n');
    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-e2e-idle', idleExitGraceMs: 0 });
    await pushSuggestions(docPath, [{
      kind: 'replace',
      source: 'agent',
      exact: 'Alpha target text',
      replacement: 'Beta refined text',
      reason: 'keep review dock visible during idle',
    }]);

    const waitAbort = new AbortController();
    let waitPromise = null;
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    try {
      waitPromise = waitForTask({
        docPath,
        sessionId: srv.sessionId,
        bindToken: srv.bindToken,
        signal: waitAbort.signal,
        fallbackMs: 1000,
      });

      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('#sessionState.is-online');
      await page.waitForSelector('#reviewMicroBar:not([hidden])');
      await page.waitForFunction(() => document.querySelector('#reviewMicroBar .review-micro-bar-count')?.textContent?.trim() === '1 / 1');

      // Let initial boot settle
      await new Promise((r) => setTimeout(r, 120));

      const leaseFile = leasePathFor(docPath);
      const presenceFile = presencePathFor(docPath);
      const leaseMtimeBefore = statSync(leaseFile).mtimeMs;
      const presenceMtimeBefore = statSync(presenceFile).mtimeMs;

      let leaseFetchCount = 0;
      const onReq = (req) => {
        if (req.url().includes('/api/lease')) leaseFetchCount += 1;
      };
      page.on('request', onReq);

      await page.evaluate(() => {
        window.__idleMutations = { microBar: 0, status: 0 };
        const microBar = document.querySelector('#reviewMicroBar');
        const pill = document.querySelector('#sessionState');
        window.__microBarObs = new MutationObserver((records) => {
          window.__idleMutations.microBar += records.length;
        });
        window.__pillObs = new MutationObserver((records) => {
          window.__idleMutations.status += records.length;
        });
        window.__microBarObs.observe(microBar, { childList: true, subtree: true, attributes: true });
        window.__pillObs.observe(pill, { childList: true, subtree: true, attributes: true });
      });

      // Hold completely idle for 6.1s (> old 5s fake TTL and > 2x old 2.5s storm),
      // and confirm retired /api/lease/heartbeat returns 404.
      await new Promise((r) => setTimeout(r, 3000));
      const hbRes = await fetch(`${srv.baseUrl}/api/lease/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: srv.baseUrl },
        body: JSON.stringify({ session_id: srv.sessionId, bind_token: srv.bindToken, role: 'client' }),
      });
      assert.equal(hbRes.status, 404);
      await new Promise((r) => setTimeout(r, 3100));

      const idleStats = await page.evaluate(() => ({
        mutations: { ...window.__idleMutations },
        pillClass: document.querySelector('#sessionState')?.className ?? '',
        microBarCount: document.querySelector('#reviewMicroBar .review-micro-bar-count')?.textContent?.trim() ?? '',
      }));

      assert.equal(statSync(leaseFile).mtimeMs, leaseMtimeBefore, 'lease.json mtime must NOT change during 6s idle window');
      assert.equal(statSync(presenceFile).mtimeMs, presenceMtimeBefore, 'presence.json mtime must NOT change during 6s idle window');
      assert.equal(leaseFetchCount, 0, `Expected 0 /api/lease fetches during 6s idle, got ${leaseFetchCount}`);
      assert.equal(idleStats.mutations.microBar, 0, `Expected 0 #reviewMicroBar DOM mutations during 6s idle, got ${idleStats.mutations.microBar}`);
      assert.equal(idleStats.mutations.status, 0, `Expected 0 #sessionState DOM mutations during 6s idle, got ${idleStats.mutations.status}`);
      assert.ok(idleStats.pillClass.includes('is-online'), `Expected #sessionState still online after 6s idle, got ${idleStats.pillClass}`);
      assert.equal(idleStats.microBarCount, '1 / 1');

      // Stop waiter -> presence transitions to offline, #reviewMicroBar STILL undergoes ZERO redundant teardown,
      // and user can still write & save freely because lease ownership is independent of waiter presence!
      waitAbort.abort();
      await waitPromise;
      waitPromise = null;

      await page.waitForSelector('#sessionState.is-offline');
      const afterOffline = await page.evaluate(() => ({
        microBarMutations: window.__idleMutations.microBar,
        bannerHidden: document.querySelector('#leaseBanner')?.hidden,
      }));
      assert.equal(afterOffline.microBarMutations, 0, 'Waiter offline transition must NOT teardown/rebuild #reviewMicroBar');
      assert.equal(afterOffline.bannerHidden, true, 'Waiter offline must NOT show superseded banner');
      assert.equal(statSync(leaseFile).mtimeMs, leaseMtimeBefore, 'Waiter exit must NOT rewrite lease.json');

      await page.click('.ProseMirror h1');
      await page.keyboard.type(' SavedOffline');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      assert.ok(readFileSync(docPath, 'utf8').includes('SavedOffline'), 'User must still save cleanly when waiter is offline');

      // Explicit takeover by another session -> transitions to superseded and disables Review Micro-bar actions
      await acquireLease(docPath, { sessionId: 'sess-e2e-takeover', runtime: 'local' });
      await page.waitForSelector('#sessionState.is-superseded');
      await page.waitForSelector('#leaseBanner:not([hidden])');
      const acceptAllDisabled = await page.evaluate(() => Boolean(document.querySelector('#reviewMicroBar #acceptAllBtn')?.disabled));
      assert.equal(acceptAllDisabled, true, 'Superseded takeover must disable Review Micro-bar actions');

      page.off('request', onReq);
    } finally {
      waitAbort.abort();
      if (waitPromise) await waitPromise.catch(() => {});
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Ticket #07: CE-14 cross-mark Cmd+F find/replace, CE-8 multiline codeBlock replace, CE-2 overlap deferral & DOMSerializer delegated interactions', async () => {
    const initial = [
      '# 跨格式检索与代码块替换验收',
      '',
      '核心看板追踪用户**增长**率与留存，示例 Hello foo**bar** and *foo*`bar` world。',
      '',
      'Alpha beta gamma delta epsilon zeta.',
      '',
      '```python',
      'a = 1',
      'def run():',
      '    return a',
      '```',
      '',
      '待升级为结构化提示与待办的段落。',
      '',
    ].join('\n');

    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // 1. CE-14: Cmd+F search & replace across inline mark boundaries (**bold**, *italic*, `code`)
      await page.click('.ProseMirror h1');
      await page.keyboard.press('ControlOrMeta+f');
      await page.waitForSelector('#searchBar:not([hidden])');
      await page.fill('#searchFindInput', '用户增长率');
      await page.waitForFunction(() => document.querySelector('#searchMatchCount')?.textContent?.trim() === '1/1');
      const cnMatchSpanText = await page.evaluate(() => (
        [...document.querySelectorAll('.pm-search-match.is-active')].map((el) => el.textContent).join('')
      ));
      assert.equal(cnMatchSpanText, '用户增长率', 'Cross-bold match must highlight full phrase across mark boundary');

      // Multi-match across bold + italic+code boundaries + Next + Replace
      await page.fill('#searchFindInput', 'foobar');
      await page.waitForFunction(() => document.querySelector('#searchMatchCount')?.textContent?.trim() === '1/2');
      await page.click('#searchNextBtn');
      await page.waitForFunction(() => document.querySelector('#searchMatchCount')?.textContent?.trim() === '2/2');
      await page.click('#searchToggleReplaceBtn');
      await page.waitForSelector('#searchReplaceRow:not([hidden])');
      await page.fill('#searchReplaceInput', 'QUX');
      await page.click('#searchReplaceOneBtn');
      await page.waitForFunction(() => document.querySelector('#searchMatchCount')?.textContent?.trim() === '1/1');
      const afterCrossReplace = await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '');
      assert.ok(afterCrossReplace.includes('QUX'), 'Cross-mark replace must insert replacement cleanly');
      await page.click('#searchCloseBtn');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      // 2. CE-8 (codeBlock multiline replace) + CE-2 (overlapping ranges) + DOMSerializer rich block preview
      await pushSuggestions(docPath, [
        {
          id: 's_ce8_code',
          kind: 'replace',
          source: 'agent',
          exact: 'a = 1',
          replacement: 'a = 1\n# compute **power**\nb = a ** 2',
          reason: '补充平方计算行',
          severity: 'medium',
        },
        {
          id: 's_ce2_first',
          kind: 'replace',
          source: 'agent',
          exact: 'beta gamma',
          replacement: 'BETA GAMMA',
          reason: '首条重叠建议',
          severity: 'low',
        },
        {
          id: 's_ce2_overlap',
          kind: 'replace',
          source: 'agent',
          exact: 'gamma delta',
          replacement: 'GAMMA DELTA',
          reason: '次条重叠建议应兜底到右栏',
          severity: 'low',
        },
        {
          id: 's_domser_rich',
          kind: 'replace',
          source: 'agent',
          exact: '待升级为结构化提示与待办的段落。',
          replacement: '> [!tip] 核心结论\n> 请核查 [官方口径](https://demyth.info) 并勾选：\n\n- [x] 已完成 **DOMSerializer** 校验',
          reason: '验证 DOMSerializer 渲染 Callout 与任务列表',
          severity: 'medium',
        },
      ]);

      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_ce8_code"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_ce2_first"]');
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_domser_rich"]');
      await page.waitForSelector('#suggestionsDrawer:not([hidden]) .unmapped-row[data-suggestion-id="s_ce2_overlap"]');

      const domAudit = await page.evaluate(() => {
        const codeRep = document.querySelector('.cm-pmd-replace[data-suggestion-id="s_ce8_code"]');
        const richBox = document.querySelector('.pm-pmd-stack-ins[data-suggestion-id="s_domser_rich"]');
        const cb = richBox?.querySelector('input[type="checkbox"]');
        const link = richBox?.querySelector('a[href]');
        return {
          codeInsidePre: Boolean(codeRep?.closest('pre')),
          codeInsWhiteSpace: codeRep?.querySelector('.cm-pmd-ins') ? getComputedStyle(codeRep.querySelector('.cm-pmd-ins')).whiteSpace : '',
          codeHasStackedWidget: Boolean(document.querySelector('.pm-pmd-stack-ins[data-suggestion-id="s_ce8_code"]')),
          overlapRenderedInline: Boolean(document.querySelector('.cm-pmd-replace[data-suggestion-id="s_ce2_overlap"]')),
          richCalloutTitle: richBox?.querySelector('.pm-callout-title')?.textContent ?? null,
          richCheckboxDisabled: Boolean(cb && cb.disabled),
          richHasStrong: richBox?.querySelector('strong')?.textContent ?? null,
          richSafeLink: link?.getAttribute('href') ?? null,
          richButtons: richBox?.querySelectorAll('button').length ?? -1,
          richRawLeak: /\*\*|\[!tip\]|- \[x\]/.test(richBox?.textContent ?? ''),
        };
      });

      assert.equal(domAudit.codeInsidePre, true, 'CE-8 multiline codeBlock replace must render inline inside <pre>');
      assert.ok(domAudit.codeInsWhiteSpace === 'pre-wrap' || domAudit.codeInsWhiteSpace === 'pre',
        `CE-8 codeBlock diff must preserve newlines/indentation (expected pre-wrap/pre, got ${domAudit.codeInsWhiteSpace})`);
      assert.equal(domAudit.codeHasStackedWidget, false, 'CE-8 must never render stacked Markdown widget for codeBlock edit');
      assert.equal(domAudit.overlapRenderedInline, false, 'CE-2 overlapping suggestion must NOT render inline over sibling');
      assert.equal(domAudit.richCalloutTitle, '核心结论');
      assert.equal(domAudit.richCheckboxDisabled, true, 'DOMSerializer taskItem checkbox in preview must be disabled');
      assert.equal(domAudit.richHasStrong, 'DOMSerializer');
      assert.equal(domAudit.richSafeLink, 'https://demyth.info');
      assert.equal(domAudit.richButtons, 0);
      assert.equal(domAudit.richRawLeak, false);

      // 3. Hover + drag-copy guard on DOMSerializer stacked preview (single-point container delegation)
      await page.hover('.pm-pmd-stack-ins[data-suggestion-id="s_domser_rich"]');
      await page.waitForFunction(() => (
        document.querySelector('#suggestionPopover')?.hidden === false
        && document.querySelector('#suggestionPopover')?.innerText?.includes('DOMSerializer')
      ));

      const richBoxRect = await page.locator('.pm-pmd-stack-ins[data-suggestion-id="s_domser_rich"] .pm-callout').boundingBox();
      assert.ok(richBoxRect && richBoxRect.width > 30);
      const dragY = richBoxRect.y + richBoxRect.height / 2;
      await page.mouse.move(richBoxRect.x + 12, dragY);
      await page.mouse.down();
      await page.mouse.move(richBoxRect.x + Math.min(richBoxRect.width - 12, 110), dragY, { steps: 6 });
      await page.mouse.up();
      assert.equal(await page.locator('.pm-pmd-stack-ins[data-suggestion-id="s_domser_rich"]').count(), 1, 'Drag-select inside DOMSerializer widget must NOT trigger accept');
      await page.evaluate(() => window.getSelection()?.removeAllRanges());

      // 4. Click green on CE-8 multiline codeBlock replace -> single intact python codeBlock on disk + 1-step Cmd+Z undo!
      await page.click('.cm-pmd-replace[data-suggestion-id="s_ce8_code"] .cm-pmd-ins');
      await page.waitForFunction(() => !document.querySelector('[data-suggestion-id="s_ce8_code"]'));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      const diskAfterCode = readFileSync(docPath, 'utf8');
      assert.ok(
        diskAfterCode.includes('```python\na = 1\n# compute **power**\nb = a ** 2\ndef run():\n    return a\n```'),
        `CE-8 must keep intact python codeBlock with newlines, got:\n${diskAfterCode}`,
      );

      await page.keyboard.press('ControlOrMeta+z');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_ce8_code"]');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      assert.ok(readFileSync(docPath, 'utf8').includes('```python\na = 1\ndef run():\n    return a\n```'));

      // 5. Click green on DOMSerializer stacked preview -> applies callout + taskList cleanly
      await page.click('.pm-pmd-stack-ins[data-suggestion-id="s_domser_rich"]');
      await page.waitForFunction(() => !document.querySelector('[data-suggestion-id="s_domser_rich"]'));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());
      const diskAfterRich = readFileSync(docPath, 'utf8');
      assert.ok(diskAfterRich.includes('> [!tip] 核心结论'));
      assert.ok(diskAfterRich.includes('- [x] 已完成 **DOMSerializer** 校验'));
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('On-demand Mermaid (0 fetch on plain doc, lazy SSE render, DSH sandboxed iframe worker_stdio gzip-base64 + utf8-chunk + retry), 12-lang highlight & native <dialog> lightbox', async () => {
    const md = [
      '# Plain Doc Without Mermaid',
      '',
      '待替换为流程图。',
      '',
      '```js',
      'const total = 42;',
      '```',
      '',
      '```go',
      'func main() { println("hi") }',
      '```',
      '',
      '```rust',
      'fn main() { println!("plain fallback"); }',
      '```',
      '',
      '![示例图](assets/pic.png)',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(md);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets', 'pic.png'), VALID_PNG);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const page = await context.newPage();
    const mermaidRequests = [];
    const pageErrors = [];
    const httpErrors = [];
    const consoleErrors = [];
    page.on('request', (req) => {
      if (req.url().includes('/mermaid.bundle.js')) mermaidRequests.push(req.url());
    });
    page.on('response', (res) => {
      if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.pm-code-wrap');
      await page.waitForFunction(() => {
        const img = document.querySelector('.pm-image-el');
        return Boolean(img && img.complete && img.naturalWidth > 0);
      });

      // 1. Plain doc MUST NOT fetch /mermaid.bundle.js AND relative docImage must trigger 0 spurious 404s
      assert.equal(mermaidRequests.length, 0, 'Non-Mermaid doc must trigger 0 /mermaid.bundle.js requests');
      assert.equal(httpErrors.length, 0, `Cold open with local image must trigger 0 HTTP >=400 responses, got: ${httpErrors.join(', ')}`);
      assert.equal(consoleErrors.length, 0, `Cold open with local image must trigger 0 console errors, got: ${consoleErrors.join(', ')}`);
      // Clicking an atom image node must NOT pop up the text inline formatting toolbar
      await page.locator('.pm-image-el').first().click();
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => Boolean(document.querySelector('#inlineToolbar')?.hidden)), true,
        'Selecting an atom docImage node must keep #inlineToolbar hidden');
      assert.equal(await page.evaluate(() => Boolean(window.PlannersMermaid)), false);

      // 2. 12-lang highlighting works on js & go; unregistered rust falls back cleanly to plain monospace with 0 errors
      const codeAudit = await page.evaluate(() => {
        const wraps = [...document.querySelectorAll('.pm-code-wrap')];
        return wraps.map((w) => ({
          lang: w.querySelector('.pm-code-lang-select')?.value ?? '',
          hljsCount: w.querySelectorAll('.hljs-keyword, .hljs-number, .hljs-string, .hljs-title, .hljs-built_in').length,
          text: w.querySelector('code')?.textContent ?? '',
        }));
      });
      const jsBlock = codeAudit.find((b) => b.lang === 'javascript' || b.lang === 'js');
      const goBlock = codeAudit.find((b) => b.lang === 'go');
      const rustBlock = codeAudit.find((b) => b.lang === 'rust');
      assert.ok(jsBlock && jsBlock.hljsCount > 0, 'js codeBlock should be highlighted');
      assert.ok(goBlock && goBlock.hljsCount > 0, 'go codeBlock should be highlighted');
      assert.ok(rustBlock && rustBlock.hljsCount === 0, 'unregistered rust language must render clean plain text');
      assert.ok(rustBlock.text.includes('plain fallback'));
      assert.equal(pageErrors.length, 0);

      // 3. Native <dialog> lightbox opens via showModal(), zooms, and closes on Escape
      await page.waitForSelector('.pm-image-zoom-btn');
      await page.click('.pm-image-zoom-btn', { force: true });
      const dialogOpen = await page.evaluate(() => {
        const dlg = document.querySelector('dialog.image-viewer');
        return Boolean(dlg && dlg.tagName === 'DIALOG' && dlg.open);
      });
      assert.equal(dialogOpen, true, 'Image lightbox must use native <dialog>.showModal()');
      await page.click('.image-viewer-button[aria-label="放大"]');
      assert.ok((await page.textContent('.image-viewer-scale'))?.includes('%'));
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.querySelector('dialog.image-viewer')?.open === false);

      // 4. Push a Mermaid replace suggestion via SSE -> lazy-loads /mermaid.bundle.js ONCE with zero reload!
      let navCount = 0;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) navCount += 1;
      });
      await pushSuggestions(docPath, [
        {
          id: 's_t08_mermaid',
          kind: 'replace',
          source: 'agent',
          exact: '待替换为流程图。',
          replacement: '```mermaid\nflowchart LR\n  Start --> End\n```',
          reason: '补入流程图',
          severity: 'medium',
        },
      ]);
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_t08_mermaid"] .pm-mermaid-stage svg', { timeout: 10000 });
      assert.equal(mermaidRequests.length, 1, 'Mermaid bundle should be lazily fetched exactly once');
      assert.equal(navCount, 0, 'Lazy Mermaid rendering must not reload the page');

      // Accept the Mermaid suggestion -> live Mermaid block renders SVG without re-fetching bundle
      await page.click('.pm-pmd-stack-ins[data-suggestion-id="s_t08_mermaid"]');
      await page.waitForSelector('.pm-code-wrap.is-mermaid .pm-mermaid-stage svg', { timeout: 10000 });
      assert.equal(mermaidRequests.length, 1, 'Accepting Mermaid suggestion must reuse cached Mermaid singleton');

      // 5. Ticket #05: Sandboxed DSH-style iframe + real worker_stdio (4 MiB OUTPUT_LIMIT) lazy command-channel Mermaid!
      const plainDir = mkdtempSync(join(tmpdir(), 'planners-note-dsh-t05-'));
      const plainDocPath = join(plainDir, 'plain.md');
      writeFileSync(plainDocPath, '# Slim Surface\n\n普通正文段落。\n', 'utf8');
      const cliPath = join(import.meta.dirname, '..', 'scripts', 'planners-note.mjs');
      const siblingBridgePath = join(import.meta.dirname, '..', '..', 'planners-review-core', 'assets', 'review-bridge.js');
      const realReviewBridgeSrc = existsSync(siblingBridgePath) ? readFileSync(siblingBridgePath, 'utf8') : null;

      // Helper: mount real sandboxed DSH-style iframe backed by real worker_stdio with 4 MiB stdout line limit
      const withSandboxedDshIframe = async (targetDocPath, fn) => {
        const built = await buildSurface({ docPath: targetDocPath });
        const surfaceBase = join(plainDir, '.planners-note', built.surface.id.split('/')[1]);
        const worker = spawn(process.execPath, [cliPath, 'command', '--root', plainDir, '--worker-stdio', '--browser'], {
          cwd: join(import.meta.dirname, '..'),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const WORKER_OUTPUT_LIMIT = 4 * 1024 * 1024;
        const pendingReqs = new Map();
        let workerSeq = 0;
        let stdoutBuf = Buffer.alloc(0);
        worker.stdout.on('data', (chunk) => {
          stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
          let nl;
          while ((nl = stdoutBuf.indexOf(0x0a)) !== -1) {
            const lineBuf = stdoutBuf.subarray(0, nl);
            stdoutBuf = stdoutBuf.subarray(nl + 1);
            if (lineBuf.length > WORKER_OUTPUT_LIMIT) {
              for (const p of pendingReqs.values()) p.reject(Error(`worker_stdio line exceeded 4 MiB OUTPUT_LIMIT: ${lineBuf.length}`));
              pendingReqs.clear();
              worker.kill('SIGKILL');
              return;
            }
            const text = lineBuf.toString('utf8').trim();
            if (!text) continue;
            const msg = JSON.parse(text);
            const entry = pendingReqs.get(msg.id);
            if (entry) {
              pendingReqs.delete(msg.id);
              entry.resolve({ receipt: msg.receipt, lineBytes: lineBuf.length });
            }
          }
        });
        const runWorkerCmd = (payload) => new Promise((resolveCmd, rejectCmd) => {
          workerSeq += 1;
          const id = `cmd-${workerSeq}`;
          pendingReqs.set(id, { resolve: resolveCmd, reject: rejectCmd });
          worker.stdin.write(`${JSON.stringify({
            id,
            surface: { file: built.surface_path, base: surfaceBase, projectRoot: plainDir, host: 'dsh' },
            payload,
          })}\n`);
        });

        const mermaidCmdLog = [];
        let failNextMermaid = false;
        const fallbackBridgeScript = `<script>
          (function () {
            var nonce = 'n-' + Math.random().toString(36).slice(2);
            var seq = 0, pending = new Map(), listeners = { changed: [] };
            window.addEventListener('message', function (ev) {
              var d = ev.data;
              if (!d || d.__review !== true || d.nonce !== nonce) return;
              if (d.type === 'result' && pending.has(d.id)) {
                var p = pending.get(d.id); pending.delete(d.id);
                if (d.ok) p.resolve(d.value); else p.reject(new Error(d.error || 'failed'));
              } else if (d.type === 'changed') {
                listeners.changed.forEach(function (fn) { fn(d.payload || {}); });
              }
            });
            window.ReviewBridge = {
              connect: function () {
                return new Promise(function (resolve) {
                  function onInit(ev) {
                    var d = ev.data;
                    if (!d || d.__review !== true || d.type !== 'init' || d.nonce !== nonce) return;
                    window.removeEventListener('message', onInit);
                    var call = function (method, payload) {
                      return new Promise(function (res, rej) {
                        var id = ++seq;
                        pending.set(id, { resolve: res, reject: rej });
                        window.parent.postMessage({ __review: true, nonce: nonce, type: 'call', id: id, method: method, payload: payload }, '*');
                      });
                    };
                    resolve({
                      capabilities: d.capabilities || ['command'],
                      command: function (payload) { return call('command', payload); },
                      asset: function (p) { return Promise.resolve(p); },
                      wake: function (p) { return call('wake', p); },
                      on: function (name, fn) { if (listeners[name]) listeners[name].push(fn); },
                    });
                  }
                  window.addEventListener('message', onInit);
                  window.parent.postMessage({ __review: true, nonce: nonce, type: 'hello' }, '*');
                });
              },
            };
          })();
        </script>`;
        const bridgeTag = realReviewBridgeSrc
          ? `<script>\n${realReviewBridgeSrc.replaceAll('</script', '<\\/script')}\n</script>`
          : fallbackBridgeScript;

        const hostServer = createServer(async (req, res) => {
          const u = new URL(req.url, 'http://127.0.0.1');
          if (u.pathname === '/') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(`<!doctype html><html><body style="margin:0">
              <iframe id="dsh-frame" sandbox="allow-scripts allow-same-origin" src="/review.page" style="width:1200px;height:780px;border:0"></iframe>
              <script>
                const frame = document.getElementById('dsh-frame');
                let childNonce = '';
                const post = (msg) => frame.contentWindow.postMessage(Object.assign({ __review: true, nonce: childNonce }, msg), '*');
                window.__notifyChanged = () => post({ type: 'changed', payload: {} });
                window.addEventListener('message', async (ev) => {
                  if (ev.source !== frame.contentWindow) return;
                  const d = ev.data;
                  if (!d || d.__review !== true) return;
                  if (d.type === 'hello') {
                    childNonce = String(d.nonce || '');
                    post({ type: 'init', capabilities: ['command'], host: 'dsh', surface: { id: 'test', title: 'Test' } });
                    return;
                  }
                  if (d.type !== 'call' || d.nonce !== childNonce) return;
                  if (d.method === 'command') {
                    const r = await fetch('/api/review.command', {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify(d.payload || {}),
                    });
                    const val = await r.json();
                    post({ type: 'result', id: d.id, ok: true, value: val });
                    return;
                  }
                  post({ type: 'result', id: d.id, ok: true, value: { ok: true } });
                });
              </script>
            </body></html>`);
            return;
          }
          if (u.pathname === '/review.page') {
            const surfaceHtml = readFileSync(built.entry_path, 'utf8');
            const injected = surfaceHtml.replace('{{REVIEW_BRIDGE}}', () => bridgeTag);
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(injected);
            return;
          }
          if (u.pathname === '/api/review.command' && req.method === 'POST') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (payload?.route === 'mermaid_bundle' && failNextMermaid) {
              failNextMermaid = false;
              const failReceipt = { ok: false, code: 'transient_error', error: 'simulated transient error' };
              mermaidCmdLog.push({ payload, receipt: failReceipt, lineBytes: 0 });
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(failReceipt));
              return;
            }
            const { receipt, lineBytes } = await runWorkerCmd(payload);
            if (payload?.route === 'mermaid_bundle') {
              mermaidCmdLog.push({ payload, receipt, lineBytes });
            }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(receipt));
            return;
          }
          res.writeHead(404);
          res.end('not found');
        });
        await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
        const hostOrigin = `http://127.0.0.1:${hostServer.address().port}`;
        const dshPage = await context.newPage();
        const dshErrors = [];
        dshPage.on('pageerror', (e) => dshErrors.push(String(e)));
        dshPage.on('console', (m) => { if (m.type() === 'error') dshErrors.push(m.text()); });
        try {
          return await fn({
            built,
            hostOrigin,
            dshPage,
            dshErrors,
            mermaidCmdLog,
            setFailNextMermaid: (v) => { failNextMermaid = v; },
          });
        } finally {
          await dshPage.close();
          await new Promise((r) => hostServer.close(r));
          worker.stdin.end();
          worker.kill('SIGTERM');
        }
      };

      try {
        // 5a. Human types /mermaid inside sandboxed DSH iframe -> lazy gzip-base64 + blob: + revokeObjectURL + 0 reload
        await withSandboxedDshIframe(plainDocPath, async ({ built, hostOrigin, dshPage, dshErrors, mermaidCmdLog }) => {
          assert.equal('mermaid_inlined' in built, false);
          assert.deepEqual(Object.keys(JSON.parse(readFileSync(built.binding_path, 'utf8'))).sort(), ['contract', 'doc']);
          const slimHtml = readFileSync(built.entry_path, 'utf8');
          assert.equal(slimHtml.includes('planners-note-mermaid'), false);
          assert.equal(slimHtml.includes('var PlannersMermaid='), false);
          assert.ok(statSync(built.entry_path).size < 1_200_000, 'Slim DSH HTML must stay < 1.2 MB');

          await dshPage.goto(hostOrigin, { waitUntil: 'domcontentloaded' });
          const frame = dshPage.frameLocator('#dsh-frame');
          await frame.locator('.ProseMirror').waitFor({ state: 'visible', timeout: 10000 });
          await dshPage.evaluate(() => {
            const win = document.getElementById('dsh-frame').contentWindow;
            win.__bootToken = 'dsh-human-no-reload';
            win.__blobLog = { created: [], revoked: [] };
            const origCreate = win.URL.createObjectURL.bind(win.URL);
            const origRevoke = win.URL.revokeObjectURL.bind(win.URL);
            win.URL.createObjectURL = (b) => { const u = origCreate(b); win.__blobLog.created.push(u); return u; };
            win.URL.revokeObjectURL = (u) => { win.__blobLog.revoked.push(u); return origRevoke(u); };
          });
          assert.equal(mermaidCmdLog.length, 0, 'Plain DSH doc must not fetch mermaid_bundle on open');
          const mtimeBefore = statSync(built.entry_path).mtimeMs;

          // Human types /mermaid + Enter
          await frame.locator('.ProseMirror p').last().click();
          await dshPage.keyboard.press('End');
          await dshPage.keyboard.press('Enter');
          await dshPage.keyboard.type('/mermaid');
          await frame.locator('.cm-doc-slash-menu:not([hidden])').waitFor({ state: 'visible', timeout: 5000 });
          await dshPage.keyboard.press('Enter');
          await frame.locator('.pm-code-wrap.is-mermaid .pm-mermaid-stage svg').waitFor({ state: 'visible', timeout: 15000 });

          const humanAudit = await dshPage.evaluate(() => {
            const win = document.getElementById('dsh-frame').contentWindow;
            return {
              bootToken: win.__bootToken,
              hasMermaid: Boolean(win.PlannersMermaid),
              blobLog: win.__blobLog,
              reloadBtnCount: win.document.querySelectorAll('.pm-mermaid-reload-btn').length,
            };
          });
          assert.equal(humanAudit.bootToken, 'dsh-human-no-reload', 'Human /mermaid must not reload DSH iframe');
          assert.equal(humanAudit.hasMermaid, true);
          assert.equal(humanAudit.reloadBtnCount, 0);
          assert.equal(humanAudit.blobLog.created.length, 1);
          assert.deepEqual(humanAudit.blobLog.revoked, humanAudit.blobLog.created, 'blob: URL must be revoked immediately');
          assert.equal(mermaidCmdLog.length, 1);
          assert.equal(mermaidCmdLog[0].receipt.encoding, 'gzip-base64');
          assert.ok(mermaidCmdLog[0].lineBytes < 2 * 1024 * 1024, 'worker_stdio line must be comfortably below 4 MiB');
          assert.equal(statSync(built.entry_path).mtimeMs, mtimeBefore, 'DSH index.html must never be rebuilt');
          assert.deepEqual(dshErrors, []);
        });

        // 5b. Agent pushes Mermaid replace suggestion -> lazy preview + accept in DSH iframe (0 rebuild, 0 reload)
        const agentDocPath = join(plainDir, 'agent-suggest.md');
        writeFileSync(agentDocPath, '# Agent Mermaid\n\n普通正文段落。\n', 'utf8');
        await withSandboxedDshIframe(agentDocPath, async ({ built, hostOrigin, dshPage, dshErrors, mermaidCmdLog }) => {
          await dshPage.goto(hostOrigin, { waitUntil: 'domcontentloaded' });
          const frame = dshPage.frameLocator('#dsh-frame');
          await frame.locator('.ProseMirror').waitFor({ state: 'visible', timeout: 10000 });
          await dshPage.evaluate(() => {
            const win = document.getElementById('dsh-frame').contentWindow;
            win.__bootToken = 'dsh-agent-no-reload';
            win.__blobLog = { created: [], revoked: [] };
            const origCreate = win.URL.createObjectURL.bind(win.URL);
            const origRevoke = win.URL.revokeObjectURL.bind(win.URL);
            win.URL.createObjectURL = (b) => { const u = origCreate(b); win.__blobLog.created.push(u); return u; };
            win.URL.revokeObjectURL = (u) => { win.__blobLog.revoked.push(u); return origRevoke(u); };
          });
          const mtimeBefore = statSync(built.entry_path).mtimeMs;
          const htmlBefore = readFileSync(built.entry_path, 'utf8');

          const payload = JSON.stringify([{
            id: 's_dsh_lazy_mmd',
            kind: 'replace',
            exact: '普通正文段落。',
            replacement: '```mermaid\nflowchart TD\n  Agent --> LazyBlob\n```',
            reason: '命令通道懒加载 Mermaid',
          }]);
          const stdout = execFileSync(process.execPath, [cliPath, 'suggest', agentDocPath, '--json-stdin'], {
            input: payload,
            encoding: 'utf8',
          });
          const receipt = JSON.parse(stdout);
          assert.equal(receipt.ok, true);
          assert.equal('mermaid_upgraded' in receipt, false, 'suggest must not emit mermaid_upgraded');
          assert.equal(statSync(built.entry_path).mtimeMs, mtimeBefore, 'suggest must not rebuild index.html');
          assert.equal(readFileSync(built.entry_path, 'utf8'), htmlBefore);
          assert.deepEqual(Object.keys(JSON.parse(readFileSync(built.binding_path, 'utf8'))).sort(), ['contract', 'doc']);

          // Notify sandboxed iframe via ReviewBridge changed event -> lazy renders suggestion preview SVG!
          await dshPage.evaluate(() => window.__notifyChanged());
          await frame.locator('.pm-pmd-stack-ins[data-suggestion-id="s_dsh_lazy_mmd"] .pm-mermaid-stage svg').waitFor({ state: 'visible', timeout: 15000 });
          assert.equal(mermaidCmdLog.length, 1);

          // Accept suggestion -> live Mermaid block renders SVG reusing cached singleton
          await frame.locator('.pm-pmd-stack-ins[data-suggestion-id="s_dsh_lazy_mmd"]').click();
          await frame.locator('.pm-code-wrap.is-mermaid .pm-mermaid-stage svg').waitFor({ state: 'visible', timeout: 15000 });
          assert.equal(mermaidCmdLog.length, 1, 'Accepting Mermaid suggestion must reuse cached singleton');
          const agentAudit = await dshPage.evaluate(() => {
            const win = document.getElementById('dsh-frame').contentWindow;
            return { bootToken: win.__bootToken, blobLog: win.__blobLog };
          });
          assert.equal(agentAudit.bootToken, 'dsh-agent-no-reload');
          assert.deepEqual(agentAudit.blobLog.revoked, agentAudit.blobLog.created);
          assert.deepEqual(dshErrors, []);
        });

        // 5c. UTF-8 chunked fallback when DecompressionStream is unavailable + transient error retry button
        const chunkDocPath = join(plainDir, 'chunk-retry.md');
        writeFileSync(chunkDocPath, '# Chunk & Retry\n\n```mermaid\nflowchart LR\n  Retry --> Chunked\n```\n', 'utf8');
        await withSandboxedDshIframe(chunkDocPath, async ({ hostOrigin, dshPage, dshErrors, mermaidCmdLog, setFailNextMermaid }) => {
          await dshPage.addInitScript(() => {
            try { Object.defineProperty(window, 'DecompressionStream', { value: undefined, configurable: true }); } catch {}
          });
          setFailNextMermaid(true);
          await dshPage.goto(hostOrigin, { waitUntil: 'domcontentloaded' });
          const frame = dshPage.frameLocator('#dsh-frame');
          await frame.locator('.pm-code-wrap.is-mermaid.is-mermaid-unavailable .pm-mermaid-retry-btn').waitFor({ state: 'visible', timeout: 10000 });
          const failAudit = await dshPage.evaluate(() => {
            const win = document.getElementById('dsh-frame').contentWindow;
            const wrap = win.document.querySelector('.pm-code-wrap.is-mermaid.is-mermaid-unavailable');
            return {
              preVisible: Boolean(wrap?.querySelector('.pm-code-pre')?.getBoundingClientRect().height > 10),
              retryText: wrap?.querySelector('.pm-mermaid-retry-btn')?.textContent?.trim() ?? '',
              reloadBtnCount: win.document.querySelectorAll('.pm-mermaid-reload-btn').length,
            };
          });
          assert.equal(failAudit.preVisible, true, 'Source remains visible & editable on transient load error');
          assert.equal(failAudit.retryText, '重试加载');
          assert.equal(failAudit.reloadBtnCount, 0, 'Obsolete reload button must be gone');

          // Click retry -> falls back to bounded utf8-chunk chunks and renders SVG cleanly!
          await frame.locator('.pm-mermaid-retry-btn').click();
          await frame.locator('.pm-code-wrap.is-mermaid .pm-mermaid-stage svg').waitFor({ state: 'visible', timeout: 15000 });
          const chunkCalls = mermaidCmdLog.filter((c) => c.receipt?.encoding === 'utf8-chunk');
          assert.ok(chunkCalls.length >= 2, `Expected multi-chunk utf8-chunk fallback, got ${chunkCalls.length}`);
          for (const c of chunkCalls) {
            assert.ok(c.lineBytes < 2 * 1024 * 1024, `Each utf8-chunk line must be < 2 MiB, got ${c.lineBytes}`);
          }
          assert.deepEqual(dshErrors, []);
        });
      } finally {
        rmSync(plainDir, { recursive: true, force: true });
      }
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Ticket #08: 300-block incremental caching (0 cursor-move DOM mutations on right drawer / review dock / TOC & responsive typing)', async () => {
    const blocks = [];
    for (let i = 0; i < 300; i += 1) {
      if (i % 30 === 0) blocks.push(`## 章节 ${i / 30 + 1}`);
      else blocks.push(`第 ${i} 段业务分析正文内容，记录核心口径与数据判断 token_${i}。`);
    }
    const { dir, docPath } = makeTempDoc(`${blocks.join('\n\n')}\n`);
    await pushSuggestions(docPath, [
      { id: 's_300_1', kind: 'replace', exact: 'token_40', replacement: 'TOKEN_40', reason: 'r1' },
      { id: 's_300_2', kind: 'replace', exact: 'token_120', replacement: 'TOKEN_120', reason: 'r2' },
      { id: 's_300_3', kind: 'replace', exact: 'token_220', replacement: 'TOKEN_220', reason: 'r3' },
    ]);
    await addNote(docPath, { scope: 'fragment', text: '批注 A', anchor: { exact: 'token_50' } });
    await addNote(docPath, { scope: 'fragment', text: '批注 B', anchor: { exact: 'token_150' } });

    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1400, height: 840 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('#reviewMicroBar:not([hidden])');
      await page.waitForSelector('#notesList .note-row');
      await page.waitForSelector('#toc button.toc-heading');

      // Click into paragraph 5 (away from suggestions) and settle initial render
      await page.locator('.ProseMirror p').nth(4).click();
      await page.waitForTimeout(80);

      // Attach MutationObservers counting childList teardown/rebuilds across UI chrome
      await page.evaluate(() => {
        window.__t08Mutations = { reviewMicroBar: 0, notesList: 0, suggestionsDrawer: 0, tocList: 0 };
        const watch = (id, key) => {
          const el = document.getElementById(id);
          if (!el) return;
          new MutationObserver((records) => {
            for (const r of records) {
              if (r.type === 'childList') window.__t08Mutations[key] += 1;
            }
          }).observe(el, { childList: true, subtree: true });
        };
        watch('reviewMicroBar', 'reviewMicroBar');
        watch('notesList', 'notesList');
        watch('suggestionsDrawer', 'suggestionsDrawer');
        watch('toc', 'tocList');
      });

      // Move cursor 12 times inside the same section -> ZERO childList mutations!
      for (let i = 0; i < 6; i += 1) await page.keyboard.press('ArrowRight');
      for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowDown');
      for (let i = 0; i < 2; i += 1) await page.keyboard.press('ArrowLeft');
      await page.waitForTimeout(80);

      const mutAfterCursor = await page.evaluate(() => ({ ...window.__t08Mutations }));
      assert.equal(mutAfterCursor.reviewMicroBar, 0, 'Cursor moves must not rebuild #reviewMicroBar');
      assert.equal(mutAfterCursor.notesList, 0, 'Cursor moves must not rebuild #notesList');
      assert.equal(mutAfterCursor.suggestionsDrawer, 0, 'Cursor moves must not rebuild #suggestionsDrawer');
      assert.equal(mutAfterCursor.tocList, 0, 'Cursor moves must not rebuild #tocList');

      // Type 15 chars on 300-block doc -> fast response & clean save
      const t0 = Date.now();
      await page.keyboard.type('FAST_TYPING_OK ', { delay: 5 });
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 2000, `Expected responsive 15-char typing on 300-block doc, took ${elapsedMs}ms`);
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty(), undefined, { timeout: 5000 });
      const saved = readFileSync(docPath, 'utf8');
      assert.ok(saved.includes('FAST_TYPING_OK'));
      assert.ok(saved.includes('token_299'));
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Live trial hardening: Cmd+S intercepts native Save Page and flushes save, relative .md link popover preserves href, and server stop surfaces disconnect notice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'planners-note-e2e-livefix-'));
    const docPath = join(dir, 'trial.md');
    writeFileSync(docPath, '# 试跑标题\n\n常用调用：[方法页](brand-strategy-os-and-moat-spectrum.md)。\n\n末尾段落。\n');
    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-livefix', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor), undefined, { timeout: 5000 });
      await page.waitForSelector('.ProseMirror p');

      // 1. Click relative .md link to open popover and hit Enter -> MUST preserve relative path without https://
      await page.locator('.ProseMirror a').first().click();
      await page.waitForSelector('.pm-link-popover:not([hidden])');
      await page.locator('.pm-link-url-input').press('Enter');
      await page.waitForTimeout(150);
      const hrefAfter = await page.locator('.ProseMirror a').first().getAttribute('href');
      assert.equal(hrefAfter, 'brand-strategy-os-and-moat-spectrum.md');

      // 2. Edit paragraph and press Meta+S -> MUST call preventDefault() (no browser Save dialog) and flush save immediately
      await page.locator('.ProseMirror p').last().click();
      await page.keyboard.type('立即保存测试');
      const cmdSPrevented = await page.evaluate(() => {
        const ev = new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      assert.equal(cmdSPrevented, true, 'Cmd+S must call preventDefault() to block browser Save Webpage dialog');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty(), undefined, { timeout: 3000 });
      const diskAfter = readFileSync(docPath, 'utf8');
      assert.ok(diskAfter.includes('立即保存测试'));
      assert.ok(diskAfter.includes('(brand-strategy-os-and-moat-spectrum.md)'), `Relative link corrupted: ${diskAfter}`);
      assert.ok(!diskAfter.includes('https://brand-strategy-os-and-moat-spectrum.md'));

      // 3. When local server stops unexpectedly, SSE error + health probe surfaces #bridgeNotice cleanly
      await srv.close();
      await page.waitForSelector('#bridgeNotice:not([hidden])', { timeout: 6000 });
      const noticeText = await page.locator('#bridgeNotice').textContent();
      assert.ok(noticeText && noticeText.includes('连接'), `Expected disconnect notice, got: ${noticeText}`);
    } finally {
      await context.close();
      await srv.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Dirty-block link title + space/paren path writeback and mixed broken/valid Mermaid standalone HTML export alignment', async () => {
    const initial = [
      '# 导出与链接保真',
      '',
      '查阅 [官网](https://demyth.info "阿祖主页") 与 [战略稿](<docs/Q4 Plan (Final).pdf> "Q4 终稿") 的详情。',
      '',
      '```mermaid',
      'graph TD',
      '  BrokenNode -->',
      '```',
      '',
      '中间分隔段落。',
      '',
      '```mermaid',
      'graph LR',
      '  ValidStart --> ValidFinish',
      '```',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));

      // Wait for first Mermaid block to enter error state and second Mermaid block to render SVG
      await page.waitForSelector('.pm-code-wrap.is-mermaid .pm-mermaid-stage.is-error', { timeout: 10000 });
      await page.waitForSelector('.pm-code-wrap.is-mermaid .pm-mermaid-stage svg', { timeout: 10000 });

      // 1. Trigger standalone HTML export via #exportHtmlBtn download and verify Diagram #2 SVG does NOT shift into Diagram #1
      await page.click('#docMenuToggle');
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.click('#exportHtmlBtn'),
      ]);
      const dlPath = await download.path();
      const exportedHtml = readFileSync(dlPath, 'utf8');
      const brokenIdx = exportedHtml.indexOf('BrokenNode');
      const middleIdx = exportedHtml.indexOf('中间分隔段落');
      const mermaidExportIdx = exportedHtml.indexOf('class="mermaid-export"');
      assert.ok(brokenIdx !== -1, 'Broken Mermaid code block must remain in exported HTML');
      assert.ok(middleIdx !== -1, 'Middle paragraph must be present in exported HTML');
      assert.ok(mermaidExportIdx !== -1, 'Valid Mermaid SVG export container must be present');
      assert.ok(
        brokenIdx < middleIdx && middleIdx < mermaidExportIdx,
        `Valid Mermaid #2 SVG must appear AFTER middle paragraph (not shifted into broken Mermaid #1): broken=${brokenIdx}, middle=${middleIdx}, svg=${mermaidExportIdx}`,
      );

      // 2. Edit the paragraph containing titled + space/paren links and verify dirty-block save preserves titles & <...>
      await page.locator('.ProseMirror p').first().click();
      await page.keyboard.type('补充说明');
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty(), undefined, { timeout: 4000 });
      const savedMd = readFileSync(docPath, 'utf8');
      assert.ok(savedMd.includes('"阿祖主页"'), `Edited paragraph dropped link title "阿祖主页":\n${savedMd}`);
      assert.ok(savedMd.includes('<docs/Q4 Plan (Final).pdf> "Q4 终稿"'), `Edited paragraph corrupted space/paren link or title:\n${savedMd}`);
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Verified flag explicit dismissal immediately extinguishes yellow highlight, badge, right-drawer checklist, and Review Micro-bar via SSE', async () => {
    const cliPath = new URL('../scripts/planners-note.mjs', import.meta.url).pathname;
    const { dir, docPath } = makeTempDoc('# 存疑查证消标\n\n据公开财报，该季度毛利率达到 68.4%，创历史新高。\n');
    await pushSuggestions(docPath, [
      {
        id: 'flag-verified-ok',
        kind: 'flag',
        source: 'editor',
        exact: '毛利率达到 68.4%',
        reason: '请核实 Q3 财报原文毛利率口径',
        detail: '2026 Q3 财报利润表',
      },
    ]);
    const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      await page.goto(srv.baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.cm-pmd-flag[data-suggestion-id="flag-verified-ok"]');
      await page.waitForSelector('#flagChecklist .flag-check-row');

      // Check the flag -> #verifyFlagsBtn appears on Review Micro-bar
      await page.click('.cm-pmd-flag-badge[data-suggestion-id="flag-verified-ok"]');
      await page.waitForSelector('#reviewMicroBar:not([hidden]) #verifyFlagsBtn');
      await page.click('#reviewMicroBar #verifyFlagsBtn');
      await page.waitForFunction(async () => {
        const res = await fetch('/api/tasks').then((r) => r.json());
        return res.tasks.some((tk) => tk.kind === 'flag_verify' && tk.status === 'pending');
      });

      // Agent verifies fact is accurate and runs `planners-note suggest <docPath> --dismiss flag-verified-ok`
      execFileSync(process.execPath, [cliPath, 'suggest', docPath, '--dismiss', 'flag-verified-ok'], {
        encoding: 'utf8',
      });

      // Live SSE update immediately extinguishes inline yellow highlight, badge, right-drawer checklist, and Review Micro-bar
      await page.waitForFunction(() => (
        !document.querySelector('.cm-pmd-flag[data-suggestion-id="flag-verified-ok"]')
        && !document.querySelector('.cm-pmd-flag-badge[data-suggestion-id="flag-verified-ok"]')
        && !document.querySelector('#flagChecklist')
        && Boolean(document.querySelector('#reviewMicroBar')?.hidden)
      ), undefined, { timeout: 4000 });
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Ticket #06: neutral flag detail hover/drawer copy & quiet locked-task recovery UI (task_release / task_cancel + Session Lease guard)', async () => {
    const initial = [
      '# 协议无关标记与卡死任务恢复',
      '',
      '本季度核心转化率为 42.5%，同时区域样本量达到 1200 例。',
      '',
      '第二段用于验证多条关联批注在解锁与退回草稿时完整保留原文。',
      '',
    ].join('\n');
    const { dir, docPath } = makeTempDoc(initial);
    await pushSuggestions(docPath, [
      {
        id: 'flag-with-detail',
        kind: 'flag',
        source: 'legal-review',
        exact: '核心转化率为 42.5%',
        reason: '需确认口径来源',
        detail: '对照最新季报附注',
      },
      {
        id: 'flag-empty-meta',
        kind: 'flag',
        source: 'general',
        exact: '区域样本量达到 1200 例',
        reason: '',
        detail: '',
      },
    ]);
    const n1 = await addNote(docPath, { text: '第一条关键批注内容', anchor: { exact: '核心转化率为 42.5%' } });
    const n2 = await addNote(docPath, { text: '第二条关键批注内容', anchor: { exact: '第二段用于验证多条关联批注在解锁与退回草稿时完整保留原文。' } });

    const srv = await startServer({ docPath, port: 0, sessionId: 'sess-t06-owner', idleExitGraceMs: 0 });
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();

    const recoveryApiCalls = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/task/')) {
        recoveryApiCalls.push(new URL(req.url()).pathname);
      }
    });

    try {
      await page.goto(srv.url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('.cm-pmd-flag[data-suggestion-id="flag-with-detail"]');
      await page.waitForSelector('#flagChecklist .flag-check-row[data-suggestion-id="flag-with-detail"]');
      await page.waitForSelector('#flagChecklist .flag-check-row[data-suggestion-id="flag-empty-meta"]');

      // 1. Neutral flag hover popover & right-drawer checklist (ZERO hardcoded "核查方向：")
      await page.hover('.cm-pmd-flag[data-suggestion-id="flag-with-detail"]');
      const detailPop = await page.evaluate(() => ({
        hidden: document.querySelector('#suggestionPopover')?.hidden,
        text: document.querySelector('#suggestionPopover')?.innerText ?? '',
      }));
      assert.equal(detailPop.hidden, false);
      assert.equal(detailPop.text, '需确认口径来源\n对照最新季报附注');
      assert.equal(detailPop.text.includes('核查方向'), false);

      await page.hover('.cm-pmd-flag[data-suggestion-id="flag-empty-meta"]');
      const emptyPop = await page.evaluate(() => ({
        hidden: document.querySelector('#suggestionPopover')?.hidden,
        text: document.querySelector('#suggestionPopover')?.innerText ?? '',
      }));
      assert.equal(emptyPop.hidden, false);
      assert.equal(emptyPop.text, '已标记，点击勾选回流跟进');
      assert.equal(emptyPop.text.includes('核查方向'), false);

      const drawerCopy = await page.evaluate(() => {
        const detailMeta = document.querySelector('#flagChecklist .flag-check-row[data-suggestion-id="flag-with-detail"] .flag-check-meta')?.textContent?.trim();
        const emptyMeta = document.querySelector('#flagChecklist .flag-check-row[data-suggestion-id="flag-empty-meta"] .flag-check-meta')?.textContent?.trim();
        const drawerText = document.querySelector('#suggestionsDrawer')?.textContent ?? '';
        const badgeTitle = document.querySelector('.cm-pmd-flag-badge[data-suggestion-id="flag-empty-meta"]')?.getAttribute('title') ?? '';
        return { detailMeta, emptyMeta, drawerText, badgeTitle };
      });
      assert.equal(drawerCopy.detailMeta, '需确认口径来源 · 对照最新季报附注');
      assert.equal(drawerCopy.emptyMeta, '待跟进');
      assert.equal(drawerCopy.drawerText.includes('核查方向'), false);
      assert.equal(drawerCopy.badgeTitle, '已标记，点击勾选回流跟进');

      // 2. Submit both notes and claim the task -> both rows become locked ("处理中") with quiet hover-only recovery control
      await page.click('#notesSubmit');
      await page.waitForFunction(() => {
        const rows = [...document.querySelectorAll('#notesList .note-row:not(.note-draft):not(.is-handled)')];
        return rows.length === 2 && rows.every((r) => r.textContent.includes('已派发'));
      });
      const taken1 = await takeNextTask(docPath);
      assert.equal(taken1.task?.status, 'claimed');

      await page.waitForFunction((ids) => ids.every((id) => {
        const row = document.querySelector(`#notesList .note-row[data-note-id="${id}"]`);
        return Boolean(
          row
          && row.classList.contains('is-locked')
          && row.textContent.includes('处理中')
          && row.querySelectorAll('.note-edit-btn, .note-reopen-btn, .note-delete-btn').length === 0
          && row.querySelectorAll('.note-recovery-toggle').length === 1,
        );
      }), [n1.note.id, n2.note.id]);

      // Quiet at rest: recovery toggle lives inside hover-revealed .note-row-actions (opacity 0 until hover/focus)
      const quietAtRest = await page.evaluate((id) => {
        const row = document.querySelector(`#notesList .note-row[data-note-id="${id}"]`);
        const actions = row?.querySelector('.note-row-actions');
        return {
          actionsOpacity: actions ? getComputedStyle(actions).opacity : null,
          barCount: row?.querySelectorAll('.note-recovery-bar').length ?? 0,
        };
      }, n1.note.id);
      assert.equal(quietAtRest.actionsOpacity, '0', 'Locked-task recovery toggle must remain visually quiet at rest');
      assert.equal(quietAtRest.barCount, 0, 'Recovery actions strip must stay collapsed until user clicks toggle');

      // Open quiet recovery strip -> Esc closes it cleanly
      const row1 = page.locator(`#notesList .note-row[data-note-id="${n1.note.id}"]`);
      await row1.hover();
      await row1.locator('.note-recovery-toggle').click();
      await page.waitForSelector(`#notesList .note-row[data-note-id="${n1.note.id}"] .note-recovery-bar`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('#notesList .note-recovery-bar'));

      // 3. Click "解锁待处理" (`task_release`) -> unlocks task back to pending & unlocks BOTH linked notes with zero text loss!
      recoveryApiCalls.length = 0;
      await row1.hover();
      await row1.locator('.note-recovery-toggle').click();
      await page.waitForSelector(`#notesList .note-row[data-note-id="${n1.note.id}"] .note-recovery-release`);
      await row1.locator('.note-recovery-release').click();

      await page.waitForFunction((ids) => ids.every((id) => {
        const row = document.querySelector(`#notesList .note-row[data-note-id="${id}"]`);
        return Boolean(
          row
          && !row.classList.contains('is-locked')
          && row.textContent.includes('已派发')
          && row.querySelectorAll('.note-reopen-btn').length === 1,
        );
      }), [n1.note.id, n2.note.id]);

      assert.deepEqual(recoveryApiCalls, ['/api/task/release']);
      const releasedTask = (await listTasks(docPath)).tasks.find((tk) => tk.id === taken1.task.id);
      assert.equal(releasedTask?.status, 'pending');
      const notesAfterRelease = (await listNotes(docPath)).notes;
      assert.deepEqual(notesAfterRelease.map((n) => n.text), ['第一条关键批注内容', '第二条关键批注内容']);

      // 4. Re-claim the task -> click "退回草稿" (`task_cancel`) -> cancels task & reverts BOTH linked notes to draft with 100% text preserved!
      const taken2 = await takeNextTask(docPath);
      assert.equal(taken2.task?.status, 'claimed');
      await page.waitForSelector(`#notesList .note-row.is-locked[data-note-id="${n1.note.id}"] .note-recovery-toggle`);

      recoveryApiCalls.length = 0;
      await row1.hover();
      await row1.locator('.note-recovery-toggle').click();
      await page.waitForSelector(`#notesList .note-row[data-note-id="${n1.note.id}"] .note-recovery-cancel`);
      await row1.locator('.note-recovery-cancel').click();

      await page.waitForFunction((ids) => (
        ids.every((id) => {
          const row = document.querySelector(`#notesList .note-row[data-note-id="${id}"]`);
          return Boolean(
            row
            && !row.classList.contains('is-locked')
            && !row.textContent.includes('处理中')
            && !row.textContent.includes('已派发'),
          );
        })
        && document.querySelector('#notesSubmit')?.textContent?.includes('(2)')
        && document.querySelector('#notesSubmit')?.disabled === false
      ), [n1.note.id, n2.note.id]);

      assert.deepEqual(recoveryApiCalls, ['/api/task/cancel']);
      const cancelledTask = (await listTasks(docPath, { includeAll: true })).tasks.find((tk) => tk.id === taken2.task.id);
      assert.equal(cancelledTask?.status, 'cancelled');
      const notesAfterCancel = (await listNotes(docPath)).notes;
      assert.deepEqual(notesAfterCancel.map((n) => n.status), ['draft', 'draft']);
      assert.deepEqual(notesAfterCancel.map((n) => n.task_id), [null, null]);
      assert.deepEqual(notesAfterCancel.map((n) => n.text), ['第一条关键批注内容', '第二条关键批注内容']);

      // 5. Active Session Lease guard: when superseded, locked-task recovery control is disabled and blocked
      await page.click('#notesSubmit');
      await page.waitForFunction((id) => (
        document.querySelector(`#notesList .note-row[data-note-id="${id}"]`)?.textContent?.includes('已派发')
      ), n1.note.id);
      const taken3 = await takeNextTask(docPath);
      assert.equal(taken3.task?.status, 'claimed');
      await page.waitForSelector(`#notesList .note-row.is-locked[data-note-id="${n1.note.id}"] .note-recovery-toggle`);

      await acquireLease(docPath, { sessionId: 'sess-t06-takeover', runtime: 'local' });
      await page.waitForSelector('#sessionState.is-superseded');
      const recoveryDisabled = await page.evaluate((id) => {
        const btn = document.querySelector(`#notesList .note-row[data-note-id="${id}"] .note-recovery-toggle`);
        return Boolean(btn?.disabled);
      }, n1.note.id);
      assert.equal(recoveryDisabled, true, 'Superseded session must disable locked-task recovery toggle');
    } finally {
      await context.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
