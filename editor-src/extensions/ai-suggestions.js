/**
 * ProseMirror Native AI Suggestions (`replace` / `flag`), Active Comment Highlighting,
 * Adaptive WYSIWYG Diffs rendered via standard `DOMSerializer.fromSchema(schema)`,
 * Single-Point Container Event Delegation (click-to-pick + drag-copy guard),
 * Undoable `SuggestionStatusStep` (`⌘Z` / `⌘⇧Z`), and Keyboard Review Navigation (`Alt+↑/↓`, `Alt+↵`, `Alt+⌫`).
 */
import { closeHistory } from '@tiptap/pm/history';
import { DOMSerializer, Fragment, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Step, StepResult } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { isReviewable, overlappingIds } from '../../scripts/lib/review-scope.mjs';
import { CALLOUT_FIRST_LINE_RE } from '../../scripts/lib/block-scanner.mjs';
import {
  parseInlineMarkdownToPmNodes,
  parseMarkdownFragmentToPmNodes,
} from '../dirty-markdown.js';
import { paragraphEmphasis, revisionEmphasis } from '../revision-emphasis.js';
import { buildDocPosMap, resolveAnchorInPm } from '../pm-anchor.js';
import {
  classifyReplaceSuggestion,
  computeCleanReplaceEdit,
  computeRichInlineDiff,
  formatSuggestionRationale,
  normalizeStackedMarkdownFragment,
  spanHunk,
} from '../suggestions.js';
import {
  createMermaidRetryFallback,
  isDarkThemeActive,
  loadMermaidEngine,
} from './code-mermaid.js';

export const suggestionsPluginKey = new PluginKey('pmAiSuggestions');

const STACKED_FRAGMENT_CACHE_MAX = 256;
const stackedFragmentCache = new Map();

function parseStackedFragmentCached(normalizedRepl) {
  if (stackedFragmentCache.has(normalizedRepl)) {
    const hit = stackedFragmentCache.get(normalizedRepl);
    stackedFragmentCache.delete(normalizedRepl);
    stackedFragmentCache.set(normalizedRepl, hit);
    return hit;
  }
  const nodes = parseMarkdownFragmentToPmNodes(normalizedRepl);
  stackedFragmentCache.set(normalizedRepl, nodes);
  if (stackedFragmentCache.size > STACKED_FRAGMENT_CACHE_MAX) {
    stackedFragmentCache.delete(stackedFragmentCache.keys().next().value);
  }
  return nodes;
}

const SAFE_LINK_HREF_RE = /^(?:https?:\/\/|mailto:|#|\/|\.\.?\/)/i;
const LIST_CONTAINER_NAMES = new Set(['bulletList', 'orderedList', 'taskList']);
const DRAG_THRESHOLD_PX = 4;
const HOVER_SELECTOR = [
  '.cm-pmd-del[data-suggestion-id]',
  '.cm-pmd-ins[data-suggestion-id]',
  '.pm-pmd-stack-ins[data-suggestion-id]',
  '.pm-pmd-stack-del[data-suggestion-id]',
  '.cm-pmd-flag[data-suggestion-id]',
  '.cm-pmd-flag-badge[data-suggestion-id]',
].join(', ');
const stopWidgetPointer = (e) => e.type === 'mousedown' || e.type === 'mousemove' || e.type === 'mouseup' || e.type === 'click';
const domSerializerCache = new WeakMap();

/** Custom ProseMirror Step so `prosemirror-history` tracks suggestion status across Undo / Redo. */
export class SuggestionStatusStep extends Step {
  constructor(id, status, prevStatus = 'pending') {
    super();
    this.id = id;
    this.status = status;
    this.prevStatus = prevStatus;
  }

  apply(doc) { return StepResult.ok(doc); }
  invert() { return new SuggestionStatusStep(this.id, this.prevStatus, this.status); }
  map() { return this; }
  merge() { return null; }
  toJSON() { return { stepType: 'pmdSuggestionStatus', id: this.id, status: this.status, prevStatus: this.prevStatus }; }
  static fromJSON(_schema, json) { return new SuggestionStatusStep(json.id, json.status, json.prevStatus); }
}

try { Step.jsonID('pmdSuggestionStatus', SuggestionStatusStep); } catch { /* already registered */ }

// ── Bounded Non-Overlapping Resolution (CE-2) ──

function batchReplaces(suggestions) {
  return suggestions.filter((s) => isReviewable(s) && s.pmResolved)
    .sort((a, b) => a.pmResolved.pmFrom - b.pmResolved.pmFrom);
}

function resolveSuggestionsInDoc(pmDoc, suggestions, inputRange, previous) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  const docSize = pmDoc?.content?.size ?? 0;
  let docMap = null;

  let baselineMap = null;
  const intersects = (hit, range) => hit && hit.pmFrom <= range.to && hit.pmTo >= range.from;
  const displayed = inputRange && new Map(previous.filter((s) => s.pmResolved).map((s) => [s.id, s]));
  const resolved = list.map((s) => {
    const active = (s.kind === 'replace' && s.status === 'pending')
      || (s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'));
    if (s.deferred) return s;
    if (!active || s.resolved?.status === 'stale') return { ...s, pmResolved: null };
    docMap = docMap ?? buildDocPosMap(pmDoc);
    const hit = resolveAnchorInPm(pmDoc, s, { docMap });
    const valid = hit && Number.isInteger(hit.pmFrom) && Number.isInteger(hit.pmTo)
      && hit.pmFrom >= 0 && hit.pmTo <= docSize && hit.pmFrom <= hit.pmTo;
    // The IME preedit may already have split the quote, or left a duplicate
    // elsewhere. Check the selection before the first input as well.
    const baseline = inputRange?.baseline;
    let originalHit;
    if (baseline && baseline.doc !== pmDoc && !intersects(hit, inputRange)) {
      baselineMap ??= buildDocPosMap(baseline.doc);
      originalHit = resolveAnchorInPm(baseline.doc, s, { docMap: baselineMap });
    }
    if (inputRange && (intersects(hit, inputRange) || intersects(originalHit, baseline))) {
      // Keep unchanged marks already on screen. Only incoming changes wait.
      const old = displayed.get(s.id);
      if (!old || old.anchor.exact !== s.anchor.exact || old.replacement !== s.replacement || old.status !== s.status) {
        return { ...s, deferred: true, pmResolved: null };
      }
    }
    return { ...s, pmResolved: valid ? hit : null };
  });

  // A list split may replace its whole container; inline cleanup may
  // narrow the actual edit. Protect both the original and the edit range.
  const sourceRanges = [];
  const editRanges = [];
  for (const item of resolved) {
    if (item.kind !== 'replace' || item.status !== 'pending') continue;
    if (item.resolved?.status === 'resolved') {
      sourceRanges.push({ id: item.id, from: item.resolved.from, to: item.resolved.to });
    }
    const hit = item.pmResolved;
    if (!hit) continue;
    const action = computePmReplaceAction(pmDoc, item, hit);
    if (!action || action.pmFrom < 0 || action.pmTo > docSize || action.pmFrom > action.pmTo) {
      item.pmResolved = null;
      continue;
    }
    editRanges.push({ id: item.id, from: Math.min(hit.pmFrom, action.pmFrom), to: Math.max(hit.pmTo, action.pmTo) });
  }
  const blocked = overlappingIds(sourceRanges);
  for (const id of overlappingIds(editRanges)) blocked.add(id);
  for (const item of resolved) if (blocked.has(item.id)) item.pmResolved = null;
  return resolved;
}

function resolveNotesInDoc(pmDoc, notes) {
  const active = (Array.isArray(notes) ? notes : []).filter((n) => n && (n.status === 'draft' || n.status === 'submitted') && n.scope !== 'doc');
  if (active.length === 0) return [];
  const docMap = buildDocPosMap(pmDoc);
  return active.map((n) => {
    const hit = resolveAnchorInPm(pmDoc, n, { docMap });
    return hit ? { id: n.id, pmFrom: hit.pmFrom, pmTo: hit.pmTo } : null;
  }).filter(Boolean);
}

// ── DOMSerializer Preview Rendering (ZERO manual node builder, ZERO innerHTML) ──

function hashString(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i += 1) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

function makeEl(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') el.className = v;
    else if (k === 'textContent') el.textContent = v;
    else if (k === 'contentEditable') el.contentEditable = v;
    else el.setAttribute(k, String(v));
  }
  if (children.length) el.append(...children);
  return el;
}

function postProcessPreviewDom(frag, ownerDoc, { isBlock, reading = false }) {
  for (const a of frag.querySelectorAll('a[href]')) {
    const raw = (a.getAttribute('href') ?? '').trim();
    if (raw && SAFE_LINK_HREF_RE.test(raw)) {
      a.setAttribute('href', raw);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer nofollow');
    } else {
      a.removeAttribute('href');
    }
  }
  if (!isBlock) return;
  for (const cb of frag.querySelectorAll('input[type="checkbox"]')) { cb.disabled = true; cb.tabIndex = -1; }
  for (const pre of frag.querySelectorAll('pre')) {
    pre.classList.add('pm-pmd-preview-code');
    const codeEl = pre.querySelector('code.language-mermaid');
    if (codeEl) {
      const source = (codeEl.textContent || '').trim();
      if (source) {
        const renderPreviewMermaid = () => {
          void loadMermaidEngine().then(async (mmd) => {
            if (!pre.isConnected) return;
            if (mmd && typeof mmd.render === 'function') {
              try {
                const renderId = `pmd-mmd-prev-${Math.random().toString(36).slice(2, 8)}`;
                const res = await mmd.render(renderId, source, isDarkThemeActive());
                if (!pre.isConnected || !res?.svg) return;
                if (pre.nextElementSibling?.classList?.contains('pm-mermaid-fallback')) {
                  pre.nextElementSibling.remove();
                }
                const stage = ownerDoc.createElement('div');
                stage.className = 'pm-mermaid-stage';
                stage.innerHTML = res.svg;
                pre.replaceWith(stage);
              } catch {
                // Keep readable code preview if mermaid syntax is incomplete
              }
            } else if (!pre.nextElementSibling?.classList?.contains('pm-mermaid-fallback')) {
              pre.after(createMermaidRetryFallback(ownerDoc, {
                compact: true,
                onRetry: () => {
                  if (pre.nextElementSibling?.classList?.contains('pm-mermaid-fallback')) {
                    pre.nextElementSibling.remove();
                  }
                  renderPreviewMermaid();
                },
              }));
            }
          });
        };
        renderPreviewMermaid();
      }
    }
  }
  for (const box of frag.querySelectorAll('.pm-callout[data-title]')) {
    const titleText = box.getAttribute('data-title')?.trim();
    if (titleText && !box.querySelector('.pm-callout-head')) {
      const head = ownerDoc.createElement('div');
      head.className = 'pm-callout-head';
      const title = ownerDoc.createElement('span');
      title.className = 'pm-callout-title';
      title.textContent = titleText;
      head.append(title);
      box.prepend(head);
    }
  }
  if (reading) return;
  for (const img of [...frag.querySelectorAll('img')]) {
    const p = ownerDoc.createElement('p');
    p.textContent = `[图片：${img.getAttribute('alt') || img.getAttribute('src') || '图片'}]`;
    img.replaceWith(p);
  }
  for (const refEl of frag.querySelectorAll('.pm-link-ref-def[data-raw]')) {
    if (!refEl.textContent) refEl.textContent = refEl.getAttribute('data-raw') || '';
  }
}

/** Render ProseMirror JSON inline or block nodes via standard `DOMSerializer.fromSchema(schema)`. */
export function renderPmJsonToDom(schema, jsonNodes, ownerDoc = document, { isBlock = false } = {}) {
  const empty = ownerDoc.createDocumentFragment();
  if (!schema || !Array.isArray(jsonNodes) || jsonNodes.length === 0) return empty;
  const pmNodes = [];
  for (const json of jsonNodes) {
    if (!json || typeof json !== 'object') continue;
    try { pmNodes.push(schema.nodeFromJSON(json)); } catch { /* skip incompatible node */ }
  }
  if (pmNodes.length === 0) return empty;

  let ser = domSerializerCache.get(schema);
  if (!ser) {
    ser = DOMSerializer.fromSchema(schema);
    domSerializerCache.set(schema, ser);
  }
  const frag = ser.serializeFragment(Fragment.fromArray(pmNodes), { document: ownerDoc });
  postProcessPreviewDom(frag, ownerDoc, { isBlock });
  return frag;
}

// Wrap only text inside the existing serialized marks and action targets.
function emphasizeText(content, ranges) {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let offset = 0, index = 0;
  for (const node of nodes) {
    const end = offset + node.length;
    let rest = node;
    while (index < ranges.length && ranges[index][0] < end) {
      const [from, to] = ranges[index];
      if (from > offset) rest = rest.splitText(from - offset);
      const tail = to < end ? rest.splitText(to - Math.max(offset, from)) : null;
      rest.replaceWith(makeEl('span', { className: 'pm-pmd-emphasis', textContent: rest.data }));
      if (to > end) break;
      index++;
      rest = tail;
      offset = to;
    }
    offset = end;
  }
}

// ── Decorations Builder ──

function posHasCodeMark(doc, pos) {
  if (pos < 0 || pos > doc.content.size) return false;
  try {
    const node = doc.resolve(pos).nodeAfter;
    return Boolean(node?.isText && node.marks?.some((m) => m.type.name === 'code'));
  } catch { return false; }
}

function coversEntireCodeSpan(doc, pmFrom, pmTo) {
  if (pmTo <= pmFrom) return false;
  let hasCode = false;
  doc.nodesBetween(pmFrom, pmTo, (n) => {
    if (n.isText && n.marks?.some((m) => m.type.name === 'code')) { hasCode = true; return false; }
    return true;
  });
  return hasCode && !(pmFrom > 0 && posHasCodeMark(doc, pmFrom - 1)) && !(pmTo < doc.content.size && posHasCodeMark(doc, pmTo));
}

function pushRangeNodeDecos(decos, container, startPos, fromIdx, toIdx, clsPrefix, baseAttrs, focusedCls) {
  let pos = startPos;
  for (let i = 0; i < container.childCount; i += 1) {
    const child = container.child(i);
    if (i >= fromIdx && i <= toIdx) {
      decos.push(Decoration.node(pos, pos + child.nodeSize, {
        ...baseAttrs,
        class: `${clsPrefix}${i === fromIdx ? ' is-first' : ''}${i === toIdx ? ' is-last' : ''}${focusedCls}`,
      }));
    }
    pos += child.nodeSize;
  }
}

function addStackedDelDecorations(decos, doc, s, r, isFocused) {
  const focusedCls = isFocused ? ' is-focused' : '';
  const baseAttrs = {
    'data-suggestion-id': s.id, 'data-action': 'reject', 'data-diff-layout': 'stacked',
    role: 'button', tabindex: '0', 'aria-label': `保留原文 ${r.exact || r.rawExact}`,
  };
  if (r.listItemRange?.coversWholeList) {
    decos.push(Decoration.node(r.listItemRange.listPmFrom, r.listItemRange.listPmTo, { ...baseAttrs, class: `pm-pmd-stack-del pm-pmd-stack-del-block is-first is-last${focusedCls}` }));
  } else if (r.listItemRange) {
    const listNode = doc.nodeAt(r.listItemRange.listPmFrom);
    if (listNode) pushRangeNodeDecos(decos, listNode, r.listItemRange.listPmFrom + 1, r.listItemRange.startItemIndex, r.listItemRange.endItemIndex, 'pm-pmd-stack-del pm-pmd-stack-del-item', baseAttrs, focusedCls);
  } else if (r.coversFullTopBlocks) {
    pushRangeNodeDecos(decos, doc, 0, r.startBlockIndex, r.endBlockIndex, 'pm-pmd-stack-del pm-pmd-stack-del-block', baseAttrs, focusedCls);
  } else if (r.pmFrom < r.pmTo && r.pmTo <= doc.content.size) {
    decos.push(Decoration.inline(r.pmFrom, r.pmTo, { ...baseAttrs, class: `pm-pmd-stack-del pm-pmd-stack-del-inline${focusedCls}` }));
  }
}

// Only use direct offsets for whole paragraphs and flat lists of paragraphs.
// Structural edits, nested blocks and inline atoms keep the full two versions.
function stackedEmphasis(doc, r, blocks) {
  if (!blocks.length || (!r.coversFullTopBlocks && !r.listItemRange)) return null;
  const list = r.listItemRange;
  let paragraphs = blocks;
  if (list) {
    if (blocks.length !== 1 || blocks[0].type !== list.listType || list.listType === 'taskList') return null;
    if (blocks[0].content.some(item => item.content?.length !== 1)) return null;
    paragraphs = blocks[0].content.map(item => item.content[0]);
  }
  const after = [];
  let index = 0;
  for (const p of paragraphs) {
    if (p.type !== 'paragraph' || !p.content?.every(n => n.type === 'text')) return null;
    const segment = p.content.map(n => n.text).join('');
    after.push({ nodes: p.content, index, segment });
    index += segment.length;
  }
  const before = [];
  let valid = true;
  doc.nodesBetween(r.pmFrom, r.pmTo, (node, pos, parent) => {
    if (node.type.name === 'paragraph') {
      if (parent.type.name !== (list ? 'listItem' : 'doc') || !node.textContent) valid = false;
      before.push({ nodes: node.content.toJSON(), index: pos + 1, segment: node.textContent });
      return false;
    }
    if (!list || (node.type.name !== list.listType && node.type.name !== 'listItem')) valid = false;
    return valid;
  });
  return valid && before.length ? paragraphEmphasis(before, after) : null;
}

function resolveStackedWidgetPlacement(doc, r) {
  if (r.listItemRange) {
    return r.listItemRange.coversWholeList
      ? { widgetPos: r.listItemRange.listPmTo, inList: false }
      : { widgetPos: r.listItemRange.pmTo, inList: true };
  }
  if (r.coversFullTopBlocks) return { widgetPos: r.topBlockPmTo, inList: false };
  const safeTo = Math.max(0, Math.min(r.pmTo, doc.content.size));
  const $to = doc.resolve(safeTo);
  if ($to.depth >= 1) {
    const parentAtPos = $to.depth > 1 ? $to.node($to.depth - 1) : doc;
    return { widgetPos: $to.after($to.depth), inList: LIST_CONTAINER_NAMES.has(parentAtPos.type.name) };
  }
  return { widgetPos: safeTo, inList: false };
}

function buildSuggestionsDecorations(state, pluginState) {
  const { doc, schema } = state;
  const docSize = doc.content.size;
  const decos = [];

  for (const nt of pluginState.notesTargets) {
    if (nt.pmFrom < nt.pmTo && nt.pmTo <= docSize) {
      decos.push(Decoration.inline(nt.pmFrom, nt.pmTo, { class: 'pm-note-target', 'data-note-id': nt.id, title: '点击查看批注' }));
    }
  }
  if (pluginState.flashRange && pluginState.flashRange.pmFrom < pluginState.flashRange.pmTo && pluginState.flashRange.pmTo <= docSize) {
    decos.push(Decoration.inline(pluginState.flashRange.pmFrom, pluginState.flashRange.pmTo, { class: 'pm-note-flash' }));
  }

  const pendingReplaces = pluginState.suggestions.filter((s) => s.kind === 'replace' && s.status === 'pending' && s.pmResolved);
  const classified = pendingReplaces.map((s) => ({ s, r: s.pmResolved, cls: classifyReplaceSuggestion(doc, s.pmResolved, s.replacement ?? '') }));

  const blockHunks = new Map();
  const blockClaimed = new Map();
  const blockKeyOf = (r) => (Number.isInteger(r.startBlockIndex) ? r.startBlockIndex : r.map);
  for (const { s, r, cls } of classified) {
    if (cls.layout !== 'inline') continue;
    const rawDiff = computeRichInlineDiff(doc, r, cls, []);
    const key = blockKeyOf(r);
    if (!blockHunks.has(key)) blockHunks.set(key, []);
    blockHunks.get(key).push({ id: s.id, from: rawDiff.hunkCharFrom, to: rawDiff.hunkCharTo });
  }

  const focusedId = batchReplaces(pendingReplaces)[pluginState.activeIndex]?.id ?? null;

  for (const { s, r, cls } of classified) {
    const isFocused = s.id === focusedId;

    if (cls.layout === 'inline') {
      const bKey = blockKeyOf(r);
      const siblings = [...(blockHunks.get(bKey) ?? []).filter((h) => h.id !== s.id), ...(blockClaimed.get(bKey) ?? [])];
      const diff = computeRichInlineDiff(doc, r, cls, siblings);
      if (!blockClaimed.has(bKey)) blockClaimed.set(bKey, []);
      blockClaimed.get(bKey).push({ id: s.id, from: diff.charFrom, to: diff.charTo });
      const keySig = `${JSON.stringify([diff.delNodes, diff.insNodes])}-${hashString(s.reason ?? '')}`;

      const createSide = (action, nodes, ranges) => {
        const accept = action === 'accept';
        const content = renderPmJsonToDom(schema, nodes, document);
        if (ranges?.length) emphasizeText(content, ranges);
        const label = accept ? '采纳建议' : '保留原文';
        const empty = !content.textContent.trim();
        if (empty) content.textContent = accept ? '删除' : '不添加';
        const described = empty ? (accept ? r.exact : s.replacement) : '';
        return makeEl('span', {
          className: accept ? 'cm-pmd-ins' : 'cm-pmd-del', role: 'button', tabindex: '0',
          'data-action': action, 'data-suggestion-id': s.id, 'data-diff-layout': 'inline',
          'aria-label': `${label} ${content.textContent} ${described}`.trim(),
        }, content);
      };
      const createInlineWidget = () => {
        const changes = diff.sentence && revisionEmphasis(diff.delNodes, diff.insNodes);
        return makeEl('span', {
          className: `cm-pmd-replace${diff.sentence ? ' is-sentence' : ''}${isFocused ? ' is-focused' : ''}${diff.rich ? ' is-rich' : ''}`,
          contentEditable: 'false',
          'data-suggestion-id': s.id,
          'data-diff-layout': 'inline',
          role: 'group',
          'aria-label': '修订建议',
        }, createSide('reject', diff.delNodes, changes?.[0]), createSide('accept', diff.insNodes, changes?.[1]));
      };

      if (diff.pmFrom < diff.pmTo && diff.pmTo <= docSize) {
        const hiddenCls = coversEntireCodeSpan(doc, diff.pmFrom, diff.pmTo) ? 'pm-pmd-replaced-hidden pm-pmd-replaced-hidden-code' : 'pm-pmd-replaced-hidden';
        decos.push(Decoration.inline(diff.pmFrom, diff.pmTo, { class: hiddenCls }));
        decos.push(Decoration.widget(diff.pmFrom, createInlineWidget, { side: diff.rich ? -1 : 0, ignoreSelection: true, stopEvent: stopWidgetPointer, key: `rep-inline-${s.id}-${isFocused}-${keySig}` }));
      } else if (diff.pmFrom <= docSize) {
        decos.push(Decoration.widget(diff.pmFrom, createInlineWidget, { side: 1, ignoreSelection: true, stopEvent: stopWidgetPointer, key: `rep-inline-${s.id}-${isFocused}-${keySig}` }));
      }
      continue;
    }

    addStackedDelDecorations(decos, doc, s, r, isFocused);
    const { widgetPos, inList } = resolveStackedWidgetPlacement(doc, r);
    const normalizedRepl = normalizeStackedMarkdownFragment(s.replacement ?? '', r);
    const isEmptyDelete = normalizedRepl.trim() === '';
    const blockNodes = isEmptyDelete ? [] : parseStackedFragmentCached(normalizedRepl);

    const changes = stackedEmphasis(doc, r, blockNodes);
    for (const [from, to] of changes?.[0] ?? []) {
      decos.push(Decoration.inline(from, to, { class: 'pm-pmd-emphasis' }));
    }
    const preview = () => {
      const content = renderPmJsonToDom(schema, blockNodes, document, { isBlock: true });
      if (changes?.[1].length) emphasizeText(content, changes[1]);
      return content;
    };
    const createStackedWidget = () => makeEl(inList ? 'li' : 'div', {
      className: `pm-pmd-stack-ins${inList ? ' pm-pmd-stack-ins-in-list' : ''}${isFocused ? ' is-focused' : ''}${isEmptyDelete ? ' is-empty-delete' : ''}`,
      contentEditable: 'false',
      'data-suggestion-id': s.id,
      'data-action': 'accept',
      'data-diff-layout': 'stacked',
      role: 'button',
      tabindex: '0',
      'aria-label': isEmptyDelete ? `采纳删除建议 ${r.exact || r.rawExact}` : `采纳建议 ${normalizedRepl}`,
    }, isEmptyDelete
      ? makeEl('span', { className: 'pm-pmd-empty-delete-label', textContent: '删除上述内容' })
      : preview());

    if (widgetPos >= 0 && widgetPos <= docSize) {
      const contentHash = hashString(`${normalizedRepl}\0${s.reason ?? ''}\0${JSON.stringify(changes?.[1])}`);
      decos.push(Decoration.widget(widgetPos, createStackedWidget, {
        side: -1,
        ignoreSelection: true,
        stopEvent: stopWidgetPointer,
        key: `rep-stack-${s.id}-${isFocused}-${inList}-${normalizedRepl.length}-${contentHash}`,
      }));
    }
  }

  for (const s of pluginState.suggestions) {
    if (s.kind !== 'flag' || !(s.status === 'pending' || s.status === 'checked') || !s.pmResolved) continue;
    const { pmFrom, pmTo } = s.pmResolved;
    if (pmFrom < pmTo && pmTo <= docSize) {
      decos.push(Decoration.inline(pmFrom, pmTo, {
        class: s.status === 'checked' ? 'cm-pmd-flag is-checked' : 'cm-pmd-flag',
        'data-suggestion-id': s.id,
        'data-flag-status': s.status,
      }));
    }
    if (pmTo <= docSize) {
      const checked = s.status === 'checked';
      const title = checked ? '已勾选待跟进（点击取消）' : '已标记，点击勾选回流跟进';
      decos.push(Decoration.widget(pmTo, () => makeEl('button', {
        type: 'button',
        className: `cm-pmd-flag-badge${checked ? ' is-checked' : ''}`,
        'data-suggestion-id': s.id,
        'data-flag-status': s.status,
        role: 'checkbox',
        'aria-checked': checked ? 'true' : 'false',
        title,
        'aria-label': title,
        textContent: checked ? '✓' : '?',
      }), { side: 1, stopEvent: stopWidgetPointer, key: `flag-${s.id}-${s.status}` }));
    }
  }

  return DecorationSet.create(doc, decos);
}

// ── Single-Point Container Event Delegation & Plugin State ──

function isDragOrTextSelection(downPos, event, pmSelectionEmpty = true) {
  const dragged = Boolean(downPos && Math.hypot(event.clientX - downPos.x, event.clientY - downPos.y) > DRAG_THRESHOLD_PX);
  const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
  const hasDomSel = Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0);
  return dragged || hasDomSel || !pmSelectionEmpty;
}

function sameHoverTarget(a, b) {
  if (!a || !b) return false;
  return a === b || (a.classList.contains('pm-pmd-stack-del') && b.classList.contains('pm-pmd-stack-del') && a.dataset.suggestionId === b.dataset.suggestionId);
}

function isActiveSuggestion(s) {
  return Boolean(
    s
    && (
      (s.kind === 'replace' && s.status === 'pending')
      || (s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked'))
    ),
  );
}

function shiftPmResolved(r, delta) {
  if (!r || delta === 0) return r;
  const origMap = r.map;
  let shiftedMap = origMap;
  if (origMap) {
    const baseMap = origMap._baseMap ?? origMap;
    const totalDelta = (origMap._shiftDelta ?? 0) + delta;
    shiftedMap = {
      ...baseMap,
      _baseMap: baseMap,
      _shiftDelta: totalDelta,
      toPmRange: (cf, ct) => {
        const mapped = baseMap.toPmRange(cf, ct);
        return { pmFrom: mapped.pmFrom + totalDelta, pmTo: mapped.pmTo + totalDelta };
      },
    };
  }
  const lr = r.listItemRange;
  return {
    ...r,
    pmFrom: r.pmFrom + delta,
    pmTo: r.pmTo + delta,
    topBlockPmFrom: r.topBlockPmFrom + delta,
    topBlockPmTo: r.topBlockPmTo + delta,
    map: shiftedMap,
    listItemRange: lr
      ? {
        ...lr,
        pmFrom: lr.pmFrom + delta,
        pmTo: lr.pmTo + delta,
        listPmFrom: lr.listPmFrom + delta,
        listPmTo: lr.listPmTo + delta,
      }
      : null,
  };
}

function tryIncrementalMapSuggestions(prev, tr, oldDoc, newDoc) {
  if (!oldDoc || !newDoc || oldDoc.childCount !== newDoc.childCount) return null;
  let hasActive = false;
  for (const s of prev.suggestions) {
    if (!isActiveSuggestion(s) || s.deferred) continue;
    hasActive = true;
    if (!s.pmResolved) return null;
    const startIdx = s.pmResolved.startBlockIndex;
    const endIdx = s.pmResolved.endBlockIndex;
    if (!Number.isInteger(startIdx) || !Number.isInteger(endIdx) || startIdx < 0 || endIdx >= newDoc.childCount) {
      return null;
    }
    for (let b = startIdx; b <= endIdx; b += 1) {
      if (newDoc.child(b) !== oldDoc.child(b)) return null;
    }
  }
  if (!hasActive && prev.notesTargets.length === 0 && !prev.flashRange) {
    return prev.decos === DecorationSet.empty ? prev : { ...prev, decos: DecorationSet.empty };
  }

  let newOffsets = null;
  const offsetOfBlock = (idx) => {
    if (!newOffsets) {
      newOffsets = new Int32Array(newDoc.childCount);
      let pos = 0;
      for (let i = 0; i < newDoc.childCount; i += 1) {
        newOffsets[i] = pos;
        pos += newDoc.child(i).nodeSize;
      }
    }
    return newOffsets[idx];
  };

  let anyShifted = false;
  const shiftedSuggestions = hasActive
    ? prev.suggestions.map((s) => {
      if (!isActiveSuggestion(s) || !s.pmResolved) return s;
      const newBlockPos = offsetOfBlock(s.pmResolved.startBlockIndex);
      const delta = newBlockPos - s.pmResolved.topBlockPmFrom;
      if (delta === 0) return s;
      anyShifted = true;
      return { ...s, pmResolved: shiftPmResolved(s.pmResolved, delta) };
    })
    : prev.suggestions;

  const mappedNotes = prev.notesTargets.length > 0
    ? prev.notesTargets
      .map((nt) => ({ id: nt.id, pmFrom: tr.mapping.map(nt.pmFrom, 1), pmTo: tr.mapping.map(nt.pmTo, -1) }))
      .filter((nt) => nt.pmTo > nt.pmFrom)
    : prev.notesTargets;

  let mappedFlash = prev.flashRange;
  if (mappedFlash) {
    const f = tr.mapping.map(mappedFlash.pmFrom, 1);
    const t = tr.mapping.map(mappedFlash.pmTo, -1);
    mappedFlash = t > f ? { pmFrom: f, pmTo: t } : null;
  }

  return {
    suggestions: anyShifted ? shiftedSuggestions : prev.suggestions,
    activeIndex: prev.activeIndex,
    notesTargets: mappedNotes,
    flashRange: mappedFlash,
    decos: prev.decos.map(tr.mapping, newDoc),
  };
}

export function createAiSuggestionsPlugin(callbacks = {}) {
  return new Plugin({
    key: suggestionsPluginKey,
    view(editorView) {
      let currentView = editorView;
      let pointerDown = null;
      const dom = editorView.dom;
      const findS = (id) => (!id || !currentView || currentView.isDestroyed ? null : suggestionsPluginKey.getState(currentView.state)?.suggestions?.find((i) => i.id === id) ?? null);

      const onHover = (entering) => (event) => {
        const el = event.target?.closest?.(HOVER_SELECTOR);
        if (!el || sameHoverTarget(el, event.relatedTarget?.closest?.(HOVER_SELECTOR))) return;
        const s = findS(el.dataset.suggestionId);
        if (!s) return;
        if (entering) callbacks.onHoverSuggestion?.(s, el, formatSuggestionRationale(s));
        else callbacks.onLeaveSuggestion?.(s);
      };
      const onMouseOver = onHover(true);
      const onMouseOut = onHover(false);

      const onMouseDown = (event) => {
        if (event.target?.closest?.('.cm-pmd-flag-badge[data-suggestion-id]')) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const pickEl = event.target?.closest?.('[data-suggestion-id][data-action]');
        pointerDown = pickEl ? { x: event.clientX, y: event.clientY } : null;
        if (pickEl && !pickEl.classList.contains('pm-pmd-stack-del')) event.stopPropagation();
      };

      const pick = (el) => {
        const s = findS(el.dataset.suggestionId);
        if (!s) return;
        callbacks.onLeaveSuggestion?.(s);
        if (el.dataset.action === 'accept') callbacks.onAcceptSuggestion?.(s.id);
        else if (el.dataset.action === 'reject') callbacks.onRejectSuggestion?.(s.id);
        if (!currentView.isDestroyed) currentView.focus();
      };

      // Intercept before ProseMirror treats Enter, Space or Tab as document edits.
      const onKeyDown = (event) => {
        if (!event.target?.matches?.('[data-suggestion-id][data-action]') ||
            event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === 'Tab') { event.stopPropagation(); return; }
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) pick(event.target);
      };

      const onClick = (event) => {
        const flagBadge = event.target?.closest?.('.cm-pmd-flag-badge[data-suggestion-id]');
        if (flagBadge) { event.preventDefault(); event.stopPropagation(); callbacks.onToggleFlag?.(flagBadge.dataset.suggestionId); return; }
        const flagEl = event.target?.closest?.('.cm-pmd-flag[data-suggestion-id]');
        if (flagEl) { callbacks.onToggleFlag?.(flagEl.dataset.suggestionId); return; }

        const pickEl = event.target?.closest?.('[data-suggestion-id][data-action]');
        if (pickEl) {
          const isWidget = !pickEl.classList.contains('pm-pmd-stack-del');
          const blocked = isDragOrTextSelection(pointerDown, event, isWidget ? true : currentView.state.selection.empty);
          pointerDown = null;
          if (blocked) { if (isWidget) event.stopPropagation(); return; }
          event.preventDefault();
          if (isWidget) event.stopPropagation();
          pick(pickEl);
          return;
        }
        const noteEl = event.target?.closest?.('.pm-note-target[data-note-id]');
        if (noteEl) callbacks.onClickNoteTarget?.(noteEl.dataset.noteId);
      };

      dom?.addEventListener?.('keydown', onKeyDown, true);
      dom?.addEventListener?.('mouseover', onMouseOver);
      dom?.addEventListener?.('mouseout', onMouseOut);
      dom?.addEventListener?.('mousedown', onMouseDown);
      dom?.addEventListener?.('click', onClick);

      return {
        update(nextView) { currentView = nextView; },
        destroy() {
          dom?.removeEventListener?.('keydown', onKeyDown, true);
          dom?.removeEventListener?.('mouseover', onMouseOver);
          dom?.removeEventListener?.('mouseout', onMouseOut);
          dom?.removeEventListener?.('mousedown', onMouseDown);
          dom?.removeEventListener?.('click', onClick);
        },
      };
    },
    state: {
      init() { return { suggestions: [], activeIndex: 0, notesTargets: [], flashRange: null, decos: DecorationSet.empty }; },
      apply(tr, prev, oldState, newState) {
        const meta = tr.getMeta(suggestionsPluginKey);
        const stepPatches = new Map();
        for (const step of tr.steps) if (step instanceof SuggestionStatusStep) stepPatches.set(step.id, step.status);

        // Cursor-only / unrelated transactions reuse the cached DecorationSet verbatim (===)
        if (!tr.docChanged && !meta && stepPatches.size === 0) {
          return prev;
        }

        // Fast incremental mapping when edits occur strictly outside all suggestion blocks
        if (tr.docChanged && !meta && stepPatches.size === 0) {
          const fast = tryIncrementalMapSuggestions(prev, tr, oldState.doc, newState.doc);
          if (fast) return fast;
        }

        let { suggestions, activeIndex, notesTargets, flashRange } = prev;
        let needResolveSuggestions = tr.docChanged;
        let needResolveNotes = tr.docChanged;
        let stateMutated = tr.docChanged || stepPatches.size > 0;

        if (meta) {
          if (meta.suggestions !== undefined) { suggestions = meta.suggestions; needResolveSuggestions = true; stateMutated = true; }
          if (meta.rawNotes !== undefined) { notesTargets = resolveNotesInDoc(newState.doc, meta.rawNotes); needResolveNotes = false; stateMutated = true; }
          if (meta.notesTargets !== undefined) { notesTargets = meta.notesTargets; needResolveNotes = false; stateMutated = true; }
          if (meta.flashRange !== undefined) { flashRange = meta.flashRange; stateMutated = true; }
          if (meta.activeIndex !== undefined && meta.activeIndex !== activeIndex) { activeIndex = meta.activeIndex; stateMutated = true; }
          if (meta.statusPatch) {
            suggestions = suggestions.map((s) => (s.id === meta.statusPatch.id ? { ...s, status: meta.statusPatch.status } : s));
            needResolveSuggestions = true;
            stateMutated = true;
          }
        }

        if (!stateMutated) return prev;

        if (stepPatches.size > 0) {
          suggestions = suggestions.map((s) => (stepPatches.has(s.id) ? { ...s, status: stepPatches.get(s.id) } : s));
          needResolveSuggestions = true;
        }

        if (needResolveSuggestions) suggestions = resolveSuggestionsInDoc(newState.doc, suggestions, meta?.inputRange, prev.suggestions);
        if (needResolveNotes && meta?.rawNotes === undefined && meta?.notesTargets === undefined) {
          notesTargets = notesTargets.map((nt) => ({ id: nt.id, pmFrom: tr.mapping.map(nt.pmFrom, 1), pmTo: tr.mapping.map(nt.pmTo, -1) })).filter((nt) => nt.pmTo > nt.pmFrom);
        }
        if (flashRange && tr.docChanged && meta?.flashRange === undefined) {
          const f = tr.mapping.map(flashRange.pmFrom, 1);
          const t = tr.mapping.map(flashRange.pmTo, -1);
          flashRange = t > f ? { pmFrom: f, pmTo: t } : null;
        }

        const pendingCount = batchReplaces(suggestions).length;
        activeIndex = pendingCount === 0 ? 0 : ((activeIndex % pendingCount) + pendingCount) % pendingCount;
        const nextState = { suggestions, activeIndex, notesTargets, flashRange };
        const hasAnyDecoInput = suggestions.some(isActiveSuggestion) || notesTargets.length > 0 || Boolean(flashRange);
        nextState.decos = hasAnyDecoInput ? buildSuggestionsDecorations(newState, nextState) : DecorationSet.empty;
        return nextState;
      },
    },
    appendTransaction(transactions) {
      if (!transactions.some((tr) => tr.getMeta('history$'))) return null;
      const effects = [];
      for (const tr of transactions) {
        for (const step of tr.steps) if (step instanceof SuggestionStatusStep) effects.push({ id: step.id, status: step.status });
      }
      if (effects.length > 0) setTimeout(() => callbacks.onSuggestionUndoRedo?.(effects), 0);
      return null;
    },
    props: {
      decorations(state) {
        return suggestionsPluginKey.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
  });
}

// ── Queries & Structured Accept / Reject / Undo Dispatchers ──

export function getPendingReplaceList(state) {
  const st = suggestionsPluginKey.getState(state);
  if (!st) return { list: [], activeIndex: 0 };
  const list = batchReplaces(st.suggestions);
  return { list, activeIndex: Math.min(st.activeIndex, Math.max(0, list.length - 1)) };
}

export function getSuggestionResolutionSummary(state) {
  const list = suggestionsPluginKey.getState(state)?.suggestions ?? [];
  const resolvedReplaceIds = batchReplaces(list).map((s) => s.id);
  const unmappedReplaceIds = [];
  const resolvedFlagIds = [];
  const unmappedFlagIds = [];

  for (const s of list) {
    if (!s || s.deferred || s.status === 'stale' || s.resolved?.status === 'stale') continue;
    if (s.kind === 'replace' && s.status === 'pending' && !s.pmResolved) unmappedReplaceIds.push(s.id);
    else if (s.kind === 'flag' && (s.status === 'pending' || s.status === 'checked')) (s.pmResolved ? resolvedFlagIds : unmappedFlagIds).push(s.id);
  }
  return {
    resolvedIds: [...resolvedReplaceIds, ...resolvedFlagIds],
    resolvedReplaceIds,
    unmappedReplaceIds,
    resolvedFlagIds,
    unmappedFlagIds,
    total: resolvedReplaceIds.length,
    totalPendingReplaces: resolvedReplaceIds.length + unmappedReplaceIds.length,
  };
}

function makeSplitListJson(listJson, items, resetOrderedStart = false) {
  const attrs = listJson.attrs ? { ...listJson.attrs } : undefined;
  if (attrs) {
    delete attrs.blockUid;
    if (resetOrderedStart && listJson.type === 'orderedList' && attrs.start !== undefined) attrs.start = 1;
  }
  return { type: listJson.type, ...(attrs && Object.keys(attrs).length > 0 ? { attrs } : {}), content: items };
}

export function computePmReplaceAction(pmDoc, suggestion, pmResolved) {
  if (!pmResolved) return null;
  const replacement = String(suggestion?.replacement ?? '');
  const cls = classifyReplaceSuggestion(pmDoc, pmResolved, replacement);

  if (cls.layout === 'inline') {
    if (cls.isCodeContext) {
      const hunk = spanHunk(pmResolved.blockText.slice(pmResolved.charFrom, pmResolved.charTo), cls.inlineReplacement);
      const pm = pmResolved.map.toPmRange(pmResolved.charFrom + hunk.prefix, pmResolved.charFrom + hunk.prefix + hunk.del.length);
      return { kind: 'insertText', pmFrom: pm.pmFrom, pmTo: pm.pmTo, text: hunk.ins };
    }
    if (!cls.hasRichSyntax || cls.inlineReplacement === '') {
      const clean = computeCleanReplaceEdit(pmResolved.blockText, pmResolved.charFrom, pmResolved.charTo, cls.inlineReplacement);
      const pm = pmResolved.map.toPmRange(clean.from, clean.to);
      return cls.hasRichSyntax
        ? { kind: 'delete', pmFrom: pm.pmFrom, pmTo: pm.pmTo }
        : { kind: 'insertText', pmFrom: pm.pmFrom, pmTo: pm.pmTo, text: clean.insert };
    }
    return { kind: 'replaceInline', pmFrom: pmResolved.pmFrom, pmTo: pmResolved.pmTo, inlineNodes: parseInlineMarkdownToPmNodes(cls.inlineReplacement) };
  }

  const normalizedRepl = normalizeStackedMarkdownFragment(replacement, pmResolved);
  const listRange = pmResolved.listItemRange;

  if (normalizedRepl.trim() === '') {
    const delFrom = listRange ? (listRange.coversWholeList ? listRange.listPmFrom : listRange.pmFrom) : (pmResolved.coversFullTopBlocks ? pmResolved.topBlockPmFrom : pmResolved.pmFrom);
    const delTo = listRange ? (listRange.coversWholeList ? listRange.listPmTo : listRange.pmTo) : (pmResolved.coversFullTopBlocks ? pmResolved.topBlockPmTo : pmResolved.pmTo);
    if (delFrom === 0 && delTo === pmDoc.content.size) return { kind: 'replaceBlocks', pmFrom: 0, pmTo: delTo, blockNodes: [{ type: 'paragraph' }] };
    return { kind: 'delete', pmFrom: delFrom, pmTo: delTo };
  }

  const blockNodes = parseMarkdownFragmentToPmNodes(normalizedRepl);

  if (listRange) {
    if (listRange.coversWholeList) return { kind: 'replaceBlocks', pmFrom: listRange.listPmFrom, pmTo: listRange.listPmTo, blockNodes };
    if (blockNodes.length > 0 && blockNodes.every((n) => n.type === listRange.listType)) {
      const items = blockNodes.flatMap((n) => n.content ?? []);
      if (items.length > 0) return { kind: 'replaceBlocks', pmFrom: listRange.pmFrom, pmTo: listRange.pmTo, blockNodes: items };
    }
    const parentList = pmDoc.nodeAt(listRange.listPmFrom);
    if (parentList) {
      const listJson = parentList.toJSON();
      const allItems = listJson.content ?? [];
      const prefix = allItems.slice(0, listRange.startItemIndex);
      const suffix = allItems.slice(listRange.endItemIndex + 1);
      const out = [...(prefix.length ? [makeSplitListJson(listJson, prefix)] : []), ...blockNodes, ...(suffix.length ? [makeSplitListJson(listJson, suffix, true)] : [])];
      return { kind: 'replaceBlocks', pmFrom: listRange.listPmFrom, pmTo: listRange.listPmTo, blockNodes: out };
    }
    return { kind: 'replaceRangeBlocks', pmFrom: listRange.pmFrom, pmTo: listRange.pmTo, blockNodes, openStart: 0, openEnd: 0 };
  }

  if (pmResolved.coversFullTopBlocks) {
    const single = pmResolved.startBlockIndex === pmResolved.endBlockIndex ? pmDoc.child(pmResolved.startBlockIndex) : null;
    const rawFirst = String(pmResolved.rawExact ?? '').replace(/\r\n?/g, '\n').split('\n')[0] ?? '';
    const keepCalloutShell = single?.type?.name === 'callout' && !CALLOUT_FIRST_LINE_RE.test(rawFirst) && blockNodes[0]?.type !== 'callout';
    return {
      kind: 'replaceBlocks',
      pmFrom: pmResolved.topBlockPmFrom + (keepCalloutShell ? 1 : 0),
      pmTo: pmResolved.topBlockPmTo - (keepCalloutShell ? 1 : 0),
      blockNodes,
    };
  }

  const $from = pmDoc.resolve(pmResolved.pmFrom);
  const $to = pmDoc.resolve(pmResolved.pmTo);
  let effectiveBlocks = blockNodes;
  let quoteDepth = -1;
  for (let d = $from.sharedDepth(pmResolved.pmTo); d >= 1; d -= 1) {
    if ($from.node(d).type.name === 'blockquote' || $from.node(d).type.name === 'callout') { quoteDepth = d; break; }
  }
  if (quoteDepth >= 1 && effectiveBlocks.length > 0 && effectiveBlocks.every((n) => n.type === 'blockquote')) {
    const unwrapped = effectiveBlocks.flatMap((n) => n.content ?? []);
    if (unwrapped.length > 0) {
      effectiveBlocks = unwrapped;
      if ($from.depth === quoteDepth + 1 && $to.depth === quoteDepth + 1 && pmResolved.pmFrom <= $from.start(quoteDepth + 1) && pmResolved.pmTo >= $to.end(quoteDepth + 1)) {
        return { kind: 'replaceBlocks', pmFrom: $from.before(quoteDepth + 1), pmTo: $to.after(quoteDepth + 1), blockNodes: effectiveBlocks };
      }
    }
  }
  return {
    kind: 'replaceRangeBlocks',
    pmFrom: pmResolved.pmFrom,
    pmTo: pmResolved.pmTo,
    blockNodes: effectiveBlocks,
    openStart: (pmResolved.pmFrom > $from.start() && effectiveBlocks[0]?.type === 'paragraph') ? 1 : 0,
    openEnd: (pmResolved.pmTo < $to.end() && effectiveBlocks[effectiveBlocks.length - 1]?.type === 'paragraph') ? 1 : 0,
  };
}

function applyPmReplaceAction(tr, schema, action) {
  if (!action) return false;
  if (action.kind === 'insertText') { tr.insertText(action.text, action.pmFrom, action.pmTo); return true; }
  if (action.kind === 'delete') { tr.delete(action.pmFrom, action.pmTo); return true; }
  const pmNodes = (action.inlineNodes ?? action.blockNodes ?? []).map((n) => schema.nodeFromJSON(n));
  if (action.kind === 'replaceInline') {
    if (pmNodes.length === 0) tr.delete(action.pmFrom, action.pmTo);
    else tr.replaceWith(action.pmFrom, action.pmTo, Fragment.fromArray(pmNodes));
    return true;
  }
  if (action.kind === 'replaceBlocks') { tr.replaceWith(action.pmFrom, action.pmTo, Fragment.fromArray(pmNodes)); return true; }
  if (action.kind === 'replaceRangeBlocks') {
    tr.replaceRange(action.pmFrom, action.pmTo, new Slice(Fragment.fromArray(pmNodes), action.openStart ?? 0, action.openEnd ?? 0));
    return true;
  }
  return false;
}

export function dispatchAcceptPmSuggestion(view, id) {
  const { state } = view;
  const s = suggestionsPluginKey.getState(state)?.suggestions?.find((i) => i.id === id && i.kind === 'replace' && i.status === 'pending');
  const resolved = s?.pmResolved;
  const action = resolved ? computePmReplaceAction(state.doc, s, resolved) : null;
  if (!action) return false;

  view.dispatch(closeHistory(view.state.tr));
  const tr = view.state.tr;
  applyPmReplaceAction(tr, view.state.schema, action);
  tr.step(new SuggestionStatusStep(s.id, 'accepted', 'pending'));
  view.dispatch(closeHistory(tr));
  return true;
}

export function dispatchRejectPmSuggestion(view, id) {
  const s = suggestionsPluginKey.getState(view.state)?.suggestions?.find((i) => i.id === id && i.kind === 'replace' && i.status === 'pending');
  if (!s) return false;
  view.dispatch(closeHistory(view.state.tr));
  view.dispatch(closeHistory(view.state.tr.step(new SuggestionStatusStep(s.id, 'rejected', 'pending'))));
  return true;
}

function projectBatch(state, ids) {
  const st = suggestionsPluginKey.getState(state);
  if (!st) return null;
  const idFilter = Array.isArray(ids) ? new Set(ids) : null;
  const candidates = batchReplaces(st.suggestions)
    .filter((s) => !idFilter || idFilter.has(s.id))
    .map((s) => ({ s, action: computePmReplaceAction(state.doc, s, s.pmResolved) }))
    .filter((c) => Boolean(c.action))
    .sort((a, b) => b.action.pmFrom - a.action.pmFrom || b.action.pmTo - a.action.pmTo);
  if (candidates.length === 0) return null;

  const tr = state.tr;
  const acceptedIds = [];
  let lowestFrom = Infinity;
  let lastZeroInsertPos = -1;

  for (const { s, action } of candidates) {
    if (action.pmTo > lowestFrom) continue;
    if (action.pmFrom === action.pmTo && action.pmFrom === lastZeroInsertPos) continue;
    applyPmReplaceAction(tr, state.schema, action);
    tr.step(new SuggestionStatusStep(s.id, 'accepted', 'pending'));
    acceptedIds.push(s.id);
    lowestFrom = action.pmFrom;
    if (action.pmFrom === action.pmTo) lastZeroInsertPos = action.pmFrom;
  }
  if (acceptedIds.length === 0) return null;
  return { tr, acceptedIds };
}

// A projected transaction stays detached from the view and its history.
export function renderBatchPreview(state, ids, anchorPos) {
  const batch = projectBatch(state, ids);
  if (!batch) return null;
  const { doc, mapping } = batch.tr;
  const fragment = DOMSerializer.fromSchema(state.schema).serializeFragment(doc.content);
  // Follow the same character through replacements above it, including
  // paragraphs merged into one block and edits inside a table cell.
  const pos = doc.resolve(mapping.map(anchorPos));
  const block = fragment.childNodes[pos.index(0)];
  let anchor = () => block;
  if (block && pos.depth) {
    let offset = doc.textBetween(pos.start(1), pos.pos, '', '').length;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode;
      if (offset <= text.length) {
        anchor = () => {
          const range = document.createRange();
          range.setStart(text, offset);
          range.collapse(true);
          return range;
        };
        break;
      }
      offset -= text.length;
    }
  }
  postProcessPreviewDom(fragment, document, { isBlock: true, reading: true });
  return { fragment, anchor };
}

export function dispatchAcceptAllPmSuggestions(view, ids = null) {
  const batch = projectBatch(view.state, ids);
  if (!batch) return [];
  view.dispatch(closeHistory(batch.tr));
  return batch.acceptedIds;
}

export function dispatchStepPmSuggestion(view, delta, { scrollIntoView = true } = {}) {
  const { list, activeIndex } = getPendingReplaceList(view.state);
  if (list.length === 0) return null;
  const nextIdx = (activeIndex + delta + list.length) % list.length;
  const target = list[nextIdx];
  const tr = view.state.tr.setMeta(suggestionsPluginKey, { activeIndex: nextIdx }).setMeta('addToHistory', false);
  if (target?.pmResolved) {
    tr.setSelection(TextSelection.near(view.state.doc.resolve(Math.min(view.state.doc.content.size, target.pmResolved.pmFrom))));
    if (scrollIntoView) tr.scrollIntoView();
  }
  view.dispatch(tr);
  return { index: nextIdx, total: list.length, suggestion: target };
}
