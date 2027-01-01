import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildSurface, claimTask, completeTask, listSuggestions, listTasks, pushSuggestions, startServer } from '../scripts/api.mjs';
import { runCommand } from '../scripts/lib/command-worker.mjs';
import { makeTempDoc, openNote } from './lib/browser.mjs';

const source = '# 季报\n\n一季度增长 10%。\n\n二季度增长 20%。\n\n三季度增长 30%。\n';
const flags = ['一季度增长 10%', '二季度增长 20%', '三季度增长 30%'].map((exact, i) => ({
  id: 'abc'[i], kind: 'flag', exact, reason: '核对增速',
}));

async function claimed(t, session_id = null) {
  const { docPath, dir } = makeTempDoc(source);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = await buildSurface({ docPath });
  const surface = { file: built.surface_path, host: 'dsh', projectRoot: dir, data: built.surface };
  const command = (route, body = {}) => runCommand(surface, { route, body });
  await pushSuggestions(docPath, flags);
  for (const { id } of flags) await command('suggest_decide', { id, decision: 'check' });
  const { task } = await command('flags_verify');
  await claimTask(docPath, { task_id: task.id, session_id });
  return { docPath, command, task_id: task.id };
}

test('verified and unresolved outcomes retain their own reasons across completion and both hosts', async t => {
  const { docPath, command, task_id } = await claimed(t);
  const verified = { task_id, flag_id: 'a', reason: '与一季报一致' };
  const uncertain = { task_id, flag_id: 'c', reason: '缺少三季报' };
  const input = { unresolved: [uncertain], dismiss: [verified] };
  const out = await pushSuggestions(docPath, input);
  assert.deepEqual(out.dismissed, ['a']);
  assert.equal(out.flag_results.length, 2);
  await completeTask(docPath, { task_id });
  assert.equal((await pushSuggestions(docPath, input)).ok, true);
  const { suggestions } = await command('suggestions');
  assert.deepEqual(suggestions.map(s => s.status), ['dismissed', 'checked', 'checked']);
  assert.deepEqual(suggestions[0].flag_results, [{ ...verified, outcome: 'verified' }]);
  assert.equal(suggestions[1].flag_results, undefined);
  assert.deepEqual(suggestions[2].flag_results, [{ ...uncertain, outcome: 'unresolved' }]);
  const srv = await startServer({ docPath });
  t.after(() => srv.close());
  const local = await (await fetch(srv.baseUrl + '/api/suggestions')).json();
  assert.deepEqual(local.suggestions, suggestions);
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('retry after partial commit reuses its own revision and cannot dismiss a rejected or unrelated item', async t => {
  const { docPath, task_id } = await claimed(t);
  const good = { task_id, flag_id: 'b', exact: '20%', replacement: '22%' };
  const bad = { task_id, flag_id: 'a', id: 'missing', exact: '营收', replacement: '利润' };
  const unrelated = { task_id, flag_id: 'a', exact: '30%', replacement: '22%' };
  const first = await pushSuggestions(docPath, [bad, good, unrelated]);
  assert.equal(first.status, 'partial');
  assert.deepEqual(first.rejected.map(r => r.index), [0, 2]);
  const revision_id = first.added[0].id;
  const again = await pushSuggestions(docPath, [good]);
  assert.equal(again.added[0].id, revision_id);
  const dismiss = { task_id, flag_id: 'b', revision_id, reason: '二季报已更正' };
  const result = await pushSuggestions(docPath, { dismiss: [
    { ...dismiss, flag_id: 'a', revision_id: 'missing' }, dismiss, { ...dismiss, flag_id: 'a' }, dismiss,
  ] });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.dismissed, ['b']);
  assert.deepEqual(result.rejected.map(r => r.index), [0, 2]);
  assert.deepEqual(result.flag_results, [{ ...dismiss, outcome: 'revision' }]);
  const { suggestions } = await listSuggestions(docPath);
  assert.deepEqual(suggestions.map(s => s.status), ['checked', 'dismissed', 'checked', 'pending']);
  assert.deepEqual(suggestions[1].flag_results, result.flag_results);
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('stale, already decided or superseded revisions never erase a question or reopen the author’s decision', async t => {
  const { docPath, task_id, command } = await claimed(t);
  const revision = { task_id, flag_id: 'b', id: 'rev', exact: '20%', replacement: '22%' };
  const dismiss = [{ task_id, flag_id: 'b', revision_id: revision.id, reason: '二季报已更正' }];
  assert.equal((await pushSuggestions(docPath, [revision])).ok, true);
  writeFileSync(docPath, source.replace('二季度', '上半年'));
  assert.equal((await pushSuggestions(docPath, { dismiss })).ok, false);
  writeFileSync(docPath, source);
  await command('suggest_decide', { decision: 'reject', id: 'rev' });
  assert.equal((await pushSuggestions(docPath, { dismiss })).ok, false);
  assert.equal((await pushSuggestions(docPath, [revision])).ok, false);
  assert.equal((await pushSuggestions(docPath, [{ id: 'rev', exact: '10%', replacement: '12%' }])).ok, false);
  await completeTask(docPath, { task_id });
  const next = await command('flags_verify', { ids: ['b'] });
  await claimTask(docPath, { task_id: next.task.id });
  assert.equal((await pushSuggestions(docPath, { dismiss: [{ task_id, flag_id: 'b', reason: '旧任务回执' }] })).ok, false);
  assert.deepEqual((await listSuggestions(docPath)).suggestions.map(s => s.status),
    ['checked', 'checked', 'checked', 'rejected']);
});

test('B7 · reopen the three results, follow a revision, accept all and retry only the outstanding question', async t => {
  const note = await openNote(t, source, { prepare: path => pushSuggestions(path, flags) });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  for (const { exact } of flags) await page.getByRole('checkbox', { name: '选择跟进 ' + exact }).check();
  await page.getByRole('button', { name: '提交存疑 (3)' }).click();
  await page.getByText('已排队', { exact: true }).first().waitFor();
  const [task] = (await listTasks(docPath)).tasks;
  const task_id = task.id;
  await claimTask(docPath, { task_id });
  const { added } = await pushSuggestions(docPath, [{ task_id, flag_id: 'b', exact: '20%', replacement: '22%' }]);
  const receipt = await pushSuggestions(docPath, {
    dismiss: [
      { task_id, flag_id: 'b', revision_id: added[0].id, reason: '二季报已更正' },
      { task_id, flag_id: 'a', reason: '与一季报一致' },
    ],
    unresolved: [{ task_id, flag_id: 'c', reason: '缺少三季报' }],
  });
  assert.equal(receipt.ok, true);
  await completeTask(docPath, { task_id });
  await page.getByText('待确认 · 缺少三季报').waitFor();
  await page.reload();
  await page.getByRole('button', { name: '已处理存疑 (2)' }).click();
  await page.getByRole('button', { name: /一季度增长.*已查清.*与一季报一致/ }).waitFor();
  await page.getByRole('button', { name: /二季度增长.*待裁决.*二季报已更正/ }).click();
  assert.equal(await page.getByRole('button', { name: /撤回编辑/ }).count(), 0);
  assert.equal(readFileSync(docPath, 'utf8'), source);
  const saved = page.waitForResponse(r => r.url().endsWith('/api/sync') && r.request().method() === 'POST');
  await page.getByRole('button', { name: /全部采纳/ }).click();
  assert.ok((await (await saved).json()).ok);
  assert.equal(readFileSync(docPath, 'utf8'), source.replace('20%', '22%'));
  await page.getByRole('button', { name: /二季度增长.*已采纳.*二季报已更正/ }).waitFor();
  await page.getByRole('button', { name: '提交存疑 (1)' }).click();
  await page.getByText('已排队', { exact: true }).first().waitFor();
  const [next] = (await listTasks(docPath)).tasks;
  assert.deepEqual(next.items.map(i => i.suggestion_id), ['c']);
});

test('a conversion requires an earlier receipt, and takeover blocks subsequent writes by the old owner', async t => {
  const { docPath, task_id } = await claimed(t, 'old');
  const suggestion = { task_id, flag_id: 'b', id: 'rev', exact: '20%', replacement: '22%' };
  const dismiss = [{ task_id, flag_id: 'b', revision_id: 'rev', reason: '二季报已更正' }];
  const first = await pushSuggestions(docPath, { suggestions: [suggestion], dismiss });
  assert.equal(first.status, 'partial');
  assert.equal(first.added.length, 1);
  assert.deepEqual(first.dismissed, []);
  const srv = await startServer({ docPath, takeover: true, sessionId: 'new' });
  t.after(() => srv.close());
  const late = await pushSuggestions(docPath, { dismiss });
  assert.equal(late.rejected[0].code, 'session_superseded');
  assert.equal((await listSuggestions(docPath)).suggestions[1].status, 'checked');
});

test('a mixed batch cannot fall back to unchecked dismissal when a linked revision fails', async t => {
  const { docPath, task_id } = await claimed(t);
  const result = await pushSuggestions(docPath, {
    suggestions: [
      { task_id, flag_id: 'a', exact: '没有匹配', replacement: '11%' },
      { task_id, flag_id: 'b', exact: '20%', replacement: '22%' },
    ],
    dismiss: ['a', { task_id, flag_id: 'b', reason: '缺少修订回执' }, 'c'],
  });
  assert.deepEqual(result.dismissed, ['c']);
  assert.equal(result.rejected[0].flag_id, 'a');
  assert.equal(result.rejected[0].task_id, task_id);
  assert.deepEqual((await listSuggestions(docPath)).suggestions.map(s => s.status),
    ['checked', 'checked', 'dismissed', 'pending']);
});
