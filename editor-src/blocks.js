/**
 * Pure, protocol-agnostic Markdown block splitter, GFM table / TSV / HTML table converter,
 * image line parser, heading subtree helper, and live word counter.
 */

export const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
export const ATX_HEADING_RE = /^\s{0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
export const HR_RE = /^\s{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})\s*$/;
export const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
export const IMAGE_LINE_RE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+(?:"([^"]*)"|'([^']*)'))?\)\s*$/;
export const LIST_START_RE = /^\s{0,3}(?:[-+*]|\d{1,9}[.)])\s+/;
export const CALLOUT_FIRST_LINE_RE = /^\s{0,3}>\s*\[!([A-Za-z0-9_-]+)\]([+-])?(?:[ \t]+(.*))?$/;

export function splitLinesWithOffsets(raw) {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  const lines = [];
  let pos = 0;
  const len = text.length;
  while (pos <= len) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? len : nl;
    const lineText = text.slice(pos, end).replace(/\r$/, '');
    lines.push({ text: lineText, from: pos, to: end });
    if (nl === -1) break;
    pos = nl + 1;
    if (pos === len) break;
  }
  return lines;
}

export function isFenceOpen(lineText) {
  const m = String(lineText ?? '').match(FENCE_OPEN_RE);
  if (!m) return null;
  const seq = m[1];
  const ch = seq[0];
  const info = m[2] ?? '';
  if (ch === '`' && info.includes('`')) return null;
  return { char: ch, len: seq.length, info: info.trim() };
}

export function isFenceClose(lineText, fenceChar, fenceLen) {
  const trimmed = String(lineText ?? '').trim();
  if (!trimmed || trimmed[0] !== fenceChar) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return trimmed.length >= fenceLen;
}

function cleanHeadingText(rawText) {
  if (!rawText) return '';
  return rawText.replace(/[ \t]+#+[ \t]*$/, '').trim();
}

export function parseFrontmatterLines(lines) {
  if (lines.length < 2 || lines[0].text.trim() !== '---') return null;
  for (let i = 1; i < lines.length; i += 1) {
    const t = lines[i].text.trim();
    if (t === '---' || t === '...') {
      return { from: lines[0].from, to: lines[i].to, endIdx: i };
    }
  }
  return null;
}

export function splitTableRow(line) {
  let s = String(line ?? '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      cur += s[i + 1] === '|' ? '|' : s.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseAlignCell(cell) {
  const t = String(cell ?? '').trim();
  const left = t.startsWith(':');
  const right = t.endsWith(':');
  if (left && right) return 'center';
  if (left) return 'left';
  if (right) return 'right';
  return null;
}

export function parseTableBlock(raw) {
  const lines = String(raw ?? '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length < 2 || !TABLE_SEP_RE.test(lines[1])) return null;
  const header = splitTableRow(lines[0]);
  const sep = splitTableRow(lines[1]);
  const colCount = Math.max(header.length, sep.length);
  const padRow = (row) => {
    const out = row.slice(0, colCount);
    while (out.length < colCount) out.push('');
    return out;
  };
  const align = padRow(sep).map(parseAlignCell);
  const rows = lines.slice(2).map((l) => padRow(splitTableRow(l)));
  return {
    header: padRow(header),
    align,
    rows,
  };
}

export function formatMarkdownTable(allRows, align = null) {
  if (!Array.isArray(allRows) || allRows.length === 0) return '';
  const colCount = Math.max(...allRows.map((r) => r.length), 1);
  const norm = (row) => {
    const out = [];
    for (let c = 0; c < colCount; c += 1) {
      out.push(String(row[c] ?? '').replace(/(^|[^\\])\|/g, '$1\\|').replace(/\r?\n/g, ' ').trim());
    }
    return `| ${out.join(' | ')} |`;
  };
  const sepCells = [];
  for (let c = 0; c < colCount; c += 1) {
    const a = align?.[c] ?? null;
    if (a === 'center') sepCells.push(':---:');
    else if (a === 'left') sepCells.push(':---');
    else if (a === 'right') sepCells.push('---:');
    else sepCells.push('---');
  }
  const lines = [norm(allRows[0]), `| ${sepCells.join(' | ')} |`];
  for (let r = 1; r < allRows.length; r += 1) {
    lines.push(norm(allRows[r]));
  }
  return lines.join('\n');
}

export function tsvToMarkdownTable(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!raw.includes('\t')) return null;
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"' && raw[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') {
      inQuotes = true;
    } else if (ch === '\t') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((c) => c !== '')) rows.push(row);

  if (rows.length < 2) return null;
  const maxCols = Math.max(...rows.map((r) => r.length));
  if (maxCols < 2) return null;
  const tabRows = rows.filter((r) => r.length >= 2);
  if (tabRows.length < 2) return null;
  return formatMarkdownTable(rows);
}

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function htmlTableToMarkdownTable(html) {
  const src = String(html ?? '');
  const tableMatch = src.match(/<table\b[^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) return null;
  const tableHtml = tableMatch[1];
  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRe.exec(tableHtml)) !== null) {
    const cells = [];
    const cellRe = /<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let cellMatch;
    while ((cellMatch = cellRe.exec(trMatch[1])) !== null) {
      const cleaned = decodeHtmlEntities(
        cellMatch[2]
          .replace(/<br\s*\/?>/gi, ' ')
          .replace(/<[^>]+>/g, ''),
      ).replace(/\s+/g, ' ').trim();
      cells.push(cleaned);
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return null;
  if (rows.length === 1) rows.push(rows[0].map(() => ''));
  return formatMarkdownTable(rows);
}

export function parseImageLine(raw) {
  const m = String(raw ?? '').trim().match(IMAGE_LINE_RE);
  if (!m) return null;
  return {
    alt: m[1] ?? '',
    path: (m[2] ?? '').replace(/^<|>$/g, ''),
    title: m[3] ?? m[4] ?? '',
  };
}

export function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false;
  return lines[idx].text.includes('|') && TABLE_SEP_RE.test(lines[idx + 1].text);
}

/**
 * Shared top-level Markdown block scanner used by both `splitMarkdownBlocks` and `splitRawBlocks`.
 */
export function scanMarkdownBlocks(
  rawInput,
  {
    allowFrontmatter = true,
    detectCallout = false,
    includeHeadingText = true,
    includeParsedTable = true,
  } = {},
) {
  const raw = typeof rawInput === 'string' ? rawInput : String(rawInput ?? '');
  const lines = splitLinesWithOffsets(raw);
  const blocks = [];
  let idx = 0;

  if (allowFrontmatter) {
    const fm = parseFrontmatterLines(lines);
    if (fm) {
      blocks.push({
        type: 'frontmatter',
        raw: raw.slice(fm.from, fm.to),
        from: fm.from,
        to: fm.to,
      });
      idx = fm.endIdx + 1;
    }
  }

  while (idx < lines.length) {
    const line = lines[idx];
    if (line.text.trim() === '') {
      idx += 1;
      continue;
    }

    const fence = isFenceOpen(line.text);
    if (fence) {
      const startIdx = idx;
      idx += 1;
      while (idx < lines.length && !isFenceClose(lines[idx].text, fence.char, fence.len)) {
        idx += 1;
      }
      const endIdx = idx < lines.length ? idx : lines.length - 1;
      if (idx < lines.length) idx += 1;
      const from = lines[startIdx].from;
      const to = lines[endIdx].to;
      blocks.push({
        type: 'code',
        lang: fence.info,
        raw: raw.slice(from, to),
        from,
        to,
      });
      continue;
    }

    const hMatch = line.text.match(ATX_HEADING_RE);
    if (hMatch) {
      const level = hMatch[1].length;
      const block = {
        type: 'heading',
        level,
        raw: raw.slice(line.from, line.to),
        from: line.from,
        to: line.to,
      };
      if (includeHeadingText) {
        block.text = cleanHeadingText(hMatch[2] ?? '');
      }
      blocks.push(block);
      idx += 1;
      continue;
    }

    if (HR_RE.test(line.text)) {
      blocks.push({
        type: 'rule',
        raw: raw.slice(line.from, line.to),
        from: line.from,
        to: line.to,
      });
      idx += 1;
      continue;
    }

    if (isTableStart(lines, idx)) {
      const startIdx = idx;
      idx += 2;
      while (
        idx < lines.length
        && lines[idx].text.trim() !== ''
        && lines[idx].text.includes('|')
        && !ATX_HEADING_RE.test(lines[idx].text)
        && !isFenceOpen(lines[idx].text)
      ) {
        idx += 1;
      }
      const endIdx = idx - 1;
      const from = lines[startIdx].from;
      const to = lines[endIdx].to;
      const slice = raw.slice(from, to);
      const block = {
        type: 'table',
        raw: slice,
        from,
        to,
      };
      if (includeParsedTable) {
        block.table = parseTableBlock(slice);
      }
      blocks.push(block);
      continue;
    }

    if (/^\s{0,3}>/.test(line.text)) {
      const startIdx = idx;
      idx += 1;
      while (
        idx < lines.length
        && lines[idx].text.trim() !== ''
        && !ATX_HEADING_RE.test(lines[idx].text)
        && !isFenceOpen(lines[idx].text)
        && !HR_RE.test(lines[idx].text)
      ) {
        idx += 1;
      }
      const endIdx = idx - 1;
      const from = lines[startIdx].from;
      const to = lines[endIdx].to;
      const isCallout = detectCallout && CALLOUT_FIRST_LINE_RE.test(lines[startIdx].text);
      blocks.push({
        type: isCallout ? 'callout' : 'quote',
        raw: raw.slice(from, to),
        from,
        to,
      });
      continue;
    }

    const img = parseImageLine(line.text);
    if (img) {
      blocks.push({
        type: 'image',
        image: img,
        raw: raw.slice(line.from, line.to),
        from: line.from,
        to: line.to,
      });
      idx += 1;
      continue;
    }

    const isList = LIST_START_RE.test(line.text);
    const startIdx = idx;
    idx += 1;
    while (idx < lines.length) {
      const cur = lines[idx].text;
      if (cur.trim() === '') break;
      if (ATX_HEADING_RE.test(cur)) break;
      if (isFenceOpen(cur)) break;
      if (HR_RE.test(cur)) break;
      if (isTableStart(lines, idx)) break;
      if (!isList && /^\s{0,3}>/.test(cur)) break;
      if (parseImageLine(cur)) break;
      idx += 1;
    }
    const endIdx = idx - 1;
    const from = lines[startIdx].from;
    const to = lines[endIdx].to;
    blocks.push({
      type: isList ? 'list' : 'paragraph',
      raw: raw.slice(from, to),
      from,
      to,
    });
  }

  return blocks;
}

/**
 * Split pure Markdown text into contiguous block spans with exact `[from, to]` offsets.
 */
export function splitMarkdownBlocks(rawInput, { allowFrontmatter = true } = {}) {
  return scanMarkdownBlocks(rawInput, {
    allowFrontmatter,
    detectCallout: false,
    includeHeadingText: true,
    includeParsedTable: true,
  });
}

export function computeHeadingSubtreeRange(doc, spans, headingIdx) {
  const list = Array.isArray(spans) ? spans : [];
  const head = list[headingIdx];
  if (!head || head.type !== 'heading') return null;
  const level = head.level ?? 1;
  let lastIdx = headingIdx;
  for (let i = headingIdx + 1; i < list.length; i += 1) {
    const s = list[i];
    if (s.type === 'heading' && (s.level ?? 6) <= level) break;
    lastIdx = i;
  }
  const endPos = list[lastIdx].to;
  return {
    from: head.from,
    to: typeof doc?.length === 'number' ? Math.min(endPos, doc.length) : endPos,
    startIdx: headingIdx,
    endIdx: lastIdx,
  };
}

export function wordCountOf(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) ?? []).length;
  const latinWords = (text.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ').match(/[A-Za-z0-9_'-]+/g) ?? []).length;
  const chars = text.length;
  const charsNoWs = text.replace(/\s/g, '').length;
  const lines = text ? text.split('\n').length : 0;
  return {
    chars,
    chars_no_ws: charsNoWs,
    cjk,
    latin_words: latinWords,
    words: cjk + latinWords,
    lines,
  };
}
