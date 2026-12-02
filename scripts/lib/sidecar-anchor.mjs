/**
 * 3-tier sidecar fuzzy anchoring engine:
 *   Tier 1: blockHash + exact quote
 *   Tier 2: exact prefix + exact + suffix window anywhere in document
 *   Tier 3: headingPath + n-gram candidate pruning + semi-global Levenshtein
 *   Else:   `stale` (retains original anchor context for human comparison)
 */
import { parseDocument } from './markdown.mjs';

const CONTEXT_LEN = 48;

export function captureAnchor(docRaw, from, to, parsedDoc = null) {
  const raw = typeof docRaw === 'string' ? docRaw : '';
  const start = Math.max(0, Math.min(raw.length, Number(from) || 0));
  const end = Math.max(start, Math.min(raw.length, Number(to) || start));
  const parsed = parsedDoc ?? parseDocument(raw);
  const block = parsed.blocks.find((b) => start >= b.from && start <= b.to)
    ?? parsed.blocks.find((b) => end >= b.from && end <= b.to)
    ?? null;
  return {
    headingPath: block?.headingPath ? [...block.headingPath] : [],
    exact: raw.slice(start, end),
    prefix: raw.slice(Math.max(0, start - CONTEXT_LEN), start),
    suffix: raw.slice(end, Math.min(raw.length, end + CONTEXT_LEN)),
    blockHash: block?.blockHash ?? '',
  };
}

function commonSuffixLen(a, b) {
  const max = Math.min(a.length, b.length);
  let k = 0;
  while (k < max && a[a.length - 1 - k] === b[b.length - 1 - k]) k += 1;
  return k;
}

function commonPrefixLen(a, b) {
  const max = Math.min(a.length, b.length);
  let k = 0;
  while (k < max && a[k] === b[k]) k += 1;
  return k;
}

function findAllIndices(haystack, needle) {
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

function headingPathsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function headingPathMatches(block, targetPath) {
  if (!Array.isArray(targetPath) || targetPath.length === 0) return false;
  if (headingPathsEqual(block.headingPath, targetPath)) return true;
  const last = targetPath[targetPath.length - 1];
  return Boolean(last) && block.headingPath.includes(last);
}

function contextScoreAt(raw, pos, len, anchor) {
  const pre = anchor.prefix ?? '';
  const suf = anchor.suffix ?? '';
  const actualPre = raw.slice(Math.max(0, pos - pre.length), pos);
  const actualSuf = raw.slice(pos + len, pos + len + suf.length);
  const preMatch = commonSuffixLen(actualPre, pre);
  const sufMatch = commonPrefixLen(actualSuf, suf);
  const totalPossible = Math.min(pre.length, CONTEXT_LEN) + Math.min(suf.length, CONTEXT_LEN);
  const matched = preMatch + sufMatch;
  return {
    matched,
    ratio: totalPossible > 0 ? matched / totalPossible : 0,
  };
}

function ngramOverlap(a, b) {
  const n = a.length >= 3 && b.length >= 3 ? 3 : 2;
  if (a.length < n || b.length < n) return a === b ? 1 : 0;
  const grams = new Set();
  for (let i = 0; i <= a.length - n; i += 1) grams.add(a.slice(i, i + n));
  let hits = 0;
  for (let i = 0; i <= b.length - n; i += 1) {
    if (grams.has(b.slice(i, i + n))) hits += 1;
  }
  return (2 * hits) / ((a.length - n + 1) + (b.length - n + 1));
}

/**
 * Semi-global edit distance: finds substring `[start, end)` inside `text`
 * with minimal Levenshtein distance to `query`.
 */
function bestFuzzySubstring(text, query) {
  const m = query.length;
  const n = text.length;
  if (m === 0 || n === 0) return null;

  let prevCost = new Int32Array(n + 1);
  let currCost = new Int32Array(n + 1);
  let prevStart = new Int32Array(n + 1);
  let currStart = new Int32Array(n + 1);

  for (let j = 0; j <= n; j += 1) {
    prevCost[j] = 0;
    prevStart[j] = j;
  }

  for (let i = 1; i <= m; i += 1) {
    currCost[0] = i;
    currStart[0] = 0;
    const qc = query.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const subCost = prevCost[j - 1] + (qc === text.charCodeAt(j - 1) ? 0 : 1);
      const insCost = currCost[j - 1] + 1;
      const delCost = prevCost[j] + 1;
      if (subCost <= insCost && subCost <= delCost) {
        currCost[j] = subCost;
        currStart[j] = prevStart[j - 1];
      } else if (delCost <= insCost) {
        currCost[j] = delCost;
        currStart[j] = prevStart[j];
      } else {
        currCost[j] = insCost;
        currStart[j] = currStart[j - 1];
      }
    }
    [prevCost, currCost] = [currCost, prevCost];
    [prevStart, currStart] = [currStart, prevStart];
  }

  let bestEnd = 0;
  let bestDist = Infinity;
  for (let j = 1; j <= n; j += 1) {
    if (prevCost[j] < bestDist) {
      bestDist = prevCost[j];
      bestEnd = j;
    }
  }
  const bestStart = prevStart[bestEnd];
  const spanLen = Math.max(1, bestEnd - bestStart);
  const similarity = 1 - bestDist / Math.max(m, spanLen);
  return { start: bestStart, end: bestEnd, dist: bestDist, similarity };
}

function slideWindows(text, windowSize, step) {
  if (text.length <= windowSize) return [{ offset: 0, slice: text }];
  const windows = [];
  for (let off = 0; off < text.length; off += step) {
    windows.push({ offset: off, slice: text.slice(off, off + windowSize) });
    if (off + windowSize >= text.length) break;
  }
  return windows;
}

/**
 * Resolve a sidecar anchor against `docRaw` via 3-tier degradation.
 */
export function resolveAnchor(docRaw, anchor, parsedDoc = null) {
  const raw = typeof docRaw === 'string' ? docRaw : '';
  if (!anchor || typeof anchor !== 'object') {
    return { status: 'stale', from: null, to: null, tier: 0, confidence: 0 };
  }
  const exact = typeof anchor.exact === 'string' ? anchor.exact : '';
  const parsed = parsedDoc ?? parseDocument(raw);

  // Tier 1: blockHash + exact
  if (anchor.blockHash) {
    const hashMatches = parsed.blocks.filter((b) => b.blockHash === anchor.blockHash);
    for (const block of hashMatches) {
      if (exact === '') {
        return { status: 'resolved', from: block.from, to: block.from, tier: 1, confidence: 1.0 };
      }
      const indices = findAllIndices(block.raw, exact);
      if (indices.length === 1) {
        const from = block.from + indices[0];
        return { status: 'resolved', from, to: from + exact.length, tier: 1, confidence: 1.0 };
      }
      if (indices.length > 1) {
        let best = null;
        for (const rel of indices) {
          const abs = block.from + rel;
          const ctx = contextScoreAt(raw, abs, exact.length, anchor);
          if (!best || ctx.matched > best.matched) best = { abs, matched: ctx.matched };
        }
        return {
          status: 'resolved',
          from: best.abs,
          to: best.abs + exact.length,
          tier: 1,
          confidence: 1.0,
        };
      }
    }
  }

  // Tier 2: exact prefix + exact + suffix window anywhere in document
  if (exact.length > 0) {
    const hits = findAllIndices(raw, exact);
    if (hits.length === 1) {
      const pos = hits[0];
      const ctx = contextScoreAt(raw, pos, exact.length, anchor);
      const hasContext = Boolean(anchor.prefix || anchor.suffix);
      if (!hasContext || ctx.ratio >= 0.2 || ctx.matched >= 6 || exact.length >= 12) {
        return {
          status: 'resolved',
          from: pos,
          to: pos + exact.length,
          tier: 2,
          confidence: Number((0.85 + 0.14 * ctx.ratio).toFixed(3)),
        };
      }
    } else if (hits.length > 1) {
      const scored = hits.map((pos) => {
        const ctx = contextScoreAt(raw, pos, exact.length, anchor);
        const block = parsed.blocks.find((b) => pos >= b.from && pos <= b.to);
        const hBonus = block && headingPathMatches(block, anchor.headingPath) ? 0.15 : 0;
        return { pos, score: ctx.ratio + hBonus, matched: ctx.matched };
      }).sort((a, b) => b.score - a.score);
      if (scored[0].matched >= 4 || (scored[0].score > scored[1].score + 0.1 && scored[0].score >= 0.25)) {
        return {
          status: 'resolved',
          from: scored[0].pos,
          to: scored[0].pos + exact.length,
          tier: 2,
          confidence: Number(Math.min(0.99, 0.8 + 0.19 * scored[0].score).toFixed(3)),
        };
      }
    }
  } else if (anchor.prefix || anchor.suffix) {
    // Pure insertion point (exact === '')
    const combined = `${anchor.prefix ?? ''}${anchor.suffix ?? ''}`;
    if (combined.length >= 4) {
      const pos = raw.indexOf(combined);
      if (pos !== -1) {
        const at = pos + (anchor.prefix ?? '').length;
        return { status: 'resolved', from: at, to: at, tier: 2, confidence: 0.9 };
      }
    }
  }

  // Tier 3: headingPath + bounded Levenshtein / n-gram fuzzy match
  if (exact.length >= 4) {
    const contentBlocks = parsed.blocks.filter((b) => b.type !== 'frontmatter' && b.type !== 'hr' && b.raw.length >= 4);
    const preferred = contentBlocks.filter((b) => headingPathMatches(b, anchor.headingPath));
    const pools = preferred.length > 0 ? [preferred, contentBlocks] : [contentBlocks];

    for (const pool of pools) {
      const ranked = pool
        .map((block) => ({
          block,
          gram: ngramOverlap(block.raw, exact) + (headingPathMatches(block, anchor.headingPath) ? 0.08 : 0),
        }))
        .sort((a, b) => b.gram - a.gram)
        .slice(0, 4);

      let bestCandidate = null;
      const winSize = Math.max(500, exact.length * 4);
      for (const { block } of ranked) {
        if (block.raw.length > winSize && ngramOverlap(block.raw, exact) < 0.05) continue;
        const windows = slideWindows(block.raw, winSize, Math.floor(winSize / 2));
        for (const win of windows) {
          const fuzzy = bestFuzzySubstring(win.slice, exact);
          if (!fuzzy) continue;
          const absFrom = block.from + win.offset + fuzzy.start;
          const absTo = block.from + win.offset + fuzzy.end;
          const ctx = contextScoreAt(raw, absFrom, absTo - absFrom, anchor);
          const headingBonus = headingPathMatches(block, anchor.headingPath) ? 0.04 : 0;
          const score = fuzzy.similarity + headingBonus + 0.08 * ctx.ratio;
          if (!bestCandidate || score > bestCandidate.score) {
            bestCandidate = {
              from: absFrom,
              to: absTo,
              similarity: fuzzy.similarity,
              score,
              ctxRatio: ctx.ratio,
            };
          }
        }
      }

      const minSimilarity = exact.length < 10 ? 0.72 : 0.62;
      if (bestCandidate && bestCandidate.similarity >= minSimilarity) {
        return {
          status: 'resolved',
          from: bestCandidate.from,
          to: bestCandidate.to,
          tier: 3,
          confidence: Number(Math.min(0.84, bestCandidate.similarity).toFixed(3)),
        };
      }
    }
  }

  return { status: 'stale', from: null, to: null, tier: 0, confidence: 0 };
}
