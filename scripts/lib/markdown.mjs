/**
 * Pure, protocol-agnostic Markdown parser and inline utilities.
 * Delegates top-level block scanning to the shared `block-scanner.mjs` single source of truth
 * used by both backend Collaboration Kernel and frontend Editor.
 */
import { sha256 } from './doc-io.mjs';
import { scanDocumentBlocks, wordCountOf } from './block-scanner.mjs';

export { wordCountOf };

/**
 * Parse Markdown into blocks, heading outline, and frontmatter without mutating content.
 */
export function parseDocument(rawInput) {
  return scanDocumentBlocks(rawInput, {
    allowFrontmatter: true,
    hashFn: sha256,
  });
}

/**
 * Replace inline code spans (single, double, or N-backtick) with spaces,
 * preserving character indices so inline regex scans never match inside code spans.
 */
export function maskInlineCodeSpans(text, maskChar = ' ') {
  const fill = typeof maskChar === 'string' && maskChar.length === 1 ? maskChar : ' ';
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
        out += fill.repeat(spanLen);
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

const IMAGE_REF_RE = /!\[((?:\\\]|[^\]])*)\]\((<[^>\r\n]+>|[^)\s]+)(?:\s+(?:"(?:\\"|[^"])*"|'(?:\\'|[^'])*'))?\)/g;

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
      const rawDest = match[2] ?? '';
      const path = rawDest.startsWith('<') && rawDest.endsWith('>')
        ? rawDest.slice(1, -1).replace(/\\([<>\\])/g, '$1')
        : rawDest;
      refs.push({
        alt: (match[1] ?? '').replace(/\\\]/g, ']'),
        path,
        headingPath: block.headingPath,
        blockHash: block.blockHash,
      });
    }
  }
  return refs;
}
