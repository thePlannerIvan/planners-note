import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { buildSurface, pushSuggestions, startServer } from '../scripts/api.mjs';
import { runCommand } from '../scripts/lib/command-worker.mjs';
import { openNote } from './lib/browser.mjs';

function pauseResponse() {
  let resume;
  const held = new Promise((resolve) => { resume = resolve; });
  return { held, resume };
}

async function startComposition(page, text, left = 0) {
  const paragraph = page.getByText(text, { exact: true });
  await paragraph.evaluate((p) => p.scrollIntoView({ block: 'center' }));
  await paragraph.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
  for (let i = 0; i < left; i++) await page.keyboard.press('ArrowLeft');
  const ime = await page.context().newCDPSession(page);
  await ime.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  return ime;
}

const caret = (page) => page.evaluate(() => {
  const selection = getSelection();
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  return { text: selection.focusNode.textContent, offset: selection.focusOffset, collapsed: selection.isCollapsed,
    focused: document.activeElement.isContentEditable, top: rect.top, left: rect.left };
});

test('中文输入时只呈现异段回稿，跨段建议整条暂缓，候选上屏后可一次撤销', async (t) => {
  const padding = '铺垫文字。\n\n'.repeat(26);
  const markdown = padding + '先读上段。\n\n跨段开头。\n\n跨段结尾。本句还在写。\n\n' + padding;
  const note = await openNote(t, markdown);
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(6000);
  const ime = await startComposition(page, '跨段结尾。本句还在写。');
  const before = await caret(page);
  assert.match(before.text, /zhong$/);
  assert.ok((await pushSuggestions(docPath, [
    { id: 'a', exact: '先读上段。', replacement: '这里先读已经收到的另一段改稿。'.repeat(5) },
    { id: 'b', exact: '跨段开头。\n\n跨段结尾。', replacement: '合并两段。' },
    { id: 'c', exact: '本句', replacement: '此处' },
  ])).ok);
  await page.getByRole('button', { name: /采纳建议.*另一段改稿/ }).waitFor();
  const bar = page.locator('#reviewMicroBar');
  assert.match(await bar.innerText(), /1\s*\/\s*1/);
  assert.equal(await page.getByRole('button', { name: /采纳建议/ }).count(), 1);
  assert.deepEqual(await caret(page), before);
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/sync'));
  await ime.send('Input.insertText', { text: '中' });
  await page.getByRole('button', { name: /采纳建议.*此处/ }).waitFor();
  assert.match(await bar.innerText(), /1\s*\/\s*3/);
  assert.ok((await (await saved).json()).ok);
  assert.equal(readFileSync(docPath, 'utf8'), markdown.replace('还在写。', '还在写。中'));
  const undone = page.waitForResponse((r) => r.url().endsWith('/api/sync'));
  await page.keyboard.press('ControlOrMeta+z');
  assert.ok((await (await undone).json()).ok);
  assert.equal(readFileSync(docPath, 'utf8'), markdown);
});

test('回稿乱序时只保留同 ID 最新版本，已撤销项不复活，候选改字造成失配可在右栏查看', async (t) => {
  const markdown = '另段提示。\n\n作者修改，临时建议，目标文字。\n';
  const note = await openNote(t, markdown);
  if (!note) return;
  const { page, docPath, srv } = note;
  page.setDefaultTimeout(6000);
  const ime = await startComposition(page, '作者修改，临时建议，目标文字。', 2);
  // Hold one real host response until after two newer versions have arrived.
  const first = page.waitForRequest('**/api/suggestions');
  const oldResponse = pauseResponse();
  const captured = pauseResponse();
  await page.route('**/api/suggestions', async (route) => {
    const response = await route.fetch();
    captured.resume();
    await oldResponse.held;
    await route.fulfill({ response });
  }, { times: 1 });
  const original = [
    { id: 'changed', exact: '目标文字', replacement: '不能覆盖' },
    { id: 'rev', exact: '作者修改', replacement: '旧稿' },
    { id: 'cancel', exact: '临时建议', replacement: '请撤销' },
    { id: 'away', exact: '另段提示', replacement: '早期提示' },
  ];
  assert.ok((await pushSuggestions(docPath, original)).ok);
  const request = await first;
  await captured.held;
  const res = await fetch(srv.baseUrl + '/api/suggest/decide', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: srv.baseUrl },
    body: JSON.stringify({ bind_token: srv.bindToken, session_id: srv.sessionId, id: 'cancel', decision: 'reject' }),
  });
  assert.ok((await res.json()).ok);
  assert.ok((await pushSuggestions(docPath, [
    { ...original[1], replacement: '新稿' }, { ...original[3], replacement: '最新消息' },
  ])).ok);
  const latest = page.getByRole('button', { name: /采纳建议.*最新消息/ });
  await latest.waitFor();
  oldResponse.resume();
  await (await request.response()).finished();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.ok(await latest.isVisible());
  assert.equal(await page.getByRole('button', { name: '直接应用到原文' }).count(), 0);
  await ime.send('Input.insertText', { text: '中' });
  await page.getByRole('button', { name: /采纳建议.*新稿/ }).waitFor();
  await page.getByText(/原文已变动.*目标文字/).waitFor();
  assert.equal(await page.getByRole('button', { name: /采纳建议.*(请撤销|旧稿|不能覆盖)/ }).count(), 0);
  assert.equal(readFileSync(docPath, 'utf8'), markdown.replace('目标文字', '目标文中字'));
});

test('本地监听离线可写，组合期间收到会话接管事件立即只读', async (t) => {
  const note = await openNote(t, '离线写作。\n\n正在输入。\n', { server: { sessionId: 'old' } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  const saved = page.waitForResponse('**/api/sync');
  await page.getByText('离线写作。', { exact: true }).click();
  await page.keyboard.insertText('修改');
  assert.ok((await (await saved).json()).ok);
  const text = readFileSync(docPath, 'utf8');
  assert.match(text, /修改/);
  await startComposition(page, '正在输入。');
  const next = await startServer({ docPath, takeover: true, sessionId: 'new', port: 0, idleExitGraceMs: 0 });
  t.after(() => next.close());
  await page.getByText(/已被.*接管.*禁用/).first().waitFor();
  assert.equal(await page.getByText(/正在输入。/).first().evaluate((p) => p.isContentEditable), false);
  assert.equal(readFileSync(docPath, 'utf8'), text);
});

test('侧栏未收到 changed 事件时也从保存回执识别接管并停止写入', async (t) => {
  const note = await openNote(t, '侧栏离线写作。\n', { server: { sessionId: 'old' } });
  if (!note) return;
  const { browser, dir, docPath } = note;
  const surface = await buildSurface({ docPath, takeover: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  // Connect the actual sidebar command worker without a change feed.
  const host = { file: surface.surface_path, host: 'dsh', projectRoot: dir, data: surface.surface };
  await page.exposeFunction('sendCommand', (request) => runCommand(host, request));
  const bridge = `<script>
    window.__REVIEW_BASE__ = 'http://localhost';
    window.ReviewBridge = { connect: async () => ({
      capabilities: ['command'], command: window.sendCommand, on() {}, asset: path => path,
    }) };
  </script>`;
  await page.setContent(readFileSync(surface.entry_path, 'utf8').replace('{{REVIEW_BRIDGE}}', bridge));
  const paragraph = page.getByText('侧栏离线写作。', { exact: true });
  await paragraph.click();
  assert.equal(await paragraph.evaluate((p) => p.isContentEditable), true);
  const next = await startServer({ docPath, takeover: true, sessionId: 'new', port: 0, idleExitGraceMs: 0 });
  t.after(() => next.close());
  await page.keyboard.insertText('手写');
  await page.getByText(/已被.*接管.*禁用/).first().waitFor();
  assert.equal(await page.getByText(/手写/).first().evaluate((p) => p.isContentEditable), false);
  assert.equal(readFileSync(docPath, 'utf8'), '侧栏离线写作。\n');
});

test('旧保存的合并回执晚于下一段组合输入时，外部移段和作者新字都保留', async (t) => {
  const markdown = '原始引言。\n\n作者第一段。\n\n继续写作。\n';
  const note = await openNote(t, markdown);
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(6000);
  const firstSave = page.waitForRequest('**/api/sync');
  const { held, resume } = pauseResponse();
  await page.route('**/api/sync', async (route) => {
    writeFileSync(docPath, '外部新增。\n\n' + markdown);
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByText('作者第一段。', { exact: true }).click();
  await page.keyboard.insertText('修改');
  const request = await firstSave;
  const ime = await startComposition(page, '继续写作。');
  resume();
  const receipt = await (await request.response()).json();
  assert.ok(receipt.merged);
  const saved = page.waitForResponse('**/api/sync');
  await ime.send('Input.insertText', { text: '中' });
  assert.ok((await (await saved).json()).ok);
  assert.equal(readFileSync(docPath, 'utf8'), receipt.content.replace('继续写作。', '继续写作。中'));
  await page.getByText('外部新增。', { exact: true }).waitFor();
  const cursor = await caret(page);
  assert.equal(cursor.text.slice(0, cursor.offset), '继续写作。中');
  const undo = page.waitForResponse('**/api/sync');
  await page.keyboard.press('ControlOrMeta+z');
  assert.ok((await (await undo).json()).ok);
  assert.equal(readFileSync(docPath, 'utf8'), receipt.content);
});
