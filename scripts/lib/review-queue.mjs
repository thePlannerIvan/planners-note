/**
 * Unified sidecar review queue under `.planners-note/<bucket>/`:
 *   - `suggestions.json` (`replace` / `flag`)
 *   - `notes.json` (draft / submitted / handled annotations)
 *   - `tasks.json` (single unified store for `notes`, `cmdk`, `flag_verify`)
 *   - `baseline.json` (sync baseline snapshots for 3-way merge)
 *
 * Model NEVER overwrites `.md` directly; only human accept / accept-all / sync / restore writes `.md`.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { atomicWrite, canonicalDocPath, readJsonSafe, sha256, stateDirFor, withDocLock, writeJsonAtomic } from './doc-io.mjs';
import { mergeDocuments } from './doc-merge.mjs';
import { archiveVersion, readVersion } from './history.mjs';
import { parseDocument, wordCountOf } from './markdown.mjs';
import { captureAnchor, resolveAnchor } from './sidecar-anchor.mjs';

export const SUGGESTIONS_CONTRACT = 'planners-note-suggestions/1';
export const NOTES_CONTRACT = 'planners-note-notes/1';
export const TASKS_CONTRACT = 'planners-note-tasks/1';
export const BASELINE_CONTRACT = 'planners-note-baseline/1';

const VALID_KINDS = new Set(['replace', 'flag']);
const VALID_SOURCES = new Set(['agent', 'cmdk', 'editor', 'protocol', 'external']);
const VALID_SEVERITIES = new Set(['high', 'medium', 'low', null]);
const MAX_BASELINE_RING = 16;

const fail = (code, message, details = null) => {
  const err = Error(message);
  err.code = code;
  if (details) err.details = details;
  throw err;
};

export const suggestionsPathFor = (docPath) => join(stateDirFor(docPath), 'suggestions.json');
export const notesPathFor = (docPath) => join(stateDirFor(docPath), 'notes.json');
export const tasksPathFor = (docPath) => join(stateDirFor(docPath), 'tasks.json');
export const baselinePathFor = (docPath) => join(stateDirFor(docPath), 'baseline.json');

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

function readDiskDoc(docPath) {
  const file = canonicalDocPath(docPath);
  if (!existsSync(file) || !statSync(file).isFile()) {
    fail('doc_missing', `Document not found: ${file}`);
  }
  const raw = readFileSync(file, 'utf8');
  return { file, raw, sha256: sha256(raw) };
}

function readStore(path, contract, docPath, key) {
  const data = readJsonSafe(path, null);
  if (data && data.contract === contract && Array.isArray(data[key])) {
    return data;
  }
  return {
    contract,
    doc: basename(resolve(docPath)),
    [key]: [],
    updated_at: null,
  };
}

function writeStore(path, store) {
  store.updated_at = new Date().toISOString();
  writeJsonAtomic(path, store);
}

// ───────────── Baseline management (3-way merge) ─────────────

function readBaselineData(docPath) {
  const data = readJsonSafe(baselinePathFor(docPath), null);
  if (data && data.contract === BASELINE_CONTRACT && Array.isArray(data.snapshots)) {
    return data;
  }
  return { contract: BASELINE_CONTRACT, current_sha256: null, snapshots: [] };
}

function recordBaselineUnlocked(docPath, raw) {
  const digest = sha256(raw);
  const data = readBaselineData(docPath);
  const filtered = data.snapshots.filter((s) => s.sha256 !== digest);
  filtered.push({ sha256: digest, raw, saved_at: new Date().toISOString() });
  const next = {
    contract: BASELINE_CONTRACT,
    current_sha256: digest,
    snapshots: filtered.slice(-MAX_BASELINE_RING),
  };
  writeJsonAtomic(baselinePathFor(docPath), next);
  return next;
}

function findBaselineRaw(docPath, baseSha256, fallbackRaw) {
  const data = readBaselineData(docPath);
  if (baseSha256) {
    const hit = data.snapshots.find((s) => s.sha256 === baseSha256);
    if (hit) return hit.raw;
  }
  if (data.current_sha256) {
    const current = data.snapshots.find((s) => s.sha256 === data.current_sha256);
    if (current) return current.raw;
  }
  return fallbackRaw;
}

function normalizeAnchorInput(rawDoc, parsedDoc, inputAnchor, from = null, to = null) {
  if (Number.isInteger(from) && Number.isInteger(to)) {
    return captureAnchor(rawDoc, from, to, parsedDoc);
  }
  if (!inputAnchor || typeof inputAnchor !== 'object') {
    fail('suggestion_anchor', 'Suggestion or note requires an anchor object');
  }
  const exact = typeof inputAnchor.exact === 'string' ? inputAnchor.exact : '';
  const hasFullContext = Boolean(inputAnchor.blockHash) && typeof inputAnchor.prefix === 'string' && typeof inputAnchor.suffix === 'string';
  if (hasFullContext) {
    return {
      headingPath: Array.isArray(inputAnchor.headingPath) ? inputAnchor.headingPath : [],
      exact,
      prefix: inputAnchor.prefix,
      suffix: inputAnchor.suffix,
      blockHash: inputAnchor.blockHash,
    };
  }
  const resolved = resolveAnchor(rawDoc, {
    headingPath: Array.isArray(inputAnchor.headingPath) ? inputAnchor.headingPath : [],
    exact,
    prefix: typeof inputAnchor.prefix === 'string' ? inputAnchor.prefix : '',
    suffix: typeof inputAnchor.suffix === 'string' ? inputAnchor.suffix : '',
    blockHash: typeof inputAnchor.blockHash === 'string' ? inputAnchor.blockHash : '',
  }, parsedDoc);
  if (resolved.status === 'resolved') {
    return captureAnchor(rawDoc, resolved.from, resolved.to, parsedDoc);
  }
  return {
    headingPath: Array.isArray(inputAnchor.headingPath) ? inputAnchor.headingPath : [],
    exact,
    prefix: typeof inputAnchor.prefix === 'string' ? inputAnchor.prefix : '',
    suffix: typeof inputAnchor.suffix === 'string' ? inputAnchor.suffix : '',
    blockHash: typeof inputAnchor.blockHash === 'string' ? inputAnchor.blockHash : '',
  };
}

function buildSuggestionRecord(rawDoc, parsedDoc, rawItem) {
  const item = rawItem?.suggestion && typeof rawItem.suggestion === 'object' ? rawItem.suggestion : rawItem;
  if (!item || typeof item !== 'object') fail('suggest_shape', 'Suggestion must be an object');
  const kind = item.kind;
  if (!VALID_KINDS.has(kind)) fail('suggest_kind', `Invalid suggestion kind: ${JSON.stringify(kind)}`);
  const source = item.source ?? 'agent';
  if (!VALID_SOURCES.has(source)) fail('suggest_source', `Invalid suggestion source: ${JSON.stringify(source)}`);
  const severity = item.severity === undefined ? null : item.severity;
  if (!VALID_SEVERITIES.has(severity)) fail('suggest_severity', `Invalid severity: ${JSON.stringify(severity)}`);
  if (kind === 'replace' && typeof item.replacement !== 'string') {
    fail('suggest_replacement', 'replace suggestion requires string replacement');
  }
  const anchor = normalizeAnchorInput(rawDoc, parsedDoc, item.anchor, item.from ?? null, item.to ?? null);
  const resolved = resolveAnchor(rawDoc, anchor, parsedDoc);
  const nowIso = new Date().toISOString();
  return {
    id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : genId('s'),
    kind,
    source,
    anchor,
    replacement: kind === 'replace' ? item.replacement : null,
    reason: typeof item.reason === 'string' ? item.reason : '',
    severity,
    verifyHint: kind === 'flag' ? (typeof item.verifyHint === 'string' ? item.verifyHint : '') : null,
    status: resolved.status === 'resolved' ? 'pending' : 'stale',
    task_id: typeof item.task_id === 'string' ? item.task_id : null,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

function resolveSuggestionsList(rawDoc, parsedDoc, suggestions) {
  return suggestions.map((s) => {
    const active = s.status === 'pending' || s.status === 'checked' || s.status === 'stale';
    const resolved = active ? resolveAnchor(rawDoc, s.anchor, parsedDoc) : { status: s.status, from: null, to: null, tier: 0, confidence: 0 };
    const effectiveStatus = (s.status === 'pending' || s.status === 'stale')
      ? (resolved.status === 'resolved' ? 'pending' : 'stale')
      : (s.status === 'checked' && resolved.status === 'stale' ? 'stale' : s.status);
    return {
      ...s,
      status: effectiveStatus,
      resolved,
    };
  });
}

// ───────────── Document Snapshot & 3-Way Sync ─────────────

export async function openDocumentSnapshot(docPath) {
  return withDocLock(docPath, () => {
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    recordBaselineUnlocked(file, raw);
    const suggestionsStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const notesStore = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const tasksStore = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    return {
      ok: true,
      path: file,
      content: raw,
      sha256: digest,
      frontmatter: parsed.frontmatter,
      blocks: parsed.blocks,
      outline: parsed.outline,
      word_count: wordCountOf(raw),
      suggestions: resolveSuggestionsList(raw, parsed, suggestionsStore.suggestions),
      notes: notesStore.notes,
      tasks: tasksStore.tasks,
    };
  });
}

export async function syncDocument(docPath, { content, base_sha256 = null } = {}) {
  if (typeof content !== 'string') fail('sync_request', 'sync requires string content');
  return withDocLock(docPath, () => {
    const { file, raw: diskRaw, sha256: diskSha } = readDiskDoc(docPath);
    const baseRaw = findBaselineRaw(file, base_sha256, diskRaw);
    const merged = mergeDocuments({ baseRaw, diskRaw, editorRaw: content });

    let createdSuggestions = [];
    if (merged.conflicts.length > 0) {
      const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
      const mergedParsed = parseDocument(merged.content);
      for (const conflict of merged.conflicts) {
        const rec = buildSuggestionRecord(merged.content, mergedParsed, conflict);
        store.suggestions.push(rec);
        createdSuggestions.push(rec);
      }
      writeStore(suggestionsPathFor(file), store);
    }

    if (merged.content !== diskRaw) {
      archiveVersion(file, { raw: diskRaw, operation: 'sync' });
      atomicWrite(file, merged.content);
    }
    recordBaselineUnlocked(file, merged.content);

    const finalParsed = parseDocument(merged.content);
    const suggestionsStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    return {
      ok: true,
      path: file,
      content: merged.content,
      sha256: sha256(merged.content),
      merged: merged.merged,
      conflicts: createdSuggestions,
      blocks: finalParsed.blocks,
      outline: finalParsed.outline,
      word_count: wordCountOf(merged.content),
      suggestions: resolveSuggestionsList(merged.content, finalParsed, suggestionsStore.suggestions),
    };
  });
}

export async function restoreHistoryVersion(docPath, { id } = {}) {
  if (!id) fail('history_request', 'restore requires id');
  return withDocLock(docPath, async () => {
    const { file, raw: diskRaw } = readDiskDoc(docPath);
    const target = readVersion(file, id);
    if (target.raw !== diskRaw) {
      archiveVersion(file, { raw: diskRaw, operation: 'restore' });
      atomicWrite(file, target.raw);
    }
    recordBaselineUnlocked(file, target.raw);
    const parsed = parseDocument(target.raw);
    const suggestionsStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    return {
      ok: true,
      path: file,
      restored_id: target.id,
      content: target.raw,
      sha256: sha256(target.raw),
      blocks: parsed.blocks,
      outline: parsed.outline,
      word_count: wordCountOf(target.raw),
      suggestions: resolveSuggestionsList(target.raw, parsed, suggestionsStore.suggestions),
    };
  });
}

// ───────────── Suggestions ─────────────

export async function pushSuggestions(docPath, input) {
  let items;
  if (Array.isArray(input)) items = input;
  else if (Array.isArray(input?.suggestions)) items = input.suggestions;
  else if (input?.suggestion) items = [input.suggestion];
  else if (input && typeof input === 'object') items = [input];
  else fail('suggest_shape', 'Invalid suggestions payload');

  return withDocLock(docPath, () => {
    const { file, raw } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const added = items.map((item) => {
      const rec = buildSuggestionRecord(raw, parsed, item);
      const explicitId = item?.suggestion?.id ?? item?.id;
      if (typeof explicitId === 'string' && explicitId.trim()) {
        const existingIdx = store.suggestions.findIndex((s) => s.id === rec.id);
        if (existingIdx !== -1) {
          rec.created_at = store.suggestions[existingIdx].created_at ?? rec.created_at;
          store.suggestions[existingIdx] = rec;
          return rec;
        }
      }
      store.suggestions.push(rec);
      return rec;
    });
    writeStore(suggestionsPathFor(file), store);
    return {
      ok: true,
      added,
      suggestions: resolveSuggestionsList(raw, parsed, store.suggestions),
    };
  });
}

export async function listSuggestions(docPath) {
  return withDocLock(docPath, () => {
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    return {
      ok: true,
      sha256: digest,
      suggestions: resolveSuggestionsList(raw, parsed, store.suggestions),
    };
  });
}

export async function decideSuggestion(docPath, { id, decision, apply = true } = {}) {
  if (!id || typeof id !== 'string') fail('suggest_request', 'Suggestion id is required');
  if (!['accept', 'reject', 'check', 'reopen'].includes(decision)) {
    fail('suggest_decision', `Invalid decision: ${JSON.stringify(decision)}`);
  }

  return withDocLock(docPath, () => {
    const { file, raw: diskRaw } = readDiskDoc(docPath);
    const parsed = parseDocument(diskRaw);
    const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const target = store.suggestions.find((s) => s.id === id);
    if (!target) fail('suggest_missing', `Suggestion not found: ${id}`);

    let nextRaw = diskRaw;
    let appliedEdit = false;

    if (decision === 'accept') {
      if (target.kind !== 'replace') {
        fail('suggest_kind', 'Only replace suggestions can be accepted as text edits');
      }
      if (apply) {
        const res = resolveAnchor(diskRaw, target.anchor, parsed);
        if (res.status !== 'resolved') {
          target.status = 'stale';
          target.updated_at = new Date().toISOString();
          writeStore(suggestionsPathFor(file), store);
          fail('suggestion_stale', 'Original text changed; suggestion cannot be auto-applied', { anchor: target.anchor });
        }
        nextRaw = diskRaw.slice(0, res.from) + target.replacement + diskRaw.slice(res.to);
        if (nextRaw !== diskRaw) {
          archiveVersion(file, { raw: diskRaw, operation: 'suggest_accept' });
          atomicWrite(file, nextRaw);
          recordBaselineUnlocked(file, nextRaw);
        }
        appliedEdit = true;
      }
      target.status = 'accepted';
    } else if (decision === 'reject') {
      target.status = 'rejected';
    } else if (decision === 'check') {
      if (target.kind !== 'flag') fail('suggest_kind', 'Only flag suggestions can be marked checked');
      target.status = 'checked';
    } else if (decision === 'reopen') {
      const res = resolveAnchor(diskRaw, target.anchor, parsed);
      target.status = res.status === 'resolved' ? 'pending' : 'stale';
    }

    target.updated_at = new Date().toISOString();
    writeStore(suggestionsPathFor(file), store);
    const finalParsed = parseDocument(nextRaw);
    return {
      ok: true,
      applied: appliedEdit,
      suggestion: target,
      content: nextRaw,
      sha256: sha256(nextRaw),
      suggestions: resolveSuggestionsList(nextRaw, finalParsed, store.suggestions),
    };
  });
}

export async function acceptAllSuggestions(docPath, { ids = null, apply = true } = {}) {
  const idFilter = Array.isArray(ids) ? new Set(ids) : null;
  return withDocLock(docPath, () => {
    const { file, raw: diskRaw } = readDiskDoc(docPath);
    const parsed = parseDocument(diskRaw);
    const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');

    const candidates = [];
    for (const s of store.suggestions) {
      if (s.kind !== 'replace' || s.status !== 'pending') continue;
      if (idFilter && !idFilter.has(s.id)) continue;
      if (!apply) {
        s.status = 'accepted';
        s.updated_at = new Date().toISOString();
        candidates.push({ suggestion: s, from: 0, to: 0 });
        continue;
      }
      const res = resolveAnchor(diskRaw, s.anchor, parsed);
      if (res.status !== 'resolved') {
        s.status = 'stale';
        s.updated_at = new Date().toISOString();
        continue;
      }
      candidates.push({ suggestion: s, from: res.from, to: res.to });
    }

    if (!apply) {
      writeStore(suggestionsPathFor(file), store);
      return {
        ok: true,
        applied: candidates.length,
        applied_ids: candidates.map((c) => c.suggestion.id),
        skipped_ids: [],
        content: diskRaw,
        sha256: sha256(diskRaw),
        suggestions: resolveSuggestionsList(diskRaw, parsed, store.suggestions),
      };
    }

    // Apply from end of document backwards so earlier offsets remain valid
    candidates.sort((a, b) => b.from - a.from || b.to - a.to);

    let nextRaw = diskRaw;
    let lowestAppliedFrom = Infinity;
    const appliedIds = [];
    const skippedIds = [];
    const nowIso = new Date().toISOString();

    for (const item of candidates) {
      if (item.to > lowestAppliedFrom) {
        skippedIds.push(item.suggestion.id);
        continue;
      }
      nextRaw = nextRaw.slice(0, item.from) + item.suggestion.replacement + nextRaw.slice(item.to);
      lowestAppliedFrom = item.from;
      item.suggestion.status = 'accepted';
      item.suggestion.updated_at = nowIso;
      appliedIds.push(item.suggestion.id);
    }

    if (appliedIds.length > 0 && nextRaw !== diskRaw) {
      archiveVersion(file, { raw: diskRaw, operation: 'suggest_accept_all' });
      atomicWrite(file, nextRaw);
      recordBaselineUnlocked(file, nextRaw);
    }
    writeStore(suggestionsPathFor(file), store);

    const finalParsed = parseDocument(nextRaw);
    return {
      ok: true,
      applied: appliedIds.length,
      applied_ids: appliedIds,
      skipped_ids: skippedIds,
      content: nextRaw,
      sha256: sha256(nextRaw),
      suggestions: resolveSuggestionsList(nextRaw, finalParsed, store.suggestions),
    };
  });
}

// ───────────── Notes ─────────────

export async function listNotes(docPath) {
  return withDocLock(docPath, () => {
    const { file, raw } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const store = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const notes = store.notes.map((n) => ({
      ...n,
      resolved: n.scope === 'doc' ? { status: 'doc', from: null, to: null, tier: 1, confidence: 1 } : resolveAnchor(raw, n.anchor, parsed),
    }));
    return { ok: true, notes };
  });
}

export async function addNote(docPath, { text, scope = 'fragment', anchor = null, from = null, to = null } = {}) {
  if (typeof text !== 'string' || !text.trim()) fail('note_text', 'Note text cannot be empty');
  if (scope !== 'fragment' && scope !== 'doc') fail('note_scope', `Invalid note scope: ${scope}`);
  return withDocLock(docPath, () => {
    const { file, raw } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const store = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const nowIso = new Date().toISOString();
    const note = {
      id: genId('n'),
      scope,
      text: text.trim(),
      anchor: scope === 'doc' ? null : normalizeAnchorInput(raw, parsed, anchor, from, to),
      status: 'draft',
      task_id: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    store.notes.push(note);
    writeStore(notesPathFor(file), store);
    return { ok: true, note, notes: store.notes };
  });
}

export async function deleteNote(docPath, { id } = {}) {
  if (!id) fail('note_id', 'Note id is required');
  return withDocLock(docPath, () => {
    const { file } = readDiskDoc(docPath);
    const store = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const idx = store.notes.findIndex((n) => n.id === id);
    if (idx === -1) fail('note_missing', `Note not found: ${id}`);
    const [removed] = store.notes.splice(idx, 1);
    writeStore(notesPathFor(file), store);
    return { ok: true, deleted: removed, notes: store.notes };
  });
}

export async function reopenNote(docPath, { id } = {}) {
  if (!id) fail('note_id', 'Note id is required');
  return withDocLock(docPath, () => {
    const { file } = readDiskDoc(docPath);
    const store = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const note = store.notes.find((n) => n.id === id);
    if (!note) fail('note_missing', `Note not found: ${id}`);
    note.status = 'draft';
    note.task_id = null;
    note.updated_at = new Date().toISOString();
    writeStore(notesPathFor(file), store);
    return { ok: true, note, notes: store.notes };
  });
}

// ───────────── Unified Tasks (notes / cmdk / flag_verify) ─────────────

function createTaskRecord({ file, digest, kind, priority, sessionId, text, items = [], anchor = null }) {
  const nowIso = new Date().toISOString();
  return {
    id: genId('t'),
    kind,
    priority,
    status: 'pending',
    session_id: sessionId ?? null,
    text,
    items,
    anchor,
    doc: { path: file, sha256: digest },
    acked_by_waiter: false,
    created_at: nowIso,
    claimed_at: null,
    completed_at: null,
  };
}

export async function submitNotes(docPath, { sessionId = null } = {}) {
  return withDocLock(docPath, () => {
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const notesStore = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const drafts = notesStore.notes.filter((n) => n.status === 'draft');
    if (drafts.length === 0) fail('notes_empty', 'No draft notes to submit');

    const tasksStore = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const items = drafts.map((n) => ({
      note_id: n.id,
      scope: n.scope,
      text: n.text,
      anchor: n.anchor,
      resolved: n.scope === 'doc' ? null : resolveAnchor(raw, n.anchor, parsed),
    }));
    const summaryText = drafts.map((n, i) => `${i + 1}. [${n.scope === 'doc' ? '整篇' : (n.anchor?.exact?.slice(0, 24) || '片段')}] ${n.text}`).join('\n');
    const task = createTaskRecord({
      file,
      digest,
      kind: 'notes',
      priority: 'normal',
      sessionId,
      text: summaryText,
      items,
    });
    tasksStore.tasks.push(task);
    writeStore(tasksPathFor(file), tasksStore);

    const nowIso = new Date().toISOString();
    for (const d of drafts) {
      d.status = 'submitted';
      d.task_id = task.id;
      d.updated_at = nowIso;
    }
    writeStore(notesPathFor(file), notesStore);

    return { ok: true, task, notes: notesStore.notes };
  });
}

export async function dispatchCmdk(docPath, { prompt, anchor = null, from = null, to = null, sessionId = null } = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) fail('cmdk_prompt', 'Cmd+K prompt cannot be empty');
  return withDocLock(docPath, () => {
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const resolvedAnchor = (anchor || (Number.isInteger(from) && Number.isInteger(to)))
      ? normalizeAnchorInput(raw, parsed, anchor, from, to)
      : null;
    const tasksStore = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const task = createTaskRecord({
      file,
      digest,
      kind: 'cmdk',
      priority: 'high',
      sessionId,
      text: prompt.trim(),
      anchor: resolvedAnchor,
      items: resolvedAnchor ? [{ anchor: resolvedAnchor, prompt: prompt.trim() }] : [],
    });
    tasksStore.tasks.push(task);
    writeStore(tasksPathFor(file), tasksStore);
    return { ok: true, task };
  });
}

export async function dispatchFlags(docPath, { ids = null, sessionId = null } = {}) {
  const idFilter = Array.isArray(ids) ? new Set(ids) : null;
  return withDocLock(docPath, () => {
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const sStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const targets = sStore.suggestions.filter((s) => {
      if (s.kind !== 'flag') return false;
      if (idFilter) return idFilter.has(s.id);
      return s.status === 'checked';
    });
    if (targets.length === 0) fail('flags_empty', 'No checked flag suggestions to verify');

    const tasksStore = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const items = targets.map((s) => ({
      suggestion_id: s.id,
      anchor: s.anchor,
      reason: s.reason,
      verifyHint: s.verifyHint,
      resolved: resolveAnchor(raw, s.anchor, parsed),
    }));
    const text = targets.map((s, i) => `${i + 1}. 「${s.anchor.exact}」：${s.reason}${s.verifyHint ? `（核查方向：${s.verifyHint}）` : ''}`).join('\n');
    const task = createTaskRecord({
      file,
      digest,
      kind: 'flag_verify',
      priority: 'normal',
      sessionId,
      text,
      items,
    });
    tasksStore.tasks.push(task);
    writeStore(tasksPathFor(file), tasksStore);
    return { ok: true, task };
  });
}

export async function listTasks(docPath, { status = null } = {}) {
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const tasks = status ? store.tasks.filter((t) => t.status === status) : store.tasks;
    return { ok: true, tasks };
  });
}

export async function takeNextTask(docPath, { sessionId = null } = {}) {
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const pending = store.tasks
      .filter((t) => t.status === 'pending' && (!t.session_id || !sessionId || t.session_id === sessionId))
      .sort((a, b) => {
        const pa = a.priority === 'high' ? 0 : 1;
        const pb = b.priority === 'high' ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return String(a.created_at).localeCompare(String(b.created_at));
      });
    const next = pending[0];
    if (!next) return { ok: true, task: null };
    next.status = 'claimed';
    next.claimed_at = new Date().toISOString();
    writeStore(tasksPathFor(file), store);
    return { ok: true, task: next };
  });
}

export async function claimTask(docPath, { task_id } = {}) {
  if (!task_id) fail('task_id', 'task_id is required');
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const task = store.tasks.find((t) => t.id === task_id);
    if (!task) fail('task_missing', `Task not found: ${task_id}`);
    task.status = 'claimed';
    task.claimed_at = new Date().toISOString();
    writeStore(tasksPathFor(file), store);
    return { ok: true, task };
  });
}

export async function completeTask(docPath, { task_id, summary = null } = {}) {
  if (!task_id) fail('task_id', 'task_id is required');
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const task = store.tasks.find((t) => t.id === task_id);
    if (!task) fail('task_missing', `Task not found: ${task_id}`);
    const nowIso = new Date().toISOString();
    task.status = 'completed';
    task.completed_at = nowIso;
    if (typeof summary === 'string') task.summary = summary;
    writeStore(tasksPathFor(file), store);

    if (task.kind === 'notes') {
      const notesStore = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
      let changed = false;
      for (const note of notesStore.notes) {
        if (note.task_id === task.id && note.status === 'submitted') {
          note.status = 'handled';
          note.updated_at = nowIso;
          changed = true;
        }
      }
      if (changed) {
        writeStore(notesPathFor(file), notesStore);
      }
    }

    return { ok: true, task };
  });
}

/** Used by event-driven `wait` to consume & ack a pending task without claiming/mutating status yet. */
export async function consumePendingWaiterTask(docPath, { sessionId = null, startedAt = null } = {}) {
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const pending = store.tasks
      .filter((t) => t.status === 'pending' && !t.acked_by_waiter)
      .sort((a, b) => {
        const pa = a.priority === 'high' ? 0 : 1;
        const pb = b.priority === 'high' ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return String(a.created_at).localeCompare(String(b.created_at));
      });
    for (const task of pending) {
      const targetsSession = task.session_id ? task.session_id === sessionId : false;
      const arrivedAfterStart = Boolean(startedAt && task.created_at && task.created_at >= startedAt);
      if (!targetsSession && !arrivedAfterStart && sessionId) continue;
      task.acked_by_waiter = true;
      writeStore(tasksPathFor(file), store);
      return task;
    }
    return null;
  });
}
