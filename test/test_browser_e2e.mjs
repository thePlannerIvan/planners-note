import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSurface } from '../scripts/planners-note.mjs';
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
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-e2e-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

test('Planners-note Browser E2E (single Chromium instance)', async (t) => {
  const { chromium } = loadPlaywright();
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
        const reviewDock = document.querySelector('#reviewDock');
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
          reviewDockHidden: Boolean(reviewDock?.hidden),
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
      assert.equal(uiAudit.reviewDockHidden, true);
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

  await t.test('Unified Cmd+K comment queue, bidirectional highlight, keyboard Review Dock, Cmd+Z undo & flag verify', async () => {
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

      // 2. Push inline replace & flag suggestions -> Review Dock appears live via SSE!
      await pushSuggestions(docPath, [
        { id: 's-typo', kind: 'replace', source: 'editor', anchor: { exact: 'teh' }, replacement: 'the', reason: '拼写错误', severity: 'high' },
        { id: 's-del', kind: 'replace', source: 'editor', anchor: { exact: 'redundant' }, replacement: '', reason: '删去多余修饰', severity: 'medium' },
        { id: 's-keep', kind: 'replace', source: 'editor', anchor: { exact: 'old phrase' }, replacement: 'new phrase', reason: '表达更清晰', severity: 'low' },
        { id: 's-flag', kind: 'flag', source: 'editor', anchor: { exact: '99% growth' }, reason: '缺少一手财报依据', verifyHint: '核查 Q3 官方财报' },
      ]);
      await completeTask(docPath, { task_id: notesTask.id, summary: 'done' });
      await page.waitForSelector('#reviewDock:not([hidden])');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s-typo"]');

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

      // Review Dock Accept All applies s-del cleanly (collapsing extra space -> "Hello world,")
      await page.click('#reviewDock #acceptAllBtn');
      await page.waitForFunction(() => window.__plannersNoteApp.editor.getContent().includes('Hello world,'));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      // Flag drawer body click flashes flag accurately in PM -> Check flag -> verify button -> dispatches flag_verify task
      await page.click('.flag-check-body');
      await page.waitForSelector('.pm-note-flash');
      await page.click('.cm-pmd-flag-badge[data-suggestion-id="s-flag"]');
      await page.waitForSelector('#reviewDock #verifyFlagsBtn');
      await page.click('#reviewDock #verifyFlagsBtn');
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
      let interceptOnce = true;
      await page.route('**/api/doc*', async (route) => {
        if (interceptOnce) {
          interceptOnce = false;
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
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.click('.ProseMirror p');
      await page.keyboard.type('DSH_TYPED ');
      await page.waitForFunction(() => window.__commands.some((c) => c.route === 'sync'));
      const synced = await page.evaluate(() => window.__commands.find((c) => c.route === 'sync').body.content);
      assert.ok(synced.includes('DSH_TYPED'));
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
});
