import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listSuggestions, pushSuggestions } from '../scripts/api.mjs';
import { openNote } from './lib/browser.mjs';

const samples = [
  ['迟', '早'],
  ['午后', '黄昏'],
  ['下周将在南区展览。', '今天开放北馆参观。'],
  ['停业', '开放'],
];
const markdown = '来得迟，午后见。\n\n下周将在南区展览。\n\n| 展厅 | 状态 |\n| --- | --- |\n| 东厅 | 停业 |\n';
function proposals(pairs) {
  return async (docPath) => {
    const result = await pushSuggestions(docPath, pairs.map(([exact, replacement], i) =>
      ({ id: 'change-' + i, kind: 'replace', exact, replacement, reason: '更新开放时间' })));
    assert.equal(result.added.length, pairs.length);
  };
}

async function setSize(page, size) {
  await page.locator('#docMenuToggle').click();
  const current = parseInt(await page.locator('#fontSizeValue').textContent(), 10);
  for (let i = 0; i < Math.abs(size - current); i++) {
    await page.getByRole('button', { name: current > size ? '缩小字号' : '放大字号' }).click();
  }
  await page.keyboard.press('Escape');
}

const revisions = (page) => page.getByRole('button', { name: /^(保留原文|采纳建议)/ });

test('单字、短语和表格左右排列，整句上下排列，各侧正文等高且只有修订文字', async (t) => {
  const note = await openNote(t, markdown, { prepare: proposals(samples) });
  if (!note) return;
  const { page } = note;
  await setSize(page, 17);
  const sides = revisions(page);
  await sides.first().waitFor();
  const boxes = await sides.evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()));
  assert.equal(boxes.length, 8);
  for (const box of boxes) assert.equal(box.height, 24);
  assert.deepEqual(await sides.allTextContents(), samples.flat());
  for (let i = 0; i < boxes.length; i += 2) {
    const [red, green] = boxes.slice(i);
    if (i === 4) {
      assert.equal(green.x, red.x);
      assert.equal(green.y - red.bottom, 8);
    } else {
      assert.equal(green.y, red.y);
      assert.equal(green.x - red.right, 4);
    }
  }
});

const colors = {
  light: [['153, 47, 48', '252, 236, 235'], ['23, 99, 67', '228, 244, 235']],
  dark: [['255, 184, 178', '66, 39, 41'], ['153, 225, 184', '24, 57, 44']],
};

// Count rows of actual solid paint in the PNG. Text and rounded corners can
// interrupt any one column, so look across each row within the side's bounds.
async function paintedHeights(page, boxes, theme) {
  const png = await page.screenshot();
  return page.evaluate(async ({ png, boxes, palette }) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
    ctx.drawImage(image, 0, 0);
    if (boxes.length > 1) {
      const first = boxes[0];
      const x = Math.round((first.right + 1) * devicePixelRatio);
      const gap = ctx.getImageData(x, Math.round(first.y * devicePixelRatio), 2 * devicePixelRatio, first.height * devicePixelRatio);
      const pixels = new Set(new Uint32Array(gap.data.buffer));
      if (pixels.size !== 1) throw Error('首条修订红绿之间的间距出现杂色');
    }
    return boxes.map(({ x, y, width, height }, i) => {
      const w = Math.round(width * devicePixelRatio);
      const h = Math.round(height * devicePixelRatio) + 4;
      const { data } = ctx.getImageData(Math.round(x * devicePixelRatio), Math.round(y * devicePixelRatio) - 2, w, h);
      const [r, g, b] = palette[i % 2][1].split(', ').map(Number);
      let rows = 0;
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const p = (row * w + col) * 4;
          if (data[p] === r && data[p + 1] === g && data[p + 2] === b) { rows++; break; }
        }
      }
      return rows;
    });
  }, { png: png.toString('base64'), boxes, palette: colors[theme] });
}

for (const [theme, scale] of [['light', 1], ['dark', 2]]) {
  test('14–22px、窄屏与折行的实色边界 · ' + theme + ' ' + scale + '×', async (t) => {
    const long = ['雨停之后再出门，前往海边，沿步道游览老街和灯塔。', '晴天可以出发，向南到达海港后沿着海岸步行。'];
    const note = await openNote(t, markdown + '\n' + long[0] + '\n', {
      context: { colorScheme: theme, deviceScaleFactor: scale },
      prepare: proposals([...samples, long]),
    });
    if (!note) return;
    const { page } = note;
    const sides = revisions(page);
    await sides.first().waitFor();
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      for (const [size, expected] of [[14,24],[15,24],[16,24],[17,24],[18,25],[19,26],[20,27],[21,28],[22,29]]) {
        await setSize(page, size);
        const boxes = await sides.evaluateAll(els => els.map(el => {
          const rect = el.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          const lines = new Set([...range.getClientRects()].filter(r => r.width > 0)
            .map(r => Math.round((r.top - rect.top) / parseFloat(getComputedStyle(el).lineHeight)))).size;
          const style = getComputedStyle(el);
          return { ...rect.toJSON(), lines, font: parseFloat(style.fontSize), overflow: el.scrollWidth > el.clientWidth + 1,
            ink: style.color, fill: style.backgroundColor, radius: style.borderRadius };
        }));
        assert.equal(boxes.length, 10);
        for (const [i, box] of boxes.entries()) {
          const details = JSON.stringify({ width, size, i, box });
          assert.equal(box.font, size, details);
          assert.equal(box.height / box.lines, expected, details);
          assert.ok(!box.overflow && box.left >= 0 && box.right <= width, details);
          assert.equal(box.radius, '4px');
          assert.deepEqual([box.ink, box.fill], colors[theme][i % 2].map(c => 'rgb(' + c + ')'));
        }
        if (width === 320) assert.ok(boxes.at(-1).lines > 1);
        if (size === 17 && width === 1440) {
          assert.deepEqual(await paintedHeights(page, boxes, theme), boxes.map(box => 24 * scale * box.lines));
          const first = sides.first();
          await first.hover();
          assert.equal(await first.evaluate(el => getComputedStyle(el).textDecorationLine), 'underline');
          assert.deepEqual(await paintedHeights(page, boxes.slice(0, 1), theme), [24 * scale]);
        }
      }
    }
  });
}

test('可按 Tab 依次听到原文和改文，用空格保留、回车采纳，单步撤销重做后重开', async (t) => {
  const note = await openNote(t, markdown, { prepare: proposals(samples) });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  await page.locator('[contenteditable=true]').first().focus();
  await page.keyboard.press('Tab');
  const first = sides.first();
  assert.equal(await first.evaluate(el => el === document.activeElement), true);
  assert.match(await first.getAttribute('aria-label'), /保留原文.*迟/);
  const side = sides.nth(1);
  const normal = await side.boundingBox();
  await page.keyboard.press('Tab');
  assert.equal(await side.evaluate(el => el === document.activeElement), true);
  assert.match(await side.getAttribute('aria-label'), /采纳建议.*早/);
  assert.deepEqual(await side.boundingBox(), normal);
  assert.deepEqual(await side.evaluate(el => [getComputedStyle(el).outlineWidth, getComputedStyle(el).backgroundColor]),
    ['2px', 'rgb(228, 244, 235)']);

  async function press(key, status, expected) {
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok(), { timeout: 5000 }),
      page.keyboard.press(key),
    ]);
    const list = (await listSuggestions(docPath)).suggestions;
    assert.equal(list.find(s => s.id === 'change-0').status, status);
    assert.equal(readFileSync(docPath, 'utf8'), expected);
  }
  await press('Enter', 'accepted', markdown.replace('迟', '早'));
  await press('ControlOrMeta+z', 'pending', markdown);
  await sides.first().focus();
  await press('Space', 'rejected', markdown);
  await press('ControlOrMeta+z', 'pending', markdown);
  await press('ControlOrMeta+Shift+z', 'rejected', markdown);
  await page.reload();
  await sides.first().waitFor();
  assert.deepEqual(await sides.allTextContents(), samples.slice(1).flat());
  assert.ok(await page.getByText('来得迟', { exact: false }).first().isVisible());
});

test('纯删除无邻字时保留可选动作，纯增删借用上下文不改动邻字', async (t) => {
  const source = '保留左右\n\n整段取消\n\n找出多余字\n\n> 未触碰  的引用\n';
  const note = await openNote(t, source, { prepare: proposals([['左右', '左和右'], ['整段取消', ''], ['多余', '']]) });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  const text = await sides.allTextContents();
  assert.equal(text.length, 6);
  assert.match(text[3], /删除/);
  assert.ok(text.every(s => s.trim()));
  for (let n = 0; n < 3; n++) {
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok(), { timeout: 5000 }),
      sides.nth(1).click(),
    ]);
  }
  assert.equal(readFileSync(docPath, 'utf8'), '保留左和右\n\n\n\n找出字\n\n> 未触碰  的引用\n');
  assert.deepEqual((await listSuggestions(docPath)).suggestions.map(s => s.status), Array(3).fill('accepted'));
});

test('拖选、复制与触屏滑动不会裁决或写入', async (t) => {
  const source = markdown + '\n下方还有文字。\n'.repeat(50);
  const note = await openNote(t, source, {
    context: { hasTouch: true, viewport: { width: 390, height: 720 } }, prepare: proposals(samples),
  });
  if (!note) return;
  const { page, docPath } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  const { x, y, width } = await sides.nth(5).boundingBox();
  await page.mouse.move(x + 5, y + 10);
  await page.mouse.down();
  await page.mouse.move(x + width - 5, y + 10, { steps: 12 });
  await page.mouse.up();
  assert.match(await page.evaluate(() => getSelection().toString()), /开放北馆/);
  await page.keyboard.press('ControlOrMeta+c');
  assert.equal(await sides.count(), 8);
  await page.mouse.click(8, 150);
  const cdp = await page.context().newCDPSession(page);
  for (let d = 0; d <= 110; d += 10) {
    await cdp.send('Input.dispatchTouchEvent', { type: d ? 'touchMove' : 'touchStart', touchPoints: [{ x: x + 20, y: y + 10 - d }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(startY => [...document.querySelectorAll('[role=button]')]
    .find(el => el.textContent.includes('今天开放北馆'))?.getBoundingClientRect().top < startY - 20, y, { timeout: 3000 });
  assert.equal(await sides.count(), 8);
  assert.equal(readFileSync(docPath, 'utf8'), source);
  assert.ok((await listSuggestions(docPath)).suggestions.every(s => s.status === 'pending'));
});

test('纯删除借字不会拆开组合表情或重音字母', async (t) => {
  const note = await openNote(t, '人物👩‍🎨删除词\n\ncafé尾字\n', { prepare: proposals([['删除词', ''], ['尾字', '']]) });
  if (!note) return;
  const { page } = note;
  const sides = revisions(page);
  await sides.first().waitFor();
  for (const text of await sides.allTextContents()) {
    assert.ok(!/[\uD800-\uDFFF\u0301]/u.test(text.replace('é', '')), text);
  }
});
