/**
 * Block-Level Dirty Serialization & Lossless Markdown <-> ProseMirror JSON Bridge.
 *
 * - Splits raw Markdown into top-level blocks with exact raw slices & inter-block separators.
 * - Parses each block into ProseMirror JSON nodes tagged with `blockUid`.
 * - Stores canonical semantic fingerprints per `blockUid`.
 * - On save (`serializePmDocDirty`), emits the verbatim original raw slice for any untouched block
 *   (100% byte-for-byte preservation), and serializes only dirty/inserted blocks to clean GFM.
 */
import MarkdownIt from 'markdown-it';
import {
  CALLOUT_FIRST_LINE_RE,
  isFenceClose,
  isFenceOpen,
  parseImageLine,
  scanMarkdownBlocks,
  TABLE_SEP_RE,
  wordCountOf,
} from '../scripts/lib/block-scanner.mjs';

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
      out.push(
        String(row[c] ?? '')
          .replace(/(\\*)(\|)/g, (_, bs, p) => (bs.length % 2 === 1 ? `${bs}${p}` : `${bs}\\${p}`))
          .replace(/\r?\n/g, ' ')
          .trim(),
      );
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

export {
  parseImageLine,
  wordCountOf,
};

const TASK_MARKER_RE = /^\[([ xX])\](?:\s+([\s\S]*)|)$/;

const mdParser = new MarkdownIt('commonmark', {
  html: false,
  linkify: false,
  typographer: false,
}).enable(['table', 'strikethrough']);
// Preserve link destinations verbatim (no %20 / CJK percent-mangling on relative paths);
// formatMarkdownDestination wraps spaces/parens in <...> on writeback and validateLink still blocks unsafe schemes.
mdParser.normalizeLink = (url) => String(url ?? '');
mdParser.normalizeLinkText = (url) => String(url ?? '');

export function parseMarkdownTokens(raw, env = {}) {
  return mdParser.parse(typeof raw === 'string' ? raw : String(raw ?? ''), env);
}

let uidCounter = 0;
function nextUid() {
  uidCounter += 1;
  return `blk_${uidCounter}`;
}

/**
 * Split raw Markdown into `{ leadingWs, blocks, trailingWs }` such that:
 * `leadingWs + blocks.map(b => b.raw + b.sepAfter).join('') === rawInput` (except final trailingWs is on last block's `sepAfter`).
 */
export function splitRawBlocks(rawInput) {
  const raw = typeof rawInput === 'string' ? rawInput : String(rawInput ?? '');
  if (!raw) {
    return { leadingWs: '', blocks: [], trailingWs: '' };
  }
  const rawSpans = scanMarkdownBlocks(raw, {
    allowFrontmatter: true,
  });

  if (rawSpans.length === 0) {
    return { leadingWs: raw, blocks: [], trailingWs: '' };
  }

  const leadingWs = raw.slice(0, rawSpans[0].from);
  const blocks = rawSpans.map((sp, i) => {
    const nextFrom = i + 1 < rawSpans.length ? rawSpans[i + 1].from : raw.length;
    return {
      ...sp,
      uid: nextUid(),
      origIndex: i,
      sepAfter: raw.slice(sp.to, nextFrom),
    };
  });
  const trailingWs = blocks[blocks.length - 1].sepAfter;

  return { leadingWs, blocks, trailingWs };
}

// ── Markdown-it Tokens -> ProseMirror JSON ──

function marksEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].type !== b[i].type) return false;
    if (JSON.stringify(a[i].attrs ?? {}) !== JSON.stringify(b[i].attrs ?? {})) return false;
  }
  return true;
}

function pushTextNode(out, text, marks) {
  if (!text) return;
  const cleanMarks = marks.length ? marks.map((m) => ({ ...m })) : undefined;
  const prev = out[out.length - 1];
  if (prev && prev.type === 'text' && marksEqual(prev.marks ?? [], cleanMarks ?? [])) {
    prev.text += text;
    return;
  }
  out.push(cleanMarks ? { type: 'text', text, marks: cleanMarks } : { type: 'text', text });
}

function isCjkChar(ch) {
  return Boolean(ch && /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/.test(ch));
}

function parseInlineTokens(children) {
  if (!Array.isArray(children) || children.length === 0) return [];
  const out = [];
  const markStack = [];

  for (let i = 0; i < children.length; i += 1) {
    const tok = children[i];
    if (tok.type === 'text') {
      pushTextNode(out, tok.content, markStack);
    } else if (tok.type === 'code_inline') {
      pushTextNode(out, tok.content, [...markStack, { type: 'code' }]);
    } else if (tok.type === 'softbreak') {
      const prevTxt = out[out.length - 1]?.type === 'text' ? out[out.length - 1].text : '';
      const nextTok = children[i + 1];
      const nextTxt = nextTok?.type === 'text' ? nextTok.content : '';
      const prevChar = prevTxt.slice(-1);
      const nextChar = nextTxt.slice(0, 1);
      if (!isCjkChar(prevChar) && !isCjkChar(nextChar)) {
        pushTextNode(out, ' ', markStack);
      }
    } else if (tok.type === 'hardbreak') {
      out.push({ type: 'hardBreak' });
    } else if (tok.type === 'strong_open') {
      markStack.push({ type: 'bold' });
    } else if (tok.type === 'strong_close') {
      const idx = markStack.map((m) => m.type).lastIndexOf('bold');
      if (idx !== -1) markStack.splice(idx, 1);
    } else if (tok.type === 'em_open') {
      markStack.push({ type: 'italic' });
    } else if (tok.type === 'em_close') {
      const idx = markStack.map((m) => m.type).lastIndexOf('italic');
      if (idx !== -1) markStack.splice(idx, 1);
    } else if (tok.type === 's_open') {
      markStack.push({ type: 'strike' });
    } else if (tok.type === 's_close') {
      const idx = markStack.map((m) => m.type).lastIndexOf('strike');
      if (idx !== -1) markStack.splice(idx, 1);
    } else if (tok.type === 'link_open') {
      const href = tok.attrGet('href') ?? '';
      const title = tok.attrGet('title') ?? null;
      markStack.push({
        type: 'link',
        attrs: { href, target: '_blank', rel: 'noopener noreferrer nofollow', ...(title ? { title } : {}) },
      });
    } else if (tok.type === 'link_close') {
      const idx = markStack.map((m) => m.type).lastIndexOf('link');
      if (idx !== -1) markStack.splice(idx, 1);
    } else if (tok.type === 'image') {
      out.push({
        type: 'inlineImage',
        attrs: { src: tok.attrGet('src') ?? '', alt: tok.content ?? '', title: tok.attrGet('title') ?? '' },
        ...(markStack.length ? { marks: [...markStack] } : {}),
      });
    } else if (tok.content) {
      pushTextNode(out, tok.content, markStack);
    }
  }
  return out;
}

function stripTaskPrefixFromContent(content) {
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0];
  if (first.type !== 'text' || first.marks?.length) return null;
  const m = first.text.match(TASK_MARKER_RE);
  if (!m) return null;
  const checked = m[1].toLowerCase() === 'x';
  const rest = m[2] ?? '';
  const nextContent = [];
  if (rest) nextContent.push({ type: 'text', text: rest });
  for (let i = 1; i < content.length; i += 1) nextContent.push(content[i]);
  return { checked, content: nextContent };
}

function normalizeTaskAndBulletLists(bulletListNode) {
  const items = bulletListNode.content ?? [];
  if (items.length === 0) return [bulletListNode];

  const classified = items.map((li) => {
    const firstChild = li.content?.[0];
    if (firstChild?.type === 'paragraph') {
      const allowTask = firstChild._rawStartsWithTaskMarker !== false;
      if ('_rawStartsWithTaskMarker' in firstChild) {
        delete firstChild._rawStartsWithTaskMarker;
      }
      const stripped = allowTask ? stripTaskPrefixFromContent(firstChild.content) : null;
      if (stripped) {
        const nextFirst = {
          ...firstChild,
          ...(stripped.content.length ? { content: stripped.content } : {}),
        };
        if (!stripped.content.length) delete nextFirst.content;
        return {
          isTask: true,
          node: {
            type: 'taskItem',
            attrs: { checked: stripped.checked },
            content: [nextFirst, ...(li.content.slice(1))],
          },
        };
      }
    }
    return { isTask: false, node: li };
  });

  if (classified.every((c) => !c.isTask)) return [bulletListNode];
  if (classified.every((c) => c.isTask)) {
    return [{ type: 'taskList', content: classified.map((c) => c.node) }];
  }

  // Split mixed runs into adjacent bulletList / taskList nodes
  const out = [];
  let curGroup = null;
  for (const item of classified) {
    const listType = item.isTask ? 'taskList' : 'bulletList';
    if (!curGroup || curGroup.type !== listType) {
      curGroup = { type: listType, content: [] };
      out.push(curGroup);
    }
    curGroup.content.push(item.node);
  }
  return out;
}

function tokensToPmBlocks(tokens) {
  const stack = [{ type: 'doc', content: [] }];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    const top = stack[stack.length - 1];

    if (tok.type === 'heading_open') {
      const level = Number(tok.tag.slice(1)) || 1;
      stack.push({ type: 'heading', attrs: { level }, content: [] });
    } else if (tok.type === 'heading_close') {
      const node = stack.pop();
      if (!node.content.length) delete node.content;
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'paragraph_open') {
      stack.push({ type: 'paragraph', content: [] });
    } else if (tok.type === 'paragraph_close') {
      const node = stack.pop();
      if (!node.content.length) delete node.content;
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'blockquote_open') {
      stack.push({ type: 'blockquote', content: [] });
    } else if (tok.type === 'blockquote_close') {
      const node = stack.pop();
      if (!node.content.length) node.content = [{ type: 'paragraph' }];
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'bullet_list_open') {
      stack.push({ type: 'bulletList', content: [] });
    } else if (tok.type === 'bullet_list_close') {
      const node = stack.pop();
      const normalized = normalizeTaskAndBulletLists(node);
      for (const n of normalized) stack[stack.length - 1].content.push(n);
    } else if (tok.type === 'ordered_list_open') {
      const startAttr = tok.attrGet('start');
      const start = startAttr ? Number(startAttr) || 1 : 1;
      stack.push({ type: 'orderedList', attrs: { start }, content: [] });
    } else if (tok.type === 'ordered_list_close') {
      const node = stack.pop();
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'list_item_open') {
      stack.push({ type: 'listItem', content: [] });
    } else if (tok.type === 'list_item_close') {
      const node = stack.pop();
      if (!node.content.length) node.content = [{ type: 'paragraph' }];
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'table_open') {
      stack.push({ type: 'table', content: [] });
    } else if (tok.type === 'table_close') {
      const node = stack.pop();
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'thead_open' || tok.type === 'thead_close' || tok.type === 'tbody_open' || tok.type === 'tbody_close') {
      // transparent containers
    } else if (tok.type === 'tr_open') {
      stack.push({ type: 'tableRow', content: [] });
    } else if (tok.type === 'tr_close') {
      const node = stack.pop();
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'th_open' || tok.type === 'td_open') {
      const style = tok.attrGet('style') || '';
      const alignMatch = style.match(/text-align:\s*(left|center|right)/i);
      const textAlign = alignMatch ? alignMatch[1].toLowerCase() : null;
      stack.push({
        type: tok.type === 'th_open' ? 'tableHeader' : 'tableCell',
        attrs: { colspan: 1, rowspan: 1, colwidth: null, ...(textAlign ? { textAlign } : {}) },
        content: [{ type: 'paragraph', content: [] }],
      });
    } else if (tok.type === 'th_close' || tok.type === 'td_close') {
      const node = stack.pop();
      const p = node.content[0];
      if (!p.content.length) delete p.content;
      stack[stack.length - 1].content.push(node);
    } else if (tok.type === 'inline') {
      const inlineNodes = parseInlineTokens(tok.children);
      if (top.type === 'tableHeader' || top.type === 'tableCell') {
        top.content[0].content = inlineNodes;
      } else {
        if (
          top.type === 'paragraph'
          && stack.length >= 3
          && stack[stack.length - 3].type === 'bulletList'
          && stack[stack.length - 2].type === 'listItem'
          && stack[stack.length - 2].content.length === 0
        ) {
          top._rawStartsWithTaskMarker = TASK_MARKER_RE.test(tok.content ?? '');
        }
        top.content.push(...inlineNodes);
      }
    } else if (tok.type === 'fence' || tok.type === 'code_block') {
      const lang = (tok.info || '').trim().split(/\s+/)[0] || null;
      const codeText = tok.content.replace(/\n$/, '');
      top.content.push({
        type: 'codeBlock',
        attrs: { language: lang },
        ...(codeText ? { content: [{ type: 'text', text: codeText }] } : {}),
      });
    } else if (tok.type === 'hr') {
      top.content.push({ type: 'horizontalRule' });
    }
    i += 1;
  }

  return stack[0].content;
}

function parseCodeBlockRaw(raw) {
  const lines = raw.split(/\r?\n/);
  const open = isFenceOpen(lines[0] ?? '');
  if (!open) {
    return [{ type: 'codeBlock', attrs: { language: null }, ...(raw ? { content: [{ type: 'text', text: raw }] } : {}) }];
  }
  const last = lines.length > 1 ? lines[lines.length - 1] : '';
  const hasClose = lines.length > 1 && isFenceClose(last, open.char, open.len);
  const innerLines = lines.slice(1, hasClose ? lines.length - 1 : lines.length);
  const codeText = innerLines.join('\n');
  const lang = open.info.split(/\s+/)[0] || null;
  return [{
    type: 'codeBlock',
    attrs: { language: lang },
    ...(codeText ? { content: [{ type: 'text', text: codeText }] } : {}),
  }];
}

function parseCalloutRaw(raw, docReferences = null) {
  const makeEnv = () => (docReferences ? { references: { ...docReferences } } : {});
  const lines = raw.split(/\r?\n/);
  const firstMatch = (lines[0] ?? '').match(CALLOUT_FIRST_LINE_RE);
  if (!firstMatch) return tokensToPmBlocks(mdParser.parse(raw, makeEnv()));
  const calloutType = firstMatch[1].toLowerCase();
  const foldChar = firstMatch[2] ?? '';
  const title = (firstMatch[3] ?? '').trim();
  const bodyLines = lines.slice(1).map((l) => l.replace(/^\s{0,3}>\s?/, ''));
  const bodyMd = bodyLines.join('\n').trim();
  const bodyNodes = bodyMd ? tokensToPmBlocks(mdParser.parse(bodyMd, makeEnv())) : [{ type: 'paragraph' }];
  return [{
    type: 'callout',
    attrs: {
      calloutType,
      title,
      collapsible: foldChar === '-' || foldChar === '+',
      collapsed: foldChar === '-',
    },
    content: bodyNodes.length ? bodyNodes : [{ type: 'paragraph' }],
  }];
}

function collectDocumentReferences(blocks) {
  const refEnv = {};
  for (const blk of blocks) {
    if (blk.type !== 'link_ref_def') continue;
    mdParser.parse(blk.raw, refEnv);
    if (Array.isArray(blk.refs)) {
      if (!refEnv.references) refEnv.references = {};
      for (const ref of blk.refs) {
        const key = mdParser.utils.normalizeReference(ref.label ?? '');
        if (key && !Object.prototype.hasOwnProperty.call(refEnv.references, key)) {
          refEnv.references[key] = { href: ref.href ?? '', title: ref.title ?? '' };
        }
      }
    }
  }
  return refEnv.references ?? null;
}

function parseSingleBlockToPmNodes(block, docReferences = null) {
  if (block.type === 'frontmatter') {
    return [{ type: 'frontmatter', attrs: { raw: block.raw } }];
  }
  if (block.type === 'hr') {
    return [{ type: 'horizontalRule' }];
  }
  if (block.isImage) {
    const img = block.image ?? parseImageLine(block.raw);
    if (img) {
      return [{
        type: 'docImage',
        attrs: { src: img.path, alt: img.alt || '', title: img.title || '' },
      }];
    }
  }
  if (block.type === 'code') {
    return parseCodeBlockRaw(block.raw);
  }
  if (block.type === 'blockquote' && block.isCallout) {
    return parseCalloutRaw(block.raw, docReferences);
  }
  if (block.type === 'link_ref_def') {
    return [{ type: 'linkRefDef', attrs: { raw: block.raw } }];
  }
  const env = docReferences ? { references: { ...docReferences } } : {};
  const beforeRefCount = docReferences ? Object.keys(docReferences).length : 0;
  const parsed = tokensToPmBlocks(mdParser.parse(block.raw, env));
  if (parsed.length === 0) {
    if (env.references && Object.keys(env.references).length > beforeRefCount) {
      return [{ type: 'linkRefDef', attrs: { raw: block.raw } }];
    }
    return [{ type: 'paragraph' }];
  }
  return parsed;
}

const pmNodeFingerprintCache = new WeakMap();

export function isPmNode(node) {
  return Boolean(
    node
    && typeof node === 'object'
    && node.type
    && typeof node.type === 'object'
    && typeof node.type.name === 'string'
    && typeof node.childCount === 'number'
    && typeof node.toJSON === 'function',
  );
}

const IGNORED_LINK_MARK_ATTRS = new Set(['target', 'rel', 'class']);

function cleanNodeAttrs(attrs) {
  if (!attrs || typeof attrs !== 'object') return null;
  let clean = null;
  const keys = Object.keys(attrs).sort();
  for (const k of keys) {
    if (k === 'blockUid' || k === 'width' || k === 'collapsed') continue;
    const v = attrs[k];
    if (v !== undefined && v !== null) {
      if (!clean) clean = {};
      clean[k] = v;
    }
  }
  return clean;
}

function cleanMarkAttrs(markType, attrs) {
  if (!attrs || typeof attrs !== 'object') return null;
  let clean = null;
  const keys = Object.keys(attrs).sort();
  for (const k of keys) {
    if (markType === 'link' && IGNORED_LINK_MARK_ATTRS.has(k)) continue;
    const v = attrs[k];
    if (markType === 'link' && k === 'title' && (v === '' || v === null || v === undefined)) continue;
    if (v !== undefined && v !== null) {
      if (!clean) clean = {};
      clean[k] = v;
    }
  }
  return clean;
}

function cleanMarksList(marks, isPm) {
  if (!Array.isArray(marks) || marks.length === 0) return null;
  const out = marks.map((m) => {
    const type = isPm ? m.type.name : m.type;
    const attrs = cleanMarkAttrs(type, m.attrs);
    return attrs ? { type, attrs } : { type };
  });
  if (out.length > 1) {
    out.sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  }
  return out;
}

function cleanJsonNode(node) {
  const copy = { type: node.type };
  if (node.text !== undefined) copy.text = node.text;
  const attrs = cleanNodeAttrs(node.attrs);
  if (attrs) copy.attrs = attrs;
  const cleanMarks = cleanMarksList(node.marks, false);
  if (cleanMarks) {
    copy.marks = cleanMarks;
  }
  if (Array.isArray(node.content) && node.content.length > 0) {
    copy.content = node.content.map((c) => (c && typeof c === 'object' ? cleanJsonNode(c) : c));
  }
  return copy;
}

function pmNodeFingerprint(node) {
  const cached = pmNodeFingerprintCache.get(node);
  if (cached !== undefined) return cached;

  let out = `{"type":${JSON.stringify(node.type.name)}`;
  if (node.isText) {
    out += `,"text":${JSON.stringify(node.text ?? '')}`;
  }
  const attrs = cleanNodeAttrs(node.attrs);
  if (attrs) {
    out += `,"attrs":${JSON.stringify(attrs)}`;
  }
  const cleanMarks = cleanMarksList(node.marks, true);
  if (cleanMarks) {
    out += `,"marks":${JSON.stringify(cleanMarks)}`;
  }
  if (node.childCount > 0) {
    const childParts = new Array(node.childCount);
    for (let i = 0; i < node.childCount; i += 1) {
      childParts[i] = pmNodeFingerprint(node.child(i));
    }
    out += `,"content":[${childParts.join(',')}]`;
  }
  out += '}';
  pmNodeFingerprintCache.set(node, out);
  return out;
}

/**
 * Canonical semantic fingerprint for a ProseMirror `Node` (O(1) WeakMap-memoized)
 * or plain ProseMirror JSON node (single-pass serialization, zero `JSON.parse`).
 */
export function nodeFingerprint(node) {
  if (!node || typeof node !== 'object') return JSON.stringify(node);
  if (isPmNode(node)) return pmNodeFingerprint(node);
  return JSON.stringify(cleanJsonNode(node));
}

/**
 * Parse Markdown text into `{ doc, snapshotStore }` where `doc` is ProseMirror JSON
 * and `snapshotStore` preserves exact raw slices & separators for dirty-block serialization.
 */
export function parseMarkdownToPmDoc(rawInput) {
  const { leadingWs, blocks, trailingWs } = splitRawBlocks(rawInput);
  const docReferences = collectDocumentReferences(blocks);
  const content = [];
  const snapshots = new Map();

  for (const blk of blocks) {
    const pmNodes = parseSingleBlockToPmNodes(blk, docReferences);
    const memberUids = pmNodes.length === 1
      ? [blk.uid]
      : pmNodes.map((_, k) => `${blk.uid}#${k}`);
    const taggedNodes = pmNodes.map((n, k) => ({
      ...n,
      attrs: { ...(n.attrs ?? {}), blockUid: memberUids[k] },
    }));
    const memberFingerprints = taggedNodes.map((n) => nodeFingerprint(n));

    for (let k = 0; k < taggedNodes.length; k += 1) {
      snapshots.set(memberUids[k], {
        uid: memberUids[k],
        groupUid: blk.uid,
        memberIndex: k,
        memberUids,
        memberFingerprints,
        raw: blk.raw,
        sepAfter: blk.sepAfter,
        origIndex: blk.origIndex,
        fingerprint: memberFingerprints[k],
      });
      content.push(taggedNodes[k]);
    }
  }

  if (content.length === 0) {
    content.push({ type: 'paragraph' });
  }

  return {
    doc: { type: 'doc', content },
    snapshotStore: {
      leadingWs,
      trailingWs,
      lastOrigIndex: blocks.length > 0 ? blocks.length - 1 : -1,
      snapshots,
    },
  };
}

/**
 * Parse a single-line inline Markdown snippet (preserving leading/trailing spaces)
 * into an array of ProseMirror JSON inline nodes (`text` with marks, `hardBreak`).
 */
export function parseInlineMarkdownToPmNodes(rawInline) {
  const str = typeof rawInline === 'string' ? rawInline : String(rawInline ?? '');
  if (!str) return [];
  const tokens = mdParser.parseInline(str, {});
  const children = tokens?.[0]?.children;
  if (!Array.isArray(children) || children.length === 0) return [];
  return parseInlineTokens(children);
}

/**
 * Parse an arbitrary Markdown fragment (e.g. from clipboard) into an array of ProseMirror JSON block nodes.
 */
export function parseMarkdownFragmentToPmNodes(rawInput) {
  const { doc } = parseMarkdownToPmDoc(rawInput);
  return doc.content.map((n) => {
    if (!n.attrs?.blockUid) return n;
    const { blockUid: _drop, ...rest } = n.attrs;
    return { ...n, attrs: rest };
  });
}

// ── ProseMirror JSON -> Clean GFM Markdown Serializer ──

const ASCII_WORD_RE = /[A-Za-z0-9]/;
const HTML_ENTITY_HEAD_RE = /^&(?:#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/;

function escapeMarkdownInlineText(text) {
  const str = String(text ?? '');
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\' || ch === '*' || ch === '`' || ch === '[' || ch === ']') {
      out += `\\${ch}`;
    } else if (ch === '_') {
      const prev = i > 0 ? str[i - 1] : '';
      const next = i + 1 < str.length ? str[i + 1] : '';
      out += ASCII_WORD_RE.test(prev) && ASCII_WORD_RE.test(next) ? '_' : '\\_';
    } else if (ch === '~') {
      const prev = i > 0 ? str[i - 1] : '';
      const next = i + 1 < str.length ? str[i + 1] : '';
      out += prev === '~' || next === '~' ? '\\~' : '~';
    } else if (ch === '<') {
      const next = i + 1 < str.length ? str[i + 1] : '';
      out += /[A-Za-z]/.test(next) ? '\\<' : '<';
    } else if (ch === '&') {
      out += HTML_ENTITY_HEAD_RE.test(str.slice(i)) ? '\\&' : '&';
    } else {
      out += ch;
    }
  }
  return out;
}

function escapeBlockStartLine(line) {
  if (!line) return line;
  if (/^[ \t]{0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
    return line.replace(/^([ \t]{0,3})(#)/, '$1\\$2');
  }
  if (/^[ \t]{0,3}>/.test(line)) {
    return line.replace(/^([ \t]{0,3})(>)/, '$1\\$2');
  }
  if (/^[ \t]{0,3}(?:[-+](?:[ \t]|$)|(?:-[ \t]*){3,}$)/.test(line)) {
    return line.replace(/^([ \t]{0,3})([-+])/, '$1\\$2');
  }
  if (/^[ \t]{0,3}=+[ \t]*$/.test(line)) {
    return line.replace(/^([ \t]{0,3})(=)/, '$1\\$2');
  }
  if (/^[ \t]{0,3}\d{1,9}[.)](?:[ \t]|$)/.test(line)) {
    return line.replace(/^([ \t]{0,3}\d{1,9})([.)])/, '$1\\$2');
  }
  return line;
}

function serializeParagraphInline(nodes) {
  const raw = serializeInline(nodes);
  if (!raw) return '';
  return raw.split('\n').map(escapeBlockStartLine).join('\n');
}

function wrapInlineCode(text) {
  const str = String(text ?? '');
  let maxRun = 0;
  let cur = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '`') {
      cur += 1;
      if (cur > maxRun) maxRun = cur;
    } else {
      cur = 0;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const pad = str.startsWith('`') || str.endsWith('`') || (str.startsWith(' ') && str.endsWith(' ') && /[^ ]/.test(str))
    ? ' '
    : '';
  return `${fence}${pad}${str}${pad}${fence}`;
}

function wrapMarkKey(mark) {
  if (!mark) return '';
  if (mark.type === 'link') {
    return `link:${mark.attrs?.href ?? ''}:${mark.attrs?.title ?? ''}`;
  }
  return mark.type;
}

function openWrapMark(mark) {
  if (mark.type === 'bold') return '**';
  if (mark.type === 'italic') return '*';
  if (mark.type === 'strike') return '~~';
  if (mark.type === 'link') return '[';
  return '';
}

export function formatMarkdownDestination(rawUrl) {
  const url = String(rawUrl ?? '');
  if (!url) return '';
  if (/[\s()<>]/.test(url)) {
    const escaped = url
      .replace(/\\/g, '\\\\')
      .replace(/</g, '%3C')
      .replace(/>/g, '%3E')
      .replace(/\r?\n/g, '%0A');
    return `<${escaped}>`;
  }
  return url;
}

export function formatMarkdownTitle(rawTitle) {
  if (!rawTitle) return '';
  const escaped = String(rawTitle)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ');
  return ` "${escaped}"`;
}

function closeWrapMark(mark) {
  if (mark.type === 'bold') return '**';
  if (mark.type === 'italic') return '*';
  if (mark.type === 'strike') return '~~';
  if (mark.type === 'link') {
    const href = formatMarkdownDestination(mark.attrs?.href ?? '');
    const title = formatMarkdownTitle(mark.attrs?.title);
    return `](${href}${title})`;
  }
  return '';
}

const WRAP_MARK_ORDER = { link: 0, bold: 1, italic: 2, strike: 3 };

function isInlineContent(node) {
  return node.type === 'text' || node.type === 'inlineImage';
}

function serializeInline(nodes = []) {
  if (!Array.isArray(nodes) || nodes.length === 0) return '';
  let out = '';
  const openStack = [];

  const closeTo = (targetLen) => {
    while (openStack.length > targetLen) {
      out += closeWrapMark(openStack.pop());
    }
  };

  const getWrapMarks = (node) => {
    if (!node || !isInlineContent(node)) return [];
    return (node.marks ?? []).filter((m) => m.type in WRAP_MARK_ORDER);
  };

  const persistenceOf = (markKey, startIdx) => {
    let run = 0;
    for (let j = startIdx; j < nodes.length; j += 1) {
      const n = nodes[j];
      if (!isInlineContent(n)) break;
      if ((n.marks ?? []).some((m) => wrapMarkKey(m) === markKey)) run += 1;
      else break;
    }
    return run;
  };

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node.type === 'hardBreak') {
      closeTo(0);
      out += '  \n';
      continue;
    }
    if (!isInlineContent(node)) continue;

    const wrapMarks = getWrapMarks(node);
    const nextKeys = new Set(wrapMarks.map(wrapMarkKey));

    // Close down to the deepest open mark still active on this node
    let keepLen = openStack.length;
    for (let k = 0; k < openStack.length; k += 1) {
      if (!nextKeys.has(wrapMarkKey(openStack[k]))) {
        keepLen = k;
        break;
      }
    }
    closeTo(keepLen);

    // Open remaining marks not yet on stack (links outermost, longer-lived marks before shorter-lived)
    const activeKeys = new Set(openStack.map(wrapMarkKey));
    const toOpen = wrapMarks
      .filter((m) => !activeKeys.has(wrapMarkKey(m)))
      .sort((a, b) => {
        if (a.type === 'link' && b.type !== 'link') return -1;
        if (b.type === 'link' && a.type !== 'link') return 1;
        const pDiff = persistenceOf(wrapMarkKey(b), i) - persistenceOf(wrapMarkKey(a), i);
        if (pDiff !== 0) return pDiff;
        return (WRAP_MARK_ORDER[a.type] ?? 9) - (WRAP_MARK_ORDER[b.type] ?? 9);
      });
    for (const m of toOpen) {
      out += openWrapMark(m);
      openStack.push(m);
    }

    if (node.type === 'inlineImage') {
      out += serializeNodeToMarkdown(node);
      continue;
    }
    let chunk = node.text ?? '';
    const hasCode = (node.marks ?? []).some((m) => m.type === 'code');
    if (hasCode) {
      chunk = wrapInlineCode(chunk);
    } else {
      chunk = escapeMarkdownInlineText(chunk);
      if (out.endsWith('~') && chunk.startsWith('~')) {
        chunk = `\\${chunk}`;
      }
      if (chunk.endsWith('~') && openStack.some((m) => m.type === 'strike')) {
        chunk = `${chunk.slice(0, -1)}\\~`;
      }
    }
    out += chunk;
  }

  closeTo(0);
  return out;
}

function serializeListItem(itemNode, prefix, indent) {
  const children = itemNode.content ?? [];
  if (children.length === 0) return `${indent}${prefix}`;
  const lines = [];
  const childIndent = `${indent}${' '.repeat(prefix.length)}`;
  children.forEach((child, idx) => {
    if (child.type === 'paragraph') {
      const txt = serializeParagraphInline(child.content);
      if (idx === 0) lines.push(`${indent}${prefix}${txt}`);
      else lines.push(`${childIndent}${txt}`);
    } else if (child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList') {
      const sub = serializeList(child, childIndent);
      if (sub) lines.push(sub);
    } else {
      const serialized = serializeNodeToMarkdown(child);
      serialized.split('\n').forEach((l, lIdx) => {
        if (idx === 0 && lIdx === 0) lines.push(`${indent}${prefix}${l}`);
        else lines.push(`${childIndent}${l}`);
      });
    }
  });
  return lines.join('\n');
}

function serializeList(listNode, indent = '') {
  const items = listNode.content ?? [];
  const start = listNode.attrs?.start ?? 1;
  return items
    .map((item, idx) => {
      let prefix = '- ';
      if (listNode.type === 'orderedList') {
        prefix = `${start + idx}. `;
      } else if (listNode.type === 'taskList' || item.type === 'taskItem') {
        prefix = item.attrs?.checked ? '- [x] ' : '- [ ] ';
      }
      return serializeListItem(item, prefix, indent);
    })
    .join('\n');
}

function serializeTableNode(tableNode) {
  const rows = tableNode.content ?? [];
  if (rows.length === 0) return '';
  const allRows = [];
  const align = [];

  rows.forEach((rowNode, rIdx) => {
    const cells = rowNode.content ?? [];
    const rowValues = cells.map((cell, cIdx) => {
      if (rIdx === 0) {
        align[cIdx] = cell.attrs?.textAlign ?? null;
      }
      const cellBlocks = cell.content ?? [];
      return cellBlocks.map((b) => serializeInline(b.content)).join(' ').trim();
    });
    allRows.push(rowValues);
  });

  if (allRows.length === 1) {
    allRows.push(allRows[0].map(() => ''));
  }
  return formatMarkdownTable(allRows, align);
}

function serializeCodeBlockNode(node) {
  const lang = node.attrs?.language ? String(node.attrs.language).trim() : '';
  const text = (node.content ?? []).map((n) => n.text ?? '').join('');
  let fence = '```';
  while (text.includes(fence)) fence += '`';
  return `${fence}${lang}\n${text}\n${fence}`;
}

export function serializeNodeToMarkdown(node) {
  if (!node || typeof node !== 'object') return '';
  switch (node.type) {
    case 'frontmatter':
    case 'linkRefDef':
      return String(node.attrs?.raw ?? '').trimEnd();
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      const text = serializeInline(node.content).replace(/(^|[ \t]+)(#+[ \t]*)$/, '$1\\$2');
      return text ? `${'#'.repeat(level)} ${text}` : `${'#'.repeat(level)} `;
    }
    case 'paragraph':
      return serializeParagraphInline(node.content);
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return serializeList(node);
    case 'blockquote': {
      const inner = (node.content ?? []).map((c) => serializeNodeToMarkdown(c)).join('\n\n');
      return inner
        .split('\n')
        .map((l) => (l === '' ? '>' : `> ${l}`))
        .join('\n');
    }
    case 'callout': {
      const cType = node.attrs?.calloutType || 'note';
      const fold = node.attrs?.collapsible ? (node.attrs?.collapsed ? '-' : '+') : '';
      const title = node.attrs?.title ? ` ${node.attrs.title}` : '';
      const header = `> [!${cType}]${fold}${title}`;
      const body = (node.content ?? []).map((c) => serializeNodeToMarkdown(c)).join('\n\n');
      const bodyLines = body
        ? body.split('\n').map((l) => (l === '' ? '>' : `> ${l}`))
        : [];
      return [header, ...bodyLines].join('\n');
    }
    case 'codeBlock':
      return serializeCodeBlockNode(node);
    case 'table':
      return serializeTableNode(node);
    case 'inlineImage':
    case 'docImage': {
      const alt = String(node.attrs?.alt ?? '').replace(/\]/g, '\\]');
      const src = formatMarkdownDestination(node.attrs?.src ?? '');
      const title = formatMarkdownTitle(node.attrs?.title);
      return `![${alt}](${src}${title})`;
    }
    case 'horizontalRule':
      return '---';
    default:
      if (Array.isArray(node.content)) {
        return node.content.map((c) => serializeNodeToMarkdown(c)).join('\n\n');
      }
      return '';
  }
}

/**
 * Serialize a ProseMirror `Node` or doc JSON back to Markdown while preserving untouched blocks byte-for-byte.
 * When passed an immutable ProseMirror `Node`, untouched blocks resolve in O(1) via WeakMap without calling `toJSON()`.
 */
export function serializePmDocDirty(pmDocOrJson, snapshotStore = null) {
  const fromPm = isPmNode(pmDocOrJson);
  const nodeCount = fromPm ? pmDocOrJson.childCount : (pmDocOrJson?.content?.length ?? 0);
  if (nodeCount === 0) return '';
  const nodeAt = fromPm ? (i) => pmDocOrJson.child(i) : (i) => pmDocOrJson.content[i];

  const storeMap = snapshotStore?.snapshots instanceof Map ? snapshotStore.snapshots : null;
  const claimedGroups = new Set();

  // Handle single empty paragraph for an originally empty doc
  if (nodeCount === 1) {
    const first = nodeAt(0);
    const firstType = fromPm ? first.type.name : first?.type;
    const isEmptyPara = fromPm ? first.childCount === 0 : (!first?.content || first.content.length === 0);
    if (firstType === 'paragraph' && isEmptyPara && (!storeMap || storeMap.size === 0)) {
      return '';
    }
  }

  const emitted = [];
  let idx = 0;
  while (idx < nodeCount) {
    const node = nodeAt(idx);
    const uid = node.attrs?.blockUid;
    const snap = uid && storeMap ? storeMap.get(uid) : null;
    const memberIndex = snap ? (snap.memberIndex ?? 0) : -1;
    const groupUid = snap ? (snap.groupUid ?? uid) : null;

    if (snap && memberIndex === 0 && !claimedGroups.has(groupUid)) {
      const memberUids = snap.memberUids ?? [uid];
      const memberFingerprints = snap.memberFingerprints ?? [snap.fingerprint];
      const groupLen = memberUids.length;
      let groupMatches = idx + groupLen <= nodeCount;
      if (groupMatches) {
        for (let k = 0; k < groupLen; k += 1) {
          const memberNode = nodeAt(idx + k);
          if (
            memberNode?.attrs?.blockUid !== memberUids[k]
            || nodeFingerprint(memberNode) !== memberFingerprints[k]
          ) {
            groupMatches = false;
            break;
          }
        }
      }
      if (groupMatches) {
        claimedGroups.add(groupUid);
        emitted.push({
          raw: snap.raw,
          origIndex: snap.origIndex,
          sepAfter: snap.sepAfter,
        });
        idx += groupLen;
        continue;
      }
    }

    // A single edited block can still own its original blank lines. A
    // one-line boundary (e.g. heading to paragraph) may no longer be safe.
    const sameBlock = snap?.memberUids?.length === 1 && !claimedGroups.has(groupUid);
    if (sameBlock) claimedGroups.add(groupUid);
    emitted.push({
      raw: serializeNodeToMarkdown(fromPm ? node.toJSON() : node),
      origIndex: sameBlock ? snap.origIndex : null,
      sepAfter: sameBlock ? snap.sepAfter : null,
      edited: true,
    });
    idx += 1;
  }

  const leadingWs = snapshotStore?.leadingWs ?? '';
  let out = leadingWs;
  for (let i = 0; i < emitted.length; i += 1) {
    const cur = emitted[i];
    out += cur.raw;
    if (i + 1 < emitted.length) {
      const next = emitted[i + 1];
      if (cur.origIndex !== null && next.origIndex === cur.origIndex + 1 && cur.sepAfter
        && ((!cur.edited && !next.edited) || /\n[ \t]*\r?\n/.test(cur.sepAfter))) {
        out += cur.sepAfter;
      } else {
        out += '\n\n';
      }
    } else {
      const trailing = cur.origIndex !== null && cur.origIndex === snapshotStore?.lastOrigIndex && cur.sepAfter !== null
        ? cur.sepAfter
        : (snapshotStore?.trailingWs ?? '\n');
      out += trailing;
    }
  }
  return out;
}

/**
 * Serialize a clipboard slice (`slice.content.toJSON()`) to clean Markdown plain text.
 */
export function serializeSliceToMarkdown(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return '';
  if (nodes.length === 1 && nodes[0].type === 'paragraph') {
    return serializeInline(nodes[0].content);
  }
  return nodes.map((n) => serializeNodeToMarkdown(n)).join('\n\n');
}
