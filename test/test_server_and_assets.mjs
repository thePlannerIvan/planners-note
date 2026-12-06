import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { acquireLease } from '../scripts/lib/lease.mjs';
import { pushSuggestions } from '../scripts/lib/review-queue.mjs';
import { startServer } from '../scripts/lib/server.mjs';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function makeTempDoc(content = '# Server Test\n\nAlpha paragraph.\n') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-srv-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

async function postJson(baseUrl, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: baseUrl,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test('SSE pushes file_changed, suggestions_updated, tasks_updated, lease_updated and auto-exits after grace', async () => {
  const { dir, docPath } = makeTempDoc();
  let closedCalled = false;
  const srv = await startServer({
    docPath,
    port: 0,
    sessionId: 'sess-sse',
    idleExitGraceMs: 80,
    onClose: () => { closedCalled = true; },
  });

  try {
    const controller = new AbortController();
    const res = await fetch(`${srv.baseUrl}/api/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').includes('text/event-stream'));

    const events = [];
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const evMatch = frame.match(/^event:\s*(.+)$/m);
            const dataMatch = frame.match(/^data:\s*(.+)$/m);
            if (evMatch && dataMatch) {
              events.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
            }
          }
        }
      } catch {
        /* aborted */
      }
    })();

    // Wait for initial connected event
    await new Promise((r) => setTimeout(r, 40));

    // Trigger file_changed via external write
    writeFileSync(docPath, '# Server Test\n\nAlpha paragraph.\n\nExternal addition.\n', 'utf8');
    // Trigger suggestions_updated
    await pushSuggestions(docPath, [{ kind: 'replace', anchor: { exact: 'Alpha paragraph.' }, replacement: 'Beta paragraph.', reason: 'test' }]);
    // Trigger tasks_updated via cmdk
    await postJson(srv.baseUrl, '/api/cmdk', {
      prompt: 'Polish intro',
      session_id: srv.sessionId,
      bind_token: srv.bindToken,
    });
    // Trigger lease_updated via takeover
    await acquireLease(docPath, { sessionId: 'sess-other', runtime: 'dsh', requireToken: false });

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const names = new Set(events.map((e) => e.event));
      if (names.has('file_changed') && names.has('suggestions_updated') && names.has('tasks_updated') && names.has('lease_updated')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    const eventNames = new Set(events.map((e) => e.event));
    assert.ok(eventNames.has('file_changed'), `missing file_changed in ${[...eventNames]}`);
    assert.ok(eventNames.has('suggestions_updated'), `missing suggestions_updated in ${[...eventNames]}`);
    assert.ok(eventNames.has('tasks_updated'), `missing tasks_updated in ${[...eventNames]}`);
    assert.ok(eventNames.has('lease_updated'), `missing lease_updated in ${[...eventNames]}`);

    // Disconnect last SSE client -> auto-exit grace timer should close server
    controller.abort();
    await pump.catch(() => {});
    const closeDeadline = Date.now() + 1500;
    while (!closedCalled && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(closedCalled, true);
  } finally {
    await srv.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('asset upload validates magic bytes, reuses in-dir image, serves SVG with sandbox CSP', async () => {
  const { dir, docPath } = makeTempDoc();
  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  try {
    // 1. Upload valid PNG
    const up = await postJson(srv.baseUrl, '/api/assets/upload', {
      filename: 'shot.png',
      bytes_base64: VALID_PNG.toString('base64'),
    });
    assert.equal(up.status, 200);
    assert.match(up.data.path, /^assets\/\d{8}-\d{6}-[0-9a-f]{4}\.png$/);
    assert.equal(existsSync(join(dir, up.data.path)), true);

    // 2. Fake PNG (HTML bytes) rejected
    const bad = await postJson(srv.baseUrl, '/api/assets/upload', {
      filename: 'evil.png',
      bytes_base64: Buffer.from('<script>alert(1)</script>').toString('base64'),
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.code, 'asset_content');

    // 3. Existing image inside <doc-dir> is reused without duplicate copy
    mkdirSync(join(dir, 'img'), { recursive: true });
    const existingFile = join(dir, 'img', 'existing.png');
    writeFileSync(existingFile, VALID_PNG);
    const beforeAssetsCount = readdirSync(join(dir, 'assets')).length;
    const reuse = await postJson(srv.baseUrl, '/api/assets/upload', {
      source_path: existingFile,
    });
    assert.equal(reuse.status, 200);
    assert.equal(reuse.data.reused, true);
    assert.equal(reuse.data.path, 'img/existing.png');
    assert.equal(readdirSync(join(dir, 'assets')).length, beforeAssetsCount);

    // 4. SVG served with sandbox CSP
    const svgPath = join(dir, 'assets', 'chart.svg');
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    const svgRes = await fetch(`${srv.baseUrl}/asset?path=${encodeURIComponent('assets/chart.svg')}`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-security-policy'), "sandbox; script-src 'none'");

    // 5. Path traversal blocked
    const travRes = await fetch(`${srv.baseUrl}/asset?path=${encodeURIComponent('../secret.png')}`);
    assert.equal(travRes.status, 404);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('superseded session is rejected on ALL mutating HTTP routes', async () => {
  const { dir, docPath } = makeTempDoc();
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-A', idleExitGraceMs: 0 });
  try {
    const authA = { session_id: srv.sessionId, bind_token: srv.bindToken };
    const docSnap = await (await fetch(`${srv.baseUrl}/api/doc`)).json();
    const sRes = await pushSuggestions(docPath, [{ kind: 'replace', anchor: { exact: 'Alpha paragraph.' }, replacement: 'Beta.', reason: 'r' }]);
    const sugId = sRes.added[0].id;
    const nRes = await postJson(srv.baseUrl, '/api/note', { ...authA, text: 'note 1', scope: 'doc' });
    assert.equal(nRes.status, 200);

    // Session B takes over!
    await acquireLease(docPath, { sessionId: 'sess-B', runtime: 'local' });

    const mutatingCalls = [
      ['/api/sync', { ...authA, content: '# Changed\n', base_sha256: docSnap.sha256 }],
      ['/api/suggest/decide', { ...authA, id: sugId, decision: 'accept' }],
      ['/api/suggest/accept-all', { ...authA }],
      ['/api/cmdk', { ...authA, prompt: 'rewrite' }],
      ['/api/flags/verify', { ...authA, ids: [] }],
      ['/api/note', { ...authA, text: 'late note', scope: 'doc' }],
      ['/api/note/delete', { ...authA, id: nRes.data.note.id }],
      ['/api/note/reopen', { ...authA, id: nRes.data.note.id }],
      ['/api/note/submit', { ...authA }],
      ['/api/history/restore', { ...authA, id: 'nonexistent' }],
      ['/api/assets/upload', { ...authA, filename: 'a.png', bytes_base64: VALID_PNG.toString('base64') }],
      ['/api/lease/heartbeat', { ...authA, role: 'client' }],
    ];

    for (const [route, body] of mutatingCalls) {
      const res = await postJson(srv.baseUrl, route, body);
      assert.equal(res.status, 409, `Expected 409 on ${route}, got ${res.status}: ${JSON.stringify(res.data)}`);
      assert.equal(res.data.code, 'session_superseded', `Expected session_superseded on ${route}, got ${res.data.code}`);
    }
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
