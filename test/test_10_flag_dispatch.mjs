import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildSurface, cancelTask, claimTask, completeTask, dismissFlags, listTasks, pushSuggestions, startServer } from '../scripts/api.mjs';
import { runCommand } from '../scripts/lib/command-worker.mjs';
import { makeTempDoc, openNote } from './lib/browser.mjs';

const source = '# 初稿\n\n第一季度增长 20%。\n\n第二季度增长 30%。\n\n第三季度增长 40%。\n';
const flags = ['第一季度增长 20%', '第二季度增长 30%', '第三季度增长 40%'].map((exact, index) => ({
  id: 'abc'[index], kind: 'flag', exact, reason: '确认增速', detail: '参照季度报告',
}));

async function draft(t) {
  const { docPath, dir } = makeTempDoc(source);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = await buildSurface({ docPath });
  const surface = { file: built.surface_path, host: 'dsh', projectRoot: dir, data: built.surface };
  const command = (route, body = {}) => runCommand(surface, { route, body });
  await pushSuggestions(docPath, [...flags, { id: 'r', exact: '初稿', replacement: '新稿' }]);
  for (const id of ['a', 'b']) {
    assert.equal((await command('suggest_decide', { id, decision: 'check' })).ok, true);
  }
  return { docPath, command };
}

test('explicit requests validate each checked flag against the latest original text', async (t) => {
  const { docPath, command } = await draft(t);
  for (const ids of [['c'], [], 'a', [null], ['r'], ['missing']]) {
    const receipt = await command('flags_verify', { ids });
    assert.equal(receipt.ok, false, JSON.stringify(ids));
    assert.equal(receipt.code, 'flags_empty');
  }
  await dismissFlags(docPath, ['c']);
  const edited = source.replace('20%', '21%');
  writeFileSync(docPath, edited);
  const receipt = await command('flags_verify', { ids: ['a', 'b', 'b', 'c', 'missing', 'r'] });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.task.items.map(item => item.suggestion_id), ['b']);
  assert.deepEqual(receipt.results.map(item => item.code || item.status),
    ['suggestion_stale', 'created', 'duplicate', 'flag_unchecked', 'suggest_missing', 'suggest_kind']);
  assert.equal(receipt.results[2].task_id, receipt.task.id);
  assert.equal((await listTasks(docPath)).tasks.length, 1);
  assert.equal(readFileSync(docPath, 'utf8'), edited);
});

test('unbound overlapping dispatches save once per new batch without waking, then retry after completion or cancellation', async (t) => {
  const { docPath, command } = await draft(t);
  await command('suggest_decide', { id: 'c', decision: 'check' });
  const send = ids => command('flags_verify', { ids });
  const receipts = await Promise.all([send(['a','b']), send(['b','c']), send(['a','b'])]);
  assert.equal(receipts.filter(r => r.created).length, 2);
  assert.ok(receipts.every(r => r.dispatch.channel === 'tasks'));
  const active = (await listTasks(docPath)).tasks;
  assert.deepEqual(active.flatMap(task => task.items.map(item => item.suggestion_id)).sort(), ['a','b','c']);
  const owner = active.find(task => task.items.some(item => item.suggestion_id === 'b'));
  for (const receipt of receipts) {
    assert.equal(receipt.results.find(item => item.id === 'b').task_id, owner.id);
  }
  await claimTask(docPath, { task_id: owner.id });
  const retry = await send(['b']);
  assert.equal(retry.task.id, owner.id);
  assert.equal(retry.task.status, 'claimed');
  assert.equal(retry.results[0].status, 'existing');
  assert.equal(retry.dispatch.channel, 'tasks');
  await completeTask(docPath, { task_id: owner.id });
  const again = await send(['b']);
  assert.notEqual(again.task.id, owner.id);
  await cancelTask(docPath, { task_id: again.task.id });
  assert.equal((await send(['b'])).results[0].status, 'created');
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('takeover queued during authorization prevents dispatch with the superseded credentials', async (t) => {
  const { docPath, command } = await draft(t);
  const old = await startServer({ docPath, sessionId: 'previous' });
  t.after(() => old.close());
  const [receipt, current] = await Promise.all([
    command('flags_verify', { session_id: old.sessionId, bind_token: old.bindToken }),
    startServer({ docPath, takeover: true, sessionId: 'current' }),
  ]);
  t.after(() => current.close());
  assert.equal(receipt.code, 'session_superseded');
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  const body = { session_id: current.sessionId, bind_token: current.bindToken };
  const send = async () => (await fetch(current.baseUrl + '/api/flags/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const [first, second] = await Promise.all([send(), send()]);
  assert.equal(first.task.session_id, 'current');
  assert.equal(first.task.id, second.task.id);
  assert.deepEqual([first.created, second.created].sort(), [false, true]);
  assert.equal((await command('flags_verify', body)).dispatch.channel, 'tasks');
});

test('moved text remains dispatchable, identical copies without a unique match are stale', async (t) => {
  const { docPath, command } = await draft(t);
  writeFileSync(docPath, source + '\n' + source);
  const res = await command('flags_verify', { ids: ['b'] });
  assert.equal(res.ok, false);
  assert.equal(res.details.results[0].code, 'suggestion_stale');
  const snapshot = await command('suggestions');
  assert.equal(snapshot.suggestions.find(s => s.id === 'b').status, 'stale');
  writeFileSync(docPath, '前言\n\n' + source);
  const moved = await command('flags_verify', { ids: ['b'] });
  assert.equal(moved.task.items[0].resolved.from, ('前言\n\n' + source).indexOf(flags[1].exact));
});

test('B7/B8 · flags alone can be selected, dispatched and tracked after reload without submitting draft notes', async t => {
  const note = await openNote(t, source, { prepare: doc => pushSuggestions(doc, [flags[0]]) });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  await page.request.post(note.srv.baseUrl + '/api/note', { data: { text: '单独批注', scope: 'doc' } });
  const badge = page.getByRole('checkbox', { name: /第一季度增长/ }).first();
  await badge.click();
  await page.getByText('确认增速 · 参照季度报告', { exact: true }).waitFor();
  const checkbox = page.getByRole('checkbox', { name: /第一季度增长/ }).last();
  assert.equal(await checkbox.isChecked(), true);
  await checkbox.uncheck();
  await page.getByRole('checkbox', { name: /第一季度增长/, checked: false }).first().waitFor();
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  await badge.click();
  const submit = page.getByRole('button', { name: '提交存疑 (1)' });
  await submit.click();
  await page.getByText('已排队', { exact: true }).first().waitFor();
  await submit.waitFor({ state: 'hidden' });
  const { tasks } = await listTasks(docPath);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].kind, 'flag_verify');
  const notes = await (await page.request.get(note.srv.baseUrl + '/api/notes')).json();
  assert.equal(notes.notes[0].status, 'draft');
  await page.reload();
  await page.getByText('已排队', { exact: true }).first().waitFor();
  await claimTask(docPath, { task_id: tasks[0].id });
  await page.getByText('跟进中', { exact: true }).first().waitFor();
  await page.reload();
  await page.getByText('跟进中', { exact: true }).first().waitFor();
  await completeTask(docPath, { task_id: tasks[0].id });
  await submit.waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B8 · narrow drawer retries failed saves and failed dispatch without losing the selection', async t => {
  const note = await openNote(t, source, {
    prepare: doc => pushSuggestions(doc, [flags[0]]),
    context: { viewport: { width: 390, height: 844 } },
  });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  await page.route('**/api/sync', route => route.abort());
  await page.getByRole('heading', { name: '初稿' }).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('修订');
  await page.getByRole('checkbox', { name: /选中存疑.*第一季度增长/ }).click();
  const submit = page.getByRole('button', { name: '提交存疑 (1)' });
  await submit.click();
  await page.getByText(/正文尚未保存/).filter({ visible: true }).first().waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), source);
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  await page.unroute('**/api/sync');
  await page.route('**/api/flags/verify', route => route.abort());
  await submit.click();
  await page.getByText(/存疑提交失败/).filter({ visible: true }).first().waitFor();
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  const saved = readFileSync(docPath, 'utf8');
  assert.ok(saved.includes('修订'));
  assert.equal(await page.getByRole('checkbox', { name: /选择跟进/ }).isChecked(), true);
  await page.unroute('**/api/flags/verify');
  await submit.click();
  await page.getByText('已排队', { exact: true }).first().waitFor();
  assert.equal((await listTasks(docPath)).tasks.length, 1);
  assert.equal(readFileSync(docPath, 'utf8'), saved);
});

test('B8 · reconnect recovers claims missed while the document server was unavailable', async t => {
  const note = await openNote(t, source, { prepare: doc => pushSuggestions(doc, [flags[0]]) });
  if (!note) return;
  const { page, docPath, srv } = note;
  page.setDefaultTimeout(8000);
  await page.getByRole('checkbox', { name: /选中存疑.*第一季度增长/ }).click();
  await page.getByRole('button', { name: '提交存疑 (1)' }).click();
  await page.getByText('已排队', { exact: true }).first().waitFor();
  const [task] = (await listTasks(docPath)).tasks;
  await srv.close();
  await claimTask(docPath, { task_id: task.id });
  const restarted = await startServer({ docPath, port: srv.port, idleExitGraceMs: 0 });
  t.after(() => restarted.close());
  await page.getByText('跟进中', { exact: true }).first().waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('待领取或认领后不得通过同 ID 改写原存疑或换成修订', async t => {
  const { docPath, command } = await draft(t);
  const { task } = await command('flags_verify', { ids: ['a'] });
  for (const item of [{ ...flags[1], id: 'a' }, { id: 'a', exact: '初稿', replacement: '抢占' }]) {
    const result = await pushSuggestions(docPath, [item]);
    assert.equal(result.rejected[0]?.code, 'flag_locked');
    const [flag] = (await command('suggestions')).suggestions;
    assert.equal(flag.status, 'checked');
    assert.equal(flag.anchor.exact, flags[0].exact);
    if (item.kind === 'flag') await claimTask(docPath, { task_id: task.id });
  }
});

test('接管排在授权之后、写入之前时，旧窗口不能增删或派发批注、恢复历史', async t => {
  const { docPath, command } = await draft(t);
  const { note } = await command('note_add', { scope: 'doc', text: '初始批注' });
  const changed = source + '\n作者新稿。\n';
  await command('sync', { content: changed });
  const history = await command('history');
  const old = await startServer({ docPath, sessionId: 'previous' });
  t.after(() => old.close());
  const pending = [
    ['note_add', { scope: 'doc', text: '旧消息' }],
    ['note_update', { id: note.id, text: '旧消息' }],
    ['note_submit', {}],
    ['note_reopen', { id: note.id }],
    ['note_delete', { id: note.id }],
    ['restore', { id: history.versions[0].id }],
  ].map(([route, body]) => command(route, { ...body, session_id: old.sessionId, bind_token: old.bindToken }));
  const current = await startServer({ docPath, takeover: true, sessionId: 'current' });
  t.after(() => current.close());
  for (const res of await Promise.all(pending)) assert.equal(res.code, 'session_superseded');
  assert.deepEqual((await command('notes')).notes.map(n => n.text), ['初始批注']);
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  assert.equal(readFileSync(docPath, 'utf8'), changed);
});
