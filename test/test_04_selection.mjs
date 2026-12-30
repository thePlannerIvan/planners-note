import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listTasks } from '../scripts/api.mjs';
import { dragText, openNote } from './lib/browser.mjs';

test('B4: only a settled mouse selection offers formatting, cancelled gestures remain quiet', async t => {
  const note = await openNote(t, '先选这几个字，再继续写。\n\n' + '下一段。\n\n'.repeat(30));
  if (!note) return;
  const { page } = note;
  const bar = page.getByRole('toolbar', { name: '行内格式与批注' });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  const quiet = async reason => {
    await page.clock.runFor(350);
    assert.equal(await bar.isVisible(), false, reason);
  };
  await dragText(page, '这几个字', { release: false });
  await quiet('drag in progress');
  await page.mouse.up();
  await page.clock.runFor(120);
  assert.equal(await bar.isVisible(), false, 'toolbar should wait for selection to settle');
  await page.clock.runFor(150);
  assert.equal(await bar.isVisible(), true);
  await page.keyboard.press('Shift+ArrowRight');
  await quiet('keyboard extension');
  const editor = page.locator('.ProseMirror').first();
  for (const [reason, cancel] of [
    ['escape', () => page.keyboard.press('Escape')],
    ['copy', () => page.keyboard.press('ControlOrMeta+c')],
    ['blur', () => editor.blur()],
    ['composition', () => editor.dispatchEvent('compositionstart')],
    ['scroll', async () => {
      await page.mouse.wheel(0, 80);
      await page.waitForFunction(() => window.scrollY > 0);
    }],
  ]) {
    await editor.getByText('下一段。').first().click();
    await dragText(page, '这几个字');
    assert.equal(await page.evaluate(() => getSelection().toString()), '这几个字');
    await page.clock.runFor(50);
    await cancel();
    await quiet(reason);
    if (reason === 'composition') await editor.dispatchEvent('compositionend');
  }
});

test('B4: compact toolbar keeps notes visible and moves infrequent formats into paragraph menu', async t => {
  const note = await openNote(t, '排版试验\n\n第一段落\n\n第二段落\n', {
    context: { viewport: { width: 320, height: 660 } },
  });
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(2500);
  const bar = page.getByRole('toolbar', { name: '行内格式与批注' });
  const button = name => bar.getByRole('button', { name, exact: true });
  await dragText(page, '排版试验');
  await button('添加批注').waitFor();
  const bounds = await bar.boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320);
  assert.equal(await button('删除线').isVisible(), false);
  await button('段落格式').click();
  await button('删除线').click();
  await page.locator('.ProseMirror s', { hasText: '排版试验' }).waitFor();
  await dragText(page, '第一段落');
  await button('段落格式').click();
  await button('二级标题').click();
  await page.getByRole('heading', { name: '第一段落', level: 2 }).waitFor();
  await dragText(page, '第二段落');
  await button('段落格式').click();
  await button('有序列表').click();
  await page.locator('ol li', { hasText: '第二段落' }).waitFor();
});

test('B4/B8: cancelling from a narrow drawer restores the selected text even with another note present', async t => {
  const source = '先检查 **这一条**。\n\n再检查下一条。\n';
  const note = await openNote(t, source, { context: { viewport: { width: 390, height: 800 } } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(3500);
  const draft = page.getByPlaceholder(/写下批注/);
  await dragText(page, '这一条');
  await page.getByRole('button', { name: '添加批注', exact: true }).click();
  await draft.fill('确认数字');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.getByText('已派发', { exact: true }).waitFor();
  const { tasks } = await listTasks(docPath);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].items.map(i => [i.scope, i.anchor.exact, i.text]), [['fragment', '**这一条**', '确认数字']]);
  await page.keyboard.press('Escape');
  await dragText(page, '下一条');
  await page.keyboard.press('ControlOrMeta+k');
  await draft.fill('这条先不发');
  await page.getByRole('button', { name: '取消批注' }).click();
  const checkReturn = async () => {
    assert.equal(await page.getByRole('button', { name: '展开批注' }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.activeElement.isContentEditable), true);
    assert.equal(await page.evaluate(() => getSelection().toString()), '下一条');
  };
  await checkReturn();
  await page.keyboard.press('ControlOrMeta+k');
  await draft.waitFor();
  await page.keyboard.press('Escape');
  await checkReturn();
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B8: failed note save preserves the draft, queues nothing, and retries once with the same anchor', async t => {
  const source = '- 第一条\n- 第二条\n';
  const note = await openNote(t, source);
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(3500);
  const draft = page.getByPlaceholder(/写下批注/);
  await page.getByText('第二条', { exact: true }).click();
  await page.keyboard.press('ControlOrMeta+k');
  await draft.fill('补充说明');
  await page.route('**/api/note', route => route.fulfill({ status: 503, json: { ok: false, error: '写入失败' } }), { times: 1 });
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.getByText(/批注保存失败/).first().waitFor();
  assert.equal(await draft.inputValue(), '补充说明');
  assert.equal((await listTasks(docPath)).tasks.length, 0);
  await page.getByRole('button', { name: /提交模型/ }).click();
  await page.getByText('已派发', { exact: true }).waitFor();
  const { tasks } = await listTasks(docPath);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].items.map(i => [i.anchor.exact, i.text]), [['第二条', '补充说明']]);
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B4: table controls yield to inline tools and the link editor fits a 320px viewport', async t => {
  const note = await openNote(t, '| 名称 |\n| --- |\n| 参阅文档 |\n', {
    context: { viewport: { width: 320, height: 640 } },
  });
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(3500);
  const toolbar = name => page.getByRole('toolbar', { name });
  await dragText(page, '参阅文档');
  await toolbar('行内格式与批注').waitFor();
  assert.equal(await toolbar('表格操作').isVisible(), false);
  await page.getByRole('button', { name: '插入链接' }).click();
  assert.equal(await toolbar('行内格式与批注').isVisible(), false);
  assert.equal(await toolbar('表格操作').isVisible(), false);
  const link = await page.getByRole('dialog', { name: '编辑链接' }).boundingBox();
  assert.ok(link.x >= 0 && link.x + link.width <= 320);
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+f');
  await page.getByRole('dialog', { name: '查找与替换' }).waitFor();
  assert.equal(await toolbar('表格操作').isVisible(), false);
});

test('B4: source mode keeps selected Markdown, returns focus on cancel, and never silently creates a document note', async t => {
  const source = '- **第一条**\n- 第二条\n';
  const note = await openNote(t, source);
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(3500);
  const raw = page.getByLabel('Markdown 源码模式');
  const draft = page.getByPlaceholder(/写下批注/);
  await page.getByText('第二条', { exact: true }).click();
  await page.keyboard.press('ControlOrMeta+/');
  await raw.waitFor();
  await page.keyboard.press('ControlOrMeta+k');
  await draft.waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await raw.evaluate(el => el === document.activeElement));
  await page.keyboard.press('ControlOrMeta+k');
  await draft.fill('复核此项');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.getByText('已派发', { exact: true }).waitFor();
  const { tasks } = await listTasks(docPath);
  assert.deepEqual(tasks[0].items.map(i => [i.scope, i.anchor?.exact]), [['fragment', '第二条']]);
  await raw.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ArrowLeft');
  for (const _ of '- **第一条**') await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await raw.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), '- **第一条**');
  await page.keyboard.press('ControlOrMeta+k');
  await draft.fill('校对原始标记');
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.getByText('已派发', { exact: true }).nth(1).waitFor();
  const again = await listTasks(docPath);
  const item = again.tasks.flatMap(task => task.items).find(i => i.text === '校对原始标记');
  assert.equal(item.anchor.exact, '- **第一条**');
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B8: a dropped receipt after saving a note does not duplicate it on retry', async t => {
  const note = await openNote(t, '再校一遍。\n');
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(4000);
  await page.getByText('再校一遍。', { exact: true }).click();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByPlaceholder(/写下批注/).fill('核对出处');
  await page.route('**/api/note', async route => {
    assert.ok((await (await route.fetch()).json()).ok);
    await route.abort('connectionreset');
  }, { times: 1 });
  await page.keyboard.press('ControlOrMeta+Enter');
  await page.getByText(/批注保存失败/).first().waitFor();
  const submitted = page.waitForResponse('**/api/note/submit');
  await page.getByRole('button', { name: /提交模型/ }).click();
  assert.ok((await (await submitted).json()).ok);
  const { tasks } = await listTasks(docPath);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].items.map(i => i.text), ['核对出处']);
});
