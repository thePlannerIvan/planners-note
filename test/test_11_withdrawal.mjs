import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildSurface, claimTask, listSuggestions, listTasks, pushSuggestions, startServer } from '../scripts/api.mjs';
import { runCommand } from '../scripts/lib/command-worker.mjs';
import { makeTempDoc, openNote } from './lib/browser.mjs';

const source = '一季度收入增加。二季度收入持平。\n';
async function batch(t, ids) {
  const { docPath, dir } = makeTempDoc(source);
  const server = await startServer({ docPath, sessionId: 'author', port: 0, idleExitGraceMs: 0 });
  t.after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = async (route, data) => (await fetch(server.baseUrl + '/api/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: server.baseUrl },
    body: JSON.stringify({ ...data, session_id: server.sessionId, bind_token: server.bindToken }),
  })).json();
  await pushSuggestions(docPath, ids.map(id => ({ id, exact: id, kind: 'flag', reason: '核查数据', detail: '请看财报' })));
  for (const id of ids) assert.ok((await post('suggest/decide', { id, decision: 'check' })).ok);
  const { task } = await post('flags/verify', { ids });
  const withdraw = flag_ids => post('task/cancel', { task_id: task.id, flag_ids });
  return { docPath, task, withdraw, post };
}

test('B8: withdrawing selected pending flags leaves other items assigned and preserves the question', async t => {
  const { docPath, withdraw, task } = await batch(t, ['一季度', '二季度']);
  for (const invalid of [[], ['不存在'], ['一季度', '不存在']]) {
    assert.equal((await withdraw(invalid)).ok, false);
  }
  assert.ok((await withdraw(['一季度'])).ok);
  const remaining = (await listTasks(docPath)).tasks;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, task.id);
  assert.deepEqual(remaining[0].items.map(x => x.suggestion_id), ['二季度']);
  assert.doesNotMatch(remaining[0].text, /一季度/);
  const original = (await listSuggestions(docPath)).suggestions.find(s => s.id === '一季度');
  assert.deepEqual([original.anchor.exact, original.reason, original.detail], ['一季度', '核查数据', '请看财报']);
  await claimTask(docPath, { task_id: task.id, session_id: 'author' });
  assert.equal((await withdraw(['二季度'])).ok, false);
  assert.equal((await listTasks(docPath)).tasks[0].status, 'claimed');
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B8: concurrent claim and withdrawal of the last item cannot both succeed', async t => {
  const { docPath, withdraw, task } = await batch(t, ['一季度']);
  const [cancel, claim] = await Promise.all([
    withdraw(['一季度']),
    claimTask(docPath, { task_id: task.id, session_id: 'author' }).catch(e => ({ ok: false, code: e.code })),
  ]);
  assert.notEqual(cancel.ok, claim.ok);
  assert.equal((await listTasks(docPath)).tasks.length, claim.ok ? 1 : 0);
  assert.equal((await listSuggestions(docPath)).suggestions[0].reason, '核查数据');
});

test('B8: stale browser actions cannot dismiss, uncheck or reject a flag owned by a task', async t => {
  const { docPath, task, post } = await batch(t, ['一季度']);
  for (const stage of ['pending', 'claimed']) {
    if (stage === 'claimed') await claimTask(docPath, { task_id: task.id, session_id: 'author' });
    for (const decision of ['reopen', 'dismiss', 'reject']) {
      const res = await post('suggest/decide', { id: '一季度', decision });
      assert.equal(res.code, 'flag_locked', stage + ' ' + decision);
    }
    const sync = await post('sync', { content: '不可误写', suggestion_ops: [{ id: '一季度', status: 'dismissed' }] });
    assert.equal(sync.code, 'flag_locked');
    assert.equal((await listSuggestions(docPath)).suggestions[0].status, 'checked');
    assert.equal(readFileSync(docPath, 'utf8'), source);
  }
});

test('B8: undo restores the checked flag only while its dismissal, lease and anchor still match', async t => {
  const id = '一季度';
  const { docPath, withdraw, post } = await batch(t, [id]);
  await withdraw([id]);
  const decide = (decision, version) => post('suggest/decide', { id, decision, expected_updated_at: version });
  const current = async () => (await listSuggestions(docPath)).suggestions[0];
  const original = await current();
  const cleared = await decide('dismiss', original.updated_at);
  assert.equal(cleared.suggestion.status, 'dismissed');
  const version = cleared.suggestion.updated_at;
  assert.equal((await decide('reopen', original.updated_at)).code, 'review_changed');
  writeFileSync(docPath, source.replace('一季度', '上半年'));
  assert.equal((await decide('reopen', version)).code, 'suggestion_stale');
  assert.equal((await current()).status, 'dismissed');
  writeFileSync(docPath, '导语\n\n' + source);
  const restored = await decide('reopen', version);
  assert.equal(restored.suggestion.status, 'checked');
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  const again = await decide('dismiss', restored.suggestion.updated_at);
  await pushSuggestions(docPath, { dismiss: [id] });
  assert.equal((await decide('reopen', again.suggestion.updated_at)).code, 'review_changed');
  assert.equal((await current()).status, 'dismissed');
  const next = await startServer({ docPath, takeover: true, sessionId: 'next' });
  t.after(() => next.close());
  assert.equal((await decide('reopen', version)).code, 'session_superseded');
  assert.equal((await withdraw([id])).code, 'session_superseded');
  assert.equal(readFileSync(docPath, 'utf8'), '导语\n\n' + source);
});

async function review(t, ids) {
  const note = await openNote(t, source, {
    prepare: doc => pushSuggestions(doc, ids.map(id => ({ id, exact: id, kind: 'flag', reason: '核查数据', detail: '请看财报' }))),
  });
  if (!note) return;
  const { page } = note;
  page.setDefaultTimeout(5000);
  const button = name => page.getByRole('button', { name, exact: true });
  const check = id => page.getByRole('checkbox', { name: '选择跟进 ' + id });
  for (const id of ids) await check(id).check();
  return { ...note, button, check };
}

test('B7: clearing a selected question is immediately undoable for five seconds without submitting it', async t => {
  const note = await review(t, ['一季度']);
  if (!note) return;
  const { page, docPath, button, check } = note;
  const clear = button('清除存疑 一季度');
  const undo = button('撤销清除');
  await clear.click();
  await undo.click();
  assert.equal(await check('一季度').isChecked(), true);
  await button('提交存疑 (1)').waitFor();
  await clear.click();
  await undo.waitFor();
  await undo.waitFor({ state: 'hidden', timeout: 6500 });
  await page.reload();
  await page.getByText(source.trim(), { exact: true }).first().waitFor();
  assert.equal(await check('一季度').count(), 0);
  assert.equal((await listSuggestions(docPath)).suggestions[0].status, 'dismissed');
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B8: retry withdrawing one queued item offline, then release or cancel an interrupted follow-up', async t => {
  const note = await review(t, ['一季度', '二季度']);
  if (!note) return;
  const { page, docPath, button, check } = note;
  await button('提交存疑 (2)').click();
  const withdraw = button('仅撤回此条 一季度');
  await withdraw.waitFor();
  await page.route('**/api/task/cancel', route => route.abort());
  await withdraw.click();
  await page.getByText(/存疑操作失败/).filter({ visible: true }).first().waitFor();
  assert.equal((await listTasks(docPath)).tasks[0].items.length, 2);
  await page.unroute('**/api/task/cancel');
  await withdraw.click();
  await button('提交存疑 (1)').waitFor();
  await page.reload();
  await button('仅撤回此条 二季度').waitFor();
  assert.ok(await check('一季度').isEnabled());
  assert.ok(await check('二季度').isDisabled());
  const [job] = (await listTasks(docPath)).tasks;
  assert.deepEqual(job.items.map(i => i.suggestion_id), ['二季度']);
  await claimTask(docPath, { task_id: job.id });
  const recover = button('中断恢复 · 1 条');
  await recover.click();
  assert.equal(await button('仅撤回此条 二季度').count(), 0);
  assert.equal(await button('清除存疑 二季度').count(), 0);
  await button('释放供重新领取').click();
  await button('仅撤回此条 二季度').waitFor();
  assert.equal((await listTasks(docPath)).tasks[0].status, 'pending');
  await claimTask(docPath, { task_id: job.id });
  await recover.click();
  await button('取消跟进，保留存疑').click();
  await button('提交存疑 (2)').waitFor();
  await page.reload();
  await button('提交存疑 (2)').waitFor();
  assert.equal((await listTasks(docPath, { all: true })).tasks[0].status, 'cancelled');
  assert.deepEqual((await listTasks(docPath)).tasks, []);
  assert.equal(await page.getByText('核查数据 · 请看财报', { exact: true }).count(), 2);
  assert.equal(readFileSync(docPath, 'utf8'), source);
});

test('B8: retrying an interrupted recovery cannot affect the next claim of the same task', async t => {
  const { docPath, post, task } = await batch(t, ['一季度']);
  const request = { task_id: task.id, session_id: 'author' };
  const first = await claimTask(docPath, request);
  const old = { task_id: task.id, expected_claimed_at: first.task.claimed_at };
  assert.ok((await post('task/release', old)).ok);
  assert.equal((await post('task/cancel', old)).code, 'task_state');
  const latest = await claimTask(docPath, request);
  for (const route of ['task/release', 'task/cancel']) {
    assert.equal((await post(route, old)).code, 'task_state');
  }
  assert.deepEqual((await listTasks(docPath)).tasks, [latest.task]);
});

test('sidebar: a late undo cannot reopen a replacement that reused the cleared flag ID', async t => {
  const { docPath, dir } = makeTempDoc(source);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = await buildSurface({ docPath });
  const surface = { file: built.surface_path, host: 'dsh', projectRoot: dir, data: built.surface };
  const command = (route, body) => runCommand(surface, { route, body });
  const id = 'a';
  await pushSuggestions(docPath, [{ id, exact: '一季度', kind: 'flag' }]);
  await command('suggest_decide', { id, decision: 'check' });
  const { task } = await command('flags_verify', { ids: [id] });
  const cancel = await command('task_cancel', { task_id: task.id, flag_ids: [id] });
  assert.equal(cancel.task?.status, 'cancelled', JSON.stringify(cancel));
  const version = (await listSuggestions(docPath)).suggestions[0].updated_at;
  const cleared = await command('suggest_decide', { id, decision: 'dismiss', expected_updated_at: version });
  assert.equal(cleared.suggestion.status, 'dismissed');
  const replacement = await pushSuggestions(docPath, [{ id, exact: '一季度', replacement: '首季' }]);
  assert.equal(replacement.added[0].kind, 'replace');
  await command('suggest_decide', { id, decision: 'reject' });
  const undo = await command('suggest_decide', { id, decision: 'reopen', expected_updated_at: cleared.suggestion.updated_at });
  assert.equal(undo.code, 'review_changed');
  assert.equal((await listSuggestions(docPath)).suggestions[0].status, 'rejected');
  assert.equal(readFileSync(docPath, 'utf8'), source);
});
