import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openNote } from './lib/browser.mjs';
import { listSuggestions, pushSuggestions } from '../scripts/api.mjs';

test('B5 · 同段订正数字、保留语气，连续两次撤销后两项均待决', async t => {
  const source = '## 到店\n\n**周一**共接待 14 人，或许需要加座。\n\n[来源]:   https://example.org/\n';
  const received = [
    { exact: '14', replacement: '23', reason: '核对当日记录' },
    { exact: '或许', replacement: '一定', reason: '语气更肯定' },
  ];
  const note = await openNote(t, source, { prepare: async file => {
    const receipt = await pushSuggestions(file, received);
    assert.equal(receipt.added.length, 2);
    assert.equal(readFileSync(file, 'utf8'), source);
  } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  async function verify(action, states, text) {
    const saved = page.waitForResponse(r => r.url().endsWith('/api/sync'));
    await action();
    assert.ok((await (await saved).json()).ok);
    assert.deepEqual((await listSuggestions(docPath)).suggestions.map(s => s.status), states);
    assert.equal(readFileSync(docPath, 'utf8'), text);
  }
  const corrected = source.replace('14', '23');
  const undo = () => page.keyboard.press('ControlOrMeta+z');
  await verify(() => page.getByRole('button', { name: /采纳建议.*23/ }).click(), ['accepted', 'pending'], corrected);
  await verify(() => page.getByRole('button', { name: /保留原文.*或许/ }).click(), ['accepted', 'rejected'], corrected);
  await verify(undo, ['accepted', 'pending'], corrected);
  await verify(undo, ['pending', 'pending'], source);
  await page.reload();
  await page.getByRole('button', { name: /采纳建议.*23/ }).waitFor();
  await page.getByRole('button', { name: /保留原文.*或许/ }).waitFor();
});

test('B5 · 部分成功后只补交有歧义的原文，采纳仅改对应章节，存疑保留', async t => {
  const source = '## 北店\n\n暂定开业。\n\n## 南店\n\n暂定开业。**本周**接待 14 人。下周满座。\n';
  const received = [
    { exact: '14', replacement: '23', reason: '按登记表更正' },
    { exact: '暂定', replacement: '如期', reason: '南店已确认' },
    { kind: 'flag', exact: '下周满座', reason: '还缺预订表' },
  ];
  const note = await openNote(t, source, { prepare: async file => {
    const first = await pushSuggestions(file, received);
    assert.equal(first.status, 'partial');
    assert.deepEqual(first.added.map(s => [s.kind, s.resolved.status]), [['replace', 'resolved'], ['flag', 'resolved']]);
    assert.deepEqual(first.rejected.map(r => [r.index, r.code, r.match_count]), [[1, 'anchor_ambiguous', 2]]);
    const [failure] = first.rejected;
    assert.deepEqual(failure.candidates.map(c => c.line), [3, 7]);
    const retry = await pushSuggestions(file, [{ ...received[failure.index], headingPath: ['南店'] }]);
    assert.equal(retry.status, 'ok');
    assert.deepEqual(retry.added.map(s => s.resolved.from), [source.lastIndexOf('暂定')]);
    assert.equal(readFileSync(file, 'utf8'), source);
  } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  const accept = page.getByRole('button', { name: /^采纳建议/ });
  await accept.first().waitFor();
  assert.deepEqual(await accept.allTextContents(), ['如期', '23']);
  await page.getByRole('checkbox', { name: '选择跟进 下周满座' }).waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), source);
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok()),
    page.getByRole('button', { name: /全部采纳/ }).click(),
  ]);
  assert.equal(readFileSync(docPath, 'utf8'), source.replace('暂定开业。**', '如期开业。**').replace('14', '23'));
  const { suggestions } = await listSuggestions(docPath);
  assert.deepEqual(suggestions.map(s => s.status), ['accepted', 'pending', 'accepted']);
  assert.equal(suggestions[1].resolved.status, 'resolved');
});

test('B5 · 更新理由仍只裁决一条完整的条件句，撤销恢复同一锚点', async t => {
  const exact = '只要提前登记，就会有座位。';
  const replacement = '即使提前登记，也未必有座位。';
  const source = '先看公告。' + exact + '其余安排不变。\n';
  const proposal = { exact, replacement, reason: '调整语气' };
  const note = await openNote(t, source, { prepare: async file => {
    const { added: [first] } = await pushSuggestions(file, [proposal]);
    const reason = '登记只提供排队资格';
    const updated = await pushSuggestions(file, [{ ...proposal, id: first.id, reason }]);
    assert.equal(updated.added[0].reason, reason);
    assert.deepEqual(updated.added[0].anchor, first.anchor);
  } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  const [original] = (await listSuggestions(docPath)).suggestions;
  async function verify(action, status, expected) {
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/api/sync') && r.ok()), action()]);
    assert.equal(readFileSync(docPath, 'utf8'), expected);
    const { suggestions } = await listSuggestions(docPath);
    assert.deepEqual(suggestions.map(s => [s.id, s.status, s.anchor]), [[original.id, status, original.anchor]]);
  }
  const undo = () => page.keyboard.press('ControlOrMeta+z');
  await verify(() => page.getByRole('button', { name: /^保留原文.*只要/ }).click(), 'rejected', source);
  await verify(undo, 'pending', source);
  await verify(() => page.getByRole('button', { name: /^采纳建议.*也未必/ }).click(), 'accepted', source.replace(exact, replacement));
  await verify(undo, 'pending', source);
});
