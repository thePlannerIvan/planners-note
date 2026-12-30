/**
 * Suggestions Store (`suggestions.json`):
 *   - Sidecar review queue persistence (`replace` / `flag`)
 *   - Strict deterministic write-time anchor resolution (zero `stale` written on push)
 *   - Partial-success batching & compact receipts with inline `resolved`
 *   - Read-time 3-tier sidecar anchor re-resolution (stat-cached)
 *   - `pushSuggestions`, `dismissFlags`, `listSuggestions`, `decideSuggestion`, `acceptAllSuggestions`
 *   - Enforces post-write JSON artifact integrity and pure disk `.md` invariance internally
 */
import { join } from 'node:path';
import { assertWrittenArtifact, sha256, stateDirFor, withDocLock } from './doc-io.mjs';
import { activeFlagTasks, isReviewable, overlappingIds } from './review-scope.mjs';
import { linkRevision, recordFlagResult } from './flag-results.mjs';
import { readLeaseUnlocked } from './lease.mjs';
import { readQueueStore } from './queue-store.mjs';
import { parseDocument } from './markdown.mjs';
import { captureExactAnchor, resolveExactAnchor } from './sidecar-anchor.mjs';
import {
  assertPureDiskDocUnchanged,
  commitDiskMutationUnlocked,
  fail,
  genId,
  normalizeAnchorInput,
  readDiskDoc,
  readParsedDocCached,
  readStore,
  readStoreCached,
  touchSmallLru,
  writeStore,
} from './sidecar-store.mjs';

export const SUGGESTIONS_CONTRACT = 'planners-note-suggestions/1';
export const KERNEL_CONFLICT_SOURCE = 'external';
const DEFAULT_SUGGESTION_SOURCE = 'agent';
const MAX_SOURCE_LENGTH = 64;
const MAX_AMBIGUOUS_CANDIDATES = 10;
const CANDIDATE_CONTEXT_PAD = 24;
const CANDIDATE_MATCH_PREVIEW_MAX = 60;

const VALID_KINDS = new Set(['replace', 'flag']);
const VALID_SEVERITIES = new Set(['high', 'medium', 'low', null]);
const VALID_SUGGESTION_OP_STATUSES = new Set(['accepted', 'rejected', 'pending', 'checked', 'dismissed']);
const ALLOWED_TOP_KEYS = new Set(['suggestions', 'dismiss', 'unresolved']);
const ALLOWED_ITEM_KEYS = new Set([
  'exact', 'replacement', 'kind', 'reason', 'detail', 'source', 'severity',
  'nth', 'prefix', 'suffix', 'headingPath', 'id', 'task_id', 'flag_id', 'from', 'to',
]);
const NON_PRINTABLE_SOURCE_RE = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;

export const suggestionsPathFor = (docPath) => join(stateDirFor(docPath), 'suggestions.json');

const resolvedSuggestionsCache = new Map();

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function validateSourceTag(rawSource, { allowReserved = false } = {}) {
  if (rawSource === undefined) {
    return { ok: true, value: DEFAULT_SUGGESTION_SOURCE };
  }
  if (typeof rawSource !== 'string') {
    return {
      ok: false,
      code: 'suggest_source',
      message: `Invalid suggestion source: ${JSON.stringify(rawSource)} (expected 1-${MAX_SOURCE_LENGTH} printable chars)`,
    };
  }
  const trimmed = rawSource.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_SOURCE_LENGTH) {
    return {
      ok: false,
      code: 'suggest_source',
      message: `Invalid suggestion source length (${trimmed.length}); expected 1-${MAX_SOURCE_LENGTH} trimmed printable chars`,
    };
  }
  if (NON_PRINTABLE_SOURCE_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'suggest_source',
      message: 'Suggestion source must contain only printable characters',
    };
  }
  if (!allowReserved && trimmed === KERNEL_CONFLICT_SOURCE) {
    return {
      ok: false,
      code: 'suggest_source',
      message: `Suggestion source "${KERNEL_CONFLICT_SOURCE}" is reserved for kernel merge/compare conflicts`,
    };
  }
  return { ok: true, value: trimmed };
}

function findAllLiteralIndices(haystack, needle) {
  if (!needle) return [];
  const out = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, pos);
    if (found === -1) break;
    out.push(found);
    pos = found + 1;
  }
  return out;
}

function computeLineStarts(raw) {
  const starts = [0];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function formatCandidateContext(rawDoc, from, to) {
  const rawPre = rawDoc.slice(Math.max(0, from - CANDIDATE_CONTEXT_PAD), from);
  const rawMatch = rawDoc.slice(from, to);
  const rawSuf = rawDoc.slice(to, Math.min(rawDoc.length, to + CANDIDATE_CONTEXT_PAD));
  const leadEllipsis = from > CANDIDATE_CONTEXT_PAD ? '...' : '';
  const trailEllipsis = to + CANDIDATE_CONTEXT_PAD < rawDoc.length ? '...' : '';
  const compactMatch = rawMatch.length > CANDIDATE_MATCH_PREVIEW_MAX
    ? `${rawMatch.slice(0, CANDIDATE_MATCH_PREVIEW_MAX - 3)}...`
    : rawMatch;
  return `${leadEllipsis}${rawPre}${compactMatch}${rawSuf}${trailEllipsis}`.replace(/\r?\n/g, ' ');
}

function blockHeadingPathAt(parsedDoc, from, to) {
  let block = parsedDoc.blocks.find((b) => from >= b.from && from <= b.to);
  if (!block) block = parsedDoc.blocks.find((b) => to >= b.from && to <= b.to);
  return Array.isArray(block?.headingPath) ? block.headingPath : [];
}

function headingPathsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function headingPathSuffixMatches(blockPath, targetPath) {
  if (!Array.isArray(targetPath) || targetPath.length === 0) return true;
  if (!Array.isArray(blockPath) || blockPath.length < targetPath.length) return false;
  const offset = blockPath.length - targetPath.length;
  for (let i = 0; i < targetPath.length; i += 1) {
    if (blockPath[offset + i] !== targetPath[i]) return false;
  }
  return true;
}

function resolveWriteTimePosition(rawDoc, parsedDoc, lineStarts, item, kind) {
  const hasFrom = item.from !== undefined && item.from !== null;
  const hasTo = item.to !== undefined && item.to !== null;

  if (hasFrom || hasTo) {
    if (!hasFrom || !hasTo) {
      return { ok: false, code: 'suggestion_anchor', message: 'Both integer from and to offsets must be provided together' };
    }
    const { from, to } = item;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to > rawDoc.length) {
      return {
        ok: false,
        code: 'suggestion_anchor',
        message: `Invalid offsets [from=${from}, to=${to}] for document length ${rawDoc.length}`,
      };
    }
    if (item.exact !== undefined) {
      if (typeof item.exact !== 'string') {
        return { ok: false, code: 'suggestion_anchor', message: 'exact must be a string' };
      }
      if (rawDoc.slice(from, to) !== item.exact) {
        return {
          ok: false,
          code: 'anchor_not_found',
          exact: item.exact,
          match_count: 0,
          message: `Document slice [${from}, ${to}] does not match exact`,
        };
      }
    }
    if (kind === 'flag' && from === to) {
      return { ok: false, code: 'suggestion_anchor', message: 'flag suggestion requires a non-empty target span' };
    }
    return { ok: true, from, to };
  }

  if (typeof item.exact !== 'string') {
    return { ok: false, code: 'suggestion_anchor', message: 'Suggestion item requires string exact' };
  }
  const exact = item.exact;

  let prefix = '';
  if (item.prefix !== undefined && item.prefix !== null) {
    if (typeof item.prefix !== 'string') {
      return { ok: false, code: 'suggestion_anchor', exact, message: 'prefix must be a string' };
    }
    prefix = item.prefix;
  }

  let suffix = '';
  if (item.suffix !== undefined && item.suffix !== null) {
    if (typeof item.suffix !== 'string') {
      return { ok: false, code: 'suggestion_anchor', exact, message: 'suffix must be a string' };
    }
    suffix = item.suffix;
  }

  let headingPath = null;
  if (item.headingPath !== undefined && item.headingPath !== null) {
    if (!Array.isArray(item.headingPath) || item.headingPath.some((h) => typeof h !== 'string')) {
      return { ok: false, code: 'suggestion_anchor', exact, message: 'headingPath must be an array of strings' };
    }
    headingPath = item.headingPath;
  }

  const hasNth = item.nth !== undefined && item.nth !== null;
  const nth = hasNth ? item.nth : null;
  if (hasNth && (typeof nth !== 'number' || !Number.isInteger(nth))) {
    return {
      ok: false,
      code: 'anchor_nth_out_of_range',
      exact,
      nth,
      message: `nth must be a non-negative integer (got ${JSON.stringify(nth)})`,
    };
  }

  let allMatches;
  if (exact === '') {
    if (kind === 'flag') {
      return { ok: false, code: 'suggestion_anchor', exact, message: 'flag suggestion requires non-empty exact' };
    }
    if (prefix.length === 0 && suffix.length === 0) {
      return { ok: false, code: 'suggestion_anchor', exact, message: 'Empty exact requires non-empty prefix or suffix' };
    }
    const combined = `${prefix}${suffix}`;
    allMatches = findAllLiteralIndices(rawDoc, combined).map((idx, i) => ({
      nth: i,
      from: idx + prefix.length,
      to: idx + prefix.length,
    }));
  } else {
    allMatches = findAllLiteralIndices(rawDoc, exact).map((pos, i) => ({
      nth: i,
      from: pos,
      to: pos + exact.length,
    }));
  }

  if (allMatches.length === 0) {
    return {
      ok: false,
      code: 'anchor_not_found',
      exact,
      match_count: 0,
      message: 'Anchor text not found in document',
    };
  }

  if (hasNth) {
    if (nth < 0 || nth >= allMatches.length) {
      return {
        ok: false,
        code: 'anchor_nth_out_of_range',
        exact,
        nth,
        match_count: allMatches.length,
        message: `nth (${nth}) is out of range for ${allMatches.length} match(es)`,
      };
    }
    const cand = allMatches[nth];
    if (exact !== '' && prefix && !rawDoc.slice(0, cand.from).endsWith(prefix)) {
      return {
        ok: false,
        code: 'anchor_not_found',
        exact,
        nth,
        match_count: 0,
        message: `Occurrence nth=${nth} does not match specified prefix`,
      };
    }
    if (exact !== '' && suffix && !rawDoc.slice(cand.to).startsWith(suffix)) {
      return {
        ok: false,
        code: 'anchor_not_found',
        exact,
        nth,
        match_count: 0,
        message: `Occurrence nth=${nth} does not match specified suffix`,
      };
    }
    if (headingPath && headingPath.length > 0) {
      const candPath = blockHeadingPathAt(parsedDoc, cand.from, cand.to);
      if (!headingPathSuffixMatches(candPath, headingPath)) {
        return {
          ok: false,
          code: 'anchor_not_found',
          exact,
          nth,
          match_count: 0,
          message: `Occurrence nth=${nth} does not match specified headingPath`,
        };
      }
    }
    return { ok: true, from: cand.from, to: cand.to };
  }

  let filtered = allMatches;
  if (exact !== '' && prefix) {
    filtered = filtered.filter((c) => rawDoc.slice(0, c.from).endsWith(prefix));
  }
  if (exact !== '' && suffix) {
    filtered = filtered.filter((c) => rawDoc.slice(c.to).startsWith(suffix));
  }
  if (headingPath && headingPath.length > 0) {
    const exactHeadingHits = filtered.filter((c) => headingPathsEqual(blockHeadingPathAt(parsedDoc, c.from, c.to), headingPath));
    filtered = exactHeadingHits.length > 0
      ? exactHeadingHits
      : filtered.filter((c) => headingPathSuffixMatches(blockHeadingPathAt(parsedDoc, c.from, c.to), headingPath));
  }

  if (filtered.length === 0) {
    return {
      ok: false,
      code: 'anchor_not_found',
      exact,
      match_count: 0,
      message: 'No occurrence matched exact with the specified prefix/suffix/headingPath',
    };
  }

  if (filtered.length === 1) {
    return { ok: true, from: filtered[0].from, to: filtered[0].to };
  }

  return {
    ok: false,
    code: 'anchor_ambiguous',
    exact,
    match_count: filtered.length,
    candidates: filtered.slice(0, MAX_AMBIGUOUS_CANDIDATES).map((c) => ({
      nth: c.nth,
      line: lineNumberAt(lineStarts, c.from),
      context: formatCandidateContext(rawDoc, c.from, c.to),
    })),
    message: `Anchor matched ${filtered.length} locations; disambiguate with nth, prefix, suffix, or headingPath`,
  };
}

function makeRejectedItem(index, rawItem, failure) {
  const id = (isPlainObject(rawItem) && typeof rawItem.id === 'string' && rawItem.id.trim())
    ? rawItem.id.trim()
    : null;
  const exact = failure.exact !== undefined
    ? failure.exact
    : (isPlainObject(rawItem) && typeof rawItem.exact === 'string' ? rawItem.exact : undefined);
  return {
    index,
    id,
    code: failure.code,
    ...(typeof rawItem?.flag_id === 'string' ? { flag_id: rawItem.flag_id, task_id: rawItem.task_id } : {}),
    ...(exact !== undefined ? { exact } : {}),
    ...(failure.nth !== undefined ? { nth: failure.nth } : {}),
    ...(failure.match_count !== undefined ? { match_count: failure.match_count } : {}),
    ...(failure.candidates !== undefined ? { candidates: failure.candidates } : {}),
    message: failure.message,
  };
}

function validateAndBuildSuggestion(rawDoc, parsedDoc, lineStarts, rawItem, index, nowIso) {
  if (!isPlainObject(rawItem)) {
    return { ok: false, rejected: makeRejectedItem(index, rawItem, { code: 'suggest_shape', message: 'Suggestion item must be an object' }) };
  }
  for (const key of Object.keys(rawItem)) {
    if (rawItem[key] === undefined) continue;
    if (key === 'anchor') {
      return {
        ok: false,
        rejected: makeRejectedItem(index, rawItem, {
          code: 'suggestion_anchor',
          message: 'Nested anchor wrapper is retired; pass top-level exact (and optional prefix/suffix/headingPath/nth)',
        }),
      };
    }
    if (!ALLOWED_ITEM_KEYS.has(key)) {
      return {
        ok: false,
        rejected: makeRejectedItem(index, rawItem, {
          code: 'suggest_shape',
          message: `Unsupported suggestion field "${key}"; expected canonical fields (${[...ALLOWED_ITEM_KEYS].join(', ')})`,
        }),
      };
    }
  }

  let explicitId = null;
  if (rawItem.id !== undefined && rawItem.id !== null) {
    if (typeof rawItem.id !== 'string' || !rawItem.id.trim()) {
      return { ok: false, rejected: makeRejectedItem(index, rawItem, { code: 'suggest_shape', message: 'id must be a non-empty string' }) };
    }
    explicitId = rawItem.id.trim();
  }

  let kind = rawItem.kind;
  if (kind === undefined) {
    if (typeof rawItem.replacement === 'string') {
      kind = 'replace';
    } else if (rawItem.replacement === undefined || rawItem.replacement === null) {
      return {
        ok: false,
        rejected: makeRejectedItem(index, rawItem, {
          code: 'suggest_kind',
          message: 'Suggestion item must specify kind ("replace" | "flag") or string replacement',
        }),
      };
    } else {
      return {
        ok: false,
        rejected: makeRejectedItem(index, rawItem, {
          code: 'suggest_replacement',
          message: 'replace suggestion requires string replacement',
        }),
      };
    }
  } else if (!VALID_KINDS.has(kind)) {
    return {
      ok: false,
      rejected: makeRejectedItem(index, rawItem, {
        code: 'suggest_kind',
        message: `Invalid suggestion kind: ${JSON.stringify(kind)}`,
      }),
    };
  }

  if (kind === 'replace' && typeof rawItem.replacement !== 'string') {
    return {
      ok: false,
      rejected: makeRejectedItem(index, rawItem, {
        code: 'suggest_replacement',
        message: 'replace suggestion requires string replacement',
      }),
    };
  }
  if (kind === 'flag' && rawItem.replacement !== undefined && rawItem.replacement !== null) {
    return {
      ok: false,
      rejected: makeRejectedItem(index, rawItem, {
        code: 'suggest_replacement',
        message: 'flag suggestion must not specify non-null replacement',
      }),
    };
  }

  const srcRes = validateSourceTag(rawItem.source, { allowReserved: false });
  if (!srcRes.ok) {
    return { ok: false, rejected: makeRejectedItem(index, rawItem, srcRes) };
  }

  const severity = rawItem.severity === undefined ? null : rawItem.severity;
  if (!VALID_SEVERITIES.has(severity)) {
    return {
      ok: false,
      rejected: makeRejectedItem(index, rawItem, {
        code: 'suggest_severity',
        message: `Invalid severity: ${JSON.stringify(severity)}`,
      }),
    };
  }

  let reason = '';
  if (rawItem.reason !== undefined && rawItem.reason !== null) {
    if (typeof rawItem.reason !== 'string') {
      return { ok: false, rejected: makeRejectedItem(index, rawItem, { code: 'suggest_shape', message: 'reason must be a string' }) };
    }
    reason = rawItem.reason;
  }

  let detail = '';
  if (rawItem.detail !== undefined && rawItem.detail !== null) {
    if (typeof rawItem.detail !== 'string') {
      return { ok: false, rejected: makeRejectedItem(index, rawItem, { code: 'suggest_shape', message: 'detail must be a string' }) };
    }
    detail = rawItem.detail;
  }

  let taskId = null;
  if (rawItem.task_id !== undefined && rawItem.task_id !== null) {
    if (typeof rawItem.task_id !== 'string') {
      return { ok: false, rejected: makeRejectedItem(index, rawItem, { code: 'suggest_shape', message: 'task_id must be a string' }) };
    }
    taskId = rawItem.task_id;
  }

  const posRes = resolveWriteTimePosition(rawDoc, parsedDoc, lineStarts, rawItem, kind);
  if (!posRes.ok) {
    return { ok: false, rejected: makeRejectedItem(index, rawItem, posRes) };
  }

  const anchor = captureExactAnchor(rawDoc, posRes.from, posRes.to, parsedDoc);
  const record = {
    id: explicitId ?? genId('s'),
    kind,
    source: srcRes.value,
    anchor,
    replacement: kind === 'replace' ? rawItem.replacement : null,
    reason,
    detail,
    severity,
    status: 'pending',
    task_id: taskId,
    created_at: nowIso,
    updated_at: nowIso,
  };
  return {
    ok: true,
    explicitId,
    record,
    resolved: {
      status: 'resolved',
      from: posRes.from,
      to: posRes.to,
      tier: 1,
      confidence: 1,
    },
  };
}


function buildKernelConflictRecord(rawDoc, parsedDoc, conflict, nowIso) {
  const anchor = normalizeAnchorInput(rawDoc, parsedDoc, conflict.anchor, conflict.from ?? null, conflict.to ?? null);
  const resolved = resolveExactAnchor(rawDoc, anchor, parsedDoc);
  return {
    id: typeof conflict.id === 'string' && conflict.id.trim() ? conflict.id.trim() : genId('s'),
    kind: 'replace',
    source: KERNEL_CONFLICT_SOURCE,
    anchor,
    replacement: typeof conflict.replacement === 'string' ? conflict.replacement : '',
    reason: typeof conflict.reason === 'string' ? conflict.reason : '',
    detail: typeof conflict.detail === 'string' ? conflict.detail : '',
    severity: VALID_SEVERITIES.has(conflict.severity) ? conflict.severity : 'high',
    status: resolved.status === 'resolved' ? 'pending' : 'stale',
    task_id: null,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

export function resolveSuggestionsList(rawDoc, parsedDoc, suggestions) {
  return suggestions.map((s) => {
    const active = s.status === 'pending' || s.status === 'checked' || s.status === 'stale';
    const resolved = active ? resolveExactAnchor(rawDoc, s.anchor, parsedDoc) : { status: s.status, from: null, to: null, tier: 0, confidence: 0 };
    const effectiveStatus = (s.status === 'pending' || s.status === 'stale')
      ? (resolved.status === 'resolved' ? 'pending' : 'stale')
      : (s.status === 'checked' && resolved.status === 'stale' ? 'stale' : s.status);
    return {
      ...s,
      detail: typeof s.detail === 'string' ? s.detail : '',
      status: effectiveStatus,
      resolved,
    };
  });
}

export function getResolvedSuggestionsCached(docEntry) {
  const { sig: storeSig, store } = readStoreCached(
    suggestionsPathFor(docEntry.file),
    SUGGESTIONS_CONTRACT,
    docEntry.file,
    'suggestions',
  );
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

export function normalizeSuggestionOps(suggestionOps) {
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
    return { id: op.id.trim(), status: op.status, expected_updated_at: op.expected_updated_at };
  });
}

function requireUnlockedFlag(active, id) {
  if (active.has(id)) fail('flag_locked', '该存疑已交给对话跟进，请先撤回或结束任务');
}

export function validateSuggestionOps(store, normalizedOps, file) {
  let active;
  for (const op of normalizedOps) {
    const target = store.suggestions.find((s) => s.id === op.id);
    if (!target) continue;
    if (target.kind === 'flag' && op.status !== target.status) {
      active ??= activeFlagTasks(readQueueStore(file).tasks);
      requireUnlockedFlag(active, target.id);
      if (target.status === 'dismissed') fail('review_changed', '该存疑已清除，请刷新后重试');
    }
    if (op.status === 'accepted' && target.kind !== 'replace') {
      fail('suggest_kind', 'Only replace suggestions can be accepted as text edits');
    }
    if (op.status === 'checked' && target.kind !== 'flag') {
      fail('suggest_kind', 'Only flag suggestions can be marked checked');
    }
  }
}

export function appendConflictSuggestionsUnlocked(store, rawDoc, parsedDoc, rawConflicts) {
  const nowIso = new Date().toISOString();
  const created = [];
  for (const conflict of rawConflicts) {
    const rec = buildKernelConflictRecord(rawDoc, parsedDoc, conflict, nowIso);
    store.suggestions.push(rec);
    created.push(rec);
  }
  return created;
}

export function applySuggestionOpsUnlocked(store, normalizedOps, mergedRaw, finalParsed, nowIso) {
  const applied = [];
  let mutated = false;
  for (const op of normalizedOps) {
    const target = store.suggestions.find((s) => s.id === op.id);
    if (!target) continue;
    let nextStatus = op.status;
    if (op.status === 'pending') {
      const res = resolveExactAnchor(mergedRaw, target.anchor, finalParsed);
      nextStatus = res.status === 'resolved' ? 'pending' : 'stale';
    }
    if (target.status !== nextStatus) {
      target.status = nextStatus;
      target.updated_at = nowIso;
      mutated = true;
    }
    applied.push({ id: target.id, status: target.status });
  }
  return { applied, mutated };
}

function normalizeTopLevelPayload(input) {
  if (Array.isArray(input)) {
    return { items: input, dismissList: [] };
  }
  if (!isPlainObject(input)) {
    fail('suggest_shape', 'Invalid suggestions payload; expected array [...] or { suggestions?: [...], dismiss?: [...], unresolved?: [...] }');
  }
  const keys = Object.keys(input).filter((k) => input[k] !== undefined);
  for (const key of keys) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      fail('suggest_shape', `Unsupported top-level key "${key}"; expected array [...] or { suggestions?: [...], dismiss?: [...], unresolved?: [...] }`);
    }
  }
  if (!('suggestions' in input) && !('dismiss' in input) && !('unresolved' in input)) {
    fail('suggest_shape', 'Payload must be an array [...] or { suggestions?: [...], dismiss?: [...], unresolved?: [...] }');
  }
  if (input.suggestions !== undefined && !Array.isArray(input.suggestions)) {
    fail('suggest_shape', 'suggestions must be an array');
  }
  if (input.dismiss !== undefined && !Array.isArray(input.dismiss)) {
    fail('suggest_shape', 'dismiss must be an array of flag ids');
  }
  if (input.unresolved !== undefined && !Array.isArray(input.unresolved)) {
    fail('suggest_shape', 'unresolved must be an array');
  }
  return {
    unresolved: input.unresolved ?? [],
    items: input.suggestions ?? [],
    dismissList: input.dismiss ?? [],
  };
}

export async function pushSuggestions(docPath, input) {
  const { items, dismissList, unresolved = [] } = normalizeTopLevelPayload(input);

  return withDocLock(docPath, () => {
    const { file, raw, sha256: beforeSha } = readDiskDoc(docPath);
    const parsed = parseDocument(raw);
    const lineStarts = computeLineStarts(raw);
    const suggestionsFile = suggestionsPathFor(file);
    const store = readStore(suggestionsFile, SUGGESTIONS_CONTRACT, file, 'suggestions');
    const nowIso = new Date().toISOString();

    const added = [];
    const dismissed = [];
    const flagResults = [];
    let queue, lease, active;
    const context = {
      raw, parsed, suggestions: store.suggestions, newRevisions: new Set(),
      linkedRequests: new Set(items.map(item => item?.flag_id).filter(Boolean)),
      get tasks() { return (queue ??= readQueueStore(file)).tasks; },
      get lease() { return lease ??= readLeaseUnlocked(file); },
    };
    const rejected = [];

    for (let i = 0; i < items.length; i += 1) {
      const rawItem = items[i];
      const res = validateAndBuildSuggestion(raw, parsed, lineStarts, rawItem, i, nowIso);
      if (!res.ok) {
        rejected.push(res.rejected);
        continue;
      }
      const { explicitId, record, resolved } = res;
      if (rawItem.flag_id !== undefined) {
        const link = linkRevision(context, rawItem.flag_id, res);
        if (link?.code) {
          rejected.push(makeRejectedItem(i, rawItem, link));
          continue;
        }
        if (link?.existing) {
          if (!added.some(s => s.id === link.existing.id)) added.push(link.existing);
          continue;
        }
      }
      if (explicitId) {
        const existingIdx = store.suggestions.findIndex((s) => s.id === record.id);
        if (existingIdx !== -1) {
          const existing = store.suggestions[existingIdx];
          if (existing.kind === 'flag' && (active ??= activeFlagTasks(context.tasks)).has(existing.id)) {
            rejected.push(makeRejectedItem(i, rawItem, { code: 'flag_locked', message: '该存疑已交给对话跟进，请先撤回或结束任务' }));
            continue;
          }
          if (existing.flag_id || existing.flag_results || store.suggestions.some(s => s.flag_id === record.id)) {
            rejected.push(makeRejectedItem(i, rawItem, { code: 'flag_conflict', message: 'Cannot overwrite a linked flag or revision' }));
            continue;
          }
          record.created_at = existing.created_at ?? record.created_at;
          record.updated_at = new Date(Math.max(Date.now(), (Date.parse(existing.updated_at) || 0) + 1)).toISOString();
          store.suggestions[existingIdx] = record;
        } else {
          store.suggestions.push(record);
        }
        const addedIdx = added.findIndex((a) => a.id === record.id);
        const receiptItem = { ...record, resolved };
        if (addedIdx !== -1) added[addedIdx] = receiptItem;
        else added.push(receiptItem);
      } else {
        store.suggestions.push(record);
        added.push({ ...record, resolved });
      }
    }

    const saveResult = (target, entry, index) => {
      const result = recordFlagResult(context, entry, target, nowIso);
      if (result.code) {
        rejected.push({ target, index, id: entry?.flag_id, ...result });
        return;
      }
      if (!flagResults.includes(result)) flagResults.push(result);
      if (target === 'dismiss' && !dismissed.includes(result.flag_id)) dismissed.push(result.flag_id);
    };
    unresolved.forEach((entry, index) => saveResult('unresolved', entry, index));
    for (let j = 0; j < dismissList.length; j += 1) {
      const rawId = dismissList[j];
      if (isPlainObject(rawId)) {
        saveResult('dismiss', rawId, j);
        continue;
      }
      if (typeof rawId !== 'string' || !rawId.trim()) {
        rejected.push({
          target: 'dismiss',
          index: j,
          id: typeof rawId === 'string' ? rawId : null,
          code: 'suggest_request',
          message: 'dismiss entries must be non-empty strings',
        });
        continue;
      }
      const parts = rawId.split(',').map((p) => p.trim());
      if (parts.some((p) => !p)) {
        rejected.push({
          target: 'dismiss',
          index: j,
          id: rawId,
          code: 'suggest_request',
          message: 'dismiss entries must be non-empty flag ids',
        });
        continue;
      }
      for (const id of parts) {
        const target = store.suggestions.find((s) => s.id === id);
        if (!target) {
          rejected.push({
            target: 'dismiss',
            index: j,
            id,
            code: 'suggest_missing',
            message: `Suggestion not found: ${id}`,
          });
          continue;
        }
        if (target.kind !== 'flag') {
          rejected.push({
            target: 'dismiss',
            index: j,
            id,
            code: 'suggest_kind',
            message: 'Only flag suggestions can be dismissed',
          });
          continue;
        }
        if (context.linkedRequests.has(id)) {
          rejected.push({ target: 'dismiss', index: j, id, code: 'flag_revision', message: 'Wait for the revision receipt before dismissing this flag' });
          continue;
        }
        delete target.dismissed_from;
        target.status = 'dismissed';
        target.updated_at = nowIso;
        if (!dismissed.includes(id)) dismissed.push(id);
      }
    }

    const committedCount = added.length + dismissed.length + flagResults.length;
    if (committedCount > 0) {
      writeStore(suggestionsFile, store);
      // Internally enforce post-write JSON integrity and pure disk `.md` invariance
      assertWrittenArtifact(suggestionsFile, { format: 'json' });
      assertPureDiskDocUnchanged(file, raw, beforeSha);
    }

    if (rejected.length === 0) {
      return {
        ok: true,
        status: 'ok',
        partial: false,
        added,
        dismissed,
        ...(flagResults.length ? { flag_results: flagResults } : {}),
        rejected: [],
      };
    }
    if (committedCount > 0) {
      return {
        ok: false,
        status: 'partial',
        partial: true,
        added,
        dismissed,
        ...(flagResults.length ? { flag_results: flagResults } : {}),
        rejected,
      };
    }
    return {
      ok: false,
      status: 'rejected',
      partial: false,
      added: [],
      dismissed: [],
      rejected,
    };
  });
}

function normalizeDismissArgs(idsOrOpts) {
  const rawIds = isPlainObject(idsOrOpts)
    ? (idsOrOpts.ids ?? idsOrOpts.dismiss)
    : idsOrOpts;
  if (rawIds === null || rawIds === undefined || rawIds === false) return [];
  const list = Array.isArray(rawIds) ? rawIds : [rawIds];
  const out = [];
  for (const entry of list) {
    if (typeof entry !== 'string') fail('suggest_request', 'dismissFlags requires non-empty string flag ids');
    for (const part of entry.split(',')) {
      const id = part.trim();
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

export async function dismissFlags(docPath, idsOrOpts) {
  const ids = normalizeDismissArgs(idsOrOpts);
  if (ids.length === 0) {
    fail('suggest_request', 'dismissFlags requires at least one non-empty flag id');
  }
  return pushSuggestions(docPath, { suggestions: [], dismiss: ids });
}

export async function listSuggestions(docPath) {
  const docEntry = readParsedDocCached(docPath);
  return {
    ok: true,
    sha256: docEntry.sha256,
    suggestions: getResolvedSuggestionsCached(docEntry),
  };
}

export async function decideSuggestion(docPath, { id, decision, apply = true, expected_updated_at } = {}, checkLease = null) {
  if (!id || typeof id !== 'string') fail('suggest_request', 'Suggestion id is required');
  if (!['accept', 'reject', 'check', 'reopen', 'dismiss'].includes(decision)) {
    fail('suggest_decision', `Invalid decision: ${JSON.stringify(decision)}`);
  }

  return withDocLock(docPath, () => {
    checkLease?.();
    const { file, raw: diskRaw } = readDiskDoc(docPath);
    const parsed = parseDocument(diskRaw);
    const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const target = store.suggestions.find((s) => s.id === id);
    if (!target) fail('suggest_missing', `Suggestion not found: ${id}`);

    const undoClear = target.kind === 'flag' && target.status === 'dismissed' && decision === 'reopen';
    if (expected_updated_at !== undefined && (expected_updated_at !== target.updated_at
        || (decision === 'reopen' && !undoClear))) {
      fail('review_changed', target.kind === 'replace' ? '修订已更新，请查看最新内容' : '存疑状态已变化，请查看最新标记');
    }
    if (target.kind === 'flag') {
      requireUnlockedFlag(activeFlagTasks(readQueueStore(file).tasks), id);
      if (target.status === 'dismissed' && (!undoClear || !expected_updated_at || !target.dismissed_from)) {
        fail('review_changed', '存疑状态已变化，请查看最新标记');
      }
      if (undoClear && Date.now() - Date.parse(target.updated_at) >= 5000) {
        fail('undo_expired', '清除已超过 5 秒，无法撤销');
      }
    }
    let nextRaw = diskRaw;
    let appliedEdit = false;

    if (decision === 'accept') {
      if (target.kind !== 'replace') {
        fail('suggest_kind', 'Only replace suggestions can be accepted as text edits');
      }
      if (!['pending', 'stale'].includes(target.status)) fail('suggest_decision', 'Suggestion already decided');
      if (apply) {
        const res = resolveExactAnchor(diskRaw, target.anchor, parsed);
        if (res.status !== 'resolved') {
          target.status = 'stale';
          target.updated_at = new Date().toISOString();
          writeStore(suggestionsPathFor(file), store);
          fail('suggestion_stale', 'Original text changed; suggestion cannot be auto-applied', { anchor: target.anchor });
        }
        nextRaw = diskRaw.slice(0, res.from) + target.replacement + diskRaw.slice(res.to);
        if (nextRaw !== diskRaw) {
          commitDiskMutationUnlocked(file, { prevRaw: diskRaw, nextRaw, operation: 'suggest_accept' });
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
      if (expected_updated_at && ['pending', 'checked'].includes(target.status)) target.dismissed_from = target.status;
      target.status = 'dismissed';
    } else if (decision === 'reopen') {
      const res = resolveExactAnchor(diskRaw, target.anchor, parsed);
      if (undoClear && res.status !== 'resolved') fail('suggestion_stale', '原文已变动，无法恢复存疑');
      target.status = undoClear ? target.dismissed_from : res.status === 'resolved' ? 'pending' : 'stale';
      delete target.dismissed_from;
    }

    // Consecutive writes can share a clock tick. Never reuse an undo version.
    target.updated_at = new Date(Math.max(Date.now(), (Date.parse(target.updated_at) || 0) + 1)).toISOString();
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

export async function acceptAllSuggestions(docPath, { ids = null, apply = true } = {}, checkLease = null) {
  if (ids !== null && !Array.isArray(ids)) fail('suggest_request', 'ids must be an array');
  return withDocLock(docPath, () => {
    checkLease?.();
    const { file, raw: diskRaw } = readDiskDoc(docPath);
    const parsed = parseDocument(diskRaw);
    const store = readStore(suggestionsPathFor(file), SUGGESTIONS_CONTRACT, file, 'suggestions');
    const pending = store.suggestions.filter((s) => s.kind === 'replace' && ['pending', 'stale'].includes(s.status));
    const requested = new Set(ids ?? pending.map((s) => s.id));
    const ranges = resolveSuggestionsList(diskRaw, parsed, pending)
      .filter((s) => s.resolved.status === 'resolved')
      .map((s) => ({ id: s.id, from: s.resolved.from, to: s.resolved.to, suggestion: s }));
    const overlaps = overlappingIds(ranges);
    const applied = new Set();
    let nextRaw = diskRaw;
    // Work backwards so earlier offsets remain valid.
    for (const { id, suggestion, from, to } of ranges.reverse()) {
      if (!requested.has(id) || overlaps.has(id) || !isReviewable(suggestion)) continue;
      if (apply) nextRaw = nextRaw.slice(0, from) + suggestion.replacement + nextRaw.slice(to);
      applied.add(id);
    }
    if (applied.size > 0) {
      const nowIso = new Date().toISOString();
      for (const s of pending) {
        if (applied.has(s.id)) Object.assign(s, { status: 'accepted', updated_at: nowIso });
      }
      if (nextRaw !== diskRaw) {
        commitDiskMutationUnlocked(file, { prevRaw: diskRaw, nextRaw, operation: 'suggest_accept_all' });
      }
      writeStore(suggestionsPathFor(file), store);
    }
    return {
      ok: true,
      applied: applied.size,
      applied_ids: [...applied],
      skipped_ids: [...requested].filter((id) => !applied.has(id)),
      content: nextRaw,
      sha256: sha256(nextRaw),
      suggestions: resolveSuggestionsList(nextRaw, parseDocument(nextRaw), store.suggestions),
    };
  });
}
