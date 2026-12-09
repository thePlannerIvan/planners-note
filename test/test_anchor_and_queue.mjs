import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { stateDirFor } from '../scripts/lib/doc-io.mjs';
import { captureAnchor, resolveAnchor } from '../scripts/lib/sidecar-anchor.mjs';
import {
  acceptAllSuggestions,
  addNote,
  claimTask,
  completeTask,
  decideSuggestion,
  deleteNote,
  dispatchFlags,
  listNotes,
  listSuggestions,
  listTasks,
  pushSuggestions,
  reopenNote,
  submitNotes,
  takeNextTask,
} from '../scripts/lib/review-queue.mjs';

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

test('unified review queue: suggest never mutates .md; accept/accept-all apply cleanly; notes/flag share tasks.json', async () => {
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
        anchor: { exact: 'teh' },
        replacement: 'the',
        reason: '拼写错误',
        severity: 'high',
      },
      {
        kind: 'flag',
        source: 'editor',
        anchor: { exact: '99% growth' },
        reason: '缺少来源支撑',
        severity: 'medium',
        verifyHint: '核查 Q3 官方财报增速口径',
      },
      {
        kind: 'replace',
        source: 'agent',
        anchor: { exact: 'weak phrasing' },
        replacement: 'clear phrasing',
        reason: '表达更有力',
        severity: 'low',
      },
    ]);
    assert.equal(sRes.added.length, 3);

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

    // Task lifecycle via unified tasks.json (no inbox/ or wake-queue/)
    const allTasks = await listTasks(docPath);
    assert.equal(allTasks.tasks.length, 3);
    assert.equal(allTasks.tasks.filter((t) => t.status === 'pending').length, 2);
    const taken = await takeNextTask(docPath);
    assert.equal(taken.task.status, 'claimed');
    assert.equal(taken.task.kind, 'flag_verify');
    await completeTask(docPath, { task_id: taken.task.id });

    const sdir = stateDirFor(docPath);
    assert.equal(existsSync(join(sdir, 'tasks.json')), true);
    assert.equal(existsSync(join(sdir, 'inbox')), false);
    assert.equal(existsSync(join(sdir, 'wake-queue')), false);
    assert.equal(existsSync(join(sdir, 'journal.json')), false);

    // Explicit claim/complete on remaining task
    const pendingTask = (await listTasks(docPath, { status: 'pending' })).tasks[0];
    const claimed = await claimTask(docPath, { task_id: pendingTask.id });
    assert.equal(claimed.task.status, 'claimed');
    const done = await completeTask(docPath, { task_id: pendingTask.id });
    assert.equal(done.task.status, 'completed');

    // Push with apply: false accept-all (frontend applies via CM6 transaction, backend only marks accepted)
    await pushSuggestions(docPath, [
      { id: 's-keep-md', kind: 'replace', source: 'editor', anchor: { exact: 'the' }, replacement: 'a', reason: 'test' },
    ]);
    // Re-pushing same id updates without duplicating
    await pushSuggestions(docPath, [
      { id: 's-keep-md', kind: 'replace', source: 'editor', anchor: { exact: 'the' }, replacement: 'an', reason: 'updated' },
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
        anchor: { exact: 'beating baseline' },
        replacement: 'exceeding target',
        reason: '表达更准确',
      },
      {
        id: 'flag-shift',
        kind: 'flag',
        source: 'editor',
        anchor: { exact: '112% in Q3' },
        reason: '核实净留存口径',
        verifyHint: '对照财务总账',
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
    assert.equal(staleFlag.verifyHint, '对照财务总账');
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
      anchor: { exact: 'First paragraph for task one.' },
      reason: '核实来源',
      verifyHint: '核对原文',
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

    // Completing task2 after b1 was reopened MUST NOT turn b1 into handled
    await completeTask(docPath, { task_id: sub2.task.id, summary: 'batch 2 done' });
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
