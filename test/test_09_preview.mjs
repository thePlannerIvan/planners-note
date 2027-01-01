import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openNote } from './lib/browser.mjs';
import { listSuggestions, pushSuggestions, startServer } from '../scripts/api.mjs';

test('B6: the preview reads like Accept All without writing the document or deciding proposals', async t => {
  const source = '# 路线\n\n沿山路前行。\n\n| 时间 |\n| --- |\n| 周一 |\n\n第一站\n\n第二站\n\n尚未确定。\n';
  const note = await openNote(t, source, { prepare: path => pushSuggestions(path, [
    { exact: '山路', replacement: '**河岸**' },
    { exact: '周一', replacement: '周二' },
    { exact: '第一站\n\n第二站', replacement: '末站' },
    { exact: '尚未确定', kind: 'flag', reason: '缺少参考' },
  ]) });
  if (!note) return;
  const { docPath, page } = note;
  page.setDefaultTimeout(3000);
  const before = await listSuggestions(docPath);
  const preview = page.getByRole('region', { name: '修改稿预览' });
  const count = page.getByRole('button', { name: /预览修改稿/ });
  await count.click();
  await preview.waitFor();
  const reading = await preview.innerText();
  assert.match(reading, /沿河岸前行。/);
  assert.match(reading, /周二/);
  assert.match(reading, /末站/);
  assert.match(reading, /尚未确定。/);
  assert.doesNotMatch(reading, /周一|山路|第一站|第二站|\*\*/);
  assert.equal(await preview.getByRole('button').count(), 0);
  await count.click();
  await preview.waitFor({ state: 'detached' });
  assert.equal(readFileSync(docPath, 'utf8'), source);
  assert.deepEqual(await listSuggestions(docPath), before);
  const sync = page.waitForResponse(r => r.url().endsWith('/api/sync'));
  await page.getByRole('button', { name: /全部采纳/ }).click();
  await sync;
  assert.equal(await page.locator('.ProseMirror').innerText().then(s => s.replace('?', '')), reading);
});

test('B6: held preview exits on key or pointer release, cancellation and window blur', async t => {
  const note = await openNote(t, '读一遍旧稿。\n', {
    prepare: path => pushSuggestions(path, [{ exact: '旧稿', replacement: '终稿' }]),
  });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(2500);
  const preview = page.getByRole('region', { name: '修改稿预览' });
  const count = page.getByRole('button', { name: /预览修改稿/ });
  const closed = () => preview.waitFor({ state: 'detached' });
  await page.getByText('读一遍', { exact: false }).first().click();
  await page.keyboard.down('Alt');
  await page.keyboard.down('p');
  await preview.waitFor();
  await page.keyboard.up('p');
  await page.keyboard.up('Alt');
  await closed();
  await count.hover();
  await page.mouse.down();
  await preview.waitFor();
  await page.mouse.up();
  await closed();
  await count.hover();
  await page.mouse.down();
  await preview.waitFor();
  await count.dispatchEvent('pointercancel');
  await page.mouse.up();
  await closed();
  await count.click();
  await preview.waitFor();
  await page.keyboard.press('Escape');
  await closed();
  await count.click();
  await preview.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await closed();
  assert.equal(readFileSync(docPath, 'utf8'), '读一遍旧稿。\n');
});

test('B6: narrow long manuscript keeps the current line, selection and undo through preview and incoming revisions', async t => {
  const lead = '让我在原地读完这段很长的文字。'.repeat(18);
  const padding = '附近还有许多句子。\n\n'.repeat(21);
  const source = lead + '\n\n' + padding + '新增一段。\n\n我读到这里。\n\n' + padding;
  const note = await openNote(t, source, {
    context: { viewport: { width: 320, height: 650 }, hasTouch: true },
    prepare: path => pushSuggestions(path, [{ id: 'lead', exact: lead, replacement: '新开头。' }]),
  });
  if (!note) return;
  const { page, docPath, srv } = note;
  page.setDefaultTimeout(5000);
  const count = page.getByRole('button', { name: /预览修改稿/ });
  const preview = page.getByRole('region', { name: '修改稿预览' });
  const line = page.getByText('我读到这里。', { exact: true });
  await line.evaluate(p => p.scrollIntoView({ block: 'center' }));
  await line.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
  const saved = page.waitForResponse('**/api/sync');
  await page.keyboard.insertText('继续');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Shift+ArrowLeft');
  const edited = page.getByText('我读到这里。继续', { exact: true });
  const lineTop = (await edited.boundingBox()).y;
  assert.ok((await count.boundingBox()).height >= 44);
  await count.click();
  await preview.waitFor();
  assert.ok((await (await saved).json()).ok);
  const projected = await preview.getByText('我读到这里。继续', { exact: true }).boundingBox();
  assert.ok(Math.abs(projected.y - lineTop) < 2, 'current line moved from ' + lineTop + ' to ' + projected.y);
  const incoming = page.waitForResponse(async r => r.url().endsWith('/api/suggestions') && (await r.text()).includes('新消息'));
  await pushSuggestions(docPath, [{ id: 'added', exact: '新增一段。', replacement: '新消息。'.repeat(40) }]);
  await incoming;
  assert.match(await preview.innerText(), /新增一段。/);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /采纳建议.*新消息/ }).waitFor();
  assert.ok(Math.abs((await edited.boundingBox()).y - lineTop) < 2, 'return to the author’s line after reflow');
  assert.deepEqual(await page.evaluate(() => [document.activeElement.isContentEditable, getSelection().toString()]), [true, '继续']);
  const undone = page.waitForResponse('**/api/sync');
  await page.keyboard.press('ControlOrMeta+z');
  assert.ok((await (await undone).json()).ok);
  assert.equal((await (await fetch(srv.baseUrl + '/api/doc')).json()).content, source);
});

test('B6: keyboard preview leaves notes, flags, undo actions and write shortcuts unavailable', async t => {
  const source = '这篇旧稿。\n\n有待考证。\n';
  const note = await openNote(t, source, {
    prepare: path => pushSuggestions(path, [
      { exact: '旧稿', replacement: '新稿' }, { exact: '考证', kind: 'flag', reason: '查来源' },
    ]),
  });
  if (!note) return;
  const { page, srv, docPath } = note;
  page.setDefaultTimeout(3500);
  const button = name => page.getByRole('button', { name });
  const read = async path => (await fetch(srv.baseUrl + '/api/' + path)).json();
  await button('添加整篇批注').click();
  const draft = page.getByPlaceholder(/写下批注/);
  await draft.fill('别自动撤销');
  await draft.blur();
  await page.getByText('别自动撤销', { exact: true }).hover();
  await button('删除批注').click();
  await button('撤销').waitFor();
  const before = await listSuggestions(docPath);
  const versions = (await read('history')).versions;
  const count = button(/预览修改稿/);
  await count.focus();
  await page.keyboard.press('Enter');
  const preview = page.getByRole('region', { name: '修改稿预览' });
  await preview.waitFor();
  assert.equal(await button(/撤销|全部采纳|添加整篇批注|切换源码模式/).count(), 0);
  assert.equal(await page.getByRole('checkbox').count(), 0);
  for (const key of ['?', 'ControlOrMeta+Shift+Backslash', 'ControlOrMeta+s', 'ControlOrMeta+z', 'Alt+Enter', 'Alt+Backspace']) {
    await page.keyboard.press(key);
  }
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'detached' });
  assert.ok(await count.evaluate(el => el === document.activeElement));
  assert.ok(await button('添加整篇批注').isVisible());
  assert.ok(await button('撤销').isVisible());
  assert.equal(readFileSync(docPath, 'utf8'), source);
  assert.deepEqual(await listSuggestions(docPath), before);
  assert.deepEqual((await read('history')).versions, versions);
});

test('B6: projected copy stays stable through withdrawal, then the latest review state and lease win', async t => {
  const source = '这里是原句。\n\n保留旧文。\n';
  const note = await openNote(t, source, {
    server: { sessionId: 'author' },
    prepare: path => pushSuggestions(path, [{ id: 'old', exact: '原句', replacement: '新句' }]),
  });
  if (!note) return;
  const { page, srv, docPath } = note;
  page.setDefaultTimeout(5000);
  const count = page.getByRole('button', { name: /预览修改稿/ });
  const preview = page.getByRole('region', { name: '修改稿预览' });
  await count.press('Enter');
  const withdrawn = page.waitForResponse(async r => r.url().endsWith('/api/suggestions') && (await r.text()).includes('rejected'));
  const result = await fetch(srv.baseUrl + '/api/suggest/decide', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: srv.baseUrl },
    body: JSON.stringify({ bind_token: srv.bindToken, session_id: srv.sessionId, id: 'old', decision: 'reject' }),
  });
  assert.ok((await result.json()).ok);
  await withdrawn;
  assert.match(await preview.innerText(), /这里是新句。/);
  await page.keyboard.press('Escape');
  await count.waitFor({ state: 'detached' });
  await page.getByText('这里是原句。', { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.activeElement.isContentEditable), 'return keyboard focus to the manuscript when the button is gone');
  await pushSuggestions(docPath, [{ exact: '旧文', replacement: '来稿' }]);
  await count.click();
  await preview.waitFor();
  const next = await startServer({ docPath, takeover: true, sessionId: 'next', port: 0, idleExitGraceMs: 0 });
  t.after(() => next.close());
  await page.getByRole('alert').filter({ hasText: '只读' }).waitFor();
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'detached' });
  assert.equal(await page.getByText('这里是原句。', { exact: true }).evaluate(p => p.isContentEditable), false);
  assert.ok(await page.getByRole('button', { name: /全部采纳/ }).isDisabled());
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B6: keep illustrations and the author’s overlapping text while only valid revisions are projected', async t => {
  const note = await openNote(t, '![山峰](mountain.jpg)\n\n仍未确定。\n\n旧路。\n', {
    prepare: path => pushSuggestions(path, [
      { exact: '仍未确定', replacement: '确定' },
      { exact: '未确定', replacement: '要讨论' },
      { exact: '旧路', replacement: '新路' },
    ]),
  });
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(3000);
  await page.getByRole('button', { name: /预览修改稿.*共 1 条/ }).click();
  const preview = page.getByRole('region', { name: '修改稿预览' });
  assert.match(await preview.innerText(), /仍未确定。\s*新路。/);
  assert.equal(await preview.getByRole('img', { name: '山峰' }).count(), 1);
});
