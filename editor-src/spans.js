/**
 * Incremental block span tracking, heading outline (`O(log H)` lookup),
 * collapsible quote grouping, and extension hooks for `#08` inline suggestions.
 */
import { Annotation, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import { isFenceClose, isFenceOpen, splitMarkdownBlocks } from './blocks.js';

export const remoteSyncAnnotation = Annotation.define();
export const suggestionsMetaAnnotation = Annotation.define();
export const notesTargetsAnnotation = Annotation.define();
export const flashRangeAnnotation = Annotation.define();
export const assetVersionsAnnotation = Annotation.define();
export const setSuggestionStatusEffect = StateEffect.define();
export const suggestionUndoSyncAnnotation = Annotation.define();

export function selectionTouches(selection, from, to) {
  for (const range of selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

const FOLDABLE_CALLOUT_RE = /^\s*>\s*\[!([A-Za-z0-9_-]+)\]([+-])(?:[ \t]+(.*))?$/;

function readSpanText(doc, span) {
  if (doc && typeof doc.sliceString === 'function') {
    return doc.sliceString(span.from, Math.min(span.to, doc.length));
  }
  if (typeof doc === 'string') {
    return doc.slice(span.from, span.to);
  }
  return span.raw ?? '';
}

function parseFoldableCallout(doc, span) {
  const firstLine = readSpanText(doc, span).split(/\r?\n/, 1)[0] ?? '';
  const match = firstLine.match(FOLDABLE_CALLOUT_RE);
  if (!match) return null;
  return {
    calloutType: match[1],
    defaultExpanded: match[2] === '+',
    title: (match[3] ?? '').trim(),
  };
}

/**
 * Collapsible quote grouping across any Markdown document:
 * - >= 2 consecutive quote blocks form a group (collapsed by default)
 * - Obsidian callouts `> [!type]-/+ title` form a group (`-` collapsed, `+` expanded)
 */
export function groupConsecutiveQuoteSpans(doc, spans) {
  const groups = [];
  const list = Array.isArray(spans) ? spans : [];
  let i = 0;
  while (i < list.length) {
    const cur = list[i];
    if (cur?.type !== 'quote') {
      i += 1;
      continue;
    }
    const callout = parseFoldableCallout(doc, cur);
    let j = i;
    while (j + 1 < list.length && list[j + 1]?.type === 'quote') {
      if (parseFoldableCallout(doc, list[j + 1])) break;
      j += 1;
    }
    const count = j - i + 1;
    if (callout || count >= 2) {
      const title = callout?.title ?? '';
      groups.push({
        key: `q:${cur.from}`,
        startIdx: i,
        endIdx: j,
        from: cur.from,
        to: list[j].to,
        count,
        title,
        calloutType: callout?.calloutType ?? null,
        defaultExpanded: callout ? callout.defaultExpanded : false,
        label: title || `引用块 · ${count} 条`,
      });
    }
    i = j + 1;
  }
  return groups;
}

export function isQuoteGroupExpanded(group, expandedGroups, selection) {
  const explicit = expandedGroups?.has?.(group.key) ? expandedGroups.get(group.key) : undefined;
  const base = explicit !== undefined ? explicit : Boolean(group.defaultExpanded);
  return base || selectionTouches(selection, group.from, group.to);
}

function toSpan(blk) {
  return {
    from: blk.from,
    to: blk.to,
    type: blk.type,
    ...(Number.isInteger(blk.level) ? { level: blk.level } : {}),
    ...(typeof blk.text === 'string' ? { text: blk.text } : {}),
    ...(blk.lang ? { lang: blk.lang } : {}),
    ...(blk.image ? { image: blk.image } : {}),
    ...(blk.table ? { table: blk.table } : {}),
  };
}

function shiftSpan(span, delta) {
  if (delta === 0) return span;
  return {
    ...span,
    from: span.from + delta,
    to: span.to + delta,
  };
}

function findFenceLineOverlap(doc, from, to) {
  const startLine = doc.lineAt(Math.max(0, Math.min(from, doc.length)));
  const endLine = doc.lineAt(Math.max(0, Math.min(to, doc.length)));
  for (let ln = startLine.number; ln <= endLine.number; ln += 1) {
    const lineText = doc.line(ln).text;
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(lineText)) return true;
  }
  return false;
}

function spanContainsFence(doc, span) {
  if (!span) return false;
  if (span.type === 'code' || span.type === 'frontmatter') return true;
  return findFenceLineOverlap(doc, span.from, span.to);
}

/**
 * Compute fence state (`{ char, len } | null`) at the end of a document slice
 * by scanning lines sequentially from 0 up to `upToPos`.
 */
function fenceStateAtLine(doc, lineNum) {
  let active = null;
  for (let n = 1; n <= lineNum; n += 1) {
    const text = doc.line(n).text;
    if (!active) {
      active = isFenceOpen(text);
    } else if (isFenceClose(text, active.char, active.len)) {
      active = null;
    }
  }
  return active;
}

/**
 * Binary search for first span whose `to >= pos`.
 */
function lowerBoundSpan(spans, pos) {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].to < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Incrementally update block spans across a CM6 transaction:
 * - Only re-parses the dirty window covering changed ranges (+1 neighbor span on each side)
 * - Propagates code fence open/close state changes forward until fence state re-converges
 * - Sorts and guarantees strictly disjoint spans (fixes multi-block paste duplication!)
 */
export function mapSpansIncremental(prevSpans, tr) {
  const oldDoc = tr.startState.doc;
  const newDoc = tr.newDoc;

  if (!tr.docChanged) return prevSpans;
  if (prevSpans.length === 0 || newDoc.length === 0) {
    return newDoc.length === 0 ? [] : splitMarkdownBlocks(newDoc.toString()).map(toSpan);
  }

  let minFromA = Infinity;
  let maxToA = -Infinity;
  let minFromB = Infinity;
  let maxToB = -Infinity;

  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (fromA < minFromA) minFromA = fromA;
    if (toA > maxToA) maxToA = toA;
    if (fromB < minFromB) minFromB = fromB;
    if (toB > maxToB) maxToB = toB;
  });

  if (!Number.isFinite(minFromA)) return prevSpans;

  // Locate spans before & after the changed region in oldDoc coordinates
  let startIdx = Math.max(0, lowerBoundSpan(prevSpans, minFromA) - 1);
  // Expand back if the boundary span is a fence/frontmatter or adjacent to start
  while (startIdx > 0 && prevSpans[startIdx].type === 'frontmatter') {
    startIdx -= 1;
  }

  // Find first untouched span strictly after maxToA
  let endIdx = lowerBoundSpan(prevSpans, maxToA);
  while (endIdx < prevSpans.length && prevSpans[endIdx].from <= maxToA) {
    endIdx += 1;
  }
  // Include 1 trailing neighbor span so adjacent line merges (e.g. deleted blank line) are caught
  if (endIdx < prevSpans.length) endIdx += 1;

  // Check if edit touched fence/frontmatter syntax — if so, propagate forward until fence parity converges
  const touchedFence =
    findFenceLineOverlap(oldDoc, minFromA, maxToA)
    || findFenceLineOverlap(newDoc, minFromB, maxToB)
    || prevSpans.slice(startIdx, endIdx).some((s) => spanContainsFence(oldDoc, s));

  if (touchedFence) {
    // Include everything from startIdx (or 0 if first span might be fence/frontmatter) forward until fence closes cleanly
    // First check if startIdx is inside an open fence in oldDoc
    while (startIdx > 0 && prevSpans[startIdx].type === 'code') {
      startIdx -= 1;
    }
    const prevWasInFence = startIdx > 0 && fenceStateAtLine(oldDoc, oldDoc.lineAt(prevSpans[startIdx].from).number - 1) !== null;
    if (prevWasInFence) startIdx = 0;

    // Expand endIdx forward across any remaining spans if newDoc still has an unclosed fence at windowEnd
    const delta = newDoc.length - oldDoc.length;
    while (endIdx < prevSpans.length) {
      const candidateEndB = Math.min(newDoc.length, prevSpans[endIdx - 1]?.to + delta || newDoc.length);
      const lineNumB = newDoc.lineAt(Math.max(0, candidateEndB)).number;
      const openFence = fenceStateAtLine(newDoc, lineNumB);
      const oldSpanWasCode = prevSpans[endIdx]?.type === 'code';
      if (!openFence && !oldSpanWasCode) break;
      endIdx += 1;
    }
    // When a fence closes or opens, downstream spans up to the next fence or EOF may have changed type
    if (endIdx < prevSpans.length) {
      const mappedTailStart = tr.changes.mapPos(prevSpans[endIdx].from, 1);
      const oldLineAtBoundary = oldDoc.lineAt(Math.min(oldDoc.length, prevSpans[endIdx].from)).number;
      const newLineAtBoundary = newDoc.lineAt(Math.min(newDoc.length, mappedTailStart)).number;
      const oldFenceState = fenceStateAtLine(oldDoc, Math.max(0, oldLineAtBoundary - 1));
      const newFenceState = fenceStateAtLine(newDoc, Math.max(0, newLineAtBoundary - 1));
      if (Boolean(oldFenceState) !== Boolean(newFenceState)) {
        endIdx = prevSpans.length;
      }
    }
  }

  const windowFromB = startIdx === 0
    ? 0
    : Math.max(0, newDoc.lineAt(Math.min(newDoc.length, prevSpans[startIdx].from)).from);

  const delta = newDoc.length - oldDoc.length;
  const windowToB = endIdx >= prevSpans.length
    ? newDoc.length
    : Math.min(newDoc.length, Math.max(maxToB, prevSpans[endIdx - 1].to + delta));

  // Ensure windowToB ends at a full line boundary so partial lines aren't split
  const alignedWindowToB = windowToB >= newDoc.length
    ? newDoc.length
    : newDoc.lineAt(windowToB).to;

  const beforeSpans = prevSpans.slice(0, startIdx);
  const afterRaw = prevSpans.slice(endIdx).map((s) => shiftSpan(s, delta));

  // Filter out any afterSpans that fall inside alignedWindowToB (safety against overlap)
  const afterSpans = afterRaw.filter((s) => s.from > alignedWindowToB);

  const slice = newDoc.sliceString(windowFromB, alignedWindowToB);
  const reparsed = slice.trim()
    ? splitMarkdownBlocks(slice, { allowFrontmatter: windowFromB === 0 }).map((b) => toSpan({
      ...b,
      from: windowFromB + b.from,
      to: windowFromB + b.to,
    }))
    : [];

  // Sorted disjoint merge pass
  const combined = [...beforeSpans, ...reparsed, ...afterSpans].sort((a, b) => a.from - b.from || a.to - b.to);
  const out = [];
  for (const span of combined) {
    const prev = out[out.length - 1];
    if (prev && span.from < prev.to) {
      // Overlap guard: keep longer or re-split shouldn't happen, but merge cleanly if it ever does
      if (span.to > prev.to) {
        prev.to = span.to;
      }
      continue;
    }
    out.push(span);
  }
  return out;
}

export const blockSpansField = StateField.define({
  create(state) {
    if (!state.doc.length) return { docSha256: null, spans: [] };
    return {
      docSha256: null,
      spans: splitMarkdownBlocks(state.doc.toString()).map(toSpan),
    };
  },
  update(value, tr) {
    const remote = tr.annotation(remoteSyncAnnotation);
    if (remote) {
      return {
        docSha256: remote.docSha256 ?? value.docSha256,
        spans: Array.isArray(remote.spans)
          ? remote.spans
          : splitMarkdownBlocks(tr.newDoc.toString()).map(toSpan),
      };
    }
    if (!tr.docChanged) return value;
    return {
      docSha256: value.docSha256,
      spans: mapSpansIncremental(value.spans, tr),
    };
  },
});

export function outlineOf(_doc, spans) {
  const list = Array.isArray(spans) ? spans : [];
  const outline = [];
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    if (s.type !== 'heading') continue;
    outline.push({
      spanIndex: i,
      level: s.level ?? 1,
      text: s.text ?? '',
      from: s.from,
      to: s.to,
    });
  }
  return outline;
}

/** O(log H) binary search for active heading at cursor `pos`. */
export function headingAtPos(outline, pos) {
  if (!Array.isArray(outline) || outline.length === 0) return null;
  let lo = 0;
  let hi = outline.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (outline[mid].from <= pos) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? outline[ans] : null;
}

// Extension state hooks for `#08` (suggestions, note target highlights, flash)
function normalizeIncomingSuggestion(s, doc, prevList) {
  const docLen = doc.length;
  let from = null;
  let to = null;
  if (s?.resolved?.status === 'resolved' && Number.isInteger(s.resolved.from) && Number.isInteger(s.resolved.to)) {
    const f = Math.max(0, Math.min(docLen, s.resolved.from));
    const t = Math.max(f, Math.min(docLen, s.resolved.to));
    const exact = s.anchor?.exact ?? '';
    if (!exact || doc.sliceString(f, t) === exact) {
      from = f;
      to = t;
    } else {
      const prev = prevList?.find((p) => p.id === s.id);
      if (prev && Number.isInteger(prev.from) && Number.isInteger(prev.to) && prev.to <= docLen && doc.sliceString(prev.from, prev.to) === exact) {
        from = prev.from;
        to = prev.to;
      } else {
        from = f;
        to = t;
      }
    }
  } else if (Number.isInteger(s?.from) && Number.isInteger(s?.to)) {
    from = Math.max(0, Math.min(docLen, s.from));
    to = Math.max(from, Math.min(docLen, s.to));
  }
  return { ...s, from, to };
}

export const suggestionsField = StateField.define({
  create() { return []; },
  update(value, tr) {
    const incoming = tr.annotation(suggestionsMetaAnnotation);
    let next = incoming !== undefined
      ? incoming.map((s) => normalizeIncomingSuggestion(s, tr.newDoc, value))
      : value;

    if (tr.docChanged && incoming === undefined && next.length > 0) {
      next = next.map((s) => {
        if (!Number.isInteger(s.from) || !Number.isInteger(s.to)) return s;
        const from = tr.changes.mapPos(s.from, 1);
        const to = s.from === s.to ? from : Math.max(from, tr.changes.mapPos(s.to, -1));
        return { ...s, from, to };
      });
    }

    const statusUpdates = new Map();
    for (const eff of tr.effects) {
      if (eff.is(setSuggestionStatusEffect) && eff.value?.id) {
        statusUpdates.set(eff.value.id, eff.value);
      }
    }
    if (statusUpdates.size > 0) {
      const docLen = tr.newDoc.length;
      next = next.map((s) => {
        const upd = statusUpdates.get(s.id);
        if (!upd) return s;
        const hasRestore = Number.isInteger(upd.restoreFrom) && Number.isInteger(upd.restoreTo);
        const from = hasRestore ? Math.max(0, Math.min(docLen, upd.restoreFrom)) : s.from;
        const to = hasRestore ? Math.max(from, Math.min(docLen, upd.restoreTo)) : s.to;
        return {
          ...s,
          status: upd.status,
          from,
          to,
        };
      });
    }
    return next;
  },
});

export const assetVersionsField = StateField.define({
  create() { return new Map(); },
  update(value, tr) {
    const next = tr.annotation(assetVersionsAnnotation);
    return next !== undefined ? next : value;
  },
});

export const notesTargetsField = StateField.define({
  create() { return []; },
  update(value, tr) {
    const next = tr.annotation(notesTargetsAnnotation);
    if (next !== undefined) return next;
    if (!tr.docChanged || value.length === 0) return value;
    return value.map((r) => ({
      from: tr.changes.mapPos(r.from, 1),
      to: tr.changes.mapPos(r.to, -1),
    })).filter((r) => r.to > r.from);
  },
});

export const flashRangeField = StateField.define({
  create() { return null; },
  update(value, tr) {
    const next = tr.annotation(flashRangeAnnotation);
    if (next !== undefined) return next;
    if (!tr.docChanged || !value) return value;
    const from = tr.changes.mapPos(value.from, 1);
    const to = tr.changes.mapPos(value.to, -1);
    return to >= from ? { from, to } : null;
  },
});

export const highlightMetaField = StateField.define({
  create() { return Decoration.none; },
  update(deco, tr) {
    if (
      !tr.docChanged
      && tr.annotation(notesTargetsAnnotation) === undefined
      && tr.annotation(flashRangeAnnotation) === undefined
    ) {
      return deco;
    }
    const targets = tr.state.field(notesTargetsField);
    const flash = tr.state.field(flashRangeField);
    const doc = tr.newDoc;
    const lineSpecs = new Map();

    const markRange = (from, to, cls) => {
      if (from > doc.length) return;
      const startLn = doc.lineAt(Math.max(0, Math.min(from, doc.length))).number;
      const endLn = doc.lineAt(Math.max(0, Math.min(Math.max(from, to), doc.length))).number;
      for (let ln = startLn; ln <= endLn; ln += 1) {
        const lineFrom = doc.line(ln).from;
        const set = lineSpecs.get(lineFrom) ?? new Set();
        set.add(cls);
        lineSpecs.set(lineFrom, set);
      }
    };

    for (const r of targets) markRange(r.from, r.to, 'is-feedback-target');
    if (flash) markRange(flash.from, flash.to, 'is-note-flash');

    const builder = new RangeSetBuilder();
    const sorted = [...lineSpecs.entries()].sort((a, b) => a[0] - b[0]);
    for (const [lineFrom, classes] of sorted) {
      builder.add(lineFrom, lineFrom, Decoration.line({ class: [...classes].join(' ') }));
    }
    return builder.finish();
  },
  provide: (f) => EditorView.decorations.from(f),
});
