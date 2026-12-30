/**
 * Pure suggestion diffing, deterministic inline vs stacked layout classification,
 * rich inline Markdown diffing, borrow-adjacent-char pairing (matching editor ADR-0001),
 * and clean whitespace/punctuation cleanup on accept.
 * Zero DOM/View dependency so both Node unit tests and browser bundle share one source of truth.
 */
import { CALLOUT_FIRST_LINE_RE, HR_RE, isFenceOpen } from '../scripts/lib/block-scanner.mjs';
import { parseInlineMarkdownToPmNodes } from './dirty-markdown.js';
import { dedentListFragment } from './pm-anchor.js';

const DUP_PUNCT_PAIR = new Set([',', '，', '。', '；', ';', '：', ':', '、', '！', '!', '？', '?']);
const SPACE_BEFORE_PUNCT_RE = /^[，。；：、！？,.!?;:]/;
const ATX_SINGLE_LINE_RE = /^([ \t]{0,3})(#{1,6})[ \t]+([\s\S]*)$/;
const TASK_SINGLE_LINE_RE = /^([ \t]*)(?:[-+*])[ \t]+\[([ xX])\](?:[ \t]+([\s\S]*)|)$/;
const BULLET_SINGLE_LINE_RE = /^([ \t]*)([-+*])[ \t]+([\s\S]*)$/;
const ORDERED_SINGLE_LINE_RE = /^([ \t]*)(\d{1,9})([.)])[ \t]+([\s\S]*)$/;
const QUOTE_SINGLE_LINE_RE = /^([ \t]{0,3})>[ \t]?([\s\S]*)$/;
const TABLE_PIPE_LINE_RE = /^\s*\|.*\|\s*$/;
const SUGGESTION_LRU_MAX = 512;
const inlineFmtCache = new Map();
const classifyCache = new Map();
const replAtomsCache = new Map();

function sugLruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function sugLruSet(map, key, val, max = SUGGESTION_LRU_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > max) map.delete(map.keys().next().value);
  return val;
}

// PM offsets count UTF-16 units. Only trim shared text at boundaries
// which are also valid grapheme boundaries on both sides.
function wholeGraphemeEdges(a, b, prefix, suffix) {
  if (!graphemes) return { prefix: 0, suffix: 0 };
  const left = graphemes.segment(a);
  const right = graphemes.segment(b);
  const splits = (segments, offset) => (segments.containing(offset)?.index ?? offset) !== offset;
  while (prefix && (splits(left, prefix) || splits(right, prefix))) prefix--;
  while (suffix && (splits(left, a.length - suffix) || splits(right, b.length - suffix))) suffix--;
  return { prefix, suffix };
}

export function spanHunk(before, after) {
  const a = String(before ?? '');
  const b = String(after ?? '');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  ({ prefix, suffix } = wholeGraphemeEdges(a, b, prefix, suffix));
  return {
    prefix,
    del: a.slice(prefix, a.length - suffix),
    ins: b.slice(prefix, b.length - suffix),
  };
}

function overlapsAny(start, end, otherRanges) {
  return otherRanges.some((r) => {
    if (start === end && r.from === r.to) return start === r.from;
    if (start === end) return start > r.from && start < r.to;
    if (r.from === r.to) return r.from > start && r.from < end;
    return start < r.to && r.from < end;
  });
}

// Only borrow a single code unit when it is also a complete grapheme.
// Otherwise leave the neighbouring text untouched and use the action label.
const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
function canBorrowChar(text, index) {
  return text[index] !== '\n' && graphemes?.segment(text).containing(index)?.segment.length === 1;
}

/**
 * Compute inline red/green display range `[from, to]` and strings `{ delText, insText }`
 * by narrowing to the changed hunk and borrowing an adjacent char for pure deletions/insertions.
 */
export function computeSuggestionDisplay(docText, rangeFrom, rangeTo, replacement, otherRanges = []) {
  const doc = String(docText ?? '');
  const safeFrom = Math.max(0, Math.min(doc.length, Number(rangeFrom) || 0));
  const safeTo = Math.max(safeFrom, Math.min(doc.length, Number(rangeTo) || safeFrom));
  const exact = doc.slice(safeFrom, safeTo);
  const hunk = spanHunk(exact, replacement);

  const hunkFrom = safeFrom + hunk.prefix;
  const hunkTo = hunkFrom + hunk.del.length;
  const del = hunk.del;
  const ins = hunk.ins;

  if (del.length > 0 && ins.length > 0) {
    return {
      from: hunkFrom,
      to: hunkTo,
      hunkFrom,
      hunkTo,
      delText: del,
      insText: ins,
      borrowed: false,
    };
  }

  const isPureSpaceDel = del.length > 0 && ins.length === 0 && del.trim() === '';
  const candidates = [];

  if (isPureSpaceDel && hunkFrom > 0 && hunkTo < doc.length && canBorrowChar(doc, hunkFrom - 1) && canBorrowChar(doc, hunkTo)) {
    candidates.push({
      from: hunkFrom - 1,
      to: hunkTo + 1,
      delText: doc[hunkFrom - 1] + del + doc[hunkTo],
      insText: doc[hunkFrom - 1] + doc[hunkTo],
    });
  }
  if (hunkFrom > 0 && canBorrowChar(doc, hunkFrom - 1)) {
    candidates.push({
      from: hunkFrom - 1,
      to: hunkTo,
      delText: doc[hunkFrom - 1] + del,
      insText: doc[hunkFrom - 1] + ins,
    });
  }
  if (hunkTo < doc.length && canBorrowChar(doc, hunkTo)) {
    candidates.push({
      from: hunkFrom,
      to: hunkTo + 1,
      delText: del + doc[hunkTo],
      insText: ins + doc[hunkTo],
    });
  }

  // Prefer a character the author actually submitted over an unrelated neighbour.
  const outside = c => Number(c.from < safeFrom || c.to > safeTo);
  candidates.sort((a, b) => outside(a) - outside(b));
  for (const cand of candidates) {
    if (!overlapsAny(cand.from, cand.to, otherRanges)) {
      return {
        ...cand,
        hunkFrom,
        hunkTo,
        borrowed: true,
      };
    }
  }
  if (candidates.length > 0 && otherRanges.length === 0) {
    return {
      ...candidates[0],
      hunkFrom,
      hunkTo,
      borrowed: true,
    };
  }
  return {
    from: hunkFrom,
    to: hunkTo,
    hunkFrom,
    hunkTo,
    delText: del,
    insText: ins,
    borrowed: false,
  };
}

/**
 * Compute clean CM6 document edit `{ from, to, insert }` for accepting a `replace` suggestion,
 * cleaning up extra surrounding ASCII spaces or duplicate punctuation left by pure deletions.
 */
export function computeCleanReplaceEdit(docText, rangeFrom, rangeTo, replacement) {
  const doc = String(docText ?? '');
  const safeFrom = Math.max(0, Math.min(doc.length, Number(rangeFrom) || 0));
  const safeTo = Math.max(safeFrom, Math.min(doc.length, Number(rangeTo) || safeFrom));
  const hunk = spanHunk(doc.slice(safeFrom, safeTo), replacement);
  let from = safeFrom + hunk.prefix;
  let to = from + hunk.del.length;
  const insert = hunk.ins;

  if (insert === '') {
    const left = from > 0 ? doc[from - 1] : '';
    const right = to < doc.length ? doc[to] : '';

    // Collapse double ASCII space left after pure deletion ("Hello redundant world" -> "Hello world")
    if ((left === ' ' || left === '\t') && (right === ' ' || right === '\t')) {
      to += 1;
    } else if ((from === 0 || left === '\n') && (right === ' ' || right === '\t')) {
      // Remove stray leading space when deleting first word on a line
      to += 1;
    } else if ((left === ' ' || left === '\t') && (to === doc.length || right === '\n' || SPACE_BEFORE_PUNCT_RE.test(right))) {
      // Remove stray trailing space before EOL or punctuation
      from -= 1;
    } else if (left && right === left && DUP_PUNCT_PAIR.has(left)) {
      // Remove duplicate punctuation left after deleting a clause/word between commas ("A，B，C" -> "A，C")
      to += 1;
    }
  }

  return { from, to, insert };
}

const SEVERITY_LABEL = {
  high: '重要',
  medium: '建议',
  low: '可选',
};

export function formatSuggestionRationale(suggestion) {
  if (!suggestion) return '';
  if (suggestion.kind === 'flag') {
    const parts = [];
    const reason = typeof suggestion.reason === 'string' ? suggestion.reason.trim() : '';
    const detail = typeof suggestion.detail === 'string' ? suggestion.detail.trim() : '';
    if (reason) parts.push(reason);
    if (detail) parts.push(detail);
    return parts.join('\n') || '已标记，点击勾选回流跟进';
  }
  const sev = suggestion.severity && SEVERITY_LABEL[suggestion.severity]
    ? `【${SEVERITY_LABEL[suggestion.severity]}】`
    : '';
  const reason = suggestion.reason ? `${sev}${suggestion.reason}` : `${sev}点击绿色采纳修改，点击红色保留原文`;
  return reason;
}

// ── Deterministic Inline vs Stacked WYSIWYG Classification & Rich Inline Diffing ──

function detectSingleLineBlockMarker(line) {
  const s = String(line ?? '');
  if (!s) return null;
  if (isFenceOpen(s)) return { kind: 'codeFence', unwrappable: false };
  if (HR_RE.test(s)) return { kind: 'horizontalRule', unwrappable: false };
  if (CALLOUT_FIRST_LINE_RE.test(s)) return { kind: 'callout', unwrappable: false };
  if (TABLE_PIPE_LINE_RE.test(s)) return { kind: 'table', unwrappable: false };

  const hMatch = s.match(ATX_SINGLE_LINE_RE);
  if (hMatch) {
    return {
      kind: 'heading',
      unwrappable: true,
      indent: hMatch[1].length,
      level: hMatch[2].length,
      checked: null,
      body: (hMatch[3] ?? '').replace(/[ \t]+#+[ \t]*$/, ''),
    };
  }
  const tMatch = s.match(TASK_SINGLE_LINE_RE);
  if (tMatch) {
    return {
      kind: 'taskItem',
      unwrappable: true,
      indent: tMatch[1].length,
      level: null,
      checked: tMatch[2].toLowerCase() === 'x',
      body: tMatch[3] ?? '',
    };
  }
  const bMatch = s.match(BULLET_SINGLE_LINE_RE);
  if (bMatch) {
    return {
      kind: 'bulletListItem',
      unwrappable: true,
      indent: bMatch[1].length,
      level: null,
      checked: null,
      body: bMatch[3] ?? '',
    };
  }
  const oMatch = s.match(ORDERED_SINGLE_LINE_RE);
  if (oMatch) {
    return {
      kind: 'orderedListItem',
      unwrappable: true,
      indent: oMatch[1].length,
      level: null,
      checked: null,
      body: oMatch[4] ?? '',
    };
  }
  const qMatch = s.match(QUOTE_SINGLE_LINE_RE);
  if (qMatch) {
    return {
      kind: 'blockquote',
      unwrappable: true,
      indent: qMatch[1].length,
      level: null,
      checked: null,
      body: qMatch[2] ?? '',
    };
  }
  return null;
}

function sameOuterMarker(a, b) {
  return Boolean(
    a && b
    && a.unwrappable && b.unwrappable
    && a.kind === b.kind
    && a.indent === b.indent
    && a.level === b.level
    && a.checked === b.checked,
  );
}

export function hasInlineMarkdownFormatting(text) {
  const s = String(text ?? '');
  if (!s) return false;
  const cached = sugLruGet(inlineFmtCache, s);
  if (cached !== undefined) return cached;
  const nodes = parseInlineMarkdownToPmNodes(s);
  let rich = true;
  if (nodes.length === 1 && nodes[0].type === 'text' && !(nodes[0].marks?.length) && nodes[0].text === s) {
    rich = false;
  }
  return sugLruSet(inlineFmtCache, s, rich);
}

function isInsideCodeBlock(pmDoc, pmResolved) {
  if (!pmDoc || typeof pmDoc.resolve !== 'function' || !pmResolved) return false;
  const maxPos = pmDoc.content.size;
  const fromPos = Math.max(0, Math.min(pmResolved.pmFrom, maxPos));
  const toPos = Math.max(fromPos, Math.min(pmResolved.pmTo ?? fromPos, maxPos));
  const $from = pmDoc.resolve(fromPos);
  const $to = pmDoc.resolve(toPos);
  if (!$from.sameParent($to)) return false;
  return Boolean($from.parent?.type?.spec?.code || $from.parent?.type?.name === 'codeBlock');
}

/**
 * Dedent uniform leading indentation from an indented list fragment (e.g. `    - Sub`)
 * so CommonMark parses it as a list rather than an indented code block.
 */
export function normalizeStackedMarkdownFragment(rawMd, pmResolved = null) {
  const normalized = String(rawMd ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';
  return dedentListFragment(normalized, { forceList: Boolean(pmResolved?.listItemRange) });
}

/**
 * Deterministically classify a mapped `replace` suggestion into `'inline'` vs `'stacked'`
 * purely by document-tree and Markdown structure (ZERO magic word-count thresholds).
 * When both single-line `rawExact` and `replacement` carry the exact same outer single-block
 * marker (e.g. `- `, `### `, `> `, `1. `, `- [ ] `), unwraps that shared marker for clean inline diffing.
 */
export function classifyReplaceSuggestion(pmDoc, pmResolved, replacement) {
  const rawExactNorm = String(pmResolved?.rawExact ?? pmResolved?.exact ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const replNorm = String(replacement ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const codeCtx = isInsideCodeBlock(pmDoc, pmResolved);
  const spansMulti = Boolean(pmResolved?.spansMultipleTextblocks);
  const cacheKey = `${spansMulti ? 1 : 0}:${codeCtx ? 1 : 0}:${rawExactNorm}\0${replNorm}`;
  const cached = sugLruGet(classifyCache, cacheKey);
  if (cached) return cached;

  const store = (val) => sugLruSet(classifyCache, cacheKey, Object.freeze(val));

  // 1. Multi-textblock original -> stacked
  if (spansMulti) {
    return store({
      layout: 'stacked',
      inlineRawExact: rawExactNorm,
      inlineReplacement: replNorm,
      hasRichSyntax: false,
      isCodeContext: codeCtx,
      sharedMarkerKind: null,
    });
  }

  // 2. Edit inside a fenced codeBlock (single-line or multi-line, without outer fence markers) -> plain code text (CE-8)
  const rawFirstLine = rawExactNorm.split('\n')[0] ?? '';
  const replFirstLine = replNorm.split('\n')[0] ?? '';
  if (codeCtx && !isFenceOpen(rawFirstLine) && !isFenceOpen(replFirstLine)) {
    return store({
      layout: 'inline',
      inlineRawExact: rawExactNorm,
      inlineReplacement: replNorm,
      hasRichSyntax: false,
      isCodeContext: true,
      sharedMarkerKind: null,
    });
  }

  // 3. Multi-line replacement or rawExact outside codeBlock -> stacked
  if (replNorm.includes('\n') || rawExactNorm.includes('\n')) {
    return store({
      layout: 'stacked',
      inlineRawExact: rawExactNorm,
      inlineReplacement: replNorm,
      hasRichSyntax: false,
      isCodeContext: codeCtx,
      sharedMarkerKind: null,
    });
  }

  // 4. Unwrap identical outer single-block markers (e.g. `- ` / `### ` / `> ` / `1. ` / `- [ ] `)
  let unwrappedRaw = rawExactNorm;
  let unwrappedRepl = replNorm;
  let sharedMarkerKind = null;
  let guard = 0;

  while (guard < 4) {
    guard += 1;
    const rawMarker = detectSingleLineBlockMarker(unwrappedRaw);
    const replMarker = detectSingleLineBlockMarker(unwrappedRepl);

    if (!rawMarker && !replMarker) {
      break;
    }
    if (sameOuterMarker(rawMarker, replMarker)) {
      if (!sharedMarkerKind) sharedMarkerKind = rawMarker.kind;
      unwrappedRaw = rawMarker.body;
      unwrappedRepl = replMarker.body;
      continue;
    }
    // Block-level syntax present on one side or mismatched block types/levels/indent -> stacked
    return store({
      layout: 'stacked',
      inlineRawExact: rawExactNorm,
      inlineReplacement: replNorm,
      hasRichSyntax: false,
      isCodeContext: codeCtx,
      sharedMarkerKind: null,
    });
  }

  const hasRich = hasInlineMarkdownFormatting(unwrappedRaw) || hasInlineMarkdownFormatting(unwrappedRepl);
  return store({
    layout: 'inline',
    inlineRawExact: unwrappedRaw,
    inlineReplacement: unwrappedRepl,
    hasRichSyntax: hasRich,
    isCodeContext: false,
    sharedMarkerKind,
  });
}

function normalizeMarkJson(mark) {
  if (!mark) return null;
  const type = typeof mark.type === 'string' ? mark.type : mark.type?.name;
  if (!type) return null;
  const attrs = mark.attrs && Object.keys(mark.attrs).length > 0 ? { ...mark.attrs } : undefined;
  return attrs ? { type, attrs } : { type };
}

export function canonicalMarksKey(marks) {
  if (!Array.isArray(marks) || marks.length === 0) return '';
  return marks
    .map((m) => {
      if (m.type === 'link') {
        const href = String(m.attrs?.href ?? '');
        const title = String(m.attrs?.title ?? '');
        return `link:${href}:${title}`;
      }
      return m.type;
    })
    .sort()
    .join('|');
}

function pmInlineJsonToAtoms(nodes) {
  const atoms = [];
  for (const node of nodes ?? []) {
    if (node.type === 'hardBreak') {
      atoms.push({ type: 'hardBreak', ch: '\n', marks: [], marksKey: '' });
      continue;
    }
    if (node.type !== 'text' || !node.text) continue;
    const marks = (node.marks ?? []).map(normalizeMarkJson).filter(Boolean);
    const marksKey = canonicalMarksKey(marks);
    for (let i = 0; i < node.text.length; i += 1) {
      atoms.push({ type: 'char', ch: node.text[i], marks, marksKey });
    }
  }
  return atoms;
}

function extractPmRangeAtoms(pmDoc, pmFrom, pmTo) {
  const atoms = [];
  if (!pmDoc || typeof pmDoc.nodesBetween !== 'function' || pmTo <= pmFrom) return atoms;
  pmDoc.nodesBetween(pmFrom, pmTo, (node, pos) => {
    if (node.isText) {
      const text = node.text ?? '';
      const startOff = Math.max(0, pmFrom - pos);
      const endOff = Math.min(text.length, pmTo - pos);
      if (endOff > startOff) {
        const marks = (node.marks ?? []).map(normalizeMarkJson).filter(Boolean);
        const marksKey = canonicalMarksKey(marks);
        for (let i = startOff; i < endOff; i += 1) {
          atoms.push({
            type: 'char',
            ch: text[i],
            marks,
            marksKey,
            pmFrom: pos + i,
            pmTo: pos + i + 1,
          });
        }
      }
      return false;
    }
    if (node.type?.name === 'hardBreak' && pos >= pmFrom && pos + 1 <= pmTo) {
      atoms.push({
        type: 'hardBreak',
        ch: '\n',
        marks: [],
        marksKey: '',
        pmFrom: pos,
        pmTo: pos + 1,
      });
      return false;
    }
    return true;
  });
  return atoms;
}

function atomsEqual(a, b) {
  return Boolean(a && b && a.type === b.type && a.ch === b.ch && a.marksKey === b.marksKey);
}

function hasSeparateMarkChanges(before, after) {
  const a = pmInlineJsonToAtoms(before);
  const b = pmInlineJsonToAtoms(after);
  let seen = false, gap = false;
  for (let i = 0; i < a.length; i++) {
    if (atomsEqual(a[i], b[i])) gap = seen;
    else if (gap) return true;
    else seen = true;
  }
  return false;
}

function atomAtomicMarkKey(atom) {
  if (!atom?.marks?.length) return '';
  const parts = [];
  for (const m of atom.marks) {
    if (m.type === 'code') parts.push('code');
    else if (m.type === 'link') parts.push(`link:${m.attrs?.href ?? ''}`);
  }
  return parts.sort().join('|');
}

function sharesAtomicMark(a, b) {
  const ka = atomAtomicMarkKey(a);
  if (!ka) return false;
  return ka === atomAtomicMarkKey(b);
}

function atomsToPmInlineJson(atoms) {
  const out = [];
  for (const atom of atoms) {
    if (atom.type === 'hardBreak') {
      out.push({ type: 'hardBreak' });
      continue;
    }
    const prev = out[out.length - 1];
    const prevKey = prev?.type === 'text' ? canonicalMarksKey(prev.marks ?? []) : null;
    if (prev && prev.type === 'text' && prevKey === atom.marksKey) {
      prev.text += atom.ch;
    } else if (atom.marks.length > 0) {
      out.push({ type: 'text', text: atom.ch, marks: atom.marks.map((m) => ({ ...m })) });
    } else {
      out.push({ type: 'text', text: atom.ch });
    }
  }
  return out;
}

function extractSingleCharAtom(pmDoc, pmResolved, charIdx) {
  const ch = pmResolved.blockText[charIdx];
  if (ch === undefined || ch === '\n') return null;
  const { pmFrom, pmTo } = pmResolved.map.toPmRange(charIdx, charIdx + 1);
  if (pmDoc && pmTo > pmFrom) {
    const atoms = extractPmRangeAtoms(pmDoc, pmFrom, pmTo);
    if (atoms.length > 0) return atoms[0];
  }
  return { type: 'char', ch, marks: [], marksKey: '', pmFrom, pmTo };
}

/**
 * Compute inline side-by-side WYSIWYG diff `{ pmFrom, pmTo, charFrom, charTo, hunkCharFrom, hunkCharTo, delNodes, insNodes, borrowed }`.
 * - For pure plain text: delegates to `computeSuggestionDisplay` (preserving borrow-adjacent-char & existing PM marks).
 * - For formatted inline Markdown: diffs character+mark atoms so format-only changes (e.g. `` `59%` `` -> `**59%**`)
 *   display cleanly with real marks and zero raw `**`/`` ` `` leakage, while narrowing unchanged styled context.
 */
export function computeRichInlineDiff(pmDoc, pmResolved, classification, siblings = []) {
  const r = pmResolved;
  // Compare whole sentences vertically without turning an inline edit into a block edit.
  const sentence = /\S(?:[。！？]|[.!?](?=\s|$|[”’"')]))/u.test(r.exact);
  // A text-only alignment would silently discard inline image destinations.
  // Present both source fragments without loading unaccepted image URLs.
  const { inlineRawExact: before, inlineReplacement: after } = classification ?? {};
  if (!classification?.isCodeContext && [before, after].some(value =>
    value?.includes('![') && parseInlineMarkdownToPmNodes(value).some(n => n.type === 'inlineImage')
  )) {
    return {
      pmFrom: r.pmFrom, pmTo: r.pmTo,
      charFrom: r.charFrom, charTo: r.charTo,
      hunkCharFrom: r.charFrom, hunkCharTo: r.charTo,
      delNodes: before ? [{ type: 'text', text: before }] : [],
      insNodes: after ? [{ type: 'text', text: after }] : [],
      borrowed: false, rich: false, sentence,
    };
  }
  if (sentence && !classification?.isCodeContext && classification?.inlineReplacement) {
    const insNodes = parseInlineMarkdownToPmNodes(classification.inlineReplacement);
    // Preserve local narrowing for one changed mark. Separated changes
    // need the full sentence so the unchanged words between stay legible.
    const sameText = insNodes.map(node => node.text).join('') === r.exact;
    const delNodes = pmDoc ? atomsToPmInlineJson(extractPmRangeAtoms(pmDoc, r.pmFrom, r.pmTo))
      : parseInlineMarkdownToPmNodes(classification.inlineRawExact);
    if (!sameText || hasSeparateMarkChanges(delNodes, insNodes)) {
      return {
        pmFrom: r.pmFrom, pmTo: r.pmTo,
        charFrom: r.charFrom, charTo: r.charTo,
        hunkCharFrom: r.charFrom, hunkCharTo: r.charTo,
        delNodes, insNodes,
        borrowed: false, rich: classification.hasRichSyntax, sentence: true,
      };
    }
  }
  if (!classification?.hasRichSyntax || classification?.isCodeContext) {
    const disp = computeSuggestionDisplay(
      r.blockText,
      r.charFrom,
      r.charTo,
      classification?.inlineReplacement ?? '',
      siblings,
    );
    const pmRange = r.map.toPmRange(disp.from, disp.to);
    return {
      pmFrom: pmRange.pmFrom,
      pmTo: pmRange.pmTo,
      charFrom: disp.from,
      charTo: disp.to,
      hunkCharFrom: disp.hunkFrom,
      hunkCharTo: disp.hunkTo,
      delNodes: disp.delText ? [{ type: 'text', text: disp.delText }] : [],
      insNodes: disp.insText ? [{ type: 'text', text: disp.insText }] : [],
      borrowed: disp.borrowed,
      rich: false,
    };
  }

  const origAtoms = pmDoc
    ? extractPmRangeAtoms(pmDoc, r.pmFrom, r.pmTo)
    : pmInlineJsonToAtoms(parseInlineMarkdownToPmNodes(classification.inlineRawExact));
  const replKey = classification.inlineReplacement ?? '';
  let replAtoms = sugLruGet(replAtomsCache, replKey);
  if (!replAtoms) {
    replAtoms = sugLruSet(replAtomsCache, replKey, pmInlineJsonToAtoms(parseInlineMarkdownToPmNodes(replKey)));
  }

  let prefix = 0;
  while (prefix < origAtoms.length && prefix < replAtoms.length && atomsEqual(origAtoms[prefix], replAtoms[prefix])) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < origAtoms.length - prefix
    && suffix < replAtoms.length - prefix
    && atomsEqual(origAtoms[origAtoms.length - 1 - suffix], replAtoms[replAtoms.length - 1 - suffix])
  ) {
    suffix += 1;
  }

  // Keep inline `code` and `link` tokens atomic (never slice `` `10%` `` -> `` `20%` `` into `1`/`2` + orphan `0%`)
  while (
    prefix > 0
    && (
      (prefix < origAtoms.length && sharesAtomicMark(origAtoms[prefix - 1], origAtoms[prefix]))
      || (prefix < replAtoms.length && sharesAtomicMark(replAtoms[prefix - 1], replAtoms[prefix]))
    )
  ) {
    prefix -= 1;
  }
  while (
    suffix > 0
    && (
      (origAtoms.length - suffix > prefix && sharesAtomicMark(origAtoms[origAtoms.length - suffix - 1], origAtoms[origAtoms.length - suffix]))
      || (replAtoms.length - suffix > prefix && sharesAtomicMark(replAtoms[replAtoms.length - suffix - 1], replAtoms[replAtoms.length - suffix]))
    )
  ) {
    suffix -= 1;
  }

  ({ prefix, suffix } = wholeGraphemeEdges(
    origAtoms.map(a => a.ch).join(''), replAtoms.map(a => a.ch).join(''), prefix, suffix,
  ));
  let delAtoms = origAtoms.slice(prefix, origAtoms.length - suffix);
  let insAtoms = replAtoms.slice(prefix, replAtoms.length - suffix);
  const hunkCharFrom = r.charFrom + prefix;
  const hunkCharTo = hunkCharFrom + delAtoms.length;

  // Format-equivalent / identical-atoms fallback: never render an empty diff!
  if (delAtoms.length === 0 && insAtoms.length === 0) {
    return {
      pmFrom: r.pmFrom,
      pmTo: r.pmTo,
      charFrom: r.charFrom,
      charTo: r.charTo,
      hunkCharFrom: r.charFrom,
      hunkCharTo: r.charTo,
      delNodes: atomsToPmInlineJson(origAtoms),
      insNodes: atomsToPmInlineJson(replAtoms),
      borrowed: false,
      rich: true,
    };
  }

  let charFrom = hunkCharFrom;
  let charTo = hunkCharTo;
  let borrowed = false;

  // Borrow adjacent character for pure formatted deletion or pure formatted insertion
  if (delAtoms.length === 0 || insAtoms.length === 0) {
    const candidates = [];
    if (hunkCharFrom > 0 && canBorrowChar(r.blockText, hunkCharFrom - 1)) {
      const leftAtom = extractSingleCharAtom(pmDoc, r, hunkCharFrom - 1);
      if (leftAtom) {
        candidates.push({
          from: hunkCharFrom - 1,
          to: hunkCharTo,
          delAtoms: [leftAtom, ...delAtoms],
          insAtoms: [leftAtom, ...insAtoms],
        });
      }
    }
    if (hunkCharTo < r.blockText.length && canBorrowChar(r.blockText, hunkCharTo)) {
      const rightAtom = extractSingleCharAtom(pmDoc, r, hunkCharTo);
      if (rightAtom) {
        candidates.push({
          from: hunkCharFrom,
          to: hunkCharTo + 1,
          delAtoms: [...delAtoms, rightAtom],
          insAtoms: [...insAtoms, rightAtom],
        });
      }
    }
    const chosen = candidates.find((c) => !overlapsAny(c.from, c.to, siblings))
      ?? (siblings.length === 0 ? candidates[0] : null)
      ?? null;
    if (chosen) {
      charFrom = chosen.from;
      charTo = chosen.to;
      delAtoms = chosen.delAtoms;
      insAtoms = chosen.insAtoms;
      borrowed = true;
    }
  }

  let pmFrom;
  let pmTo;
  if (delAtoms.length > 0 && Number.isInteger(delAtoms[0].pmFrom) && Number.isInteger(delAtoms[delAtoms.length - 1].pmTo)) {
    pmFrom = delAtoms[0].pmFrom;
    pmTo = delAtoms[delAtoms.length - 1].pmTo;
  } else {
    const pmRange = r.map.toPmRange(charFrom, charTo);
    pmFrom = pmRange.pmFrom;
    pmTo = pmRange.pmTo;
  }

  return {
    pmFrom,
    pmTo,
    charFrom,
    charTo,
    hunkCharFrom,
    hunkCharTo,
    delNodes: atomsToPmInlineJson(delAtoms),
    insNodes: atomsToPmInlineJson(insAtoms),
    borrowed,
    rich: true,
  };
}
