/**
 * Pure, protocol-agnostic Markdown parser and inline utilities.
 * - Code-fence aware (``` and ~~~)
 * - Supports double/multi-backtick inline code spans
 * - Handles empty headings (`# `, `##`) without escaping
 * - Unrestricted GFM (strikethrough, tables, images, frontmatter)
 */
import { sha256 } from './doc-io.mjs';

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^\s{0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
const HR_RE = /^\s{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})\s*$/;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;

function splitLinesWithOffsets(raw) {
  const lines = [];
  let pos = 0;
  const len = raw.length;
  while (pos <= len) {
    const nl = raw.indexOf('\n', pos);
    const end = nl === -1 ? len : nl;
    const text = raw.slice(pos, end).replace(/\r$/, '');
    lines.push({ text, from: pos, to: end });
    if (nl === -1) break;
    pos = nl + 1;
    if (pos === len) {
      // Trailing newline ends the file; don't emit a phantom empty line after it.
      break;
    }
  }
  return lines;
}

function cleanHeadingText(rawText) {
  if (!rawText) return '';
  return rawText.replace(/[ \t]+#+[ \t]*$/, '').trim();
}

function parseFrontmatterLines(lines) {
  if (lines.length < 2 || lines[0].text.trim() !== '---') return null;
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const t = lines[i].text.trim();
    if (t === '---' || t === '...') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return null;
  const data = {};
  for (let i = 1; i < endIdx; i += 1) {
    const m = lines[i].text.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).replace(/\\(["'\\])/g, '$1');
    }
    data[m[1]] = val;
  }
  return {
    endIdx,
    from: lines[0].from,
    to: lines[endIdx].to,
    data,
  };
}

function isFenceClose(lineText, fenceChar, fenceLen) {
  const trimmed = lineText.trim();
  if (!trimmed) return false;
  if (trimmed[0] !== fenceChar) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return trimmed.length >= fenceLen;
}

function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false;
  return lines[idx].text.includes('|') && TABLE_SEP_RE.test(lines[idx + 1].text);
}

/**
 * Parse Markdown into blocks, heading outline, and frontmatter without mutating content.
 */
export function parseDocument(rawInput) {
  const raw = typeof rawInput === 'string' ? rawInput : String(rawInput ?? '');
  const lines = splitLinesWithOffsets(raw);
  const blocks = [];
  const outline = [];
  const headingStack = [];
  let frontmatter = {};
  let idx = 0;

  const fm = parseFrontmatterLines(lines);
  if (fm) {
    frontmatter = fm.data;
    blocks.push({
      index: blocks.length,
      type: 'frontmatter',
      raw: raw.slice(fm.from, fm.to),
      text: raw.slice(fm.from, fm.to),
      from: fm.from,
      to: fm.to,
      lineFrom: 0,
      lineTo: fm.endIdx,
      headingPath: [],
      blockHash: sha256(raw.slice(fm.from, fm.to)),
    });
    idx = fm.endIdx + 1;
  }

  const currentHeadingPath = () => headingStack.map((h) => h.text);

  while (idx < lines.length) {
    const line = lines[idx];
    if (line.text.trim() === '') {
      idx += 1;
      continue;
    }

    // 1. Code fence (``` or ~~~)
    const fenceMatch = line.text.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const fenceSeq = fenceMatch[1];
      const fenceChar = fenceSeq[0];
      const fenceLen = fenceSeq.length;
      const info = fenceMatch[2] ?? '';
      // CommonMark: backtick fence info string cannot contain backticks
      if (!(fenceChar === '`' && info.includes('`'))) {
        const startIdx = idx;
        idx += 1;
        while (idx < lines.length && !isFenceClose(lines[idx].text, fenceChar, fenceLen)) {
          idx += 1;
        }
        const endIdx = idx < lines.length ? idx : lines.length - 1;
        if (idx < lines.length) idx += 1;
        const from = lines[startIdx].from;
        const to = lines[endIdx].to;
        const slice = raw.slice(from, to);
        blocks.push({
          index: blocks.length,
          type: 'code',
          raw: slice,
          text: slice,
          from,
          to,
          lineFrom: startIdx,
          lineTo: endIdx,
          headingPath: currentHeadingPath(),
          blockHash: sha256(slice),
        });
        continue;
      }
    }

    // 2. ATX Heading (including empty headings like `# ` or `##`)
    const headingMatch = line.text.match(ATX_HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = cleanHeadingText(headingMatch[2] ?? '');
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });
      const headingPath = currentHeadingPath();
      const slice = raw.slice(line.from, line.to);
      const block = {
        index: blocks.length,
        type: 'heading',
        level,
        raw: slice,
        text,
        from: line.from,
        to: line.to,
        lineFrom: idx,
        lineTo: idx,
        headingPath,
        blockHash: sha256(slice),
      };
      blocks.push(block);
      outline.push({
        index: block.index,
        level,
        raw: slice,
        text,
        from: line.from,
        to: line.to,
        headingPath,
      });
      idx += 1;
      continue;
    }

    // 3. Horizontal rule
    if (HR_RE.test(line.text)) {
      const slice = raw.slice(line.from, line.to);
      blocks.push({
        index: blocks.length,
        type: 'hr',
        raw: slice,
        text: slice,
        from: line.from,
        to: line.to,
        lineFrom: idx,
        lineTo: idx,
        headingPath: currentHeadingPath(),
        blockHash: sha256(slice),
      });
      idx += 1;
      continue;
    }

    // 4. GFM Table
    if (isTableStart(lines, idx)) {
      const startIdx = idx;
      idx += 2;
      while (
        idx < lines.length
        && lines[idx].text.trim() !== ''
        && lines[idx].text.includes('|')
        && !ATX_HEADING_RE.test(lines[idx].text)
        && !FENCE_OPEN_RE.test(lines[idx].text)
      ) {
        idx += 1;
      }
      const endIdx = idx - 1;
      const from = lines[startIdx].from;
      const to = lines[endIdx].to;
      const slice = raw.slice(from, to);
      blocks.push({
        index: blocks.length,
        type: 'table',
        raw: slice,
        text: slice,
        from,
        to,
        lineFrom: startIdx,
        lineTo: endIdx,
        headingPath: currentHeadingPath(),
        blockHash: sha256(slice),
      });
      continue;
    }

    // 5. Blockquote
    if (/^\s{0,3}>/.test(line.text)) {
      const startIdx = idx;
      idx += 1;
      while (
        idx < lines.length
        && lines[idx].text.trim() !== ''
        && !ATX_HEADING_RE.test(lines[idx].text)
        && !FENCE_OPEN_RE.test(lines[idx].text)
        && !HR_RE.test(lines[idx].text)
      ) {
        idx += 1;
      }
      const endIdx = idx - 1;
      const from = lines[startIdx].from;
      const to = lines[endIdx].to;
      const slice = raw.slice(from, to);
      blocks.push({
        index: blocks.length,
        type: 'blockquote',
        raw: slice,
        text: slice,
        from,
        to,
        lineFrom: startIdx,
        lineTo: endIdx,
        headingPath: currentHeadingPath(),
        blockHash: sha256(slice),
      });
      continue;
    }

    // 6. List or Paragraph (contiguous non-blank lines until next block starter)
    const isListStart = /^\s{0,3}(?:[-+*]|\d{1,9}[.)])\s+/.test(line.text);
    const startIdx = idx;
    idx += 1;
    while (idx < lines.length) {
      const cur = lines[idx].text;
      if (cur.trim() === '') break;
      if (ATX_HEADING_RE.test(cur)) break;
      if (FENCE_OPEN_RE.test(cur)) break;
      if (HR_RE.test(cur)) break;
      if (isTableStart(lines, idx)) break;
      if (!isListStart && /^\s{0,3}>/.test(cur)) break;
      idx += 1;
    }
    const endIdx = idx - 1;
    const from = lines[startIdx].from;
    const to = lines[endIdx].to;
    const slice = raw.slice(from, to);
    blocks.push({
      index: blocks.length,
      type: isListStart ? 'list' : 'paragraph',
      raw: slice,
      text: slice,
      from,
      to,
      lineFrom: startIdx,
      lineTo: endIdx,
      headingPath: currentHeadingPath(),
      blockHash: sha256(slice),
    });
  }

  return { raw, frontmatter, blocks, outline };
}

/**
 * Replace inline code spans (single, double, or N-backtick) with spaces,
 * preserving character indices so inline regex scans never match inside code spans.
 */
export function maskInlineCodeSpans(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen += 1;
      // Search for matching closing sequence of exact tickLen
      let search = i + tickLen;
      let closeIdx = -1;
      while (search < text.length) {
        if (text[search] === '`') {
          let run = 0;
          while (search + run < text.length && text[search + run] === '`') run += 1;
          if (run === tickLen) {
            closeIdx = search;
            break;
          }
          search += run;
        } else {
          search += 1;
        }
      }
      if (closeIdx !== -1) {
        const spanLen = closeIdx + tickLen - i;
        out += ' '.repeat(spanLen);
        i = closeIdx + tickLen;
        continue;
      }
      out += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

const IMAGE_REF_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;

/** Extract Markdown image references while ignoring code blocks and inline code spans. */
export function extractImageRefs(raw) {
  const parsed = parseDocument(raw);
  const refs = [];
  for (const block of parsed.blocks) {
    if (block.type === 'code' || block.type === 'frontmatter') continue;
    const masked = maskInlineCodeSpans(block.raw);
    IMAGE_REF_RE.lastIndex = 0;
    let match;
    while ((match = IMAGE_REF_RE.exec(masked)) !== null) {
      const path = match[2].replace(/^<|>$/g, '');
      refs.push({
        alt: match[1],
        path,
        headingPath: block.headingPath,
        blockHash: block.blockHash,
      });
    }
  }
  return refs;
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
