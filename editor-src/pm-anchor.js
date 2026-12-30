/**
 * ProseMirror <-> Disk Markdown Anchor Bridge:
 * - Fast O(B) outline extraction & O(log H) heading lookup
 * - Exact character-to-PM-position mapping (`buildBlockPosMap` & `buildDocPosMap`)
 * - Single-codec `markdown-it` + PM-schema bidirectional projection (`buildMarkdownRawToPlainMap`, `capturePmAnchor`, `resolveAnchorInPm`)
 * - Unified quote formatting (`formatNoteQuote`) shared by Editor & App Shell
 * - Minimal innermost-textblock targeting for `⌘K` empty selections (`resolveMinimalNoteRange`)
 */
import {
  ATX_HEADING_RE,
  isFenceClose,
  isFenceOpen,
  scanMarkdownBlocks,
  splitLinesWithOffsets,
  TABLE_SEP_RE,
} from '../scripts/lib/block-scanner.mjs';
import {
  parseInlineMarkdownToPmNodes,
  parseMarkdownToPmDoc,
  parseMarkdownTokens,
  serializeNodeToMarkdown,
  splitRawBlocks,
  splitTableRow,
} from './dirty-markdown.js';

const LIST_CONTAINER_TYPES = new Set(['bulletList', 'orderedList', 'taskList']);
const LIST_ITEM_TYPES = new Set(['listItem', 'taskItem']);
const LEAF_ITEM_TYPES = new Set(['listItem', 'taskItem', 'tableCell', 'tableHeader']);
const LIST_LINE_PREFIX_RE = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\](?:[ \t]+|$))?/;
const TASK_MARKER_RE = /^\[([ xX])\](?:\s+([\s\S]*)|)$/;
const PIPE_ROW_RE = /^\s*\|.*\|\s*$/;
const CJK_CHAR_RE = /^[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]$/;
const ESCAPED_MD_CHAR_RE = /\\([\\`*_{}[\]()#+\-.!~|<>])/g;
const PM_ANCHOR_LRU_MAX = 512;
const docPosMapCache = new WeakMap();
const plainTextCache = new Map();
const contextPlainCache = new Map();
const exactCandidatesCache = new Map();

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, val, max = PM_ANCHOR_LRU_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > max) map.delete(map.keys().next().value);
  return val;
}

// ── Single-Codec Markdown -> Plain Text Projection (markdown-it + PM JSON) ──

function extractPlainTextFromPmJson(jsonNode, { includeImageAlt = false } = {}) {
  const parts = [];
  let pendingSep = false;
  const push = (str) => {
    if (!str) return;
    if (pendingSep && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) parts.push('\n');
    pendingSep = false;
    parts.push(str);
  };
  const walk = (cur) => {
    if (!cur || typeof cur !== 'object') return;
    if (cur.type === 'text') return push(cur.text ?? '');
    if (cur.type === 'hardBreak') return push('\n');
    if (cur.type === 'frontmatter') return push(String(cur.attrs?.raw ?? ''));
    if (cur.type === 'docImage' || cur.type === 'inlineImage') return includeImageAlt ? push(String(cur.attrs?.alt ?? '').trim()) : undefined;
    if (cur.type === 'horizontalRule' || cur.type === 'linkRefDef') return;

    let firstBlock = true;
    for (const child of cur.content ?? []) {
      const isBlock = child.type !== 'text' && child.type !== 'hardBreak';
      if (isBlock && !firstBlock && parts.length > 0) pendingSep = true;
      if (isBlock) firstBlock = false;
      walk(child);
    }
  };
  walk(jsonNode);
  return parts.join('');
}

export function dedentListFragment(rawMd, { forceList = false } = {}) {
  const lines = String(rawMd ?? '').split('\n');
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0 || (!forceList && !LIST_LINE_PREFIX_RE.test(nonEmpty[0]))) return rawMd;
  const minIndent = nonEmpty.reduce((m, l) => Math.min(m, l.match(/^[ ]*/)[0].length), Infinity);
  if (!Number.isFinite(minIndent) || minIndent < 2) return rawMd;
  return lines.map((l) => (l.trim().length === 0 ? '' : l.slice(minIndent))).join('\n');
}

function stripOrphanInlineDelimiters(text) {
  return String(text ?? '').replace(/\*\*|__|~~|`+/g, '');
}

/**
 * Convert arbitrary Markdown (blocks, indented list fragments, single pipe rows, or inline slices)
 * into canonical plain text matching `buildDocPosMap(pmDoc).text` using the single `markdown-it` codec.
 */
export function markdownToPlainText(rawMd, { inlineOnly = false, includeImageAlt = false } = {}) {
  const normalized = String(rawMd ?? '').replace(/\r\n?/g, '\n');
  if (!normalized) return '';

  const cacheKey = `${inlineOnly ? 1 : 0}:${includeImageAlt ? 1 : 0}:${normalized}`;
  const cached = lruGet(plainTextCache, cacheKey);
  if (cached !== undefined) return cached;

  let out;
  if (inlineOnly && !normalized.includes('\n')) {
    out = extractPlainTextFromPmJson({ type: 'paragraph', content: parseInlineMarkdownToPmNodes(normalized) }, { includeImageAlt });
    return lruSet(plainTextCache, cacheKey, out);
  }

  const nonEmpty = normalized.split('\n').filter((l) => l.trim() !== '');
  if (nonEmpty.length === 0) return lruSet(plainTextCache, cacheKey, '');

  // Pipe table row slice without separator line (`| cell 1 | **cell 2** |`)
  if (nonEmpty.every((l) => PIPE_ROW_RE.test(l)) && !nonEmpty.some((l) => TABLE_SEP_RE.test(l))) {
    out = nonEmpty
      .flatMap((line) => splitTableRow(line))
      .map((cell) => extractPlainTextFromPmJson({ type: 'paragraph', content: parseInlineMarkdownToPmNodes(cell) }, { includeImageAlt }).trim())
      .filter(Boolean)
      .join('\n');
    return lruSet(plainTextCache, cacheKey, out);
  }

  try {
    out = extractPlainTextFromPmJson(parseMarkdownToPmDoc(dedentListFragment(normalized)).doc, { includeImageAlt });
  } catch {
    out = normalized;
  }
  return lruSet(plainTextCache, cacheKey, out);
}

function normalizeContextToPlain(rawCtx) {
  const raw = String(rawCtx ?? '').replace(/\r\n?/g, '\n');
  if (!raw) return '';
  const cached = lruGet(contextPlainCache, raw);
  if (cached !== undefined) return cached;
  const leadNl = raw.startsWith('\n');
  const trailNl = raw.endsWith('\n');
  const leadSp = !leadNl && /^[ \t]+/.test(raw);
  const trailSp = !trailNl && /[ \t]+$/.test(raw);
  let plain = stripOrphanInlineDelimiters(markdownToPlainText(raw));
  if (leadNl && plain && !plain.startsWith('\n')) plain = `\n${plain}`;
  else if (leadSp && plain && !plain.startsWith(' ')) plain = ` ${plain}`;
  if (trailNl && plain && !plain.endsWith('\n')) plain = `${plain}\n`;
  else if (trailSp && plain && !plain.endsWith(' ')) plain = `${plain} `;
  return lruSet(contextPlainCache, raw, plain);
}

/**
 * Format raw Markdown anchor quote for clean UI display (notes drawer, flag cards, unmapped drawer).
 * Backed by the single `markdown-it` + PM JSON codec (zero duplicated regex parsers in `app.js`).
 */
export function formatNoteQuote(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const plain = markdownToPlainText(raw, { includeImageAlt: true }).replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  return stripOrphanInlineDelimiters(plain).replace(ESCAPED_MD_CHAR_RE, '$1').replace(/\s+/g, ' ').trim();
}

// ── ProseMirror Tree <-> Char Offset Position Maps ──

function buildPosMapHelpers(chars, pmStarts, pmEnds, isSynthetic, fallbackStartPos) {
  return {
    toPmRange(charFrom, charTo) {
      const maxIdx = chars.length;
      const cf = Math.max(0, Math.min(maxIdx, charFrom));
      const ct = Math.max(cf, Math.min(maxIdx, charTo));

      let startIdx = cf;
      while (startIdx < ct && isSynthetic[startIdx]) startIdx += 1;
      if (startIdx >= maxIdx && maxIdx > 0) {
        let lastReal = maxIdx - 1;
        while (lastReal >= 0 && isSynthetic[lastReal]) lastReal -= 1;
        const endPos = lastReal >= 0 ? pmEnds[lastReal] : (pmStarts[maxIdx] ?? fallbackStartPos);
        return { pmFrom: endPos, pmTo: endPos };
      }

      let pmFrom = pmStarts[startIdx] ?? fallbackStartPos;
      if (cf < maxIdx && startIdx === ct && isSynthetic[cf]) {
        let nextReal = cf + 1;
        while (nextReal < maxIdx && isSynthetic[nextReal]) nextReal += 1;
        pmFrom = nextReal < maxIdx ? pmStarts[nextReal] : pmEnds[cf];
      }

      let pmTo = pmFrom;
      if (ct > cf) {
        let lastIdx = ct - 1;
        while (lastIdx > startIdx && isSynthetic[lastIdx]) lastIdx -= 1;
        if (!isSynthetic[lastIdx]) pmTo = pmEnds[lastIdx] ?? pmFrom;
      }
      return { pmFrom, pmTo: Math.max(pmFrom, pmTo) };
    },
    pmRangeToCharRange(pmFrom, pmTo) {
      let charFrom = -1;
      let charTo = -1;
      for (let i = 0; i < chars.length; i += 1) {
        if (isSynthetic[i]) continue;
        if (pmStarts[i] < pmTo && pmEnds[i] > pmFrom) {
          if (charFrom === -1) charFrom = i;
          charTo = i + 1;
        }
      }
      if (charFrom !== -1) return { charFrom, charTo };
      const insertIdx = chars.findIndex((_, i) => !isSynthetic[i] && pmStarts[i] >= pmFrom);
      const pos = insertIdx === -1 ? chars.length : insertIdx;
      return { charFrom: pos, charTo: pos };
    },
  };
}

/** Build exact char-offset -> ProseMirror position map for a top-level block or textblock node. */
export function buildBlockPosMap(node, blockStartPos) {
  const chars = [];
  const pmStarts = [];
  const pmEnds = [];
  const isSynthetic = [];
  let pendingSep = null;

  const pushChar = (ch, s, e, syn) => {
    chars.push(ch);
    pmStarts.push(s);
    pmEnds.push(e);
    isSynthetic.push(syn);
  };
  const flushSep = (nextStart) => {
    if (pendingSep !== null) {
      if (chars.length > 0 && chars[chars.length - 1] !== '\n') pushChar('\n', pendingSep, nextStart, true);
      pendingSep = null;
    }
  };
  const walk = (cur, basePos) => {
    if (cur.isText) {
      const txt = cur.text ?? '';
      if (!txt) return;
      flushSep(basePos);
      for (let i = 0; i < txt.length; i += 1) pushChar(txt[i], basePos + i, basePos + i + 1, false);
      return;
    }
    if (cur.type.name === 'hardBreak') {
      flushSep(basePos);
      pushChar('\n', basePos, basePos + 1, false);
      return;
    }
    if (cur.isLeaf) return;
    let firstBlock = true;
    cur.forEach((child, off) => {
      const childPos = basePos + 1 + off;
      if (child.isBlock && !firstBlock && chars.length > 0) pendingSep = pmEnds[pmEnds.length - 1] ?? childPos;
      if (child.isBlock) firstBlock = false;
      walk(child, childPos);
    });
  };

  if (node.type.name === 'frontmatter') {
    const raw = String(node.attrs?.raw ?? '');
    for (let i = 0; i < raw.length; i += 1) pushChar(raw[i], blockStartPos, blockStartPos + 1, false);
  } else {
    walk(node, blockStartPos);
  }

  pmStarts.push(blockStartPos + node.nodeSize - (node.isAtom ? 0 : 1));
  return { text: chars.join(''), pmPositions: pmStarts, pmEnds, isSynthetic, ...buildPosMapHelpers(chars, pmStarts, pmEnds, isSynthetic, blockStartPos + 1) };
}

/** Build a unified char-offset -> ProseMirror position map across all (or a slice of) top-level blocks. */
export function buildDocPosMap(pmDoc, { startBlockIdx = 0, endBlockIdx = Infinity } = {}) {
  const isFullDoc = startBlockIdx === 0 && endBlockIdx === Infinity && pmDoc && typeof pmDoc === 'object';
  if (isFullDoc) {
    const cached = docPosMapCache.get(pmDoc);
    if (cached) return cached;
  }
  const chars = [];
  const pmStarts = [];
  const pmEnds = [];
  const isSynthetic = [];
  const blockIndices = [];
  const blocks = [];
  const headingStack = [];

  pmDoc.forEach((node, offset, index) => {
    if (node.type.name === 'heading') {
      const lvl = node.attrs?.level ?? 1;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= lvl) headingStack.pop();
      headingStack.push({ level: lvl, text: node.textContent ?? '' });
    }
    if (index < startBlockIdx || index > endBlockIdx) return;

    const map = buildBlockPosMap(node, offset);
    if (map.text.length > 0 && chars.length > 0 && chars[chars.length - 1] !== '\n') {
      chars.push('\n');
      pmStarts.push(pmEnds[pmEnds.length - 1] ?? offset);
      pmEnds.push(map.pmPositions[0] ?? (offset + 1));
      isSynthetic.push(true);
      blockIndices.push(-1);
    }

    const charStart = chars.length;
    let firstRealChar = -1;
    let lastRealChar = -1;
    for (let i = 0; i < map.text.length; i += 1) {
      const docIdx = chars.length;
      chars.push(map.text[i]);
      pmStarts.push(map.pmPositions[i]);
      pmEnds.push(map.pmEnds[i]);
      isSynthetic.push(map.isSynthetic[i]);
      blockIndices.push(index);
      if (!map.isSynthetic[i]) {
        if (firstRealChar === -1) firstRealChar = docIdx;
        lastRealChar = docIdx;
      }
    }

    blocks.push({
      index,
      node,
      offset,
      end: offset + node.nodeSize,
      headingPath: headingStack.map((h) => h.text),
      map,
      charStart,
      charEnd: chars.length,
      firstRealChar,
      lastRealChar,
    });
  });

  pmStarts.push(pmDoc.content?.size ?? 0);
  const result = { text: chars.join(''), pmPositions: pmStarts, pmEnds, isSynthetic, blockIndices, blocks, ...buildPosMapHelpers(chars, pmStarts, pmEnds, isSynthetic, 1) };
  if (isFullDoc) docPosMapCache.set(pmDoc, result);
  return result;
}

export function extractTopBlocks(pmDoc) {
  const blocks = [];
  pmDoc.forEach((node, offset, index) => {
    blocks.push({
      index,
      node,
      type: node.type.name,
      level: node.attrs?.level ?? null,
      pmFrom: offset,
      pmTo: offset + node.nodeSize,
      text: node.type.name === 'frontmatter' ? String(node.attrs?.raw ?? '') : node.textContent,
    });
  });
  return blocks;
}

export function outlineOfPm(pmDoc) {
  const outline = [];
  pmDoc.forEach((node, offset, index) => {
    if (node.type.name !== 'heading') return;
    outline.push({
      spanIndex: index,
      blockIndex: index,
      level: node.attrs?.level ?? 1,
      text: node.textContent ?? '',
      from: offset,
      to: offset + node.nodeSize,
      pmFrom: offset,
      pmTo: offset + node.nodeSize,
    });
  });
  return outline;
}

/** O(log H) binary search for active heading at cursor `pmPos`. */
export function headingAtPmPos(outline, pmPos) {
  if (!Array.isArray(outline) || outline.length === 0) return null;
  let lo = 0;
  let hi = outline.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (outline[mid].from <= pmPos) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? outline[ans] : null;
}

export function headingPathAtPmPos(pmDoc, pmPos) {
  const stack = [];
  pmDoc.forEach((node, offset) => {
    if (offset > pmPos || node.type.name !== 'heading') return;
    const lvl = node.attrs?.level ?? 1;
    while (stack.length > 0 && stack[stack.length - 1].level >= lvl) stack.pop();
    stack.push({ level: lvl, text: node.textContent ?? '' });
  });
  return stack.map((h) => h.text);
}

export function computeHeadingSubtreeIndices(pmDoc, headingBlockIdx) {
  const blocks = extractTopBlocks(pmDoc);
  const head = blocks[headingBlockIdx];
  if (!head || head.type !== 'heading') return null;
  const level = head.level ?? 1;
  let endIdx = headingBlockIdx;
  for (let i = headingBlockIdx + 1; i < blocks.length; i += 1) {
    if (blocks[i].type === 'heading' && (blocks[i].level ?? 6) <= level) break;
    endIdx = i;
  }
  return { startIdx: headingBlockIdx, endIdx, pmFrom: head.pmFrom, pmTo: blocks[endIdx].pmTo };
}

// ── Markdown-it Token-Driven Raw <-> Plain Projection ──

function findExactBacktickRun(str, from, len) {
  for (let i = from; i < str.length;) {
    if (str[i] === '`') {
      let run = 0;
      while (i + run < str.length && str[i + run] === '`') run += 1;
      if (run === len) return i;
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

function skipBalanced(str, start, openCh, closeCh) {
  if (str[start] !== openCh) return start;
  let depth = 0;
  let quote = null;
  for (let i = start; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) { i += 1; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if ((ch === '"' || ch === "'") && openCh === '(') quote = ch;
    else if (ch === openCh) depth += 1;
    else if (ch === closeCh && --depth === 0) return i + 1;
  }
  return str.length;
}

function skipBlockLinePrefix(text, pos, { isHeading = false, isFirstListLine = false } = {}) {
  let p = pos;
  while (p < text.length) {
    const m = text.slice(p).match(/^[ \t]{0,3}>[ \t]?/);
    if (!m) break;
    p += m[0].length;
  }
  if (isFirstListLine) p += text.slice(p).match(/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/)?.[0].length ?? 0;
  if (isHeading) p += text.slice(p).match(/^[ \t]{0,3}#{1,6}[ \t]+/)?.[0].length ?? 0;
  return p;
}

function matchRawChar(text, cursor, scanEnd, ch) {
  if (text[cursor] === ch) return [cursor, cursor + 1];
  if (text[cursor] === '\\' && text[cursor + 1] === ch) return [cursor, cursor + 2];
  for (let p = cursor; p < scanEnd; p += 1) {
    if (text[p] === '\\' && p + 1 < scanEnd && text[p + 1] === ch) return [p, p + 2];
    if (text[p] === '&' && p + 2 < scanEnd) {
      const semi = text.indexOf(';', p + 1);
      if (semi !== -1 && semi - p <= 12) return [p, semi + 1];
    }
    if (text[p] === ch) return [p, p + 1];
  }
  return null;
}

function buildCalloutBodyWithOffsets(blk, baseOffset) {
  const relLines = splitLinesWithOffsets(blk.raw);
  const chars = [];
  const offsets = [];
  for (let li = 1; li < relLines.length; li += 1) {
    const line = relLines[li];
    const skip = line.text.match(/^[ \t]{0,3}>[ \t]?/)?.[0].length ?? 0;
    for (let k = skip; k < line.text.length; k += 1) {
      chars.push(line.text[k]);
      offsets.push(baseOffset + blk.from + line.from + k);
    }
    if (li + 1 < relLines.length) {
      chars.push('\n');
      offsets.push(baseOffset + blk.from + line.to);
    }
  }
  return {
    parseText: chars.join(''),
    rawOffsetAt: (idx) => (idx < offsets.length ? offsets[idx] : baseOffset + blk.to),
  };
}

function alignTokensToRaw(parseText, rawOffsetAt, state) {
  const tokens = parseMarkdownTokens(parseText, {});
  const lineEntries = splitLinesWithOffsets(parseText);
  const lineStartOf = (ln) => lineEntries[ln]?.from ?? parseText.length;
  const lineEndOf = (ln) => lineEntries[Math.min(ln, lineEntries.length - 1)]?.to ?? parseText.length;

  let cursor = 0;
  let inHeading = false;
  let inCell = false;
  const listStack = [];

  for (const tok of tokens) {
    if (tok.type === 'heading_open' || tok.type === 'heading_close') inHeading = tok.type === 'heading_open';
    else if (tok.type === 'bullet_list_open' || tok.type === 'ordered_list_open') listStack.push({ type: tok.type[0], itemFirstPara: false });
    else if (tok.type === 'bullet_list_close' || tok.type === 'ordered_list_close') listStack.pop();
    else if (tok.type === 'list_item_open' && listStack.length > 0) listStack[listStack.length - 1].itemFirstPara = true;
    else if (tok.type === 'tr_open' && tok.map) cursor = Math.max(cursor, lineStartOf(tok.map[0]));
    else if (tok.type === 'th_open' || tok.type === 'td_open') {
      inCell = true;
      while (cursor < parseText.length && (parseText[cursor] === ' ' || parseText[cursor] === '\t')) cursor += 1;
      if (parseText[cursor] === '|') cursor += 1;
      while (cursor < parseText.length && (parseText[cursor] === ' ' || parseText[cursor] === '\t')) cursor += 1;
    } else if (tok.type === 'th_close' || tok.type === 'td_close') {
      inCell = false;
      while (cursor < parseText.length && parseText[cursor] !== '|' && parseText[cursor] !== '\n') cursor += 1;
    } else if (tok.type === 'inline') {
      const children = tok.children ?? [];
      const topList = listStack[listStack.length - 1];
      const isFirstListPara = Boolean(topList?.itemFirstPara);
      if (topList) topList.itemFirstPara = false;

      if (tok.map) {
        cursor = skipBlockLinePrefix(parseText, Math.max(cursor, lineStartOf(tok.map[0])), {
          isHeading: inHeading,
          isFirstListLine: isFirstListPara,
        });
      }
      const inlineLimit = tok.map ? lineEndOf(Math.max(tok.map[0], tok.map[1] - 1)) : parseText.length;

      let stripTaskChars = 0;
      if (isFirstListPara && topList?.type === 'b') {
        const tm = (tok.content ?? '').match(TASK_MARKER_RE);
        if (tm) {
          stripTaskChars = tm[0].length - (tm[2]?.length ?? 0);
          const lb = parseText.indexOf('[', cursor);
          if (lb !== -1 && lb < inlineLimit) cursor = Math.min(inlineLimit, lb + stripTaskChars);
        }
      }
      if (children.length === 0) continue;
      state.markPendingSep();

      const openSpans = [];
      for (let ci = 0; ci < children.length; ci += 1) {
        const child = children[ci];
        const t = child.type;

        if (t.endsWith('_open')) {
          const mk = t === 'link_open' ? (child.markup === 'autolink' ? '<' : '[') : child.markup;
          const pos = mk ? parseText.indexOf(mk, cursor) : -1;
          if (pos !== -1 && pos < inlineLimit) {
            state.flushSep();
            openSpans.push({ plainStart: state.chars.length, rawStart: rawOffsetAt(pos), type: t.slice(0, -5) });
            cursor = pos + mk.length;
          }
        } else if (t.endsWith('_close')) {
          const base = t.slice(0, -6);
          if (base === 'link') {
            if (child.markup === 'autolink') {
              const gt = parseText.indexOf('>', cursor);
              if (gt !== -1 && gt < inlineLimit) cursor = gt + 1;
            } else {
              const rb = parseText.indexOf(']', cursor);
              if (rb !== -1 && rb < inlineLimit) {
                cursor = rb + 1;
                if (parseText[cursor] === '(') cursor = skipBalanced(parseText, cursor, '(', ')');
                else if (parseText[cursor] === '[') cursor = skipBalanced(parseText, cursor, '[', ']');
              }
            }
          } else if (child.markup) {
            const pos = parseText.indexOf(child.markup, cursor);
            if (pos !== -1 && pos < inlineLimit) cursor = pos + child.markup.length;
          }
          const idx = openSpans.findLastIndex((sp) => sp.type === base);
          const opened = idx !== -1 ? openSpans.splice(idx, 1)[0] : null;
          if (opened && state.chars.length > opened.plainStart) {
            state.inlineSpans.push({ plainStart: opened.plainStart, plainEnd: state.chars.length, rawStart: opened.rawStart, rawEnd: rawOffsetAt(cursor), type: base });
          }
        } else if (t === 'code_inline') {
          const mk = child.markup || '`';
          const openPos = findExactBacktickRun(parseText, cursor, mk.length);
          const closePos = openPos !== -1 ? findExactBacktickRun(parseText, openPos + mk.length, mk.length) : -1;
          const content = child.content ?? '';
          if (openPos !== -1 && closePos !== -1) {
            let s = openPos + mk.length;
            let e = closePos;
            if (e - s >= 2 && parseText[s] === ' ' && parseText[e - 1] === ' ' && parseText.slice(s, e).trim()) { s += 1; e -= 1; }
            state.flushSep();
            const plainStart = state.chars.length;
            for (let k = 0; k < content.length; k += 1) {
              const p = Math.min(e - 1, s + k);
              state.emit(content[k], rawOffsetAt(p), rawOffsetAt(Math.min(e, p + 1)));
            }
            if (state.chars.length > plainStart) {
              state.inlineSpans.push({ plainStart, plainEnd: state.chars.length, rawStart: rawOffsetAt(openPos), rawEnd: rawOffsetAt(closePos + mk.length), type: 'code' });
            }
            cursor = closePos + mk.length;
          } else {
            for (const ch of content) state.emit(ch, rawOffsetAt(cursor), rawOffsetAt(Math.min(parseText.length, cursor + 1)));
          }
        } else if (t === 'image') {
          const alt = child.content || child.children?.map((c) => c.content).join('') || '';
          const literal = `![${alt}](${child.attrGet?.('src') ?? ''})`;
          const imgStart = parseText.indexOf('![', cursor);
          let imgEnd = imgStart !== -1 ? Math.min(parseText.length, imgStart + literal.length) : cursor;
          if (imgStart !== -1 && imgStart < inlineLimit) {
            const rb = skipBalanced(parseText, imgStart + 1, '[', ']');
            imgEnd = parseText[rb] === '(' ? skipBalanced(parseText, rb, '(', ')') : (parseText[rb] === '[' ? skipBalanced(parseText, rb, '[', ']') : rb);
            cursor = imgEnd;
          }
          for (let k = 0; k < literal.length; k += 1) {
            const p = imgStart !== -1 ? Math.min(imgEnd - 1, imgStart + k) : cursor;
            state.emit(literal[k], rawOffsetAt(p), rawOffsetAt(Math.min(imgEnd, p + 1)));
          }
        } else if (t === 'softbreak' || t === 'hardbreak') {
          const nlPos = parseText.indexOf('\n', cursor);
          let bStart = nlPos !== -1 ? nlPos : cursor;
          if (nlPos !== -1) {
            if (t === 'hardbreak') {
              if (bStart > cursor && parseText[bStart - 1] === '\\') bStart -= 1;
              else while (bStart > cursor && parseText[bStart - 1] === ' ') bStart -= 1;
            }
            cursor = skipBlockLinePrefix(parseText, nlPos + 1);
          }
          if (t === 'hardbreak') {
            state.emit('\n', rawOffsetAt(bStart), rawOffsetAt(cursor));
          } else {
            const prevCh = state.chars[state.chars.length - 1] ?? '';
            const nextCh = children[ci + 1]?.type === 'text' ? (children[ci + 1].content?.[0] ?? '') : '';
            if (!CJK_CHAR_RE.test(prevCh) && !CJK_CHAR_RE.test(nextCh)) state.emit(' ', rawOffsetAt(bStart), rawOffsetAt(cursor));
          }
        } else if (t === 'text') {
          let txt = child.content ?? '';
          if (stripTaskChars > 0) {
            const cut = Math.min(stripTaskChars, txt.length);
            txt = txt.slice(cut);
            stripTaskChars -= cut;
          }
          const cellStop = inCell ? parseText.indexOf('\n', cursor) : -1;
          const scanEnd = cellStop !== -1 ? Math.min(inlineLimit, cellStop) : inlineLimit;
          for (const ch of txt) {
            const m = matchRawChar(parseText, cursor, scanEnd, ch);
            if (m) {
              state.emit(ch, rawOffsetAt(m[0]), rawOffsetAt(m[1]));
              cursor = m[1];
            } else {
              state.emit(ch, rawOffsetAt(cursor), rawOffsetAt(Math.min(parseText.length, cursor + 1)));
            }
          }
        }
      }
    }
  }
}

/**
 * Build a character-level map from raw Markdown to rendered plain text (matching `buildDocPosMap`),
 * retaining exact raw offsets and inline syntax delimiter spans for minimal reverse-projection.
 */
export function buildMarkdownRawToPlainMap(rawMd, baseOffset = 0) {
  const src = typeof rawMd === 'string' ? rawMd : String(rawMd ?? '');
  const state = {
    chars: [],
    rawStarts: [],
    rawEnds: [],
    isSynthetic: [],
    inlineSpans: [],
    pendingSep: false,
    markPendingSep() { if (this.chars.length > 0) this.pendingSep = true; },
    flushSep() {
      if (!this.pendingSep) return;
      if (this.chars.length > 0 && this.chars[this.chars.length - 1] !== '\n') {
        const prevEnd = this.rawEnds[this.rawEnds.length - 1] ?? baseOffset;
        this.chars.push('\n');
        this.rawStarts.push(prevEnd);
        this.rawEnds.push(prevEnd);
        this.isSynthetic.push(true);
      }
      this.pendingSep = false;
    },
    emit(ch, rStart, rEnd) {
      this.flushSep();
      this.chars.push(ch);
      this.rawStarts.push(rStart);
      this.rawEnds.push(rEnd);
      this.isSynthetic.push(false);
    },
  };

  for (const blk of scanMarkdownBlocks(src, { allowFrontmatter: true })) {
    if (blk.type === 'hr' || blk.isImage || blk.type === 'link_ref_def') continue;
    if (blk.type === 'frontmatter') {
      state.markPendingSep();
      for (let i = blk.from; i < blk.to; i += 1) state.emit(src[i], baseOffset + i, baseOffset + i + 1);
    } else if (blk.type === 'code') {
      state.markPendingSep();
      const relLines = splitLinesWithOffsets(blk.raw).map((l) => ({ from: blk.from + l.from, to: blk.from + l.to, text: l.text }));
      const open = isFenceOpen(relLines[0]?.text ?? '');
      const hasClose = open && relLines.length > 1 && isFenceClose(relLines[relLines.length - 1].text, open.char, open.len);
      const inner = open ? relLines.slice(1, hasClose ? relLines.length - 1 : relLines.length) : relLines;
      inner.forEach((line, li) => {
        for (let i = line.from; i < line.to; i += 1) state.emit(src[i], baseOffset + i, baseOffset + i + 1);
        if (li + 1 < inner.length) state.emit('\n', baseOffset + line.to, baseOffset + inner[li + 1].from);
      });
    } else if (blk.type === 'blockquote' && blk.isCallout) {
      const { parseText, rawOffsetAt } = buildCalloutBodyWithOffsets(blk, baseOffset);
      alignTokensToRaw(parseText, rawOffsetAt, state);
    } else {
      alignTokensToRaw(blk.raw, (idx) => baseOffset + blk.from + idx, state);
    }
  }

  return { text: state.chars.join(''), chars: state.chars, rawStarts: state.rawStarts, rawEnds: state.rawEnds, isSynthetic: state.isSynthetic, inlineSpans: state.inlineSpans };
}

// ── Reverse Projection & Anchor Capture ──

function commonSuffixScore(a, b) {
  const max = Math.min(a.length, b.length);
  let k = 0;
  while (k < max && a[a.length - 1 - k] === b[b.length - 1 - k]) k += 1;
  return k;
}

function commonPrefixScore(a, b) {
  const max = Math.min(a.length, b.length);
  let k = 0;
  while (k < max && a[k] === b[k]) k += 1;
  return k;
}

function projectPlainRangeToRaw(rawMap, pStart, pEnd) {
  const cf = Math.max(0, Math.min(rawMap.chars.length, pStart));
  const ct = Math.max(cf, Math.min(rawMap.chars.length, pEnd));
  if (ct <= cf) return null;
  let firstIdx = cf;
  while (firstIdx < ct && rawMap.isSynthetic[firstIdx]) firstIdx += 1;
  let lastIdx = ct - 1;
  while (lastIdx > firstIdx && rawMap.isSynthetic[lastIdx]) lastIdx -= 1;
  if (firstIdx >= ct || rawMap.isSynthetic[firstIdx] || rawMap.isSynthetic[lastIdx]) return null;

  let rawFrom = rawMap.rawStarts[firstIdx];
  let rawTo = rawMap.rawEnds[lastIdx];
  for (const sp of rawMap.inlineSpans) {
    if (sp.plainStart >= firstIdx && sp.plainEnd <= lastIdx + 1) {
      if (sp.rawStart < rawFrom) rawFrom = sp.rawStart;
      if (sp.rawEnd > rawTo) rawTo = sp.rawEnd;
    }
  }
  return { rawFrom, rawTo };
}

function alignPlainSliceInRawMap(rawMap, pmMapText, selFrom, selTo, fallbackPlain) {
  if (rawMap.text === pmMapText) return projectPlainRangeToRaw(rawMap, selFrom, selTo);
  const needle = pmMapText.slice(selFrom, selTo) || fallbackPlain;
  if (!needle) return null;

  const beforeCtx = pmMapText.slice(Math.max(0, selFrom - 32), selFrom);
  const afterCtx = pmMapText.slice(selTo, selTo + 32);
  let best = null;
  for (let searchFrom = 0; searchFrom <= rawMap.text.length - needle.length;) {
    const hit = rawMap.text.indexOf(needle, searchFrom);
    if (hit === -1) break;
    searchFrom = hit + 1;
    const ctxScore = commonSuffixScore(rawMap.text.slice(Math.max(0, hit - 32), hit), beforeCtx)
      + commonPrefixScore(rawMap.text.slice(hit + needle.length, hit + needle.length + 32), afterCtx);
    const dist = Math.abs(hit - selFrom);
    if (!best || ctxScore > best.ctxScore || (ctxScore === best.ctxScore && dist < best.dist)) best = { hit, ctxScore, dist };
  }
  return best ? projectPlainRangeToRaw(rawMap, best.hit, best.hit + needle.length) : null;
}

function fallbackInnermostTextblockMarkdown(doc, start, end, exactPlain) {
  if (typeof doc.resolve !== 'function') return exactPlain;
  const $from = doc.resolve(start);
  const $to = doc.resolve(end);
  if (!$from.sameParent($to) || !$from.parent.isTextblock) return exactPlain;
  const tbMd = serializeNodeToMarkdown($from.parent.toJSON());
  if (!tbMd) return exactPlain;
  const tbMap = buildBlockPosMap($from.parent, $from.before($from.depth));
  const { charFrom, charTo } = tbMap.pmRangeToCharRange(start, end);
  const proj = alignPlainSliceInRawMap(buildMarkdownRawToPlainMap(tbMd, 0), tbMap.text, charFrom, charTo, exactPlain);
  if (proj) return tbMd.slice(proj.rawFrom, proj.rawTo);
  return charFrom === 0 && charTo === tbMap.text.length ? tbMd : exactPlain;
}

/**
 * Determine minimal ProseMirror range for creating a note (`⌘K`):
 * non-empty selection verbatim; empty cursor -> innermost textblock (NEVER parent list/table, P06).
 */
export function resolveMinimalNoteRange(pmState) {
  const { from, to, empty, $from } = pmState.selection;
  if (!empty) return { from, to };
  if ($from.depth >= 1 && $from.parent.isTextblock) return { from: $from.start($from.depth), to: $from.end($from.depth) };
  for (let d = $from.depth; d >= 1; d -= 1) {
    if ($from.node(d).isTextblock || LEAF_ITEM_TYPES.has($from.node(d).type.name)) {
      return { from: $from.start(d), to: $from.end(d) };
    }
  }
  return $from.depth >= 1 ? { from: $from.start($from.depth), to: $from.end($from.depth) } : { from, to };
}

/**
 * Capture sidecar-compatible anchor `{ headingPath, exact, prefix, suffix, from, to, pmFrom, pmTo }`
 * projecting formatted selections back to minimal raw Markdown substrings.
 */
export function capturePmAnchor(pmState, pmFrom, pmTo, fullMarkdown = null) {
  const doc = pmState.doc;
  const start = Math.max(0, Math.min(pmFrom, doc.content.size));
  const end = Math.max(start, Math.min(pmTo, doc.content.size));
  const headingPath = headingPathAtPmPos(doc, start);
  const exactPlain = doc.textBetween(start, end, '\n', ' ');

  let mdFrom = start;
  let mdTo = end;
  let prefix = '';
  let suffix = '';
  let exact = exactPlain;

  if (typeof fullMarkdown === 'string' && fullMarkdown.length > 0) {
    let projected = null;
    if (end > start) {
      const $from = doc.resolve(start);
      const $endInner = doc.resolve(Math.max(start, end - 1));
      const startBlockIdx = $from.depth > 0 ? $from.index(0) : 0;
      const endBlockIdx = Math.max(startBlockIdx, $endInner.depth > 0 ? $endInner.index(0) : startBlockIdx);
      const { blocks: rawBlocks } = splitRawBlocks(fullMarkdown);

      if (rawBlocks.length === doc.childCount && endBlockIdx < rawBlocks.length) {
        const rawStart = rawBlocks[startBlockIdx].from;
        const rawEnd = rawBlocks[endBlockIdx].to;
        const pmSliceMap = buildDocPosMap(doc, { startBlockIdx, endBlockIdx });
        const { charFrom, charTo } = pmSliceMap.pmRangeToCharRange(start, end);
        projected = alignPlainSliceInRawMap(buildMarkdownRawToPlainMap(fullMarkdown.slice(rawStart, rawEnd), rawStart), pmSliceMap.text, charFrom, charTo, exactPlain);
      }
      if (!projected) {
        const docMap = buildDocPosMap(doc);
        const { charFrom, charTo } = docMap.pmRangeToCharRange(start, end);
        projected = alignPlainSliceInRawMap(buildMarkdownRawToPlainMap(fullMarkdown, 0), docMap.text, charFrom, charTo, exactPlain);
      }
    }

    if (projected && projected.rawTo > projected.rawFrom) {
      mdFrom = projected.rawFrom;
      mdTo = projected.rawTo;
      exact = fullMarkdown.slice(mdFrom, mdTo);
    } else if (exactPlain) {
      const localMd = fallbackInnermostTextblockMarkdown(doc, start, end, exactPlain);
      const idxLocal = localMd ? fullMarkdown.indexOf(localMd) : -1;
      const idxPlain = idxLocal === -1 ? fullMarkdown.indexOf(exactPlain) : -1;
      if (idxLocal !== -1) { mdFrom = idxLocal; mdTo = idxLocal + localMd.length; exact = localMd; }
      else if (idxPlain !== -1) { mdFrom = idxPlain; mdTo = idxPlain + exactPlain.length; exact = exactPlain; }
      else exact = localMd || exactPlain;
    }

    prefix = fullMarkdown.slice(Math.max(0, mdFrom - 48), mdFrom);
    suffix = fullMarkdown.slice(mdTo, Math.min(fullMarkdown.length, mdTo + 48));
  } else {
    prefix = doc.textBetween(Math.max(0, start - 48), start, '\n', ' ');
    suffix = doc.textBetween(end, Math.min(doc.content.size, end + 48), '\n', ' ');
  }

  return { from: mdFrom, to: mdTo, pmFrom: start, pmTo: end, headingPath, exact, prefix, suffix };
}

// ── Forward Projection: Sidecar Anchor -> ProseMirror Range ──

function buildExactCandidates(rawExact) {
  const normalizedRaw = String(rawExact ?? '').replace(/\r\n?/g, '\n');
  if (!normalizedRaw) return [];
  const cached = lruGet(exactCandidatesCache, normalizedRaw);
  if (cached !== undefined) return cached;
  const byText = new Map();
  const add = (text, priority) => {
    if (text && (byText.get(text) ?? -1) < priority) byText.set(text, priority);
  };
  add(normalizedRaw, 4);
  if (!normalizedRaw.includes('\n')) {
    const inlinePlain = markdownToPlainText(normalizedRaw, { inlineOnly: true });
    add(inlinePlain, 3);
    add(stripOrphanInlineDelimiters(inlinePlain), 1);
  }
  const blockPlain = markdownToPlainText(normalizedRaw);
  add(blockPlain, 2);
  add(stripOrphanInlineDelimiters(blockPlain), 1);
  const out = [...byText.entries()].map(([text, priority]) => ({ text, priority })).sort((a, b) => b.priority - a.priority);
  return lruSet(exactCandidatesCache, normalizedRaw, out);
}

function findTextBoundsInNode(node, outerPos) {
  let first = -1;
  let last = -1;
  node.descendants?.((child, relPos) => {
    if (child.isText && child.text?.length) {
      if (first === -1) first = outerPos + 1 + relPos;
      last = outerPos + 1 + relPos + child.nodeSize;
    }
    return true;
  });
  return { first, last };
}

function doesSpanMultipleTextblocks(pmDoc, pmFrom, pmTo, docMap, docCharFrom, docCharTo) {
  if (typeof pmDoc.resolve === 'function') {
    const tbStart = ($pos) => {
      for (let d = $pos.depth; d >= 1; d -= 1) if ($pos.node(d).isTextblock) return $pos.before(d);
      return $pos.depth >= 1 ? $pos.before($pos.depth) : -1;
    };
    return tbStart(pmDoc.resolve(pmFrom)) !== tbStart(pmDoc.resolve(pmTo));
  }
  for (let i = docCharFrom; i < docCharTo; i += 1) if (docMap.isSynthetic[i]) return true;
  return false;
}

function computeListItemRange(pmDoc, pmFrom, pmTo) {
  if (typeof pmDoc.resolve !== 'function' || pmFrom >= pmTo) return null;
  const $from = pmDoc.resolve(pmFrom);
  const $to = pmDoc.resolve(pmTo);
  const shared = $from.sharedDepth(pmTo);

  const checkRange = (listDepth, startItemNode, endItemNode, startOuter, endOuter, startIdx, endIdx, afterEnd) => {
    const first = findTextBoundsInNode(startItemNode, startOuter).first;
    const last = findTextBoundsInNode(endItemNode, endOuter).last;
    if (first === -1 || last === -1 || pmFrom > first || pmTo < last) return null;
    const listNode = $from.node(listDepth);
    return {
      pmFrom: startOuter,
      pmTo: afterEnd,
      coversWholeList: startIdx === 0 && endIdx === listNode.childCount - 1,
      listType: listNode.type.name,
      listPmFrom: $from.before(listDepth),
      listPmTo: $from.after(listDepth),
      startItemIndex: startIdx,
      endItemIndex: endIdx,
    };
  };

  if (shared >= 1 && LIST_CONTAINER_TYPES.has($from.node(shared).type.name) && $from.depth > shared && $to.depth > shared) {
    const sNode = $from.node(shared + 1);
    const eNode = $to.node(shared + 1);
    if (LIST_ITEM_TYPES.has(sNode.type.name) && LIST_ITEM_TYPES.has(eNode.type.name)) {
      return checkRange(shared, sNode, eNode, $from.before(shared + 1), $to.before(shared + 1), $from.index(shared), $to.index(shared), $to.after(shared + 1));
    }
  }
  for (let d = shared; d >= 2; d -= 1) {
    const itemNode = $from.node(d);
    if (LIST_ITEM_TYPES.has(itemNode.type.name) && LIST_CONTAINER_TYPES.has($from.node(d - 1).type.name)) {
      const idx = $from.index(d - 1);
      return checkRange(d - 1, itemNode, itemNode, $from.before(d), $from.before(d), idx, idx, $from.after(d));
    }
  }
  return null;
}

function structuralSyntaxBonus(rawExact, startBlock, coversFullTopBlocks, listItemRange) {
  const first = String(rawExact ?? '').replace(/\r\n?/g, '\n').split('\n').find((l) => l.trim() !== '') ?? '';
  if (!first) return 0;
  const type = startBlock.node.type.name;
  if (ATX_HEADING_RE.test(first) && type === 'heading') return coversFullTopBlocks ? 8 : 5;
  if (LIST_LINE_PREFIX_RE.test(first)) return listItemRange ? 8 : (LIST_CONTAINER_TYPES.has(type) ? 5 : 0);
  if (/^\s{0,3}>/.test(first) && (type === 'blockquote' || type === 'callout')) return 6;
  if (isFenceOpen(first) && type === 'codeBlock') return 6;
  if (PIPE_ROW_RE.test(first) && type === 'table') return 6;
  return 0;
}

function headingMatchBonus(blockPath, targetPath) {
  if (!Array.isArray(targetPath) || targetPath.length === 0) return 0;
  if (blockPath.length === targetPath.length && blockPath.every((v, i) => v === targetPath[i])) return 32;
  let tail = 0;
  while (tail < blockPath.length && tail < targetPath.length && blockPath[blockPath.length - 1 - tail] === targetPath[targetPath.length - 1 - tail]) tail += 1;
  if (tail > 0) return Math.min(24, 10 * tail);
  return blockPath.includes(targetPath[targetPath.length - 1]) ? 8 : 0;
}

function blockIndexAround(docMap, at, hit, hitEnd) {
  if (at < docMap.text.length && !docMap.isSynthetic[at] && docMap.blockIndices[at] >= 0) return docMap.blockIndices[at];
  if (at > 0 && !docMap.isSynthetic[at - 1] && docMap.blockIndices[at - 1] >= 0) return docMap.blockIndices[at - 1];
  for (let i = at - 1; i >= hit; i -= 1) if (!docMap.isSynthetic[i] && docMap.blockIndices[i] >= 0) return docMap.blockIndices[i];
  for (let i = at; i < hitEnd; i += 1) if (!docMap.isSynthetic[i] && docMap.blockIndices[i] >= 0) return docMap.blockIndices[i];
  return -1;
}

function resolvePureInsertionInPm(docMap, anchor, targetPath) {
  const rawPre = String(anchor?.prefix ?? '').replace(/\r\n?/g, '\n');
  const rawSuf = String(anchor?.suffix ?? '').replace(/\r\n?/g, '\n');
  if ((!rawPre && !rawSuf) || !docMap.text) return null;

  const seen = new Set();
  const pairs = [];
  const addPair = (pre, suf, priority) => {
    const combined = `${pre}${suf}`;
    const key = `${pre}\0${suf}`;
    if (combined.length < 4 || seen.has(key)) return;
    seen.add(key);
    pairs.push({ pre, combined, priority });
  };

  addPair(rawPre, rawSuf, 3);
  if (!rawPre.includes('\n') && !rawSuf.includes('\n')) {
    addPair(markdownToPlainText(rawPre, { inlineOnly: true }), markdownToPlainText(rawSuf, { inlineOnly: true }), 2);
  }
  addPair(normalizeContextToPlain(rawPre), normalizeContextToPlain(rawSuf), 1);

  let best = null;
  for (const { pre, combined, priority } of pairs) {
    for (let searchFrom = 0; searchFrom <= docMap.text.length - combined.length;) {
      const hit = docMap.text.indexOf(combined, searchFrom);
      if (hit === -1) break;
      searchFrom = hit + 1;
      const at = hit + pre.length;
      const blockIndex = blockIndexAround(docMap, at, hit, hit + combined.length);
      if (blockIndex < 0) continue;
      const block = docMap.blocks[blockIndex];
      const localChar = Math.max(0, Math.min(block.map.text.length, at - block.charStart));
      const { pmFrom } = block.map.toPmRange(localChar, localChar);
      const score = combined.length + headingMatchBonus(block.headingPath, targetPath) + priority;
      if (!best || score > best.score) {
        best = {
          score, pmFrom, pmTo: pmFrom, charFrom: localChar, charTo: localChar,
          blockText: block.map.text, map: block.map, exact: '', rawExact: '',
          spansMultipleTextblocks: false, startBlockIndex: blockIndex, endBlockIndex: blockIndex,
          coversFullTopBlocks: false, topBlockPmFrom: block.offset, topBlockPmTo: block.end, listItemRange: null,
        };
      }
    }
  }
  return best;
}

/**
 * Resolve a backend suggestion or note anchor onto exact ProseMirror `[pmFrom, pmTo]`
 * with structural metadata and duplicate-block disambiguation (CE-3).
 */
export function resolveAnchorInPm(pmDoc, item, opts = {}) {
  const anchor = item?.anchor;
  const rawExact = typeof anchor?.exact === 'string' ? anchor.exact : '';
  const targetPath = Array.isArray(anchor?.headingPath) ? anchor.headingPath : [];

  if (rawExact === '') {
    if (!anchor?.prefix && !anchor?.suffix) return null;
    return resolvePureInsertionInPm(opts?.docMap ?? buildDocPosMap(pmDoc), anchor, targetPath);
  }

  const candidates = buildExactCandidates(rawExact);
  if (candidates.length === 0) return null;
  const docMap = opts?.docMap ?? buildDocPosMap(pmDoc);
  const fullText = docMap.text;
  if (!fullText) return null;

  const rawPre = String(anchor?.prefix ?? '');
  const rawSuf = String(anchor?.suffix ?? '');
  const preClean = normalizeContextToPlain(rawPre);
  const sufClean = normalizeContextToPlain(rawSuf);
  const preInline = !rawPre.includes('\n') ? markdownToPlainText(rawPre, { inlineOnly: true }) : '';
  const sufInline = !rawSuf.includes('\n') ? markdownToPlainText(rawSuf, { inlineOnly: true }) : '';
  const hintFrom = Number.isInteger(item?.resolved?.from) ? item.resolved.from : null;
  const ctxWindow = Math.max(64, preClean.length + 16, sufClean.length + 16);

  let best = null;
  for (const cand of candidates) {
    const needle = cand.text;
    // Markdown offsets can be far away from their plain-text offsets (e.g.
    // after long link URLs). A repeated quote must map one-to-one in order.
    const ordinal = item?.resolved?.nth;
    let requiredHit = null;
    if (Number.isInteger(ordinal)) {
      const hits = [];
      for (let at = fullText.indexOf(needle); at !== -1; at = fullText.indexOf(needle, at + 1)) hits.push(at);
      if (hits.length !== item.resolved.occurrences || hits[ordinal] === undefined) continue;
      requiredHit = hits[ordinal];
    }
    for (let searchFrom = 0; searchFrom <= fullText.length - needle.length;) {
      const hit = fullText.indexOf(needle, searchFrom);
      if (hit === -1) break;
      searchFrom = hit + 1;
      if (requiredHit !== null && hit !== requiredHit) continue;

      const hitEnd = hit + needle.length;
      let firstReal = hit;
      while (firstReal < hitEnd && docMap.isSynthetic[firstReal]) firstReal += 1;
      let lastReal = hitEnd - 1;
      while (lastReal > firstReal && docMap.isSynthetic[lastReal]) lastReal -= 1;
      if (firstReal >= hitEnd || docMap.isSynthetic[firstReal] || docMap.isSynthetic[lastReal]) continue;

      const startBlockIndex = docMap.blockIndices[firstReal];
      const endBlockIndex = docMap.blockIndices[lastReal];
      if (startBlockIndex < 0 || endBlockIndex < 0) continue;

      const startBlock = docMap.blocks[startBlockIndex];
      const endBlock = docMap.blocks[endBlockIndex];
      const { pmFrom, pmTo } = docMap.toPmRange(hit, hitEnd);
      const spansMultipleTextblocks = doesSpanMultipleTextblocks(pmDoc, pmFrom, pmTo, docMap, hit, hitEnd);
      const coversFullTopBlocks = firstReal === startBlock.firstRealChar && lastReal === endBlock.lastRealChar;
      const listItemRange = computeListItemRange(pmDoc, pmFrom, pmTo);

      const before = fullText.slice(Math.max(0, hit - ctxWindow), hit);
      const after = fullText.slice(hitEnd, hitEnd + ctxWindow);
      const preScore = Math.max(commonSuffixScore(before, preClean), preInline ? commonSuffixScore(before, preInline) : 0);
      const sufScore = Math.max(commonPrefixScore(after, sufClean), sufInline ? commonPrefixScore(after, sufInline) : 0);
      const hintTieBreaker = hintFrom !== null ? 0.5 / (1 + Math.abs(hit - hintFrom)) : 0;
      const score = preScore + sufScore
        + headingMatchBonus(startBlock.headingPath, targetPath)
        + structuralSyntaxBonus(rawExact, startBlock, coversFullTopBlocks, listItemRange)
        + cand.priority
        + hintTieBreaker;

      if (!best || score > best.score) {
        const sameTopBlock = startBlockIndex === endBlockIndex;
        best = {
          score, pmFrom, pmTo,
          charFrom: sameTopBlock ? (hit - startBlock.charStart) : hit,
          charTo: sameTopBlock ? (hitEnd - startBlock.charStart) : hitEnd,
          blockText: sameTopBlock ? startBlock.map.text : fullText,
          map: sameTopBlock ? startBlock.map : docMap,
          exact: needle, rawExact, spansMultipleTextblocks, startBlockIndex, endBlockIndex,
          coversFullTopBlocks, topBlockPmFrom: startBlock.offset, topBlockPmTo: endBlock.end, listItemRange,
        };
      }
    }
  }
  return best;
}
