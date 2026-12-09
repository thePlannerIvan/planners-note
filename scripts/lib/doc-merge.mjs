/**
 * Block-level 3-way merge (`base <-> disk <-> editor`).
 * Strips unchanged common prefix/suffix blocks before LCS alignment,
 * absorbs non-conflicting external edits, preserves block boundaries on
 * delete-vs-modify conflicts, and emits inline `replace` suggestions
 * (`source: "external"`) for same-block conflicts.
 */
import { parseDocument } from './markdown.mjs';

function bigramsOf(str) {
  const map = new Map();
  for (let i = 0; i < str.length - 1; i += 1) {
    const bg = str.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  return map;
}

function blockSimilarityWithBigrams(a, m1, b, m2) {
  if (a.blockHash === b.blockHash) return 1.0;
  if (a.type !== b.type) return 0.05;
  const s1 = a.raw;
  const s2 = b.raw;
  if (!s1 || !s2) return 0;
  if (s1.length < 2 || s2.length < 2) return s1 === s2 ? 1 : 0.2;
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

  // O(N) strip of identical prefix/suffix blocks before allocating LCS DP
  let pre = 0;
  const minLen = Math.min(n, m);
  while (pre < minLen && baseBlocks[pre].blockHash === sideBlocks[pre].blockHash) {
    pre += 1;
  }
  let suf = 0;
  const maxSuf = minLen - pre;
  while (
    suf < maxSuf
    && baseBlocks[n - 1 - suf].blockHash === sideBlocks[m - 1 - suf].blockHash
  ) {
    suf += 1;
  }

  const bMidLen = n - pre - suf;
  const sMidLen = m - pre - suf;
  if (bMidLen === 0 && sMidLen === 0) return { replaced, insertions };
  if (bMidLen === 0) {
    insertions[pre].push(...sideBlocks.slice(pre, m - suf));
    return { replaced, insertions };
  }
  if (sMidLen === 0) {
    for (let i = pre; i < n - suf; i += 1) replaced[i] = [];
    return { replaced, insertions };
  }

  // Exact LCS matches only within changed middle window
  const dp = Array.from({ length: bMidLen + 1 }, () => new Int32Array(sMidLen + 1));
  for (let i = bMidLen - 1; i >= 0; i -= 1) {
    const bh = baseBlocks[pre + i].blockHash;
    for (let j = sMidLen - 1; j >= 0; j -= 1) {
      if (bh === sideBlocks[pre + j].blockHash) {
        dp[i][j] = 1 + dp[i + 1][j + 1];
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }
  const matches = [];
  let bi = 0;
  let si = 0;
  while (bi < bMidLen && si < sMidLen) {
    if (baseBlocks[pre + bi].blockHash === sideBlocks[pre + si].blockHash) {
      matches.push([pre + bi, pre + si]);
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
    // Precompute bigrams and similarity table once per changed hunk
    const bBigrams = Array.from({ length: bLen }, (_, i) => bigramsOf(baseBlocks[bStart + i].raw));
    const sBigrams = Array.from({ length: sLen }, (_, j) => bigramsOf(sideBlocks[sStart + j].raw));
    const sim = new Float64Array(bLen * sLen);
    const score = Array.from({ length: bLen + 1 }, () => new Float64Array(sLen + 1));
    for (let i = bLen - 1; i >= 0; i -= 1) {
      for (let j = sLen - 1; j >= 0; j -= 1) {
        const sVal = blockSimilarityWithBigrams(
          baseBlocks[bStart + i],
          bBigrams[i],
          sideBlocks[sStart + j],
          sBigrams[j],
        );
        sim[i * sLen + j] = sVal;
        const pair = sVal + score[i + 1][j + 1];
        const skipB = score[i + 1][j];
        const skipS = score[i][j + 1];
        score[i][j] = Math.max(pair, skipB, skipS);
      }
    }
    let i = 0;
    let j = 0;
    while (i < bLen && j < sLen) {
      const pair = sim[i * sLen + j] + score[i + 1][j + 1];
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

  let prevB = pre;
  let prevS = pre;
  for (const [mB, mS] of matches) {
    alignGap(prevB, mB, prevS, mS);
    prevB = mB + 1;
    prevS = mS + 1;
  }
  alignGap(prevB, n - suf, prevS, m - suf);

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

  const baseBlocks = parseDocument(base).blocks;
  const diskBlocks = parseDocument(disk).blocks;
  const editorBlocks = parseDocument(editor).blocks;

  // Strip 3-way unchanged common prefix and suffix blocks in O(N)
  let prefix = 0;
  const minLen = Math.min(baseBlocks.length, diskBlocks.length, editorBlocks.length);
  while (
    prefix < minLen
    && baseBlocks[prefix].blockHash === diskBlocks[prefix].blockHash
    && baseBlocks[prefix].blockHash === editorBlocks[prefix].blockHash
  ) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix
    && baseBlocks[baseBlocks.length - 1 - suffix].blockHash === diskBlocks[diskBlocks.length - 1 - suffix].blockHash
    && baseBlocks[baseBlocks.length - 1 - suffix].blockHash === editorBlocks[editorBlocks.length - 1 - suffix].blockHash
  ) {
    suffix += 1;
  }

  const prefixBlocks = baseBlocks.slice(0, prefix);
  const suffixBlocks = suffix > 0 ? baseBlocks.slice(baseBlocks.length - suffix) : [];
  const midBase = baseBlocks.slice(prefix, baseBlocks.length - suffix);
  const midDisk = diskBlocks.slice(prefix, diskBlocks.length - suffix);
  const midEditor = editorBlocks.slice(prefix, editorBlocks.length - suffix);

  const diskAlign = alignToBase(midBase, midDisk);
  const editorAlign = alignToBase(midBase, midEditor);

  const outBlocks = [...prefixBlocks];
  const pendingConflicts = [];

  const emitPair = (diskSeg, editorSeg) => {
    const diskText = joinBlocks(diskSeg);
    const editorText = joinBlocks(editorSeg);
    if (diskText === editorText) {
      outBlocks.push(...editorSeg);
      return;
    }
    const outBlockIndex = outBlocks.length;
    if (editorSeg.length === 0 && diskSeg.length > 0) {
      // Delete-vs-modify (editor deleted, disk modified): retain disk block(s) in place so
      // blank-line block boundaries are preserved and the conflict never hijacks an unrelated neighbor.
      outBlocks.push(...diskSeg);
      pendingConflicts.push({
        outBlockIndex,
        outBlockCount: diskSeg.length,
        exactText: diskText,
        replacementText: '',
        reason: '外部文件修改冲突：当前编辑版本删除了此段，但磁盘版本修改了此段',
      });
      return;
    }
    outBlocks.push(...editorSeg);
    pendingConflicts.push({
      outBlockIndex,
      outBlockCount: editorSeg.length,
      exactText: editorText,
      replacementText: diskText,
      reason: diskSeg.length === 0
        ? '外部文件修改冲突：磁盘版本删除了此段，但当前编辑版本修改了此段'
        : '外部文件修改冲突：磁盘版本与当前编辑版本均修改了此段',
    });
  };

  for (let i = 0; i <= midBase.length; i += 1) {
    const dIns = diskAlign.insertions[i];
    const eIns = editorAlign.insertions[i];
    if (dIns.length > 0 && eIns.length === 0) {
      outBlocks.push(...dIns);
    } else if (eIns.length > 0 && dIns.length === 0) {
      outBlocks.push(...eIns);
    } else if (dIns.length > 0 && eIns.length > 0) {
      emitPair(dIns, eIns);
    }

    if (i < midBase.length) {
      const dRep = diskAlign.replaced[i];
      const eRep = editorAlign.replaced[i];
      if (dRep === null && eRep === null) {
        outBlocks.push(midBase[i]);
      } else if (dRep !== null && eRep === null) {
        outBlocks.push(...dRep);
      } else if (eRep !== null && dRep === null) {
        outBlocks.push(...eRep);
      } else {
        emitPair(dRep, eRep);
      }
    }
  }

  outBlocks.push(...suffixBlocks);

  const trailingNewline = editor.endsWith('\n') || disk.endsWith('\n') ? '\n' : '';
  const mergedContent = outBlocks.map((b) => b.raw).join('\n\n') + (outBlocks.length > 0 ? trailingNewline : '');
  if (pendingConflicts.length === 0) {
    return {
      content: mergedContent,
      merged: true,
      conflicts: [],
    };
  }
  const mergedParsed = parseDocument(mergedContent);

  const conflicts = pendingConflicts.map((item) => {
    const firstBlock = mergedParsed.blocks[item.outBlockIndex] ?? null;
    const lastBlock = item.outBlockCount > 0
      ? mergedParsed.blocks[item.outBlockIndex + item.outBlockCount - 1] ?? firstBlock
      : firstBlock;
    const from = firstBlock ? firstBlock.from : 0;
    const to = lastBlock ? lastBlock.to : from;
    const prefixCtx = mergedContent.slice(Math.max(0, from - 48), from);
    const suffixCtx = mergedContent.slice(to, Math.min(mergedContent.length, to + 48));
    return {
      kind: 'replace',
      source: 'external',
      anchor: {
        headingPath: firstBlock?.headingPath ?? [],
        exact: item.exactText,
        prefix: prefixCtx,
        suffix: suffixCtx,
        blockHash: firstBlock?.blockHash ?? '',
      },
      replacement: item.replacementText,
      reason: item.reason,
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

/**
 * 2-way comparison between `diskRaw` and `editorRaw` when common baseline is missing.
 * Keeps `diskRaw` intact and emits non-overlapping `source: "external"` replace suggestions
 * anchored directly on `diskRaw` so the user can accept/reject each block without losing either side.
 */
export function compareDocuments({ diskRaw, editorRaw }) {
  const disk = typeof diskRaw === 'string' ? diskRaw : '';
  const editor = typeof editorRaw === 'string' ? editorRaw : '';
  if (disk === editor) return { conflicts: [] };

  const diskParsed = parseDocument(disk);
  const editorParsed = parseDocument(editor);
  const diskBlocks = diskParsed.blocks;
  const editorBlocks = editorParsed.blocks;

  if (diskBlocks.length === 0) {
    if (editorBlocks.length === 0) return { conflicts: [] };
    return {
      conflicts: [{
        kind: 'replace',
        source: 'external',
        anchor: { headingPath: [], exact: '', prefix: '', suffix: '', blockHash: '' },
        replacement: joinBlocks(editorBlocks),
        reason: '基线缺失保留对比：磁盘内容为空，编辑器保留新增草稿',
        severity: 'high',
        verifyHint: null,
        status: 'pending',
      }],
    };
  }

  const { replaced, insertions } = alignToBase(diskBlocks, editorBlocks);
  const touched = new Array(diskBlocks.length).fill(false);
  const targetBlocks = diskBlocks.map((blk, i) => {
    const insBefore = insertions[i];
    const rep = replaced[i];
    if (rep !== null || insBefore.length > 0) touched[i] = true;
    return [...insBefore, ...(rep === null ? [blk] : rep)];
  });

  const insTail = insertions[diskBlocks.length];
  if (insTail.length > 0) {
    const lastIdx = diskBlocks.length - 1;
    touched[lastIdx] = true;
    targetBlocks[lastIdx] = [...targetBlocks[lastIdx], ...insTail];
  }

  const conflicts = [];
  for (let i = 0; i < diskBlocks.length; i += 1) {
    if (!touched[i]) continue;
    const diskBlock = diskBlocks[i];
    const replacementText = joinBlocks(targetBlocks[i]);
    if (replacementText === diskBlock.raw) continue;
    const from = diskBlock.from;
    const to = diskBlock.to;
    const prefixCtx = disk.slice(Math.max(0, from - 48), from);
    const suffixCtx = disk.slice(to, Math.min(disk.length, to + 48));
    let reason;
    if (replacementText === '') {
      reason = '基线缺失保留对比：磁盘保留此段，当前编辑版本已删除';
    } else if (replaced[i] === null) {
      reason = '基线缺失保留对比：当前编辑版本在此处新增了段落';
    } else {
      reason = '基线缺失保留对比：磁盘版本与当前编辑版本内容不同';
    }
    conflicts.push({
      kind: 'replace',
      source: 'external',
      anchor: {
        headingPath: diskBlock.headingPath ?? [],
        exact: diskBlock.raw,
        prefix: prefixCtx,
        suffix: suffixCtx,
        blockHash: diskBlock.blockHash ?? '',
      },
      replacement: replacementText,
      reason,
      severity: 'high',
      verifyHint: null,
      status: 'pending',
    });
  }

  return { conflicts };
}
