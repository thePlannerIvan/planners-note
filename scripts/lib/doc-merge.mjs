/**
 * Block-level 3-way merge (`base <-> disk <-> editor`).
 * Absorbs non-conflicting external edits and emits inline `replace` suggestions
 * (`source: "external"`) for same-block conflicts while preserving human edits.
 */
import { parseDocument } from './markdown.mjs';

function blockSimilarity(a, b) {
  if (a.blockHash === b.blockHash) return 1.0;
  if (a.type !== b.type) return 0.05;
  const s1 = a.raw;
  const s2 = b.raw;
  if (!s1 || !s2) return 0;
  // Fast bigram Dice similarity for small block alignment
  const bigrams = (s) => {
    const map = new Map();
    for (let i = 0; i < s.length - 1; i += 1) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) ?? 0) + 1);
    }
    return map;
  };
  if (s1.length < 2 || s2.length < 2) return s1 === s2 ? 1 : 0.2;
  const m1 = bigrams(s1);
  const m2 = bigrams(s2);
  let overlap = 0;
  for (const [bg, count] of m1) {
    if (m2.has(bg)) overlap += Math.min(count, m2.get(bg));
  }
  return 0.1 + (0.9 * (2 * overlap)) / (s1.length - 1 + s2.length - 1);
}

/**
 * Align `sideBlocks` onto `baseBlocks` coordinates:
 * - `replaced[i]`: null (unchanged) | Block[] (side's replacement for base[i], [] = deleted)
 * - `insertions[i]`: Block[] inserted immediately before base[i] (i = 0..baseBlocks.length)
 */
function alignToBase(baseBlocks, sideBlocks) {
  const n = baseBlocks.length;
  const m = sideBlocks.length;
  const replaced = Array.from({ length: n }, () => null);
  const insertions = Array.from({ length: n + 1 }, () => []);

  // First lock exact LCS matches
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (baseBlocks[i].blockHash === sideBlocks[j].blockHash) {
        dp[i][j] = 1 + dp[i + 1][j + 1];
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }
  const matches = [];
  let bi = 0;
  let si = 0;
  while (bi < n && si < m) {
    if (baseBlocks[bi].blockHash === sideBlocks[si].blockHash) {
      matches.push([bi, si]);
      bi += 1;
      si += 1;
    } else if (dp[bi + 1][si] >= dp[bi][si + 1]) {
      bi += 1;
    } else {
      si += 1;
    }
  }

  const alignGap = (bStart, bEnd, sStart, sEnd) => {
    const bLen = bEnd - bStart;
    const sLen = sEnd - sStart;
    if (bLen === 0 && sLen === 0) return;
    if (bLen === 0) {
      insertions[bStart].push(...sideBlocks.slice(sStart, sEnd));
      return;
    }
    if (sLen === 0) {
      for (let i = bStart; i < bEnd; i += 1) replaced[i] = [];
      return;
    }
    if (bLen === sLen) {
      for (let k = 0; k < bLen; k += 1) {
        replaced[bStart + k] = [sideBlocks[sStart + k]];
      }
      return;
    }
    // DP alignment inside changed hunk to pair modified blocks vs insertions/deletions
    const score = Array.from({ length: bLen + 1 }, () => new Float64Array(sLen + 1));
    for (let i = bLen - 1; i >= 0; i -= 1) {
      for (let j = sLen - 1; j >= 0; j -= 1) {
        const pair = blockSimilarity(baseBlocks[bStart + i], sideBlocks[sStart + j]) + score[i + 1][j + 1];
        const skipB = score[i + 1][j];
        const skipS = score[i][j + 1];
        score[i][j] = Math.max(pair, skipB, skipS);
      }
    }
    let i = 0;
    let j = 0;
    while (i < bLen && j < sLen) {
      const pair = blockSimilarity(baseBlocks[bStart + i], sideBlocks[sStart + j]) + score[i + 1][j + 1];
      if (pair >= score[i + 1][j] && pair >= score[i][j + 1]) {
        replaced[bStart + i] = [sideBlocks[sStart + j]];
        i += 1;
        j += 1;
      } else if (score[i + 1][j] >= score[i][j + 1]) {
        replaced[bStart + i] = [];
        i += 1;
      } else {
        insertions[bStart + i].push(sideBlocks[sStart + j]);
        j += 1;
      }
    }
    while (i < bLen) {
      replaced[bStart + i] = [];
      i += 1;
    }
    while (j < sLen) {
      insertions[bEnd].push(sideBlocks[sStart + j]);
      j += 1;
    }
  };

  let prevB = 0;
  let prevS = 0;
  for (const [mB, mS] of matches) {
    alignGap(prevB, mB, prevS, mS);
    prevB = mB + 1;
    prevS = mS + 1;
  }
  alignGap(prevB, n, prevS, m);

  return { replaced, insertions };
}

function joinBlocks(blocks) {
  return blocks.map((b) => b.raw).join('\n\n');
}

/**
 * Perform block-level 3-way merge across `baseRaw`, `diskRaw`, and `editorRaw`.
 */
export function mergeDocuments({ baseRaw, diskRaw, editorRaw }) {
  const base = typeof baseRaw === 'string' ? baseRaw : '';
  const disk = typeof diskRaw === 'string' ? diskRaw : '';
  const editor = typeof editorRaw === 'string' ? editorRaw : '';

  if (disk === base) return { content: editor, merged: false, conflicts: [] };
  if (editor === base) return { content: disk, merged: true, conflicts: [] };
  if (disk === editor) return { content: editor, merged: false, conflicts: [] };

  const baseParsed = parseDocument(base);
  const diskParsed = parseDocument(disk);
  const editorParsed = parseDocument(editor);

  const diskAlign = alignToBase(baseParsed.blocks, diskParsed.blocks);
  const editorAlign = alignToBase(baseParsed.blocks, editorParsed.blocks);

  const outBlocks = [];
  const pendingConflicts = [];

  const emitPair = (diskSeg, editorSeg) => {
    const diskText = joinBlocks(diskSeg);
    const editorText = joinBlocks(editorSeg);
    if (diskText === editorText) {
      outBlocks.push(...editorSeg);
      return;
    }
    const outBlockIndex = outBlocks.length;
    outBlocks.push(...editorSeg);
    pendingConflicts.push({
      outBlockIndex,
      outBlockCount: editorSeg.length,
      editorText,
      diskText,
    });
  };

  for (let i = 0; i <= baseParsed.blocks.length; i += 1) {
    const dIns = diskAlign.insertions[i];
    const eIns = editorAlign.insertions[i];
    if (dIns.length > 0 && eIns.length === 0) {
      outBlocks.push(...dIns);
    } else if (eIns.length > 0 && dIns.length === 0) {
      outBlocks.push(...eIns);
    } else if (dIns.length > 0 && eIns.length > 0) {
      emitPair(dIns, eIns);
    }

    if (i < baseParsed.blocks.length) {
      const dRep = diskAlign.replaced[i];
      const eRep = editorAlign.replaced[i];
      if (dRep === null && eRep === null) {
        outBlocks.push(baseParsed.blocks[i]);
      } else if (dRep !== null && eRep === null) {
        outBlocks.push(...dRep);
      } else if (eRep !== null && dRep === null) {
        outBlocks.push(...eRep);
      } else {
        emitPair(dRep, eRep);
      }
    }
  }

  const trailingNewline = editor.endsWith('\n') || disk.endsWith('\n') ? '\n' : '';
  const mergedContent = outBlocks.map((b) => b.raw).join('\n\n') + (outBlocks.length > 0 ? trailingNewline : '');
  const mergedParsed = parseDocument(mergedContent);

  const conflicts = pendingConflicts.map((item) => {
    const targetBlock = mergedParsed.blocks[item.outBlockIndex]
      ?? mergedParsed.blocks[Math.max(0, item.outBlockIndex - 1)]
      ?? null;
    const from = targetBlock ? targetBlock.from : 0;
    const to = item.outBlockCount > 0 && mergedParsed.blocks[item.outBlockIndex + item.outBlockCount - 1]
      ? mergedParsed.blocks[item.outBlockIndex + item.outBlockCount - 1].to
      : from;
    const prefix = mergedContent.slice(Math.max(0, from - 48), from);
    const suffix = mergedContent.slice(to, Math.min(mergedContent.length, to + 48));
    return {
      kind: 'replace',
      source: 'external',
      anchor: {
        headingPath: targetBlock?.headingPath ?? [],
        exact: item.editorText,
        prefix,
        suffix,
        blockHash: targetBlock?.blockHash ?? '',
      },
      replacement: item.diskText,
      reason: '外部文件修改冲突：磁盘版本与当前编辑版本均修改了此段',
      severity: 'high',
      verifyHint: null,
      status: 'pending',
    };
  });

  return {
    content: mergedContent,
    merged: true,
    conflicts,
  };
}
