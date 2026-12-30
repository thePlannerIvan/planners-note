import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openNote } from './lib/browser.mjs';

test('B4: an inline image survives editing its paragraph, pasting Markdown, and reopening', async t => {
  const image = '![趋势](fig.png "说明")';
  const source = '# 观察\n\n看图 ' + image + ' 再说。\n\n下一段。\n';
  const note = await openNote(t, source);
  if (!note) return;
  const { page, docPath } = note;
  const save = async () => {
    const sync = page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok(), { timeout: 4000 });
    await page.keyboard.press('ControlOrMeta+s');
    await sync;
    return readFileSync(docPath, 'utf8');
  };
  await page.getByText('再说。', { exact: false }).first().click();
  await page.keyboard.press('ControlOrMeta+ArrowRight');
  await page.keyboard.insertText('继续。');
  assert.ok((await save()).includes(image));
  await page.getByText('下一段。').click();
  await page.keyboard.press('ControlOrMeta+ArrowRight');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', '## 对照\n\n参考 ![对照图](other.png) 之后。');
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  assert.match(await save(), /!\[对照图\]\(other.png\)/);
  await page.reload();
  await page.getByRole('img', { name: '趋势' }).waitFor({ timeout: 3000 });
  assert.equal(await page.getByRole('img', { name: '对照图' }).count(), 1);
});
