import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { startServer, waitForTask, buildSurface, claimTask, listTasks } from '../scripts/api.mjs';
import { makeTempDoc, openNote } from './lib/browser.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

function fixture(t) {
  const { dir, docPath } = makeTempDoc('# 文稿\n\n原文。\n');
  const hosts = [];
  t.after(async () => {
    await Promise.all(hosts.map(host => host.close()));
    rmSync(dir, { recursive: true, force: true });
  });
  async function open(options) {
    const host = await startServer({ docPath, idleExitGraceMs: 0, ...options });
    hosts.push(host);
    return host;
  }
  return { docPath, dir, open };
}

async function post(host, route, body = {}) {
  const res = await fetch(host.baseUrl + '/api/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: host.baseUrl },
    body: JSON.stringify({ ...body, session_id: host.sessionId, bind_token: host.bindToken }),
  });
  return res.json();
}

test('opening or listening never silently replaces the writer', async t => {
  const { docPath, open } = fixture(t);
  const first = await open({ sessionId: 'first' });
  await assert.rejects(open({ sessionId: 'second' }), { code: 'lease_busy' });
  await assert.rejects(open({}), { code: 'lease_busy' });
  await assert.rejects(waitForTask({ docPath, sessionId: 'second', timeoutMs: 20 }), { code: 'lease_busy' });
  await buildSurface(docPath);
  assert.equal((await post(first, 'note', { scope: 'doc', text: '检查这段' })).ok, true);
  await open({ sessionId: 'second', takeover: true });
  assert.equal((await post(first, 'note/submit')).code, 'session_superseded');
});

test('active desktop submits once per batch, preserves snapshots and excludes backup waiters', async t => {
  const { docPath, dir, open } = fixture(t);
  const thread = '98765432-aaaa-4321-8901-012345678901';
  const sent = [];
  const host = await open({ desktop: {
    env: { CODEX_THREAD_ID: thread }, root: dir,
    deliver: async request => { sent.push(request); return { state: 'accepted-unverified' }; },
  } });
  assert.equal(host.sessionId, thread);
  const submit = async text => {
    assert.equal((await post(host, 'note', { scope: 'doc', text })).ok, true);
    const { task, dispatch } = await post(host, 'note/submit');
    assert.equal(dispatch.state, 'accepted-unverified');
    return task;
  };
  const a = await submit('甲');
  const b = await submit('乙');
  assert.deepEqual(sent.map(r => r.submissionId), [a.id, b.id]);
  assert.deepEqual(sent.map(r => JSON.parse(readFileSync(r.snapshot)).items[0].text), ['甲', '乙']);
  assert.equal((await waitForTask({ docPath, sessionId: thread, timeoutMs: 80 })).event, 'timeout');
  await assert.rejects(claimTask(docPath, { task_id: a.id, session_id: 'other' }), { code: 'task_state' });
  const cli = fileURLToPath(new URL('../scripts/planners-note.mjs', import.meta.url));
  const forged = spawnSync(process.execPath, [cli, 'tasks', docPath, '--claim', b.id, '--session', thread], {
    env: { ...process.env, CODEX_THREAD_ID: 'aaaa0000-aaaa-4321-8000-012345678901', ANTIGRAVITY_CONVERSATION_ID: '' },
  });
  assert.notEqual(forged.status, 0);
  assert.match(String(forged.stderr), /原对话/);
  const claims = await Promise.all([1, 2].map(() => claimTask(docPath, { task_id: a.id, session_id: thread })));
  assert.deepEqual(claims.map(c => c.resumed).sort(), [false, true]);
  assert.equal((await listTasks(docPath)).tasks.find(task => task.id === b.id).status, 'pending');
  const ownerEnv = { ...process.env, CODEX_THREAD_ID: thread, ANTIGRAVITY_CONVERSATION_ID: '' };
  const byOwner = JSON.parse(execFileSync(process.execPath, [cli, 'tasks', docPath, '--claim', b.id], { env: ownerEnv }));
  assert.equal(byOwner.resumed, false);
  const done = JSON.parse(execFileSync(process.execPath, [cli, 'tasks', docPath, '--complete', b.id], { env: ownerEnv }));
  assert.equal(done.task.status, 'completed');
  assert.equal(sent.length, 2);
});


test('Dock worker binds each request from host metadata and bridge sends the persisted id', async t => {
  const { docPath, dir } = fixture(t);
  const { surface_path, surface } = await buildSurface(docPath);
  const request = (thread, route, body = {}) => ({
    env: {
      PLANNERS_PROJECT_ROOT: dir, PLANNERS_SURFACE_FILE: surface_path, PLANNERS_REVIEW_HOST: 'dsh',
      PLANNERS_ORIGIN_THREAD: thread, PLANNERS_ORIGIN_HOST: 'dsh',
    },
    payload: { route, body },
  });
  const input = [
    request('A', 'open'),
    request('B', 'note_add', { scope: 'doc', text: '冒用', session_id: 'A' }),
    request('A', 'note_add', { scope: 'doc', text: '实测' }),
    request('A', 'note_submit', { session_id: 'B' }),
  ].map(x => JSON.stringify(x)).join('\n') + '\n';
  const cli = fileURLToPath(new URL('../scripts/planners-note.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [cli, 'command', '--root', dir, '--worker-stdio', '--browser'], { input, encoding: 'utf8' });
  const [opened, denied, added, submitted] = output.trim().split('\n').map(line => JSON.parse(line).receipt);
  assert.equal(opened.lease.session_id, 'A');
  assert.equal(denied.ok, false);
  assert.equal(added.ok, true);
  assert.equal(submitted.task.session_id, 'A');
  assert.equal(surface.wake.mode, 'queue');
  const calls = [];
  const context = {
    __REVIEW_BASE__: 'http://localhost', setTimeout,
    ReviewBridge: { connect: async () => ({
      capabilities: ['command'], command: async () => submitted,
      wake: async msg => { calls.push(msg); return { ok: true, state: 'accepted-unverified' }; },
    }) },
  };
  runInNewContext(readFileSync(new URL('../assets/app-transport.js', import.meta.url), 'utf8'), context);
  const transport = await context.AppTransport.connect();
  const result = await transport.submitNotes({});
  assert.deepEqual(calls.map(call => call.submissionId), [submitted.task.id]);
  assert.equal(result.dispatch.state, 'accepted-unverified');
  assert.notEqual(result.dispatch.woke, true);
});

test('a desktop note shows unverified status even after reload, then reflects the atomic claim', async t => {
  const thread = '98765432-aaaa-4321-8901-012345678902';
  const { dir } = fixture(t);
  const note = await openNote(t, '原文。\n', { server: { desktop: {
    env: { CODEX_THREAD_ID: thread }, root: dir,
    deliver: async () => ({ state: 'accepted-unverified' }),
  } } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  await page.getByText('原文。', { exact: true }).click();
  await page.keyboard.press('ControlOrMeta+k');
  const draft = page.getByPlaceholder(/写下批注/);
  await draft.fill('核实');
  await draft.press('ControlOrMeta+Enter');
  const chip = page.locator('.note-status-chip');
  await chip.filter({ hasText: '等待确认' }).waitFor();
  await page.reload();
  await page.locator('#sessionStateText').filter({ hasText: '等待确认' }).waitFor();
  const [task] = (await listTasks(docPath)).tasks;
  await claimTask(docPath, { task_id: task.id, session_id: thread });
  await page.locator('#sessionStateText').filter({ hasText: '处理中' }).waitFor();
});

test('a later conversation cannot pick up an unbound batch by starting a waiter', async t => {
  const { docPath, open } = fixture(t);
  const host = await open({});
  await post(host, 'note', { scope: 'doc', text: '未指定对话' });
  const { task } = await post(host, 'note/submit');
  const received = await waitForTask({ docPath, sessionId: 'new', timeoutMs: 100 });
  assert.equal(received.event, 'timeout');
  assert.equal((await listTasks(docPath)).tasks[0].status, 'pending');
  assert.equal((await claimTask(docPath, { task_id: task.id, session_id: 'new' })).task.session_id, 'new');
});

test('the old desktop host rejects the replacement session credentials before dispatch', async t => {
  const { dir, open } = fixture(t);
  const sent = [];
  const launch = (thread, takeover) => open({ takeover, desktop: {
    env: { CODEX_THREAD_ID: thread }, root: dir,
    deliver: async request => { sent.push(request.submissionId); return { state: 'queued' }; },
  } });
  const previous = await launch('98765432-aaaa-4321-8901-012345678901', false);
  const current = await launch('98765432-aaaa-4321-8901-012345678902', true);
  await post(current, 'note', { scope: 'doc', text: '新批次' });
  const wrongInstance = await post({ ...current, baseUrl: previous.baseUrl }, 'note/submit');
  assert.equal(wrongInstance.code, 'session_superseded');
  assert.deepEqual(sent, []);
  const { task } = await post(current, 'note/submit');
  assert.deepEqual(sent, [task.id]);
});

test('standalone Note explains how to enable missing desktop feedback', async t => {
  const { dir, docPath } = fixture(t);
  const { copyFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(dir + '/note/scripts/lib', { recursive:true });
  const copy = dir + '/note/scripts/lib/desktop-feedback.mjs';
  copyFileSync(new URL('../scripts/lib/desktop-feedback.mjs',import.meta.url),copy);
  const result = spawnSync(process.execPath, ['--input-type=module','-e',
    'const {desktopFeedback}=await import(process.argv[1]); console.log(await desktopFeedback(process.argv[2], {}));',
    copy,docPath], { encoding:'utf8' });
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),'null');
  assert.match(result.stderr,/npx skills add thePlannerIvan\/planners-review-core/);
});

test('desktop reload offers same-id retry only for confirmed non-delivery', async t => {
  const { dir } = fixture(t);
  const sent = [];
  const note = await openNote(t, '原文。\n', { server: { desktop: {
    env: { CODEX_THREAD_ID: '98765432-aaaa-4321-8901-012345678902' }, root: dir,
    deliver: async ({submissionId}) => {
      sent.push(submissionId);
      return {state:sent.length === 1 ? 'undelivered' : 'accepted-unverified'};
    },
  } } });
  if (!note) return;
  const { page, docPath, srv } = note;
  page.setDefaultTimeout(4000);
  await post(srv,'note',{scope:'doc',text:'核实'});
  const {task} = await post(srv,'note/submit');
  await page.reload();
  await page.locator('#sessionState').click();
  await page.getByRole('button',{name:'重试通知'}).click();
  await page.getByRole('button',{name:'检查状态'}).click();
  await post(srv,'task/retry',{task_id:task.id});
  assert.deepEqual(sent,[task.id,task.id]);
  assert.equal((await listTasks(docPath)).tasks.length,1);
});
