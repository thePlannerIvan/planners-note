/**
 * ProseMirror <-> Disk Markdown Anchor Bridge:
 * - Fast O(B) outline extraction & O(log H) heading lookup
 * - Exact character-to-PM-position mapping (`buildBlockPosMap` & `buildDocPosMap`)
 * - Bidirectional raw-Markdown <-> plain-text projection (`capturePmAnchor` & `resolveAnchorInPm`)
 * - Minimal innermost-textblock targeting for `⌘K` empty selections (`resolveMinimalNoteRange`)
 */
import {
  ATX_HEADING_RE,
  CALLOUT_FIRST_LINE_RE,
  HR_RE,
  isFenceClose,
  isFenceOpen,
  scanMarkdownBlocks,
  splitLinesWithOffsets,
  splitTableRow,
  TABLE_SEP_RE,
} from './blocks.js';
import {
  parseMarkdownToPmDoc,
  serializeNodeToMarkdown,
  splitRawBlocks,
} from './dirty-markdown.js';

const LIST_CONTAINER_TYPES = new Set(['bulletList', 'orderedList', 'taskList']);
const LIST_ITEM_TYPES = new Set(['listItem', 'taskItem']);
const LIST_LINE_PREFIX_RE = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\](?:[ \t]+|$))?/;
const ESCAPED_MD_CHAR_RE = /\\([\\`*_{}[\]()#+\-.!~|<>])/g;

function stripInlineMd(md) {
  let s = String(md ?? '');
  let prev = null;
  let guard = 0;
  // Loop to handle nested inline syntax like `**品类搜索 `60%`**` or `[**bold**](url)`
  while (s !== prev && guard < 4) {
    prev = s;
    guard += 1;
    s = s
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`+([^`]+)`+/g, '$1')
      .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
      .replace(/___([^_]+)___/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/(^|[^*])\*([^*]+)\*/g, '$1$2')
      .replace(/(^|[^_\w])_([^_]+)_(?![\w])/g, '$1$2');
  }
  return s.replace(ESCAPED_MD_CHAR_RE, '$1');
}

function stripUnbalancedInlineMd(md) {
  return stripInlineMd(md)
    .replace(/\*\*|__|~~/g, '')
    .replace(/`+/g, '');
}

function extractPlainTextFromPmJson(jsonNode) {
  const chars = [];
  let pendingSep = false;

  const flushSep = () => {
    if (pendingSep) {
      if (chars.length > 0 && chars[chars.length - 1] !== '\n') {
        chars.push('\n');
      }
      pendingSep = false;
    }
  };

  const walk = (cur) => {
    if (!cur || typeof cur !== 'object') return;
    if (cur.type === 'text') {
      const txt = cur.text ?? '';
      if (txt.length > 0) {
        flushSep();
        for (let i = 0; i < txt.length; i += 1) chars.push(txt[i]);
      }
      return;
    }
    if (cur.type === 'hardBreak') {
      flushSep();
      chars.push('\n');
      return;
    }
    if (cur.type === 'frontmatter') {
      const raw = String(cur.attrs?.raw ?? '');
      if (raw.length > 0) {
        flushSep();
        for (let i = 0; i < raw.length; i += 1) chars.push(raw[i]);
      }
      return;
    }
    if (cur.type === 'horizontalRule' || cur.type === 'docImage') return;

    const children = Array.isArray(cur.content) ? cur.content : [];
    let firstBlockChild = true;
    for (const child of children) {
      const isBlock = child.type !== 'text' && child.type !== 'hardBreak';
      if (isBlock && !firstBlockChild && chars.length > 0) {
        pendingSep = true;
      }
      if (isBlock) firstBlockChild = false;
      walk(child);
    }
  };

  walk(jsonNode);
  return chars.join('');
}

function pmParsedPlainText(rawMd) {
  const normalized = String(rawMd ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) return '';
  try {
    const { doc } = parseMarkdownToPmDoc(normalized);
    return extractPlainTextFromPmJson(doc);
  } catch {
    return '';
  }
}

function normalizeBlockMarkdownToPlain(rawMd) {
  const normalized = String(rawMd ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized) return '';
  const lines = normalized.split('\n');
  const out = [];
  let inFence = null;

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];

    if (inFence) {
      if (isFenceClose(line, inFence.char, inFence.len)) {
        inFence = null;
      } else {
        out.push(line);
      }
      continue;
    }

    const fence = isFenceOpen(line);
    if (fence) {
      inFence = fence;
      continue;
    }

    if (line.trim() === '') continue;
    if (HR_RE.test(line)) continue;
    if (TABLE_SEP_RE.test(line)) continue;
    if (CALLOUT_FIRST_LINE_RE.test(line)) continue;

    // Strip nested blockquote prefixes `> `
    while (/^[ \t]*>[ \t]?/.test(line)) {
      line = line.replace(/^[ \t]*>[ \t]?/, '');
    }
    if (line.trim() === '') continue;

    // ATX heading prefix `### Title ###`
    const hMatch = line.match(ATX_HEADING_RE);
    if (hMatch) {
      const headingBody = (hMatch[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
      if (headingBody) out.push(stripInlineMd(headingBody));
      continue;
    }

    // Pipe table row `| cell 1 | **cell 2** |`
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = splitTableRow(line);
      for (const cell of cells) {
        const cleanCell = stripInlineMd(cell).trim();
        if (cleanCell) out.push(cleanCell);
      }
      continue;
    }

    // List item prefix (including indented nested items & task items)
    if (LIST_LINE_PREFIX_RE.test(line)) {
      line = line.replace(LIST_LINE_PREFIX_RE, '');
    }

    // Strip trailing hardbreak double-space/backslash
    line = line.replace(/(?:[ \t]{2,}|\\)$/, '');
    const cleanLine = stripInlineMd(line);
    if (cleanLine) out.push(cleanLine);
  }

  return out.join('\n');
}

function normalizeContextMd(ctx) {
  const raw = String(ctx ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!raw) return '';
  const hasLeadingNl = raw.startsWith('\n');
  const hasTrailingNl = raw.endsWith('\n');
  const lines = raw.split('\n');
  const out = [];

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (line.trim() === '') continue;
    if (HR_RE.test(line) || TABLE_SEP_RE.test(line) || CALLOUT_FIRST_LINE_RE.test(line)) continue;
    if (isFenceOpen(line)) continue;
    while (/^[ \t]*>[ \t]?/.test(line)) {
      line = line.replace(/^[ \t]*>[ \t]?/, '');
    }
    const hMatch = line.match(ATX_HEADING_RE);
    if (hMatch) {
      line = (hMatch[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = splitTableRow(line).map((c) => stripUnbalancedInlineMd(c).trim()).filter(Boolean);
      if (cells.length) out.push(cells.join('\n'));
      continue;
    } else if (LIST_LINE_PREFIX_RE.test(line)) {
      line = line.replace(LIST_LINE_PREFIX_RE, '');
    }
    const clean = stripUnbalancedInlineMd(line.replace(/(?:[ \t]{2,}|\\)$/, ''));
    if (clean) out.push(clean);
  }

  let joined = out.join('\n');
  if (hasLeadingNl && joined && !joined.startsWith('\n')) joined = `\n${joined}`;
  if (hasTrailingNl && joined && !joined.endsWith('\n')) joined = `${joined}\n`;
  return joined;
}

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
        if (!isSynthetic[lastIdx]) {
          pmTo = pmEnds[lastIdx] ?? pmFrom;
        }
      }
      return { pmFrom, pmTo: Math.max(pmFrom, pmTo) };
    },
    pmRangeToCharRange(pmFrom, pmTo) {
      const maxIdx = chars.length;
      let charFrom = -1;
      let charTo = -1;
      for (let i = 0; i < maxIdx; i += 1) {
        if (isSynthetic[i]) continue;
        if (charFrom === -1 && pmEnds[i] > pmFrom && pmStarts[i] < pmTo) {
          charFrom = i;
        }
        if (pmStarts[i] < pmTo && pmEnds[i] > pmFrom) {
          charTo = i + 1;
        }
      }
      if (charFrom === -1) {
        let insertIdx = maxIdx;
        for (let i = 0; i < maxIdx; i += 1) {
          if (!isSynthetic[i] && pmStarts[i] >= pmFrom) {
            insertIdx = i;
            break;
          }
        }
        return { charFrom: insertIdx, charTo: insertIdx };
      }
      return { charFrom, charTo };
    },
  };
}

/**
 * Build exact char-offset -> ProseMirror position map for a top-level block node.
 */
export function buildBlockPosMap(node, blockStartPos) {
  const chars = [];
  const pmStarts = [];
  const pmEnds = [];
  const isSynthetic = [];
  let pendingSep = null;

  const flushSep = (nextRealPmStart) => {
    if (pendingSep) {
      if (chars.length > 0 && chars[chars.length - 1] !== '\n') {
        chars.push('\n');
        pmStarts.push(pendingSep.prevEndPos);
        pmEnds.push(nextRealPmStart);
        isSynthetic.push(true);
      }
      pendingSep = null;
    }
  };

  const walk = (cur, basePos) => {
    if (cur.isText) {
      const txt = cur.text ?? '';
      if (txt.length > 0) {
        flushSep(basePos);
        for (let i = 0; i < txt.length; i += 1) {
          chars.push(txt[i]);
          pmStarts.push(basePos + i);
          pmEnds.push(basePos + i + 1);
          isSynthetic.push(false);
        }
      }
      return;
    }
    if (cur.type.name === 'hardBreak') {
      flushSep(basePos);
      chars.push('\n');
      pmStarts.push(basePos);
      pmEnds.push(basePos + 1);
      isSynthetic.push(false);
      return;
    }
    if (cur.isLeaf) return;

    let firstBlockChild = true;
    cur.forEach((child, childOffset) => {
      const childPos = basePos + 1 + childOffset;
      if (child.isBlock && !firstBlockChild && chars.length > 0) {
        const prevEndPos = pmEnds.length > 0 ? pmEnds[pmEnds.length - 1] : childPos;
        pendingSep = { prevEndPos };
      }
      if (child.isBlock) firstBlockChild = false;
      walk(child, childPos);
    });
  };

  if (node.type.name === 'frontmatter') {
    const raw = String(node.attrs?.raw ?? '');
    for (let i = 0; i < raw.length; i += 1) {
      chars.push(raw[i]);
      pmStarts.push(blockStartPos);
      pmEnds.push(blockStartPos + 1);
      isSynthetic.push(false);
    }
  } else {
    walk(node, blockStartPos);
  }

  // Sentinel end position
  pmStarts.push(blockStartPos + node.nodeSize - (node.isAtom ? 0 : 1));
  const helpers = buildPosMapHelpers(chars, pmStarts, pmEnds, isSynthetic, blockStartPos + 1);
  return {
    text: chars.join(''),
    pmPositions: pmStarts,
    pmEnds,
    isSynthetic,
    ...helpers,
  };
}

/**
 * Build a unified document-level char-offset -> ProseMirror position map across all top-level blocks.
 */
export function buildDocPosMap(pmDoc) {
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
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= lvl) {
        headingStack.pop();
      }
      headingStack.push({ level: lvl, text: node.textContent ?? '' });
    }
    const map = buildBlockPosMap(node, offset);
    const bText = map.text;

    if (bText.length > 0 && chars.length > 0 && chars[chars.length - 1] !== '\n') {
      const prevEndPos = pmEnds[pmEnds.length - 1] ?? offset;
      const nextStartPos = map.pmPositions[0] ?? (offset + 1);
      chars.push('\n');
      pmStarts.push(prevEndPos);
      pmEnds.push(nextStartPos);
      isSynthetic.push(true);
      blockIndices.push(-1);
    }

    const charStart = chars.length;
    let firstRealChar = -1;
    let lastRealChar = -1;
    for (let i = 0; i < bText.length; i += 1) {
      const docIdx = chars.length;
      chars.push(bText[i]);
      pmStarts.push(map.pmPositions[i]);
      pmEnds.push(map.pmEnds[i]);
      isSynthetic.push(map.isSynthetic[i]);
      blockIndices.push(index);
      if (!map.isSynthetic[i]) {
        if (firstRealChar === -1) firstRealChar = docIdx;
        lastRealChar = docIdx;
      }
    }
    const charEnd = chars.length;

    blocks.push({
      index,
      node,
      offset,
      end: offset + node.nodeSize,
      headingPath: headingStack.map((h) => h.text),
      map,
      charStart,
      charEnd,
      firstRealChar,
      lastRealChar,
    });
  });

  pmStarts.push(pmDoc.content?.size ?? 0);
  const helpers = buildPosMapHelpers(chars, pmStarts, pmEnds, isSynthetic, 1);
  return {
    text: chars.join(''),
    pmPositions: pmStarts,
    pmEnds,
    isSynthetic,
    blockIndices,
    blocks,
    ...helpers,
  };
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
      text: node.type.name === 'frontmatter'
        ? String(node.attrs?.raw ?? '')
        : node.textContent,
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
    if (offset > pmPos) return;
    if (node.type.name === 'heading') {
      const lvl = node.attrs?.level ?? 1;
      while (stack.length > 0 && stack[stack.length - 1].level >= lvl) stack.pop();
      stack.push({ level: lvl, text: node.textContent ?? '' });
    }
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
  return {
    startIdx: headingBlockIdx,
    endIdx,
    pmFrom: blocks[headingBlockIdx].pmFrom,
    pmTo: blocks[endIdx].pmTo,
  };
}

const ASCII_PUNCT_RE = /^[\\`*_{}[\]()#+\-.!~|<>]$/;
const ASCII_WORD_RE = /^[A-Za-z0-9]$/;
const CJK_CHAR_RE = /^[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]$/;

function findClosingBackticks(str, from, end, runLen) {
  let j = from;
  while (j < end) {
    if (str[j] === '`') {
      let k = 0;
      while (j + k < end && str[j + k] === '`') k += 1;
      if (k === runLen) return j;
      j += k;
      continue;
    }
    j += 1;
  }
  return -1;
}

function findClosingBracket(str, from, end) {
  let depth = 0;
  let j = from;
  while (j < end) {
    const ch = str[j];
    if (ch === '\\' && j + 1 < end) {
      j += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (j + run < end && str[j + run] === '`') run += 1;
      const close = findClosingBackticks(str, j + run, end, run);
      if (close !== -1) {
        j = close + run;
        continue;
      }
      j += run;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      if (depth === 0) return j;
      depth -= 1;
    }
    j += 1;
  }
  return -1;
}

function findClosingParen(str, from, end) {
  let depth = 0;
  let quote = null;
  let j = from;
  while (j < end) {
    const ch = str[j];
    if (ch === '\\' && j + 1 < end) {
      j += 2;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      j += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      if (depth === 0) return j;
      depth -= 1;
    }
    j += 1;
  }
  return -1;
}

function findClosingDelim(str, from, end, delim) {
  const len = delim.length;
  const ch = delim[0];
  let j = from;
  while (j <= end - len) {
    const cur = str[j];
    if (cur === '\\' && j + 1 < end) {
      j += 2;
      continue;
    }
    if (cur === '`') {
      let run = 0;
      while (j + run < end && str[j + run] === '`') run += 1;
      const close = findClosingBackticks(str, j + run, end, run);
      if (close !== -1) {
        j = close + run;
        continue;
      }
      j += run;
      continue;
    }
    if (cur === '[') {
      const cb = findClosingBracket(str, j + 1, end);
      if (cb !== -1 && cb + 1 < end && str[cb + 1] === '(') {
        const cp = findClosingParen(str, cb + 2, end);
        if (cp !== -1) {
          j = cp + 1;
          continue;
        }
      }
    }
    if (cur === ch) {
      let run = 0;
      while (j + run < end && str[j + run] === ch) run += 1;
      const prevChar = j > from ? str[j - 1] : '';
      const canClose = j > from && prevChar && !/\s/.test(prevChar);
      if (len === 1) {
        if (run === 1 || run === 3) {
          const closeIdx = j;
          const afterChar = closeIdx + 1 < end ? str[closeIdx + 1] : '';
          const intrawordBlocked = ch === '_' && afterChar && ASCII_WORD_RE.test(afterChar);
          if (canClose && !intrawordBlocked) return closeIdx;
        }
      } else if (run >= len) {
        const closeIdx = j + run - len;
        const afterChar = closeIdx + len < end ? str[closeIdx + len] : '';
        const intrawordBlocked = ch === '_' && afterChar && ASCII_WORD_RE.test(afterChar);
        if (canClose && !intrawordBlocked) return closeIdx;
      }
      j += run;
      continue;
    }
    j += 1;
  }
  return -1;
}

function scanInlineMarkdown(str, start, end, baseOffset, state) {
  let i = start;
  const emitChar = (ch, rawStart, rawEnd) => {
    state.flushSep();
    state.chars.push(ch);
    state.rawStarts.push(rawStart);
    state.rawEnds.push(rawEnd);
    state.isSynthetic.push(false);
  };

  while (i < end) {
    const ch = str[i];

    // 1. Backslash escape
    if (ch === '\\' && i + 1 < end && ASCII_PUNCT_RE.test(str[i + 1])) {
      emitChar(str[i + 1], baseOffset + i, baseOffset + i + 2);
      i += 2;
      continue;
    }

    // 2. Inline code span (`...`)
    if (ch === '`') {
      let run = 0;
      while (i + run < end && str[i + run] === '`') run += 1;
      const close = findClosingBackticks(str, i + run, end, run);
      if (close !== -1) {
        let innerStart = i + run;
        let innerEnd = close;
        if (
          innerEnd - innerStart >= 2
          && str[innerStart] === ' '
          && str[innerEnd - 1] === ' '
          && str.slice(innerStart, innerEnd).trim().length > 0
        ) {
          innerStart += 1;
          innerEnd -= 1;
        }
        state.flushSep();
        const plainStart = state.chars.length;
        for (let k = innerStart; k < innerEnd; k += 1) {
          emitChar(str[k], baseOffset + k, baseOffset + k + 1);
        }
        const plainEnd = state.chars.length;
        if (plainEnd > plainStart) {
          state.inlineSpans.push({
            plainStart,
            plainEnd,
            rawStart: baseOffset + i,
            rawEnd: baseOffset + close + run,
            type: 'code',
          });
        }
        i = close + run;
        continue;
      }
      for (let k = 0; k < run; k += 1) emitChar('`', baseOffset + i + k, baseOffset + i + k + 1);
      i += run;
      continue;
    }

    // 3. Inline image `![alt](src)` -> dirty-markdown emits literal `![alt](src)`
    if (ch === '!' && i + 1 < end && str[i + 1] === '[') {
      const cb = findClosingBracket(str, i + 2, end);
      if (cb !== -1 && cb + 1 < end && str[cb + 1] === '(') {
        const cp = findClosingParen(str, cb + 2, end);
        if (cp !== -1) {
          for (let k = i; k <= cp; k += 1) emitChar(str[k], baseOffset + k, baseOffset + k + 1);
          i = cp + 1;
          continue;
        }
      }
    }

    // 4. Inline link `[label](url)`
    if (ch === '[') {
      const cb = findClosingBracket(str, i + 1, end);
      if (cb !== -1 && cb + 1 < end && str[cb + 1] === '(') {
        const cp = findClosingParen(str, cb + 2, end);
        if (cp !== -1) {
          state.flushSep();
          const plainStart = state.chars.length;
          scanInlineMarkdown(str, i + 1, cb, baseOffset, state);
          const plainEnd = state.chars.length;
          if (plainEnd > plainStart) {
            state.inlineSpans.push({
              plainStart,
              plainEnd,
              rawStart: baseOffset + i,
              rawEnd: baseOffset + cp + 1,
              type: 'link',
            });
          }
          i = cp + 1;
          continue;
        }
      }
    }

    // 5. Delimited inline marks (`***`, `___`, `**`, `__`, `~~`, `*`, `_`)
    if (ch === '*' || ch === '_' || ch === '~') {
      let run = 0;
      while (i + run < end && str[i + run] === ch) run += 1;
      const prevChar = i > start ? str[i - 1] : '';
      const nextAfter = (len) => (i + len < end ? str[i + len] : '');
      const tryDelim = (len, type) => {
        if (run < len) return false;
        const after = nextAfter(len);
        if (!after || /\s/.test(after)) return false;
        if (ch === '_' && prevChar && ASCII_WORD_RE.test(prevChar)) return false;
        if (len === 1 && run > 1) return false;
        const delim = ch.repeat(len);
        const close = findClosingDelim(str, i + len, end, delim);
        if (close === -1) return false;
        state.flushSep();
        const plainStart = state.chars.length;
        scanInlineMarkdown(str, i + len, close, baseOffset, state);
        const plainEnd = state.chars.length;
        if (plainEnd > plainStart) {
          state.inlineSpans.push({
            plainStart,
            plainEnd,
            rawStart: baseOffset + i,
            rawEnd: baseOffset + close + len,
            type,
          });
        }
        i = close + len;
        return true;
      };

      if (ch === '~') {
        if (tryDelim(2, 'strike')) continue;
      } else {
        if (tryDelim(3, 'boldItalic')) continue;
        if (tryDelim(2, 'bold')) continue;
        if (tryDelim(1, 'italic')) continue;
      }
      for (let k = 0; k < run; k += 1) emitChar(ch, baseOffset + i + k, baseOffset + i + k + 1);
      i += run;
      continue;
    }

    emitChar(ch, baseOffset + i, baseOffset + i + 1);
    i += 1;
  }
}

function splitTableRowWithOffsets(rawMd, lineFrom, lineTo) {
  let s = lineFrom;
  let e = lineTo;
  while (s < e && (rawMd[s] === ' ' || rawMd[s] === '\t')) s += 1;
  while (e > s && (rawMd[e - 1] === ' ' || rawMd[e - 1] === '\t')) e -= 1;
  if (s < e && rawMd[s] === '|') s += 1;
  if (e > s && rawMd[e - 1] === '|') e -= 1;

  const cells = [];
  let cellStart = s;
  for (let i = s; i < e; i += 1) {
    if (rawMd[i] === '\\' && i + 1 < e) {
      i += 1;
      continue;
    }
    if (rawMd[i] === '|') {
      cells.push({ from: cellStart, to: i });
      cellStart = i + 1;
    }
  }
  cells.push({ from: cellStart, to: e });

  return cells.map((c) => {
    let cs = c.from;
    let ce = c.to;
    while (cs < ce && (rawMd[cs] === ' ' || rawMd[cs] === '\t')) cs += 1;
    while (ce > cs && (rawMd[ce - 1] === ' ' || rawMd[ce - 1] === '\t')) ce -= 1;
    return { from: cs, to: ce };
  });
}

function scanParagraphLines(rawMd, lineEntries, baseOffset, state) {
  for (let idx = 0; idx < lineEntries.length; idx += 1) {
    const entry = lineEntries[idx];
    let s = entry.from;
    let e = entry.to;
    if (idx > 0) {
      while (s < e && (rawMd[s] === ' ' || rawMd[s] === '\t')) s += 1;
    }
    const hasNext = idx + 1 < lineEntries.length;
    let isHardBreak = false;
    let hbStart = e;
    if (hasNext) {
      if (e - s >= 2 && rawMd[e - 1] === ' ' && rawMd[e - 2] === ' ') {
        isHardBreak = true;
        while (e > s && rawMd[e - 1] === ' ') e -= 1;
        hbStart = e;
      } else if (e > s && rawMd[e - 1] === '\\') {
        isHardBreak = true;
        e -= 1;
        hbStart = e;
      }
    }
    scanInlineMarkdown(rawMd, s, e, baseOffset, state);
    if (hasNext) {
      const nextEntry = lineEntries[idx + 1];
      if (isHardBreak) {
        state.flushSep();
        state.chars.push('\n');
        state.rawStarts.push(baseOffset + hbStart);
        state.rawEnds.push(baseOffset + nextEntry.from);
        state.isSynthetic.push(false);
      } else {
        const prevChar = state.chars.length > 0 ? state.chars[state.chars.length - 1] : '';
        let ns = nextEntry.from;
        while (ns < nextEntry.to && (rawMd[ns] === ' ' || rawMd[ns] === '\t')) ns += 1;
        const nextChar = ns < nextEntry.to ? rawMd[ns] : '';
        if (!CJK_CHAR_RE.test(prevChar) && !CJK_CHAR_RE.test(nextChar)) {
          state.flushSep();
          state.chars.push(' ');
          state.rawStarts.push(baseOffset + entry.to);
          state.rawEnds.push(baseOffset + nextEntry.from);
          state.isSynthetic.push(false);
        }
      }
    }
  }
}

function scanRawLinesAsBlocks(rawMd, lineEntries, baseOffset, state) {
  let idx = 0;
  while (idx < lineEntries.length) {
    const cur = lineEntries[idx];
    const txt = rawMd.slice(cur.from, cur.to);
    if (txt.trim() === '') {
      idx += 1;
      continue;
    }

    // Nested blockquote
    if (/^\s{0,3}>/.test(txt)) {
      const qLines = [];
      while (idx < lineEntries.length) {
        const t = rawMd.slice(lineEntries[idx].from, lineEntries[idx].to);
        if (t.trim() === '') break;
        const m = t.match(/^[ \t]{0,3}>[ \t]?/);
        const skip = m ? m[0].length : 0;
        qLines.push({ from: lineEntries[idx].from + skip, to: lineEntries[idx].to });
        idx += 1;
      }
      state.markPendingSep();
      scanRawLinesAsBlocks(rawMd, qLines, baseOffset, state);
      continue;
    }

    // List item line
    const listMatch = txt.match(LIST_LINE_PREFIX_RE);
    if (listMatch) {
      state.markPendingSep();
      const itemLines = [{ from: cur.from + listMatch[0].length, to: cur.to }];
      idx += 1;
      while (idx < lineEntries.length) {
        const nt = rawMd.slice(lineEntries[idx].from, lineEntries[idx].to);
        if (nt.trim() === '' || LIST_LINE_PREFIX_RE.test(nt) || /^\s{0,3}>/.test(nt) || ATX_HEADING_RE.test(nt) || isFenceOpen(nt)) {
          break;
        }
        itemLines.push(lineEntries[idx]);
        idx += 1;
      }
      scanParagraphLines(rawMd, itemLines, baseOffset, state);
      continue;
    }

    // Heading
    const hMatch = txt.match(ATX_HEADING_RE);
    if (hMatch) {
      state.markPendingSep();
      const prefixLen = txt.indexOf(hMatch[1]) + hMatch[1].length;
      let hs = cur.from + prefixLen;
      while (hs < cur.to && (rawMd[hs] === ' ' || rawMd[hs] === '\t')) hs += 1;
      const trimmedEnd = rawMd.slice(hs, cur.to).replace(/[ \t]+#+[ \t]*$/, '').replace(/[ \t]+$/, '');
      scanInlineMarkdown(rawMd, hs, hs + trimmedEnd.length, baseOffset, state);
      idx += 1;
      continue;
    }

    // Plain paragraph run
    state.markPendingSep();
    const pLines = [cur];
    idx += 1;
    while (idx < lineEntries.length) {
      const nt = rawMd.slice(lineEntries[idx].from, lineEntries[idx].to);
      if (nt.trim() === '' || LIST_LINE_PREFIX_RE.test(nt) || /^\s{0,3}>/.test(nt) || ATX_HEADING_RE.test(nt) || isFenceOpen(nt)) {
        break;
      }
      pLines.push(lineEntries[idx]);
      idx += 1;
    }
    scanParagraphLines(rawMd, pLines, baseOffset, state);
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
    markPendingSep() {
      if (this.chars.length > 0) this.pendingSep = true;
    },
    flushSep() {
      if (this.pendingSep) {
        if (this.chars.length > 0 && this.chars[this.chars.length - 1] !== '\n') {
          const prevEnd = this.rawEnds[this.rawEnds.length - 1] ?? baseOffset;
          this.chars.push('\n');
          this.rawStarts.push(prevEnd);
          this.rawEnds.push(prevEnd);
          this.isSynthetic.push(true);
        }
        this.pendingSep = false;
      }
    },
  };

  const blocks = scanMarkdownBlocks(src, {
    allowFrontmatter: true,
    detectCallout: true,
    includeHeadingText: false,
    includeParsedTable: false,
  });

  for (const blk of blocks) {
    if (blk.type === 'rule' || blk.type === 'image') continue;

    if (blk.type === 'frontmatter') {
      state.markPendingSep();
      for (let i = blk.from; i < blk.to; i += 1) {
        state.flushSep();
        state.chars.push(src[i]);
        state.rawStarts.push(baseOffset + i);
        state.rawEnds.push(baseOffset + i + 1);
        state.isSynthetic.push(false);
      }
      continue;
    }

    const relLines = splitLinesWithOffsets(blk.raw).map((l) => ({
      from: blk.from + l.from,
      to: blk.from + l.to,
      text: l.text,
    }));

    if (blk.type === 'code') {
      state.markPendingSep();
      const open = isFenceOpen(relLines[0]?.text ?? '');
      const hasClose = open && relLines.length > 1 && isFenceClose(relLines[relLines.length - 1].text, open.char, open.len);
      const inner = open ? relLines.slice(1, hasClose ? relLines.length - 1 : relLines.length) : relLines;
      for (let li = 0; li < inner.length; li += 1) {
        const line = inner[li];
        for (let i = line.from; i < line.to; i += 1) {
          state.flushSep();
          state.chars.push(src[i]);
          state.rawStarts.push(baseOffset + i);
          state.rawEnds.push(baseOffset + i + 1);
          state.isSynthetic.push(false);
        }
        if (li + 1 < inner.length) {
          state.flushSep();
          state.chars.push('\n');
          state.rawStarts.push(baseOffset + line.to);
          state.rawEnds.push(baseOffset + inner[li + 1].from);
          state.isSynthetic.push(false);
        }
      }
      continue;
    }

    if (blk.type === 'heading') {
      state.markPendingSep();
      const line = relLines[0];
      if (line) {
        const hMatch = line.text.match(ATX_HEADING_RE);
        if (hMatch) {
          const hashEnd = line.text.indexOf(hMatch[1]) + hMatch[1].length;
          let hs = line.from + hashEnd;
          while (hs < line.to && (src[hs] === ' ' || src[hs] === '\t')) hs += 1;
          const cleanStr = src.slice(hs, line.to).replace(/[ \t]+#+[ \t]*$/, '').replace(/[ \t]+$/, '');
          scanInlineMarkdown(src, hs, hs + cleanStr.length, baseOffset, state);
        }
      }
      continue;
    }

    if (blk.type === 'table') {
      for (const line of relLines) {
        if (line.text.trim() === '' || TABLE_SEP_RE.test(line.text)) continue;
        const cells = splitTableRowWithOffsets(src, line.from, line.to);
        for (const cell of cells) {
          if (cell.to <= cell.from) continue;
          state.markPendingSep();
          scanInlineMarkdown(src, cell.from, cell.to, baseOffset, state);
        }
      }
      continue;
    }

    if (blk.type === 'callout') {
      const bodyLines = relLines.slice(1).map((l) => {
        const m = l.text.match(/^[ \t]{0,3}>[ \t]?/);
        const skip = m ? m[0].length : 0;
        return { from: l.from + skip, to: l.to };
      });
      scanRawLinesAsBlocks(src, bodyLines, baseOffset, state);
      continue;
    }

    if (blk.type === 'quote') {
      const bodyLines = relLines.map((l) => {
        const m = l.text.match(/^[ \t]{0,3}>[ \t]?/);
        const skip = m ? m[0].length : 0;
        return { from: l.from + skip, to: l.to };
      });
      scanRawLinesAsBlocks(src, bodyLines, baseOffset, state);
      continue;
    }

    if (blk.type === 'list') {
      scanRawLinesAsBlocks(src, relLines.map((l) => ({ from: l.from, to: l.to })), baseOffset, state);
      continue;
    }

    // Paragraph
    state.markPendingSep();
    scanParagraphLines(src, relLines.map((l) => ({ from: l.from, to: l.to })), baseOffset, state);
  }

  return {
    text: state.chars.join(''),
    chars: state.chars,
    rawStarts: state.rawStarts,
    rawEnds: state.rawEnds,
    isSynthetic: state.isSynthetic,
    inlineSpans: state.inlineSpans,
  };
}

function projectPlainRangeToRaw(rawMap, pStart, pEnd) {
  const maxIdx = rawMap.chars.length;
  const cf = Math.max(0, Math.min(maxIdx, pStart));
  const ct = Math.max(cf, Math.min(maxIdx, pEnd));
  if (ct <= cf) return null;

  let firstIdx = cf;
  while (firstIdx < ct && rawMap.isSynthetic[firstIdx]) firstIdx += 1;
  let lastIdx = ct - 1;
  while (lastIdx > firstIdx && rawMap.isSynthetic[lastIdx]) lastIdx -= 1;
  if (firstIdx >= ct || rawMap.isSynthetic[firstIdx] || rawMap.isSynthetic[lastIdx]) {
    return null;
  }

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
  if (rawMap.text === pmMapText) {
    return projectPlainRangeToRaw(rawMap, selFrom, selTo);
  }
  const needle = pmMapText.slice(selFrom, selTo) || fallbackPlain;
  if (!needle) return null;

  const beforeCtx = pmMapText.slice(Math.max(0, selFrom - 32), selFrom);
  const afterCtx = pmMapText.slice(selTo, selTo + 32);

  let best = null;
  let searchFrom = 0;
  while (searchFrom <= rawMap.text.length - needle.length) {
    const hit = rawMap.text.indexOf(needle, searchFrom);
    if (hit === -1) break;
    searchFrom = hit + 1;

    const rBefore = rawMap.text.slice(Math.max(0, hit - 32), hit);
    const rAfter = rawMap.text.slice(hit + needle.length, hit + needle.length + 32);
    const ctxScore = commonSuffixScore(rBefore, beforeCtx) + commonPrefixScore(rAfter, afterCtx);
    const dist = Math.abs(hit - selFrom);
    if (!best || ctxScore > best.ctxScore || (ctxScore === best.ctxScore && dist < best.dist)) {
      best = { hit, ctxScore, dist };
    }
  }
  if (!best) return null;
  return projectPlainRangeToRaw(rawMap, best.hit, best.hit + needle.length);
}

function buildTopBlockSlicePosMap(pmDoc, startBlockIdx, endBlockIdx) {
  if (startBlockIdx === endBlockIdx) {
    let offset = 0;
    for (let i = 0; i < startBlockIdx; i += 1) offset += pmDoc.child(i).nodeSize;
    return buildBlockPosMap(pmDoc.child(startBlockIdx), offset);
  }
  const chars = [];
  const pmStarts = [];
  const pmEnds = [];
  const isSynthetic = [];
  let offset = 0;
  for (let i = 0; i < pmDoc.childCount; i += 1) {
    const node = pmDoc.child(i);
    if (i >= startBlockIdx && i <= endBlockIdx) {
      const m = buildBlockPosMap(node, offset);
      if (m.text.length > 0 && chars.length > 0 && chars[chars.length - 1] !== '\n') {
        const prevEndPos = pmEnds[pmEnds.length - 1] ?? offset;
        const nextStartPos = m.pmPositions[0] ?? (offset + 1);
        chars.push('\n');
        pmStarts.push(prevEndPos);
        pmEnds.push(nextStartPos);
        isSynthetic.push(true);
      }
      for (let k = 0; k < m.text.length; k += 1) {
        chars.push(m.text[k]);
        pmStarts.push(m.pmPositions[k]);
        pmEnds.push(m.pmEnds[k]);
        isSynthetic.push(m.isSynthetic[k]);
      }
    }
    offset += node.nodeSize;
  }
  const helpers = buildPosMapHelpers(chars, pmStarts, pmEnds, isSynthetic, 1);
  return {
    text: chars.join(''),
    pmPositions: pmStarts,
    pmEnds,
    isSynthetic,
    ...helpers,
  };
}

function fallbackInnermostTextblockMarkdown(doc, start, end, exactPlain) {
  if (typeof doc.resolve !== 'function') return exactPlain;
  const $from = doc.resolve(start);
  const $to = doc.resolve(end);
  if ($from.sameParent($to) && $from.parent.isTextblock) {
    const tbMd = serializeNodeToMarkdown($from.parent.toJSON());
    if (tbMd) {
      const tbPos = $from.before($from.depth);
      const tbMap = buildBlockPosMap($from.parent, tbPos);
      const { charFrom, charTo } = tbMap.pmRangeToCharRange(start, end);
      const tbRawMap = buildMarkdownRawToPlainMap(tbMd, 0);
      const proj = alignPlainSliceInRawMap(tbRawMap, tbMap.text, charFrom, charTo, exactPlain);
      if (proj) return tbMd.slice(proj.rawFrom, proj.rawTo);
      if (charFrom === 0 && charTo === tbMap.text.length) return tbMd;
    }
  }
  return exactPlain;
}

const LEAF_ITEM_TYPES = new Set(['listItem', 'taskItem', 'tableCell', 'tableHeader']);

/**
 * Determine the minimal ProseMirror range for creating a note (`⌘K`):
 * - If selection is non-empty, return `{ from, to }` verbatim.
 * - If selection is empty, return the innermost textblock (`paragraph`, `heading`, `codeBlock`, etc.)
 *   containing the cursor — NEVER swallowing an enclosing `bulletList`, `orderedList`, `taskList`, or `table`.
 */
export function resolveMinimalNoteRange(pmState) {
  const { from, to, empty, $from } = pmState.selection;
  if (!empty) return { from, to };
  if ($from.depth >= 1 && $from.parent.isTextblock) {
    return { from: $from.start($from.depth), to: $from.end($from.depth) };
  }
  for (let d = $from.depth; d >= 1; d -= 1) {
    const node = $from.node(d);
    if (node.isTextblock || LEAF_ITEM_TYPES.has(node.type.name)) {
      return { from: $from.start(d), to: $from.end(d) };
    }
  }
  if ($from.depth >= 1) {
    return { from: $from.start($from.depth), to: $from.end($from.depth) };
  }
  return { from, to };
}

/**
 * Capture a sidecar-compatible anchor `{ headingPath, exact, prefix, suffix, from, to, pmFrom, pmTo }`
 * from a ProseMirror selection, projecting formatted selections back to exact minimal raw Markdown
 * substrings without ever swallowing an enclosing list or table.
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

      // Fast path: 1:1 top-level block alignment between PM doc and serialized Markdown
      if (rawBlocks.length === doc.childCount && endBlockIdx < rawBlocks.length) {
        const rawStart = rawBlocks[startBlockIdx].from;
        const rawEnd = rawBlocks[endBlockIdx].to;
        const rawSlice = fullMarkdown.slice(rawStart, rawEnd);
        const pmSliceMap = buildTopBlockSlicePosMap(doc, startBlockIdx, endBlockIdx);
        const { charFrom, charTo } = pmSliceMap.pmRangeToCharRange(start, end);
        const rawMap = buildMarkdownRawToPlainMap(rawSlice, rawStart);
        projected = alignPlainSliceInRawMap(rawMap, pmSliceMap.text, charFrom, charTo, exactPlain);
      }

      // General path: full-document raw-to-plain projection (handles mixed task/bullet block splits, etc.)
      if (!projected) {
        const docMap = buildDocPosMap(doc);
        const { charFrom, charTo } = docMap.pmRangeToCharRange(start, end);
        const fullRawMap = buildMarkdownRawToPlainMap(fullMarkdown, 0);
        projected = alignPlainSliceInRawMap(fullRawMap, docMap.text, charFrom, charTo, exactPlain);
      }
    }

    if (projected && projected.rawTo > projected.rawFrom) {
      mdFrom = projected.rawFrom;
      mdTo = projected.rawTo;
      exact = fullMarkdown.slice(mdFrom, mdTo);
    } else if (exactPlain) {
      // Last-resort fallback: ONLY project within the innermost textblock — NEVER swallow a parent list/table!
      const localMd = fallbackInnermostTextblockMarkdown(doc, start, end, exactPlain);
      const idxLocal = localMd ? fullMarkdown.indexOf(localMd) : -1;
      if (idxLocal !== -1) {
        mdFrom = idxLocal;
        mdTo = idxLocal + localMd.length;
        exact = localMd;
      } else {
        const idxPlain = fullMarkdown.indexOf(exactPlain);
        if (idxPlain !== -1) {
          mdFrom = idxPlain;
          mdTo = idxPlain + exactPlain.length;
          exact = exactPlain;
        } else {
          exact = localMd || exactPlain;
        }
      }
    }

    prefix = fullMarkdown.slice(Math.max(0, mdFrom - 48), mdFrom);
    suffix = fullMarkdown.slice(mdTo, Math.min(fullMarkdown.length, mdTo + 48));
  } else {
    const prePlain = doc.textBetween(Math.max(0, start - 48), start, '\n', ' ');
    const sufPlain = doc.textBetween(end, Math.min(doc.content.size, end + 48), '\n', ' ');
    prefix = prePlain;
    suffix = sufPlain;
  }

  return {
    from: mdFrom,
    to: mdTo,
    pmFrom: start,
    pmTo: end,
    headingPath,
    exact,
    prefix,
    suffix,
  };
}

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

function buildExactCandidates(rawExact) {
  const normalizedRaw = String(rawExact ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalizedRaw) return [];

  const byText = new Map();
  const add = (text, priority) => {
    if (!text) return;
    const prev = byText.get(text);
    if (prev === undefined || priority > prev) {
      byText.set(text, priority);
    }
  };

  add(normalizedRaw, 4);
  add(stripInlineMd(normalizedRaw), 3);

  const blockPlain = normalizeBlockMarkdownToPlain(normalizedRaw);
  add(blockPlain, 2);

  const pmPlain = pmParsedPlainText(normalizedRaw);
  add(pmPlain, 2);

  // Fallback for partial drag selections crossing half of an inline delimiter (e.g. `数字**：64.27%`)
  add(stripUnbalancedInlineMd(normalizedRaw), 1);
  if (blockPlain) add(stripUnbalancedInlineMd(blockPlain), 1);

  return [...byText.entries()]
    .map(([text, priority]) => ({ text, priority }))
    .sort((a, b) => b.priority - a.priority);
}

function findFirstTextPosInNode(node, nodeOuterPos) {
  let found = -1;
  if (typeof node.descendants !== 'function') return found;
  node.descendants((child, relPos) => {
    if (found !== -1) return false;
    if (child.isText && (child.text?.length ?? 0) > 0) {
      found = nodeOuterPos + 1 + relPos;
      return false;
    }
    return true;
  });
  return found;
}

function findLastTextEndPosInNode(node, nodeOuterPos) {
  let found = -1;
  if (typeof node.descendants !== 'function') return found;
  node.descendants((child, relPos) => {
    if (child.isText && (child.text?.length ?? 0) > 0) {
      found = nodeOuterPos + 1 + relPos + child.nodeSize;
    }
    return true;
  });
  return found;
}

function doesSpanMultipleTextblocks(pmDoc, pmFrom, pmTo, docMap, docCharFrom, docCharTo) {
  if (typeof pmDoc.resolve === 'function') {
    const $from = pmDoc.resolve(pmFrom);
    const $to = pmDoc.resolve(pmTo);
    const findTextblockStart = ($pos) => {
      for (let d = $pos.depth; d >= 1; d -= 1) {
        if ($pos.node(d).isTextblock) return $pos.before(d);
      }
      return $pos.depth >= 1 ? $pos.before($pos.depth) : -1;
    };
    return findTextblockStart($from) !== findTextblockStart($to);
  }
  for (let i = docCharFrom; i < docCharTo; i += 1) {
    if (docMap.isSynthetic[i]) return true;
  }
  return false;
}

function computeListItemRange(pmDoc, pmFrom, pmTo) {
  if (typeof pmDoc.resolve !== 'function' || pmFrom >= pmTo) return null;
  const $from = pmDoc.resolve(pmFrom);
  const $to = pmDoc.resolve(pmTo);
  const shared = $from.sharedDepth(pmTo);

  // Case A: match spans multiple list items within a shared list container
  if (shared >= 1 && LIST_CONTAINER_TYPES.has($from.node(shared).type.name)) {
    const listDepth = shared;
    const listNode = $from.node(listDepth);
    if ($from.depth > listDepth && $to.depth > listDepth) {
      const startItemNode = $from.node(listDepth + 1);
      const endItemNode = $to.node(listDepth + 1);
      if (LIST_ITEM_TYPES.has(startItemNode.type.name) && LIST_ITEM_TYPES.has(endItemNode.type.name)) {
        const startItemOuter = $from.before(listDepth + 1);
        const endItemOuter = $to.before(listDepth + 1);
        const firstTextPos = findFirstTextPosInNode(startItemNode, startItemOuter);
        const lastTextEnd = findLastTextEndPosInNode(endItemNode, endItemOuter);
        if (firstTextPos !== -1 && lastTextEnd !== -1 && pmFrom <= firstTextPos && pmTo >= lastTextEnd) {
          const startItemIndex = $from.index(listDepth);
          const endItemIndex = $to.index(listDepth);
          return {
            pmFrom: startItemOuter,
            pmTo: $to.after(listDepth + 1),
            coversWholeList: startItemIndex === 0 && endItemIndex === listNode.childCount - 1,
            listType: listNode.type.name,
            listPmFrom: $from.before(listDepth),
            listPmTo: $from.after(listDepth),
            startItemIndex,
            endItemIndex,
          };
        }
      }
    }
  }

  // Case B: match covers a single complete listItem / taskItem (including any nested sub-lists inside it)
  for (let d = shared; d >= 2; d -= 1) {
    const itemNode = $from.node(d);
    const parentNode = $from.node(d - 1);
    if (LIST_ITEM_TYPES.has(itemNode.type.name) && LIST_CONTAINER_TYPES.has(parentNode.type.name)) {
      const itemOuter = $from.before(d);
      const firstTextPos = findFirstTextPosInNode(itemNode, itemOuter);
      const lastTextEnd = findLastTextEndPosInNode(itemNode, itemOuter);
      if (firstTextPos !== -1 && lastTextEnd !== -1 && pmFrom <= firstTextPos && pmTo >= lastTextEnd) {
        const listDepth = d - 1;
        const itemIndex = $from.index(listDepth);
        return {
          pmFrom: itemOuter,
          pmTo: $from.after(d),
          coversWholeList: parentNode.childCount === 1,
          listType: parentNode.type.name,
          listPmFrom: $from.before(listDepth),
          listPmTo: $from.after(listDepth),
          startItemIndex: itemIndex,
          endItemIndex: itemIndex,
        };
      }
      break;
    }
  }

  return null;
}

function structuralSyntaxBonus(rawExact, startBlock, coversFullTopBlocks, listItemRange) {
  const firstNonEmpty = String(rawExact ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .find((l) => l.trim() !== '') ?? '';
  if (!firstNonEmpty) return 0;

  if (ATX_HEADING_RE.test(firstNonEmpty) && startBlock.node.type.name === 'heading') {
    return coversFullTopBlocks ? 8 : 5;
  }
  if (LIST_LINE_PREFIX_RE.test(firstNonEmpty)) {
    if (listItemRange) return 8;
    if (LIST_CONTAINER_TYPES.has(startBlock.node.type.name)) return 5;
  }
  if (/^\s{0,3}>/.test(firstNonEmpty) && (startBlock.node.type.name === 'blockquote' || startBlock.node.type.name === 'callout')) {
    return 6;
  }
  if (isFenceOpen(firstNonEmpty) && startBlock.node.type.name === 'codeBlock') {
    return 6;
  }
  if (/^\s*\|.*\|\s*$/.test(firstNonEmpty) && startBlock.node.type.name === 'table') {
    return 6;
  }
  return 0;
}

function headingMatchBonus(blockHeadingPath, targetPath) {
  if (!Array.isArray(targetPath) || targetPath.length === 0) return 0;
  if (blockHeadingPath.join('>') === targetPath.join('>')) return 16;
  if (blockHeadingPath.includes(targetPath[targetPath.length - 1])) return 12;
  return 0;
}

function resolvePureInsertionInPm(docMap, anchor, targetPath) {
  const rawPre = String(anchor?.prefix ?? '').replace(/\r\n?/g, '\n');
  const rawSuf = String(anchor?.suffix ?? '').replace(/\r\n?/g, '\n');
  if (!rawPre && !rawSuf) return null;

  const fullText = docMap.text;
  if (!fullText) return null;

  const seenPairs = new Set();
  const pairs = [];
  const addPair = (pre, suf, priority) => {
    const combined = `${pre}${suf}`;
    if (combined.length < 4) return;
    const key = `${pre}\0${suf}`;
    if (seenPairs.has(key)) return;
    seenPairs.add(key);
    pairs.push({ pre, suf, combined, priority });
  };

  addPair(rawPre, rawSuf, 3);
  addPair(stripInlineMd(rawPre), stripInlineMd(rawSuf), 2);
  addPair(normalizeContextMd(rawPre), normalizeContextMd(rawSuf), 1);

  if (pairs.length === 0) return null;

  let best = null;
  for (const pair of pairs) {
    const { pre, combined, priority } = pair;
    let searchFrom = 0;
    while (searchFrom <= fullText.length - combined.length) {
      const hit = fullText.indexOf(combined, searchFrom);
      if (hit === -1) break;
      searchFrom = hit + 1;

      const at = hit + pre.length;
      const hitEnd = hit + combined.length;
      let blockIndex = -1;
      if (at < fullText.length && !docMap.isSynthetic[at] && docMap.blockIndices[at] >= 0) {
        blockIndex = docMap.blockIndices[at];
      } else if (at > 0 && !docMap.isSynthetic[at - 1] && docMap.blockIndices[at - 1] >= 0) {
        blockIndex = docMap.blockIndices[at - 1];
      } else {
        for (let i = at - 1; i >= hit; i -= 1) {
          if (!docMap.isSynthetic[i] && docMap.blockIndices[i] >= 0) {
            blockIndex = docMap.blockIndices[i];
            break;
          }
        }
        if (blockIndex === -1) {
          for (let i = at; i < hitEnd; i += 1) {
            if (!docMap.isSynthetic[i] && docMap.blockIndices[i] >= 0) {
              blockIndex = docMap.blockIndices[i];
              break;
            }
          }
        }
      }
      if (blockIndex < 0) continue;

      const block = docMap.blocks[blockIndex];
      const localChar = Math.max(0, Math.min(block.map.text.length, at - block.charStart));
      const { pmFrom } = block.map.toPmRange(localChar, localChar);
      const score = combined.length + headingMatchBonus(block.headingPath, targetPath) + priority;

      if (!best || score > best.score) {
        best = {
          score,
          pmFrom,
          pmTo: pmFrom,
          charFrom: localChar,
          charTo: localChar,
          blockText: block.map.text,
          map: block.map,
          exact: '',
          rawExact: '',
          spansMultipleTextblocks: false,
          startBlockIndex: blockIndex,
          endBlockIndex: blockIndex,
          coversFullTopBlocks: false,
          topBlockPmFrom: block.offset,
          topBlockPmTo: block.end,
          listItemRange: null,
        };
      }
    }
  }

  return best;
}

/**
 * Resolve a backend suggestion or note anchor onto exact ProseMirror `[pmFrom, pmTo]`
 * along with rich structural metadata for rendering and structured replacement.
 */
export function resolveAnchorInPm(pmDoc, item, opts = {}) {
  const anchor = item?.anchor;
  const rawExact = typeof anchor?.exact === 'string' ? anchor.exact : '';
  const targetPath = Array.isArray(anchor?.headingPath) ? anchor.headingPath : [];

  if (rawExact === '') {
    if (!anchor?.prefix && !anchor?.suffix) return null;
    const docMap = opts?.docMap ?? buildDocPosMap(pmDoc);
    return resolvePureInsertionInPm(docMap, anchor, targetPath);
  }

  const candidates = buildExactCandidates(rawExact);
  if (candidates.length === 0) return null;

  const docMap = opts?.docMap ?? buildDocPosMap(pmDoc);
  const fullText = docMap.text;
  if (!fullText) return null;

  const rawPre = String(anchor?.prefix ?? '');
  const rawSuf = String(anchor?.suffix ?? '');
  const preClean = normalizeContextMd(rawPre);
  const sufClean = normalizeContextMd(rawSuf);
  const preInline = stripInlineMd(rawPre);
  const sufInline = stripInlineMd(rawSuf);

  let best = null;

  for (const cand of candidates) {
    const needle = cand.text;
    let searchFrom = 0;
    while (searchFrom <= fullText.length - needle.length) {
      const hit = fullText.indexOf(needle, searchFrom);
      if (hit === -1) break;
      searchFrom = hit + 1;

      const hitEnd = hit + needle.length;
      let firstReal = hit;
      while (firstReal < hitEnd && docMap.isSynthetic[firstReal]) firstReal += 1;
      let lastReal = hitEnd - 1;
      while (lastReal > firstReal && docMap.isSynthetic[lastReal]) lastReal -= 1;
      if (firstReal >= hitEnd || docMap.isSynthetic[firstReal] || docMap.isSynthetic[lastReal]) {
        continue;
      }

      const startBlockIndex = docMap.blockIndices[firstReal];
      const endBlockIndex = docMap.blockIndices[lastReal];
      if (startBlockIndex < 0 || endBlockIndex < 0) continue;

      const startBlock = docMap.blocks[startBlockIndex];
      const endBlock = docMap.blocks[endBlockIndex];
      const { pmFrom, pmTo } = docMap.toPmRange(hit, hitEnd);
      const spansMultipleTextblocks = doesSpanMultipleTextblocks(pmDoc, pmFrom, pmTo, docMap, hit, hitEnd);
      const coversFullTopBlocks = firstReal === startBlock.firstRealChar && lastReal === endBlock.lastRealChar;
      const listItemRange = computeListItemRange(pmDoc, pmFrom, pmTo);

      const before = fullText.slice(Math.max(0, hit - 64), hit);
      const after = fullText.slice(hitEnd, hitEnd + 64);
      const preScore = Math.max(commonSuffixScore(before, preClean), commonSuffixScore(before, preInline));
      const sufScore = Math.max(commonPrefixScore(after, sufClean), commonPrefixScore(after, sufInline));
      const ctxScore = preScore + sufScore;

      const headingBonus = headingMatchBonus(startBlock.headingPath, targetPath);

      const syntaxBonus = structuralSyntaxBonus(rawExact, startBlock, coversFullTopBlocks, listItemRange);
      const score = ctxScore + headingBonus + syntaxBonus + cand.priority;

      if (!best || score > best.score) {
        const sameTopBlock = startBlockIndex === endBlockIndex;
        const map = sameTopBlock ? startBlock.map : docMap;
        const blockText = sameTopBlock ? startBlock.map.text : fullText;
        const charFrom = sameTopBlock ? (hit - startBlock.charStart) : hit;
        const charTo = sameTopBlock ? (hitEnd - startBlock.charStart) : hitEnd;

        best = {
          score,
          pmFrom,
          pmTo,
          charFrom,
          charTo,
          blockText,
          map,
          exact: needle,
          rawExact,
          spansMultipleTextblocks,
          startBlockIndex,
          endBlockIndex,
          coversFullTopBlocks,
          topBlockPmFrom: startBlock.offset,
          topBlockPmTo: endBlock.end,
          listItemRange,
        };
      }
    }
  }

  return best;
}
