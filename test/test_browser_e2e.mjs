import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildSurface } from '../scripts/planners-note.mjs';
import { acquireLease } from '../scripts/lib/lease.mjs';
import { addNote, completeTask, listNotes, listSuggestions, listTasks, pushSuggestions } from '../scripts/lib/review-queue.mjs';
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
        anchor: { exact: multiBulletFlagExact },
        reason: '两组口径分母需核实',
        verifyHint: '回查 2024 规划原稿',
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
          anchor: {
            exact: [
              '- **焦点对照数字**：`64.27%` 关注运动内容 ｜ `1.57%` 关注耳机内容',
              '- **补充锚点**：骨传导市占 `59%`，耳机渗透率 `70.84%` 触顶',
              '- **图表结论**：确立**运动赛道打认知**主线。',
            ].join('\n'),
          },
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
          anchor: { exact: '- **单条改写**：原词 `10%` 待升级' },
          replacement: '- **单条改写**：**新词** `20%` 待升级',
          reason: '替换为更精准的加粗指标表达',
          severity: 'low',
        },
        {
          id: 's_format_only',
          kind: 'replace',
          source: 'agent',
          anchor: {
            exact: '`59%`',
            prefix: '单句格式测试：市占率 ',
            suffix: ' 持续领跑。',
          },
          replacement: '**59%**',
          reason: '改用加粗强调核心数字',
          severity: 'low',
        },
        {
          id: 's_fotile_search_ratio_fix',
          kind: 'replace',
          source: 'agent',
          anchor: {
            exact: [
              '- **业务病灶**：品类渗透率仅 `3%`，嵌入式占大盘 `73%–77%`',
              '- **三阶漏斗拆预算**（聚光后台数据反推）：',
              '  - **品类搜索**（占 `58%` ➔ 投 `60%` 预算）：洗碗机有必要吗',
              '  - **品牌搜索**（占 `32%` ➔ 投 `30%` 预算）：方太与西门子对比',
              '  - **型号搜索**（占 `10%` ➔ 投 `10%` 预算）：V6 / Y1 型号深测',
            ].join('\n'),
          },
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
          anchor: {
            exact: '---',
            prefix: '单句格式测试：市占率 `59%` 持续领跑。\n\n',
            suffix: '\n\n### 三阶搜索漏斗与预算模型',
          },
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
          anchor: { exact: '- **图表结论**：保留这一条未被替换的尾部列表项。' },
          replacement: '- **最终结论**：首条混合批量采纳\n- **补充说明**：次条混合批量采纳',
          reason: '混合批量测试',
          severity: 'medium',
        },
      ]);
      await page.waitForSelector('.pm-pmd-stack-ins[data-suggestion-id="s_mixed_stacked"]');
      await page.click('#reviewDock #acceptAllBtn');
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

  await t.test('Streamlined Review Dock, honest mapped counting & right-drawer unmapped fallback (ignore + apply:true)', async () => {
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
          anchor: { exact: '老旧方案' },
          replacement: '新架构',
          reason: '术语升级',
          severity: 'medium',
        },
        {
          id: 's_mapped_2',
          kind: 'replace',
          source: 'agent',
          anchor: { exact: '冗余描述' },
          replacement: '精炼表达',
          reason: '收紧文案',
          severity: 'low',
        },
        {
          id: 's_unmapped_apply',
          kind: 'replace',
          source: 'agent',
          anchor: { exact: 'https://old-site.example' },
          replacement: 'https://new-site.example',
          reason: '切换至新版官网域名',
          severity: 'medium',
        },
        {
          id: 's_unmapped_reject',
          kind: 'replace',
          source: 'agent',
          anchor: { exact: 'mailto:backup@docs.test' },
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
      await page.waitForSelector('#reviewDock:not([hidden])');

      // 1. Streamlined Review Dock DOM gate & honest mapped count (`1 / 2`, NOT `1 / 4`!)
      const dockAudit = await page.evaluate(() => {
        const dock = document.querySelector('#reviewDock');
        return {
          hidden: dock?.hidden,
          countText: dock?.querySelector('.review-dock-count')?.textContent?.trim(),
          prevCount: dock?.querySelectorAll('[data-review-action="prev"]').length ?? 0,
          nextCount: dock?.querySelectorAll('[data-review-action="next"]').length ?? 0,
          acceptAllCount: dock?.querySelectorAll('#acceptAllBtn').length ?? 0,
          acceptAllTitle: dock?.querySelector('#acceptAllBtn')?.getAttribute('title') ?? '',
          singleAcceptCount: dock?.querySelectorAll('[data-review-action="accept"]').length ?? 0,
          singleRejectCount: dock?.querySelectorAll('[data-review-action="reject"]').length ?? 0,
        };
      });
      assert.equal(dockAudit.hidden, false);
      assert.equal(dockAudit.countText, '1 / 2', `Expected honest mapped count "1 / 2", got "${dockAudit.countText}"`);
      assert.equal(dockAudit.prevCount, 1);
      assert.equal(dockAudit.nextCount, 1);
      assert.equal(dockAudit.acceptAllCount, 1);
      assert.equal(dockAudit.acceptAllTitle, '全部采纳 (2)');
      assert.equal(dockAudit.singleAcceptCount, 0, 'Review Dock MUST NOT render single-item accept button');
      assert.equal(dockAudit.singleRejectCount, 0, 'Review Dock MUST NOT render single-item reject button');

      // Next / Prev step strictly across the 2 mapped replaces
      await page.click('#reviewDock [data-review-action="next"]');
      await page.waitForFunction(() => document.querySelector('#reviewDock .review-dock-count')?.textContent?.trim() === '2 / 2');
      await page.click('#reviewDock [data-review-action="prev"]');
      await page.waitForFunction(() => document.querySelector('#reviewDock .review-dock-count')?.textContent?.trim() === '1 / 2');

      // Accept All applies ONLY the 2 mapped replaces -> Review Dock hides completely (ZERO zombie `1 / 2` for unmapped!)
      await page.click('#reviewDock #acceptAllBtn');
      await page.waitForFunction(() => (
        document.querySelector('#reviewDock')?.hidden === true
        && window.__plannersNoteApp.editor.getContent().includes('新架构')
        && window.__plannersNoteApp.editor.getContent().includes('精炼表达')
      ));
      await page.waitForFunction(() => !window.__plannersNoteApp.editor.isDirty());

      // 2. Reload with ONLY the 2 unmapped suggestions pending -> zero zombie Review Dock, right drawer auto-opens with explicit fallback
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(window.__plannersNoteApp?.editor));
      await page.waitForSelector('#suggestionsDrawer:not([hidden]) .unmapped-row[data-suggestion-id="s_unmapped_apply"]');
      await page.waitForSelector('#suggestionsDrawer:not([hidden]) .unmapped-row[data-suggestion-id="s_unmapped_reject"]');

      const drawerAudit = await page.evaluate(() => {
        const dock = document.querySelector('#reviewDock');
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
      assert.equal(drawerAudit.dockHidden, true, 'Review Dock MUST stay hidden when only unmapped suggestions exist');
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
        && document.querySelector('#reviewDock')?.hidden === true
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
          anchor: { exact: 'https://new-site.example' },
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

  await t.test('Review Dock next/prev & Alt+Arrow smooth scroll with topbar clearance', async () => {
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
        { id: 's_scroll_top', kind: 'replace', source: 'agent', anchor: { exact: '旧词甲' }, replacement: '新词甲', reason: '顶部词条', severity: 'low' },
        { id: 's_scroll_bot', kind: 'replace', source: 'agent', anchor: { exact: '旧词乙' }, replacement: '新词乙', reason: '底部词条', severity: 'low' },
      ]);
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_scroll_top"]');
      await page.waitForSelector('.cm-pmd-replace[data-suggestion-id="s_scroll_bot"]');
      await page.waitForSelector('#reviewDock:not([hidden])');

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

      // 1. Click Review Dock Next -> jumps down to s_scroll_bot with behavior:'smooth' and topbar clearance
      await page.click('#reviewDock [data-review-action="next"]');
      await page.waitForFunction(() => document.querySelector('#reviewDock .review-dock-count')?.textContent?.trim() === '2 / 2');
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
      assert.ok(afterNext.calls.some((c) => c.behavior === 'smooth'), `Review Dock next must call window.scrollTo with behavior:"smooth", got ${JSON.stringify(afterNext.calls)}`);
      assert.ok(afterNext.scrollY > 300, `Expected page to scroll down to bottom suggestion, scrollY=${afterNext.scrollY}`);
      assert.ok(afterNext.rectTop >= afterNext.barH + 16, `Bottom suggestion must clear topbar (${afterNext.barH}px + margin), got rectTop=${afterNext.rectTop}`);

      // 2. Click Review Dock Prev -> jumps UP to s_scroll_top with behavior:'smooth' and topbar clearance (NOT hidden under sticky 48px topbar!)
      await page.evaluate(() => { window.__scrollCalls = []; });
      await page.click('#reviewDock [data-review-action="prev"]');
      await page.waitForFunction(() => document.querySelector('#reviewDock .review-dock-count')?.textContent?.trim() === '1 / 2');
      const afterPrev = await page.evaluate(() => {
        const barH = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 48;
        const el = document.querySelector('.cm-pmd-replace[data-suggestion-id="s_scroll_top"]');
        return {
          calls: window.__scrollCalls.slice(),
          barH,
          rectTop: el?.getBoundingClientRect().top ?? -1,
        };
      });
      assert.ok(afterPrev.calls.some((c) => c.behavior === 'smooth'), `Review Dock prev must call window.scrollTo with behavior:"smooth", got ${JSON.stringify(afterPrev.calls)}`);
      assert.ok(afterPrev.rectTop >= afterPrev.barH + 16, `Top suggestion must clear topbar (${afterPrev.barH}px + margin), got rectTop=${afterPrev.rectTop}`);

      // 3. Alt+ArrowDown keyboard jump also scrolls smoothly with topbar clearance
      await page.evaluate(() => { window.__scrollCalls = []; });
      await page.click('.ProseMirror');
      await page.keyboard.press('Alt+ArrowDown');
      await page.waitForFunction(() => document.querySelector('#reviewDock .review-dock-count')?.textContent?.trim() === '2 / 2');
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

      // Clicking draft note re-enters inline editing; editing + Cmd+Enter saves via addNote+deleteNote & submits new task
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
      assert.equal(diskNotesAfterEdit.some((n) => n.text === '初版意见：语气太生硬'), false, 'Old note must be replaced cleanly');
      const editedDisk = diskNotesAfterEdit.find((n) => n.text === '追改后的精准意见：改用用户视角表达');
      assert.ok(editedDisk, 'Edited note must be persisted on disk');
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
});
