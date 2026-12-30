import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openNote } from './lib/browser.mjs';
import { listSuggestions, pushSuggestions } from '../scripts/api.mjs';

const revisions = page => page.getByRole('button', { name: /^(保留原文|采纳建议)/ });
const propose = (exact, replacement) => async path => {
  const result = await pushSuggestions(path, [{ exact, replacement }]);
  assert.equal(result.added.length, 1);
};

// Observe painted changes, independent of how a revision is split into DOM nodes.
async function accents(sides) {
  return sides.evaluateAll(els => els.map(el => {
    const style = getComputedStyle(el);
    const changed = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode;
      const ink = getComputedStyle(text.parentElement);
      if (ink.color === style.color) continue;
      if (ink.backgroundColor !== 'rgba(0, 0, 0, 0)' || ink.lineHeight !== style.lineHeight) {
        throw new Error('Emphasis changed background or line height');
      }
      changed.push(text.data);
    }
    return changed;
  }));
}

test('整段的条件词成对加深，采纳重点或保留上下文均裁决整条，撤销恢复原锚点', async t => {
  const before = '今天开放。只要能按时赶到，就会有位置。明天休息。';
  const after = '今天开放。即使能按时赶到，也未必有位置。明天休息。';
  const source = before + '\n\n> 原样保留  这段\n';
  const note = await openNote(t, source, { prepare: propose(before, after) });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  const read = async () => (await listSuggestions(docPath)).suggestions;
  const [initial] = await read();
  async function checkPending() {
    await sides.first().waitFor();
    assert.deepEqual(await sides.allTextContents(), [before, after]);
    assert.deepEqual(await accents(sides), [['只要', '就会'], ['即使', '也未必']]);
    const emphasis = sides.last().getByText('也未必', { exact: true });
    const weight = node => node.evaluate(el => Number(getComputedStyle(el).fontWeight));
    assert.ok(await weight(emphasis) > await weight(sides.last()), '关键字比相邻正文略重');
    assert.equal(await page.getByText('1 / 1', { exact: true }).count(), 1);
    assert.deepEqual((await read()).map(s => s.anchor), [initial.anchor]);
  }
  async function act(action, status, target = source) {
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok(), { timeout: 5000 }),
      action(),
    ]);
    assert.deepEqual((await read()).map(s => s.status), [status]);
    assert.equal(readFileSync(docPath, 'utf8'), target);
  }
  await checkPending();
  await act(() => sides.last().getByText('也未必', { exact: true }).click(), 'accepted', source.replace(before, after));
  await act(() => page.keyboard.press('ControlOrMeta+z'), 'pending');
  await checkPending();
  await act(() => sides.first().click({ position: { x: 9, y: 10 } }), 'rejected');
  await act(() => page.keyboard.press('ControlOrMeta+z'), 'pending');
  await checkPending();
});

test('保留链接和格式，数字单位与组合表情完整加深，否定与标点变化仍看得清', async t => {
  const before = '我们需要门票。限量 12.5% 和 100kg，由 👩‍💻 决定。见[参观说明](https://old.example)和**须知**。';
  const after = '我们不需要门票。限量 13.5% 和 110kg，由 👩‍🔬 决定！见[参观说明](https://new.example)和*须知*。';
  const note = await openNote(t, before + '\n', { prepare: propose(before, after) });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  assert.deepEqual(await accents(sides), [
    ['12.5%', '100kg', '👩‍💻', '。', '参观说明', '须知'],
    ['不', '13.5%', '110kg', '👩‍🔬', '！', '参观说明', '须知'],
  ]);
  assert.equal(await sides.first().locator('strong').textContent(), '须知');
  assert.equal(await sides.last().locator('em').textContent(), '须知');
  assert.equal(await sides.last().locator('a').getAttribute('href'), 'https://new.example');
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok(), { timeout: 5000 }),
    sides.last().getByText('不', { exact: true }).click(),
  ]);
  assert.equal(readFileSync(docPath, 'utf8'), after + '\n');
});

test('未改句锚定相邻的插入和修改，重复句、顺序颠倒均回退到完整两版', async t => {
  const pairs = [
    ['第一天开放。第二天休息。末日免费。', '第一天开放。请先登记。第二天休息。末日收费。'],
    ['先排队。先排队。请登记。', '先排队。后排队。请登记。'],
    ['先出发。再到达。', '再到达。先出发。'],
  ];
  const note = await openNote(t, pairs.map(([a]) => a).join('\n\n') + '\n', {
    prepare: path => pushSuggestions(path, pairs.map(([exact, replacement]) => ({ exact, replacement }))),
  });
  if (!note) return;
  const sides = revisions(note.page);
  await sides.first().waitFor();
  assert.deepEqual(await sides.allTextContents(), pairs.flat());
  assert.deepEqual(await accents(sides), [['免'], ['请先登记。', '收'], [], [], [], []]);
});

test('列表与跨段建议保持完整结构，稳定段落不加深，重排不推测对应', async t => {
  const pairs = [
    ['- 提前集合。\n- 今天免费。', '- 提前集合。\n- 今天收费。'],
    ['东门开放。\n\n请从北门入场。', '东门开放。\n\n请从南门入场。'],
    ['第一段。\n\n第二段。', '第二段。\n\n第一段。'],
  ];
  const src = pairs.map(([a]) => a).join('\n\n') + '\n';
  const note = await openNote(t, src, {
    prepare: path => pushSuggestions(path, pairs.map(([exact, replacement]) => ({ exact, replacement }))),
  });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  assert.deepEqual(await sides.allTextContents(), [
    '提前集合。今天免费。', '提前集合。今天收费。',
    '东门开放。', '请从北门入场。', '东门开放。请从南门入场。',
    '第一段。', '第二段。', '第二段。第一段。',
  ]);
  assert.deepEqual(await accents(sides), [['免'], ['收'], [], ['北'], ['南'], [], [], []]);
  assert.equal(await page.getByText('1 / 3', { exact: true }).count(), 1);
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok(), { timeout: 5000 }),
    sides.nth(1).getByText('收', { exact: true }).click(),
  ]);
  assert.equal(readFileSync(docPath, 'utf8'), src.replace(...pairs[0]));
});

test('仅改格式也能定位两处，复制完整一侧只得到对应文字', async t => {
  const before = '先看**大门**。再看**东厅**。';
  const after = '先看*大门*。再看*东厅*。';
  const note = await openNote(t, before + '\n', {
    context: { permissions: ['clipboard-read', 'clipboard-write'] },
    prepare: propose(before, after),
  });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  assert.deepEqual(await accents(sides), [['大门', '东厅'], ['大门', '东厅']]);
  const { x, y, width } = await sides.last().boundingBox();
  await page.mouse.move(x + 4, y + 10);
  await page.mouse.down();
  await page.mouse.move(x + width - 4, y + 10, { steps: 10 });
  await page.mouse.up();
  await page.keyboard.press('ControlOrMeta+c');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '先看大门。再看东厅。');
  assert.equal((await listSuggestions(docPath)).suggestions[0].status, 'pending');
  assert.equal(readFileSync(docPath, 'utf8'), before + '\n');
});

test('两版含行内图片时保留可核对的链接，采纳后图片不丢失', async t => {
  const before = '看图 ![趋势](old.png) 再说。';
  const after = '见图 ![趋势](new.png) 再议。';
  const note = await openNote(t, before + '\n', { prepare: propose(before, after) });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor({ timeout: 4000 });
  assert.deepEqual(await sides.allTextContents(), [before, after]);
  const saved = page.waitForResponse(r => r.url().endsWith('/api/sync'));
  await sides.last().click();
  await saved;
  assert.equal(readFileSync(docPath, 'utf8'), after + '\n');
});

test('图片无法在正文定位时，页边保留两个完整地址，等高显示且不添加箭头', async t => {
  const original = '![趋势](old.png)';
  const changed = '![趋势](new.png)';
  const note = await openNote(t, '看图 ' + original + ' 再说。\n', { prepare: propose(original, changed) });
  if (!note) return;
  const rail = note.page.getByRole('complementary', { name: '批注与存疑' });
  await rail.getByText(/未能在正文定位/).waitFor({ timeout: 4000 });
  assert.doesNotMatch(await rail.innerText(), /→/);
  for (const version of [original, changed]) {
    const rect = await rail.getByText(version, { exact: true }).boundingBox({ timeout: 2500 });
    assert.equal(rect.height, 24);
  }
});
