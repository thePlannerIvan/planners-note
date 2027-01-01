import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { claimTask, listSuggestions, pushSuggestions, startServer } from '../scripts/api.mjs';
import { makeTempDoc, openNote } from './lib/browser.mjs';

async function post(srv, path, body) {
  const res = await fetch(srv.baseUrl + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: srv.baseUrl },
    body: JSON.stringify({ bind_token: srv.bindToken, session_id: srv.sessionId, ...body }),
  });
  return res.json();
}

async function host(t, content) {
  const { dir, docPath } = makeTempDoc(content);
  const options = { docPath, port: 0, idleExitGraceMs: 0 };
  const srv = await startServer({ ...options, sessionId: 'author' });
  t.after(async () => {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { docPath, srv, options };
}

const original = '先看甲方。\n\n相互重叠。\n\n外部冲突。\n\n再看乙方。\n\n存疑。\n\n[ref]:   https://example.org/   "标题"\n';
const suggestions = [
  { id: 'first', exact: '甲方', replacement: '作者' },
  { id: 'whole', exact: '相互重叠', replacement: '交叠' },
  { id: 'part', exact: '重叠', replacement: '覆盖' },
  { id: 'last', exact: '乙方', replacement: '读者' },
  { id: 'question', exact: '存疑', kind: 'flag' },
];

test('明确指定或清空范围只处理授权修订，重叠双方与外部冲突均留待单独裁决', async (t) => {
  const { srv, docPath, options } = await host(t, original);
  assert.ok((await pushSuggestions(docPath, suggestions)).ok);
  const compare = await post(srv, '/api/sync', { compare: true, content: original.replace('外部冲突', '另一版本') });
  assert.equal(compare.conflicts.length, 1);
  const conflict = compare.conflicts[0].id;
  const accept = (ids) => post(srv, '/api/suggest/accept-all', { ids });
  assert.equal((await accept([])).applied, 0);
  assert.equal(readFileSync(docPath, 'utf8'), original);
  const out = await accept(['first', 'whole', 'part', conflict, 'question', 'missing']);
  assert.deepEqual(out.applied_ids, ['first']);
  assert.deepEqual(new Set(out.skipped_ids), new Set(['whole', 'part', conflict, 'question', 'missing']));
  assert.deepEqual((await accept(['part'])).applied_ids, []);
  const other = await startServer({ ...options, takeover: true, sessionId: 'other' });
  t.after(() => other.close());
  assert.equal((await accept(['last'])).code, 'session_superseded');
  assert.equal(readFileSync(docPath, 'utf8'), original.replace('甲方', '作者'));
});

test('只允许重定位后仍唯一且原文吻合的替换，失配与歧义在单项操作也不写入', async (t) => {
  const { srv, docPath } = await host(t, '唯一移动段。\n\n营收同比增长百分之二十。\n\n重复副本。\n');
  assert.ok((await pushSuggestions(docPath, [
    { id: 'moved', exact: '唯一移动段', replacement: '可靠改写' },
    { id: 'edited', exact: '营收同比增长百分之二十', replacement: '覆盖编辑' },
    { id: 'duplicate', exact: '重复副本', replacement: '猜测位置' },
  ])).ok);
  const changed = '唯一移动段。\n\n营收同比增长百分之三十。\n\n重复副本。\n';
  const disk = changed.slice(changed.indexOf('营收')) + '\n重复副本。\n\n唯一移动段。\n';
  writeFileSync(docPath, disk);
  const out = await post(srv, '/api/suggest/accept-all', { ids: ['moved', 'edited', 'duplicate'] });
  assert.deepEqual(out.applied_ids, ['moved']);
  assert.deepEqual(out.skipped_ids, ['edited', 'duplicate']);
  for (const id of ['edited', 'duplicate']) {
    const single = await post(srv, '/api/suggest/decide', { id, decision: 'accept' });
    assert.equal(single.code, 'suggestion_stale');
  }
  assert.equal(readFileSync(docPath, 'utf8'), disk.replace('唯一移动段', '可靠改写'));
});

test('微条只跳转并采纳同一批两条修订，一次撤销和重做保留存疑及批注', async (t) => {
  const markdown = original.replace('再看', '正文段落。\n\n'.repeat(40) + '再看');
  const note = await openNote(t, markdown, { prepare: async (docPath) => {
    const setup = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
    try {
      writeFileSync(docPath, markdown + '\n过期项目。\n');
      assert.ok((await pushSuggestions(docPath, [...suggestions, { id: 'expired', exact: '过期项目', replacement: '勿写' }])).ok);
      writeFileSync(docPath, markdown);
      assert.ok((await post(setup, '/api/sync', { compare: true, content: markdown.replace('外部冲突', '另一版本') })).ok);
      assert.ok((await post(setup, '/api/note', { text: '请保留批注', scope: 'doc' })).ok);
      assert.ok((await post(setup, '/api/suggest/decide', { id: 'question', decision: 'check' })).ok);
    } finally {
      await setup.close();
    }
  } });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  const bar = page.locator('#reviewMicroBar');
  await bar.waitFor();
  assert.match(await bar.innerText(), /1\s*\/\s*2/);
  for (const [name, text] of [['下一条', '再看'], ['上一条', '先看']]) {
    await bar.getByRole('button', { name: new RegExp(name) }).click();
    await page.waitForFunction((expected) => {
      const block = [...document.querySelectorAll('p')].find((p) => p.textContent.startsWith(expected));
      const rect = block?.getBoundingClientRect();
      return rect && rect.top >= 48 && rect.bottom < innerHeight;
    }, text);
  }
  const verify = async (operation, expected, status) => {
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/sync') && r.request().method() === 'POST');
    await operation();
    assert.ok((await (await saved).json()).ok);
    assert.equal(readFileSync(docPath, 'utf8'), expected);
    const { suggestions: list } = await listSuggestions(docPath);
    const statuses = Object.fromEntries(list.map((s) => [s.id, s.status]));
    assert.deepEqual([statuses.first, statuses.last, statuses.whole, statuses.part, statuses.question, statuses.expired],
      [status, status, 'pending', 'pending', 'checked', 'stale']);
    assert.equal(list.find((s) => s.source === 'external').status, 'pending');
    await page.getByText('请保留批注', { exact: true }).waitFor();
  };
  const edited = markdown.replace('甲方', '作者').replace('乙方', '读者');
  await verify(() => bar.getByRole('button', { name: /全部采纳/ }).click(), edited, 'accepted');
  await bar.locator('#verifyFlagsBtn').waitFor();
  assert.equal(await bar.getByRole('button', { name: /全部采纳/ }).count(), 0);
  await page.getByText('先看作者。', { exact: true }).click();
  await verify(() => page.keyboard.press('ControlOrMeta+z'), markdown, 'pending');
  assert.match(await bar.innerText(), /1\s*\/\s*2/);
  await verify(() => page.keyboard.press('ControlOrMeta+Shift+z'), edited, 'accepted');
});

test('点击后替换同 ID 的回稿和后到建议均不混入本批，反馈实际采纳数和跳过数', async (t) => {
  const note = await openNote(t, original, { prepare: (path) => pushSuggestions(path, [suggestions[0], suggestions[3]]) });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(4000);
  await page.route('**/api/doc*', async (route) => {
    await pushSuggestions(docPath, [
      { id: 'first', exact: '甲方', replacement: '后发改稿' },
      { id: 'late', exact: '重叠', replacement: '后到' },
    ]);
    await route.continue();
  }, { times: 1 });
  await page.getByRole('button', { name: /全部采纳/ }).click();
  await page.getByText(/已采纳 1 .*跳过 1/).waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), original.replace('乙方', '读者'));
  assert.deepEqual((await listSuggestions(docPath)).suggestions.filter((s) => s.status === 'pending').map((s) => s.id), ['first', 'late']);
});

test('作者改掉指定的重复词后，剩下的一处不会顶替原来的目标', async (t) => {
  const { srv, docPath } = await host(t, '第一处目标。\n\n另一处目标。\n');
  assert.ok((await pushSuggestions(docPath, [{ id: 'one', exact: '目标', nth: 0, replacement: '范围' }])).ok);
  const edited = '第一处手改。\n\n另一处目标。\n';
  writeFileSync(docPath, edited);
  const result = await post(srv, '/api/suggest/accept-all', { ids: ['one'] });
  assert.deepEqual(result.skipped_ids, ['one']);
  assert.equal(readFileSync(docPath, 'utf8'), edited);
});

test('写锁前发生同 ID 替换，整批原子拒绝，重新加载可看到最新版', async t => {
  const note = await openNote(t, original, { prepare: path => pushSuggestions(path, [suggestions[0], suggestions[3]]) });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(5000);
  await page.route('**/api/sync', async route => {
    await pushSuggestions(docPath, [{ id: 'first', exact: '甲方', replacement: '新一版' }]);
    await route.continue();
  }, { times: 1 });
  const sync = page.waitForResponse(r => r.url().endsWith('/api/sync'));
  await page.getByRole('button', { name: /全部采纳/ }).click();
  assert.equal((await (await sync).json()).code, 'review_changed');
  assert.equal(readFileSync(docPath, 'utf8'), original);
  assert.deepEqual((await listSuggestions(docPath)).suggestions.map(s => s.status), ['pending', 'pending']);
  await page.getByRole('button', { name: '重新加载磁盘' }).click();
  await page.getByRole('button', { name: /采纳建议 新一版/ }).waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), original);
});

test('相同窗口的重复词仅在原稿上按序号裁决，手改后不能跳到另一段', async t => {
  const phrase = '甲'.repeat(49) + '旧值' + '乙'.repeat(49);
  const source = '一' + phrase + '\n\n二' + phrase + '\n';
  const { docPath, srv } = await host(t, source);
  const item = { id: 'same', exact: '旧值', nth: 0, replacement: '误写' };
  assert.ok((await pushSuggestions(docPath, [item])).ok);
  assert.equal((await listSuggestions(docPath)).suggestions[0].resolved.from, 50);
  const changed = source.replace('旧值', '新值');
  writeFileSync(docPath, changed);
  assert.deepEqual((await post(srv, '/api/suggest/accept-all', { ids: ['same'] })).applied_ids, []);
  assert.equal(readFileSync(docPath, 'utf8'), changed);
});

test('重复长段原稿选中第二处，重新读取后仍能只采纳中间一处', async t => {
  const text = '甲'.repeat(49) + '旧值' + '乙'.repeat(49);
  const lead = '[短链](https://example.org/' + 'a'.repeat(160) + ')\n\n';
  const source = lead + [text, text, text].join('\n\n') + '\n';
  const note = await openNote(t, source, { prepare: path => pushSuggestions(path,
    [{ id: 'second', exact: '旧值', nth: 1, replacement: '中间' }]) });
  if (!note) return;
  const { page, docPath } = note;
  assert.equal((await listSuggestions(docPath)).suggestions[0].resolved.from, lead.length + 151);
  await page.getByRole('button', { name: /全部采纳/ }).click({ timeout: 4000 });
  await page.getByText('已采纳 1 处', { exact: false }).first().waitFor({ timeout: 4000 });
  assert.equal(readFileSync(docPath, 'utf8'), lead + [text, text.replace('旧值', '中间'), text].join('\n\n') + '\n');
});

for (const side of [/采纳建议 作者/, /保留原文 甲方/]) {
  test('单项裁决写入前同 ID 更新，保留新修订和未修改的正文 ' + side, async t => {
    const note = await openNote(t, original, { prepare: path => pushSuggestions(path, [suggestions[0]]) });
    if (!note) return;
    const { page, docPath } = note;
    page.setDefaultTimeout(4000);
    await page.route('**/api/sync', async route => {
      await pushSuggestions(docPath, [{ ...suggestions[0], replacement: '后发改稿' }]);
      await route.continue();
    }, { times: 1 });
    const saved = page.waitForResponse(r => r.url().endsWith('/api/sync'));
    await page.getByRole('button', { name: side }).click();
    assert.equal((await (await saved).json()).code, 'review_changed');
    await page.getByRole('button', { name: '重新加载磁盘' }).click();
    await page.getByRole('button', { name: /采纳建议 后发改稿/ }).waitFor();
    assert.equal(readFileSync(docPath, 'utf8'), original);
  });
}

test('未映射链接直接应用时继续输入，保留新字并合并链接修改', async t => {
  const link = { id: 'link', exact: 'https://old.example', replacement: 'https://new.example' };
  const source = '[官网](https://old.example)\n\n作者在写。\n';
  const note = await openNote(t, source, { prepare: path => pushSuggestions(path, [link]) });
  if (!note) return;
  const { page, docPath } = note;
  page.setDefaultTimeout(4000);
  await page.route('**/api/suggest/decide', async route => {
    await page.getByText('作者在写。', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('继续。');
    await route.continue();
  });
  await page.getByRole('button', { name: '直接应用到原文' }).click();
  await page.getByText('已直接应用到原文', { exact: false }).first().waitFor();
  assert.match(await page.locator('[contenteditable=true]').first().innerText(), /作者在写。继续。/);
  await page.locator('a[href="https://new.example"]').first().waitFor();
  assert.equal(readFileSync(docPath, 'utf8'), '[官网](https://new.example)\n\n作者在写。继续。\n');
});

test('重复引文失配后，即便使用最新文档版本，也不能同步错误的裁决或消标', async t => {
  const phrase = '甲'.repeat(49) + '旧值' + '乙'.repeat(49);
  const source = '一' + phrase + '\n\n二' + phrase + '\n';
  const { docPath, srv } = await host(t, source);
  const quote = { exact: '旧值', nth: 0 };
  const { added } = await pushSuggestions(docPath, [
    { ...quote, id: 'same', replacement: '误写' }, { ...quote, id: 'q', kind: 'flag' },
  ]);
  await post(srv, '/api/suggest/decide', { id: 'q', decision: 'check' });
  const { task } = await post(srv, '/api/flags/verify', { ids: ['q'] });
  await claimTask(docPath, { task_id: task.id, session_id: srv.sessionId });
  const changed = source.replace('旧值', '新值');
  const saved = await post(srv, '/api/sync', { content: changed });
  const result = await pushSuggestions(docPath, { dismiss: [{ task_id: task.id, flag_id: 'q', reason: '误认另一段' }] });
  assert.equal(result.rejected[0]?.code, 'suggestion_stale');
  const synced = await post(srv, '/api/sync', {
    content: changed.replace('旧值', '误写'), base_sha256: saved.sha256,
    suggestion_ops: [{ id: 'same', status: 'accepted', expected_updated_at: added[0].updated_at }],
  });
  assert.equal(synced.code, 'review_changed');
  assert.equal(readFileSync(docPath, 'utf8'), changed);
});

test('原稿只能按序号区分的相同段落，即使重复总数未变也不迁移到幸存副本', async t => {
  const phrase = '甲'.repeat(49) + '旧值' + '乙'.repeat(49);
  const source = phrase + '\n\n' + phrase + '\n';
  const { docPath, srv } = await host(t, source);
  await pushSuggestions(docPath, [{ id: 'same', exact: '旧值', nth: 0, replacement: '误写' }]);
  const changed = source.replace('旧值', '新值') + '\n新增旧值。\n';
  writeFileSync(docPath, changed);
  assert.deepEqual((await post(srv, '/api/suggest/accept-all', { ids: ['same'] })).applied_ids, []);
  assert.equal(readFileSync(docPath, 'utf8'), changed);
});
