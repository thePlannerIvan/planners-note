/**
 * Shared, zero-DOM, zero-Node-builtin pure ESM top-level Markdown block scanner.
 * Single source of truth used by both Collaboration Kernel (`scripts/lib/markdown.mjs`)
 * and Editor Frontend (`editor-src/*`) so block partitioning, offsets, `headingPath`,
 * and `blockHash` (SHA-256) are 100% identical across backend and frontend.
 */

export const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
export const ATX_HEADING_RE = /^\s{0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/;
export const HR_RE = /^\s{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})\s*$/;
export const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
export const IMAGE_LINE_RE = /^!\[((?:\\\]|[^\]])*)\]\((<[^>\r\n]+>|[^)\s]+)(?:\s+(?:"((?:\\"|[^"])*)"|'((?:\\'|[^'])*)'))?\)\s*$/;
export const LIST_START_RE = /^\s{0,3}(?:[-+*]|\d{1,9}[.)])\s+/;
export const CALLOUT_FIRST_LINE_RE = /^\s{0,3}>\s*\[!([A-Za-z0-9_-]+)\]([+-])?(?:[ \t]+(.*))?$/;

// ── Pure-JS UTF-8 SHA-256 (FIPS 180-4, zero Node builtins, zero DOM) ──

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const sharedEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8Bytes(str) {
  if (sharedEncoder) return sharedEncoder.encode(str);
  const out = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

/**
 * Compute lowercase hex SHA-256 digest of a UTF-8 string without Node builtins or WebCrypto async.
 */
export function sha256Hex(input) {
  const bytes = utf8Bytes(typeof input === 'string' ? input : String(input ?? ''));
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;

  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

// ── Line & Block-Starter Primitives ──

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
    if (pos === len) {
      // Trailing newline ends the file; do not emit a phantom empty line after it.
      break;
    }
  }
  return lines;
}

export function isFenceOpen(lineText) {
  const m = String(lineText ?? '').match(FENCE_OPEN_RE);
  if (!m) return null;
  const seq = m[1];
  const ch = seq[0];
  const info = m[2] ?? '';
  // CommonMark: backtick fence info string cannot contain backticks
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

const INDENTED_MERMAID_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*mermaid(?:\s|$)/i;

/**
 * Detect whether raw Markdown text (full document or suggestion fragment) contains a fenced `mermaid` block.
 * Tracks open/close fences so nested ```` ```mermaid ```` examples inside non-mermaid code fences do not false-positive.
 */
export function hasMermaidFence(raw) {
  if (typeof raw !== 'string' || !/mermaid/i.test(raw)) return false;
  const lines = raw.split(/\r?\n/);
  let open = null;
  for (const line of lines) {
    if (open) {
      if (isFenceClose(line, open.char, open.len)) open = null;
      continue;
    }
    const fence = isFenceOpen(line);
    if (fence) {
      const lang = (fence.info || '').trim().split(/\s+/)[0]?.toLowerCase() || '';
      if (lang === 'mermaid') return true;
      open = fence;
      continue;
    }
    if (INDENTED_MERMAID_FENCE_RE.test(line)) {
      return true;
    }
  }
  return false;
}

function cleanHeadingText(rawText) {
  if (!rawText) return '';
  return rawText.replace(/[ \t]+#+[ \t]*$/, '').trim();
}

export function parseFrontmatterLines(lines) {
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

export function parseImageLine(raw) {
  const m = String(raw ?? '').trim().match(IMAGE_LINE_RE);
  if (!m) return null;
  const rawDest = m[2] ?? '';
  const path = rawDest.startsWith('<') && rawDest.endsWith('>')
    ? rawDest.slice(1, -1).replace(/\\([<>\\])/g, '$1')
    : rawDest;
  const rawTitle = m[3] ?? m[4] ?? '';
  return {
    alt: (m[1] ?? '').replace(/\\\]/g, ']'),
    path,
    title: rawTitle.replace(/\\(["'\\])/g, '$1'),
  };
}

function isTopLevelImageLine(lineText) {
  if (/^(?: {4}|\t)/.test(lineText)) return null;
  return parseImageLine(lineText);
}

export function isTableStart(lines, idx) {
  if (idx + 1 >= lines.length) return false;
  return lines[idx].text.includes('|') && TABLE_SEP_RE.test(lines[idx + 1].text);
}

// ── CommonMark §4.7 Link Reference Definition Scanner ──

function parseLinkDestination(str, startPos) {
  let i = startPos;
  const len = str.length;
  if (i >= len) return null;
  if (str[i] === '<') {
    i += 1;
    let out = '';
    while (i < len) {
      const ch = str[i];
      if (ch === '\\' && i + 1 < len) {
        out += str[i + 1];
        i += 2;
        continue;
      }
      if (ch === '<' || ch === '\n' || ch === '\r') return null;
      if (ch === '>') return { href: out, nextPos: i + 1 };
      out += ch;
      i += 1;
    }
    return null;
  }
  let parens = 0;
  let out = '';
  while (i < len) {
    const code = str.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) break;
    const ch = str[i];
    if (ch === '\\' && i + 1 < len) {
      out += str[i + 1];
      i += 2;
      continue;
    }
    if (ch === '(') {
      parens += 1;
      if (parens > 32) return null;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parens === 0) return null;
      parens -= 1;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  if (!out || parens !== 0) return null;
  return { href: out, nextPos: i };
}

function parseLinkTitle(str, startPos) {
  const len = str.length;
  if (startPos >= len) return null;
  const open = str[startPos];
  const close = open === '"' ? '"' : open === "'" ? "'" : open === '(' ? ')' : null;
  if (!close) return null;
  let i = startPos + 1;
  let out = '';
  while (i < len) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < len) {
      out += str[i + 1];
      i += 2;
      continue;
    }
    if (open === '(' && ch === '(') return null;
    if (ch === close) return { title: out, nextPos: i + 1 };
    out += ch;
    i += 1;
  }
  return null;
}

function skipSpacesTabs(str, pos) {
  let i = pos;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i += 1;
  return i;
}

/**
 * Attempt to parse a CommonMark §4.7 link reference definition starting at `lines[startIdx]`.
 * Returns `{ label, href, title, endIdx }` or `null`.
 */
export function parseLinkRefDefAt(lines, startIdx) {
  if (startIdx >= lines.length) return null;
  const first = lines[startIdx].text;
  const lead = first.match(/^ {0,3}\[/);
  if (!lead) return null;

  let pos = lead[0].length;
  let label = '';
  let closed = false;
  while (pos < first.length) {
    const ch = first[pos];
    if (ch === '\\' && pos + 1 < first.length) {
      label += first[pos + 1];
      pos += 2;
      continue;
    }
    if (ch === '[') return null;
    if (ch === ']') {
      closed = true;
      pos += 1;
      break;
    }
    label += ch;
    pos += 1;
    if (label.length > 999) return null;
  }
  if (!closed || !label.trim() || first[pos] !== ':') return null;
  pos += 1;

  let lineIdx = startIdx;
  pos = skipSpacesTabs(lines[lineIdx].text, pos);
  if (pos === lines[lineIdx].text.length) {
    if (lineIdx + 1 >= lines.length || lines[lineIdx + 1].text.trim() === '') return null;
    lineIdx += 1;
    pos = skipSpacesTabs(lines[lineIdx].text, 0);
  }

  const destLine = lines[lineIdx].text;
  const dest = parseLinkDestination(destLine, pos);
  if (!dest) return null;
  pos = dest.nextPos;

  const afterDest = skipSpacesTabs(destLine, pos);
  if (afterDest === destLine.length) {
    let title = '';
    let endIdx = lineIdx;
    if (lineIdx + 1 < lines.length && lines[lineIdx + 1].text.trim() !== '') {
      const nextText = lines[lineIdx + 1].text;
      const tStart = skipSpacesTabs(nextText, 0);
      const t = parseLinkTitle(nextText, tStart);
      if (t && skipSpacesTabs(nextText, t.nextPos) === nextText.length) {
        title = t.title;
        endIdx = lineIdx + 1;
      }
    }
    return { label: label.trim(), href: dest.href, title, endIdx };
  }

  // Must have whitespace between destination and title
  if (afterDest === pos) return null;
  const t = parseLinkTitle(destLine, afterDest);
  if (!t || skipSpacesTabs(destLine, t.nextPos) !== destLine.length) return null;
  return { label: label.trim(), href: dest.href, title: t.title, endIdx: lineIdx };
}

/**
 * Parse all link reference definitions contained in a raw Markdown slice.
 */
export function parseLinkRefDefs(rawInput) {
  const lines = splitLinesWithOffsets(rawInput);
  const defs = [];
  let idx = 0;
  while (idx < lines.length) {
    if (lines[idx].text.trim() === '') {
      idx += 1;
      continue;
    }
    const def = parseLinkRefDefAt(lines, idx);
    if (!def) {
      idx += 1;
      continue;
    }
    defs.push({ label: def.label, href: def.href, title: def.title });
    idx = def.endIdx + 1;
  }
  return defs;
}

// ── Unified Top-Level Markdown Block Scanner ──

/**
 * Scan pure Markdown into `{ raw, frontmatter, blocks, outline }` without mutating content.
 * Single canonical scanner shared by backend (`parseDocument`) and frontend (`splitRawBlocks`).
 */
export function scanDocumentBlocks(
  rawInput,
  {
    allowFrontmatter = true,
    hashFn = sha256Hex,
  } = {},
) {
  const raw = typeof rawInput === 'string' ? rawInput : String(rawInput ?? '');
  const lines = splitLinesWithOffsets(raw);
  const blocks = [];
  const outline = [];
  const headingStack = [];
  let frontmatter = {};
  let idx = 0;

  if (allowFrontmatter) {
    const fm = parseFrontmatterLines(lines);
    if (fm) {
      frontmatter = fm.data;
      const slice = raw.slice(fm.from, fm.to);
      blocks.push({
        index: blocks.length,
        type: 'frontmatter',
        raw: slice,
        text: slice,
        from: fm.from,
        to: fm.to,
        lineFrom: 0,
        lineTo: fm.endIdx,
        headingPath: [],
        blockHash: hashFn(slice),
      });
      idx = fm.endIdx + 1;
    }
  }

  const currentHeadingPath = () => headingStack.map((h) => h.text);

  while (idx < lines.length) {
    const line = lines[idx];
    if (line.text.trim() === '') {
      idx += 1;
      continue;
    }

    // 1. Code fence (``` or ~~~)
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
      const slice = raw.slice(from, to);
      blocks.push({
        index: blocks.length,
        type: 'code',
        lang: fence.info,
        raw: slice,
        text: slice,
        from,
        to,
        lineFrom: startIdx,
        lineTo: endIdx,
        headingPath: currentHeadingPath(),
        blockHash: hashFn(slice),
      });
      continue;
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
        blockHash: hashFn(slice),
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
        blockHash: hashFn(slice),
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
        && !isFenceOpen(lines[idx].text)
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
        blockHash: hashFn(slice),
      });
      continue;
    }

    // 5. Blockquote (including GitHub/Obsidian callouts marked with `isCallout: true`)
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
      const slice = raw.slice(from, to);
      blocks.push({
        index: blocks.length,
        type: 'blockquote',
        isCallout: CALLOUT_FIRST_LINE_RE.test(lines[startIdx].text),
        raw: slice,
        text: slice,
        from,
        to,
        lineFrom: startIdx,
        lineTo: endIdx,
        headingPath: currentHeadingPath(),
        blockHash: hashFn(slice),
      });
      continue;
    }

    // 6. Standalone Image line (keeps CommonMark `paragraph` type + `isImage: true` for downstream compatibility, mirroring `blockquote` + `isCallout`)
    const img = isTopLevelImageLine(line.text);
    if (img) {
      const slice = raw.slice(line.from, line.to);
      blocks.push({
        index: blocks.length,
        type: 'paragraph',
        isImage: true,
        image: img,
        raw: slice,
        text: slice,
        from: line.from,
        to: line.to,
        lineFrom: idx,
        lineTo: idx,
        headingPath: currentHeadingPath(),
        blockHash: hashFn(slice),
      });
      idx += 1;
      continue;
    }

    // 7. Link Reference Definition(s) (CommonMark §4.7 — only at block start; cannot interrupt paragraphs)
    const firstRefDef = parseLinkRefDefAt(lines, idx);
    if (firstRefDef) {
      const startIdx = idx;
      const refs = [{ label: firstRefDef.label, href: firstRefDef.href, title: firstRefDef.title }];
      let endIdx = firstRefDef.endIdx;
      idx = endIdx + 1;
      while (idx < lines.length && lines[idx].text.trim() !== '') {
        const nextDef = parseLinkRefDefAt(lines, idx);
        if (!nextDef) break;
        refs.push({ label: nextDef.label, href: nextDef.href, title: nextDef.title });
        endIdx = nextDef.endIdx;
        idx = endIdx + 1;
      }
      const from = lines[startIdx].from;
      const to = lines[endIdx].to;
      const slice = raw.slice(from, to);
      blocks.push({
        index: blocks.length,
        type: 'link_ref_def',
        refs,
        raw: slice,
        text: slice,
        from,
        to,
        lineFrom: startIdx,
        lineTo: endIdx,
        headingPath: currentHeadingPath(),
        blockHash: hashFn(slice),
      });
      continue;
    }

    // 8. List or Paragraph (contiguous non-blank lines until next block starter)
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
      if ((!isList || !/^[ \t]+/.test(cur)) && isTopLevelImageLine(cur)) break;
      idx += 1;
    }
    const endIdx = idx - 1;
    const from = lines[startIdx].from;
    const to = lines[endIdx].to;
    const slice = raw.slice(from, to);
    blocks.push({
      index: blocks.length,
      type: isList ? 'list' : 'paragraph',
      raw: slice,
      text: slice,
      from,
      to,
      lineFrom: startIdx,
      lineTo: endIdx,
      headingPath: currentHeadingPath(),
      blockHash: hashFn(slice),
    });
  }

  return { raw, frontmatter, blocks, outline };
}

/**
 * Convenience wrapper returning only the scanned top-level block array.
 */
export function scanMarkdownBlocks(rawInput, options = {}) {
  return scanDocumentBlocks(rawInput, options).blocks;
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
