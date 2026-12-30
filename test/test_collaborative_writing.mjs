import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openNote } from './lib/browser.mjs';
import { claimTask, completeTask, listSuggestions, listTasks, pushSuggestions } from '../scripts/api.mjs';

const paragraph = '只要夜场延长开放，进馆的人就会更多。';
const revision = '即使夜场延长开放，进馆的人也未必更多。';
const last = '人们愿意停下脚步。';
const source = [
  '# 夜场', '', '广场上新设了 24 把椅子，日落后很安静。', '',
  paragraph, '', '## 灯亮起来', '', last, '',
].join('\n');

for (const narrow of [false, true]) {
  test('连续写作、同时回稿、预览定稿与重开后核查 · ' + (narrow ? '窄屏触控' : '桌面'), async t => {
    const context = narrow ? { viewport: { width: 320, height: 745 }, hasTouch: true, colorScheme: 'dark' } : {};
    const note = await openNote(t, source, { context });
    if (!note) return;
    const { page, docPath } = note;
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const body = () => readFileSync(docPath, 'utf8');
    const button = name => page.getByRole('button', { name });
    const sync = () => page.waitForResponse(r => r.url().endsWith('/api/sync') && r.request().method() === 'POST');
    const goToEnd = async text => {
      await page.getByText(text, { exact: true }).click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End');
    };

    await goToEnd(paragraph);
    await page.keyboard.press('ControlOrMeta+k');
    const draft = page.getByPlaceholder(/写下批注/);
    await draft.fill('避免因果过度推断。');
    await draft.press('ControlOrMeta+Enter');
    await page.getByText('已派发', { exact: true }).waitFor();
    if (narrow && await button(/^收起批注$/).count()) await page.keyboard.press('Escape');
    const [job] = (await listTasks(docPath)).tasks;
    assert.equal(job.kind, 'notes');
    assert.equal(job.items.length, 1);
    assert.ok((await claimTask(docPath, { task_id: job.id })).ok);

    await goToEnd(last);
    const ime = await page.context().newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: 'wan', selectionStart: 3, selectionEnd: 3 });
    const result = await pushSuggestions(docPath, [
      { exact: paragraph, replacement: revision },
      { exact: '安静', replacement: '热闹' },
      { kind: 'flag', exact: '24 把椅子', reason: '含门边两把吗？' },
      { exact: '停下脚步', replacement: '在此停留' },
    ]);
    assert.equal(result.added.length, 4);
    await completeTask(docPath, { task_id: job.id });
    await button(/采纳建议.*即使/).waitFor();
    assert.equal(await button(/采纳建议.*在此/).count(), 0);
    const typing = sync();
    await ime.send('Input.insertText', { text: '晚风吹过。' });
    assert.ok((await (await typing).json()).ok);
    const written = source.replace(last, last + '晚风吹过。');
    assert.equal(body(), written);
    await button(/采纳建议.*在此/).waitFor();
    const rejected = sync();
    await button(/保留原文.*安静/).click();
    assert.ok((await (await rejected).json()).ok);

    await button(/预览修改稿/).click();
    const preview = page.getByRole('region', { name: '修改稿预览' });
    const projected = await preview.innerText();
    assert.ok(projected.includes(revision));
    assert.ok(projected.includes('在此停留。晚风吹过。'));
    await page.keyboard.press('Escape');
    await preview.waitFor({ state: 'detached' });
    assert.equal(body(), written);
    const saving = sync();
    await button(/全部采纳/).click();
    assert.ok((await (await saving).json()).ok);
    const accepted = written.replace(paragraph, revision).replace('停下脚步', '在此停留');
    assert.equal(body(), accepted);

    await page.reload();
    await page.getByText(revision, { exact: true }).waitFor();
    if (narrow) await button(/^展开批注$/).tap();
    await page.getByRole('checkbox', { name: '选择跟进 24 把椅子' }).check();
    await button(/提交存疑/).click();
    await page.getByText('已排队', { exact: true }).first().waitFor();
    const [task] = (await listTasks(docPath)).tasks;
    assert.equal(task.kind, 'flag_verify');
    assert.ok((await claimTask(docPath, { task_id: task.id })).ok);
    const response = await pushSuggestions(docPath, {
      dismiss: [{ task_id: task.id, flag_id: task.items[0].suggestion_id, reason: '现场复核含两把' }],
    });
    assert.ok(response.ok);
    await completeTask(docPath, { task_id: task.id });
    await page.getByText(/已处理存疑/).first().waitFor({ state: 'attached' });
    if (await button(/^展开批注$/).count()) await button(/^展开批注$/).click();
    await button(/已处理存疑/).click();
    await page.getByText(/现场复核含两把/).first().waitFor();
    assert.equal(body(), accepted);
    assert.deepEqual((await listTasks(docPath)).tasks, []);
    assert.deepEqual((await listSuggestions(docPath)).suggestions.map(s => s.status),
      ['accepted', 'rejected', 'dismissed', 'accepted']);
    assert.deepEqual(errors, []);
  });
}
