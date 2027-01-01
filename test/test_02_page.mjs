import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSurface, pushSuggestions, startServer } from '../scripts/api.mjs';
import { openNote } from './lib/browser.mjs';

test('B1: the title owns the document menu and both rails leave the same writing column', async t => {
  const note = await openNote(t, '# 从街上往里看\n\n## 空椅子\n\n' + '街角咖啡店只留下一把空椅子。'.repeat(8) + '\n');
  if (!note) return;
  const { page } = note;
  const measure = () => page.evaluate(() => {
    const dimensions = tag => {
      const node = document.querySelector('.ProseMirror ' + tag);
      const { fontSize, lineHeight } = getComputedStyle(node);
      return [parseFloat(fontSize), Math.round(parseFloat(lineHeight))];
    };
    const p = document.querySelector('.ProseMirror p');
    const { x, width, height } = p.getBoundingClientRect();
    return { p: dimensions('p'), h1: dimensions('h1'), h2: dimensions('h2'), x, width, height };
  });
  const first = await measure();
  assert.deepEqual(first.p, [17, 32]);
  assert.deepEqual(first.h1, [32, 40]);
  assert.deepEqual(first.h2, [22, 32]);
  assert.equal(first.width, 680);
  assert.equal(first.x, 380);
  const title = page.getByRole('button', { name: /doc\.md/ });
  await title.click({ timeout: 3000 });
  await page.getByRole('button', { name: '版本历史' }).waitFor();
  await page.keyboard.press('Escape');
  for (const name of ['收起目录', '展开批注', '展开目录', '收起批注']) {
    await page.getByRole('button', { name, exact: true }).click();
    assert.deepEqual(await measure(), first, name);
  }
});

test('B1: responsive margins, exclusive drawers, focus return and no overflow across themes', async t => {
  const note = await openNote(t, '# 文章\n\n正文。\n', { context: { reducedMotion: 'reduce' } });
  if (!note) return;
  await verifyMargins(note.page);
});

test('B1: a command-only sidebar keeps both theme layouts and reports an unavailable wake channel', async t => {
  const note = await openNote(t, '# 文章\n\n正文。\n');
  if (!note) return;
  const { browser, docPath, srv } = note;
  const surface = await buildSurface({ docPath, acquireLease: false });
  const page = await browser.newPage({ reducedMotion: 'reduce', hasTouch: true });
  const doc = await (await fetch(srv.baseUrl + '/api/doc')).json();
  const bridge = `<script>
    window.__REVIEW_BASE__ = 'http://localhost';
    window.ReviewBridge = { connect: async () => ({
      capabilities: ['command'], command: async () => (${JSON.stringify(doc)}),
    }) };
  </script>`;
  await page.setContent(readFileSync(surface.entry_path, 'utf8').replace('{{REVIEW_BRIDGE}}', bridge));
  await verifyMargins(page, true);
  await page.getByRole('button', { name: /连接状态/ }).click();
  const details = page.getByRole('region', { name: '连接详情' });
  assert.match(await details.innerText(), /离线|暂不可用/);
});

async function verifyMargins(page, sidebar = false) {
  page.setDefaultTimeout(5000);
  const widths = [320, 390, 599, 600, 768, 839, 840, 1024, 1199, 1200, 1280, 1440];
  for (const colorScheme of ['light', 'dark']) {
    if (sidebar) {
      await page.locator('body').evaluate((el, scheme) => {
        el.toggleAttribute('data-ds-light-theme', scheme === 'light');
        el.toggleAttribute('data-ds-dark-theme', scheme === 'dark');
      }, colorScheme);
    } else {
      await page.emulateMedia({ colorScheme });
      await page.waitForFunction(scheme => matchMedia('(prefers-color-scheme: ' + scheme + ')').matches, colorScheme);
    }
    await page.getByRole('main').waitFor();
    assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor),
      colorScheme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(21, 21, 23)');
    for (const width of widths) {
      await page.setViewportSize({ width, height: 720 });
      const paper = page.getByRole('main');
      const drawer = page.getByRole('dialog');
      const toc = page.getByRole('button', { name: /目录$/ });
      const notes = page.getByRole('button', { name: /^(展开|收起)批注$/ });
      if (width < 1200) {
        await page.getByRole('button', { name: '展开目录' }).waitFor();
        await toc.click();
        await drawer.filter({ hasText: '目录' }).waitFor();
        await notes.click();
        await drawer.filter({ hasText: '批注' }).waitFor();
        assert.equal(await drawer.count(), 1);
        await page.keyboard.press('Escape');
        await drawer.waitFor({ state: 'hidden' });
        assert.equal(await notes.evaluate(e => e === document.activeElement), true);
        await toc.click();
        await page.mouse.click(width - 4, 128);
        await drawer.waitFor({ state: 'hidden' });
      } else {
        await page.getByRole('button', { name: '收起目录' }).waitFor();
      }
      const box = await paper.boundingBox();
      const margin = width < 600 ? 16 : width < 840 ? 32 : 48;
      assert.ok(box.x >= margin && box.width <= 680 && box.width >= Math.min(640, width - margin * 2), JSON.stringify({ width, box }));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    }
  }
}

test('B1: solo writing preserves the column, paragraph focus, caret and previous rails', async t => {
  const note = await openNote(t, '# 标题\n\n第一行\n\n下一行\n');
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(2500);
  const button = name => page.getByRole('button', { name });
  const title = button(/doc\.md/);
  const active = page.getByText('第一行', { exact: true });
  await button('展开批注').click();
  await active.click();
  await page.keyboard.press('End');
  await title.click();
  await button('聚焦当前段').click();
  await button('专注写作').click();
  assert.equal(await button(/收起(目录|批注)/).count(), 0);
  assert.equal((await active.boundingBox()).width, 680);
  await page.keyboard.insertText('。');
  await page.getByText('第一行。').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await button(/收起(目录|批注)/).count(), 2);
  await title.click();
  assert.equal(await button('聚焦当前段').getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Shift+f');
  await title.click();
  await button('退出专注').click();
  assert.equal(await button(/收起(目录|批注)/).count(), 2);
});

test('B8: offline listener permits saves, service loss keeps an unsaved warning until retry', async t => {
  const note = await openNote(t, '第一稿\n', { server: { sessionId: 'reviewer' } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(3000);
  const status = page.getByRole('button', { name: /连接状态/ });
  const details = page.getByRole('region', { name: '连接详情' });
  const edit = async text => {
    await page.getByRole('main').locator('p').click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(text);
  };
  await edit('。');
  await status.click();
  await details.getByText('已自动保存').waitFor();
  assert.match(await details.innerText(), /reviewer/);
  assert.match(await details.innerText(), /离线/);
  assert.equal(readFileSync(docPath, 'utf8').trim(), '第一稿。');
  await page.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });
  assert.ok(await status.evaluate(el => el === document.activeElement));
  await page.context().setOffline(true);
  await edit('再写。');
  const alert = page.getByRole('alert').filter({ hasText: /未保存/ });
  await alert.waitFor();
  assert.equal(readFileSync(docPath, 'utf8').trim(), '第一稿。');
  await status.click();
  await details.getByText(/未保存/).waitFor();
  await page.keyboard.press('Escape');
  await page.context().setOffline(false);
  await page.keyboard.press('Control+s');
  await alert.waitFor({ state: 'hidden' });
  assert.equal(readFileSync(docPath, 'utf8').trim(), '第一稿。再写。');
});

test('B1: review stays at lower right and yields to a keyboard drawer, touch controls fit 320px', async t => {
  const note = await openNote(t, '# 目录定位\n\n原稿。\n', {
    prepare: path => pushSuggestions(path, [{ id: 'r', exact: '原稿', replacement: '改稿' }]),
    context: { hasTouch: true, reducedMotion: 'reduce' },
  });
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(3000);
  const button = name => page.getByRole('button', { name });
  const review = page.getByRole('toolbar', { name: '审阅控制' });
  const rect = await review.boundingBox();
  assert.equal(rect.x + rect.width, 1440 - 24);
  assert.equal(rect.y + rect.height, 900 - 16);
  await page.setViewportSize({ width: 320, height: 620 });
  const assertTouch = async container => {
    const overflow = await container.getByRole('button').evaluateAll(buttons => buttons.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width < 44 || r.height < 44 || r.left < 0 || r.right > innerWidth;
    }).map(el => el.getAttribute('aria-label') || el.innerText));
    assert.deepEqual(overflow, []);
  };
  await assertTouch(page.getByRole('banner'));
  await assertTouch(review);
  await button('展开目录').press('Enter');
  await review.waitFor({ state: 'hidden' });
  assert.ok(await button('目录定位').evaluate(el => el === document.activeElement));
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.ok(await page.getByRole('main').evaluate(el => el.contains(document.activeElement)));
  await button(/doc\.md/).tap();
  await assertTouch(page.getByRole('menu'));
  await button(/查找替换/).tap();
  const find = page.getByRole('dialog', { name: '查找与替换' });
  await button('展开替换').tap();
  await assertTouch(find);
  await page.getByRole('textbox', { name: '查找文本' }).fill('定位');
  await page.getByRole('textbox', { name: '替换文本' }).fill('跳转');
  await button('替换当前').tap();
  await page.getByRole('heading', { name: '目录跳转' }).waitFor();
});

test('B1: export and print only the current manuscript, including edits made in source mode', async t => {
  const note = await openNote(t, '# 标题\n\n保留作者的原话。\n', {
    prepare: path => pushSuggestions(path, [{ id: 'r', exact: '原话', replacement: '候选' }]),
    context: { permissions: ['clipboard-read', 'clipboard-write'] },
  });
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(3000);
  const choose = async name => {
    await page.getByRole('button', { name: /doc\.md/ }).click();
    await page.getByRole('button', { name }).click();
  };
  await choose('复制富文本');
  await page.getByText(/已复制为富文本/).waitFor();
  const rich = await page.evaluate(async () => (await (await navigator.clipboard.read())[0].getType('text/html')).text());
  assert.match(rich, /保留作者的原话/);
  assert.doesNotMatch(rich, /候选|修订建议/);
  await page.emulateMedia({ media: 'print' });
  await page.getByRole('article').waitFor();
  const printed = await page.locator('body').innerText();
  assert.match(printed, /保留作者的原话/);
  assert.doesNotMatch(printed, /候选|修订建议/);
  await page.emulateMedia({ media: 'screen' });
  await choose(/^源码模式/);
  await page.getByRole('textbox', { name: /源码模式/ }).fill('## 新标题\n\n新段落。');
  const downloaded = page.waitForEvent('download');
  await choose('导出 HTML');
  const html = readFileSync(await (await downloaded).path(), 'utf8');
  assert.match(html, /新段落。/);
  assert.doesNotMatch(html, /原话|候选|修订建议/);
});

test('B1: the same selection and line survive a source round trip in a long manuscript', async t => {
  const content = Array.from({ length: 65 }, (_, n) => '段落 ' + n + '，雨天在书店。').join('\n\n');
  const note = await openNote(t, content);
  if (!note) return;
  const { page, docPath } = note;
  const row = page.getByText('段落 40，雨天在书店。', { exact: true });
  await row.click({ position: { x: 440, y: 16 } });
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowLeft');
  const before = (await row.boundingBox()).y;
  const toggle = page.getByRole('button', { name: '切换源码模式' });
  await toggle.click();
  const source = page.getByRole('textbox', { name: /源码模式/ });
  const range = await source.evaluate(el => [el.selectionStart, el.selectionEnd]);
  assert.deepEqual(range, [content.indexOf('书店。', content.indexOf('段落 40')), content.indexOf('段落 41') - 2]);
  await toggle.click();
  await page.waitForFunction(() => document.getSelection().toString() === '书店。', null, { timeout: 2000 });
  const after = (await row.boundingBox()).y;
  assert.ok(Math.abs(after - before) < 2, JSON.stringify({before, after}));
  assert.equal(readFileSync(docPath, 'utf8'), content);
});

test('B8: history restores an archive, then takeover locks editing controls in the former window', async t => {
  const initial = '旧版正文。\n';
  const note = await openNote(t, initial, { server: { sessionId: 'writer' } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(3500);
  const button = name => page.getByRole('button', { name });
  const title = button(/doc\.md/);
  await page.getByRole('main').locator('p').click();
  const saved = page.waitForResponse(r => r.url().endsWith('/api/sync'));
  await page.keyboard.insertText('新');
  await saved;
  await title.click();
  await button('版本历史').click();
  await button('恢复此版本').first().click();
  await page.getByText('已恢复旧版本').waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), initial);
  await title.click();
  await button('版本历史').click();
  await button('恢复此版本').first().waitFor();
  const other = await startServer({ docPath, takeover: true, sessionId: 'next', port: 0, idleExitGraceMs: 0 });
  t.after(() => other.close());
  await page.getByRole('alert').filter({ hasText: '只读' }).waitFor();
  assert.ok(await button('恢复此版本').first().isDisabled());
  await page.keyboard.press('Escape');
  await title.click();
  await button(/查找替换/).click();
  assert.ok(await button('展开替换').isDisabled());
  await button('关闭查找').click();
  await button('展开批注').click();
  assert.ok(await button('添加整篇批注').isDisabled());
  assert.equal(readFileSync(docPath, 'utf8'), initial);
});

test('B1 · 触屏无需悬停也能看到删除与撤销，页边提示保持 12/20', async t => {
  const note = await openNote(t, '开店时间。\n', {
    context: { hasTouch: true, viewport: { width: 390, height: 800 } },
    prepare: file => pushSuggestions(file, [{ kind: 'flag', exact: '开店时间', reason: '核对周末' }]),
  });
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(4000);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.getByRole('button', { name: /^(展开|收起)批注$/ }).tap();
  const header = page.getByText('存疑标记 (1)', { exact: true });
  const typography = await header.evaluate(el => [getComputedStyle(el).fontSize, getComputedStyle(el).lineHeight]);
  assert.deepEqual(typography, ['12px', '20px']);
  await button('添加整篇批注').tap();
  const draft = page.getByPlaceholder(/写下批注/);
  await draft.fill('核对全文');
  await draft.blur();
  const discard = button('删除批注');
  await discard.waitFor();
  assert.ok(await discard.evaluate(el => el.checkVisibility({ checkOpacity: true }) && getComputedStyle(el).pointerEvents !== 'none'));
  await discard.tap();
  const undo = page.getByRole('button', { name: /撤销/ }).last();
  await undo.waitFor();
  const { width, height } = await undo.boundingBox();
  assert.ok(Math.min(width, height) >= 44);
  await undo.tap();
  await page.getByText('核对全文', { exact: true }).waitFor();
});
