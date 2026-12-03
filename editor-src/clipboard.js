/**
 * Bidirectional Rich Clipboard for ProseMirror:
 * - Cleans pasted HTML from Web, Feishu, WeChat, Notion into pure semantic HTML
 * - Converts pasted TSV spreadsheets, URLs onto selections, and multi-line Markdown text
 * - Serializes copied slices to clean standard Markdown (`text/plain`) alongside HTML (`text/html`)
 */
import { tsvToMarkdownTable } from './blocks.js';
import { parseMarkdownFragmentToPmNodes, serializeSliceToMarkdown } from './dirty-markdown.js';
import { isSafeLinkHref } from './link-popover.js';

const REMOVE_TAGS = new Set(['SCRIPT', 'STYLE', 'META', 'LINK', 'NOSCRIPT', 'TITLE', 'XML', 'O:P']);
const UNWRAP_TAGS = new Set(['DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'FONT', 'CENTER']);

function normalizeStyledSpan(el, doc) {
  const style = (el.getAttribute('style') || '').toLowerCase();
  const isBold = /font-weight\s*:\s*(bold|[6-9]00)/.test(style);
  const isItalic = /font-style\s*:\s*italic/.test(style);
  const isStrike = /text-decoration[^;]*line-through/.test(style);

  let inner = doc.createDocumentFragment();
  while (el.firstChild) inner.appendChild(el.firstChild);

  if (isStrike) {
    const s = doc.createElement('s');
    s.appendChild(inner);
    inner = s;
  }
  if (isItalic) {
    const em = doc.createElement('em');
    em.appendChild(inner);
    inner = em;
  }
  if (isBold) {
    const strong = doc.createElement('strong');
    strong.appendChild(inner);
    inner = strong;
  }
  if (inner.nodeType !== 11) {
    const frag = doc.createDocumentFragment();
    frag.appendChild(inner);
    return frag;
  }
  return inner;
}

function cleanDomNode(node, doc) {
  if (node.nodeType === 8) return null; // comments
  if (node.nodeType === 3) return node.cloneNode(false);
  if (node.nodeType !== 1) return null;

  const tag = node.tagName.toUpperCase();
  if (REMOVE_TAGS.has(tag)) return null;

  if (tag === 'SPAN') {
    const frag = doc.createDocumentFragment();
    const normalized = normalizeStyledSpan(node.cloneNode(true), doc);
    for (const child of [...normalized.childNodes]) {
      const cleaned = cleanDomNode(child, doc);
      if (cleaned) frag.appendChild(cleaned);
    }
    return frag;
  }

  // Convert heading-styled paragraphs if Notion/Feishu used divs/ps cleanly
  if (UNWRAP_TAGS.has(tag)) {
    const hasBlockChildren = [...node.children].some((c) => /^(P|H[1-6]|UL|OL|LI|TABLE|BLOCKQUOTE|PRE|DIV|SECTION|HR)$/i.test(c.tagName));
    const container = hasBlockChildren ? doc.createDocumentFragment() : doc.createElement('p');
    for (const child of [...node.childNodes]) {
      const cleaned = cleanDomNode(child, doc);
      if (cleaned) container.appendChild(cleaned);
    }
    if (!hasBlockChildren && !container.textContent.trim() && !container.querySelector('img')) {
      return null;
    }
    return container;
  }

  const clone = doc.createElement(tag.toLowerCase());
  if (tag === 'A') {
    const href = node.getAttribute('href');
    if (href && isSafeLinkHref(href)) clone.setAttribute('href', href);
  } else if (tag === 'IMG') {
    const src = node.getAttribute('src');
    if (!src) return null;
    clone.setAttribute('src', src);
    if (node.getAttribute('alt')) clone.setAttribute('alt', node.getAttribute('alt'));
  } else if (tag === 'TH' || tag === 'TD') {
    const align = node.style?.textAlign || node.getAttribute('align');
    if (align && /^(left|center|right)$/i.test(align)) {
      clone.style.textAlign = align.toLowerCase();
    }
  } else if (tag === 'CODE') {
    const cls = node.getAttribute('class') || '';
    if (/language-[\w-]+/.test(cls)) clone.setAttribute('class', cls.match(/language-[\w-]+/)[0]);
  }

  for (const child of [...node.childNodes]) {
    const cleaned = cleanDomNode(child, doc);
    if (cleaned) clone.appendChild(cleaned);
  }
  return clone;
}

export function cleanPastedHtml(html) {
  if (!html || typeof DOMParser === 'undefined') return html;
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const out = parsed.createElement('div');
  for (const child of [...parsed.body.childNodes]) {
    const cleaned = cleanDomNode(child, parsed);
    if (cleaned) out.appendChild(cleaned);
  }
  return out.innerHTML;
}

function looksLikeMarkdownBlockText(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length < 2) {
    return /^#{1,6}\s+/.test(text) || /^!\[[^\]]*\]\([^)]+\)$/.test(text.trim());
  }
  return lines.some((l) => (
    /^\s{0,3}#{1,6}\s+/.test(l)
    || /^\s{0,3}(?:[-+*]|\d+[.)])\s+/.test(l)
    || /^\s{0,3}>/.test(l)
    || /^\s{0,3}(`{3,}|~{3,})/.test(l)
    || /^\s*\|.*\|/.test(l)
  ));
}

function tryInsertTsvTable(plain, editor, event) {
  const mdTable = tsvToMarkdownTable(plain);
  if (!mdTable) return false;
  event.preventDefault();
  const pmNodes = parseMarkdownFragmentToPmNodes(mdTable);
  editor?.chain().focus().insertContent(pmNodes).run();
  return true;
}

export function createClipboardHandlers({ getEditor, onUploadFiles }) {
  return {
    transformPastedHTML(html) {
      return cleanPastedHtml(html);
    },

    clipboardTextSerializer(slice) {
      return serializeSliceToMarkdown(slice.content.toJSON());
    },

    handlePaste(view, event) {
      const cd = event.clipboardData;
      if (!cd) return false;

      // 1. Clipboard image files
      const imageFiles = [];
      for (const item of cd.items ?? []) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (!imageFiles.length && cd.files?.length) {
        for (const f of cd.files) {
          if (f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(f.name)) {
            imageFiles.push(f);
          }
        }
      }
      if (imageFiles.length > 0) {
        event.preventDefault();
        onUploadFiles?.(imageFiles, null);
        return true;
      }

      const editor = getEditor?.();
      const inCode = editor?.isActive?.('codeBlock');
      const plain = cd.getData('text/plain');
      const html = cd.getData('text/html');
      const { selection } = view.state;

      // 2. Paste URL onto non-empty selection -> wrap as clickable link
      if (!inCode && !selection.empty && plain && /^https?:\/\/\S+$/i.test(plain.trim())) {
        const href = plain.trim();
        if (isSafeLinkHref(href)) {
          event.preventDefault();
          editor?.chain().focus().setLink({ href, target: '_blank', rel: 'noopener noreferrer nofollow' }).run();
          return true;
        }
      }

      // 3. If HTML table or rich HTML exists, let ProseMirror handle cleaned HTML via transformPastedHTML
      if (!inCode && html && /<[a-z][\s\S]*>/i.test(html)) {
        // Wait: if HTML is just a plain code wrapper or has no table/heading/list, check TSV first
        if (!/<table\b/i.test(html) && plain && tryInsertTsvTable(plain, editor, event)) {
          return true;
        }
        return false;
      }

      // 4. Plain-text TSV spreadsheet -> GFM table node
      if (!inCode && plain) {
        if (tryInsertTsvTable(plain, editor, event)) {
          return true;
        }
        // 5. Plain-text multi-block Markdown -> rich ProseMirror nodes
        if (looksLikeMarkdownBlockText(plain)) {
          event.preventDefault();
          const pmNodes = parseMarkdownFragmentToPmNodes(plain);
          editor?.chain().focus().insertContent(pmNodes).run();
          return true;
        }
      }
      return false;
    },

    handleDrop(view, event) {
      const dt = event.dataTransfer;
      if (!dt) return false;
      const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
      const dropPos = coords?.pos ?? null;

      const imageFiles = [...(dt.files ?? [])].filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(f.name),
      );
      if (imageFiles.length > 0) {
        event.preventDefault();
        onUploadFiles?.(imageFiles, dropPos);
        return true;
      }

      const uriList = dt.getData('text/uri-list');
      if (uriList && /^file:\/\/.*\.(png|jpe?g|webp|gif|avif|svg)(?:$|\s)/im.test(uriList)) {
        const firstUri = uriList.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
        if (firstUri) {
          event.preventDefault();
          const localPath = decodeURIComponent(firstUri.replace(/^file:\/\//i, ''));
          onUploadFiles?.([{ source_path: localPath }], dropPos);
          return true;
        }
      }
      return false;
    },
  };
}
