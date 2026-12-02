/**
 * Pure suggestion diffing, borrow-adjacent-char pairing (matching editor ADR-0001),
 * and clean whitespace/punctuation cleanup on accept.
 * Zero CM6 dependency so both Node unit tests and browser bundle share one source of truth.
 */

const DUP_PUNCT_PAIR = new Set([',', '，', '。', '；', ';', '：', ':', '、', '！', '!', '？', '?']);
const SPACE_BEFORE_PUNCT_RE = /^[，。；：、！？,.!?;:]/;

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

  if (isPureSpaceDel && hunkFrom > 0 && hunkTo < doc.length && doc[hunkFrom - 1] !== '\n' && doc[hunkTo] !== '\n') {
    candidates.push({
      from: hunkFrom - 1,
      to: hunkTo + 1,
      delText: doc[hunkFrom - 1] + del + doc[hunkTo],
      insText: doc[hunkFrom - 1] + doc[hunkTo],
    });
  }
  if (hunkFrom > 0 && doc[hunkFrom - 1] !== '\n') {
    candidates.push({
      from: hunkFrom - 1,
      to: hunkTo,
      delText: doc[hunkFrom - 1] + del,
      insText: doc[hunkFrom - 1] + ins,
    });
  }
  if (hunkTo < doc.length && doc[hunkTo] !== '\n') {
    candidates.push({
      from: hunkFrom,
      to: hunkTo + 1,
      delText: del + doc[hunkTo],
      insText: ins + doc[hunkTo],
    });
  }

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
  if (candidates.length > 0) {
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
    if (suggestion.reason) parts.push(suggestion.reason);
    if (suggestion.verifyHint) parts.push(`核查方向：${suggestion.verifyHint}`);
    return parts.join('\n') || '疑似存在事实风险，点击标记为待查证';
  }
  const sev = suggestion.severity && SEVERITY_LABEL[suggestion.severity]
    ? `【${SEVERITY_LABEL[suggestion.severity]}】`
    : '';
  const reason = suggestion.reason ? `${sev}${suggestion.reason}` : `${sev}点击绿色采纳修改，点击红色保留原文`;
  return reason;
}
