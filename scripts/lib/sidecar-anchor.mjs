/**
 * 3-tier sidecar fuzzy anchoring engine:
 *   Tier 1: blockHash + exact quote
 *   Tier 2: exact prefix + exact + suffix window anywhere in document
 *   Tier 3: headingPath + n-gram candidate pruning + semi-global Levenshtein
 *   Else:   `stale` (retains original anchor context for human comparison)
 */
import { createHash } from 'node:crypto';
import { parseDocument } from './markdown.mjs';

const CONTEXT_LEN = 48;
const TIER3_CACHE_MAX = 512;
const DOC_SHA_CACHE_MAX = 16;
const tier3Cache = new Map();
const docShaCache = new Map();
let tier3CacheHits = 0;
let tier3CacheMisses = 0;

function sha256Str(str) {
  return createHash('sha256').update(str).digest('hex');
}

function docShaOf(raw, parsedDoc = null) {
  if (typeof parsedDoc?.sha256 === 'string' && parsedDoc.sha256) return parsedDoc.sha256;
  const hit = docShaCache.get(raw);
  if (hit) {
    docShaCache.delete(raw);
    docShaCache.set(raw, hit);
    return hit;
  }
  const digest = sha256Str(raw);
  docShaCache.set(raw, digest);
  if (docShaCache.size > DOC_SHA_CACHE_MAX) {
    docShaCache.delete(docShaCache.keys().next().value);
  }
  return digest;
}

function anchorHashOf(anchor) {
  const path = Array.isArray(anchor.headingPath) ? anchor.headingPath.join('\x1f') : '';
  return sha256Str([
    anchor.exact ?? '',
    anchor.prefix ?? '',
    anchor.suffix ?? '',
    anchor.blockHash ?? '',
    anchor.prevBlockHash ?? '',
    anchor.nextBlockHash ?? '',
    path,
  ].join('\0')).slice(0, 24);
}

function tier3CacheGet(key) {
  const hit = tier3Cache.get(key);
  if (!hit) {
    tier3CacheMisses += 1;
    return null;
  }
  tier3Cache.delete(key);
  tier3Cache.set(key, hit);
  tier3CacheHits += 1;
  return { ...hit };
}

function tier3CacheSet(key, value) {
  const stored = { ...value };
  if (tier3Cache.has(key)) tier3Cache.delete(key);
  tier3Cache.set(key, stored);
  if (tier3Cache.size > TIER3_CACHE_MAX) {
    tier3Cache.delete(tier3Cache.keys().next().value);
  }
  return { ...stored };
}

export function clearAnchorCache() {
  tier3Cache.clear();
  docShaCache.clear();
  tier3CacheHits = 0;
  tier3CacheMisses = 0;
}

export function getAnchorCacheStats() {
  return {
    size: tier3Cache.size,
    max: TIER3_CACHE_MAX,
    hits: tier3CacheHits,
    misses: tier3CacheMisses,
  };
}

export function captureAnchor(docRaw, from, to, parsedDoc = null) {
  const raw = typeof docRaw === 'string' ? docRaw : '';
  const start = Math.max(0, Math.min(raw.length, Number(from) || 0));
  const end = Math.max(start, Math.min(raw.length, Number(to) || start));
  const parsed = parsedDoc ?? parseDocument(raw);
  let blockIdx = parsed.blocks.findIndex((b) => start >= b.from && start <= b.to);
  if (blockIdx === -1) blockIdx = parsed.blocks.findIndex((b) => end >= b.from && end <= b.to);
  const block = blockIdx >= 0 ? parsed.blocks[blockIdx] : null;
  const prevBlockHash = blockIdx > 0 ? parsed.blocks[blockIdx - 1].blockHash : '';
  const nextBlockHash = blockIdx >= 0 && blockIdx + 1 < parsed.blocks.length
    ? parsed.blocks[blockIdx + 1].blockHash
    : '';
  return {
    headingPath: block?.headingPath ? [...block.headingPath] : [],
    exact: raw.slice(start, end),
    prefix: raw.slice(Math.max(0, start - CONTEXT_LEN), start),
    suffix: raw.slice(end, Math.min(raw.length, end + CONTEXT_LEN)),
    blockHash: block?.blockHash ?? '',
    ...(prevBlockHash ? { prevBlockHash } : {}),
    ...(nextBlockHash ? { nextBlockHash } : {}),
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

/**
 * Target-normalized multiset n-gram containment coefficient in `[0, 1]`.
 * Unlike symmetric Dice, containment divides only by the target (`needle`) length so
 * short phrases inside long paragraphs are never diluted (CE-1), and multiset consumption
 * guarantees the score is strictly bounded within `[0, 1]` (CE-2).
 */
export function ngramContainment(haystack, needle) {
  const h = String(haystack ?? '');
  const q = String(needle ?? '');
  if (!q || !h) return 0;
  const n = q.length >= 24 ? 3 : 2;
  if (q.length < n || h.length < n) return h.includes(q) ? 1 : 0;
  const total = q.length - n + 1;
  const need = new Map();
  for (let i = 0; i <= q.length - n; i += 1) {
    const g = q.slice(i, i + n);
    need.set(g, (need.get(g) ?? 0) + 1);
  }
  let matched = 0;
  for (let i = 0; i <= h.length - n; i += 1) {
    const g = h.slice(i, i + n);
    const rem = need.get(g);
    if (rem && rem > 0) {
      need.set(g, rem - 1);
      matched += 1;
      if (matched === total) return 1;
    }
  }
  return matched / total;
}

/**
 * Exact 1-gram character multiset lower bound:
 * any edit alignment of `query` against a substring of `text` has `dist >= query.length - matchedChars`.
 */
function passesCharMultisetBound(text, query, maxDist) {
  const m = query.length;
  if (maxDist >= m) return true;
  const need = new Map();
  for (let i = 0; i < m; i += 1) {
    const c = query.charCodeAt(i);
    need.set(c, (need.get(c) ?? 0) + 1);
  }
  const minRequired = m - maxDist;
  let matched = 0;
  for (let j = 0; j < text.length; j += 1) {
    const c = text.charCodeAt(j);
    const rem = need.get(c);
    if (rem && rem > 0) {
      need.set(c, rem - 1);
      matched += 1;
      if (matched >= minRequired) return true;
    }
  }
  return false;
}

/**
 * Banded & active-column pruned semi-global Levenshtein distance (`maxDist`):
 * mathematically identical to full semi-global DP for every match with `dist <= maxDist`,
 * while pruning unreachable left/right columns outside the active band `[prevFirst..prevLast]`.
 */
export function bestFuzzySubstring(text, query, maxDist = Infinity) {
  const m = query.length;
  const n = text.length;
  if (m === 0 || n === 0) return null;

  const finiteBound = Number.isFinite(maxDist);
  const limit = finiteBound ? Math.max(0, Math.floor(maxDist)) : m;
  if (finiteBound && !passesCharMultisetBound(text, query, limit)) return null;

  const INF = limit + 1;
  let prevCost = new Int32Array(n + 1);
  let currCost = new Int32Array(n + 1);
  let prevStart = new Int32Array(n + 1);
  let currStart = new Int32Array(n + 1);

  for (let j = 0; j <= n; j += 1) {
    prevCost[j] = 0;
    prevStart[j] = j;
  }

  let prevFirst = 0;
  let prevLast = n;

  for (let i = 1; i <= m; i += 1) {
    const qc = query.charCodeAt(i - 1);
    const startJ = prevFirst > 0 ? prevFirst : 1;
    let nextFirst = n + 1;
    let nextLast = -1;

    if (i <= limit) {
      currCost[0] = i;
      currStart[0] = 0;
      nextFirst = 0;
      nextLast = 0;
    } else {
      currCost[0] = INF;
      currStart[0] = 0;
    }
    if (startJ > 1) {
      currCost[startJ - 1] = INF;
      currStart[startJ - 1] = startJ - 1;
    }

    const hardStopAfter = prevLast + 1;
    for (let j = startJ; j <= n; j += 1) {
      const diagCost = (j - 1 >= prevFirst && j - 1 <= prevLast) ? prevCost[j - 1] : INF;
      const upCost = (j >= prevFirst && j <= prevLast) ? prevCost[j] : INF;
      const leftCost = currCost[j - 1];

      const subCost = diagCost + (qc === text.charCodeAt(j - 1) ? 0 : 1);
      const delCost = upCost + 1;
      const insCost = leftCost + 1;

      let cellCost;
      if (subCost <= insCost && subCost <= delCost) {
        cellCost = subCost;
        currStart[j] = prevStart[j - 1];
      } else if (delCost <= insCost) {
        cellCost = delCost;
        currStart[j] = prevStart[j];
      } else {
        cellCost = insCost;
        currStart[j] = currStart[j - 1];
      }

      if (cellCost > limit) {
        currCost[j] = INF;
        if (j > hardStopAfter) break;
      } else {
        currCost[j] = cellCost;
        if (nextFirst > j) nextFirst = j;
        nextLast = j;
      }
    }

    if (nextFirst > nextLast) return null;
    prevFirst = nextFirst;
    prevLast = nextLast;
    [prevCost, currCost] = [currCost, prevCost];
    [prevStart, currStart] = [currStart, prevStart];
  }

  let bestEnd = 0;
  let bestStart = 0;
  let bestDist = Infinity;
  let bestSim = -1;
  const scanFrom = Math.max(1, prevFirst);
  const scanTo = Math.min(n, prevLast);
  for (let j = scanFrom; j <= scanTo; j += 1) {
    const dist = prevCost[j];
    if (dist > limit) continue;
    const start = prevStart[j];
    const spanLen = Math.max(1, j - start);
    const sim = 1 - dist / Math.max(m, spanLen);
    if (sim > bestSim || (sim === bestSim && dist < bestDist)) {
      bestSim = sim;
      bestDist = dist;
      bestEnd = j;
      bestStart = start;
    }
  }
  if (bestSim < 0) return null;
  return { start: bestStart, end: bestEnd, dist: bestDist, similarity: bestSim };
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

function scoreTier1Candidate(raw, parsed, block, absFrom, len, anchor) {
  let score = 0;
  if (Array.isArray(anchor.headingPath) && anchor.headingPath.length > 0) {
    if (headingPathsEqual(block.headingPath, anchor.headingPath)) score += 200;
    else if (headingPathMatches(block, anchor.headingPath)) score += 80;
  }
  const ctx = contextScoreAt(raw, absFrom, len, anchor);
  score += ctx.matched * 2 + ctx.ratio * 100;
  if (anchor.prevBlockHash && block.index > 0 && parsed.blocks[block.index - 1]?.blockHash === anchor.prevBlockHash) {
    score += 60;
  }
  if (anchor.nextBlockHash && block.index + 1 < parsed.blocks.length && parsed.blocks[block.index + 1]?.blockHash === anchor.nextBlockHash) {
    score += 60;
  }
  return score;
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

  // Tier 1: blockHash + exact (with headingPath + prefix/suffix + neighbor-hash disambiguation for duplicate blocks, CE-3)
  if (anchor.blockHash) {
    const hashMatches = parsed.blocks.filter((b) => b.blockHash === anchor.blockHash);
    let bestTier1 = null;
    for (const block of hashMatches) {
      if (exact === '') {
        const offsets = [block.from];
        const pre = anchor.prefix ?? '';
        const suf = anchor.suffix ?? '';
        if (pre || suf) {
          const combined = `${pre}${suf}`;
          if (combined.length >= 2) {
            const innerIdx = block.raw.indexOf(combined);
            if (innerIdx !== -1) offsets.push(block.from + innerIdx + pre.length);
          }
        }
        for (const abs of offsets) {
          const score = scoreTier1Candidate(raw, parsed, block, abs, 0, anchor);
          if (!bestTier1 || score > bestTier1.score) {
            bestTier1 = { from: abs, to: abs, score };
          }
        }
        continue;
      }
      const indices = findAllIndices(block.raw, exact);
      for (const rel of indices) {
        const abs = block.from + rel;
        const score = scoreTier1Candidate(raw, parsed, block, abs, exact.length, anchor);
        if (!bestTier1 || score > bestTier1.score) {
          bestTier1 = { from: abs, to: abs + exact.length, score };
        }
      }
    }
    if (bestTier1) {
      return {
        status: 'resolved',
        from: bestTier1.from,
        to: bestTier1.to,
        tier: 1,
        confidence: 1.0,
      };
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
        const hBonus = block && Array.isArray(anchor.headingPath) && anchor.headingPath.length > 0
          ? (headingPathsEqual(block.headingPath, anchor.headingPath) ? 0.25 : (headingPathMatches(block, anchor.headingPath) ? 0.12 : 0))
          : 0;
        return { pos, score: ctx.ratio + hBonus, matched: ctx.matched };
      }).sort((a, b) => b.score - a.score);
      if (scored[0].matched >= 4 || (scored[0].score > scored[1].score + 0.08 && scored[0].score >= 0.20)) {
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

  // Tier 3: headingPath + target-normalized containment pruning + bounded banded semi-global Levenshtein (CE-1),
  // memoized by `(docSha, anchorHash)` in bounded LRU (512 entries)
  if (exact.length >= 4) {
    const cacheKey = `${docShaOf(raw, parsed)}:${anchorHashOf(anchor)}`;
    const cached = tier3CacheGet(cacheKey);
    if (cached) return cached;

    const contentBlocks = parsed.blocks.filter((b) => b.type !== 'frontmatter' && b.type !== 'hr' && b.raw.length >= 4);
    const preferred = contentBlocks.filter((b) => headingPathMatches(b, anchor.headingPath));
    const preferredSet = new Set(preferred);
    const rest = preferred.length > 0 ? contentBlocks.filter((b) => !preferredSet.has(b)) : contentBlocks;
    const pools = preferred.length > 0 ? [preferred, rest] : [contentBlocks];
    const minSimilarity = exact.length < 10 ? 0.72 : 0.62;
    const maxDist = Math.ceil(((1 - minSimilarity) / minSimilarity) * exact.length);

    for (const pool of pools) {
      if (pool.length === 0) continue;
      const ranked = pool
        .map((block) => {
          const containment = ngramContainment(block.raw, exact);
          return {
            block,
            containment,
            rankScore: containment + (headingPathMatches(block, anchor.headingPath) ? 0.08 : 0),
          };
        })
        .sort((a, b) => b.rankScore - a.rankScore)
        .slice(0, 6);

      let bestCandidate = null;
      const winSize = Math.max(500, exact.length * 4);
      for (const { block, containment } of ranked) {
        if (containment < 0.12 && block.raw.length > winSize) continue;
        const windows = slideWindows(block.raw, winSize, Math.floor(winSize / 2));
        for (const win of windows) {
          if (windows.length > 1 && ngramContainment(win.slice, exact) < 0.12) continue;
          const fuzzy = bestFuzzySubstring(win.slice, exact, maxDist);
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

      if (bestCandidate && bestCandidate.similarity >= minSimilarity) {
        return tier3CacheSet(cacheKey, {
          status: 'resolved',
          from: bestCandidate.from,
          to: bestCandidate.to,
          tier: 3,
          confidence: Number(Math.min(0.84, bestCandidate.similarity).toFixed(3)),
        });
      }
    }

    return tier3CacheSet(cacheKey, { status: 'stale', from: null, to: null, tier: 0, confidence: 0 });
  }

  return { status: 'stale', from: null, to: null, tier: 0, confidence: 0 };
}

// An ordinal may only distinguish copies on the author's original snapshot.
// Record whether other evidence independently located the selected copy.
export function captureExactAnchor(raw, from, to, parsed) {
  const anchor = captureAnchor(raw, from, to, parsed);
  const hits = findAllIndices(raw, anchor.exact);
  if (hits.length <= 1) return anchor;
  const uniqueContext = findAllIndices(raw, anchor.prefix + anchor.exact + anchor.suffix).length === 1;
  const snapshotOnly = !uniqueContext && resolveExactAnchor(raw, anchor, parsed).from !== from;
  return {
    ...anchor, occurrences: hits.length, originalFrom: from, originalSha: docShaOf(raw, parsed),
    uniqueContext, snapshotOnly,
  };
}

// Fuzzy matching can help locate a comment, but never authorize replacing
// different bytes. Repeated quotes require a unique context, block or heading.
export function resolveExactAnchor(raw, anchor, parsed = parseDocument(raw)) {
  const stale = { status: 'stale', from: null, to: null, tier: 0, confidence: 0 };
  if (typeof anchor?.exact !== 'string') return stale;
  const { exact, prefix = '', suffix = '' } = anchor;
  const blockAt = (pos) => parsed.blocks.find((b) => pos >= b.from && pos < b.to);
  const sameBlock = (pos) => Boolean(anchor.blockHash) && blockAt(pos)?.blockHash === anchor.blockHash;
  const hits = findAllIndices(raw, exact);
  const resolved = (from) => ({
    ...(hits.length > 1 ? { nth: hits.indexOf(from), occurrences: hits.length } : {}),
    status: 'resolved', from, to: from + exact.length, tier: sameBlock(from) ? 1 : 2, confidence: 1,
  });
  // An ordinal is authoritative only on the snapshot that supplied it.
  if (anchor.originalSha && anchor.originalSha === docShaOf(raw, parsed) && hits.includes(anchor.originalFrom)) {
    return resolved(anchor.originalFrom);
  }
  if (anchor.snapshotOnly) return stale;
  if (hits.length === 1 && !anchor.occurrences) return resolved(hits[0]);
  if (exact && !hits.length) return stale;
  const contextual = findAllIndices(raw, prefix + exact + suffix).map((pos) => pos + prefix.length);
  if (contextual.length === 1 && (!anchor.occurrences || anchor.uniqueContext)) return resolved(contextual[0]);
  // If one duplicate disappeared, the last remaining occurrence is not
  // necessarily the one originally selected by nth or an explicit offset.
  if (!exact || hits.length < anchor.occurrences) return stale;
  const candidates = contextual.length ? contextual : hits;
  const matchingBlocks = candidates.filter(sameBlock);
  if (matchingBlocks.length === 1) return resolved(matchingBlocks[0]);
  if (!anchor.headingPath?.length) return stale;
  const matchingHeadings = (matchingBlocks.length ? matchingBlocks : candidates)
    .filter((pos) => headingPathsEqual(blockAt(pos)?.headingPath, anchor.headingPath));
  return matchingHeadings.length === 1 ? resolved(matchingHeadings[0]) : stale;
}
