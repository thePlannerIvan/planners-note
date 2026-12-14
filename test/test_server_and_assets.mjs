import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { acquireLease, leasePathFor, presencePathFor } from '../scripts/lib/lease.mjs';
import { pushSuggestions } from '../scripts/lib/suggestions-store.mjs';
import {
  addNote,
  claimTask,
  completeTask,
  submitNotes,
} from '../scripts/lib/collab-queue.mjs';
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
    await pushSuggestions(docPath, [{ kind: 'replace', exact: 'Alpha paragraph.', replacement: 'Beta paragraph.', reason: 'test' }]);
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

test('SSE watching unified queue.json emits semantic notes_updated and tasks_updated independently without duplicates', async () => {
  const { dir, docPath } = makeTempDoc();
  const srv = await startServer({
    docPath,
    port: 0,
    sessionId: 'sess-queue-sse',
    idleExitGraceMs: 0,
  });

  const controller = new AbortController();
  try {
    const res = await fetch(`${srv.baseUrl}/api/events`, { signal: controller.signal });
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
      } catch { /* aborted */ }
    })();

    const waitUntil = async (pred, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for SSE event; got ${JSON.stringify(events)}`);
    };

    await waitUntil(() => events.some((e) => e.event === 'connected'));

    // 1. External addNote -> modifies ONLY notes section of queue.json -> emits notes_updated, NOT tasks_updated
    events.length = 0;
    await addNote(docPath, { text: 'External note 1', scope: 'doc' });
    await waitUntil(() => events.some((e) => e.event === 'notes_updated'));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(events.map((e) => e.event), ['notes_updated']);

    // 2. External submitNotes -> modifies BOTH notes & tasks -> emits BOTH notes_updated and tasks_updated
    events.length = 0;
    const sub = await submitNotes(docPath, { sessionId: 'sess-queue-sse' });
    await waitUntil(() => events.some((e) => e.event === 'notes_updated') && events.some((e) => e.event === 'tasks_updated'));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(events.map((e) => e.event).sort(), ['notes_updated', 'tasks_updated']);

    // 3. External claimTask -> modifies ONLY tasks section -> emits tasks_updated, NOT notes_updated
    events.length = 0;
    await claimTask(docPath, { task_id: sub.task.id });
    await waitUntil(() => events.some((e) => e.event === 'tasks_updated'));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(events.map((e) => e.event), ['tasks_updated']);

    // 4. External completeTask -> modifies BOTH tasks & notes -> emits BOTH
    events.length = 0;
    await completeTask(docPath, { task_id: sub.task.id, summary: 'done' });
    await waitUntil(() => events.some((e) => e.event === 'notes_updated') && events.some((e) => e.event === 'tasks_updated'));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(events.map((e) => e.event).sort(), ['notes_updated', 'tasks_updated']);

    controller.abort();
    await pump.catch(() => {});
  } finally {
    controller.abort();
    await srv.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('asset upload validates magic bytes, reuses in-dir image, serves SVG with sandbox CSP', async () => {
  const { dir, docPath } = makeTempDoc();
  const srv = await startServer({ docPath, port: 0, idleExitGraceMs: 0 });
  try {
    // 1. Upload all 6 supported magic-byte image formats (PNG, JPEG, GIF, WebP, AVIF, SVG)
    const validSamples = [
      ['shot.png', VALID_PNG, 'image/png', '.png'],
      ['photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), 'image/jpeg', '.jpg'],
      ['anim.gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'ascii'), 'image/gif', '.gif'],
      ['hero.webp', Buffer.from('RIFF\x1a\x00\x00\x00WEBP', 'ascii'), 'image/webp', '.webp'],
      ['next.avif', Buffer.from('\x00\x00\x00\x1cftypavif', 'ascii'), 'image/avif', '.avif'],
      ['vec.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>', 'utf8'), 'image/svg+xml', '.svg'],
    ];
    let uploadedPngPath = null;
    for (const [filename, buf, expectedMime, expectedExt] of validSamples) {
      const up = await postJson(srv.baseUrl, '/api/assets/upload', {
        filename,
        bytes_base64: buf.toString('base64'),
      });
      assert.equal(up.status, 200, `Upload failed for ${filename}: ${JSON.stringify(up.data)}`);
      assert.equal(up.data.mime, expectedMime);
      assert.match(up.data.path, new RegExp(`^assets/\\d{8}-\\d{6}-[0-9a-f]{4}\\${expectedExt}$`));
      assert.equal(existsSync(join(dir, up.data.path)), true);
      if (expectedExt === '.png') uploadedPngPath = up.data.path;
    }

    // Cached /asset serving sets x-content-type-options: nosniff for bitmap images
    const pngRes = await fetch(`${srv.baseUrl}/asset?path=${encodeURIComponent(uploadedPngPath)}`);
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    assert.equal(pngRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(pngRes.headers.get('content-security-policy'), null);
    assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), VALID_PNG);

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
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');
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
    const sRes = await pushSuggestions(docPath, [{ kind: 'replace', exact: 'Alpha paragraph.', replacement: 'Beta.', reason: 'r' }]);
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
      ['/api/task/release', { ...authA, task_id: 't_dummy' }],
      ['/api/task/cancel', { ...authA, task_id: 't_dummy' }],
      ['/api/history/restore', { ...authA, id: 'nonexistent' }],
      ['/api/assets/upload', { ...authA, filename: 'a.png', bytes_base64: VALID_PNG.toString('base64') }],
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

test('CE-10: idle server + live wait produce zero lease.json/presence.json writes and zero SSE storm, while real presence transitions broadcast once (and /api/lease/heartbeat is 404)', async () => {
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

    // 2. Idle window (> 3.2s) -> ZERO writes & ZERO SSE; retired /api/lease/heartbeat returns 404
    await new Promise((r) => setTimeout(r, 60)); // settle watcher debounce
    const eventsBeforeIdle = events.length;
    const presMtimeBeforeIdle = statSync(presenceFile).mtimeMs;

    const auth = { session_id: srv.sessionId, bind_token: srv.bindToken };
    const retiredHb = await postJson(srv.baseUrl, '/api/lease/heartbeat', { ...auth, role: 'client' });
    assert.equal(retiredHb.status, 404);
    assert.equal(retiredHb.data.code, 'not_found');

    await new Promise((r) => setTimeout(r, 3300));

    assert.equal(statSync(leaseFile).mtimeMs, leaseMtimeInitial, 'lease.json mtime must NOT change during idle');
    assert.equal(statSync(presenceFile).mtimeMs, presMtimeBeforeIdle, 'presence.json mtime must NOT change during idle');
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

test('CE-10: SIGKILLed waiter is detected on-demand via /api/lease and /api/doc AND on SSE keepalive ticks with zero 250ms polling', async () => {
  const { DEFAULT_SSE_KEEPALIVE_MS } = await import('../scripts/lib/server.mjs');
  assert.equal(DEFAULT_SSE_KEEPALIVE_MS, 25_000, 'Default SSE keepalive interval must remain 25s');

  const { dir, docPath } = makeTempDoc();
  const recordedIntervals = [];
  const origSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...rest) => {
    recordedIntervals.push(ms);
    return origSetInterval(fn, ms, ...rest);
  };

  let srv = null;
  const sseAbort = new AbortController();
  let child = null;

  try {
    srv = await startServer({ docPath, port: 0, sessionId: 'sess-crash-wait', idleExitGraceMs: 0 });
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

    // Restore setInterval right after SSE connected and verify zero sub-second (250ms) pollers were registered
    globalThis.setInterval = origSetInterval;
    assert.deepEqual(
      recordedIntervals.filter((ms) => Number(ms) < 1000),
      [],
      `Idle server must register ZERO sub-second setInterval pollers, got intervals=${JSON.stringify(recordedIntervals)}`,
    );
    assert.ok(
      recordedIntervals.includes(25_000),
      `Expected only 25s SSE keepalive interval, got intervals=${JSON.stringify(recordedIntervals)}`,
    );

    const spawnAndKillWaiter = async () => {
      const prevCount = events.length;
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
      await waitUntil(() => events.slice(prevCount).some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === true));
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
      child = null;
      return events.length;
    };

    // 1. SIGKILL -> on-demand GET /api/lease detects dead PID & pushes SSE lease_updated (waiter_online: false)
    const afterKill1 = await spawnAndKillWaiter();
    const q = new URLSearchParams({ session_id: srv.sessionId, bind_token: srv.bindToken }).toString();
    const leaseRes = await (await fetch(`${srv.baseUrl}/api/lease?${q}`)).json();
    assert.equal(leaseRes.ok, true);
    assert.equal(leaseRes.lease.status, 'active');
    assert.equal(leaseRes.lease.waiter_online, false);
    await waitUntil(() => events.slice(afterKill1).some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === false));

    // 2. SIGKILL -> on-demand GET /api/doc detects dead PID & pushes SSE lease_updated (waiter_online: false)
    const afterKill2 = await spawnAndKillWaiter();
    const docRes = await (await fetch(`${srv.baseUrl}/api/doc?${q}`)).json();
    assert.equal(docRes.ok, true);
    assert.equal(docRes.lease.status, 'active');
    assert.equal(docRes.lease.waiter_online, false);
    await waitUntil(() => events.slice(afterKill2).some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === false));

    sseAbort.abort();
    await pump.catch(() => {});
  } finally {
    globalThis.setInterval = origSetInterval;
    if (child && child.exitCode === null) child.kill('SIGKILL');
    sseAbort.abort();
    if (srv) await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. SSE keepalive tick detects SIGKILLed waiter automatically without any /api/lease or /api/doc request
  const { dir: dir2, docPath: docPath2 } = makeTempDoc();
  const srv2 = await startServer({
    docPath: docPath2,
    port: 0,
    sessionId: 'sess-keepalive-liveness',
    idleExitGraceMs: 0,
    sseKeepaliveMs: 120,
  });
  const sseAbort2 = new AbortController();
  let child2 = null;
  try {
    const res2 = await fetch(`${srv2.baseUrl}/api/events`, { signal: sseAbort2.signal });
    const events2 = [];
    const reader2 = res2.body.getReader();
    const decoder2 = new TextDecoder();
    let buf2 = '';
    const pump2 = (async () => {
      try {
        while (true) {
          const { value, done } = await reader2.read();
          if (done) break;
          buf2 += decoder2.decode(value, { stream: true });
          const frames = buf2.split('\n\n');
          buf2 = frames.pop() ?? '';
          for (const frame of frames) {
            const evMatch = frame.match(/^event:\s*(.+)$/m);
            const dataMatch = frame.match(/^data:\s*(.+)$/m);
            if (evMatch && dataMatch) {
              events2.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
            }
          }
        }
      } catch {
        /* aborted */
      }
    })();

    const waitUntil2 = async (pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for keepalive liveness event; events=${JSON.stringify(events2)}`);
    };

    await waitUntil2(() => events2.some((e) => e.event === 'connected'));
    child2 = spawn(process.execPath, [
      CLI,
      'wait',
      docPath2,
      '--session',
      srv2.sessionId,
      '--token',
      srv2.bindToken,
      '--timeout',
      '10000',
    ], { stdio: 'ignore' });
    await waitUntil2(() => events2.some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === true));

    const exited2 = new Promise((r) => child2.once('exit', r));
    child2.kill('SIGKILL');
    await exited2;
    child2 = null;

    // Do NOT call /api/lease or /api/doc — wait for SSE keepalive tick to detect dead PID and broadcast offline!
    await waitUntil2(() => events2.some((e) => e.event === 'lease_updated' && e.data?.lease?.waiter_online === false));

    sseAbort2.abort();
    await pump2.catch(() => {});
  } finally {
    if (child2 && child2.exitCode === null) child2.kill('SIGKILL');
    sseAbort2.abort();
    await srv2.close();
    rmSync(dir2, { recursive: true, force: true });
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
