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
  formatMarkdownTable,
  htmlTableToMarkdownTable,
  isFenceClose,
  isFenceOpen,
  parseImageLine,
  parseTableBlock,
  scanMarkdownBlocks,
  tsvToMarkdownTable,
  wordCountOf,
} from './blocks.js';

export {
  formatMarkdownTable,
  htmlTableToMarkdownTable,
  parseImageLine,
  parseTableBlock,
  tsvToMarkdownTable,
  wordCountOf,
};

const TASK_MARKER_RE = /^\[([ xX])\](?:\s+([\s\S]*)|)$/;

const mdParser = new MarkdownIt('commonmark', {
  html: false,
  linkify: false,
  typographer: false,
}).enable(['table', 'strikethrough']);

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
    detectCallout: true,
    includeHeadingText: false,
    includeParsedTable: false,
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
      const src = tok.attrGet('src') ?? '';
      const alt = tok.content || tok.children?.map((c) => c.content).join('') || '';
      pushTextNode(out, `![${alt}](${src})`, markStack);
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
      const stripped = stripTaskPrefixFromContent(firstChild.content);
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

function parseCalloutRaw(raw) {
  const lines = raw.split(/\r?\n/);
  const firstMatch = (lines[0] ?? '').match(CALLOUT_FIRST_LINE_RE);
  if (!firstMatch) return tokensToPmBlocks(mdParser.parse(raw, {}));
  const calloutType = firstMatch[1].toLowerCase();
  const foldChar = firstMatch[2] ?? '';
  const title = (firstMatch[3] ?? '').trim();
  const bodyLines = lines.slice(1).map((l) => l.replace(/^\s{0,3}>\s?/, ''));
  const bodyMd = bodyLines.join('\n').trim();
  const bodyNodes = bodyMd ? tokensToPmBlocks(mdParser.parse(bodyMd, {})) : [{ type: 'paragraph' }];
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

function parseSingleBlockToPmNodes(block) {
  if (block.type === 'frontmatter') {
    return [{ type: 'frontmatter', attrs: { raw: block.raw } }];
  }
  if (block.type === 'rule') {
    return [{ type: 'horizontalRule' }];
  }
  if (block.type === 'image') {
    const img = block.image ?? parseImageLine(block.raw);
    if (img) {
      return [{
        type: 'docImage',
        attrs: { src: img.path, alt: img.alt || '', title: img.title || '', width: null },
      }];
    }
  }
  if (block.type === 'code') {
    return parseCodeBlockRaw(block.raw);
  }
  if (block.type === 'callout') {
    return parseCalloutRaw(block.raw);
  }
  const parsed = tokensToPmBlocks(mdParser.parse(block.raw, {}));
  if (parsed.length === 0) {
    return [{ type: 'paragraph' }];
  }
  return parsed;
}

/**
 * Canonical semantic fingerprint for a ProseMirror JSON node (ignores transient attrs).
 */
export function nodeFingerprint(node) {
  if (!node || typeof node !== 'object') return JSON.stringify(node);
  const copy = {};
  copy.type = node.type;
  if (node.text !== undefined) copy.text = node.text;
  if (node.attrs && typeof node.attrs === 'object') {
    const cleanAttrs = {};
    for (const [k, v] of Object.entries(node.attrs)) {
      if (k === 'blockUid' || k === 'width' || k === 'collapsed') continue;
      if (v !== undefined && v !== null) cleanAttrs[k] = v;
    }
    if (Object.keys(cleanAttrs).length > 0) copy.attrs = cleanAttrs;
  }
  if (Array.isArray(node.marks) && node.marks.length > 0) {
    copy.marks = node.marks.map((m) => ({
      type: m.type,
      ...(m.attrs ? { attrs: m.attrs } : {}),
    }));
  }
  if (Array.isArray(node.content) && node.content.length > 0) {
    copy.content = node.content.map((c) => JSON.parse(nodeFingerprint(c)));
  }
  return JSON.stringify(copy);
}

/**
 * Parse Markdown text into `{ doc, snapshotStore }` where `doc` is ProseMirror JSON
 * and `snapshotStore` preserves exact raw slices & separators for dirty-block serialization.
 */
export function parseMarkdownToPmDoc(rawInput) {
  const { leadingWs, blocks, trailingWs } = splitRawBlocks(rawInput);
  const content = [];
  const snapshots = new Map();

  for (const blk of blocks) {
    const pmNodes = parseSingleBlockToPmNodes(blk);
    if (pmNodes.length === 1) {
      const node = {
        ...pmNodes[0],
        attrs: { ...(pmNodes[0].attrs ?? {}), blockUid: blk.uid },
      };
      snapshots.set(blk.uid, {
        uid: blk.uid,
        raw: blk.raw,
        sepAfter: blk.sepAfter,
        origIndex: blk.origIndex,
        fingerprint: nodeFingerprint(node),
      });
      content.push(node);
    } else {
      for (const n of pmNodes) content.push(n);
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
  const pad = str.startsWith('`') || str.endsWith('`') ? ' ' : '';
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

function closeWrapMark(mark) {
  if (mark.type === 'bold') return '**';
  if (mark.type === 'italic') return '*';
  if (mark.type === 'strike') return '~~';
  if (mark.type === 'link') {
    const href = mark.attrs?.href ?? '';
    const title = mark.attrs?.title ? ` "${mark.attrs.title}"` : '';
    return `](${href}${title})`;
  }
  return '';
}

const WRAP_MARK_ORDER = { link: 0, bold: 1, italic: 2, strike: 3 };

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
    if (!node || node.type !== 'text') return [];
    return (node.marks ?? []).filter((m) => m.type in WRAP_MARK_ORDER);
  };

  const persistenceOf = (markKey, startIdx) => {
    let run = 0;
    for (let j = startIdx; j < nodes.length; j += 1) {
      const n = nodes[j];
      if (n.type !== 'text') break;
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
    if (node.type !== 'text') continue;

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

    let chunk = node.text ?? '';
    const hasCode = (node.marks ?? []).some((m) => m.type === 'code');
    if (hasCode) {
      chunk = wrapInlineCode(chunk);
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
      const txt = serializeInline(child.content);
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
      return String(node.attrs?.raw ?? '').trimEnd();
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      const text = serializeInline(node.content);
      return text ? `${'#'.repeat(level)} ${text}` : `${'#'.repeat(level)} `;
    }
    case 'paragraph':
      return serializeInline(node.content);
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
    case 'docImage': {
      const alt = String(node.attrs?.alt ?? '').replace(/\]/g, '\\]');
      const src = String(node.attrs?.src ?? '');
      const title = node.attrs?.title ? ` "${node.attrs.title}"` : '';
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
 * Serialize a ProseMirror doc JSON back to Markdown while preserving untouched blocks byte-for-byte.
 */
export function serializePmDocDirty(pmDocJSON, snapshotStore = null) {
  const nodes = pmDocJSON?.content ?? [];
  if (nodes.length === 0) return '';

  const storeMap = snapshotStore?.snapshots instanceof Map ? snapshotStore.snapshots : null;
  const claimed = new Set();

  // Handle single empty paragraph for an originally empty doc
  if (nodes.length === 1 && nodes[0].type === 'paragraph' && (!nodes[0].content || nodes[0].content.length === 0)) {
    if (!storeMap || storeMap.size === 0) return '';
  }

  const emitted = [];
  for (const node of nodes) {
    const uid = node.attrs?.blockUid;
    const snap = uid && storeMap ? storeMap.get(uid) : null;
    if (snap && !claimed.has(uid) && nodeFingerprint(node) === snap.fingerprint) {
      claimed.add(uid);
      emitted.push({
        raw: snap.raw,
        origIndex: snap.origIndex,
        sepAfter: snap.sepAfter,
      });
    } else {
      emitted.push({
        raw: serializeNodeToMarkdown(node),
        origIndex: null,
        sepAfter: null,
      });
    }
  }

  const leadingWs = snapshotStore?.leadingWs ?? '';
  let out = leadingWs;
  for (let i = 0; i < emitted.length; i += 1) {
    const cur = emitted[i];
    out += cur.raw;
    if (i + 1 < emitted.length) {
      const next = emitted[i + 1];
      if (cur.origIndex !== null && next.origIndex === cur.origIndex + 1 && cur.sepAfter) {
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
