/**
 * Document Sync & Baseline Store:
 *   - Document snapshot opening (`openDocumentSnapshot`)
 *   - CAS baseline ring (`baseline.json`) & `head.json` synchronization (`syncSidecarHead`)
 *   - Block-level 3-way merge (`syncDocument`: `baseline_missing`, `compare`, `force`, atomic `suggestion_ops`)
 *   - Version history restoration (`restoreHistoryVersion`)
 */
import { atomicWrite, sha256, withDocLock } from './doc-io.mjs';
import { compareDocuments, mergeDocuments } from './doc-merge.mjs';
import { resolveExactAnchor } from './sidecar-anchor.mjs';
import { archiveVersion, readVersion } from './history.mjs';
import { parseDocument, wordCountOf } from './markdown.mjs';
import {
  BASELINE_CONTRACT,
  HEAD_CONTRACT,
  MAX_BASELINE_RING,
  baselinePathFor,
  fail,
  headPathFor,
  isBaselineUpToDateCached,
  lookupBaselineRaw,
  readBaselineData,
  readDiskDoc,
  readParsedDocCached,
  readStore,
  recordBaselineUnlocked,
  writeHeadUnlocked,
  writeStore,
} from './sidecar-store.mjs';
import {
  SUGGESTIONS_CONTRACT,
  appendConflictSuggestionsUnlocked,
  applySuggestionOpsUnlocked,
  getResolvedSuggestionsCached,
  normalizeSuggestionOps,
  resolveSuggestionsList,
  suggestionsPathFor,
  validateSuggestionOps,
} from './suggestions-store.mjs';
import { readCollabSnapshotCached } from './collab-queue.mjs';

export {
  BASELINE_CONTRACT,
  HEAD_CONTRACT,
  MAX_BASELINE_RING,
  baselinePathFor,
  headPathFor,
};

export async function syncSidecarHead(docPath, { source = 'surface', force = false } = {}) {
  return withDocLock(docPath, () => {
    const { file, raw, sha256: digest } = readDiskDoc(docPath);
    recordBaselineUnlocked(file, raw, source);
    return writeHeadUnlocked(file, { sha256: digest, source, force });
  });
}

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
  const { notes, tasks } = readCollabSnapshotCached(finalDoc.file);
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
    notes,
    tasks,
  };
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
  checkLease = null,
) {
  if (typeof content !== 'string') fail('sync_request', 'sync requires string content');
  const normalizedOps = normalizeSuggestionOps(suggestion_ops);
  const baseSha = base_sha256 ?? base_sha ?? null;
  const forceOverwrite = Boolean(force);
  const compareMode = Boolean(compare) && !forceOverwrite;

  return withDocLock(docPath, () => {
    checkLease?.();
    const { file, raw: diskRaw, sha256: diskSha } = readDiskDoc(docPath);

    if (compareMode) {
      const suggestionsStore = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
      recordBaselineUnlocked(file, diskRaw, 'sync_compare');
      writeHeadUnlocked(file, { sha256: diskSha, source: 'sync_compare' });
      const finalParsed = parseDocument(diskRaw);
      const { conflicts: rawConflicts } = compareDocuments({ diskRaw, editorRaw: content });
      const createdSuggestions = appendConflictSuggestionsUnlocked(suggestionsStore, diskRaw, finalParsed, rawConflicts);
      const suggestionsMutated = createdSuggestions.length > 0;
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
      validateSuggestionOps(suggestionsStore, normalizedOps, file);
      // Rendering a decision and acquiring this lock are separate events.
      // Never commit the old projection over a new proposal with the same ID.
      const latest = new Map(suggestionsStore.suggestions.map(s => [s.id, s]));
      let diskParsed;
      const changed = normalizedOps.some(op => {
        const current = latest.get(op.id);
        const guarded = op.expected_updated_at !== undefined;
        if (guarded && (baseSha !== diskSha || current?.status !== 'pending'
            || current.updated_at !== op.expected_updated_at)) return true;
        if (op.status !== 'accepted' || (!guarded && !current?.anchor?.occurrences)) return false;
        diskParsed ??= parseDocument(diskRaw);
        return resolveExactAnchor(diskRaw, current.anchor, diskParsed).status !== 'resolved';
      });
      if (changed) {
        return {
          ok: false, code: 'review_changed', error: '修订或原文已更新，本次裁决未写入。',
          disk_content: diskRaw, disk_sha: diskSha, disk_summary: summarizeVersion(diskRaw),
          editor_summary: summarizeVersion(content),
        };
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
    const createdSuggestions = merged.conflicts.length > 0
      ? appendConflictSuggestionsUnlocked(suggestionsStore, merged.content, finalParsed, merged.conflicts)
      : [];
    let suggestionsMutated = createdSuggestions.length > 0;

    let appliedSuggestionOps = [];
    if (normalizedOps.length > 0) {
      const opResult = applySuggestionOpsUnlocked(
        suggestionsStore,
        normalizedOps,
        merged.content,
        finalParsed,
        new Date().toISOString(),
      );
      appliedSuggestionOps = opResult.applied;
      if (opResult.mutated) suggestionsMutated = true;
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

export async function restoreHistoryVersion(docPath, { id } = {}, checkLease = null) {
  if (!id) fail('history_request', 'restore requires id');
  return withDocLock(docPath, async () => {
    checkLease?.();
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
      sha256: targetSha,
      blocks: parsed.blocks,
      outline: parsed.outline,
      word_count: wordCountOf(target.raw),
      suggestions: resolveSuggestionsList(target.raw, parsed, suggestionsStore.suggestions),
    };
  });
}
