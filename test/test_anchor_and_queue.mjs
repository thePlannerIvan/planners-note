import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stateDirFor } from '../scripts/lib/doc-io.mjs';
import { captureAnchor, resolveAnchor } from '../scripts/lib/sidecar-anchor.mjs';
import * as collabQueueModule from '../scripts/lib/collab-queue.mjs';
import {
  addNote,
  cancelTask,
  claimTask,
  completeTask,
  deleteNote,
  dispatchFlags,
  listNotes,
  listTasks,
  QUEUE_CONTRACT,
  queuePathFor,
  reopenNote,
  submitNotes,
  takeNextTask,
} from '../scripts/lib/collab-queue.mjs';
import {
  acceptAllSuggestions,
  decideSuggestion,
  listSuggestions,
  pushSuggestions,
} from '../scripts/lib/suggestions-store.mjs';

function makeTempDoc(content) {
  const dir = mkdtempSync(join(tmpdir(), 'planners-note-queue-'));
  const docPath = join(dir, 'draft.md');
  writeFileSync(docPath, content, 'utf8');
  return { dir, docPath };
}

test('3-tier anchoring: Tier 1 exact, Tier 2 after 50-line shift + block edit, Tier 3 fuzzy, and stale fallback', () => {
  const original = [
    '# Report',
    '',
    '## Market Analysis',
    '',
    'Our conversion rate reached 18.4% in Q3 across tier-one cities, outperforming baseline by 4 points.',
    '',
    '## Conclusion',
    '',
    'Focus on retention.',
    '',
  ].join('\n');

  const target = '18.4% in Q3 across tier-one cities';
  const from = original.indexOf(target);
  const to = from + target.length;
  const anchor = captureAnchor(original, from, to);

  // Tier 1: unmodified
  const r1 = resolveAnchor(original, anchor);
  assert.equal(r1.status, 'resolved');
  assert.equal(r1.tier, 1);
  assert.equal(original.slice(r1.from, r1.to), target);

  // Tier 2: 50 lines inserted above AND end of same block edited (blockHash changed, prefix/suffix intact)
  const filler = Array.from({ length: 50 }, (_, i) => `Filler line ${i + 1}.`).join('\n');
  const shiftedDoc = [
    '# Report',
    '',
    filler,
    '',
    '## Market Analysis',
    '',
    'Our conversion rate reached 18.4% in Q3 across tier-one cities, beating previous forecasts.',
    '',
    '## Conclusion',
    '',
    'Focus on retention.',
    '',
  ].join('\n');

  const r2 = resolveAnchor(shiftedDoc, anchor);
  assert.equal(r2.status, 'resolved');
  assert.equal(r2.tier, 2);
  assert.equal(shiftedDoc.slice(r2.from, r2.to), target);

  // Tier 3: 50 lines inserted AND prefix/suffix modified AND target slightly edited
  const fuzzyDoc = [
    '# Report',
    '',
    filler,
    '',
    '## Market Analysis',
    '',
    'Overall conversion hit 18.4% in Q3 across tier-1 cities, beating forecasts.',
    '',
    '## Conclusion',
    '',
    'Focus on retention.',
    '',
  ].join('\n');

  const r3 = resolveAnchor(fuzzyDoc, anchor);
  assert.equal(r3.status, 'resolved');
  assert.equal(r3.tier, 3);
  assert.ok(fuzzyDoc.slice(r3.from, r3.to).includes('18.4%'));

  // Stale: target completely replaced
  const staleDoc = '# Report\n\n## Market Analysis\n\nCompletely unrelated summary.\n';
  const rStale = resolveAnchor(staleDoc, anchor);
  assert.equal(rStale.status, 'stale');
  assert.equal(rStale.tier, 0);
  assert.equal(rStale.from, null);
});

test('unified review queue: suggest never mutates .md; accept/accept-all apply cleanly; notes & tasks share atomic queue.json', async () => {
  assert.equal('NOTES_CONTRACT' in collabQueueModule, false, 'Legacy NOTES_CONTRACT must be removed');
  assert.equal('TASKS_CONTRACT' in collabQueueModule, false, 'Legacy TASKS_CONTRACT must be removed');
  assert.equal('notesPathFor' in collabQueueModule, false, 'Legacy notesPathFor must be removed');
  assert.equal('tasksPathFor' in collabQueueModule, false, 'Legacy tasksPathFor must be removed');
  assert.equal(QUEUE_CONTRACT, 'planners-note-queue/2');
  const initial = [
    '# Draft',
    '',
    'First sentence with typo teh here.',
    '',
    'Second sentence claims 99% growth without source.',
    '',
    'Third sentence has weak phrasing.',
    '',
  ].join('\n');

  const { dir, docPath } = makeTempDoc(initial);
  try {
    const sRes = await pushSuggestions(docPath, [
      {
        kind: 'replace',
        source: 'editor',
        exact: 'teh',
        replacement: 'the',
        reason: '拼写错误',
        severity: 'high',
      },
      {
        kind: 'flag',
        source: 'editor',
        exact: '99% growth',
        reason: '缺少来源支撑',
        severity: 'medium',
        detail: '核查 Q3 官方财报增速口径',
      },
      {
        kind: 'replace',
        source: 'agent',
        exact: 'weak phrasing',
        replacement: 'clear phrasing',
        reason: '表达更有力',
        severity: 'low',
      },
    ]);
    assert.equal(sRes.ok, true);
    assert.equal(sRes.status, 'ok');
    assert.equal(sRes.added.length, 3);
    assert.equal('suggestions' in sRes, false);

    // Pure .md check: pushing suggestions MUST NOT alter disk .md or write anchors
    assert.equal(readFileSync(docPath, 'utf8'), initial);
    assert.equal(readFileSync(docPath, 'utf8').includes('<!-- b:'), false);

    const listed = await listSuggestions(docPath);
    assert.equal(listed.suggestions.length, 3);
    assert.ok(listed.suggestions.every((s) => s.resolved.status === 'resolved'));

    // Check flag and dispatch verification
    const flagId = listed.suggestions.find((s) => s.kind === 'flag').id;
    await decideSuggestion(docPath, { id: flagId, decision: 'check' });
    const flagTaskRes = await dispatchFlags(docPath, { sessionId: 'sess-1' });
    assert.equal(flagTaskRes.task.kind, 'flag_verify');

    // Accept all pending replace suggestions
    const acceptAllRes = await acceptAllSuggestions(docPath);
    assert.equal(acceptAllRes.applied, 2);
    const updatedDisk = readFileSync(docPath, 'utf8');
    assert.ok(updatedDisk.includes('typo the here.'));
    assert.ok(updatedDisk.includes('clear phrasing.'));
    assert.equal(updatedDisk.includes('<!-- b:'), false);

    // Notes batching -> unified tasks.json
    const n1 = await addNote(docPath, { text: '补充竞品对比', scope: 'doc' });
    const n2 = await addNote(docPath, { text: '删除多余形容词', anchor: { exact: 'Second sentence' } });
    await deleteNote(docPath, { id: n2.note.id });
    const notesBefore = await listNotes(docPath);
    assert.equal(notesBefore.notes.filter((n) => n.status === 'draft').length, 1);

    const sub = await submitNotes(docPath, { sessionId: 'sess-1' });
    assert.equal(sub.task.kind, 'notes');
    const reop = await reopenNote(docPath, { id: n1.note.id });
    assert.equal(reop.task_cancelled, true, 'Reopening the sole note of a pending task auto-cancels the empty task');
    assert.equal((await listNotes(docPath)).notes.find((n) => n.id === n1.note.id).status, 'draft');
    // Re-submit reopened draft so there is an active pending notes task to test claimTask/completeTask below
    const subAgain = await submitNotes(docPath, { sessionId: 'sess-1' });
    assert.equal(subAgain.task.kind, 'notes');

    // Task lifecycle via unified queue.json (active-only default vs --all / --status)
    const activeTasks = await listTasks(docPath);
    assert.equal(activeTasks.tasks.length, 2, 'Default listTasks must return ONLY active (pending/claimed) tasks');
    assert.ok(activeTasks.tasks.every((t) => t.status === 'pending' || t.status === 'claimed'));
    const allTasks = await listTasks(docPath, { includeAll: true });
    assert.equal(allTasks.tasks.length, 3, 'includeAll: true must include cancelled/completed history');
    assert.equal((await listTasks(docPath, { status: 'cancelled' })).tasks.length, 1);
    assert.equal((await listTasks(docPath, { status: 'pending' })).tasks.length, 2);
    await assert.rejects(() => listTasks(docPath, { status: 'bogus' }), { code: 'task_status' });
    const taken = await takeNextTask(docPath);
    assert.equal(taken.task.status, 'claimed');
    assert.equal(taken.task.kind, 'flag_verify');
    // Claimed task remains in default active view
    assert.equal((await listTasks(docPath)).tasks.length, 2);
    assert.equal((await listTasks(docPath, { status: 'claimed' })).tasks.length, 1);
    await completeTask(docPath, { task_id: taken.task.id });
    // Completed task is excluded from default active view, visible with includeAll or --status completed
    assert.equal((await listTasks(docPath)).tasks.length, 1);
    assert.equal((await listTasks(docPath, { status: 'completed' })).tasks.length, 1);
    assert.equal((await listTasks(docPath, { includeAll: true })).tasks.length, 3);

    const sdir = stateDirFor(docPath);
    const queueFile = queuePathFor(docPath);
    assert.equal(queueFile, join(sdir, 'queue.json'));
    assert.equal(existsSync(queueFile), true, 'Unified queue.json must exist');
    assert.equal(existsSync(join(sdir, 'notes.json')), false, 'Legacy notes.json must NEVER be written');
    assert.equal(existsSync(join(sdir, 'tasks.json')), false, 'Legacy tasks.json must NEVER be written');
    const queueDoc = JSON.parse(readFileSync(queueFile, 'utf8'));
    assert.equal(queueDoc.contract, 'planners-note-queue/2');
    assert.equal(queueDoc.doc, 'draft.md');
    assert.ok(Array.isArray(queueDoc.notes));
    assert.ok(Array.isArray(queueDoc.tasks));
    assert.ok(typeof queueDoc.updated_at === 'string' && queueDoc.updated_at.length > 0);
    assert.equal(existsSync(join(sdir, 'inbox')), false);
    assert.equal(existsSync(join(sdir, 'wake-queue')), false);
    assert.equal(existsSync(join(sdir, 'journal.json')), false);

    // Explicit claim/complete on remaining task
    const pendingTask = (await listTasks(docPath, { status: 'pending' })).tasks[0];
    const claimed = await claimTask(docPath, { task_id: pendingTask.id });
    assert.equal(claimed.task.status, 'claimed');
    const done = await completeTask(docPath, { task_id: pendingTask.id });
    assert.equal(done.task.status, 'completed');
    assert.equal((await listTasks(docPath)).tasks.length, 0, 'Active task list must be empty once all tasks are completed/cancelled');
    assert.equal((await listTasks(docPath, { includeAll: true })).tasks.length, 3);

    // Push with apply: false accept-all (frontend applies via CM6 transaction, backend only marks accepted)
    await pushSuggestions(docPath, [
      { id: 's-keep-md', kind: 'replace', source: 'editor', exact: 'the', replacement: 'a', reason: 'test' },
    ]);
    // Re-pushing same id updates without duplicating
    await pushSuggestions(docPath, [
      { id: 's-keep-md', kind: 'replace', source: 'editor', exact: 'the', replacement: 'an', reason: 'updated' },
    ]);
    const afterDedup = await listSuggestions(docPath);
    assert.equal(afterDedup.suggestions.filter((s) => s.id === 's-keep-md').length, 1);
    assert.equal(afterDedup.suggestions.find((s) => s.id === 's-keep-md').replacement, 'an');

    const beforeNoApply = readFileSync(docPath, 'utf8');
    const noApplyRes = await acceptAllSuggestions(docPath, { apply: false });
    assert.equal(noApplyRes.applied, 1);
    assert.equal(readFileSync(docPath, 'utf8'), beforeNoApply);
    assert.equal((await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-keep-md').status, 'accepted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queue roundtrip: external +55-line shift relocates replace/flag and rewrite marks stale with original context', async () => {
  const original = [
    '# Quarterly Review',
    '',
    '## Key Metrics',
    '',
    'Our net retention reached 112% in Q3 across enterprise accounts, beating baseline.',
    '',
    '## Risks',
    '',
    'Supply chain lead times grew by 14 days in October.',
    '',
  ].join('\n');

  const { dir, docPath } = makeTempDoc(original);
  try {
    const pushed = await pushSuggestions(docPath, [
      {
        id: 'rep-shift',
        kind: 'replace',
        source: 'editor',
        exact: 'beating baseline',
        replacement: 'exceeding target',
        reason: '表达更准确',
      },
      {
        id: 'flag-shift',
        kind: 'flag',
        source: 'editor',
        exact: '112% in Q3',
        reason: '核实净留存口径',
        detail: '对照财务总账',
      },
    ]);
    assert.equal(pushed.added.length, 2);
    assert.ok(pushed.added[0].anchor.blockHash);
    assert.ok(pushed.added[1].anchor.prefix.includes('net retention'));

    // External tool inserts 55 lines above AND modifies surrounding wording in the same block
    const filler = Array.from({ length: 55 }, (_, i) => `Prepended context line ${i + 1}.`).join('\n');
    const shifted = [
      '# Quarterly Review',
      '',
      filler,
      '',
      '## Key Metrics',
      '',
      'Our net retention reached 112% in Q3 across enterprise accounts, beating baseline expectations.',
      '',
      '## Risks',
      '',
      'Supply chain lead times grew by 14 days in October.',
      '',
    ].join('\n');
    writeFileSync(docPath, shifted, 'utf8');

    const listedShifted = await listSuggestions(docPath);
    const repItem = listedShifted.suggestions.find((s) => s.id === 'rep-shift');
    const flagItem = listedShifted.suggestions.find((s) => s.id === 'flag-shift');
    assert.equal(repItem.resolved.status, 'resolved');
    assert.equal(repItem.resolved.tier, 2);
    assert.equal(shifted.slice(repItem.resolved.from, repItem.resolved.to), 'beating baseline');
    assert.equal(flagItem.resolved.status, 'resolved');
    assert.equal(shifted.slice(flagItem.resolved.from, flagItem.resolved.to), '112% in Q3');

    // Accept shifted replace -> applies at new +55-line offset, zero anchors on disk
    const applied = await acceptAllSuggestions(docPath);
    assert.equal(applied.applied, 1);
    const afterAccept = readFileSync(docPath, 'utf8');
    assert.ok(afterAccept.includes('exceeding target expectations.'));
    assert.equal(afterAccept.includes('<!-- b:'), false);

    // Completely rewrite the section on disk -> remaining flag becomes stale with original context preserved
    writeFileSync(docPath, '# Quarterly Review\n\n## Key Metrics\n\nMetrics section completely rewritten.\n', 'utf8');
    const listedStale = await listSuggestions(docPath);
    const staleFlag = listedStale.suggestions.find((s) => s.id === 'flag-shift');
    assert.equal(staleFlag.status, 'stale');
    assert.equal(staleFlag.resolved.status, 'stale');
    assert.equal(staleFlag.resolved.from, null);
    assert.equal(staleFlag.anchor.exact, '112% in Q3');
    assert.ok(staleFlag.anchor.prefix.includes('net retention'));
    assert.equal(staleFlag.detail, '对照财务总账');
    assert.equal('verifyHint' in staleFlag, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('note lifecycle: completeTask marks only matching task submitted notes as handled; reopenNote resets submitted or handled note to draft with null task_id', async () => {
  const initial = [
    '# Lifecycle Doc',
    '',
    'First paragraph for task one.',
    '',
    'Second paragraph for task two.',
    '',
    'Third paragraph stays draft.',
    '',
  ].join('\n');

  const { dir, docPath } = makeTempDoc(initial);
  try {
    // Batch 1 -> task1
    const a1 = await addNote(docPath, { text: '优化第一段', anchor: { exact: 'First paragraph for task one.' } });
    const a2 = await addNote(docPath, { text: '通篇加个总结', scope: 'doc' });
    const sub1 = await submitNotes(docPath, { sessionId: 'sess-life' });
    assert.equal(sub1.task.kind, 'notes');
    assert.equal(sub1.notes.filter((n) => n.status === 'submitted' && n.task_id === sub1.task.id).length, 2);

    // Batch 2 -> task2 (different notes task)
    const b1 = await addNote(docPath, { text: '重写第二段', anchor: { exact: 'Second paragraph for task two.' } });
    const sub2 = await submitNotes(docPath, { sessionId: 'sess-life' });
    assert.equal(sub2.task.kind, 'notes');
    assert.notEqual(sub2.task.id, sub1.task.id);

    // Remaining draft note (not submitted yet) + unrelated flag_verify task
    const d1 = await addNote(docPath, { text: '第三段先记个草稿', anchor: { exact: 'Third paragraph stays draft.' } });
    const flagPush = await pushSuggestions(docPath, [{
      kind: 'flag',
      source: 'editor',
      exact: 'First paragraph for task one.',
      reason: '核实来源',
      detail: '核对原文',
    }]);
    await decideSuggestion(docPath, { id: flagPush.added[0].id, decision: 'check' });
    const flagTask = await dispatchFlags(docPath, { sessionId: 'sess-life' });

    // Completing a non-notes task MUST NOT affect any notes
    await completeTask(docPath, { task_id: flagTask.task.id, summary: 'flag done' });
    const afterNonNotes = (await listNotes(docPath)).notes;
    assert.equal(afterNonNotes.find((n) => n.id === a1.note.id).status, 'submitted');
    assert.equal(afterNonNotes.find((n) => n.id === b1.note.id).status, 'submitted');
    assert.equal(afterNonNotes.find((n) => n.id === d1.note.id).status, 'draft');

    // Completing task1 transitions ONLY task1's submitted notes to handled
    const done1 = await completeTask(docPath, { task_id: sub1.task.id, summary: 'batch 1 done' });
    assert.equal(done1.task.status, 'completed');
    const afterDone1 = (await listNotes(docPath)).notes;
    assert.equal(afterDone1.find((n) => n.id === a1.note.id).status, 'handled');
    assert.equal(afterDone1.find((n) => n.id === a2.note.id).status, 'handled');
    assert.equal(afterDone1.find((n) => n.id === b1.note.id).status, 'submitted');
    assert.equal(afterDone1.find((n) => n.id === d1.note.id).status, 'draft');

    // Reopening a handled note transitions it back to draft and clears task_id
    const reopenedHandled = await reopenNote(docPath, { id: a1.note.id });
    assert.equal(reopenedHandled.note.status, 'draft');
    assert.equal(reopenedHandled.note.task_id, null);

    // Reopening a submitted note also transitions it back to draft and clears task_id
    const reopenedSubmitted = await reopenNote(docPath, { id: b1.note.id });
    assert.equal(reopenedSubmitted.note.status, 'draft');
    assert.equal(reopenedSubmitted.note.task_id, null);

    // Reopening the sole submitted note of pending task2 auto-cancels task2, so completeTask MUST reject it and leave b1 draft
    assert.equal(reopenedSubmitted.task_cancelled, true);
    await assert.rejects(
      () => completeTask(docPath, { task_id: sub2.task.id, summary: 'batch 2 done' }),
      (err) => err?.code === 'task_cancelled',
    );
    const afterDone2 = (await listNotes(docPath)).notes;
    assert.equal(afterDone2.find((n) => n.id === b1.note.id).status, 'draft');
    assert.equal(afterDone2.find((n) => n.id === b1.note.id).task_id, null);
    assert.equal(afterDone2.find((n) => n.id === a2.note.id).status, 'handled');

    // Submitting again creates a new task containing reopened a1, b1 and draft d1
    const sub3 = await submitNotes(docPath, { sessionId: 'sess-life' });
    assert.equal(sub3.task.kind, 'notes');
    assert.notEqual(sub3.task.id, sub1.task.id);
    assert.notEqual(sub3.task.id, sub2.task.id);
    assert.equal(sub3.task.items.length, 3);
    const idsInTask3 = new Set(sub3.task.items.map((item) => item.note_id));
    assert.equal(idsInTask3.has(a1.note.id), true);
    assert.equal(idsInTask3.has(b1.note.id), true);
    assert.equal(idsInTask3.has(d1.note.id), true);
    assert.equal(idsInTask3.has(a2.note.id), false);

    const finalNotes = (await listNotes(docPath)).notes;
    assert.equal(finalNotes.find((n) => n.id === a1.note.id).task_id, sub3.task.id);
    assert.equal(finalNotes.find((n) => n.id === b1.note.id).task_id, sub3.task.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verified flag explicit dismissal: single canonical suggest --dismiss / { dismiss }, retired tasks dismissal rejected, and terminal persistence', async () => {
  const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'planners-note.mjs');
  const initial = [
    '# Fact Verification',
    '',
    'Claim A: Revenue grew 42% YoY in Q3.',
    '',
    'Claim B: Net retention stayed at 118%.',
    '',
    'Claim C: Active seats topped 50,000.',
    '',
    'Claim D: Gross margin reached 76%.',
    '',
  ].join('\n');
  const { dir, docPath } = makeTempDoc(initial);
  try {
    const seedRes = await pushSuggestions(docPath, [
      { id: 'f-a', kind: 'flag', source: 'editor', exact: 'Revenue grew 42% YoY', reason: 'check Q3 filing', detail: '10-Q' },
      { id: 'f-b', kind: 'flag', source: 'editor', exact: 'Net retention stayed at 118%', reason: 'check NRR', detail: 'cohort sheet' },
      { id: 'f-c', kind: 'flag', source: 'editor', exact: 'Active seats topped 50,000', reason: 'check seats', detail: 'telemetry' },
      { id: 'f-d', kind: 'flag', source: 'editor', exact: 'Gross margin reached 76%', reason: 'check margin', detail: 'P&L' },
      { id: 'r-only', kind: 'replace', source: 'editor', exact: 'in Q3.', replacement: 'in Q3 2026.', reason: 'specify year' },
    ]);
    assert.equal(seedRes.ok, true);

    // User checks all 4 flags and dispatches a verification task
    for (const fid of ['f-a', 'f-b', 'f-c', 'f-d']) {
      await decideSuggestion(docPath, { id: fid, decision: 'check' });
    }
    const dispatched = await dispatchFlags(docPath, { ids: ['f-c', 'f-d'], sessionId: 'sess-flag-clear' });

    // 1. Standalone CLI `planners-note suggest <doc.md> --dismiss f-a` (no stdin JSON needed!)
    const cliDismiss = spawnSync(process.execPath, [cliPath, 'suggest', docPath, '--dismiss', 'f-a'], {
      encoding: 'utf8',
    });
    assert.equal(cliDismiss.status, 0, cliDismiss.stderr || cliDismiss.stdout);
    const cliReceipt = JSON.parse(cliDismiss.stdout);
    assert.equal(cliReceipt.ok, true);
    assert.equal(cliReceipt.status, 'ok');
    assert.equal(cliReceipt.partial, false);
    assert.deepEqual(cliReceipt.dismissed, ['f-a']);
    assert.deepEqual(cliReceipt.rejected, []);
    assert.equal('suggestions' in cliReceipt, false);

    // 2. pushSuggestions payload `{ dismiss: ['f-b'] }` AND non-flag rejection (returns status: 'rejected' with suggest_kind)
    const nonFlagReject = await pushSuggestions(docPath, { dismiss: ['r-only'] });
    assert.equal(nonFlagReject.ok, false);
    assert.equal(nonFlagReject.status, 'rejected');
    assert.equal(nonFlagReject.rejected[0]?.code, 'suggest_kind');
    const apiDismiss = await pushSuggestions(docPath, {
      dismiss: ['f-b'],
      suggestions: [
        { id: 'r-followup', kind: 'replace', source: 'agent', exact: '76%', replacement: '74.5%', reason: 'P&L verified 74.5%' },
      ],
    });
    assert.equal(apiDismiss.ok, true);
    assert.deepEqual(apiDismiss.dismissed, ['f-b']);
    assert.equal(apiDismiss.added.length, 1);

    // 3. Retired `tasks --complete --dismiss` / `--dismiss-flags` rejected; dismiss f-c via canonical `suggest --dismiss` + clean complete
    const retiredCliDismiss = spawnSync(
      process.execPath,
      [cliPath, 'tasks', docPath, '--complete', dispatched.task.id, '--dismiss', 'f-c'],
      { encoding: 'utf8' },
    );
    assert.equal(retiredCliDismiss.status, 2);
    await assert.rejects(
      () => completeTask(docPath, { task_id: dispatched.task.id, dismiss_flags: true }),
      { code: 'task_request' },
    );
    await assert.rejects(
      () => completeTask(docPath, { task_id: dispatched.task.id, dismiss: ['f-c'] }),
      { code: 'task_request' },
    );
    const cliDismissC = spawnSync(process.execPath, [cliPath, 'suggest', docPath, '--dismiss', 'f-c'], {
      encoding: 'utf8',
    });
    assert.equal(cliDismissC.status, 0, cliDismissC.stderr || cliDismissC.stdout);
    const cliTaskDone = spawnSync(
      process.execPath,
      [cliPath, 'tasks', docPath, '--complete', dispatched.task.id, '--summary', 'f-c verified accurate, f-d replaced'],
      { encoding: 'utf8' },
    );
    assert.equal(cliTaskDone.status, 0, cliTaskDone.stderr || cliTaskDone.stdout);

    // 4. Browser interactive `decideSuggestion(..., { decision: 'dismiss' })` preserved for f-d
    const decidedDismiss = await decideSuggestion(docPath, { id: 'f-d', decision: 'dismiss' });
    assert.equal(decidedDismiss.suggestion.status, 'dismissed');

    // Verify all 4 flags are now in terminal `dismissed` state, and remain `dismissed` even after anchor text changes on disk
    writeFileSync(docPath, initial.replace('Revenue grew 42% YoY', 'Revenue surged 42% year-over-year'), 'utf8');
    const afterList = (await listSuggestions(docPath)).suggestions;
    for (const fid of ['f-a', 'f-b', 'f-c', 'f-d']) {
      const rec = afterList.find((s) => s.id === fid);
      assert.equal(rec?.status, 'dismissed', `Expected ${fid} to remain terminal dismissed, got ${rec?.status}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ticket #04 Slice 1: open source tags (external reserved), neutral detail metadata, and protocol-agnostic flag_verify summaries', async () => {
  const initial = [
    '# Protocol-Agnostic Flag',
    '',
    'Alpha claim says 88% market share.',
    '',
    'Beta phrase needs polish.',
    '',
    'Gamma phrase has custom tag.',
    '',
    'Delta phrase uses max length tag.',
    '',
  ].join('\n');
  const { dir, docPath } = makeTempDoc(initial);
  try {
    const maxTag = 's'.repeat(64);
    const pushed = await pushSuggestions(docPath, [
      {
        id: 'flag-neutral',
        kind: 'flag',
        source: '  legal-review/v2  ',
        exact: '88% market share',
        reason: '缺少来源支撑',
        detail: '核查方向：2026 Q3 财报附注',
        severity: 'high',
      },
      {
        id: 'rep-default-src',
        exact: 'Beta phrase',
        replacement: 'Better phrase',
        reason: 'clarity',
        detail: 'style guide rule 4',
      },
      {
        id: 'flag-no-detail',
        kind: 'flag',
        source: '事实核查',
        exact: 'Gamma phrase',
        reason: '待二次确认',
      },
      {
        id: 'rep-max-tag',
        kind: 'replace',
        source: maxTag,
        exact: 'Delta phrase',
        replacement: 'Updated delta',
      },
    ]);
    assert.equal(pushed.ok, true);
    assert.equal(pushed.status, 'ok');
    assert.equal(pushed.partial, false);
    assert.deepEqual(pushed.rejected, []);
    assert.equal(pushed.added.length, 4);

    const fNeutral = pushed.added.find((s) => s.id === 'flag-neutral');
    assert.equal(fNeutral.source, 'legal-review/v2', 'Open source tags must be trimmed');
    assert.equal(fNeutral.detail, '核查方向：2026 Q3 财报附注');
    assert.equal('verifyHint' in fNeutral, false, 'Retired verifyHint must not exist on suggestion records');

    const rDefault = pushed.added.find((s) => s.id === 'rep-default-src');
    assert.equal(rDefault.kind, 'replace', 'Omitted kind with string replacement must infer replace');
    assert.equal(rDefault.source, 'agent', 'Omitted source must default to agent');
    assert.equal(rDefault.detail, 'style guide rule 4');
    assert.equal('verifyHint' in rDefault, false);

    const fNoDetail = pushed.added.find((s) => s.id === 'flag-no-detail');
    assert.equal(fNoDetail.source, '事实核查');
    assert.equal(fNoDetail.detail, '');

    const rMax = pushed.added.find((s) => s.id === 'rep-max-tag');
    assert.equal(rMax.source, maxTag);

    // Dispatch checked flags -> task items carry `detail` (no `verifyHint`), summary has ZERO hardcoded "核查方向："
    await decideSuggestion(docPath, { id: 'flag-neutral', decision: 'check' });
    await decideSuggestion(docPath, { id: 'flag-no-detail', decision: 'check' });
    const dispatched = await dispatchFlags(docPath, { sessionId: 'sess-neutral' });
    assert.equal(dispatched.task.kind, 'flag_verify');
    assert.equal(dispatched.task.items.length, 2);
    assert.equal(dispatched.task.items[0].detail, '核查方向：2026 Q3 财报附注');
    assert.equal('verifyHint' in dispatched.task.items[0], false);
    assert.equal(dispatched.task.items[1].detail, '');
    assert.equal('verifyHint' in dispatched.task.items[1], false);
    // Caller-supplied label is preserved verbatim once (never double-prefixed), and item without detail has no hardcoded label
    assert.equal(
      dispatched.task.text,
      '1. 「88% market share」：缺少来源支撑（核查方向：2026 Q3 财报附注）\n2. 「Gamma phrase」：待二次确认',
    );

    // Invalid sources (empty, whitespace, >64 chars, control chars, reserved "external") and retired `verifyHint` reject cleanly
    const badRes = await pushSuggestions(docPath, [
      { id: 'bad-empty', exact: 'Beta phrase', replacement: 'X', source: '' },
      { id: 'bad-ws', exact: 'Beta phrase', replacement: 'X', source: '   ' },
      { id: 'bad-long', exact: 'Beta phrase', replacement: 'X', source: 'x'.repeat(65) },
      { id: 'bad-ctrl', exact: 'Beta phrase', replacement: 'X', source: 'bad\ntag' },
      { id: 'bad-ext', exact: 'Beta phrase', replacement: 'X', source: 'external' },
      { id: 'bad-vhint', kind: 'flag', exact: 'Beta phrase', reason: 'r', verifyHint: 'legacy' },
    ]);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.status, 'rejected');
    assert.equal(badRes.partial, false);
    assert.deepEqual(badRes.added, []);
    assert.deepEqual(badRes.dismissed, []);
    assert.equal(badRes.rejected.length, 6);
    assert.deepEqual(
      badRes.rejected.map((r) => [r.id, r.code]),
      [
        ['bad-empty', 'suggest_source'],
        ['bad-ws', 'suggest_source'],
        ['bad-long', 'suggest_source'],
        ['bad-ctrl', 'suggest_source'],
        ['bad-ext', 'suggest_source'],
        ['bad-vhint', 'suggest_shape'],
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ticket #04 Slice 2: canonical suggest shape, strict write-time resolution (zero stale on push), disambiguation, and post-edit Tier-3/stale preservation', async () => {
  const docLines = [
    '# Report',
    '',
    '## Section A',
    '',
    'Use `teh` in code, and fix teh in prose.',
    '',
    'Our conversion rate reached 18.4% in Q3 across tier-one cities, outperforming baseline.',
    '',
    'Alpha repeat word here.',
    '',
    '## Section B',
    '',
    'Beta repeat word there.',
    '',
    '## Many Repeats',
    '',
    ...Array.from({ length: 12 }, (_, i) => `Row ${i + 1}: dup_tok value`),
    '',
  ];
  const initial = `${docLines.join('\n')}\n`;
  const { dir, docPath } = makeTempDoc(initial);
  const sugsFile = join(stateDirFor(docPath), 'suggestions.json');

  try {
    // 1. Retired top-level wrappers MUST fail fast with suggest_shape (zero disk write)
    await assert.rejects(
      () => pushSuggestions(docPath, { kind: 'replace', exact: 'Alpha repeat', replacement: 'X' }),
      { code: 'suggest_shape' },
    );
    await assert.rejects(
      () => pushSuggestions(docPath, { suggestion: { kind: 'replace', exact: 'Alpha repeat', replacement: 'X' } }),
      { code: 'suggest_shape' },
    );
    await assert.rejects(() => pushSuggestions(docPath, {}), { code: 'suggest_shape' });
    await assert.rejects(() => pushSuggestions(docPath, { suggestions: 'nope' }), { code: 'suggest_shape' });
    await assert.rejects(() => pushSuggestions(docPath, { dismiss: 'nope' }), { code: 'suggest_shape' });
    assert.equal(existsSync(sugsFile), false, 'Rejected top-level payloads must not touch suggestions.json');

    // 2. Total-rejection batch: NO Tier-3 fuzzy guessing, 0-match, ambiguous (>10 bounded candidates),
    //    out-of-range nth, retired per-item wrappers, non-null replacement on flag, missing kind+replacement, invalid offsets
    const totalReject = await pushSuggestions(docPath, [
      // Near-miss that Tier-3 fuzzy WOULD resolve at read-time MUST reject at write time
      { id: 'r-no-fuzzy', exact: 'conversion rate hit 18.4% in Q3 across tier-1 cities', replacement: 'X' },
      // 12 matches -> bounded to 10 candidates with 1-based line numbers
      { id: 'r-ambig-12', exact: 'dup_tok', replacement: 'TOK' },
      // Out-of-range nth on multi-match and on 1-match
      { id: 'r-nth-oob', exact: 'repeat word', nth: 2, replacement: 'word2' },
      { id: 'r-nth-neg', exact: 'repeat word', nth: -1, replacement: 'word2' },
      { id: 'r-nth-single-oob', exact: 'Alpha repeat', nth: 1, replacement: 'X' },
      // Per-item retired wrapper & nested anchor wrapper
      { suggestion: { kind: 'replace', exact: 'Alpha repeat', replacement: 'X' } },
      { id: 'r-nested-anchor', kind: 'replace', anchor: { exact: 'Alpha repeat' }, replacement: 'X' },
      // Flag with non-null replacement, and item missing both kind and replacement
      { id: 'r-flag-repl', kind: 'flag', exact: 'Alpha repeat', replacement: 'forbidden' },
      { id: 'r-no-kind', exact: 'Alpha repeat', reason: 'missing both kind and replacement' },
      // Empty exact without prefix/suffix
      { id: 'r-empty-exact', exact: '', replacement: 'inserted' },
      // Programmatic offsets mismatching exact or out of bounds
      { id: 'r-bad-off-mismatch', exact: 'Alpha', from: 0, to: 5, replacement: 'X' },
      { id: 'r-bad-off-oob', exact: 'X', from: 0, to: initial.length + 10, replacement: 'Y' },
    ]);
    assert.equal(totalReject.ok, false);
    assert.equal(totalReject.status, 'rejected');
    assert.equal(totalReject.partial, false);
    assert.deepEqual(totalReject.added, []);
    assert.deepEqual(totalReject.dismissed, []);
    assert.equal('suggestions' in totalReject, false, 'Receipt must omit historical suggestions[]');
    assert.equal(totalReject.rejected.length, 12);
    assert.equal(existsSync(sugsFile), false, 'Total rejection MUST perform ZERO disk write (no suggestions.json)');

    const byId = new Map(totalReject.rejected.map((r) => [r.id ?? `idx-${r.index}`, r]));
    assert.equal(byId.get('r-no-fuzzy').code, 'anchor_not_found');
    const ambig = byId.get('r-ambig-12');
    assert.equal(ambig.code, 'anchor_ambiguous');
    assert.equal(ambig.match_count, 12);
    assert.equal(ambig.candidates.length, 10, 'Ambiguous candidates must be bounded to at most 10');
    // Line 17 is `Row 1: dup_tok value` (1-based: 16 header/body lines precede index 16 -> line 17)
    assert.equal(ambig.candidates[0].nth, 0);
    assert.equal(ambig.candidates[0].line, 17);
    assert.ok(ambig.candidates[0].context.includes('Row 1: dup_tok value'));
    assert.equal(ambig.candidates[9].nth, 9);
    assert.equal(ambig.candidates[9].line, 26);

    assert.equal(byId.get('r-nth-oob').code, 'anchor_nth_out_of_range');
    assert.equal(byId.get('r-nth-oob').match_count, 2);
    assert.equal(byId.get('r-nth-neg').code, 'anchor_nth_out_of_range');
    assert.equal(byId.get('r-nth-single-oob').code, 'anchor_nth_out_of_range');
    assert.equal(byId.get('idx-5').code, 'suggest_shape');
    assert.equal(byId.get('r-nested-anchor').code, 'suggestion_anchor');
    assert.equal(byId.get('r-flag-repl').code, 'suggest_replacement');
    assert.equal(byId.get('r-no-kind').code, 'suggest_kind');
    assert.equal(byId.get('r-empty-exact').code, 'suggestion_anchor');
    assert.equal(byId.get('r-bad-off-mismatch').code, 'anchor_not_found');
    assert.equal(byId.get('r-bad-off-oob').code, 'suggestion_anchor');

    // 3. Unique disambiguation via nth, prefix, suffix, headingPath, pure insertion, and programmatic { from, to }
    const proseTehFrom = initial.lastIndexOf('teh');
    const proseTehTo = proseTehFrom + 3;
    const okPush = await pushSuggestions(docPath, [
      // Programmatic { from, to } skips inline code `teh` cleanly
      { id: 's-offsets', from: proseTehFrom, to: proseTehTo, exact: 'teh', replacement: 'the', reason: 'pre-masked typo' },
      // Disambiguate via nth
      { id: 's-nth', exact: 'dup_tok', nth: 11, replacement: 'LAST_TOK' },
      // Disambiguate via prefix
      { id: 's-prefix', exact: 'repeat word', prefix: 'Alpha ', replacement: 'unique word' },
      // Disambiguate via suffix
      { id: 's-suffix', exact: 'repeat word', suffix: ' there.', replacement: 'second word' },
      // Disambiguate via headingPath (leaf suffix)
      { id: 's-heading', kind: 'flag', exact: 'repeat word', headingPath: ['Section B'], reason: 'check B' },
      // Pure insertion via empty exact + prefix/suffix
      { id: 's-insert', exact: '', prefix: 'outperforming baseline', suffix: '.', replacement: ' by 4 points' },
      // Full deletion via empty string replacement
      { id: 's-delete', exact: 'in prose', replacement: '' },
      // Anchor target for post-edit Tier-3 & stale check below
      { id: 's-drift', kind: 'flag', exact: '18.4% in Q3 across tier-one cities', reason: 'verify figure', detail: 'Q3 deck p.4' },
    ]);
    assert.equal(okPush.ok, true);
    assert.equal(okPush.status, 'ok');
    assert.equal(okPush.partial, false);
    assert.deepEqual(okPush.dismissed, []);
    assert.deepEqual(okPush.rejected, []);
    assert.equal('suggestions' in okPush, false);
    assert.equal(okPush.added.length, 8);

    for (const item of okPush.added) {
      assert.equal(item.status, 'pending', `Committed item ${item.id} must NEVER be stale on push`);
      assert.equal(item.resolved?.status, 'resolved', `Item ${item.id} must embed inline resolved`);
      assert.equal(item.resolved?.tier, 1);
      assert.equal(item.resolved?.confidence, 1);
      assert.ok(Number.isInteger(item.resolved.from) && Number.isInteger(item.resolved.to));
      assert.ok(item.anchor.blockHash, `Item ${item.id} must auto-capture full sidecar blockHash`);
    }
    const offItem = okPush.added.find((s) => s.id === 's-offsets');
    assert.equal(offItem.resolved.from, proseTehFrom);
    assert.equal(offItem.resolved.to, proseTehTo);
    assert.deepEqual(offItem.anchor.headingPath, ['Report', 'Section A']);
    assert.ok(offItem.anchor.prefix.includes('and fix '));

    const nthItem = okPush.added.find((s) => s.id === 's-nth');
    assert.equal(initial.slice(nthItem.resolved.from, nthItem.resolved.to), 'dup_tok');
    assert.ok(nthItem.anchor.prefix.includes('Row 12: '));

    const insItem = okPush.added.find((s) => s.id === 's-insert');
    assert.equal(insItem.resolved.from, insItem.resolved.to);
    assert.equal(initial.slice(insItem.resolved.from, insItem.resolved.from + 1), '.');

    // 4. Subsequent human edit still triggers read-time Tier-3 fuzzy resolution & eventual stale degradation
    const slightEdit = initial.replace(
      'Our conversion rate reached 18.4% in Q3 across tier-one cities, outperforming baseline.',
      'Overall conversion hit 18.4% in Q3 across tier-1 cities, beating forecasts.',
    );
    writeFileSync(docPath, slightEdit, 'utf8');
    const afterTier3 = (await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-drift');
    assert.equal(afterTier3.status, 'pending');
    assert.equal(afterTier3.resolved.status, 'resolved');
    assert.equal(afterTier3.resolved.tier, 3);
    assert.ok(slightEdit.slice(afterTier3.resolved.from, afterTier3.resolved.to).includes('18.4%'));

    writeFileSync(docPath, '# Report\n\n## Section A\n\nCompletely rewritten section.\n', 'utf8');
    const afterStale = (await listSuggestions(docPath)).suggestions.find((s) => s.id === 's-drift');
    assert.equal(afterStale.status, 'stale');
    assert.equal(afterStale.resolved.status, 'stale');
    assert.equal(afterStale.resolved.from, null);
    assert.equal(afterStale.anchor.exact, '18.4% in Q3 across tier-one cities');
    assert.equal(afterStale.detail, 'Q3 deck p.4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Ticket #04 Slice 3: partial-success batching commits valid suggestions & dismiss atomically without persisting rejected items, and total reject preserves disk mtime', async () => {
  const initial = [
    '# Partial Batch',
    '',
    'First unique sentence.',
    '',
    'Second unique sentence.',
    '',
    'Duplicate word one.',
    '',
    'Duplicate word two.',
    '',
  ].join('\n');
  const { dir, docPath } = makeTempDoc(initial);
  const sugsFile = join(stateDirFor(docPath), 'suggestions.json');
  try {
    // Seed 1 flag + 1 replace
    const seed = await pushSuggestions(docPath, [
      { id: 'f-live', kind: 'flag', exact: 'First unique sentence.', reason: 'check' },
      { id: 'r-live', exact: 'Second unique sentence.', replacement: 'Second updated.' },
    ]);
    assert.equal(seed.ok, true);
    assert.equal(seed.status, 'ok');

    // Partial-success mixed batch:
    // - valid new suggestion (ok)
    // - explicit-id upsert on r-live (ok)
    // - retired inline dismiss directive (rejected — MUST NOT dismiss f-live!)
    // - ambiguous suggestion (rejected)
    // - missing anchor suggestion (rejected)
    // - valid dismiss f-live (ok) + invalid dismiss r-live (rejected: suggest_kind) + missing dismiss (rejected: suggest_missing)
    const partialRes = await pushSuggestions(docPath, {
      suggestions: [
        { id: 'r-new', exact: 'Duplicate word one.', replacement: 'Unique word one.' },
        { id: 'r-live', exact: 'Second unique sentence.', replacement: 'Second v2.' },
        { id: 'f-live', status: 'dismissed' },
        { id: 'f-live', dismiss: true },
        { id: 'r-ambig', exact: 'Duplicate word', replacement: 'X' },
        { id: 'r-miss', exact: 'Nonexistent phrase', replacement: 'Y' },
      ],
      dismiss: ['f-live', 'r-live', 'f-ghost'],
    });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.status, 'partial');
    assert.equal(partialRes.partial, true);
    assert.equal('suggestions' in partialRes, false);
    assert.deepEqual(partialRes.added.map((a) => a.id), ['r-new', 'r-live']);
    assert.equal(partialRes.added.find((a) => a.id === 'r-live').replacement, 'Second v2.');
    assert.deepEqual(partialRes.dismissed, ['f-live']);
    assert.equal(partialRes.rejected.length, 6);

    // Verify on-disk suggestions.json contains ONLY committed valid items (ZERO rejected items, ZERO stale)
    const onDisk = JSON.parse(readFileSync(sugsFile, 'utf8'));
    assert.deepEqual(onDisk.suggestions.map((s) => s.id).sort(), ['f-live', 'r-live', 'r-new']);
    assert.equal(onDisk.suggestions.find((s) => s.id === 'f-live').status, 'dismissed');
    assert.equal(onDisk.suggestions.find((s) => s.id === 'r-live').replacement, 'Second v2.');
    assert.equal(onDisk.suggestions.some((s) => s.status === 'stale'), false);

    // Subsequent total rejection MUST NOT touch suggestions.json (mtime & content untouched!)
    const beforeRaw = readFileSync(sugsFile, 'utf8');
    const { statSync } = await import('node:fs');
    const beforeMtime = statSync(sugsFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    const rejOnly = await pushSuggestions(docPath, {
      suggestions: [{ id: 'r-never', exact: 'Does not exist', replacement: 'Z' }],
      dismiss: ['r-live'],
    });
    assert.equal(rejOnly.ok, false);
    assert.equal(rejOnly.status, 'rejected');
    assert.equal(rejOnly.partial, false);
    assert.deepEqual(rejOnly.added, []);
    assert.deepEqual(rejOnly.dismissed, []);
    assert.equal(rejOnly.rejected.length, 2);
    assert.equal(readFileSync(sugsFile, 'utf8'), beforeRaw);
    assert.equal(statSync(sugsFile).mtimeMs, beforeMtime);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review Fix #9: claimTask rejects cancelled & completed (and foreign claimed), while completeTask rejects cancelled tasks', async () => {
  const { dir, docPath } = makeTempDoc('# Guardrails\n\nBody paragraph.\n');
  try {
    // 1. Completed task cannot be re-claimed
    await addNote(docPath, { text: 'First note', scope: 'doc' });
    const subDone = await submitNotes(docPath, { sessionId: 'sess-a' });
    const claimedDone = await claimTask(docPath, { task_id: subDone.task.id, session_id: 'sess-a' });
    assert.equal(claimedDone.task.status, 'claimed');

    // Idempotent same-session re-claim succeeds without error
    const reClaimSame = await claimTask(docPath, { task_id: subDone.task.id, session_id: 'sess-a' });
    assert.equal(reClaimSame.ok, true);
    assert.equal(reClaimSame.task.status, 'claimed');

    // Foreign session claiming an already-claimed task must fail with task_state
    await assert.rejects(
      () => claimTask(docPath, { task_id: subDone.task.id, session_id: 'sess-b' }),
      (err) => err?.code === 'task_state',
    );

    await completeTask(docPath, { task_id: subDone.task.id, summary: 'finished' });
    await assert.rejects(
      () => claimTask(docPath, { task_id: subDone.task.id, session_id: 'sess-a' }),
      (err) => err?.code === 'task_state',
    );
    const afterClaimCompleted = (await listTasks(docPath, { includeAll: true })).tasks
      .find((t) => t.id === subDone.task.id);
    assert.equal(afterClaimCompleted?.status, 'completed', 'completed task must remain completed');

    // 2. Cancelled task cannot be claimed OR completed (and its reverted draft note stays draft)
    const note2 = await addNote(docPath, { text: 'Second note', scope: 'doc' });
    const subCancel = await submitNotes(docPath, { sessionId: 'sess-a' });
    await cancelTask(docPath, { task_id: subCancel.task.id });

    await assert.rejects(
      () => claimTask(docPath, { task_id: subCancel.task.id }),
      (err) => err?.code === 'task_cancelled',
    );
    await assert.rejects(
      () => completeTask(docPath, { task_id: subCancel.task.id, summary: 'should not complete' }),
      (err) => err?.code === 'task_cancelled',
    );
    const afterCancel = (await listTasks(docPath, { includeAll: true })).tasks
      .find((t) => t.id === subCancel.task.id);
    assert.equal(afterCancel?.status, 'cancelled', 'cancelled task must stay cancelled');
    const noteAfterCancel = (await listNotes(docPath)).notes.find((n) => n.id === note2.note.id);
    assert.equal(noteAfterCancel?.status, 'draft', 'reverted draft note must stay draft');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
