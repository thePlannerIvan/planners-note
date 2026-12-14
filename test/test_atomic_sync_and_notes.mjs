import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { acquireLease } from '../scripts/lib/lease.mjs';
import { listVersions } from '../scripts/lib/history.mjs';
import {
  baselinePathFor,
  openDocumentSnapshot,
  syncDocument,
} from '../scripts/lib/doc-sync.mjs';
import {
  listSuggestions,
  pushSuggestions,
  suggestionsPathFor,
} from '../scripts/lib/suggestions-store.mjs';
import {
  addNote,
  cancelTask,
  claimTask,
  completeTask,
  deleteNote,
  listNotes,
  listTasks,
  releaseTask,
  reopenNote,
  submitNotes,
  takeNextTask,
  updateNote,
} from '../scripts/lib/collab-queue.mjs';
import { startServer } from '../scripts/lib/server.mjs';
import { buildSurface, runCommand } from '../scripts/planners-note.mjs';
import { ALPHABETS, assertPropertyAsync, gen, runStateMachineAsync } from './lib/prop.mjs';

function makeTempDoc(content = '# Atomic Sync\n\nAlpha typo teh here.\n\nBeta claim 99%.\n') {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-t05-'));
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

// ─── Slice 1: Single-Lock Atomic `sync` with `suggestion_ops` (CE-15 / P15) ───

test('CE-15: syncDocument atomically writes .md + updates suggestions.json via suggestion_ops and returns doc_sha & updated suggestions', async () => {
  const initial = '# Atomic Sync\n\nAlpha typo teh here.\n\nBeta claim 99%.\n';
  const { dir, docPath } = makeTempDoc(initial);
  try {
    const snap = await openDocumentSnapshot(docPath);
    await pushSuggestions(docPath, [
      { id: 's_rep_1', kind: 'replace', source: 'editor', exact: 'teh', replacement: 'the', reason: 'typo' },
      { id: 's_rep_2', kind: 'replace', source: 'agent', exact: 'Alpha', replacement: 'Primary', reason: 'tone' },
      { id: 's_flg_1', kind: 'flag', source: 'editor', exact: '99%', reason: 'verify', detail: 'check report' },
    ]);

    // 1. Atomic accept s_rep_1 + write new .md in ONE syncDocument call
    const acceptedMd = initial.replace('teh', 'the');
    const res1 = await syncDocument(docPath, {
      content: acceptedMd,
      base_sha256: snap.sha256,
      suggestion_ops: [{ id: 's_rep_1', status: 'accepted' }],
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.doc_sha, res1.sha256);
    assert.equal(readFileSync(docPath, 'utf8'), acceptedMd);
    assert.equal(res1.suggestions.find((s) => s.id === 's_rep_1').status, 'accepted');
    assert.equal(res1.suggestions.find((s) => s.id === 's_rep_2').status, 'pending');
    assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_rep_1').status, 'accepted');
    assert.equal(listVersions(docPath).versions.length, 1, 'History archived once for .md change');

    // 2. Reject s_rep_2 + check s_flg_1 WITHOUT changing .md -> updates suggestions.json, ZERO .md rewrite or spurious history
    const mtimeBefore = statSync(docPath).mtimeMs;
    const res2 = await syncDocument(docPath, {
      content: acceptedMd,
      base_sha256: res1.doc_sha,
      suggestion_ops: [
        { id: 's_rep_2', status: 'rejected' },
        { id: 's_flg_1', status: 'checked' },
      ],
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.doc_sha, res1.doc_sha);
    assert.equal(res2.suggestions.find((s) => s.id === 's_rep_2').status, 'rejected');
    assert.equal(res2.suggestions.find((s) => s.id === 's_flg_1').status, 'checked');
    assert.equal(statSync(docPath).mtimeMs, mtimeBefore, 'Unchanged .md must not be rewritten on status-only suggestion_ops');
    assert.equal(listVersions(docPath).versions.length, 1, 'Status-only sync must not create spurious history entry');

    // 3. Undo s_rep_1 (restore text + reopen to pending) AND undo s_rep_2 (reopen to pending) atomically
    const res3 = await syncDocument(docPath, {
      content: initial,
      base_sha256: res2.doc_sha,
      suggestion_ops: [
        { id: 's_rep_1', status: 'pending' },
        { id: 's_rep_2', status: 'pending' },
      ],
    });
    assert.equal(res3.ok, true);
    assert.equal(readFileSync(docPath, 'utf8'), initial);
    assert.equal(res3.suggestions.find((s) => s.id === 's_rep_1').status, 'pending');
    assert.equal(res3.suggestions.find((s) => s.id === 's_rep_1').resolved.status, 'resolved');
    assert.equal(res3.suggestions.find((s) => s.id === 's_rep_2').status, 'pending');
    assert.equal(res3.suggestions.find((s) => s.id === 's_rep_2').resolved.status, 'resolved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-15 + CE-5 + P15: syncDocument preserves baseline_missing fail-closed and invalid suggestion_ops atomicity BEFORE mutating .md or suggestions.json', async () => {
  const initial = '# Guard\n\nOriginal typo teh here.\n\nFact 99%.\n';
  const { dir, docPath } = makeTempDoc(initial);
  try {
    const snap = await openDocumentSnapshot(docPath);
    await pushSuggestions(docPath, [
      { id: 's_rep', kind: 'replace', source: 'editor', exact: 'teh', replacement: 'the', reason: 'typo' },
      { id: 's_flg', kind: 'flag', source: 'editor', exact: '99%', reason: 'check' },
    ]);

    // 1. Invalid suggestion_ops (wrong kind: accepting a flag) MUST fail before mutating .md or s_rep
    await assert.rejects(
      () => syncDocument(docPath, {
        content: initial.replace('teh', 'the'),
        base_sha256: snap.sha256,
        suggestion_ops: [
          { id: 's_rep', status: 'accepted' },
          { id: 's_flg', status: 'accepted' },
        ],
      }),
      { code: 'suggest_kind' },
    );
    assert.equal(readFileSync(docPath, 'utf8'), initial, 'Failed suggestion_ops must NOT mutate .md');
    assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_rep').status, 'pending', 'Failed suggestion_ops must NOT partially mutate suggestions.json');

    // 2. Invalid status string MUST fail before mutating .md
    await assert.rejects(
      () => syncDocument(docPath, {
        content: initial.replace('teh', 'the'),
        base_sha256: snap.sha256,
        suggestion_ops: [{ id: 's_rep', status: 'bogus_status' }],
      }),
      { code: 'suggest_decision' },
    );
    assert.equal(readFileSync(docPath, 'utf8'), initial);

    // 3. Evicted baseline + external disk edit -> MUST return baseline_missing WITHOUT mutating .md OR suggestions.json!
    const externalDisk = '# Guard\n\nOriginal typo teh here.\n\nFact 99% rewritten externally.\n';
    rmSync(baselinePathFor(docPath), { force: true });
    writeFileSync(docPath, externalDisk, 'utf8');
    const sugJsonBefore = readFileSync(suggestionsPathFor(docPath), 'utf8');

    const failClosed = await syncDocument(docPath, {
      content: initial.replace('teh', 'the'),
      base_sha256: snap.sha256,
      suggestion_ops: [{ id: 's_rep', status: 'accepted' }],
    });
    assert.equal(failClosed.ok, false);
    assert.equal(failClosed.code, 'baseline_missing');
    assert.equal(failClosed.status, 'baseline_missing');
    assert.equal(readFileSync(docPath, 'utf8'), externalDisk, 'baseline_missing must leave external disk .md untouched');
    assert.equal(
      readFileSync(suggestionsPathFor(docPath), 'utf8'),
      sugJsonBefore,
      'baseline_missing must NEVER mutate suggestions.json on disk',
    );
    assert.equal(
      (await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_rep').status,
      'pending',
      'baseline_missing must NEVER apply suggestion_ops to suggestions.json',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-15 HTTP SSE & Command parity: /api/sync with suggestion_ops broadcasts suggestions_updated and rejects superseded sessions cleanly', async () => {
  const initial = '# SSE Atomic\n\nWord teh here.\n';
  const { dir, docPath } = makeTempDoc(initial);
  const built = await buildSurface({ docPath });
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-atomic', idleExitGraceMs: 0 });
  const surface = {
    file: built.surface_path,
    base: join(dir, '.planners-note', built.surface.id.split('/')[1]),
    dir,
    projectRoot: dir,
    host: 'dsh',
    data: built.surface,
  };

  try {
    const auth = { session_id: srv.sessionId, bind_token: srv.bindToken };
    const docSnap = await (await fetch(`${srv.baseUrl}/api/doc`)).json();
    await pushSuggestions(docPath, [
      { id: 's_sse_1', kind: 'replace', source: 'agent', exact: 'teh', replacement: 'the', reason: 'typo' },
      { id: 's_sse_2', kind: 'replace', source: 'agent', exact: 'Word', replacement: 'Term', reason: 'style' },
    ]);

    // Subscribe to SSE
    const controller = new AbortController();
    const sseRes = await fetch(`${srv.baseUrl}/api/events`, { signal: controller.signal });
    const events = [];
    const reader = sseRes.body.getReader();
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

    await new Promise((r) => setTimeout(r, 40));
    events.length = 0;

    // 1. HTTP POST /api/sync with suggestion_ops mutates both .md & suggestions.json and emits suggestions_updated SSE!
    const nextMd = initial.replace('teh', 'the');
    const httpSync = await postJson(srv.baseUrl, '/api/sync', {
      ...auth,
      content: nextMd,
      base_sha256: docSnap.sha256,
      suggestion_ops: [{ id: 's_sse_1', status: 'accepted' }],
    });
    assert.equal(httpSync.status, 200);
    assert.equal(httpSync.data.ok, true);
    assert.equal(httpSync.data.doc_sha, httpSync.data.sha256);
    assert.equal(httpSync.data.suggestions.find((s) => s.id === 's_sse_1').status, 'accepted');

    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && !events.some((e) => e.event === 'suggestions_updated')) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(events.some((e) => e.event === 'suggestions_updated'), `Expected suggestions_updated SSE, got ${JSON.stringify(events)}`);

    controller.abort();
    await pump.catch(() => {});

    // 2. Command route `sync` with suggestion_ops works identically
    const cmdSync = await runCommand(surface, {
      route: 'sync',
      body: {
        ...auth,
        content: nextMd,
        base_sha256: httpSync.data.doc_sha,
        suggestion_ops: [{ id: 's_sse_2', status: 'rejected' }],
      },
    }, { browser: true });
    assert.equal(cmdSync.ok, true);
    assert.equal(cmdSync.suggestions.find((s) => s.id === 's_sse_2').status, 'rejected');

    // 3. Superseded session MUST be rejected (409) BEFORE mutating .md or suggestions.json
    await acquireLease(docPath, { sessionId: 'sess-other', runtime: 'local' });
    const rejectedSync = await postJson(srv.baseUrl, '/api/sync', {
      ...auth,
      content: '# Hijacked\n',
      base_sha256: cmdSync.doc_sha,
      suggestion_ops: [{ id: 's_sse_2', status: 'pending' }],
    });
    assert.equal(rejectedSync.status, 409);
    assert.equal(rejectedSync.data.code, 'session_superseded');
    assert.equal(readFileSync(docPath, 'utf8'), nextMd);
    assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's_sse_2').status, 'rejected');
  } finally {
    await srv.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── Slice 2: In-Place `note_update` + Tiered In-Flight Note Locking (Q4 / CE-9 / P14) ───

test('note_update edits draft notes in-place preserving ID, created_at, anchor, and list order', async () => {
  const initial = '# Notes Order\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird paragraph.\n';
  const { dir, docPath } = makeTempDoc(initial);
  try {
    const n1 = await addNote(docPath, { text: 'First draft', anchor: { exact: 'First paragraph.' } });
    const n2 = await addNote(docPath, { text: 'Second draft', anchor: { exact: 'Second paragraph.' } });
    const n3 = await addNote(docPath, { text: 'Third draft', scope: 'doc' });

    const beforeIds = (await listNotes(docPath)).notes.map((n) => n.id);
    assert.deepEqual(beforeIds, [n1.note.id, n2.note.id, n3.note.id]);

    const updated = await updateNote(docPath, { id: n2.note.id, text: '  Second draft refined  ' });
    assert.equal(updated.ok, true);
    assert.equal(updated.note.id, n2.note.id, 'note_update must preserve original ID');
    assert.equal(updated.note.text, 'Second draft refined');
    assert.equal(updated.note.created_at, n2.note.created_at, 'note_update must preserve created_at');
    assert.equal(updated.note.anchor.exact, 'Second paragraph.', 'note_update must preserve anchor');
    assert.equal(updated.note.status, 'draft');
    assert.equal(updated.note.task_id, null);

    const after = (await listNotes(docPath)).notes;
    assert.deepEqual(after.map((n) => n.id), [n1.note.id, n2.note.id, n3.note.id], 'note_update must preserve exact list order');
    assert.equal(after[1].text, 'Second draft refined');

    // Validation errors
    await assert.rejects(() => updateNote(docPath, { id: '', text: 'x' }), { code: 'note_id' });
    await assert.rejects(() => updateNote(docPath, { id: n2.note.id, text: '   ' }), { code: 'note_text' });
    await assert.rejects(() => updateNote(docPath, { id: 'n_missing', text: 'ok' }), { code: 'note_missing' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CE-9 / Q4: tiered submitted note protection — pending syncs/auto-cancels task, claimed rejects 409 note_locked, handled freely reopens/deletes', async () => {
  const initial = '# Tiered Lock\n\nPara A.\n\nPara B.\n\nPara C.\n';
  const { dir, docPath } = makeTempDoc(initial);
  const built = await buildSurface({ docPath });
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-lock', idleExitGraceMs: 0 });
  const surface = {
    file: built.surface_path,
    base: join(dir, '.planners-note', built.surface.id.split('/')[1]),
    dir,
    projectRoot: dir,
    host: 'dsh',
    data: built.surface,
  };

  try {
    const auth = { session_id: srv.sessionId, bind_token: srv.bindToken };

    // Subscribe to SSE to confirm notes_updated + tasks_updated emissions
    const controller = new AbortController();
    const sseRes = await fetch(`${srv.baseUrl}/api/events`, { signal: controller.signal });
    const events = [];
    const reader = sseRes.body.getReader();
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
    await new Promise((r) => setTimeout(r, 40));

    // Batch 1: 3 notes submitted -> task1 (status: pending)
    const n1 = await addNote(docPath, { text: 'Note 1 orig', anchor: { exact: 'Para A.' } });
    const n2 = await addNote(docPath, { text: 'Note 2 orig', anchor: { exact: 'Para B.' } });
    const n3 = await addNote(docPath, { text: 'Note 3 orig', anchor: { exact: 'Para C.' } });
    const sub1 = await submitNotes(docPath, { sessionId: srv.sessionId });
    const task1Id = sub1.task.id;
    assert.equal(sub1.task.status, 'pending');
    assert.equal(sub1.task.items.length, 3);

    // 1. Pending task -> HTTP note_update updates BOTH notes.json AND tasks.json item body + summary, emitting notes_updated + tasks_updated
    events.length = 0;
    const updPending = await postJson(srv.baseUrl, '/api/note/update', {
      ...auth,
      id: n1.note.id,
      text: 'Note 1 edited while pending',
    });
    assert.equal(updPending.status, 200);
    assert.equal(updPending.data.ok, true);
    assert.equal(updPending.data.note.text, 'Note 1 edited while pending');
    const t1AfterEdit = (await listTasks(docPath)).tasks.find((t) => t.id === task1Id);
    assert.equal(t1AfterEdit.items.find((i) => i.note_id === n1.note.id).text, 'Note 1 edited while pending');
    assert.ok(t1AfterEdit.text.includes('Note 1 edited while pending'));
    const d1 = Date.now() + 800;
    while (Date.now() < d1 && !(events.some((e) => e.event === 'notes_updated') && events.some((e) => e.event === 'tasks_updated'))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(events.some((e) => e.event === 'notes_updated'), 'note_update on pending note must emit notes_updated');
    assert.ok(events.some((e) => e.event === 'tasks_updated'), 'note_update on pending note must emit tasks_updated');

    // 2. Pending task -> reopen n2 moves n2 back to draft (task_id: null) and removes ONLY n2 from task1 (task1 remains pending with 2 items)
    const reopPending = await postJson(srv.baseUrl, '/api/note/reopen', { ...auth, id: n2.note.id });
    assert.equal(reopPending.status, 200);
    assert.equal(reopPending.data.note.status, 'draft');
    assert.equal(reopPending.data.note.task_id, null);
    const t1AfterReop = (await listTasks(docPath)).tasks.find((t) => t.id === task1Id);
    assert.equal(t1AfterReop.status, 'pending');
    assert.deepEqual(t1AfterReop.items.map((i) => i.note_id), [n1.note.id, n3.note.id]);

    // 3. Pending task -> delete n3 removes n3 from notes.json and task1 (task1 remains pending with 1 item: n1)
    const delPending = await postJson(srv.baseUrl, '/api/note/delete', { ...auth, id: n3.note.id });
    assert.equal(delPending.status, 200);
    const t1AfterDel = (await listTasks(docPath)).tasks.find((t) => t.id === task1Id);
    assert.equal(t1AfterDel.status, 'pending');
    assert.deepEqual(t1AfterDel.items.map((i) => i.note_id), [n1.note.id]);

    // 4. Deleting/reopening the LAST remaining item in a pending task auto-cancels the empty pending task!
    const reopLast = await reopenNote(docPath, { id: n1.note.id });
    assert.equal(reopLast.ok, true);
    assert.equal(reopLast.task_cancelled, true);
    const t1Cancelled = (await listTasks(docPath, { includeAll: true })).tasks.find((t) => t.id === task1Id);
    assert.equal(t1Cancelled.status, 'cancelled');
    assert.equal(t1Cancelled.items.length, 0);
    assert.equal((await listTasks(docPath, { status: 'pending' })).tasks.length, 0);
    assert.equal((await takeNextTask(docPath, { sessionId: srv.sessionId })).task, null, 'Cancelled task must never be claimed by takeNextTask');

    // Also verify deleting the last item auto-cancels a pending task
    const subForDel = await submitNotes(docPath, { sessionId: srv.sessionId }); // submits n1 & n2
    assert.equal(subForDel.task.items.length, 2);
    await deleteNote(docPath, { id: n2.note.id });
    assert.equal((await listTasks(docPath, { status: 'pending' })).tasks.length, 1);
    const delLast = await deleteNote(docPath, { id: n1.note.id });
    assert.equal(delLast.ok, true);
    assert.equal(delLast.task_cancelled, true);
    assert.equal((await listTasks(docPath, { status: 'pending' })).tasks.length, 0);

    // 5. Claimed task -> ALL 3 mutations (update, reopen, delete) REJECTED with 409 note_locked across kernel, HTTP, and command!
    const nClaimed = await addNote(docPath, { text: 'In-flight note', anchor: { exact: 'Para A.' } });
    const subClaim = await submitNotes(docPath, { sessionId: srv.sessionId });
    const claimed = await claimTask(docPath, { task_id: subClaim.task.id });
    assert.equal(claimed.task.status, 'claimed');

    for (const [label, fn] of [
      ['kernel updateNote', () => updateNote(docPath, { id: nClaimed.note.id, text: 'tamper' })],
      ['kernel reopenNote', () => reopenNote(docPath, { id: nClaimed.note.id })],
      ['kernel deleteNote', () => deleteNote(docPath, { id: nClaimed.note.id })],
    ]) {
      const r = await fn();
      assert.equal(r.ok, false, `${label} must fail on claimed note`);
      assert.equal(r.code, 'note_locked', `${label} must return note_locked`);
    }

    for (const [httpPath, body] of [
      ['/api/note/update', { ...auth, id: nClaimed.note.id, text: 'tamper' }],
      ['/api/note/reopen', { ...auth, id: nClaimed.note.id }],
      ['/api/note/delete', { ...auth, id: nClaimed.note.id }],
    ]) {
      const r = await postJson(srv.baseUrl, httpPath, body);
      assert.equal(r.status, 409, `HTTP ${httpPath} on claimed note must return 409, got ${r.status}`);
      assert.equal(r.data.ok, false);
      assert.equal(r.data.code, 'note_locked');
    }

    for (const [route, body] of [
      ['note_update', { ...auth, id: nClaimed.note.id, text: 'tamper' }],
      ['note_reopen', { ...auth, id: nClaimed.note.id }],
      ['note_delete', { ...auth, id: nClaimed.note.id }],
    ]) {
      const r = await runCommand(surface, { route, body }, { browser: true });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'note_locked');
    }

    // Confirm claimed note & task are 100% untouched
    const intactNote = (await listNotes(docPath)).notes.find((n) => n.id === nClaimed.note.id);
    assert.equal(intactNote.text, 'In-flight note');
    assert.equal(intactNote.status, 'submitted');
    assert.equal((await listTasks(docPath)).tasks.find((t) => t.id === subClaim.task.id).items.length, 1);

    // 6. Complete task -> note transitions to handled -> freely reopenable and deletable again!
    await completeTask(docPath, { task_id: subClaim.task.id, summary: 'done' });
    const handledNote = (await listNotes(docPath)).notes.find((n) => n.id === nClaimed.note.id);
    assert.equal(handledNote.status, 'handled');

    // Handled note cannot be edited directly via note_update until reopened
    const editHandled = await postJson(srv.baseUrl, '/api/note/update', { ...auth, id: nClaimed.note.id, text: 'direct edit' });
    assert.equal(editHandled.status, 400);
    assert.equal(editHandled.data.code, 'note_state');

    // Reopen handled -> draft -> edit via command note_update -> delete freely
    const reopened = await reopenNote(docPath, { id: nClaimed.note.id });
    assert.equal(reopened.ok, true);
    assert.equal(reopened.note.status, 'draft');
    assert.equal(reopened.note.task_id, null);

    const cmdUpd = await runCommand(surface, {
      route: 'note_update',
      body: { ...auth, id: nClaimed.note.id, text: 'Updated via command' },
    }, { browser: true });
    assert.equal(cmdUpd.ok, true);
    assert.equal(cmdUpd.note.text, 'Updated via command');

    const delDone = await deleteNote(docPath, { id: nClaimed.note.id });
    assert.equal(delDone.ok, true);

    controller.abort();
    await pump.catch(() => {});
  } finally {
    await srv.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ticket #03 crash-recovery safety valves: task_release unlocks claimed notes & allows re-pickup; task_cancel reverts pending/claimed notes to draft without loss', async () => {
  const initial = '# Recovery Valve\n\nPara 1.\n\nPara 2.\n';
  const { dir, docPath } = makeTempDoc(initial);
  const built = await buildSurface({ docPath });
  const srv = await startServer({ docPath, port: 0, sessionId: 'sess-rec-1', idleExitGraceMs: 0 });
  const surface = {
    file: built.surface_path,
    base: join(dir, '.planners-note', built.surface.id.split('/')[1]),
    dir,
    projectRoot: dir,
    host: 'dsh',
    data: built.surface,
  };

  try {
    const auth = { session_id: srv.sessionId, bind_token: srv.bindToken };

    // Subscribe to SSE to verify task_release & task_cancel emit tasks_updated + notes_updated
    const controller = new AbortController();
    const sseRes = await fetch(`${srv.baseUrl}/api/events`, { signal: controller.signal });
    const events = [];
    const reader = sseRes.body.getReader();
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
    await new Promise((r) => setTimeout(r, 40));

    // 1. Submit & claim a notes task -> linked note is locked (409 note_locked)
    const n1 = await addNote(docPath, { text: 'Original feedback A', anchor: { exact: 'Para 1.' } });
    const n2 = await addNote(docPath, { text: 'Original feedback B', anchor: { exact: 'Para 2.' } });
    const sub1 = await submitNotes(docPath, { sessionId: srv.sessionId });
    const claimed1 = await takeNextTask(docPath, { sessionId: srv.sessionId });
    assert.equal(claimed1.task.status, 'claimed');
    assert.ok(claimed1.task.claimed_at);

    const lockedBefore = await postJson(srv.baseUrl, '/api/note/update', { ...auth, id: n1.note.id, text: 'Locked edit' });
    assert.equal(lockedBefore.status, 409);
    assert.equal(lockedBefore.data.code, 'note_locked');

    // 2. HTTP POST /api/task/release -> transitions claimed -> pending, clears claimed_at, unlocks linked notes, emits SSE
    events.length = 0;
    const relHttp = await postJson(srv.baseUrl, '/api/task/release', { ...auth, task_id: sub1.task.id });
    assert.equal(relHttp.status, 200);
    assert.equal(relHttp.data.ok, true);
    assert.equal(relHttp.data.task.status, 'pending');
    assert.equal(relHttp.data.task.claimed_at, null);
    assert.equal(relHttp.data.task.session_id, null);
    const dRel = Date.now() + 800;
    while (Date.now() < dRel && !(events.some((e) => e.event === 'tasks_updated') && events.some((e) => e.event === 'notes_updated'))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(events.some((e) => e.event === 'tasks_updated'));
    assert.ok(events.some((e) => e.event === 'notes_updated'));

    // Releasing a pending task fails with 409 task_state
    const relAgain = await postJson(srv.baseUrl, '/api/task/release', { ...auth, task_id: sub1.task.id });
    assert.equal(relAgain.status, 409);
    assert.equal(relAgain.data.code, 'task_state');

    // Linked note is now unlocked -> human can edit in-place AND another session can re-claim!
    const unlockedEdit = await postJson(srv.baseUrl, '/api/note/update', { ...auth, id: n1.note.id, text: 'Edited after release' });
    assert.equal(unlockedEdit.status, 200);
    assert.equal(unlockedEdit.data.note.text, 'Edited after release');

    const rePicked = await takeNextTask(docPath, { sessionId: 'sess-rec-new-agent' });
    assert.equal(rePicked.task?.id, sub1.task.id);
    assert.equal(rePicked.task?.status, 'claimed');
    assert.equal(rePicked.task?.session_id, 'sess-rec-new-agent');

    // 3. Command route `task_cancel` (browser: true) on a CLAIMED task cancels it, sets cancelled_at,
    //    and reverts BOTH linked submitted notes back to draft with task_id: null (zero feedback lost!)
    events.length = 0;
    const cancelClaimed = await runCommand(surface, {
      route: 'task_cancel',
      body: { ...auth, task_id: sub1.task.id },
    }, { browser: true });
    assert.equal(cancelClaimed.ok, true);
    assert.equal(cancelClaimed.task.status, 'cancelled');
    assert.ok(cancelClaimed.task.cancelled_at);
    assert.deepEqual(cancelClaimed.reverted_note_ids.sort(), [n1.note.id, n2.note.id].sort());

    const notesAfterCancel = (await listNotes(docPath)).notes;
    assert.equal(notesAfterCancel.length, 2);
    for (const note of notesAfterCancel) {
      assert.equal(note.status, 'draft');
      assert.equal(note.task_id, null);
    }
    assert.equal(notesAfterCancel.find((n) => n.id === n1.note.id).text, 'Edited after release');
    assert.equal(notesAfterCancel.find((n) => n.id === n2.note.id).text, 'Original feedback B');
    // Cancelled task excluded from active-only default listTasks
    assert.deepEqual((await listTasks(docPath)).tasks, []);

    // 4. HTTP POST /api/task/cancel on a PENDING task also cancels & reverts linked notes + emits SSE
    const sub2 = await submitNotes(docPath, { sessionId: srv.sessionId });
    events.length = 0;
    const cancelPending = await postJson(srv.baseUrl, '/api/task/cancel', { ...auth, task_id: sub2.task.id });
    assert.equal(cancelPending.status, 200);
    assert.equal(cancelPending.data.ok, true);
    assert.equal(cancelPending.data.task.status, 'cancelled');
    assert.ok(cancelPending.data.task.cancelled_at);
    const dCan = Date.now() + 800;
    while (Date.now() < dCan && !(events.some((e) => e.event === 'tasks_updated') && events.some((e) => e.event === 'notes_updated'))) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(events.some((e) => e.event === 'tasks_updated'));
    assert.ok(events.some((e) => e.event === 'notes_updated'));
    assert.ok((await listNotes(docPath)).notes.every((n) => n.status === 'draft' && n.task_id === null));

    // 5. Validation errors: missing id (400 task_id), nonexistent (400 task_missing), cancelling already cancelled/completed (409 task_state)
    const badId = await postJson(srv.baseUrl, '/api/task/cancel', { ...auth });
    assert.equal(badId.status, 400);
    assert.equal(badId.data.code, 'task_id');

    const badMissing = await postJson(srv.baseUrl, '/api/task/release', { ...auth, task_id: 't_missing' });
    assert.equal(badMissing.status, 400);
    assert.equal(badMissing.data.code, 'task_missing');

    const cancelAgain = await postJson(srv.baseUrl, '/api/task/cancel', { ...auth, task_id: sub2.task.id });
    assert.equal(cancelAgain.status, 409);
    assert.equal(cancelAgain.data.code, 'task_state');

    controller.abort();
    await pump.catch(() => {});
  } finally {
    await srv.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('property (P14 / CE-9 / CE-15): stateful model-based test of notes, tasks, and atomic sync suggestion_ops transitions', async () => {
  const cmdGen = gen.oneOf(
    gen.word({ minLength: 3, maxLength: 10, alphabet: ALPHABETS.lower }).map((w) => ({ type: 'addNote', text: `note-${w}` })),
    gen.record({
      idx: gen.int(0, 4),
      text: gen.word({ minLength: 3, maxLength: 10, alphabet: ALPHABETS.lower }).map((w) => `upd-${w}`),
    }).map((x) => ({ type: 'updateNote', ...x })),
    gen.int(0, 4).map((idx) => ({ type: 'reopenNote', idx })),
    gen.int(0, 4).map((idx) => ({ type: 'deleteNote', idx })),
    gen.constant({ type: 'submitNotes' }),
    gen.constant({ type: 'takeTask' }),
    gen.int(0, 3).map((idx) => ({ type: 'releaseTask', idx })),
    gen.int(0, 3).map((idx) => ({ type: 'cancelTask', idx })),
    gen.int(0, 3).map((idx) => ({ type: 'completeTask', idx })),
    gen.record({
      idx: gen.int(0, 1),
      op: gen.constantFrom('accepted', 'rejected', 'pending'),
    }).map((x) => ({ type: 'atomicSyncSug', ...x })),
  );

  const seqGen = gen.array(cmdGen, { minLength: 6, maxLength: 24 });

  await assertPropertyAsync(
    seqGen,
    (commands) => runStateMachineAsync(commands, {
      async setup() {
        const initial = '# State Machine\n\nAlpha token0 here.\n\nBeta token1 here.\n';
        const { dir, docPath } = makeTempDoc(initial);
        const snap = await openDocumentSnapshot(docPath);
        await pushSuggestions(docPath, [
          { id: 'sm_s0', kind: 'replace', source: 'agent', exact: 'token0', replacement: 'fixed0', reason: 'r0' },
          { id: 'sm_s1', kind: 'replace', source: 'agent', exact: 'token1', replacement: 'fixed1', reason: 'r1' },
        ]);
        return {
          dir,
          docPath,
          docSha: snap.sha256,
          content: initial,
          // Reference model
          notes: [], // [{ id, text, status, task_id }]
          tasks: [], // [{ id, status, itemIds: [noteId] }]
          sugs: { sm_s0: 'pending', sm_s1: 'pending' },
        };
      },
      async apply(cmd, state) {
        if (cmd.type === 'addNote') {
          const res = await addNote(state.docPath, { text: cmd.text, scope: 'doc' });
          assert.equal(res.ok, true);
          state.notes.push({ id: res.note.id, text: cmd.text, status: 'draft', task_id: null });
          return;
        }

        if (cmd.type === 'updateNote') {
          if (state.notes.length === 0) return;
          const target = state.notes[cmd.idx % state.notes.length];
          const linkedTask = target.task_id ? state.tasks.find((t) => t.id === target.task_id) : null;
          if (target.status === 'submitted' && linkedTask?.status === 'claimed') {
            const res = await updateNote(state.docPath, { id: target.id, text: cmd.text });
            assert.equal(res.ok, false);
            assert.equal(res.code, 'note_locked');
          } else if (target.status === 'handled') {
            await assert.rejects(() => updateNote(state.docPath, { id: target.id, text: cmd.text }), { code: 'note_state' });
          } else {
            const res = await updateNote(state.docPath, { id: target.id, text: cmd.text });
            assert.equal(res.ok, true);
            assert.equal(res.note.id, target.id);
            target.text = cmd.text;
          }
          return;
        }

        if (cmd.type === 'reopenNote') {
          if (state.notes.length === 0) return;
          const target = state.notes[cmd.idx % state.notes.length];
          const linkedTask = target.task_id ? state.tasks.find((t) => t.id === target.task_id) : null;
          if (target.status === 'submitted' && linkedTask?.status === 'claimed') {
            const res = await reopenNote(state.docPath, { id: target.id });
            assert.equal(res.ok, false);
            assert.equal(res.code, 'note_locked');
          } else {
            const res = await reopenNote(state.docPath, { id: target.id });
            assert.equal(res.ok, true);
            if (target.status === 'submitted' && linkedTask?.status === 'pending') {
              linkedTask.itemIds = linkedTask.itemIds.filter((id) => id !== target.id);
              if (linkedTask.itemIds.length === 0) linkedTask.status = 'cancelled';
            }
            target.status = 'draft';
            target.task_id = null;
          }
          return;
        }

        if (cmd.type === 'deleteNote') {
          if (state.notes.length === 0) return;
          const pos = cmd.idx % state.notes.length;
          const target = state.notes[pos];
          const linkedTask = target.task_id ? state.tasks.find((t) => t.id === target.task_id) : null;
          if (target.status === 'submitted' && linkedTask?.status === 'claimed') {
            const res = await deleteNote(state.docPath, { id: target.id });
            assert.equal(res.ok, false);
            assert.equal(res.code, 'note_locked');
          } else {
            const res = await deleteNote(state.docPath, { id: target.id });
            assert.equal(res.ok, true);
            if (target.status === 'submitted' && linkedTask?.status === 'pending') {
              linkedTask.itemIds = linkedTask.itemIds.filter((id) => id !== target.id);
              if (linkedTask.itemIds.length === 0) linkedTask.status = 'cancelled';
            }
            state.notes.splice(pos, 1);
          }
          return;
        }

        if (cmd.type === 'submitNotes') {
          const drafts = state.notes.filter((n) => n.status === 'draft');
          if (drafts.length === 0) {
            await assert.rejects(() => submitNotes(state.docPath, { sessionId: 'sess-sm' }), { code: 'notes_empty' });
            return;
          }
          const res = await submitNotes(state.docPath, { sessionId: 'sess-sm' });
          assert.equal(res.ok, true);
          state.tasks.push({ id: res.task.id, status: 'pending', itemIds: drafts.map((d) => d.id) });
          for (const d of drafts) {
            d.status = 'submitted';
            d.task_id = res.task.id;
          }
          return;
        }

        if (cmd.type === 'takeTask') {
          const nextPending = state.tasks.find((t) => t.status === 'pending');
          const res = await takeNextTask(state.docPath, { sessionId: 'sess-sm' });
          assert.equal(res.ok, true);
          if (!nextPending) {
            assert.equal(res.task, null);
          } else {
            assert.equal(res.task.id, nextPending.id);
            nextPending.status = 'claimed';
          }
          return;
        }

        if (cmd.type === 'releaseTask') {
          const claimedTasks = state.tasks.filter((t) => t.status === 'claimed');
          if (claimedTasks.length === 0) return;
          const targetTask = claimedTasks[cmd.idx % claimedTasks.length];
          const res = await releaseTask(state.docPath, { task_id: targetTask.id });
          assert.equal(res.ok, true);
          assert.equal(res.task.status, 'pending');
          assert.equal(res.task.claimed_at, null);
          targetTask.status = 'pending';
          return;
        }

        if (cmd.type === 'cancelTask') {
          const active = state.tasks.filter((t) => t.status === 'claimed' || t.status === 'pending');
          if (active.length === 0) return;
          const targetTask = active[cmd.idx % active.length];
          const res = await cancelTask(state.docPath, { task_id: targetTask.id });
          assert.equal(res.ok, true);
          assert.equal(res.task.status, 'cancelled');
          assert.ok(res.task.cancelled_at);
          targetTask.status = 'cancelled';
          targetTask.cancelledByValve = true;
          for (const n of state.notes) {
            if (n.task_id === targetTask.id && n.status === 'submitted') {
              n.status = 'draft';
              n.task_id = null;
            }
          }
          return;
        }

        if (cmd.type === 'completeTask') {
          const active = state.tasks.filter((t) => t.status === 'claimed' || t.status === 'pending');
          if (active.length === 0) return;
          const targetTask = active[cmd.idx % active.length];
          const res = await completeTask(state.docPath, { task_id: targetTask.id });
          assert.equal(res.ok, true);
          targetTask.status = 'completed';
          for (const n of state.notes) {
            if (n.task_id === targetTask.id && n.status === 'submitted') {
              n.status = 'handled';
            }
          }
          return;
        }

        if (cmd.type === 'atomicSyncSug') {
          const sugId = cmd.idx === 0 ? 'sm_s0' : 'sm_s1';
          const origTok = cmd.idx === 0 ? 'token0' : 'token1';
          const replTok = cmd.idx === 0 ? 'fixed0' : 'fixed1';
          let nextContent = state.content;
          if (cmd.op === 'accepted') {
            nextContent = nextContent.replace(origTok, replTok);
          } else if (cmd.op === 'pending' && state.sugs[sugId] === 'accepted') {
            nextContent = nextContent.replace(replTok, origTok);
          }
          const res = await syncDocument(state.docPath, {
            content: nextContent,
            base_sha256: state.docSha,
            suggestion_ops: [{ id: sugId, status: cmd.op }],
          });
          assert.equal(res.ok, true);
          state.content = nextContent;
          state.docSha = res.doc_sha;
          state.sugs[sugId] = cmd.op;
        }
      },
      async invariant(state) {
        const actualNotes = (await listNotes(state.docPath)).notes;
        assert.deepEqual(
          actualNotes.map((n) => ({ id: n.id, text: n.text, status: n.status, task_id: n.task_id })),
          state.notes,
          'Disk notes.json must match reference model in IDs, order, text, status, and task_id',
        );

        const actualTasks = (await listTasks(state.docPath, { includeAll: true })).tasks;
        assert.equal(actualTasks.length, state.tasks.length);
        for (const expectedTask of state.tasks) {
          const actual = actualTasks.find((t) => t.id === expectedTask.id);
          assert.ok(actual, `Missing task ${expectedTask.id}`);
          assert.equal(actual.status, expectedTask.status);
          if (expectedTask.status === 'pending') {
            assert.ok(actual.items.length > 0, 'Pending task must never have 0 items');
            assert.deepEqual(actual.items.map((i) => i.note_id), expectedTask.itemIds);
            for (const item of actual.items) {
              const note = state.notes.find((n) => n.id === item.note_id);
              assert.ok(note && note.status === 'submitted' && note.task_id === actual.id);
              assert.equal(item.text, note.text, 'Pending task item text must stay synced with updated note text');
            }
          }
          if (expectedTask.status === 'cancelled' && !expectedTask.cancelledByValve) {
            assert.equal(actual.items.length, 0);
          }
        }

        // Suggestions and .md stay atomic
        assert.equal(readFileSync(state.docPath, 'utf8'), state.content);
        const actualSugs = (await listSuggestions(state.docPath)).suggestions;
        for (const [id, expectedStatus] of Object.entries(state.sugs)) {
          assert.equal(actualSugs.find((s) => s.id === id).status, expectedStatus);
        }
      },
      async teardown(state) {
        rmSync(state.dir, { recursive: true, force: true });
      },
    }),
    { name: 'P14-CE9-CE15-notes-tasks-suggestions-sm', runs: 35 },
  );
});

test('AppTransport exposes note_update, task_release, and task_cancel routes/methods across both local HTTP and DSH sidebar modes', async () => {
  const { runInNewContext } = await import('node:vm');
  const { fileURLToPath } = await import('node:url');
  const transportPath = fileURLToPath(new URL('../assets/app-transport.js', import.meta.url));
  const transportSrc = readFileSync(transportPath, 'utf8');

  // Local transport
  const localCalls = [];
  const localSandbox = {
    globalThis: null,
    URLSearchParams,
    fetch: async (url, init) => {
      localCalls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true, note: { id: 'n1', text: 'updated' } }) };
    },
  };
  localSandbox.globalThis = localSandbox;
  runInNewContext(transportSrc, localSandbox);
  assert.equal(localSandbox.AppTransport.ROUTES.note_update, '/api/note/update');
  assert.equal(localSandbox.AppTransport.ROUTES.task_release, '/api/task/release');
  assert.equal(localSandbox.AppTransport.ROUTES.task_cancel, '/api/task/cancel');
  const localT = await localSandbox.AppTransport.connect();
  assert.equal(typeof localT.noteUpdate, 'function');
  assert.equal(typeof localT.releaseTask, 'function');
  assert.equal(typeof localT.cancelTask, 'function');
  const localRes = await localT.noteUpdate({ id: 'n1', text: 'updated' });
  assert.equal(localRes.ok, true);
  assert.equal(localCalls[0].url, '/api/note/update');
  assert.deepEqual(JSON.parse(localCalls[0].init.body), { id: 'n1', text: 'updated' });

  await localT.releaseTask({ task_id: 't1' });
  assert.equal(localCalls[1].url, '/api/task/release');
  assert.deepEqual(JSON.parse(localCalls[1].init.body), { task_id: 't1' });

  await localT.cancelTask({ task_id: 't2' });
  assert.equal(localCalls[2].url, '/api/task/cancel');
  assert.deepEqual(JSON.parse(localCalls[2].init.body), { task_id: 't2' });

  // Sidebar transport
  const sidebarCalls = [];
  const sidebarSandbox = {
    globalThis: null,
    URLSearchParams,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    __REVIEW_BASE__: '/mock',
    ReviewBridge: {
      connect: async () => ({
        capabilities: ['command'],
        command: async (req) => {
          sidebarCalls.push(req);
          return { ok: true, note: { id: 'n1', text: 'sidebar-updated' } };
        },
        asset: async (p) => p,
        on: () => {},
      }),
    },
  };
  sidebarSandbox.globalThis = sidebarSandbox;
  runInNewContext(transportSrc, sidebarSandbox);
  const sidebarT = await sidebarSandbox.AppTransport.connect();
  assert.equal(typeof sidebarT.noteUpdate, 'function');
  assert.equal(typeof sidebarT.releaseTask, 'function');
  assert.equal(typeof sidebarT.cancelTask, 'function');
  const sidebarRes = await sidebarT.noteUpdate({ id: 'n1', text: 'sidebar-updated' });
  assert.equal(sidebarRes.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(sidebarCalls[0])), { route: 'note_update', body: { id: 'n1', text: 'sidebar-updated' } });

  await sidebarT.releaseTask({ task_id: 't1' });
  assert.deepEqual(JSON.parse(JSON.stringify(sidebarCalls[1])), { route: 'task_release', body: { task_id: 't1' } });

  await sidebarT.cancelTask({ task_id: 't2' });
  assert.deepEqual(JSON.parse(JSON.stringify(sidebarCalls[2])), { route: 'task_cancel', body: { task_id: 't2' } });
});
