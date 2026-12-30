import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer, completeTask, listTasks, takeNextTask, releaseTask } from '../scripts/api.mjs';
import { makeTempDoc } from './lib/browser.mjs';

test('B8: a prior claimant cannot close a revised note after another session takes it', async t => {
  const source = '# 一篇文章\n\n原稿。\n';
  const { dir, docPath } = makeTempDoc(source);
  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  t.after(async () => {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = async (route, body) => {
    const res = await fetch(srv.baseUrl + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl },
      body: JSON.stringify({ ...body, session_id: srv.sessionId, bind_token: srv.bindToken }),
    });
    const receipt = await res.json();
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    return receipt;
  };
  const { note } = await post('/api/note', { scope: 'doc', text: '删掉第二段' });
  await post('/api/note/submit', {});
  const { task } = await takeNextTask(docPath, { sessionId: srv.sessionId || 'first' });
  const oldSession = task.session_id;
  await releaseTask(docPath, { task_id: task.id });
  await post('/api/note/update', { id: note.id, text: '保留第二段，补充出处' });
  const next = await takeNextTask(docPath, { sessionId: 'next' });
  assert.equal(next.task.items[0].text, '保留第二段，补充出处');
  await assert.rejects(completeTask(docPath, { task_id: task.id, session_id: oldSession }), { code: 'task_state' });
  const cli = fileURLToPath(new URL('../scripts/planners-note.mjs', import.meta.url));
  const late = spawnSync(process.execPath, [cli, 'tasks', docPath, '--complete', task.id, '--session', oldSession]);
  assert.notEqual(late.status, 0);
  assert.match(late.stderr.toString(), /no longer owns/);
  assert.equal((await listTasks(docPath)).tasks[0].status, 'claimed');
  const done = await completeTask(docPath, { task_id: next.task.id, session_id: 'next' });
  assert.equal(done.task.status, 'completed');
  const current = await fetch(srv.baseUrl + '/api/notes').then(r => r.json());
  assert.equal(current.notes[0].status, 'handled');
  assert.equal(readFileSync(docPath, 'utf8'), source);
});
