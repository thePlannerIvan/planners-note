/**
 * Unified sidecar review queue under `.planners-note/<bucket>/`:
 *   - `suggestions.json` (`replace` / `flag`)
 *   - `notes.json` (draft / submitted / handled annotations)
 *   - `tasks.json` (single unified store for `notes` and `flag_verify`; read-compatible with legacy `cmdk`)
 *   - `baseline.json` (sync baseline snapshots for 3-way merge)
 *
 * Model NEVER overwrites `.md` directly; only human accept / accept-all / sync / restore writes `.md`.
 */
import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import {
  atomicWrite,
  canonicalDocPath,
  getBlob,
  putBlob,
  readFileCached,
  readJsonCached,
  readJsonSafe,
  sha256,
  stateDirFor,
  withDocLock,
  writeJsonAtomic,
} from './doc-io.mjs';
import { compareDocuments, mergeDocuments } from './doc-merge.mjs';
import { archiveVersion, readVersion } from './history.mjs';
import { leasePathFor } from './lease.mjs';
import { parseDocument, wordCountOf } from './markdown.mjs';
import { captureAnchor, resolveAnchor } from './sidecar-anchor.mjs';

export const SUGGESTIONS_CONTRACT = 'planners-note-suggestions/1';
export const NOTES_CONTRACT = 'planners-note-notes/1';
export const TASKS_CONTRACT = 'planners-note-tasks/1';
export const BASELINE_CONTRACT = 'planners-note-baseline/1';
export const HEAD_CONTRACT = 'planners-note-head/1';

const VALID_KINDS = new Set(['replace', 'flag']);
const VALID_SOURCES = new Set(['agent', 'cmdk', 'editor', 'protocol', 'external']);
const VALID_SEVERITIES = new Set(['high', 'medium', 'low', null]);
const VALID_SUGGESTION_OP_STATUSES = new Set(['accepted', 'rejected', 'pending', 'checked', 'dismissed']);
export const MAX_BASELINE_RING = 128;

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
export const headPathFor = (docPath) => join(stateDirFor(docPath), 'head.json');

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
}

const READ_SNAPSHOT_CACHE_MAX = 64;
const parsedDocCache = new Map();
const resolvedSuggestionsCache = new Map();
const resolvedNotesCache = new Map();

function touchSmallLru(map, key, value, max = READ_SNAPSHOT_CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function readDiskDoc(docPath) {
  const file = canonicalDocPath(docPath);
  if (!existsSync(file) || !statSync(file).isFile()) {
    fail('doc_missing', `Document not found: ${file}`);
  }
  const raw = readFileSync(file, 'utf8');
  return { file, raw, sha256: sha256(raw) };
}

function readParsedDocCached(docPath) {
  const file = canonicalDocPath(docPath);
  const fileEntry = readFileCached(file);
  if (!fileEntry) fail('doc_missing', `Document not found: ${file}`);
  const hit = parsedDocCache.get(file);
  if (hit && hit.sig === fileEntry.sig) {
    touchSmallLru(parsedDocCache, file, hit);
    return hit;
  }
  const parsed = parseDocument(fileEntry.raw);
  parsed.sha256 = fileEntry.sha256;
  const entry = {
    file,
    sig: fileEntry.sig,
    raw: fileEntry.raw,
    sha256: fileEntry.sha256,
    parsed,
    wordCount: wordCountOf(fileEntry.raw),
  };
  touchSmallLru(parsedDocCache, file, entry);
  return entry;
}

function readStoreCached(path, contract, docPath, key) {
  const { sig, data } = readJsonCached(path, null);
  if (data && data.contract === contract && Array.isArray(data[key])) {
    return { sig: sig ?? 'empty', store: data };
  }
  return {
    sig: 'missing',
    store: {
      contract,
      doc: basename(resolve(docPath)),
      [key]: [],
      updated_at: null,
    },
  };
}

function getResolvedSuggestionsCached(docEntry) {
  const { sig: storeSig, store } = readStoreCached(suggestionsPathFor(docEntry.file), SUGGESTIONS_CONTRACT, docEntry.file, 'suggestions');
  const cacheSig = `${docEntry.sig}|${storeSig}`;
  const hit = resolvedSuggestionsCache.get(docEntry.file);
  if (hit && hit.sig === cacheSig) {
    touchSmallLru(resolvedSuggestionsCache, docEntry.file, hit);
    return structuredClone(hit.list);
  }
  const list = resolveSuggestionsList(docEntry.raw, docEntry.parsed, store.suggestions);
  touchSmallLru(resolvedSuggestionsCache, docEntry.file, { sig: cacheSig, list });
  return structuredClone(list);
}

function getResolvedNotesCached(docEntry) {
  const { sig: storeSig, store } = readStoreCached(notesPathFor(docEntry.file), NOTES_CONTRACT, docEntry.file, 'notes');
  const cacheSig = `${docEntry.sig}|${storeSig}`;
  const hit = resolvedNotesCache.get(docEntry.file);
  if (hit && hit.sig === cacheSig) {
    touchSmallLru(resolvedNotesCache, docEntry.file, hit);
    return structuredClone(hit.list);
  }
  const list = store.notes.map((n) => ({
    ...n,
    resolved: n.scope === 'doc'
      ? { status: 'doc', from: null, to: null, tier: 1, confidence: 1 }
      : resolveAnchor(docEntry.raw, n.anchor, docEntry.parsed),
  }));
  touchSmallLru(resolvedNotesCache, docEntry.file, { sig: cacheSig, list });
  return structuredClone(list);
}

function isBaselineUpToDateCached(file, digest) {
  const { data } = readJsonCached(baselinePathFor(file), null);
  if (!data || data.contract !== BASELINE_CONTRACT || !Array.isArray(data.snapshots) || data.snapshots.length === 0) {
    return false;
  }
  if (data.current_sha256 !== digest) return false;
  if (data.snapshots.some((s) => typeof s?.raw === 'string')) return false;
  const last = data.snapshots[data.snapshots.length - 1];
  if (baselineEntrySha(last) !== digest) return false;
  const { data: head } = readJsonCached(headPathFor(file), null);
  if (!head || head.contract !== HEAD_CONTRACT || head.sha256 !== digest) return false;
  return true;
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

function ensureMonotonicMtime(filePath, prevMtimeMs) {
  if (!Number.isFinite(prevMtimeMs)) return;
  try {
    const st = statSync(filePath);
    if (st.mtimeMs <= prevMtimeMs) {
      const nextSec = (Math.floor(prevMtimeMs) + 2) / 1000;
      utimesSync(filePath, Math.max(st.atimeMs / 1000, nextSec), nextSec);
    }
  } catch {
    /* ignore */
  }
}

function writeStore(path, store) {
  let prevMtimeMs = null;
  try { prevMtimeMs = existsSync(path) ? statSync(path).mtimeMs : null; } catch { prevMtimeMs = null; }
  store.updated_at = new Date().toISOString();
  writeJsonAtomic(path, store);
  ensureMonotonicMtime(path, prevMtimeMs);
}

function writeHeadUnlocked(docPath, { sha256: digest, source = 'sync', historyId = null, force = false } = {}) {
  const headFile = headPathFor(docPath);
  const prev = readJsonSafe(headFile, null);
  if (!force && prev && prev.contract === HEAD_CONTRACT && prev.sha256 === digest) {
    return prev;
  }
  let prevMtimeMs = null;
  try { prevMtimeMs = existsSync(headFile) ? statSync(headFile).mtimeMs : null; } catch { prevMtimeMs = null; }
  const next = {
    contract: HEAD_CONTRACT,
    doc: basename(resolve(docPath)),
    sha256: digest,
    seq: (Number.isInteger(prev?.seq) ? prev.seq : 0) + 1,
    history_id: historyId ?? prev?.history_id ?? null,
    source,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(headFile, next);
  ensureMonotonicMtime(headFile, prevMtimeMs);
  return next;
}

export async function syncSidecarHead(docPath, { source = 'surface', force = false } = {}) {
  return withDocLock(docPath, () => {
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    recordBaselineUnlocked(file, raw, source);
    return writeHeadUnlocked(file, { sha256: digest, source, force });
  });
}

// ───────────── Baseline management (128-slot CAS-backed 3-way merge) ─────────────

function baselineEntrySha(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.sha === 'string' && entry.sha) return entry.sha;
  if (typeof entry.sha256 === 'string' && entry.sha256) return entry.sha256;
  return null;
}

function readBaselineData(docPath) {
  const data = readJsonSafe(baselinePathFor(docPath), null);
  if (data && data.contract === BASELINE_CONTRACT && Array.isArray(data.snapshots)) {
    return data;
  }
  return { contract: BASELINE_CONTRACT, current_sha256: null, snapshots: [] };
}

function recordBaselineUnlocked(docPath, raw, source = 'sync') {
  const { sha256: digest } = putBlob(docPath, raw);
  const data = readBaselineData(docPath);
  const hasLegacyInline = data.snapshots.some((s) => typeof s?.raw === 'string');
  const last = data.snapshots[data.snapshots.length - 1];
  if (!hasLegacyInline && data.current_sha256 === digest && baselineEntrySha(last) === digest) {
    return data;
  }

  const normalized = [];
  for (const s of data.snapshots) {
    const entrySha = baselineEntrySha(s);
    if (!entrySha || entrySha === digest) continue;
    // Migrate legacy inline raw snapshot into CAS before dropping inline text
    if (typeof s.raw === 'string') {
      try {
        putBlob(docPath, s.raw);
      } catch {
        /* ignore corrupt legacy entry */
      }
    }
    const ts = typeof s.updated_at === 'number'
      ? s.updated_at
      : (typeof s.saved_at === 'string' && Number.isFinite(Date.parse(s.saved_at)) ? Date.parse(s.saved_at) : Date.now());
    normalized.push({
      sha: entrySha,
      updated_at: ts,
      source: typeof s.source === 'string' ? s.source : 'legacy',
    });
  }
  normalized.push({ sha: digest, updated_at: Date.now(), source });

  const next = {
    contract: BASELINE_CONTRACT,
    current_sha256: digest,
    snapshots: normalized.slice(-MAX_BASELINE_RING),
  };
  atomicWrite(baselinePathFor(docPath), `${JSON.stringify(next)}\n`, 0o600);
  return next;
}

function lookupBaselineRaw(docPath, targetSha) {
  if (typeof targetSha !== 'string' || !targetSha) return { found: false, raw: null };
  const data = readBaselineData(docPath);
  const hit = data.snapshots.find((s) => baselineEntrySha(s) === targetSha);
  if (!hit) return { found: false, raw: null };

  // Legacy inline baseline compatibility
  if (typeof hit.raw === 'string') {
    if (sha256(hit.raw) === targetSha) return { found: true, raw: hit.raw };
    return { found: false, raw: null };
  }

  try {
    const blobRaw = getBlob(docPath, targetSha);
    if (typeof blobRaw === 'string') return { found: true, raw: blobRaw };
  } catch {
    return { found: false, raw: null };
  }
  return { found: false, raw: null };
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
      ...(inputAnchor.prevBlockHash ? { prevBlockHash: inputAnchor.prevBlockHash } : {}),
      ...(inputAnchor.nextBlockHash ? { nextBlockHash: inputAnchor.nextBlockHash } : {}),
    };
  }
  const resolved = resolveAnchor(rawDoc, {
    headingPath: Array.isArray(inputAnchor.headingPath) ? inputAnchor.headingPath : [],
    exact,
    prefix: typeof inputAnchor.prefix === 'string' ? inputAnchor.prefix : '',
    suffix: typeof inputAnchor.suffix === 'string' ? inputAnchor.suffix : '',
    blockHash: typeof inputAnchor.blockHash === 'string' ? inputAnchor.blockHash : '',
    ...(inputAnchor.prevBlockHash ? { prevBlockHash: inputAnchor.prevBlockHash } : {}),
    ...(inputAnchor.nextBlockHash ? { nextBlockHash: inputAnchor.nextBlockHash } : {}),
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
  const docEntry = readParsedDocCached(docPath);
  if (!isBaselineUpToDateCached(docEntry.file, docEntry.sha256)) {
    await withDocLock(docPath, () => {
      const fresh = readDiskDoc(docPath);
      recordBaselineUnlocked(fresh.file, fresh.raw, 'open');
      writeHeadUnlocked(fresh.file, { sha256: fresh.sha256, source: 'open' });
    });
  }
  const finalDoc = readParsedDocCached(docPath);
  const suggestions = getResolvedSuggestionsCached(finalDoc);
  const { store: notesStore } = readStoreCached(notesPathFor(finalDoc.file), NOTES_CONTRACT, finalDoc.file, 'notes');
  const { store: tasksStore } = readStoreCached(tasksPathFor(finalDoc.file), TASKS_CONTRACT, finalDoc.file, 'tasks');
  return {
    ok: true,
    path: finalDoc.file,
    content: finalDoc.raw,
    sha256: finalDoc.sha256,
    frontmatter: structuredClone(finalDoc.parsed.frontmatter),
    blocks: structuredClone(finalDoc.parsed.blocks),
    outline: structuredClone(finalDoc.parsed.outline),
    word_count: { ...finalDoc.wordCount },
    suggestions,
    notes: structuredClone(notesStore.notes),
    tasks: structuredClone(tasksStore.tasks),
  };
}

function normalizeSuggestionOps(suggestionOps) {
  if (suggestionOps === null || suggestionOps === undefined) return [];
  if (!Array.isArray(suggestionOps)) {
    fail('sync_request', 'suggestion_ops must be an array');
  }
  return suggestionOps.map((op) => {
    if (!op || typeof op !== 'object' || typeof op.id !== 'string' || !op.id.trim()) {
      fail('suggest_request', 'Each suggestion_ops entry requires a non-empty string id');
    }
    if (!VALID_SUGGESTION_OP_STATUSES.has(op.status)) {
      fail('suggest_decision', `Invalid suggestion_ops status: ${JSON.stringify(op.status)}`);
    }
    return { id: op.id.trim(), status: op.status };
  });
}

function summarizeVersion(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const wc = wordCountOf(text);
  const lines = text.split(/\r?\n/);
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    if (end > 0) start = end + 1;
  }
  const body = lines.slice(start);
  const firstLine = body.find((line) => line.trim() && !/^#{1,6}(?:\s|$)/.test(line))
    ?? body.find((line) => line.trim())
    ?? '';
  const preview = firstLine.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return {
    word_count: wc.words,
    chars: wc.chars,
    preview,
  };
}

export async function syncDocument(
  docPath,
  { content, base_sha256 = null, base_sha = null, force = false, compare = false, suggestion_ops = null } = {},
) {
  if (typeof content !== 'string') fail('sync_request', 'sync requires string content');
  const normalizedOps = normalizeSuggestionOps(suggestion_ops);
  const baseSha = base_sha256 ?? base_sha ?? null;
  const forceOverwrite = Boolean(force);
  const compareMode = Boolean(compare) && !forceOverwrite;
  return withDocLock(docPath, () => {
    const { file, raw: diskRaw, sha256: diskSha } = readDiskDoc(docPath);

    if (compareMode) {
      const suggestionsStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
      recordBaselineUnlocked(file, diskRaw, 'sync_compare');
      writeHeadUnlocked(file, { sha256: diskSha, source: 'sync_compare' });
      const finalParsed = parseDocument(diskRaw);
      const { conflicts: rawConflicts } = compareDocuments({ diskRaw, editorRaw: content });
      let suggestionsMutated = false;
      const createdSuggestions = [];
      for (const conflict of rawConflicts) {
        const rec = buildSuggestionRecord(diskRaw, finalParsed, conflict);
        suggestionsStore.suggestions.push(rec);
        createdSuggestions.push(rec);
        suggestionsMutated = true;
      }
      if (suggestionsMutated) {
        writeStore(suggestionsPathFor(file), suggestionsStore);
      }
      return {
        ok: true,
        compared: true,
        path: file,
        content: diskRaw,
        sha256: diskSha,
        doc_sha: diskSha,
        content_changed: false,
        merged: false,
        conflicts: createdSuggestions,
        suggestions_mutated: suggestionsMutated,
        blocks: finalParsed.blocks,
        outline: finalParsed.outline,
        word_count: wordCountOf(diskRaw),
        suggestions: resolveSuggestionsList(diskRaw, finalParsed, suggestionsStore.suggestions),
      };
    }

    let baseRaw;
    if (forceOverwrite || content === diskRaw || baseSha === diskSha) {
      baseRaw = diskRaw;
    } else if (!baseSha) {
      const data = readBaselineData(file);
      const cur = data.current_sha256 ? lookupBaselineRaw(file, data.current_sha256) : { found: false, raw: null };
      baseRaw = cur.found ? cur.raw : diskRaw;
    } else {
      const hit = lookupBaselineRaw(file, baseSha);
      if (!hit.found) {
        return {
          ok: false,
          status: 'baseline_missing',
          code: 'baseline_missing',
          error: '外部文档已发生较大变更，未找到同步基线；请选择覆盖磁盘版本、重新加载磁盘版本或保留对比处理',
          path: file,
          disk_sha: diskSha,
          base_sha: baseSha,
          disk_content: diskRaw,
          word_count: wordCountOf(diskRaw),
          disk_summary: summarizeVersion(diskRaw),
          editor_summary: summarizeVersion(content),
        };
      }
      baseRaw = hit.raw;
    }

    const suggestionsStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');

    // Validate suggestion_ops kind constraints BEFORE mutating .md or suggestions.json (all-or-nothing atomicity)
    if (normalizedOps.length > 0) {
      for (const op of normalizedOps) {
        const target = suggestionsStore.suggestions.find((s) => s.id === op.id);
        if (!target) continue;
        if (op.status === 'accepted' && target.kind !== 'replace') {
          fail('suggest_kind', 'Only replace suggestions can be accepted as text edits');
        }
        if (op.status === 'checked' && target.kind !== 'flag') {
          fail('suggest_kind', 'Only flag suggestions can be marked checked');
        }
      }
    }

    const merged = mergeDocuments({ baseRaw, diskRaw, editorRaw: content });
    const contentChanged = merged.content !== diskRaw;

    let archivedMeta = null;
    if (contentChanged) {
      archivedMeta = archiveVersion(file, { raw: diskRaw, operation: 'sync' });
      atomicWrite(file, merged.content);
    }
    const mergedSha = sha256(merged.content);
    const syncSource = forceOverwrite ? 'sync_force' : 'sync';
    recordBaselineUnlocked(file, merged.content, syncSource);
    writeHeadUnlocked(file, {
      sha256: mergedSha,
      source: syncSource,
      historyId: archivedMeta?.id ?? null,
      force: contentChanged,
    });

    const finalParsed = parseDocument(merged.content);
    let suggestionsMutated = false;
    const createdSuggestions = [];
    if (merged.conflicts.length > 0) {
      for (const conflict of merged.conflicts) {
        const rec = buildSuggestionRecord(merged.content, finalParsed, conflict);
        suggestionsStore.suggestions.push(rec);
        createdSuggestions.push(rec);
      }
      suggestionsMutated = true;
    }

    const appliedSuggestionOps = [];
    if (normalizedOps.length > 0) {
      const nowIso = new Date().toISOString();
      for (const op of normalizedOps) {
        const target = suggestionsStore.suggestions.find((s) => s.id === op.id);
        if (!target) continue;
        let nextStatus = op.status;
        if (op.status === 'pending') {
          const res = resolveAnchor(merged.content, target.anchor, finalParsed);
          nextStatus = res.status === 'resolved' ? 'pending' : 'stale';
        }
        if (target.status !== nextStatus) {
          target.status = nextStatus;
          target.updated_at = nowIso;
          suggestionsMutated = true;
        }
        appliedSuggestionOps.push({ id: target.id, status: target.status });
      }
    }

    if (suggestionsMutated) {
      writeStore(suggestionsPathFor(file), suggestionsStore);
    }

    const nextSha = sha256(merged.content);
    return {
      ok: true,
      path: file,
      content: merged.content,
      sha256: nextSha,
      doc_sha: nextSha,
      content_changed: contentChanged,
      merged: merged.merged,
      ...(forceOverwrite ? { forced: true } : {}),
      conflicts: createdSuggestions,
      ...(appliedSuggestionOps.length > 0 ? { applied_suggestion_ops: appliedSuggestionOps } : {}),
      suggestions_mutated: suggestionsMutated,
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
    let archivedMeta = null;
    const contentChanged = target.raw !== diskRaw;
    if (contentChanged) {
      archivedMeta = archiveVersion(file, { raw: diskRaw, operation: 'restore' });
      atomicWrite(file, target.raw);
    }
    const targetSha = sha256(target.raw);
    recordBaselineUnlocked(file, target.raw, 'restore');
    writeHeadUnlocked(file, {
      sha256: targetSha,
      source: 'restore',
      historyId: archivedMeta?.id ?? target.id,
      force: contentChanged,
    });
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

function normalizeDismissIds(rawDismiss) {
  if (rawDismiss === null || rawDismiss === undefined || rawDismiss === false) return [];
  const list = Array.isArray(rawDismiss) ? rawDismiss : [rawDismiss];
  const out = [];
  for (const entry of list) {
    if (typeof entry !== 'string') fail('suggest_request', 'dismiss ids must be non-empty strings');
    for (const part of entry.split(',')) {
      const id = part.trim();
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

function isInlineDismissDirective(rawItem) {
  const item = rawItem?.suggestion && typeof rawItem.suggestion === 'object' ? rawItem.suggestion : rawItem;
  if (!item || typeof item !== 'object') return false;
  return (item.status === 'dismissed' || item.dismiss === true) && !item.anchor && item.from === undefined;
}

function dismissFlagsInStore(store, ids, nowIso) {
  const dismissed = [];
  for (const id of ids) {
    const target = store.suggestions.find((s) => s.id === id);
    if (!target) fail('suggest_missing', `Suggestion not found: ${id}`);
    if (target.kind !== 'flag') fail('suggest_kind', 'Only flag suggestions can be dismissed');
    target.status = 'dismissed';
    target.updated_at = nowIso;
    if (!dismissed.includes(id)) dismissed.push(id);
  }
  return dismissed;
}

export async function pushSuggestions(docPath, input) {
  let items;
  let topDismissIds = [];
  if (Array.isArray(input)) {
    items = input;
  } else if (input && typeof input === 'object') {
    topDismissIds = normalizeDismissIds(input.dismiss);
    if (Array.isArray(input.suggestions)) items = input.suggestions;
    else if (input.suggestion) items = [input.suggestion];
    else if (topDismissIds.length > 0 && !('kind' in input) && !('status' in input)) items = [];
    else items = [input];
  } else {
    fail('suggest_shape', 'Invalid suggestions payload');
  }

  return withDocLock(docPath, () => {
    const { file, raw } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const nowIso = new Date().toISOString();
    const inlineDismissIds = [];
    const upsertItems = [];

    for (const rawItem of items) {
      if (isInlineDismissDirective(rawItem)) {
        const item = rawItem?.suggestion && typeof rawItem.suggestion === 'object' ? rawItem.suggestion : rawItem;
        if (item.kind !== undefined && item.kind !== 'flag') {
          fail('suggest_kind', 'Only flag suggestions can be dismissed');
        }
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        if (!id) fail('suggest_request', 'Dismissing a flag requires a non-empty suggestion id');
        if (!inlineDismissIds.includes(id)) inlineDismissIds.push(id);
      } else {
        upsertItems.push(rawItem);
      }
    }

    const added = upsertItems.map((item) => {
      const rec = buildSuggestionRecord(raw, parsed, item);
      if (item?.status === 'dismissed' || item?.suggestion?.status === 'dismissed') {
        if (rec.kind !== 'flag') fail('suggest_kind', 'Only flag suggestions can be dismissed');
        rec.status = 'dismissed';
      }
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

    const allDismissIds = [...new Set([...topDismissIds, ...inlineDismissIds])];
    const dismissed = allDismissIds.length > 0 ? dismissFlagsInStore(store, allDismissIds, nowIso) : [];

    writeStore(suggestionsPathFor(file), store);
    return {
      ok: true,
      added,
      ...(dismissed.length > 0 ? { dismissed } : {}),
      suggestions: resolveSuggestionsList(raw, parsed, store.suggestions),
    };
  });
}

export async function listSuggestions(docPath) {
  const docEntry = readParsedDocCached(docPath);
  return {
    ok: true,
    sha256: docEntry.sha256,
    suggestions: getResolvedSuggestionsCached(docEntry),
  };
}

export async function decideSuggestion(docPath, { id, decision, apply = true } = {}) {
  if (!id || typeof id !== 'string') fail('suggest_request', 'Suggestion id is required');
  if (!['accept', 'reject', 'check', 'reopen', 'dismiss'].includes(decision)) {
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
          const archivedMeta = archiveVersion(file, { raw: diskRaw, operation: 'suggest_accept' });
          atomicWrite(file, nextRaw);
          recordBaselineUnlocked(file, nextRaw, 'suggest_accept');
          writeHeadUnlocked(file, {
            sha256: sha256(nextRaw),
            source: 'suggest_accept',
            historyId: archivedMeta?.id ?? null,
            force: true,
          });
        }
        appliedEdit = true;
      }
      target.status = 'accepted';
    } else if (decision === 'reject') {
      target.status = 'rejected';
    } else if (decision === 'check') {
      if (target.kind !== 'flag') fail('suggest_kind', 'Only flag suggestions can be marked checked');
      target.status = 'checked';
    } else if (decision === 'dismiss') {
      if (target.kind !== 'flag') fail('suggest_kind', 'Only flag suggestions can be dismissed');
      target.status = 'dismissed';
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
      const archivedMeta = archiveVersion(file, { raw: diskRaw, operation: 'suggest_accept_all' });
      atomicWrite(file, nextRaw);
      recordBaselineUnlocked(file, nextRaw, 'suggest_accept_all');
      writeHeadUnlocked(file, {
        sha256: sha256(nextRaw),
        source: 'suggest_accept_all',
        historyId: archivedMeta?.id ?? null,
        force: true,
      });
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
  const docEntry = readParsedDocCached(docPath);
  return {
    ok: true,
    notes: getResolvedNotesCached(docEntry),
  };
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

function formatNotesTaskSummary(items) {
  return items
    .map((item, i) => `${i + 1}. [${item.scope === 'doc' ? '整篇' : (item.anchor?.exact?.slice(0, 24) || '片段')}] ${item.text}`)
    .join('\n');
}

function buildLockedNoteReceipt(note, linkedTask) {
  return {
    ok: false,
    code: 'note_locked',
    error: '该批注正在由对话处理中，暂不可修改、撤回或删除',
    details: {
      note_id: note.id,
      task_id: linkedTask.id,
      task_status: linkedTask.status,
    },
  };
}

function removeNoteFromPendingTask(tasksStore, linkedTask, noteId, nowIso) {
  const prevItems = Array.isArray(linkedTask.items) ? linkedTask.items : [];
  linkedTask.items = prevItems.filter((item) => item.note_id !== noteId);
  let taskCancelled = false;
  if (linkedTask.items.length === 0) {
    linkedTask.status = 'cancelled';
    linkedTask.text = '';
    linkedTask.cancelled_at = nowIso;
    taskCancelled = true;
  } else {
    linkedTask.text = formatNotesTaskSummary(linkedTask.items);
  }
  return { taskCancelled, tasksStore };
}

export async function updateNote(docPath, { id, text } = {}) {
  if (!id || typeof id !== 'string') fail('note_id', 'Note id is required');
  if (typeof text !== 'string' || !text.trim()) fail('note_text', 'Note text cannot be empty');
  const nextText = text.trim();
  return withDocLock(docPath, () => {
    const { file } = readDiskDoc(docPath);
    const store = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const note = store.notes.find((n) => n.id === id);
    if (!note) fail('note_missing', `Note not found: ${id}`);
    if (note.status === 'handled') {
      fail('note_state', 'Handled notes must be reopened before editing');
    }

    const nowIso = new Date().toISOString();
    if (note.status === 'submitted' && note.task_id) {
      const tasksStore = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
      const linkedTask = tasksStore.tasks.find((t) => t.id === note.task_id);
      if (linkedTask?.status === 'claimed') {
        return buildLockedNoteReceipt(note, linkedTask);
      }
      if (linkedTask && linkedTask.status !== 'pending') {
        fail('note_state', `Submitted note task is ${linkedTask.status} and cannot be edited directly`);
      }
      note.text = nextText;
      note.updated_at = nowIso;
      if (linkedTask?.status === 'pending') {
        const items = Array.isArray(linkedTask.items) ? linkedTask.items : [];
        for (const item of items) {
          if (item.note_id === note.id) item.text = nextText;
        }
        linkedTask.text = formatNotesTaskSummary(items);
        writeStore(tasksPathFor(file), tasksStore);
        writeStore(notesPathFor(file), store);
        return {
          ok: true,
          note,
          notes: store.notes,
          task_updated: true,
          task_id: linkedTask.id,
          task: linkedTask,
          tasks: tasksStore.tasks,
        };
      }
    }

    note.text = nextText;
    note.updated_at = nowIso;
    writeStore(notesPathFor(file), store);
    return { ok: true, note, notes: store.notes, task_updated: false };
  });
}

export async function deleteNote(docPath, { id } = {}) {
  if (!id) fail('note_id', 'Note id is required');
  return withDocLock(docPath, () => {
    const { file } = readDiskDoc(docPath);
    const store = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const idx = store.notes.findIndex((n) => n.id === id);
    if (idx === -1) fail('note_missing', `Note not found: ${id}`);
    const target = store.notes[idx];
    const nowIso = new Date().toISOString();

    let taskUpdated = false;
    let taskCancelled = false;
    let linkedTask = null;
    let tasksStore = null;
    if (target.status === 'submitted' && target.task_id) {
      tasksStore = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
      linkedTask = tasksStore.tasks.find((t) => t.id === target.task_id);
      if (linkedTask?.status === 'claimed') {
        return buildLockedNoteReceipt(target, linkedTask);
      }
      if (linkedTask?.status === 'pending') {
        ({ taskCancelled } = removeNoteFromPendingTask(tasksStore, linkedTask, target.id, nowIso));
        writeStore(tasksPathFor(file), tasksStore);
        taskUpdated = true;
      }
    }

    const [removed] = store.notes.splice(idx, 1);
    writeStore(notesPathFor(file), store);
    return {
      ok: true,
      deleted: removed,
      notes: store.notes,
      task_updated: taskUpdated,
      ...(taskUpdated ? { task_id: linkedTask.id, task_cancelled: taskCancelled, task: linkedTask, tasks: tasksStore.tasks } : {}),
    };
  });
}

export async function reopenNote(docPath, { id } = {}) {
  if (!id) fail('note_id', 'Note id is required');
  return withDocLock(docPath, () => {
    const { file } = readDiskDoc(docPath);
    const store = readStore(notesPathFor(file), NOTES_CONTRACT, file, 'notes');
    const note = store.notes.find((n) => n.id === id);
    if (!note) fail('note_missing', `Note not found: ${id}`);
    const nowIso = new Date().toISOString();
    const prevTaskId = note.task_id;

    let taskUpdated = false;
    let taskCancelled = false;
    let linkedTask = null;
    let tasksStore = null;
    if (note.status === 'submitted' && prevTaskId) {
      tasksStore = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
      linkedTask = tasksStore.tasks.find((t) => t.id === prevTaskId);
      if (linkedTask?.status === 'claimed') {
        return buildLockedNoteReceipt(note, linkedTask);
      }
      if (linkedTask?.status === 'pending') {
        ({ taskCancelled } = removeNoteFromPendingTask(tasksStore, linkedTask, note.id, nowIso));
        writeStore(tasksPathFor(file), tasksStore);
        taskUpdated = true;
      }
    }

    note.status = 'draft';
    note.task_id = null;
    note.updated_at = nowIso;
    writeStore(notesPathFor(file), store);
    return {
      ok: true,
      note,
      notes: store.notes,
      task_updated: taskUpdated,
      ...(taskUpdated ? { task_id: prevTaskId, task_cancelled: taskCancelled, task: linkedTask, tasks: tasksStore.tasks } : {}),
    };
  });
}

// ───────────── Unified Tasks (notes / flag_verify; legacy cmdk read-compatible) ─────────────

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
    const summaryText = formatNotesTaskSummary(items);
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
  const file = canonicalDocPath(docPath);
  const { store } = readStoreCached(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
  const filtered = status ? store.tasks.filter((t) => t.status === status) : store.tasks;
  return { ok: true, tasks: structuredClone(filtered) };
}

const UNBOUND_PLACEHOLDER_SESSION_RE = /^(?:local-\d+|planners-note\/.+)$/;

function normalizeSessionId(sessionId) {
  return (typeof sessionId === 'string' && sessionId.trim()) ? sessionId.trim() : null;
}

function normalizeTaskSessionId(sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid || UNBOUND_PLACEHOLDER_SESSION_RE.test(sid)) return null;
  return sid;
}

function activeLeaseSession(file) {
  const lease = readJsonSafe(leasePathFor(file), null);
  if (!lease || lease.status === 'superseded') return null;
  const sid = normalizeSessionId(lease.session_id);
  if (!sid) return null;
  return {
    sessionId: sid,
    bound: lease.require_token !== false && Boolean(lease.bind_token),
  };
}

/**
 * Pure eligibility predicate shared by `wait.mjs` lock-free pre-check and locked queue consumers:
 * - Unbound offline tasks (`!task.session_id` or unbound placeholder `local-<pid>` / `planners-note/<bucket>`)
 *   are ALWAYS eligible for adoption by any active session.
 * - Explicitly bound tasks are ONLY eligible when `sessionId` matches (or no session filter applies).
 */
export function isTaskEligibleForSession(task, sessionId = null) {
  if (!task || task.status !== 'pending') return false;
  const taskSid = normalizeTaskSessionId(task.session_id);
  const callerSid = normalizeSessionId(sessionId);
  if (!taskSid) return true;
  if (!callerSid) return true;
  return taskSid === callerSid;
}

export async function takeNextTask(docPath, { sessionId = null } = {}) {
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const explicitSid = normalizeSessionId(sessionId);
    const leaseInfo = explicitSid ? null : activeLeaseSession(file);
    const filterSid = explicitSid ?? (leaseInfo?.bound ? leaseInfo.sessionId : null);
    const adoptSid = explicitSid ?? (leaseInfo?.bound ? leaseInfo.sessionId : null);

    const pending = store.tasks
      .filter((t) => isTaskEligibleForSession(t, filterSid))
      .sort((a, b) => {
        const pa = a.priority === 'high' ? 0 : 1;
        const pb = b.priority === 'high' ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return String(a.created_at).localeCompare(String(b.created_at));
      });
    const next = pending[0];
    if (!next) return { ok: true, task: null };
    if (!normalizeTaskSessionId(next.session_id) && adoptSid) {
      next.session_id = adoptSid;
    }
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
    if (task.status === 'cancelled') fail('task_cancelled', `Task is cancelled: ${task_id}`);
    task.status = 'claimed';
    task.claimed_at = new Date().toISOString();
    writeStore(tasksPathFor(file), store);
    return { ok: true, task };
  });
}

export async function completeTask(docPath, { task_id, summary = null, dismiss_flags = false, dismiss = null } = {}) {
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

    const explicitDismiss = normalizeDismissIds(dismiss);
    const autoDismiss = (dismiss_flags && task.kind === 'flag_verify' && Array.isArray(task.items))
      ? task.items.map((it) => (typeof it?.suggestion_id === 'string' ? it.suggestion_id.trim() : '')).filter(Boolean)
      : [];
    const idsToDismiss = [...new Set([...explicitDismiss, ...autoDismiss])];
    let dismissed = [];
    if (idsToDismiss.length > 0) {
      const suggestionsStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
      dismissed = dismissFlagsInStore(suggestionsStore, idsToDismiss, nowIso);
      writeStore(suggestionsPathFor(file), suggestionsStore);
    }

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

    return {
      ok: true,
      task,
      ...(dismissed.length > 0 ? { dismissed, suggestions_mutated: true } : {}),
    };
  });
}

/**
 * Used by event-driven `wait` to consume & ack a pending task without claiming/mutating status yet.
 * Unbound offline tasks (`session_id: null`) are unconditionally adopted by the active waiter session
 * regardless of creation timestamp (fixes CE-12 starvation); tasks explicitly bound to another session
 * remain strictly isolated.
 */
export async function consumePendingWaiterTask(docPath, { sessionId = null } = {}) {
  return withDocLock(docPath, () => {
    const file = canonicalDocPath(docPath);
    const store = readStore(tasksPathFor(file), TASKS_CONTRACT, file, 'tasks');
    const callerSid = normalizeSessionId(sessionId);
    const pending = store.tasks
      .filter((t) => !t.acked_by_waiter && isTaskEligibleForSession(t, callerSid))
      .sort((a, b) => {
        const pa = a.priority === 'high' ? 0 : 1;
        const pb = b.priority === 'high' ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return String(a.created_at).localeCompare(String(b.created_at));
      });
    const task = pending[0];
    if (!task) return null;
    if (!normalizeTaskSessionId(task.session_id) && callerSid) {
      task.session_id = callerSid;
    }
    task.acked_by_waiter = true;
    writeStore(tasksPathFor(file), store);
    return task;
  });
}
