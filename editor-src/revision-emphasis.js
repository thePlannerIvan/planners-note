import { canonicalMarksKey } from './suggestions.js';

// All offsets below refer to the rendered text, never to Markdown or editor positions.
const segmenter = granularity => typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity }) : null;
const sentences = segmenter('sentence');
const words = segmenter('word');
const graphemes = segmenter('grapheme');

// Keep links and code atomic. Ordinary marks influence equality even when
// the visible text has not changed (for instance bold becoming italic).
function readSentences(nodes) {
  const text = nodes.map(n => n.text).join('');
  const runs = [];
  for (const node of nodes) {
    if (node.type !== 'text') return null;
    const marks = canonicalMarksKey(node.marks);
    const atomic = node.marks?.some(m => m.type === 'link' || m.type === 'code');
    const run = { marks, atomic };
    for (let i = 0; i < node.text.length; i++) runs.push(run);
  }
  return Array.from(sentences.segment(text), ({ index, segment }) => ({
    index, segment, runs: runs.slice(index, index + segment.length),
  }));
}

function tokenize({ segment, runs }) {
  const tokens = [];
  for (let start = 0; start < segment.length;) {
    const run = runs[start];
    let end = start + 1;
    while (end < segment.length && runs[end] === run) end++;
    const text = segment.slice(start, end);
    if (run.atomic) {
      tokens.push({ index: start, segment: text, marks: run.marks });
    } else {
      for (const word of words.segment(text)) {
        const prev = tokens.at(-1);
        if (prev?.marks === run.marks && /\p{Number}$/u.test(prev.segment) && /^[%％‰‱°]/u.test(word.segment)) {
          prev.segment += word.segment;
        } else {
          tokens.push({ index: start + word.index, segment: word.segment, marks: run.marks });
        }
      }
    }
    start = end;
  }
  return tokens;
}

// LCS of one sentence, bounded even if a whole document lacks punctuation.
// Reject tied alignments: at each step the first matched pair must be unique.
function wordMatches(a, b) {
  const stride = b.length + 1;
  const size = (a.length + 1) * stride;
  if (size > 65536) return null;
  const lengths = new Uint16Array(size);
  const first = new Int32Array(size);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const p = i * stride + j;
      const match = a[i].marks === b[j].marks && a[i].segment === b[j].segment ? 1 + lengths[p + stride + 1] : 0;
      const best = lengths[p] = Math.max(match, lengths[p + stride], lengths[p + 1]);
      if (!best) continue;
      let start = match === best ? p + 1 : 0;
      for (const next of [p + stride, p + 1]) {
        if (lengths[next] === best) start = start && start !== first[next] ? -1 : first[next];
      }
      first[p] = start;
    }
  }
  const pairs = [];
  for (let p = 0; first[p];) {
    if (first[p] < 0) return null;
    const hit = first[p] - 1;
    pairs.push([a[Math.floor(hit / stride)], b[hit % stride]]);
    p = hit + stride + 1;
  }
  return pairs;
}

function compareSentence(a, b, result, requireOverlap) {
  const matches = wordMatches(tokenize(a), tokenize(b));
  if (!matches || (requireOverlap && !matches.some(([word]) => /[\p{L}\p{N}]/u.test(word.segment)))) return false;
  const ends = [0, 0];
  const parts = [a, b];
  matches.push(parts.map(s => ({ index: s.segment.length, segment: '' })));
  for (const pair of matches) {
    // Word boundaries can move after an edit. Keep any shared Han edges readable.
    const gap = pair.map((token, i) => [...graphemes.segment(parts[i].segment.slice(ends[i], token.index))]);
    const sharedHan = (x, y) => {
      const first = a.runs[ends[0] + x.index];
      const second = b.runs[ends[1] + y.index];
      return !first.atomic && first.marks === second.marks && x.segment === y.segment && /\p{Script=Han}/u.test(x.segment);
    };
    let left = 0;
    while (left < Math.min(gap[0].length, gap[1].length) &&
      sharedHan(gap[0][left], gap[1][left])) left++;
    while (Math.min(gap[0].length, gap[1].length) > left &&
      sharedHan(gap[0].at(-1), gap[1].at(-1))) {
      gap[0].pop();
      gap[1].pop();
    }
    pair.forEach((token, i) => {
      const last = gap[i].at(-1);
      const base = parts[i].index + ends[i];
      if (gap[i][left]) result[i].push([base + gap[i][left].index, base + last.index + last.segment.length]);
      ends[i] = token.index + token.segment.length;
    });
  }
  return true;
}

// Anchor exact, unique sentences first. A crossing or a duplicate makes
// positional pairing unsafe. Only one-sided gaps can change the unit count.
function align(left, right, compare) {
  const positions = new Map(right.map((s, i) => [s.segment.trim(), i]));
  if (positions.size !== right.length) return false;
  const seen = new Set();
  let from = 0, to = 0;
  for (let i = 0; i <= left.length; i++) {
    const key = left[i]?.segment.trim();
    if (seen.has(key)) return false;
    seen.add(key);
    const j = i === left.length ? right.length : positions.get(key);
    if (j === undefined) continue;
    const n = i - from, m = j - to;
    if (m < 0 || (n && m && n !== m)) return false;
    for (let k = 0; k < Math.max(n, m); k++) {
      if (!compare(n ? left[from + k] : null, m ? right[to + k] : null, n > 1 && m > 1)) return false;
    }
    if (i < left.length && !compare(left[i], right[j], false)) return false;
    from = i + 1;
    to = j + 1;
  }
  return true;
}

export function revisionEmphasis(before, after) {
  if (!sentences) return null;
  const left = readSentences(before);
  const right = readSentences(after);
  if (!left || !right) return null;
  const result = [[], []];
  const safe = align(left, right, (a, b, requireOverlap) => {
    if (!a || !b) {
      const { index, segment } = a || b;
      result[a ? 0 : 1].push([index, index + segment.trimEnd().length]);
      return true;
    }
    if (a.segment === b.segment && a.runs.every((r, j) => r.marks === b.runs[j].marks)) return true;
    return compareSentence(a, b, result, requireOverlap);
  });
  return safe ? result : null;
}

// Each input paragraph has its own origin. The original uses editor offsets,
// the preview uses text offsets in the serialized fragment.
export function paragraphEmphasis(before, after) {
  const result = [[], []];
  const safe = align(before, after, (a, b, requireOverlap) => {
    if (!a || !b) {
      const { index, segment } = a || b;
      result[a ? 0 : 1].push([index, index + segment.length]);
      return true;
    }
    if (requireOverlap) return false;
    const changes = revisionEmphasis(a.nodes, b.nodes);
    if (!changes) return false;
    [a, b].forEach(({ index }, i) => {
      for (const [from, to] of changes[i]) result[i].push([index + from, index + to]);
    });
    return true;
  });
  return safe ? result : null;
}
