/**
 * ProseMirror <-> Disk Markdown Anchor Bridge:
 * - Fast O(B) outline extraction & O(log H) heading lookup
 * - Exact character-to-PM-position mapping inside blocks (`buildBlockPosMap`)
 * - `capturePmAnchor` for comments & `resolveAnchorInPm` for suggestions/notes
 */
import { serializeNodeToMarkdown } from './dirty-markdown.js';

function stripInlineMd(md) {
  return String(md ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`]+)`+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1$2')
    .replace(/(^|[^_])_([^_]+)_/g, '$1$2');
}

/**
 * Build exact char-offset -> ProseMirror position map for a top-level block node.
 */
export function buildBlockPosMap(node, blockStartPos) {
  const chars = [];
  const pmStarts = [];
  const pmEnds = [];
  const isSynthetic = [];

  const walk = (cur, basePos) => {
    if (cur.isText) {
      const txt = cur.text ?? '';
      for (let i = 0; i < txt.length; i += 1) {
        chars.push(txt[i]);
        pmStarts.push(basePos + i);
        pmEnds.push(basePos + i + 1);
        isSynthetic.push(false);
      }
      return;
    }
    if (cur.type.name === 'hardBreak') {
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
      if (child.isBlock && !firstBlockChild && chars.length > 0 && chars[chars.length - 1] !== '\n') {
        const prevEndPos = pmEnds.length > 0 ? pmEnds[pmEnds.length - 1] : childPos;
        chars.push('\n');
        pmStarts.push(prevEndPos);
        pmEnds.push(childPos);
        isSynthetic.push(true);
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
  return {
    text: chars.join(''),
    pmPositions: pmStarts,
    toPmRange(charFrom, charTo) {
      const maxIdx = chars.length;
      const cf = Math.max(0, Math.min(maxIdx, charFrom));
      const ct = Math.max(cf, Math.min(maxIdx, charTo));

      let pmFrom = pmStarts[cf] ?? (blockStartPos + 1);
      if (cf < maxIdx && isSynthetic[cf]) {
        let nextReal = cf + 1;
        while (nextReal < maxIdx && isSynthetic[nextReal]) nextReal += 1;
        pmFrom = nextReal < maxIdx ? pmStarts[nextReal] : pmEnds[cf];
      }

      let pmTo = pmFrom;
      if (ct > cf) {
        const lastIdx = ct - 1;
        pmTo = pmEnds[lastIdx] ?? pmFrom;
      }
      return { pmFrom, pmTo: Math.max(pmFrom, pmTo) };
    },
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

/**
 * Capture a sidecar-compatible anchor `{ headingPath, exact, prefix, suffix, from, to, pmFrom, pmTo }`
 * from a ProseMirror selection.
 */
export function capturePmAnchor(pmState, pmFrom, pmTo, fullMarkdown = null) {
  const doc = pmState.doc;
  const start = Math.max(0, Math.min(pmFrom, doc.content.size));
  const end = Math.max(start, Math.min(pmTo, doc.content.size));
  const headingPath = headingPathAtPmPos(doc, start);
  const exactPlain = doc.textBetween(start, end, '\n', ' ');

  // Locate the best matching offset in serialized Markdown if provided
  let mdFrom = start;
  let mdTo = end;
  let prefix = '';
  let suffix = '';
  let exact = exactPlain;

  if (typeof fullMarkdown === 'string' && fullMarkdown.length > 0) {
    // Also try block-local text to disambiguate repeated phrases
    const $from = doc.resolve(start);
    const blockIdx = $from.depth > 0 ? $from.index(0) : 0;
    const topNode = blockIdx < doc.childCount ? doc.child(blockIdx) : null;
    const topBlockMd = topNode ? serializeNodeToMarkdown(topNode.toJSON()) : '';

    if (exactPlain) {
      const idxInFull = fullMarkdown.indexOf(exactPlain);
      if (idxInFull !== -1) {
        // If multiple occurrences exist, prefer the one inside topBlockMd
        const blockAt = topBlockMd ? fullMarkdown.indexOf(topBlockMd) : -1;
        const rel = blockAt !== -1 ? topBlockMd.indexOf(exactPlain) : -1;
        mdFrom = rel !== -1 ? blockAt + rel : idxInFull;
        mdTo = mdFrom + exactPlain.length;
        exact = exactPlain;
      } else if (topBlockMd) {
        // Inline Markdown formatting inside selection (e.g. **bold**)
        const blockAt = fullMarkdown.indexOf(topBlockMd);
        if (blockAt !== -1) {
          mdFrom = blockAt;
          mdTo = blockAt + topBlockMd.length;
          exact = topBlockMd;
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

/**
 * Resolve a backend suggestion or note anchor onto exact ProseMirror `[pmFrom, pmTo]`.
 */
export function resolveAnchorInPm(pmDoc, item) {
  const anchor = item?.anchor;
  const rawExact = typeof anchor?.exact === 'string' ? anchor.exact : '';
  const exactCandidates = rawExact
    ? [...new Set([rawExact, stripInlineMd(rawExact)].filter(Boolean))]
    : [];

  if (exactCandidates.length === 0) return null;

  const headingStack = [];
  const blockEntries = [];
  pmDoc.forEach((node, offset, index) => {
    if (node.type.name === 'heading') {
      const lvl = node.attrs?.level ?? 1;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= lvl) {
        headingStack.pop();
      }
      headingStack.push({ level: lvl, text: node.textContent ?? '' });
    }
    const map = buildBlockPosMap(node, offset);
    blockEntries.push({
      index,
      node,
      offset,
      headingPath: headingStack.map((h) => h.text),
      map,
    });
  });

  const targetPath = Array.isArray(anchor?.headingPath) ? anchor.headingPath : [];
  const preClean = stripInlineMd(anchor?.prefix ?? '');
  const sufClean = stripInlineMd(anchor?.suffix ?? '');

  let best = null;
  for (const entry of blockEntries) {
    const txt = entry.map.text;
    if (!txt) continue;
    for (const needle of exactCandidates) {
      let searchFrom = 0;
      while (searchFrom <= txt.length - needle.length) {
        const hit = txt.indexOf(needle, searchFrom);
        if (hit === -1) break;
        searchFrom = hit + 1;

        const before = txt.slice(Math.max(0, hit - 48), hit);
        const after = txt.slice(hit + needle.length, hit + needle.length + 48);
        const ctxScore = commonSuffixScore(before, preClean) + commonPrefixScore(after, sufClean);
        const headingBonus = targetPath.length > 0
          && (entry.headingPath.join('>') === targetPath.join('>')
            || entry.headingPath.includes(targetPath[targetPath.length - 1]))
          ? 12
          : 0;
        const exactBonus = needle === rawExact ? 2 : 0;
        const score = ctxScore + headingBonus + exactBonus;
        if (!best || score > best.score) {
          const { pmFrom, pmTo } = entry.map.toPmRange(hit, hit + needle.length);
          best = {
            score,
            pmFrom,
            pmTo,
            charFrom: hit,
            charTo: hit + needle.length,
            blockText: txt,
            map: entry.map,
            exact: needle,
          };
        }
      }
    }
  }

  return best;
}
