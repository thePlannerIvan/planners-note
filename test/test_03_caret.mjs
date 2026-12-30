import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openNote } from './lib/browser.mjs';

async function expectMarkers(page, expected = []) {
  await page.waitForFunction(expected => {
    const markers = [...document.querySelectorAll('[contenteditable=true] [aria-hidden=true]')]
      .filter(el => el.checkVisibility({ visibilityProperty: true }) && el.offsetWidth > 0)
      .map(el => getComputedStyle(el, '::before').content)
      .filter(text => /^"[*_`~]+"$/.test(text));
    return markers.length === expected.length && markers.every((text, i) => text === JSON.stringify(expected[i]));
  }, expected, { timeout: 2000 });
}
const press = (page, key) => page.keyboard.press(key);

test('在重复文字之间按原稿显示定界符，扩选和移出时收起，正文保持原样', async t => {
  const source = '前 **相同** __相同__ _斜体_ ~~删除~~ ``a`b`` 后。\n';
  const note = await openNote(t, source);
  if (!note) return;
  const { page, docPath } = note;
  await expectMarkers(page);
  await page.locator('[contenteditable=true] strong').first().click();
  for (const delimiter of ['**', '__', '_', '~~', '``']) {
    if (delimiter !== '**') {
      await press(page, 'ArrowRight');
      await press(page, 'ArrowRight');
    }
    await expectMarkers(page, [delimiter, delimiter]);
    await press(page, 'Shift+ArrowRight');
    await expectMarkers(page);
    await press(page, 'ArrowRight');
    if (delimiter === '``') await press(page, 'ArrowRight');
  }
  await press(page, 'ArrowRight');
  await expectMarkers(page);
  await press(page, 'ControlOrMeta+z');
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('格式内中文候选词连续更新，提交后能一次撤销，标点和换行不吞字', async t => {
  const source = '前 **正文** 后。\n';
  const note = await openNote(t, source);
  if (!note) return;
  const { page, docPath } = note;
  await page.getByRole('main', { name: '文档正文' }).getByText('正文', { exact: true }).click();
  await expectMarkers(page, ['**', '**']);
  const ime = await page.context().newCDPSession(page);
  for (const text of ['zh', 'zhong']) {
    await ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await expectMarkers(page);
    assert.deepEqual(await page.evaluate(() => {
      const sel = getSelection();
      return [document.activeElement.isContentEditable, sel.focusNode.textContent, sel.focusOffset];
    }), [true, '正' + text + '文', 1 + text.length]);
  }
  const save = async action => {
    const response = page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok(), { timeout: 5000 });
    await action();
    await response;
    return readFileSync(docPath, 'utf8');
  };
  assert.equal(await save(() => ime.send('Input.insertText', { text: '中' })), '前 **正中文** 后。\n');
  await expectMarkers(page, ['**', '**']);
  assert.equal(await save(() => press(page, 'ControlOrMeta+z')), source);
  assert.equal(await save(async () => {
    await page.keyboard.insertText('，啊');
    await press(page, 'Backspace');
    await press(page, 'Enter');
  }), '前 **正，**\n\n**文** 后。\n');
});

test('聚焦和源码往返不生成版本，修改一段后公开读取结果保留相邻分隔与其余块原字节', async t => {
  const source = [
    '---\ntitle: "标题"  # 备注\n---', '> 引文 __强调__', '- [x] 已读\n- [ ] 待办',
    '[资料][id] 和 [网址](https://example.org)', '![原图](plot.jpg "图")\n', '改稿',
    '\n| 年份 | 走势 |\n| :--- | ---: |\n| 2026 | 上升 |', '```mermaid\nflowchart LR\n A-->B\n```',
    '~~~~js\nlet n =  1;  \n~~~~', '[id]: https://example.org "标题"\n',
  ].join('\n\n');
  const note = await openNote(t, source);
  if (!note) return;
  const { page, docPath, srv } = note;
  page.setDefaultTimeout(5000);
  const read = async path => (await fetch(srv.baseUrl + '/api/' + path)).json();
  const history = (await read('history')).versions;
  await page.getByText('强调', { exact: true }).click();
  await expectMarkers(page, ['__', '__']);
  await press(page, 'ControlOrMeta+/');
  const textarea = page.getByLabel('Markdown 源码模式');
  assert.equal(await textarea.inputValue(), source);
  await press(page, 'ControlOrMeta+/');
  await textarea.waitFor({ state: 'hidden' });
  assert.deepEqual((await read('history')).versions, history);
  assert.equal(readFileSync(docPath, 'utf8'), source);
  await page.getByText('改稿', { exact: true }).click();
  await press(page, process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
  const sync = page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok());
  await page.keyboard.insertText('完成。');
  await sync;
  const expected = source.replace('改稿', '改稿完成。');
  assert.equal((await read('doc')).content, expected);
  assert.deepEqual(readFileSync(docPath), Buffer.from(expected));
});

test('复合和转义保留排版，查找、复制、粘贴不带显示用的符号', async t => {
  const source = '***复合*** 和 **转\\*义**。\n\n前 **原文** 后\n\n末段\n';
  const note = await openNote(t, source, { context: { permissions: ['clipboard-read', 'clipboard-write'] } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  await page.getByText('复合', { exact: true }).click();
  await expectMarkers(page);
  await page.getByText('转*义', { exact: true }).click();
  await expectMarkers(page);
  await page.getByText('原文', { exact: true }).click();
  await expectMarkers(page, ['**', '**']);
  await press(page, 'ControlOrMeta+f');
  const find = page.getByLabel('查找文本');
  await find.fill('原文');
  const dialog = page.getByRole('dialog', { name: '查找与替换' });
  await dialog.getByText('1/1').waitFor();
  await find.fill('**');
  await dialog.getByText('0/0').waitFor();
  await expectMarkers(page);
  await press(page, 'Escape');
  await page.getByText('原文', { exact: true }).click();
  await expectMarkers(page, ['**', '**']);
  await press(page, 'Shift+ArrowLeft');
  await expectMarkers(page);
  await press(page, 'ControlOrMeta+c');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '**原**');
  await page.getByText('末段', { exact: true }).click();
  await press(page, process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
  const sync = page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok());
  await press(page, 'ControlOrMeta+v');
  await sync;
  assert.equal(readFileSync(docPath, 'utf8'), source.replace('末段', '末段**原**'));
});
