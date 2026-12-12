import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { acquireLease, leasePathFor, presencePathFor } from '../scripts/lib/lease.mjs';
import { pushSuggestions } from '../scripts/lib/review-queue.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import { waitForTask } from '../scripts/lib/wait.mjs';

const CLI = fileURLToPath(new URL('../scripts/planners-note.mjs', import.meta.url));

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
    // Trigger tasks_updated via note_add + note_submit
    await postJson(srv.baseUrl, '/api/note', {
      text: 'Polish intro',
      scope: 'doc',
      session_id: srv.sessionId,
      bind_token: srv.bindToken,
    });
    await postJson(srv.baseUrl, '/api/note/submit', {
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

    // 6. Symlinked `<doc-dir>/assets` pointing outside `<doc-dir>` (existing or dangling) MUST be rejected on upload
    const outsideDir = mkdtempSync(join(tmpdir(), 'planners-note-outside-assets-'));
    try {
      rmSync(join(dir, 'assets'), { recursive: true, force: true });
      const { symlinkSync } = await import('node:fs');
      symlinkSync(outsideDir, join(dir, 'assets'));

      const symUp = await postJson(srv.baseUrl, '/api/assets/upload', {
        filename: 'escape.png',
        bytes_base64: VALID_PNG.toString('base64'),
      });
      assert.equal(symUp.status, 403, 'Upload through symlinked assets/ must be rejected with 403');
      assert.equal(symUp.data.code, 'asset_forbidden');
      assert.equal(readdirSync(outsideDir).length, 0, 'Must write zero files to outside symlink target');

      rmSync(join(dir, 'assets'), { force: true });
      symlinkSync(join(outsideDir, 'dangling-sub'), join(dir, 'assets'));
      const danglingUp = await postJson(srv.baseUrl, '/api/assets/upload', {
        filename: 'dangling.png',
        bytes_base64: VALID_PNG.toString('base64'),
      });
      assert.equal(danglingUp.status, 403, 'Upload through dangling symlinked assets/ must be rejected with 403');
      assert.equal(danglingUp.data.code, 'asset_forbidden');
      assert.equal(readdirSync(outsideDir).length, 0);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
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
      ['/api/flags/verify', { ...authA, ids: [] }],
      ['/api/note', { ...authA, text: 'late note', scope: 'doc' }],
      ['/api/note/update', { ...authA, id: nRes.data.note.id, text: 'late edit' }],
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

test('CE-10: idle server + live wait + repeated heartbeats produce zero lease.json/presence.json writes and zero SSE storm, while real presence transitions broadcast once', async () => {
  const { dir, docPath } = makeTempDoc();
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-idle-sse', idleExitGraceMs: 0 });
  const sseAbort = new AbortController();
  const waitAbort = new AbortController();
  let waitPromise = null;

  try {
    const res = await fetch(`${srv.baseUrl}/api/events`, { signal: sseAbort.signal });
    assert.equal(res.status, 200);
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

    const waitUntil = async (pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for condition; events=${JSON.stringify(events)}`);
    };

    await waitUntil(() => events.some((e) => e.event === 'connected'));

    const leaseFile = leasePathFor(docPath);
    const presenceFile = presencePathFor(docPath);
    const leaseMtimeInitial = statSync(leaseFile).mtimeMs;

    // 1. Start live wait for the SAME session -> MUST broadcast ONE lease_updated (waiter_online: true)
    waitPromise = waitForTask({
      docPath,
      sessionId: srv.sessionId,
      bindToken: srv.bindToken,
      signal: waitAbort.signal,
      fallbackMs: 500,
    });

    await waitUntil(() => events.some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === true));
    const onlineEvents = events.filter((e) => e.event === 'lease_updated');
    assert.equal(onlineEvents.length, 1, `Expected 1 lease_updated on waiter online, got ${onlineEvents.length}`);
    assert.equal('bind_token' in (onlineEvents[0].data.lease ?? {}), false, 'SSE lease_updated must never leak bind_token');
    assert.equal(statSync(leaseFile).mtimeMs, leaseMtimeInitial, 'Starting same-session wait must not rewrite lease.json');

    // 2. Idle window (> 3.2s, exceeding old 2.5s heartbeat storm) + repeated unchanged heartbeats -> ZERO writes & ZERO SSE
    await new Promise((r) => setTimeout(r, 60)); // settle watcher debounce
    const eventsBeforeIdle = events.length;
    const presMtimeBeforeIdle = statSync(presenceFile).mtimeMs;

    const auth = { session_id: srv.sessionId, bind_token: srv.bindToken };
    for (let i = 0; i < 3; i += 1) {
      const hbClient = await postJson(srv.baseUrl, '/api/lease/heartbeat', { ...auth, role: 'client' });
      assert.equal(hbClient.status, 200);
      assert.equal(hbClient.data.lease.status, 'active');
      assert.equal(hbClient.data.lease.waiter_online, true);

      const hbWaiter = await postJson(srv.baseUrl, '/api/lease/heartbeat', {
        ...auth,
        role: 'waiter',
        waiter: true,
        owner_pid: process.pid,
      });
      assert.equal(hbWaiter.status, 200);
      assert.equal(hbWaiter.data.lease.waiter_online, true);

      await new Promise((r) => setTimeout(r, 1100));
    }

    assert.equal(statSync(leaseFile).mtimeMs, leaseMtimeInitial, 'lease.json mtime must NOT change during idle + heartbeats');
    assert.equal(statSync(presenceFile).mtimeMs, presMtimeBeforeIdle, 'presence.json mtime must NOT change during idle + unchanged heartbeats');
    const idleEvents = events.slice(eventsBeforeIdle);
    assert.equal(idleEvents.length, 0, `Expected ZERO SSE events during idle window, got ${JSON.stringify(idleEvents)}`);

    // 3. Stop waiter -> MUST broadcast ONE lease_updated (waiter_online: false) while lease.json stays untouched
    waitAbort.abort();
    const waitOut = await waitPromise;
    waitPromise = null;
    assert.equal(waitOut.event, 'aborted');

    await waitUntil(() => events.slice(eventsBeforeIdle).some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === false));
    await new Promise((r) => setTimeout(r, 60));
    const offlineEvents = events.slice(eventsBeforeIdle).filter((e) => e.event === 'lease_updated');
    assert.equal(offlineEvents.length, 1, `Expected 1 lease_updated on waiter offline, got ${JSON.stringify(offlineEvents)}`);
    assert.equal(offlineEvents[0].data.lease.status, 'active');
    assert.equal(statSync(leaseFile).mtimeMs, leaseMtimeInitial, 'Stopping waiter must NOT rewrite lease.json');

    sseAbort.abort();
    await pump.catch(() => {});
  } finally {
    waitAbort.abort();
    if (waitPromise) await waitPromise.catch(() => {});
    sseAbort.abort();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-10: SIGKILLed waiter process honestly transitions waiter_online to false via PID liveness fallback while lease stays active', async () => {
  const { dir, docPath } = makeTempDoc();
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-crash-wait', idleExitGraceMs: 0 });
  const sseAbort = new AbortController();
  let child = null;

  try {
    const res = await fetch(`${srv.baseUrl}/api/events`, { signal: sseAbort.signal });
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

    const waitUntil = async (pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for condition; events=${JSON.stringify(events)}`);
    };

    await waitUntil(() => events.some((e) => e.event === 'connected'));

    child = spawn(process.execPath, [
      CLI,
      'wait',
      docPath,
      '--session',
      srv.sessionId,
      '--token',
      srv.bindToken,
      '--timeout',
      '10000',
    ], { stdio: 'ignore' });

    await waitUntil(() => events.some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === true));

    // Hard crash (SIGKILL) -> exit cleanup cannot run
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await exited;
    child = null;

    // Immediate GET /api/lease must report waiter_online: false & status: active
    const q = new URLSearchParams({ session_id: srv.sessionId, bind_token: srv.bindToken }).toString();
    const leaseRes = await (await fetch(`${srv.baseUrl}/api/lease?${q}`)).json();
    assert.equal(leaseRes.ok, true);
    assert.equal(leaseRes.lease.status, 'active');
    assert.equal(leaseRes.lease.waiter_online, false);

    // Server PID liveness monitor also pushes SSE transition to waiter_online: false
    await waitUntil(() => events.some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === false));

    sseAbort.abort();
    await pump.catch(() => {});
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    sseAbort.abort();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server disables Node requestTimeout, raises default idle grace >= 60s, and postpones exit on active HTTP requests', async () => {
  const { DEFAULT_IDLE_EXIT_GRACE_MS } = await import('../scripts/lib/server.mjs');
  assert.ok(
    Number.isFinite(DEFAULT_IDLE_EXIT_GRACE_MS) && DEFAULT_IDLE_EXIT_GRACE_MS >= 60_000,
    `DEFAULT_IDLE_EXIT_GRACE_MS must be >= 60000ms (got ${DEFAULT_IDLE_EXIT_GRACE_MS})`,
  );

  const dir = mkdtempSync(join(tmpdir(), 'planners-note-sse-grace-'));
  const docPath = join(dir, 'doc.md');
  writeFileSync(docPath, '# Title\n\nBody.\n');

  let closedAt = null;
  const t0 = Date.now();
  const srv = await startServer({
    docPath,
    port: 0,
    sessionId: 'sess-grace',
    idleExitGraceMs: 180,
    onClose: () => { closedAt = Date.now() - t0; },
  });
  try {
    assert.equal(srv.requestTimeout, 0, 'server.requestTimeout must be 0 so Node never kills long SSE streams at 5m');

    // Connect then drop SSE to arm the 180ms grace timer
    const ac = new AbortController();
    const evRes = await fetch(`${srv.baseUrl}/api/events`, { signal: ac.signal });
    const reader = evRes.body.getReader();
    await reader.read();
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));

    // Slow in-flight HTTP sync spanning 280ms (> 180ms grace window!) MUST suspend idle exit while in flight
    const { request: httpRequest } = await import('node:http');
    const fullPayload = JSON.stringify({ content: '# Title\n\nBody updated slowly.\n', bind_token: srv.bindToken });
    const half = Math.floor(fullPayload.length / 2);
    const slowSyncRes = await new Promise((resReq, rejReq) => {
      const u = new URL('/api/sync', srv.baseUrl);
      const req = httpRequest({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          host: u.host,
          origin: srv.baseUrl,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(fullPayload),
        },
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c.toString('utf8'); });
        res.on('end', () => resReq({ status: res.statusCode, data: JSON.parse(body) }));
      });
      req.on('error', rejReq);
      req.write(fullPayload.slice(0, half));
      setTimeout(() => {
        req.end(fullPayload.slice(half));
      }, 280);
    });
    assert.equal(slowSyncRes.status, 200);
    assert.equal(slowSyncRes.data.ok, true);
    assert.equal(closedAt, null, 'In-flight slow HTTP request must suspend idle exit timer');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(closedAt, null, 'Fresh grace window must restart only AFTER in-flight request completes');

    // Once truly idle past 180ms with no SSE and no HTTP requests, server cleanly closes
    await new Promise((r) => setTimeout(r, 180));
    assert.ok(closedAt !== null, 'Server should still exit once truly idle past grace window');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
